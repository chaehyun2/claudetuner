// Slack cross-check runner (#3275 U2, docs/plans/slack-crosscheck.md §8·§9).
//
// The SW polls the server for a question asked in Slack, opens the compare page for it in a background tab, and
// reports what came back. Everything about the run itself — one SEND, history off, the consume fence, collecting
// DONE/ERROR per column — is the compare controller's (bg/compare.js, `cse` hooks); this module only owns:
//   - the poll (cadence from the server's `poll_after_s`, backoff on errors, a 15 s floor between polls);
//   - 🔴 admission: a one-time nonce in the page URL, accepted only for the tab this module opened, its top frame
//     and the exact URL, and consumed on first use (§4 실행 권한). Never restored after an SW restart — a job whose
//     SW died is the server's to sweep (claimed → re-queued, running → stale);
//   - the reports (`/result` with its bounded retries, `/failed`), pinned to the account that claimed the job;
//   - closing the compare tab it opened.
// The question is never logged and never put in a URL.

export const CSE_POLL_ALARM = 'cse-poll';
/** The dashboard's wake (#3275 U2c): the opt-in was just turned on — poll now. Carries nothing. */
export const CSE_WAKE_MSG = 'CSE_WAKE';
/** Floor between polls whatever triggers them (alarm, startup, a dashboard wake) — §9 폴링. */
export const CSE_POLL_MIN_GAP_MS = 15_000;
/** After an error the saved cadence is dropped (it may be an unlink): try again this much later. */
export const CSE_POLL_BACKOFF_MIN = 15;
/** A worker without the route (404) or a signed-out extension: the slowest cadence. */
export const CSE_POLL_SLOW_MIN = 6 * 60;
/** The opened page must connect within this, or the job is given back. */
export const CSE_ADMIT_WINDOW_MS = 60_000;
/** `/result` asked to come back (delivering, retry:true) without saying when. */
export const CSE_RESULT_RETRY_DEFAULT_S = 30;
/** How many times a result is sent at most (the server bounds its own attempts; this bounds ours). */
export const CSE_RESULT_SENDS_MAX = 10;
/**
 * Per-column text cap — the server's CSE_RESULT_TEXT_MAX (worker/src/utils/cse-chunk.ts). The route rejects a body
 * over 512 KB BEFORE it clips, so the extension must clip first or a long answer loses every column (R1-B3).
 */
export const CSE_RESULT_TEXT_MAX = 2800 * 4 + 2800;
/** Model / account labels: the server's CSE_COL_LABEL_MAX (ext-cse.ts). */
export const CSE_RESULT_LABEL_MAX = 80;
const NONCE_BYTES = 32;
const COMPARE_PAGE = 'compare.html';

/** What a CONSUME_FAIL / lost port becomes on `/failed` (server allow-list: cse-core CSE_CLIENT_FAIL_CODES). */
export function cseFailCode(outcome) {
  const code = outcome?.code;
  if (code === 'no_targets') return 'not_ready';
  if (code === 'port_lost') return 'port_lost';
  if (code === 'aborted') return 'aborted';
  if (code === 'consume_refused' || code === 'network_error' || outcome?.status) return 'consume_refused';
  return 'unknown';
}

/**
 * A consume refusal the server already settled: 409 = the fence is not ours (another generation / not this
 * account's job); the quota 429 (`compare_quota`, answered after the fence) = the server failed the job itself.
 * Nothing to report. Any other 429 (the gate's `rate_limited`) comes BEFORE the fence — the job is still
 * claimed and must be given back (R1-B4).
 */
export const CSE_QUOTA_CODE = 'compare_quota';
export function cseServerSettled(outcome) {
  return outcome?.status === 409 || (outcome?.status === 429 && outcome?.code === CSE_QUOTA_CODE);
}

const clipCodePoints = (s, max) => {
  const str = String(s ?? '');
  if (str.length <= max) return str;          // UTF-16 length ≥ code points: nothing to cut
  return Array.from(str).slice(0, max).join('');
};

/** A model as the provider reports it — a string, or {id, label, source} (R1-B6). */
export function cseModelName(m) {
  if (!m) return '';
  if (typeof m === 'string') return m;
  if (typeof m === 'object') return String(m.label || m.id || '');
  return '';
}

