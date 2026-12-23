// Auto-use of usage-limit reset passes — the pure decision (#3405, parent #2092).
//
// The user opts in per service; nothing here runs for anyone who did not. Two rules decide WHEN a
// pass is spent (user decision 2026-12-10):
//   ① blocked     — a window is at its limit and clearNowCall (the one 「clear it now」 judgement every
//                   surface uses) says a pass should clear it. A weekly pass keeps resets_at and only
//                   empties the usage, so it is worth the most against a block (plan §6-1).
//                   A Claude model pass (「Fable 초기화」) is spent the same way when modelPassClearsNow.
//   ② last chance — a usable pass expires within RP_AUTO_LAST_CHANCE_MS and was never needed. It is
//                   spent at the LAST hour this browser is likely to be running before it lapses —
//                   the user's Chrome may be closed when it actually expires.
//
// "Likely running" is learned from this browser itself: every collection cycle stamps its hour
// (recordPresence), and an hour of the week counts as likely when the browser ran in that hour in at
// least RP_AUTO_PRESENCE_MIN of the past weeks observed. No history → no later hour is likely → the
// pass is spent at the first cycle inside the window (never wasted for want of data). A browser that
// was closed through the planned hour spends it on the first cycle after it starts again — the
// planned time has passed by then, so `now >= planned` holds.
//
// 🪤 ChatGPT is different (#3439, measured 2026-12-11): using a credit RESTARTS the window from that
// moment (reset_at → now + span), where a Claude pass keeps resets_at. Spending at used u% with
// fraction e of the window elapsed trades u% of capacity now for pushing every later refill back by
// (1 − e) of a window — a net gain only when u ≥ e·100, i.e. when the person is using it faster than
// the window's clock. So for ChatGPT the last-chance rule also needs lastChancePays (the blocked
// rule is u = 100, which always pays). Unknown usage → no last-chance spend.
//
// 🪤 ChatGPT's usable count (`applicable_available_count`) is NOT "may be used": it is 1 only while a
// limit is at 100% and 0 for everyone else (1,102 accounts, 2026-12-22), yet a pass was used at 4%
// (2026-12-11). Requiring it made the last-chance rule never fire for ChatGPT (#4366), so there a held,
// unexpired pass is enough; the blocked rule keeps reading it (at a wall it is right).
//
// 🔴 ZERO chrome.*: unit-tested under plain Node. The only import is the pure pass model.
import {
  blockedSlotsOf, clearNowCall, isPassCount, liveResetPasses, modelPassClearsNow, orgHistory, passKindClears,
  pastWeeklyBlocks, RESET_PASS_TICKETS_MAX,
} from './reset-pass-model.js';

const HOUR_MS = 3600000;
const WEEK_HOURS = 168;
export const RP_AUTO_LAST_CHANCE_MS = 48 * HOUR_MS;
// Inside this, spend now whatever the presence history says (a cycle may not come again in time).
export const RP_AUTO_FINAL_MARGIN_MS = 2 * HOUR_MS;
// A planned hour must END this long before the pass expires — room for one more collection cycle.
export const RP_AUTO_SLOT_LEAD_MS = HOUR_MS;
export const RP_AUTO_PRESENCE_MIN = 0.5;
export const RP_AUTO_PRESENCE_WEEKS = 4;
const PRESENCE_KEEP_HOURS = RP_AUTO_PRESENCE_WEEKS * WEEK_HOURS;
// Narrowest pass first: a five_hour pass for a 5h block keeps the full pass for a weekly one.
const BLOCKED_KIND_ORDER = ['five_hour', 'weekly', 'full'];

const hourOf = (ms) => Math.floor(ms / HOUR_MS);
// The server's claim_key contract: ^[A-Za-z0-9_.:|+-]{1,200}$ (routes/ext-reset-pass-auto.ts). A model
// name with a space must not make every claim a 400 — and so never spend.
export const RP_AUTO_CLAIM_RE = /^[A-Za-z0-9_.:|+-]{1,200}$/;
const claimKey = (s) => s.replace(/[^A-Za-z0-9_.:|+-]/g, '_').slice(0, 200);

