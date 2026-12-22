// Spends ONE ChatGPT usage-limit reset credit (#3405) — the only code in the extension allowed to.
//
// Reached only through RESET_PASS_CONSUMERS (bg/reset-pass-auto.js), after the person opted in
// (rpAutoChatgpt) AND our server leased this org and observation.
//
// Protocol, captured live on chatgpt.com 2026-12-11 (settings → usage → 「초기화 사용」 → 「확인」,
// Pro account, a `codex_rate_limits` credit):
//   POST /backend-api/wham/rate-limit-reset-credits/consume
//        headers: Authorization: Bearer <session token>, chatgpt-account-id: <account>, JSON
//        {"credit_id":"RateLimitResetCredit_…","redeem_request_id":"<uuid v4>"}
//   200  {"code":"reset","credit":{"id":…,"status":"redeemed","redeemed_at":…},"windows_reset":1}
//   Refusals are ALSO 200 — measured for an already-redeemed id and an unknown id alike:
//        {"code":"no_credit","credit":null,"windows_reset":0}
//   🪤 Unlike Claude, the weekly window RESTARTS: used 4% → 0% and reset_at moved to now + 7 days.
//
// 🔴 Everything is re-read right before the POST, in one run: the session's bearer, /wham/usage
// (its account must be the one whose passes were observed — org.resetAccountId; for a block, a window
// this kind clears must STILL be at 100% — a pass spent by hand since lifts it, batch review 1.58.0 B1; for a last
// chance, the pace rule must STILL pay — the decision may be 2h old and the window may have reset since, #4366),
// and the credit detail (the person may have spent it by hand since). No matching credit → nothing is sent.
//
// The run is ONE self-contained function (chatgptSpendRun) so it can execute in a chatgpt.com tab
// (MAIN world, the page's own cookies) or, with no usable tab, from the service worker with the
// cookie headers the GET collector uses. Writes never fall back after a tab attempt (as bg/api.js).
//
// Outcome contract (bg/reset-pass-auto.js): 'done' only on code "reset" or a redeemed credit;
// 'released' only when nothing was sent, or the answer is an explicit refusal / a 4xx;
// anything else — a 5xx, a dropped connection, an unreadable body — is 'unknown', never retried.
import { CHATGPT_API_BASE, SITE_TAB_PATTERNS } from './constants.js';
import { WINDOW_SPLIT_SECONDS } from './parse-chatgpt.js';
import { isChatgptSessionCookieName, isUsableTab } from '../vendor-ai/sites.js';

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;

/**
 * The whole spend, self-contained (no outer references — it is serialized into a tab).
 * @returns {Promise<{sent:false, code:string} | {sent:true, status:number, body:any} | {sent:true, threw:true}>}
 */
export async function chatgptSpendRun(base, accountId, kind, reason, expiresAt, nowMs, requestId, splitSeconds, expect, extraHeaders) {
  const KIND_OF = { codex_rate_limits: 'full', codex_five_hour: 'five_hour', codex_weekly: 'weekly' };
  const WALL = ['blocked', 'model_blocked'];
  const hx = extraHeaders || {};
  const pre = (code) => ({ sent: false, code });
  const getJson = async (path, headers) => {
    const r = await fetch(base + path, { headers: { ...hx, ...headers, Accept: 'application/json' }, credentials: 'include', cache: 'no-store' });
    if (!r.ok) return { status: r.status, json: null };
    let json = null;
    try { json = await r.json(); } catch { json = null; }
    return { status: r.status, json };
  };
  let token;
  try {
    const s = await getJson('/api/auth/session', {});
    token = s.json && typeof s.json.accessToken === 'string' ? s.json.accessToken : null;
  } catch { return pre('session_failed'); }
  if (!token) return pre('no_session');
  const auth = { Authorization: 'Bearer ' + token, 'chatgpt-account-id': accountId };
  try {
    const u = await getJson('/backend-api/wham/usage', auth);
    const acct = u.json && (u.json.account_id || u.json.user_id);
    if (acct !== accountId) return pre('account_mismatch');
    if (WALL.includes(reason)) {
      // Still blocked? A window at 100% that this kind clears (5h below the split, 7d above; a window
      // without a span may be either). Lifted since the decision → nothing is sent.
      const rl = u.json.rate_limit;
      const clears = (span) => kind === 'full' || typeof span !== 'number' || !(splitSeconds > 0)
        || (kind === 'five_hour' ? span < splitSeconds : kind === 'weekly' && span >= splitSeconds);
      const stuck = [rl && rl.primary_window, rl && rl.secondary_window]
        .some((w) => w && typeof w.used_percent === 'number' && w.used_percent >= 100 && clears(w.limit_window_seconds));
      if (!stuck) return pre('no_longer_blocked');
    } else {
      // lastChancePays (bg/reset-pass-auto-policy.js) on the fresh reading, inlined: this function is serialized into a
      // tab. test/reset-pass-auto-guard.mjs [8] runs both on the same cases. Unreadable or already reset → nothing sent.
      const rl = u.json.rate_limit;
      const list = [rl && rl.primary_window, rl && rl.secondary_window].filter(Boolean);
      // A window without its span could be the weekly one: never judged by the other window instead.
      if (!list.every((w) => typeof w.limit_window_seconds === 'number' && w.limit_window_seconds > 0)) return pre('no_longer_pays');
      const long = list.find((w) => w.limit_window_seconds >= splitSeconds);
      const short = list.find((w) => w.limit_window_seconds < splitSeconds);
      const w = kind === 'five_hour' ? short : kind === 'weekly' ? long : (long || short);
      const spanMs = w ? w.limit_window_seconds * 1000 : 0;
      const leftMs = w && typeof w.reset_at === 'number' ? w.reset_at * 1000 - nowMs : NaN;
      // Nothing used = nothing to clear (e.g. another pass was used by hand while this ran): keep it.
      const pays = !!w && typeof w.used_percent === 'number' && w.used_percent > 0 && leftMs > 0
        && w.used_percent * spanMs >= (spanMs - Math.min(leftMs, spanMs)) * 100;
      if (!pays) return pre('no_longer_pays');
      // A reserved pass (#4181): the same window the decision saw, and no pass used in it since (usage never falls otherwise).
      if (expect && !(typeof expect.used === 'number' && w.used_percent >= expect.used - 5
        && (expect.resets_ms == null || Math.abs(w.reset_at * 1000 - expect.resets_ms) <= 1800000))) return pre('window_reset');
    }
  } catch { return pre('usage_failed'); }
  let credits;
  try {
    const d = await getJson('/backend-api/wham/rate-limit-reset-credits', auth);
    credits = d.json && Array.isArray(d.json.credits) ? d.json.credits : null;
  } catch { return pre('detail_failed'); }
  if (!credits) return pre('detail_failed');
  const cands = credits.filter((c) => c && typeof c.id === 'string' && c.id
    && c.status === 'available' && c.is_supported_by_plan !== false
    && KIND_OF[c.reset_type] === kind
    && typeof c.expires_at === 'string' && Date.parse(c.expires_at) > nowMs);
  let pick = null;
  if (WALL.includes(reason)) {
    for (const c of cands) if (!pick || Date.parse(c.expires_at) < Date.parse(pick.expires_at)) pick = c;
  } else {
    const want = Date.parse(expiresAt);
    pick = Number.isFinite(want) ? (cands.find((c) => Date.parse(c.expires_at) === want) || null) : null;
  }
  if (!pick) return pre('no_credit_match');
  let r;
  try {
    r = await fetch(base + '/backend-api/wham/rate-limit-reset-credits/consume', {
      method: 'POST',
      headers: { ...hx, ...auth, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ credit_id: pick.id, redeem_request_id: requestId }),
      credentials: 'include', cache: 'no-store',
    });
  } catch { return { sent: true, threw: true }; }
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  return { sent: true, status: r.status, body };
}

