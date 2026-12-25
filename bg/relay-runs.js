// MCP relay runner (docs/plans/mcp-crosscheck.md): lets the AI tools a person connected over MCP run a cross-check or a
// debate in THIS browser.
//
// While the person's switch is on (options page, off by default) this module holds one socket to the account's relay
// object and answers it live: probe → ready, offer → take (an authenticated request that returns the question) → run. 🔴 Nothing waits for this browser: a run starts
// only if it answered at that moment, and right before every message to an AI it asks the server for a permit — a
// computer that slept, an account that was switched and a switch turned off all end there.
//
// The run itself is the compare page's (bg/compare.js, the `cse` hooks with `origin: 'relay'`). The question is never
// logged and never put in a URL.
import { cseModelName, sessionWakeBlockStore, CSE_WAKE_KEEPALIVE_MS, CSE_WAKE_REPLACED_CODE } from './cse-jobs.js';
import { COMPARE_PAGE, RUN_ADMIT_WINDOW_MS, admitsRunPort, closeRunTab, newRunNonce, openRunTab } from './run-page.js';

/** chrome.storage.local — per browser, never synced: it is this browser's AI accounts that get used. */
export const RELAY_ENABLED_KEY = 'mcpRelayEnabled';
export const RELAY_ALARM = 'relay-ensure';
/** No pong for this long = the socket is dead (the computer slept). */
export const RELAY_STALE_MS = 50_000;
export const RELAY_RETRY_MIN_MS = 5_000;
export const RELAY_RETRY_MAX_MS = 5 * 60_000;
/** Refused by the server (switch off there, an old worker) or dropped by the per-account cap. */
export const RELAY_REFUSED_MS = 15 * 60_000;
/** The probe is worth 4 s to the server (worker utils/relay-core.ts RELAY_PROBE_MS): answer within this or not at all. */
export const RELAY_READY_MS = 3_000;
/** Reports while a run is on; the server calls it lost after 90 s of silence. */
export const RELAY_BEAT_MS = 20_000;
export const RELAY_LIMIT_MS = Object.freeze({ crosscheck: 12 * 60_000, debate: 30 * 60_000 });
/** An answer from the server older than this says nothing about now (the computer slept while it was on its way). */
export const RELAY_FRESH_MS = 10_000;
/** worker utils/relay-core.ts RELAY_TURN_MAX / RELAY_ANSWER_MAX: cut here too, or one long debate is refused whole. */
export const RELAY_TURN_MAX = 2000;
export const RELAY_ANSWER_MAX = 8000;
export const RELAY_REPORT_TRIES = 10;
/** One try of a report (up to a whole debate's text). */
export const RELAY_REPORT_MS = 30_000;
const LOST = Object.freeze({ status: 'failed', code: 'browser_lost' });
const RELAY_REPORT_RETRY_MS = 15_000;
/** Messages one debate may send, the conclusion included (ui/compare/debate.js wraps up one before it). */
export const RELAY_DEBATE_SENDS = 24;
const BLOCK_KEY = 'relayBlockedUntil';

/** The connect page's 「켜고 계속」 (site/connect-mcp): `{type, op: 'get' | 'enable', email}`. */
export const RELAY_SWITCH_MSG = 'MCP_RELAY_SWITCH';
const CONNECT_PATH = '/connect-mcp/';
/**
 * The person's switch, from the page where they just allowed a tool: read it, or turn it ON (never off). 🔴 Only that
 * page (`trusted` = our own site), in a tab's top frame, and only for the account signed in here — otherwise it says no
 * more than 「not here」, so a page learns nothing about whose browser this is. Returns true when the message was ours.
 */
export function handleRelaySwitch(message, sender, sendResponse, { trusted, isReleased, currentEmail, storage }) {
  if (message?.type !== RELAY_SWITCH_MSG) return false;
  (async () => {
    let path = null;
    try { path = new URL(sender.url).pathname; } catch { /* no page */ }
    if (!trusted(sender) || path !== CONNECT_PATH || sender.frameId !== 0) return { ok: false, error: 'origin_not_allowed' };
    if (typeof message.email !== 'string' || !message.email || await currentEmail() !== message.email || !await isReleased()) return { ok: false, error: 'not_here' };
    if (message.op === 'enable') await storage.set({ [RELAY_ENABLED_KEY]: true });
    return { ok: true, on: (await storage.get(RELAY_ENABLED_KEY))[RELAY_ENABLED_KEY] === true };
  })().then(sendResponse, () => sendResponse({ ok: false, error: 'unknown' }));
  return true;
}