/** The presence stamps with this hour added, deduplicated, oldest dropped past the kept weeks. */
export function recordPresence(stamps, nowMs) {
  const now = hourOf(nowMs);
  const keep = new Set();
  for (const h of Array.isArray(stamps) ? stamps : []) {
    if (Number.isInteger(h) && h <= now && now - h < PRESENCE_KEEP_HOURS) keep.add(h);
  }
  keep.add(now);
  return [...keep].sort((a, b) => a - b);
}

/**
 * Share of the observed past weeks in which this browser ran during the same hour of the week as
 * `hour`. A week counts as observed only when the history reaches back that far. null = no week
 * observed (no evidence either way).
 */
export function presenceShare(stamps, hour) {
  const list = Array.isArray(stamps) ? stamps.filter(Number.isInteger) : [];
  if (!list.length) return null;
  const set = new Set(list);
  const first = Math.min(...list);
  let observed = 0, hits = 0;
  for (let k = 1; k <= RP_AUTO_PRESENCE_WEEKS; k++) {
    const h = hour - k * WEEK_HOURS;
    if (h < first) break;
    observed++;
    if (set.has(h)) hits++;
  }
  return observed ? hits / observed : null;
}

/**
 * When to spend a pass expiring at `expiresMs`: the start of the latest hour, ending at least
 * RP_AUTO_SLOT_LEAD_MS before expiry, in which this browser is likely running — or `nowMs` when no
 * later hour is likely (or the current hour is the last likely one).
 */
export function plannedUseAt(expiresMs, stamps, nowMs) {
  if (!Number.isFinite(expiresMs)) return nowMs;
  const first = hourOf(nowMs);
  const last = hourOf(expiresMs - RP_AUTO_SLOT_LEAD_MS) - 1;  // slot [h, h+1h) ends ≤ expiry − lead
  for (let h = last; h > first; h--) {
    const p = presenceShare(stamps, h);
    if (p !== null && p >= RP_AUTO_PRESENCE_MIN) return h * HOUR_MS;
  }
  return nowMs;
}

const usableOf = (live, kind) => isPassCount(live?.usable_by_kind?.[kind]) && live.usable_by_kind[kind] > 0;

/** Earliest unexpired ticket of `kind` — the pass the consumer is asked to spend. */
function earliestTicket(live, kind, nowMs) {
  for (const t of Array.isArray(live?.tickets) ? live.tickets : []) {
    if (t && t.kind === kind && Date.parse(t.expires_at) > nowMs) return t;
  }
  return null;
}

// The window a pass of each kind is judged against for the pace rule — the longest it restarts.
const PACE_WINDOW_OF = { full: ['seven_day', 'five_hour'], weekly: ['seven_day'], five_hour: ['five_hour'] };
// Least usage (%) of the window a Claude pass clears for "it expires soon" to be worth an alert (#4181): of the
// 2026-12-11 batch a third of the holders never passed 50% — an unused pass cost them nothing.
export const RP_TELL_MIN_USED = 50;

// 🔴 Copied verbatim (types aside) to worker/src/utils/reset-pass-pace.ts for the server's "Chrome is closed"
// alert (#3442) — edit here first, then copy. test/reset-pass-auto-guard.mjs [2c] compares the texts.
// ── copied block (begin) ──
/**
 * The window a pass of `kind` is judged against: the first of PACE_WINDOW_OF[kind] that is there at all.
 * A window that is there but only partly readable yields null — it is never bypassed by a shorter one.
 */
export function paceWindowFor(kind, windows) {
  for (const slot of PACE_WINDOW_OF[kind] || []) {
    const w = windows?.[slot];
    const hasUsed = typeof w?.used === 'number' && Number.isFinite(w.used);
    const hasReset = Number.isFinite(w?.resetsAtMs);
    const hasSpan = w?.spanMs > 0 && Number.isFinite(w.spanMs);
    if (!hasUsed && !hasReset && !hasSpan) continue;
    return hasUsed && hasReset && hasSpan ? w : null;
  }
  return null;
}

/**
 * ChatGPT pace rule (#3439): does spending a pass of `kind` now beat letting it lapse, given that it
 * restarts the window? `windows[slot] = { used, resetsAtMs, spanMs }`. True only when the window's
 * used percent ≥ the percent of it already elapsed. Missing / unreadable numbers → false.
 */