/** A run result → { outcome, code }. */
export function chatgptSpendOutcome(res) {
  if (!res || typeof res !== 'object') return { outcome: 'unknown', code: 'no_result' };
  if (res.sent === false) return { outcome: 'released', code: CODE_RE.test(res.code || '') ? res.code : 'not_sent' };
  if (res.threw || !Number.isInteger(res.status)) return { outcome: 'unknown', code: 'send_failed' };
  const b = res.body && typeof res.body === 'object' ? res.body : null;
  const code = b && typeof b.code === 'string' && CODE_RE.test(b.code) ? b.code : null;
  if (res.status === 200 && b) {
    if (code === 'reset' || b.credit?.status === 'redeemed') return { outcome: 'done', code: code || 'redeemed' };
    if (b.credit === null && b.windows_reset === 0 && code) return { outcome: 'released', code };
    return { outcome: 'unknown', code: code || 'unreadable' };
  }
  if (res.status >= 400 && res.status < 500) return { outcome: 'released', code: `http_${res.status}` };
  return { outcome: 'unknown', code: `http_${res.status}` };
}

/** Cookie headers for the service-worker run (no tab), as bg/api-chatgpt.js builds them. null = no session. */
async function cookieHeaders() {
  const cookies = await chrome.cookies.getAll({ url: CHATGPT_API_BASE });
  if (!cookies.some((c) => isChatgptSessionCookieName(c.name))) return null;
  return { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '), Referer: `${CHATGPT_API_BASE}/`, Origin: CHATGPT_API_BASE };
}

/**
 * The RESET_PASS_CONSUMERS.chatgpt contract: ({ org, kind, reason, expires_at }) → { outcome, code }.
 * deps.now / deps.uuid / deps.run for tests.
 */
export async function consumeChatGPTResetPass({ org, kind, reason, expires_at: expiresAt, expect } = {}, deps = {}) {
  const accountId = org?.resetAccountId;
  if (typeof accountId !== 'string' || !ACCOUNT_RE.test(accountId) || accountId === 'unknown') return { outcome: 'released', code: 'no_account' };
  const nowMs = Number.isFinite(deps.now) ? deps.now : Date.now();
  const requestId = typeof deps.uuid === 'function' ? deps.uuid() : crypto.randomUUID();
  const args = [CHATGPT_API_BASE, accountId, kind, reason ?? null, expiresAt ?? null, nowMs, requestId, WINDOW_SPLIT_SECONDS, expect ?? null];
  if (typeof deps.run === 'function') return chatgptSpendOutcome(await deps.run(args));

  let tabs = [];
  try { tabs = (await chrome.tabs.query({ url: SITE_TAB_PATTERNS.chatgpt })).filter(isUsableTab); } catch { tabs = []; }
  if (tabs.length) {
    let res;
    try {
      const out = await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, world: 'MAIN', func: chatgptSpendRun, args: [...args, null] });
      res = out?.[0]?.result;
    } catch { return { outcome: 'unknown', code: 'tab_failed' }; }
    return chatgptSpendOutcome(res);
  }
  let hx;
  try { hx = await cookieHeaders(); } catch { hx = null; }
  if (!hx) return { outcome: 'released', code: 'no_session' };
  try { return chatgptSpendOutcome(await chatgptSpendRun(...args, hx)); }
  catch { return { outcome: 'unknown', code: 'throw' }; }
}
