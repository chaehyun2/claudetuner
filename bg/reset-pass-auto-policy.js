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
  pastWeeklyBlocks,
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
