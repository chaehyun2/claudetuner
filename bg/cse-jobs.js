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
/**
 * The floor for a wake that came through the server's socket (#3335): the server sends one only when a question was
 * just queued for this account, so waiting out the 15 s floor would only delay the answer (a question asked right
 * after the previous one finished sat up to 15 s). A short floor still stops a burst from becoming a burst of polls.
 */
export const CSE_SOCKET_WAKE_MIN_GAP_MS = 2_000;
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
/**
 * #3335 wake socket: the server pushes 「wake」 the moment a question is claimable, so the poll runs at once instead of
 * on the next one-minute alarm. The socket carries nothing else; the alarm poll stays as the floor whenever it is down.
 * The keepalive also keeps the service worker alive while connected (Chrome 116+: WebSocket activity extends it).
 */
export const CSE_WAKE_KEEPALIVE_MS = 20_000;
/** Reconnect backoff after a drop: 5 s, then doubling, at most this. */
export const CSE_WAKE_RETRY_MIN_MS = 5_000;
export const CSE_WAKE_RETRY_MAX_MS = 5 * 60_000;
/** A refused ticket (feature off, unlinked, worker without the object): do not ask again for this long. */
export const CSE_WAKE_REFUSED_MS = 15 * 60_000;
const WAKE_PATH = '/api/cse-ws';
/** #3337 — at most one preview of the answers-so-far per this interval (Slack's chat.update budget is per workspace). */
export const CSE_PREVIEW_INTERVAL_MS = 4000;
/** worker/src/utils/cse-chunk.ts CSE_PREVIEW_TEXT_MAX — only the end of each answer is sent. */
export const CSE_PREVIEW_TEXT_MAX = 500;
/** While some answers are finished and another is still coming, a preview is resent this often even with nothing new,
 * so the status line's 「still waiting for X — 1m 30s」 keeps counting (the silent column sends no chunks). */
export const CSE_PREVIEW_WAIT_TICK_MS = 15_000;
/** #3336 — how long the page stays after the answers for the comparison summary (bg/compare.js CSE_SUMMARY_TIMEOUT_MS + slack). */
export const CSE_SUMMARY_WAIT_MS = 180_000;
/** worker/src/routes/ext-cse.ts CSE_SUMMARY_TEXT_MAX — the summary is clipped to this before it is sent. */
export const CSE_SUMMARY_TEXT_MAX = 6000;
const SUMMARY_HINT_KEY = 'cseSummaryHintShown';
/** chrome.storage.local when there is one — the no-consent hint is shown once per browser profile. */
function localHintStore() {
  const area = globalThis.chrome?.storage?.local;
  if (!area) return { shown: async () => false, mark: async () => {} };
  return {
    shown: async () => (await area.get(SUMMARY_HINT_KEY))?.[SUMMARY_HINT_KEY] === true,
    mark: async () => { await area.set({ [SUMMARY_HINT_KEY]: true }); },
  };
}
/** worker/src/durable/cse-wake.ts CSE_WAKE_REPLACED_CODE — the socket cap dropped this one. */
const CSE_WAKE_REPLACED_CODE = 4000;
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

const WAKE_BLOCK_KEY = 'cseWakeBlockedUntil';
/** chrome.storage.session when there is one (cleared with the browser, kept across SW restarts); otherwise memory only. */
function sessionWakeBlockStore() {
  const area = globalThis.chrome?.storage?.session;
  if (!area) return { get: async () => 0, set: async () => {} };
  return {
    get: async () => { const v = (await area.get(WAKE_BLOCK_KEY))?.[WAKE_BLOCK_KEY]; return Number.isFinite(v) ? v : 0; },
    set: async (until) => { await area.set({ [WAKE_BLOCK_KEY]: until }); },
  };
}