export function lastChancePays(kind, windows, nowMs) {
  const w = paceWindowFor(kind, windows);
  if (!w) return false;
  const left = Math.min(Math.max(w.resetsAtMs - nowMs, 0), w.spanMs);
  // used% ≥ elapsed%, cross-multiplied so an exact tie is not lost to float division.
  return w.used * w.spanMs >= (w.spanMs - left) * 100;
}

/**
 * Is a pass of `kind` that is about to lapse worth telling the person about NOW (#4181)? ChatGPT: the pace rule.
 * Claude keeps the reset time, so a pass never costs anything — but it only gives back what was used: below
 * RP_TELL_MIN_USED percent of the window it clears there is nothing to act on. A full pass is judged on the week,
 * but a 5-hour limit that is blocking right now counts too. Unknown usage → false.
 */
export function expiringPassPays(provider, kind, windows, nowMs) {
  if (provider === 'chatgpt') return lastChancePays(kind, windows, nowMs);
  let least = RP_TELL_MIN_USED;
  for (const slot of PACE_WINDOW_OF[kind] || []) {
    const w = windows?.[slot];
    if (typeof w?.used !== 'number' || !Number.isFinite(w.used)) continue;
    if (w.used >= least && !(w.resetsAtMs <= nowMs)) return true;
    least = 100;
  }
  return false;
}
// ── copied block (end) ──

/** The pace-rule windows of a ChatGPT org from its collected fields (bg/collect-chatgpt.js). */
export function chatgptPaceWindows(org) {
  const one = (used, resetsAt, spanS) => ({ used, resetsAtMs: Date.parse(resetsAt || ''), spanMs: Number(spanS) * 1000 });
  return { seven_day: one(org?.d7, org?.resetsAt7d, org?.w7s), five_hour: one(org?.h5, org?.resetsAt5h, org?.w5s) };
}

/**
 * The decision for ONE org (one Claude org / one ChatGPT account).
 *
 * @param {object}   a
 * @param {object}   a.live        liveResetPasses(org.resetPasses) — expired passes already taken out
 * @param {string[]} a.blocked     blockedSlotsOf(org)
 * @param {boolean}  a.clearNow    clearNowCall(live, blocked, …) for this org
 * @param {Array}    a.scopedLimits org.additionalLimits ({name, used}) — Claude model passes
 * @param {number[]} a.presence    recordPresence stamps
 * @param {object}  [a.paceWindows] ChatGPT only (chatgptPaceWindows) — its presence marks a ChatGPT
 *                                  org here: a pass restarts its window, so
 *                                  last chance also needs lastChancePays. Absent (Claude) = no pace rule.
 * @param {number}   a.nowMs
 * @returns {null | {action:'use', kind, reason, expires_at, claim}
 *                | {action:'wait', kind, reason:'last_chance', expires_at, at}}
 */
export function decideAutoUse({ live, blocked, clearNow, scopedLimits, presence, nowMs, paceWindows }) {
  if (!live || live.known !== true || live.kinds_known !== true || !isPassCount(live.available) || live.available < 1) return null;
  const slots = Array.isArray(blocked) ? blocked : [];
  const use = (kind, reason, ticket, extra = '') => ({
    action: 'use', kind, reason, expires_at: ticket?.expires_at ?? null,
    // The claim names the decision AND the observation it was made from (observed_at). It holds no
    // count: two browsers with different stale counts must not look like different decisions —
    // which ones may spend is the server's call, by observation time (R1-B1). A later observation
    // (after a spend) is a new decision, so a second block in the same cycle can use the next pass.
    claim: claimKey(`${reason}|${kind}|${ticket?.expires_at ?? ''}|${extra}|o${Number(live.observed_at) || 0}`),
  });

  // ① blocked — clearNowCall already said a usable pass clears every blocked slot.
  if (clearNow === true && slots.length) {
    for (const kind of BLOCKED_KIND_ORDER) {
      if (usableOf(live, kind) && passKindClears(kind, slots)) {
        return use(kind, 'blocked', earliestTicket(live, kind, nowMs), [...slots].sort().join('+'));
      }
    }
  }
  // ① a model limit at its wall, no account window blocked (modelPassClearsNow's own condition).
  for (const limit of Array.isArray(scopedLimits) ? scopedLimits : []) {
    if (modelPassClearsNow(live, limit, slots)) {
      return use('model', 'model_blocked', earliestTicket(live, 'model', nowMs), limit.name);
    }
  }
  // ② last chance — earliest-expiring usable pass inside the window (tickets are earliest-first).
  for (const t of Array.isArray(live.tickets) ? live.tickets : []) {
    const exp = Date.parse(t?.expires_at);
    if (!Number.isFinite(exp) || exp <= nowMs) continue;
    if (exp - nowMs > RP_AUTO_LAST_CHANCE_MS) break;
    // ChatGPT (paceWindows): the usable count says nothing below 100% — see the header (#4366).
    if (!paceWindows && !usableOf(live, t.kind)) continue;
    if (paceWindows && !lastChancePays(t.kind, paceWindows, nowMs)) continue;
    const at = exp - nowMs <= RP_AUTO_FINAL_MARGIN_MS ? nowMs : plannedUseAt(exp, presence, nowMs);
    if (nowMs >= at) return use(t.kind, 'last_chance', t);
    return { action: 'wait', kind: t.kind, reason: 'last_chance', expires_at: t.expires_at, at };
  }
  return null;
}