/** What ended a run → the codes mcp/relay-tools.mjs explains. */
export function relayFailCode(outcome) {
  if (outcome?.ended === 'not_started') return 'not_ready';
  switch (outcome?.code) {
    case 'no_targets': return 'not_ready';
    case 'compare_quota': return 'quota';
    case 'port_lost': return 'closed';
    case 'relay_refused': return 'browser_lost';
    case 'timeout': case 'tab_failed': case 'not_ready': return outcome.code;
    default: return 'failed';
  }
}

function clipEntry(e) {
  const max = e.role && e.conclusion !== true ? RELAY_TURN_MAX : RELAY_ANSWER_MAX;
  const chars = Array.from(String(e.text ?? ''));
  return chars.length > max ? { ...e, text: chars.slice(0, max).join(''), truncated: true } : e;
}

export function createRelayRuns({
  authedFetch, getConfig, getExtToken, extTokenEmailRaw,
  /** The person's switch AND the release flag. */
  isAllowed,
  /** `{services: [provider], debate: boolean}` — bg/compare.js relayReadiness. */
  readiness,
  /** Is the Slack runner on a job, or on a poll that may bring one? Its own check of `busy` is the other half. */
  otherBusy = () => false,
  /** That poll, to wait out: it takes a moment and usually brings nothing. */
  otherSettled = () => null,
  tabs, windows = null, runtime, alarms,
  onBusy = () => {},
  now = () => Date.now(),
  randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)),
  WebSocketImpl = globalThis.WebSocket,
  setTimeout: setTimeoutImpl = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearTimeoutImpl = (id) => globalThis.clearTimeout(id),
  setInterval: setIntervalImpl = (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: clearIntervalImpl = (id) => globalThis.clearInterval(id),
  blockStore = sessionWakeBlockStore(BLOCK_KEY),
}) {
  /** {ws, email, heardAt, keepalive} */
  let sock = null;
  let ensuring = null;
  /** Asked again while that was going on: the switch or the account may have changed under it. */
  let ensureAgain = false;
  let retryMs = RELAY_RETRY_MIN_MS;
  let retryTimer = null;
  /** An offer is being taken: a second one meanwhile is not. */
  let taking = false;
  /** The run in progress. */
  let active = null;

  const currentEmail = async () => extTokenEmailRaw(await getExtToken()) || null;
  const send = (s, msg) => { try { s.ws.send(JSON.stringify(msg)); } catch { /* closing */ } };
  const busy = (p) => { try { onBusy(p); } catch { /* cosmetic */ } };

  // ── the socket ──────────────────────────────────────────────────────────────────────────────────
  function drop() {
    if (retryTimer !== null) { clearTimeoutImpl(retryTimer); retryTimer = null; }
    const s = sock;
    sock = null;
    if (!s) return;
    if (s.keepalive !== null) clearIntervalImpl(s.keepalive);
    try { s.ws.close(1000, 'off'); } catch { /* already closed */ }
  }
  function retryLater() {
    if (retryTimer !== null) return;
    retryTimer = setTimeoutImpl(() => { retryTimer = null; ensure(); }, retryMs);
    retryMs = Math.min(retryMs * 2, RELAY_RETRY_MAX_MS);
  }
  const block = () => blockStore.set(now() + RELAY_REFUSED_MS).catch(() => {});

  /** Bring the socket in line with the switch and the signed-in account. Safe to call at any time. */
  function ensure() {
    if (ensuring) { ensureAgain = true; return ensuring; }
    ensuring = (async () => {
      do {
        ensureAgain = false;
        try { await ensureNow(); } catch { retryLater(); }
      } while (ensureAgain);
      ensuring = null;   // same tick as the last check, so no call falls between them
    })();
    return ensuring;
  }
  async function ensureNow() {
    if (!await isAllowed()) {
      drop();
      stop();
      await alarms.clear(RELAY_ALARM);
      return;
    }
    if (!await alarms.get(RELAY_ALARM)) await alarms.create(RELAY_ALARM, { periodInMinutes: 1 });
    const email = await currentEmail();
    // Another account signed in: neither its socket nor its run is this one's any more.
    if (active && active.email !== email) stop();
    if (sock && sock.email === email && now() - sock.heardAt < RELAY_STALE_MS) return;
    drop();
    if (!email || !WebSocketImpl || now() < await blockStore.get()) return;
    const config = await getConfig();
    const resp = await request('ticket', undefined, RELAY_FRESH_MS, { requireTokenEmail: email });
    if (!resp || ensureAgain) return;
    if (!resp.ok) { if (resp.status < 500 && resp.status !== 429) await block(); else retryLater(); return; }
    const ticket = resp.body?.ticket;
    if (typeof ticket !== 'string' || !ticket) { retryLater(); return; }
    connect(`${config.serverUrl.replace(/^http/, 'ws')}/api/relay-ws?t=${encodeURIComponent(ticket)}`, email);
  }
  function connect(url, email) {
    const s = { ws: new WebSocketImpl(url), email, heardAt: now(), keepalive: null };
    sock = s;
    s.ws.onopen = () => {
      if (sock !== s) return;
      retryMs = RELAY_RETRY_MIN_MS;
      s.heardAt = now();
      s.keepalive = setIntervalImpl(() => {
        if (now() - s.heardAt >= RELAY_STALE_MS) { ensure(); return; }
        try { s.ws.send('ping'); } catch { /* closing */ }
      }, CSE_WAKE_KEEPALIVE_MS);
    };
    s.ws.onmessage = (ev) => {
      if (sock !== s) return;
      s.heardAt = now();
      if (ev?.data === 'pong') return;
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      onMessage(s, msg).catch(() => {});
    };
    s.ws.onclose = (ev) => {
      if (s.keepalive !== null) clearIntervalImpl(s.keepalive);
      if (sock !== s) return;
      sock = null;
      // Dropped by the cap: another browser took the slot, and reconnecting would only take it back.
      if (ev?.code === CSE_WAKE_REPLACED_CODE) { block(); return; }
      retryLater();
    };
    s.ws.onerror = () => { try { s.ws.close(); } catch { /* onclose follows */ } };
  }

  /** May this socket still speak for the browser: the switch on, and the account it was opened for signed in. */
  async function stands(s) {
    if (await isAllowed() && await currentEmail() === s.email && sock === s) return true;
    ensure();
    return false;
  }

  async function onMessage(s, msg) {
    if (msg?.t === 'stop') { if (active?.run === msg.run) stop(); return; }
    if (msg?.t === 'probe') {
      const late = new Promise((r) => { setTimeoutImpl(() => r(null), RELAY_READY_MS); });
      const r = await Promise.race([stands(s).then(async (ok) => { await otherSettled(); return ok ? readiness() : null; }), late]);
      // Too slow to know is not 「ready」: say nothing and the server moves on.
      if (r) send(s, { t: 'ready', n: msg.n, busy: !!active || taking || otherBusy(), services: r.services, debate: r.debate });
      return;
    }
    if (msg?.t === 'offer' && typeof msg.run === 'string') {
      await otherSettled();
      if (active || taking || otherBusy()) return;   // 🔴 no await from here to `taking`: a Slack poll must see it
      taking = true;
      try {
        if (!await stands(s)) return;
        const taken = { run: msg.run, email: s.email, token: await getExtToken() };
        const at = now();
        let resp;
        try { resp = await post(taken, 'take', {}); } catch { resp = undefined; }
        // This socket's account no longer owns the run (an alias unlinked since it opened): stop answering for it.
        if (resp?.status === 409) { drop(); ensure(); return; }
        if (resp === null || (resp && !resp.ok && resp.status < 500)) return;   // never sent, or refused
        const job = resp?.ok ? resp.body : null;
        // No answer (the server may have handed the run over), slept on it, or signed in as someone else meanwhile: not
        // this browser's to run any more — say so, or the account stays busy until the run counts as lost. Not awaited:
        // nothing runs here, so nothing here is busy.
        if (typeof job?.question !== 'string' || !job.question || !Object.hasOwn(RELAY_LIMIT_MS, job.kind)
          || !await isAllowed() || await currentEmail() !== s.email || now() - at > RELAY_FRESH_MS) {
          deliver(taken, LOST).catch(() => {});
          return;
        }
        start({ ...taken, kind: job.kind, question: job.question, pace: job.pace });
      } finally { taking = false; }
    }
  }

  // ── a run ───────────────────────────────────────────────────────────────────────────────────────
  async function start({ run, email, token, kind, question, pace }) {
    const url = runtime.getURL(`${COMPARE_PAGE}?cse=${newRunNonce(randomBytes)}&mode=${kind}`);
    const a = {
      run, kind, question, pace, email, token, url, tabId: null, admitBy: now() + RUN_ADMIT_WINDOW_MS, admitted: false,
      settled: false, stopping: false, permits: 0, progress: { done: 0, asked: 0 }, entries: [], timers: [], beat: null, over: new AbortController(),
    };
    active = a;
    busy({ done: 0, total: 0 });
    a.beat = setIntervalImpl(() => beat(a), RELAY_BEAT_MS);
    a.timers.push(setTimeoutImpl(() => settle(a, { kind: 'failed', code: 'timeout' }), RELAY_LIMIT_MS[kind]));
    const tab = await openRunTab({ tabs, windows }, url);
    if (Number.isInteger(tab?.id)) a.tabId = tab.id;
    if (a.settled) { await closeRunTab(tabs, a.tabId); return; }   // stopped while the tab was opening
    if (a.tabId === null) { await settle(a, { kind: 'failed', code: 'tab_failed' }); return; }
    a.timers.push(setTimeoutImpl(() => { if (!a.admitted) settle(a, { kind: 'failed', code: 'tab_failed' }); }, RUN_ADMIT_WINDOW_MS));
  }

  /** The compare controller's gate for a `?cse=` port (see run-page.js). null = not ours. */
  function admit(port) {
    const a = active;
    if (!admitsRunPort(a, port, now())) return null;
    a.admitted = true;
    return {
      origin: 'relay', mode: a.kind, pace: a.pace, question: a.question, email: a.email,
      maxSends: a.kind === 'debate' ? RELAY_DEBATE_SENDS : 1,
      permit: () => permit(a),
      /** Aborted when the run ends, whoever ended it: the page may stay open (in front), its messages may not go on. */
      signal: a.over.signal,
      onProgress: (done, asked) => { if (!a.settled && a.kind === 'crosscheck') { a.progress = { done, asked }; busy({ done, total: asked }); } },
      onDebate: (msg) => onDebate(a, msg),
      onSettled: (outcome) => { settle(a, outcome); },
    };
  }

  /** {ok, status, body}, null when another account is signed in (nothing sent); throws when offline or after `ms`. */
  async function request(path, body, ms, auth) {
    const config = await getConfig();
    const ctl = new AbortController();
    let timer = null;
    const late = new Promise((_, reject) => { timer = setTimeoutImpl(() => { ctl.abort(); reject(new Error('relay request timed out')); }, ms); });
    const answer = (async () => {
      const resp = await authedFetch(config, `${config.serverUrl}/api/ext/relay/${path}`, {
        method: 'POST', signal: ctl.signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      }, auth);
      return resp && { ok: resp.ok, status: resp.status, body: await resp.json().catch(() => null) };
    })();
    try { return await Promise.race([answer, late]); } finally { clearTimeoutImpl(timer); }
  }
  const post = (a, path, body, auth = {}) => request(path, { run: a.run, ...body },
    path === 'report' ? RELAY_REPORT_MS : RELAY_FRESH_MS, { requireTokenEmail: a.email, ...auth });

  /** Hand over how a run ended, trying again through an outage. */
  async function deliver(a, body) {
    for (let i = 0; i < RELAY_REPORT_TRIES; i++) {
      let resp;
      try {
        resp = await post(a, 'report', body);
        // Another account signed in: the run's own account still has to hear that it is over, or it stays busy. Told
        // with the token the run was taken under, and without any answers — nor on a later try, whoever is signed in then.
        if (resp === null) {
          body = body.status === 'stopped' ? { status: 'stopped' } : LOST;
          resp = await post(a, 'report', body, { useToken: a.token });
        }
      } catch { resp = undefined; }
      // 4xx = refused for good. Only an outage is worth another try.
      if (resp === null || (resp && resp.status < 500 && resp.status !== 429)) return;
      await new Promise((r) => { setTimeoutImpl(r, RELAY_REPORT_RETRY_MS); });
    }
  }

  /** 🔴 Asked right before every message to an AI. Anything but a clear yes sends nothing. */
  async function permit(a) {
    if (a.settled || !await isAllowed()) return false;
    const at = now();
    try {
      const resp = await post(a, 'permit', { first: a.permits === 0 });
      // Last, and nothing slow after it: the yes must be for this account and for now.
      if (!resp?.ok || await currentEmail() !== a.email || a.settled || now() - at > RELAY_FRESH_MS) return false;
      a.permits += 1;
      return true;
    } catch { return false; }
  }

  async function beat(a) {
    if (a.settled) return;
    try {
      const resp = await post(a, 'report', { status: 'running', progress: a.progress });
      const body = resp?.ok ? resp.body : null;
      if (!body || active !== a) return;
      if (body.stop === true) stop();
      // Out of touch too long: no more messages. A debate ends with the turns it has; the answers of a cross-check
      // are already on their way and still welcome.
      else if (body.status !== 'running' && a.kind === 'debate') settle(a, { kind: 'failed', code: 'relay_refused' });
    } catch { /* offline for a moment: the next one tells */ }
  }

  /** The debate so far, after every turn — a page lost later still leaves these. Its end comes through onSettled. */
  function onDebate(a, msg) {
    if (a.settled || !Array.isArray(msg?.entries)) return;
    a.entries = msg.entries;
    a.progress = { done: Number(msg.sends) || 0, asked: RELAY_DEBATE_SENDS };
    busy({ done: a.progress.done, total: RELAY_DEBATE_SENDS });
  }

  /** The person or the caller called it off, the switch went off, or the account changed. */
  function stop() {
    const a = active;
    if (!a || a.settled) return;
    a.stopping = true;
    settle(a, { kind: 'failed', code: 'aborted' });
  }

  function finalReport(a, outcome) {
    if (outcome.kind === 'result') {
      a.entries = (outcome.columns || []).map((c) => ({
        service: String(c.provider || ''), model: cseModelName(c.model), text: String(c.text || ''),
        ...(c.error_code ? { error: String(c.error_code) } : {}),
      }));
    }
    const entries = a.entries.length ? { entries: a.entries.map(clipEntry) } : {};
    if (a.stopping) return { status: 'stopped', ...entries };
    if (outcome.kind === 'result' && a.entries.length) return { status: 'done', ...entries };
    if (outcome.kind === 'debate' && a.entries.length) return { status: 'done', outcome: outcome.ended, ...entries };
    return { status: 'failed', code: relayFailCode(outcome), ...entries };
  }

  async function settle(a, outcome) {
    if (a.settled) return;
    a.settled = true;
    clearIntervalImpl(a.beat);
    for (const t of a.timers) clearTimeoutImpl(t);
    a.over.abort();
    const body = finalReport(a, outcome);
    try {
      // A stop must really stop: closing the page aborts what is in flight. Otherwise the person may be reading it.
      if (a.stopping && a.tabId !== null) { try { await tabs.remove(a.tabId); } catch { /* already closed */ } }
      else await closeRunTab(tabs, a.tabId);
      await deliver(a, body);
    } finally {
      if (active === a) { active = null; busy(null); }
    }
  }

  function onAlarm(alarm) {
    if (alarm?.name !== RELAY_ALARM) return false;
    ensure();
    return true;
  }

  return {
    ensure, admit, onAlarm, stop,
    get busy() { return !!active || taking; },
    get connected() { return sock?.keepalive != null; },
  };
}