export function createCseJobs({
  authedFetch, getConfig, getExtToken, extTokenEmailRaw, getOrCreateInstallId, isEnabled,
  tabs, windows = null, runtime, alarms,
  now = () => Date.now(),
  setTimeout: setTimeoutImpl = (fn, ms) => globalThis.setTimeout(fn, ms),
  randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)),
  log = () => {},
  /** `{done, total}` while a job runs, null when it settled — the toolbar badge (#3275). */
  onBusy = () => {},
  WebSocketImpl = globalThis.WebSocket,
  setInterval: setIntervalImpl = (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: clearIntervalImpl = (id) => globalThis.clearInterval(id),
  clearTimeout: clearTimeoutImpl = (id) => globalThis.clearTimeout(id),
  /** Where the wake back-off survives a service-worker restart (R1-B1 of round 2): chrome.storage.session. */
  wakeBlockStore = sessionWakeBlockStore(),
  summaryHintStore = localHintStore(),
}) {
  let lastPollAt = 0;
  let polling = null;
  /** A wake that came inside the floor or during a poll, waiting for the floor's end (R1-B1). */
  let wakeTimer = null;
  let wakeTimerGap = CSE_POLL_MIN_GAP_MS;   // the floor the pending wakeTimer waits out
  /** The one job in flight: {job:{id,gen,question}, email, nonce, url, tabId, admitBy, admitted, settled}. */
  let active = null;

  const busy = (p) => { try { onBusy(p); } catch { /* cosmetic */ } };

  // ── #3335 wake socket ─────────────────────────────────────────────────────────────────────────
  /** {ws, email, keepalive} while connecting / open. */
  let wakeSock = null;
  let wakeWanted = null;          // the account the last claiming poll was for; null = do not hold a socket
  let wakeRetryMs = CSE_WAKE_RETRY_MIN_MS;
  let wakeRetryTimer = null;
  let wakeBlockedUntil = 0;
  let wakeOpening = false;
  let wakeBlockLoaded = false;
  /** 🔴 Persisted, not just in memory: an evicted SW that restarts would otherwise reconnect at once and evict the
   * next browser — the same endless churn the 4000 rule exists to stop (round 2 R1-B1). */
  function blockWake() {
    wakeBlockedUntil = now() + CSE_WAKE_REFUSED_MS;
    Promise.resolve().then(() => wakeBlockStore.set(wakeBlockedUntil)).catch(() => {});
  }

  function closeWake() {
    wakeWanted = null;
    // A pending back-off belongs to the socket being given up; left armed it would block the next openWake.
    if (wakeRetryTimer !== null) { clearTimeoutImpl(wakeRetryTimer); wakeRetryTimer = null; }
    const s = wakeSock;
    wakeSock = null;
    if (s) {
      if (s.keepalive !== null) clearIntervalImpl(s.keepalive);
      try { s.ws.close(1000, 'off'); } catch { /* already closed */ }
    }
  }

  function retryWakeLater() {
    if (wakeRetryTimer !== null || !wakeWanted) return;
    const ms = wakeRetryMs;
    wakeRetryMs = Math.min(wakeRetryMs * 2, CSE_WAKE_RETRY_MAX_MS);
    wakeRetryTimer = setTimeoutImpl(() => { wakeRetryTimer = null; if (wakeWanted) openWake(wakeWanted); }, ms);
  }

  /** Hold one socket for `email`. Called after every claiming poll — a no-op while one is up for the same account. */
  async function openWake(email) {
    if (!WebSocketImpl || !email) return;
    if (wakeSock && wakeSock.email === email) return;
    if (wakeSock) closeWake();
    wakeWanted = email;
    // A back-off already scheduled owns the next attempt: the minute poll must not jump it (R1 follow-up).
    if (wakeOpening || wakeRetryTimer !== null || now() < wakeBlockedUntil) return;
    wakeOpening = true;
    try {
      if (!wakeBlockLoaded) {
        wakeBlockLoaded = true;
        try { wakeBlockedUntil = Math.max(wakeBlockedUntil, Number(await wakeBlockStore.get()) || 0); } catch { /* memory only */ }
        if (now() < wakeBlockedUntil) return;
      }
      const config = await getConfig();
      const resp = await authedFetch(config, `${config.serverUrl}/api/ext/cse/wake-ticket`, { method: 'POST' }, { requireTokenEmail: email });
      if (!resp) { retryWakeLater(); return; }
      if (!resp.ok) {
        // 4xx = this account may not hold one (off / unlinked / no such route): back off long. 5xx: retry soon.
        if (resp.status < 500) { blockWake(); return; }
        retryWakeLater();
        return;
      }
      const ticket = (await resp.json().catch(() => null))?.ticket;
      if (typeof ticket !== 'string' || !ticket || wakeWanted !== email) return;
      const url = `${config.serverUrl.replace(/^http/, 'ws')}${WAKE_PATH}?t=${encodeURIComponent(ticket)}`;
      const ws = new WebSocketImpl(url);
      const sock = { ws, email, keepalive: null };
      wakeSock = sock;
      ws.onopen = () => {
        if (wakeSock !== sock) return;
        wakeRetryMs = CSE_WAKE_RETRY_MIN_MS;
        sock.keepalive = setIntervalImpl(() => { try { ws.send('ping'); } catch { /* closing */ } }, CSE_WAKE_KEEPALIVE_MS);
        // A question may have arrived while the socket was down: look now.
        wake();
      };
      ws.onmessage = (ev) => { if (wakeSock === sock && ev?.data === 'wake') wake(CSE_SOCKET_WAKE_MIN_GAP_MS); };
      ws.onclose = (ev) => {
        if (sock.keepalive !== null) clearIntervalImpl(sock.keepalive);
        if (wakeSock !== sock) return;
        wakeSock = null;
        // 🔴 Dropped by the per-account cap: another browser took the slot. Reconnecting would evict that one, and
        // so on forever (R1-B2) — wait out the long back-off and stay on the poll meanwhile.
        if (ev?.code === CSE_WAKE_REPLACED_CODE) { blockWake(); return; }
        retryWakeLater();
      };
      ws.onerror = () => { try { ws.close(); } catch { /* onclose follows */ } };
    } catch {
      retryWakeLater();
    } finally {
      wakeOpening = false;
    }
  }

  const schedule = async (minutes) => {
    try { await alarms.create(CSE_POLL_ALARM, { delayInMinutes: Math.max(1, minutes) }); } catch { /* best effort */ }
  };

  /** Make sure a poll is pending (install / startup). Keeps an alarm that is already set. */
  async function ensureScheduled() {
    try { if (await alarms.get(CSE_POLL_ALARM)) return; } catch { /* fall through */ }
    await schedule(1);
  }

  async function poll(reason = 'alarm', minGap = CSE_POLL_MIN_GAP_MS) {
    if (polling) return polling;
    // 🔴 The alarm is single-shot: an early return must leave one pending, or an SW restart while a job runs
    // (in-memory `active` gone, alarm consumed) stops polling for good (R1-B1).
    if (active) { await schedule(1); return null; }   // one job at a time (the server allows one active per account)
    if (now() - lastPollAt < minGap) { await ensureScheduled(); return null; }
    lastPollAt = now();
    polling = (async () => {
      try {
        if (!await isEnabled()) { closeWake(); await schedule(CSE_POLL_SLOW_MIN); return null; }
        const email = extTokenEmailRaw(await getExtToken());
        if (!email) { closeWake(); await schedule(CSE_POLL_SLOW_MIN); return null; }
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
        // #3335: a claiming poll that offers the wake socket → hold one; anything else → drop it.
        if (body?.wake === true) openWake(email); else closeWake();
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
  function wake(minGap = CSE_POLL_MIN_GAP_MS) {
    if (active) return null;
    if (!polling && now() - lastPollAt >= minGap) return poll('wake', minGap);
    schedule(1);
    // A socket wake inside a pending (longer) floor timer takes its place, so the shorter wait wins.
    if (wakeTimer !== null && minGap < wakeTimerGap) { clearTimeoutImpl(wakeTimer); wakeTimer = null; }
    if (wakeTimer === null) {
      const waitMs = Math.max(0, minGap - (now() - lastPollAt)) + 100;
      wakeTimerGap = minGap;
      wakeTimer = setTimeoutImpl(() => {
        wakeTimer = null;
        // Still polling (a slow answer): wait for it, then try again — the floor is measured from its start.
        if (polling) { polling.finally(() => wake(minGap)); return; }
        wake(minGap);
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
    busy({ done: 0, total: 0 });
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
    // #3336: the SW reports the summary exactly once ({kind:'summary'|'hint'|'none'}); settle waits for it (bounded).
    a.summary = new Promise((resolve) => { a.summaryResolve = resolve; });
    // 「the answers are in the thread」 — the SW starts a summary only after this says true (R1-B4).
    a.ready = new Promise((resolve) => { a.readyResolve = resolve; });
    return {
      id: a.job.id, gen: a.job.gen, question: a.job.question, email: a.email,
      onSettled: (outcome) => { settle(a, outcome); },
      onProgress: (done, total) => { if (active === a && !a.settled) busy({ done, total }); },
      onChunk: (col, provider, delta) => previewNote(a, col, provider, delta, false, null, false),
      // The columns the send asks, before any of them writes: a silent one still shows up as 「waiting」.
      onColumns: (cols) => { for (const c of Array.isArray(cols) ? cols : []) previewNote(a, c?.col, c?.provider, '', false, null, false); },
      // text = the final answer, or null for a column that ended in an error (shown as 「no answer」, never 「finished」).
      onSummary: (out) => { if (active === a) a.summaryResolve?.(out); },
      summaryReady: () => a.ready,
      onColumnEnd: (col, provider, text) => previewNote(a, col, provider, '', true, text, text === null || text === undefined),
    };
  }

  // ── live preview (#3337) ──────────────────────────────────────────────────────────────────────
  // The tail of each answer, sent at most every CSE_PREVIEW_INTERVAL_MS while the job runs. Lossy on purpose: a send
  // in flight or a refused one is simply superseded by the next; nothing waits on it and the result does not use it.
  function previewNote(a, col, provider, delta, done, finalText, failed = false) {
    if (active !== a || a.settled || a.previewOff || typeof provider !== 'string') return;
    if (!a.preview) a.preview = new Map();
    const p = a.preview.get(col) || { provider, text: '', cut: false, done: false, failed: false };
    p.text += delta;
    if (finalText !== null && finalText !== undefined) p.text = finalText;
    if (done) p.done = true;
    if (failed) p.failed = true;
    // Keep only what can be shown: the end, with a marker that the start was dropped.
    if (p.text.length > CSE_PREVIEW_TEXT_MAX * 2) { p.text = p.text.slice(-CSE_PREVIEW_TEXT_MAX * 2); p.cut = true; }
    a.preview.set(col, p);
    a.previewDirty = true;
    // A pending wait tick (15 s) must not hold back real news: the normal 4 s cadence takes its place.
    if (a.previewTimer && a.previewTick) { clearTimeoutImpl(a.previewTimer); a.previewTimer = null; }
    a.previewTick = false;
    if (a.previewTimer || a.previewInflight) return;
    const wait = Math.max(0, (a.previewSentAt || 0) + CSE_PREVIEW_INTERVAL_MS - now());
    a.previewTimer = setTimeoutImpl(() => { a.previewTimer = null; previewFlush(a); }, wait);
  }

  async function previewFlush(a) {
    if (active !== a || a.settled || a.previewOff || !a.previewDirty) return;
    a.previewDirty = false;
    a.previewInflight = true;
    a.previewSentAt = now();
    const columns = [...a.preview.values()].map((p) => {
      const chars = Array.from(p.text);
      return { provider: p.provider, text: chars.slice(-CSE_PREVIEW_TEXT_MAX).join(''), done: p.done, failed: p.failed, cut: p.cut || chars.length > CSE_PREVIEW_TEXT_MAX };
    });
    try {
      const resp = await postJson(a, 'progress', { gen: a.job.gen, columns });
      // Refused for good (another account, a route the server does not have, a bad body): stop sending previews.
      if (!resp || (!resp.ok && resp.status < 500 && resp.status !== 429)) a.previewOff = true;
    } catch { /* offline for a moment — the next tick tries again */ }
    a.previewInflight = false;
    if (a.previewOff || a.settled || active !== a || a.previewTimer) return;
    if (a.previewDirty) {
      a.previewTick = false;
      const wait = Math.max(0, a.previewSentAt + CSE_PREVIEW_INTERVAL_MS - now());
      a.previewTimer = setTimeoutImpl(() => { a.previewTimer = null; previewFlush(a); }, wait);
    } else if (previewWaiting(a)) {
      a.previewTick = true;
      a.previewTimer = setTimeoutImpl(() => { a.previewTimer = null; a.previewTick = false; a.previewDirty = true; previewFlush(a); }, CSE_PREVIEW_WAIT_TICK_MS);
    }
  }

  /** Some answers finished, at least one still coming — the case the status line counts the wait for. */
  function previewWaiting(a) {
    const cols = [...(a.preview?.values() || [])];
    return cols.some((p) => p.done) && cols.some((p) => !p.done);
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
      if (resp.ok && body?.retry !== true) return body?.status === 'done'; // done / canceled / terminal
      if (!resp.ok && resp.status < 500 && resp.status !== 429) return;   // refused for good (409 fenced, bad body, gone)
      const waitS = Number(body?.retry_after_s) > 0 ? Number(body.retry_after_s) : CSE_RESULT_RETRY_DEFAULT_S;
      await new Promise((r) => setTimeoutImpl(r, waitS * 1000));
    }
  }

  /**
   * #3336 — after the answers: wait (bounded) for the SW's summary, then hand it over. A summary goes as text; a
   * missing consent sends only `{hint:true}` (the server owns that copy), once per profile. Best effort: a refusal or
   * a timeout ends quietly — the answers are already posted.
   */
  async function reportSummary(a) {
    if (!a.summary) return;
    // ONE deadline for the whole step — the wait for the SW AND the post (a hung request must not hold the job, R1-B3).
    const deadline = new Promise((r) => setTimeoutImpl(() => r(null), CSE_SUMMARY_WAIT_MS));
    const out = await Promise.race([a.summary, deadline]);
    await Promise.race([sendSummary(a, out), deadline]);
  }

  async function sendSummary(a, out) {
    try {
      if (out?.kind === 'summary' && typeof out.text === 'string' && out.text.trim()) {
        await postJson(a, 'summary', { gen: a.job.gen, provider: String(out.provider || ''), text: clipCodePoints(out.text, CSE_SUMMARY_TEXT_MAX) });
      } else if (out?.kind === 'hint' && !await summaryHintStore.shown().catch(() => true)) {
        const resp = await postJson(a, 'summary', { gen: a.job.gen, hint: true });
        const body = resp?.ok ? await resp.json().catch(() => null) : null;
        if (body?.posted === true) await summaryHintStore.mark().catch(() => {});
      }
    } catch { /* best effort */ }
  }

  async function reportFailed(a, code) {
    try { await postJson(a, 'failed', { gen: a.job.gen, code }); } catch { /* the server's sweep ends it */ }
  }

  async function settle(a, outcome) {
    if (a.settled) return;
    a.settled = true;
    if (a.previewTimer) { clearTimeoutImpl(a.previewTimer); a.previewTimer = null; }   // the result supersedes any preview
    try {
      if (outcome?.kind === 'result') {
        const delivered = await reportResult(a, outcome.columns);
        a.readyResolve?.(delivered === true);
        if (delivered === true) await reportSummary(a);
      } else if (!cseServerSettled(outcome)) await reportFailed(a, cseFailCode(outcome));
    } finally {
      a.readyResolve?.(false);   // every other ending (a failure, a throw): the SW never waits on a summary that cannot come
      // Close the page we opened — unless the person brought it to the front to watch (§9: 사용자가 건드렸으면 남긴다).
      if (a.tabId !== null) {
        try {
          const t = await tabs.get(a.tabId);
          if (t && !t.active) await tabs.remove(a.tabId);
        } catch { /* the user closed it */ }
      }
      if (active === a) { active = null; busy(null); }
      // The next question may already be waiting: look as soon as the floor allows (#3335), the alarm behind it.
      await schedule(1);
      wake();
    }
  }

  function onAlarm(alarm) {
    if (alarm?.name !== CSE_POLL_ALARM) return false;
    poll('alarm');
    return true;
  }

  return { poll, wake, admit, onAlarm, ensureScheduled, closeWake, get wakeSocket() { return wakeSock ? { email: wakeSock.email, open: wakeSock.keepalive !== null } : null; }, get active() { return active ? { id: active.job.id, tabId: active.tabId, admitted: active.admitted } : null; } };
}