// ── One collection cycle: which orgs to spend a pass for (bg/reset-pass-auto.js executes) ─────────

// storage.sync toggle per provider (RP_AUTO_DEFAULTS in bg/constants.js — both off).
export const RP_AUTO_PREF_KEYS = Object.freeze({ claude: 'rpAutoClaude', chatgpt: 'rpAutoChatgpt' });
// After an attempt, this org is left alone until a collection had time to show the result.
export const RP_AUTO_ATTEMPT_HOLD_MS = 30 * 60 * 1000;
// A claim the server released (the spend never reached the provider) may be tried this many times.
export const RP_AUTO_MAX_ATTEMPTS = 3;
// Outcomes after which this org's passes may have changed: no new decision until a collection made
// AFTER that attempt (R1-B2 — a stale collectedOrgs whose reason flipped from blocked to last_chance
// spent a second pass). 'taken' = another browser holds the lease — it may have spent.
const NEEDS_FRESH_DATA = new Set(['pending', 'unknown', 'done', 'taken']);

/**
 * @param {object}   a
 * @param {object[]} a.orgs       collectedOrgs (every provider)
 * @param {object}   a.prefs      storage.sync values of RP_AUTO_PREF_KEYS
 * @param {object}   a.state      rpAutoState: `${provider}:${uuid}` → { at, claim, outcome, attempts }
 * @param {object[]} a.history    usage history rows (orgHistory input) — for clearNowCall's past blocks
 * @param {number[]} a.presence   recordPresence stamps
 * @param {(p:string)=>boolean} a.canConsume  a consumer exists for this provider
 * @returns {{key, provider, org, decision, observedMs}[]}
 */
export function planAutoRun({ orgs, prefs, state, history, presence, nowMs, canConsume }) {
  const out = [];
  for (const org of Array.isArray(orgs) ? orgs : []) {
    const provider = (org && org.provider) || 'claude';
    const pref = RP_AUTO_PREF_KEYS[provider];
    if (!org || !org.uuid || !pref || prefs?.[pref] !== true || !canConsume(provider)) continue;
    const key = `${provider}:${org.uuid}`;
    const prev = state?.[key];
    if (prev && Number.isFinite(prev.at) && nowMs - prev.at < RP_AUTO_ATTEMPT_HOLD_MS) continue;
    const observedMs = Number(org.resetPasses?.observed_at);
    if (!Number.isFinite(observedMs)) continue;
    if (prev && NEEDS_FRESH_DATA.has(prev.outcome) && !(observedMs > prev.at)) continue;
    const live = liveResetPasses(org.resetPasses, nowMs);
    const blocked = blockedSlotsOf(org);
    let clearNow = false;
    if (blocked.length) {
      const past = pastWeeklyBlocks(orgHistory(history || [], org.uuid, provider === 'claude' && !!org.isPrimary), nowMs);
      clearNow = clearNowCall(live, blocked, Date.parse(org.resetsAt5h || ''), Date.parse(org.resetsAt7d || ''), past, nowMs);
    }
    const decision = decideAutoUse({
      live, blocked, clearNow, presence, nowMs,
      scopedLimits: provider === 'claude' ? org.additionalLimits : [],
      paceWindows: provider === 'chatgpt' ? chatgptPaceWindows(org) : undefined,
    });
    if (decision?.action !== 'use') continue;
    // The same claim again: only after the server released it (the spend never reached the
    // provider), and only a few times. An unknown outcome is never retried — it may have spent.
    if (prev && prev.claim === decision.claim
      && !(prev.outcome === 'released' && (prev.attempts || 0) < RP_AUTO_MAX_ATTEMPTS)) continue;
    // observed_ms goes to the server, which grants only data collected after the org's last spend
    // from ANY browser (routes/ext-reset-pass-auto.ts, R1-B1).
    out.push({ key, provider, org, decision, observedMs });
  }
  return out;
}