/** The result route's column shape (server caps the count and the text). */
export function cseResultColumns(columns) {
  return (Array.isArray(columns) ? columns : []).slice(0, 4).map((c) => ({
    provider: String(c.provider || ''),
    ...(cseModelName(c.model) ? { model: clipCodePoints(cseModelName(c.model), CSE_RESULT_LABEL_MAX) } : {}),
    text: clipCodePoints(c.text || '', CSE_RESULT_TEXT_MAX),
    ...(c.error_code ? { error_code: String(c.error_code) } : {}),
  }));
}

export function createCseJobs({
  authedFetch, getConfig, getExtToken, extTokenEmailRaw, getOrCreateInstallId, isEnabled,
  tabs, windows = null, runtime, alarms,
  now = () => Date.now(),
  setTimeout: setTimeoutImpl = (fn, ms) => globalThis.setTimeout(fn, ms),
  randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)),
  log = () => {},
}) {
  let lastPollAt = 0;
  let polling = null;
  /** A wake that came inside the floor or during a poll, waiting for the floor's end (R1-B1). */
  let wakeTimer = null;
  /** The one job in flight: {job:{id,gen,question}, email, nonce, url, tabId, admitBy, admitted, settled}. */
  let active = null;

  const schedule = async (minutes) => {
    try { await alarms.create(CSE_POLL_ALARM, { delayInMinutes: Math.max(1, minutes) }); } catch { /* best effort */ }
  };

  /** Make sure a poll is pending (install / startup). Keeps an alarm that is already set. */
  async function ensureScheduled() {
    try { if (await alarms.get(CSE_POLL_ALARM)) return; } catch { /* fall through */ }
    await schedule(1);
  }

  async function poll(reason = 'alarm') {
    if (polling) return polling;
    // 🔴 The alarm is single-shot: an early return must leave one pending, or an SW restart while a job runs
    // (in-memory `active` gone, alarm consumed) stops polling for good (R1-B1).
    if (active) { await schedule(1); return null; }   // one job at a time (the server allows one active per account)
    if (now() - lastPollAt < CSE_POLL_MIN_GAP_MS) { await ensureScheduled(); return null; }
    lastPollAt = now();
    polling = (async () => {
      try {
        if (!await isEnabled()) { await schedule(CSE_POLL_SLOW_MIN); return null; }
        const email = extTokenEmailRaw(await getExtToken());
        if (!email) { await schedule(CSE_POLL_SLOW_MIN); return null; }
        const config = await getConfig();
        const install = await getOrCreateInstallId();
        const resp = await authedFetch(config, `${config.serverUrl}/api/ext/cse/jobs?install=${encodeURIComponent(install)}`,
          { method: 'GET' }, { requireTokenEmail: email });
        if (!resp) { await schedule(CSE_POLL_BACKOFF_MIN); return null; }
        if (resp.status === 404) { await schedule(CSE_POLL_SLOW_MIN); return null; }
        if (!resp.ok) { await schedule(CSE_POLL_BACKOFF_MIN); return null; }
        const body = await resp.json().catch(() => null);
        const after = Number(body?.poll_after_s);
        await schedule(Number.isFinite(after) && after > 0 ? after / 60 : CSE_POLL_BACKOFF_MIN);
        const job = body?.job;
        if (job && Number.isInteger(job.id) && Number.isInteger(job.gen) && typeof job.question === 'string' && job.question) {
          await start({ id: job.id, gen: job.gen, question: job.question }, email);
          return job.id;
        }
        return null;
      } catch {
        await schedule(CSE_POLL_BACKOFF_MIN);
        return null;
      } finally {
        polling = null;
        log('poll', { reason });
      }
    })();
    return polling;
  }

  /**
   * The dashboard's wake (#3275 U2c): poll now. 🔴 Never dropped — a wake that lands inside the 15 s floor or while a
   * poll is in flight (whose answer may be the slow 6-hour cadence of a moment ago) polls again at the floor's end,
   * with a one-minute alarm behind the timer in case the SW sleeps first (R1-B1). A job in flight polls when it ends.
   */
  function wake() {
    if (active) return null;
    if (!polling && now() - lastPollAt >= CSE_POLL_MIN_GAP_MS) return poll('wake');
    schedule(1);
    if (wakeTimer === null) {
      const waitMs = Math.max(0, CSE_POLL_MIN_GAP_MS - (now() - lastPollAt)) + 100;
      wakeTimer = setTimeoutImpl(() => {
        wakeTimer = null;
        // Still polling (a slow answer): wait for it, then try again — the floor is measured from its start.
        if (polling) { polling.finally(() => wake()); return; }
        wake();
      }, waitMs);
    }
    return null;
  }

  function newNonce() {
    return Array.from(randomBytes(NONCE_BYTES), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function openTab(url) {
    try {
      return await tabs.create({ url, active: false, pinned: true });
    } catch {
      // No normal window to put a tab in: open one, unfocused.
      if (!windows) throw new Error('no window');
      const w = await windows.create({ url, focused: false, state: 'minimized' });
      return w?.tabs?.[0] || null;
    }
  }

  async function start(job, email) {
    const nonce = newNonce();
    const url = runtime.getURL(`${COMPARE_PAGE}?cse=${nonce}`);
    const a = { job, email, nonce, url, tabId: null, admitBy: now() + CSE_ADMIT_WINDOW_MS, admitted: false, settled: false };
    active = a;
    let tab = null;
    try { tab = await openTab(url); } catch { tab = null; }
    if (!tab || !Number.isInteger(tab.id)) {
      await settle(a, { kind: 'failed', status: 0, code: 'tab_failed' });
      return;
    }
    a.tabId = tab.id;
    // A page that never connects gives the job back (claimed → the server may re-queue it).
    setTimeoutImpl(() => {
      if (active === a && !a.admitted) settle(a, { kind: 'failed', status: 0, code: 'tab_failed', tabFailed: true });
    }, CSE_ADMIT_WINDOW_MS);
  }

  /**
   * 🔴 The compare controller's gate for a `?cse=` port. The job only for the first connection from the tab this
   * module opened, its top frame and the exact URL, inside the admission window. Anything else: null (refused).
   */
  function admit(port) {
    const a = active;
    const s = port?.sender;
    if (!a || a.admitted || a.settled || a.tabId === null) return null;
    if (now() > a.admitBy) return null;
    if (s?.tab?.id !== a.tabId || s?.frameId !== 0 || s?.url !== a.url) return null;
    a.admitted = true;
    return {
      id: a.job.id, gen: a.job.gen, question: a.job.question, email: a.email,
      onSettled: (outcome) => { settle(a, outcome); },
    };
  }

  async function postJson(a, path, body) {
    const config = await getConfig();
    return authedFetch(config, `${config.serverUrl}/api/ext/cse/${a.job.id}/${path}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      { requireTokenEmail: a.email });
  }

  async function reportResult(a, columns) {
    const cols = cseResultColumns(columns);
    if (!cols.length) { await reportFailed(a, 'provider_error'); return; }
    for (let i = 0; i < CSE_RESULT_SENDS_MAX; i++) {
      let resp;
      try {
        resp = await postJson(a, 'result', { gen: a.job.gen, columns: cols });
      } catch {
        // The request never got an answer (offline, a dropped connection): the answers are only here — try again (R1-B2).
        await new Promise((r) => setTimeoutImpl(r, CSE_RESULT_RETRY_DEFAULT_S * 1000));
        continue;
      }
      if (resp === null) return;                   // the token moved to another account: not ours to report
      const body = resp.ok ? await resp.json().catch(() => null) : null;
      if (resp.ok && body?.retry !== true) return; // done / canceled / terminal
      if (!resp.ok && resp.status < 500 && resp.status !== 429) return;   // refused for good (409 fenced, bad body, gone)
      const waitS = Number(body?.retry_after_s) > 0 ? Number(body.retry_after_s) : CSE_RESULT_RETRY_DEFAULT_S;
      await new Promise((r) => setTimeoutImpl(r, waitS * 1000));
    }
  }

  async function reportFailed(a, code) {
    try { await postJson(a, 'failed', { gen: a.job.gen, code }); } catch { /* the server's sweep ends it */ }
  }

  async function settle(a, outcome) {
    if (a.settled) return;
    a.settled = true;
    try {
      if (outcome?.kind === 'result') await reportResult(a, outcome.columns);
      else if (!cseServerSettled(outcome)) await reportFailed(a, cseFailCode(outcome));
    } finally {
      // Close the page we opened — unless the person brought it to the front to watch (§9: 사용자가 건드렸으면 남긴다).
      if (a.tabId !== null) {
        try {
          const t = await tabs.get(a.tabId);
          if (t && !t.active) await tabs.remove(a.tabId);
        } catch { /* the user closed it */ }
      }
      if (active === a) active = null;
      // The next question may already be waiting.
      await schedule(1);
    }
  }

  function onAlarm(alarm) {
    if (alarm?.name !== CSE_POLL_ALARM) return false;
    poll('alarm');
    return true;
  }

  return { poll, wake, admit, onAlarm, ensureScheduled, get active() { return active ? { id: active.job.id, tabId: active.tabId, admitted: active.admitted } : null; } };
}