// ── The same switches set from the phone app (#4390) ──────────────────────────────────────────────
//
// The server holds the account's last word (services/rp-auto-remote.ts); this browser keeps the list it last heard, per account,
// and lays it over the switches without changing them. 🔴
//   - "on" from the app is only a reason to ask: the lease names the word (`app_ms`) and the server grants it only while that
//     is still the account's word — an old list, another account or a removed link can never use a pass;
//   - "off" waiting to be told counts here at once, whatever the list says. Turned off while signed out: for whoever signs in next;
//   - a server that names no list (the feature is off there) has not heard an "off" either: it goes on waiting, is not told every
//     cycle, and does not stand against the switch being turned on again on another computer;
//   - a switch turned off under an "on" from the app wins too (another computer, an older version: no list is needed to stop).

export const RP_AUTO_WORDS_KEY = 'rpAutoWords';   // { [email]: { claude?: { on, set_ms, bare }, chatgpt?: … } }
export const RP_AUTO_OFFS_KEY = 'rpAutoOffs';     // { claude?: { [email | '*']: id }, chatgpt?: … }
export const RP_AUTO_MOVE_KEY = 'rpAutoMove';     // changes with every move of a switch here
export const RP_AUTO_NOLIST_KEY = 'rpAutoNoList';  // true = the server's last answer named no list
export const RP_AUTO_LOCAL_DEFAULTS = Object.freeze({ [RP_AUTO_WORDS_KEY]: null, [RP_AUTO_OFFS_KEY]: null, [RP_AUTO_MOVE_KEY]: null, [RP_AUTO_NOLIST_KEY]: false });
const ANYONE = '*';
const UNWRITTEN = '!';   // the switch itself is not turned off yet (or could not be): it says nothing about a later "on"
const PROVIDERS = Object.keys(RP_AUTO_PREF_KEYS);

/** The "off"s waiting that count for `email`: `{ provider: { [who]: id } }`. */
export function offsFor(offs, email) {
  const out = {};
  for (const p of PROVIDERS) {
    const mine = Object.entries(offs?.[p] || {}).filter(([who]) => who === ANYONE || who === email);
    if (mine.length) out[p] = Object.fromEntries(mine);
  }
  return out;
}

/** Adds the waiting "off" of `email` (null = signed out), or drops what a switch turned on again makes void. */
export function waitOff(offs, provider, email, off) {
  const { [email || ANYONE]: _mine, [ANYONE]: any, ...rest } = offs?.[provider] || {};
  return { ...offs, [provider]: off ? { ...rest, ...(any ? { [ANYONE]: any } : {}), [email || ANYONE]: `${UNWRITTEN}${Date.now()}.${Math.random()}` } : rest };
}
/** …once the switch itself is written. */
export const writtenOff = (offs, provider) => ({ ...offs, [provider]: Object.fromEntries(Object.entries(offs?.[provider] || {}).map(([who, id]) => [who, id.replace(UNWRITTEN, '')])) });

/** The services whose switch itself could not be turned off yet, though the person did (`offs` = offsFor's answer). */
export const unwrittenOffs = (offs) => Object.keys(offs).filter((p) => Object.values(offs[p]).some((id) => id.startsWith(UNWRITTEN)));

/** Without the ones the server has now taken (`told` = offsFor's answer when they were sent) — never one the switch still contradicts. */
export function forgetOffs(offs, told) {
  return Object.fromEntries(PROVIDERS.map((p) => [p, Object.fromEntries(Object.entries(offs?.[p] || {}).filter(([who, id]) => told[p]?.[who] !== id || id.startsWith(UNWRITTEN)))]));
}

const wordsFor = (words, email) => (email && words && Object.hasOwn(words, email) && words[email]) || {};

/** One service's switch for `email`: `{ on, app_ms }` — `app_ms` = the app's word it is on by, null when on by the switch. */
function switchOf({ sync, local, email }, provider) {
  const bare = sync?.[RP_AUTO_PREF_KEYS[provider]] === true;
  const noList = local?.[RP_AUTO_NOLIST_KEY] === true, off = offsFor(local?.[RP_AUTO_OFFS_KEY], email)[provider];
  if (off) return { on: noList && bare && !Object.values(off).some((id) => id.startsWith(UNWRITTEN)), app_ms: null };
  const w = wordsFor(local?.[RP_AUTO_WORDS_KEY], email)[provider];
  if (!w || (noList && w.on)) return { on: bare, app_ms: null };
  const on = w.on === true && !(w.bare === true && !bare);
  return { on, app_ms: on ? w.set_ms : null };
}

/** The switches as they count for `email`, in RP_AUTO_PREF_KEYS' shape. */
export const effectiveAutoPrefs = (state) => Object.fromEntries(PROVIDERS.map((p) => [RP_AUTO_PREF_KEYS[p], switchOf(state, p).on]));
/** `{ provider: app_ms }` for the ones on by the app's word. */
export const appWordsInUse = (state) => Object.fromEntries(PROVIDERS.map((p) => [p, switchOf(state, p).app_ms]).filter(([, ms]) => ms));

/**
 * The server's list as this browser keeps it. No list → what was heard stays (an "on" is not used meanwhile, but what its `bare`
 * says of a switch turned off since is still needed when the list is back), but for an "off" of `turnedOn`, just turned on here.
 */
export function hearWords({ words, sync, email, auto, turnedOn = null }) {
  const had = wordsFor(words, email), out = {};
  if (!Array.isArray(auto)) {
    for (const p of PROVIDERS) {
      if (!had[p] || (p === turnedOn && !had[p].on)) continue;
      // Turned on here over an "on": the switch under it is on now, and turned off later it must still win (R7-B1).
      out[p] = p === turnedOn ? { ...had[p], bare: true } : had[p];
    }
    return { ...words, [email]: out };
  }
  for (const w of auto) {
    if (!w || !PROVIDERS.includes(w.provider) || typeof w.on !== 'boolean' || !(Number.isSafeInteger(w.set_ms) && w.set_ms > 0)) continue;
    const old = had[w.provider];
    // `bare` = the switch under it when this word was first heard.
    out[w.provider] = { on: w.on, set_ms: w.set_ms, bare: old?.set_ms === w.set_ms ? old.bare : sync?.[RP_AUTO_PREF_KEYS[w.provider]] === true };
  }
  return { ...words, [email]: out };
}

/** What to tell the server, and its signature — sent when that changes. Without a word from the app it is the one older versions stored. */
export function autoReport(state) {
  const prefs = effectiveAutoPrefs(state), applied = appWordsInUse(state);
  const body = Object.fromEntries(PROVIDERS.map((p) => [p, prefs[RP_AUTO_PREF_KEYS[p]]]));
  const onOff = PROVIDERS.map((p) => (body[p] ? 1 : 0)).join('');
  const any = Object.keys(applied).length > 0;
  return { sig: any ? `${onOff}|${PROVIDERS.map((p) => applied[p] || 0).join(',')}|${state.email}` : onOff, body: { ...body, ...(any ? { applied } : {}) } };
}

// ── Reservations (#4181): a pass the person asked for from the phone app ──────────────────────────
//
// The tap was the consent for that ONE pass, so no opt-in toggle is read here. The person decided on a reading, though,
// and this runs later: the pass must still be held, the window it was about must not have reset since, and for ChatGPT it
// must still pay. Otherwise the reservation is refused with why — never "used anyway".

/** Mirrors the server's clock-skew margin (routes/ext-reset-pass-auto.ts RP_AUTO_CLOCK_SKEW_MS). */
export const RP_RESERVED_SKEW_MS = 5 * 60 * 1000;
/** Two readings of one window's reset time this close are the same window. */
const RP_RESERVED_SAME_WINDOW_MS = 30 * 60 * 1000;
/** Readings of one window differ by rounding; a used pass moves them far more. */
const RP_RESERVED_USED_SLACK = 5;
/** Ask at every cycle while the app would offer a reservation; otherwise a pass holder asks this rarely. */
export const RP_RESERVED_IDLE_POLL_MS = 6 * HOUR_MS;
/** …and never more often than this, nor within this of an answer that the feature is off. */
export const RP_RESERVED_MIN_POLL_MS = 8 * 60 * 1000;
export const RP_RESERVED_OFF_POLL_MS = 2 * HOUR_MS;
/** The app offers one inside 48 hours of expiry, by its own clock. */
const RP_RESERVED_SOON_MS = RP_AUTO_LAST_CHANCE_MS + HOUR_MS;

/** Should this cycle ask the server for reservations? Never for someone holding no pass. */
export function shouldAskReservations({ orgs, lastAskedMs, waiting, off, nowMs }) {
  const since = Number.isFinite(lastAskedMs) ? nowMs - lastAskedMs : Infinity;
  if (since < (off === true ? RP_RESERVED_OFF_POLL_MS : RP_RESERVED_MIN_POLL_MS)) return false;
  let holds = false;
  for (const org of Array.isArray(orgs) ? orgs : []) {
    if (!org || !org.uuid || !RP_AUTO_PREF_KEYS[org.provider || 'claude']) continue;
    const live = liveResetPasses(org.resetPasses, nowMs);
    if (live?.known !== true || !isPassCount(live.available) || live.available < 1) continue;
    holds = true;
    const soon = (Array.isArray(live.tickets) ? live.tickets : []).some((t) => Date.parse(t?.expires_at) - nowMs <= RP_RESERVED_SOON_MS);
    const wall = blockedSlotsOf(org).length > 0 || (Array.isArray(org.additionalLimits) ? org.additionalLimits : []).some((l) => l?.used >= 100);
    if (soon || wall) return true;
  }
  if (!holds && !waiting) return false;
  return waiting === true || since >= RP_RESERVED_IDLE_POLL_MS;
}

/**
 * What this browser reads now of the window a pass is about: `{ used, resets_ms }`, and when that window began. The consumer compares it with a fresh
 * reading right before the use — usage only falls inside one window when some pass was used (R1).
 */
function reservedReading(org, r, live) {
  if (r.kind === 'model') {
    const l = (Array.isArray(org.additionalLimits) ? org.additionalLimits : []).find((x) => x && x.name === live.model_name);
    const at = Date.parse(l?.resetsAt || '');
    return { used: typeof l?.used === 'number' ? l.used : null, resets_ms: null, began: Number.isFinite(at) ? at - WEEK_HOURS * HOUR_MS : null };
  }
  for (const slot of PACE_WINDOW_OF[r.kind] || []) {
    const used = slot === 'seven_day' ? org.d7 : org.h5;
    const at = Date.parse((slot === 'seven_day' ? org.resetsAt7d : org.resetsAt5h) || '');
    if (typeof used !== 'number' && !Number.isFinite(at)) continue;
    const span = Number(slot === 'seven_day' ? org.w7s : org.w5s) * 1000 || (slot === 'seven_day' ? WEEK_HOURS : 5) * HOUR_MS;
    return { used: typeof used === 'number' ? used : null, resets_ms: Number.isFinite(at) ? at : null, began: Number.isFinite(at) ? at - span : null };
  }
  return { used: null, resets_ms: null, began: null };
}

/** One reservation against this browser's reading of its account: `use`, `refuse` (with the server's code) or `wait`. */
export function decideReserved(r, org, nowMs) {
  const provider = org.provider || 'claude';
  const observed = Number(org.resetPasses?.observed_at);
  if (!Number.isFinite(observed) || !(observed > r.created_ms + RP_RESERVED_SKEW_MS)) return { action: 'wait' };
  if (r.resets_ms != null && nowMs >= r.resets_ms) return { action: 'refuse', code: 'window_reset' };
  const live = liveResetPasses(org.resetPasses, nowMs);
  if (live?.known === true && live.available === 0) return { action: 'refuse', code: 'pass_gone' };
  if (live?.known !== true || live.kinds_known !== true || !Array.isArray(live.tickets)) return { action: 'wait' };
  const ticket = live.tickets.find((t) => t && t.kind === r.kind && Date.parse(t.expires_at) === r.expires_ms);
  // A full list may leave passes out; only a complete one proves the pass is gone.
  if (!ticket) return live.tickets.length < RESET_PASS_TICKETS_MAX ? { action: 'refuse', code: 'pass_gone' } : { action: 'wait' };
  const { began, ...reading } = reservedReading(org, r, live);
  // The window running now began after the tap: whatever it reads — even blocked again — is not what was reserved for (R1-B2).
  if (began != null && began > r.created_ms + RP_RESERVED_SAME_WINDOW_MS) return { action: 'refuse', code: 'window_reset' };
  if (r.resets_ms != null && reading.resets_ms != null && Math.abs(reading.resets_ms - r.resets_ms) > RP_RESERVED_SAME_WINDOW_MS) return { action: 'refuse', code: 'window_reset' };
  // Not read this time (the limit is missing from the answer): that says nothing about the moment — never a refusal (R3-B1).
  if (reading.used === null || began === null) return { action: 'wait' };
  // Usage only falls inside one window when a pass was used — by hand, since the tap (deploy-1.59.23 F1).
  if (typeof r.used_pct === 'number' && reading.used < r.used_pct - RP_RESERVED_USED_SLACK) return { action: 'refuse', code: 'already_used' };
  // With time left on the pass it was reserved to lift a block. No block any more → that moment has passed (R1-B2: a model
  // limit has no reset time in the app, so this is the only thing that tells).
  if (r.expires_ms - nowMs > RP_RESERVED_SOON_MS) {
    const slots = blockedSlotsOf(org);
    const wall = r.kind === 'model' ? reading.used >= 100 : passKindClears(r.kind, slots);
    if (!wall) return { action: 'refuse', code: 'window_reset' };
  }
  if (provider === 'chatgpt') {
    if (!lastChancePays(r.kind, chatgptPaceWindows(org), nowMs)) return { action: 'refuse', code: 'no_longer_pays' };
  } else if (!usableOf(live, r.kind)) return { action: 'wait' };
  return { action: 'use', decision: {
    action: 'use', kind: r.kind, reason: 'reserved', expires_at: ticket.expires_at,
    claim: claimKey(`reserved|${r.kind}|${ticket.expires_at}|${r.id}|o${observed}`), expect: reading,
  } };
}

/** The server's list → rows of the shape decideReserved reads; anything else is dropped. */
export function sanitizeReservations(raw) {
  const int = (v) => Number.isSafeInteger(v) && v > 0;
  return (Array.isArray(raw) ? raw : []).filter((r) => r && int(r.id) && RP_AUTO_PREF_KEYS[r.provider] && typeof r.org_key === 'string' && r.org_key
    && ['full', 'five_hour', 'weekly', 'model'].includes(r.kind) && int(r.expires_ms) && int(r.created_ms) && (r.resets_ms == null || int(r.resets_ms))).slice(0, 10);
}

/**
 * Which reservations to use now and which to refuse. `held` = every account with one: the automatic rule stands down there,
 * or it uses one pass while the reservation waits and the reservation then uses a second (R1-B1). An org under an attempt
 * hold, or not read since one, waits.
 */
export function planReservedRun({ reservations, orgs, state, nowMs, canConsume }) {
  const picks = [], refusals = [], held = [];
  for (const r of sanitizeReservations(reservations)) {
    const org = (Array.isArray(orgs) ? orgs : []).find((o) => o && (o.provider || 'claude') === r.provider && String(o.uuid) === r.org_key);
    if (!org || !canConsume(r.provider)) continue;   // another browser of this person collects that account
    const key = `${r.provider}:${org.uuid}`, prev = state?.[key], observedMs = Number(org.resetPasses?.observed_at);
    held.push(key);
    if (prev && Number.isFinite(prev.at) && (nowMs - prev.at < RP_AUTO_ATTEMPT_HOLD_MS || (NEEDS_FRESH_DATA.has(prev.outcome) && !(observedMs > prev.at)))) continue;
    const d = decideReserved(r, org, nowMs);
    if (d.action === 'refuse') refusals.push({ id: r.id, code: d.code });
    else if (d.action === 'use') picks.push({ key, provider: r.provider, org, decision: d.decision, observedMs, reservationId: r.id });
  }
  return { picks, refusals, held };
}
