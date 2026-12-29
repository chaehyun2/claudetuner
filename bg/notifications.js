import { ACTIONABLE_ERRORS, NOTIF_ID_ALERT, LEFTOVER_NOTIF_PREFIX, SEAT_CHECK_NOTIF_PREFIX, DOWN_ASK_NOTIF_PREFIX, VAT_NOTICE_NOTIF_PREFIX, NOTIF_ID_OPTIMIZE, ALARM_WEEKLY_REPORT, DEFAULT_SERVER_URL, USAGE_NOTIFY_DEFAULTS } from './constants.js';
import { bt } from './i18n.js';
import { getLastStatus } from './storage.js';
import { readHistory } from './usage-history-db.js';
import { forwardToSlack, slackDedupKey, slackMs, slackDay } from './slack-forward.js';
import { SILENT_OFFER_KEY, SILENT_OFFER_NOTIFIED_KEY, SILENT_OPT_OUT_KEY, readSilentOffer, declinedReason } from './silent-relogin.js';

// Notification core: budget (claimNudgeSlot), log, counter telemetry, macUserAway, plus the
// collect-fail / usage-threshold cards, the 「Continue as B」 offer and the weekly report.
// Split out (#3389), each importing this core — never re-exported from here (import cycle):
//   bg/notif-auth-blocked.js  auth-blocked card, follow-up ladder, tab, recovery params
//   bg/notif-reset-pass.js    usage-limit reset pass cards (#2092 P2)
//   bg/notif-promo-push.js    server-signaled promo push

const NOTIF_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// === Notification budget ===
//
// WHY THIS EXISTS
// ---------------
// Every producer in this file rate-limits itself and none of them can see the others. A user can
// be interrupted by a usage threshold, a collection failure, a weekly report and a promo on the
// same day while each producer considers itself well-behaved. Re-engagement nudges are about to
// be added on top of that, and nudges are the class users forgive least.
//
// The rule is deliberately ONE-DIRECTIONAL: a nudge fires only when nothing else has fired in the
// last 24h. Urgent notifications (usage thresholds, collection failures, the first auth-blocked
// interrupt) are never gated — they push nudges out of the day, never the reverse. That ordering
// is what makes this safe to ship without first measuring the existing notification volume, which
// is not measurable from the server anyway: `_notifLog` never leaves the device. There is no path
// in which a threshold alert loses to a nudge.
//
// Deliberately NOT budgeted: `weekly-report`. Budgeting it would silently delete the weekly report
// for exactly the users who get frequent usage alerts — the heaviest, most engaged ones — which is
// a regression dressed up as politeness. Existing notifications are each already rate-limited and
// each already has a user toggle; making them compete with each other is a different decision than
// keeping nudges cheap.
//
// Storage cost is zero: `_notifLog` already records every notification with 30-day retention. This
// only adds a reader, plus a lock so concurrent producers stop losing each other's writes.
const NOTIF_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;
// Exported for the reset-pass overnight-expiry guarantee check (test/notif-budget-guard.mjs [9]).
export const NUDGE_QUIET_START_HOUR = 22; // local time; nudges and reset-pass cards
export const NUDGE_QUIET_END_HOUR = 8;

// The nudge class — everything here is deferrable by definition. A category that represents
// something BROKEN does not belong in this set, because being suppressed would hide a real fault.
export const NUDGE_CATEGORIES = new Set(['promo-push', 'auth-blocked-followup', 'dash-nudge', 'login-offer', 'leftover', 'seat-check', 'vat-notice']);

// The ONLY exception to "any notification spends the day" (#3088, plan competitor-gap-p1 §1.2): the
// reset-soon / reset-done alerts do not spend it for the leftover card. They fire on every reset of
// every window (several a day), so counting them would starve the leftover card almost always — and
// the leftover card is the useful version of the same message, a day earlier. Scoped to the claiming
// category: every other nudge still yields to them, and urgent alerts never pass through here.
// #4145: the downgrade question ('down-ask', #4162) has the same problem — its last stage is one day long.
export const NUDGE_BUDGET_IGNORES = Object.freeze({ leftover: Object.freeze(['reset-soon', 'reset-done']), 'down-ask': Object.freeze(['reset-soon', 'reset-done']) });

// Serialises read-modify-write on `_notifLog`. Without this the log loses entries: every producer
// calls logNotification() without awaiting it, so two notifications a tick apart both read the old
// array and the second write erases the first. That was survivable while the log was write-only
// analytics; the moment a budget READS it, a lost entry becomes a nudge that fires when it should
// not have. One MV3 service worker instance exists at a time, so module-level serialisation covers
// every real interleaving, and the storage read happens inside the lock so a worker restart mid-
// chain is harmless.
let _notifLogChain = Promise.resolve();
function withNotifLogLock(fn) {
  // .then(fn, fn) so one rejected turn cannot wedge the chain for the rest of the worker's life.
  const result = _notifLogChain.then(fn, fn);
  _notifLogChain = result.then(() => {}, () => {});
  return result;
}

async function readNotifLog(now) {
  const { _notifLog = [] } = await chrome.storage.local.get({ _notifLog: [] });
  const cutoff = now - NOTIF_LOG_MAX_AGE_MS;
  return _notifLog.filter((e) => e && typeof e.ts === 'number' && e.ts > cutoff);
}

export function inNudgeQuietHours(now) {
  const h = new Date(now).getHours(); // device-local, same basis the notices feed already uses
  return h >= NUDGE_QUIET_START_HOUR || h < NUDGE_QUIET_END_HOUR;
}

/**
 * Log a notification event for analytics (used to understand blocking reasons).
 * Stores {category, ts} entries in chrome.storage.local, pruned to 30 days.
 */
export async function logNotification(category) {
  return withNotifLogLock(async () => {
    const now = Date.now();
    const pruned = await readNotifLog(now);
    pruned.push({ c: category, ts: now });
    await chrome.storage.local.set({ _notifLog: pruned });
  });
}

// === Notification volume telemetry (AE) ===
//
// The local `_notifLog` above is the nudge BUDGET's ledger — it never leaves the browser, so
// "how many notifications does the fleet actually send, of which kind" had no answer short of
// reading the code. That is not a hypothetical gap: an uninstall reading "알림이 너무 많이 와요",
// from an account with all eight toggles already off, took a manual code audit to explain.
//
// Counters, not events: reset alerts alone are ~4-5/day/user, so per-notification POSTs would be
// pure waste. These accumulate locally and ride the ad-counter flush alarm (background.js), which
// means zero additional requests. Same subtract-on-success discipline as the ad path — see
// flushNotifCounters.
const NOTIF_COUNTERS_KEY = '__ct_notif_counters'; // { category: { sent, clk } }
const NOTIF_CATEGORY_MAX_LEN = 32;  // matches the worker's blob12 slice

// Serialize read-modify-write. Two notifications a tick apart otherwise both read the old object
// and the second write loses the first — the same race withNotifLogLock exists for.
let _notifOpChain = Promise.resolve();
function _notifEnqueue(fn) { _notifOpChain = _notifOpChain.then(fn).catch(() => {}); return _notifOpChain; }

/**
 * Adjust a category counter. `kind` is 'sent' or 'clk'; `by` is -1 only for releaseNudgeSlot,
 * which hands back a claim whose create() failed. Fire-and-forget.
 *
 * Never lets a counter go negative: a decrement can outlive the flush that already sent its
 * increment, and a negative would then be subtracted from a LATER flush's real count.
 */
export function bumpNotifCounter(rawCategory, kind, by = 1) {
  if (typeof rawCategory !== 'string' || !rawCategory) return;
  // Clamped to the same 32 chars the worker's blob keeps. Today every caller passes a short
  // literal, so this changes nothing — it is here so that stays true by construction rather than
  // by inspection. An interpolated category (`usage-${orgName}`) would otherwise inflate both the
  // flush body and AE's cardinality, and the flush would find out by being silently dropped.
  const category = rawCategory.slice(0, NOTIF_CATEGORY_MAX_LEN);
  return _notifEnqueue(async () => {
    const store = (await chrome.storage.local.get(NOTIF_COUNTERS_KEY))[NOTIF_COUNTERS_KEY] || {};
    const cur = store[category] || { sent: 0, clk: 0 };
    cur[kind] = Math.max(0, (cur[kind] || 0) + by);
    store[category] = cur;
    await chrome.storage.local.set({ [NOTIF_COUNTERS_KEY]: store });
  });
}

// Notification ID -> the category logNotification() recorded for it. Clicks arrive with only the
// id, so without this the click stream could not be joined to the sent stream and a CTR would be
// impossible. Prefix-matched because most ids carry a timestamp or entity id.
//
// 🔴 Every id built by a chrome.notifications.create() call must appear here, or its clicks land
// in 'other' and that category's CTR silently reads as zero. test/notif-telemetry-guard.mjs pins
// this against the real create() call sites.
export function notifCategoryFromId(notifId) {
  const id = String(notifId || '');
  if (id.startsWith('auth-blocked-r')) return 'auth-blocked-followup';
  if (id === 'auth-blocked') return 'auth-blocked';
  // #3070 step 2: the 「Continue as B」 offer and its success card (notifyLoginOfferOnce).
  if (id === LOGIN_OFFER_DONE_NOTIF_ID) return 'login-offer-done';   // exact, before the prefix
  if (id.startsWith(LOGIN_OFFER_NOTIF_PREFIX)) return 'login-offer';
  if (id.startsWith('plan-order-')) return 'plan-order';
  if (id.startsWith('plan-auto-')) return 'plan-auto';
  if (id.startsWith(DOWN_ASK_NOTIF_PREFIX)) return 'down-ask';   // #4145·#4162 (bg/down-ask.js DOWN_ASK_CATEGORY)
  if (id.startsWith('billday-confirm-')) return 'billday-confirm';   // #3868 B3-c3 (bg/billday.js)
  if (id.startsWith('billday-near-')) return 'billday-near';
  if (id.startsWith('promo-push-')) return 'promo-push';
  if (id.startsWith('collect-fail')) return 'collect-fail';
  if (id.startsWith(LEFTOVER_NOTIF_PREFIX)) return 'leftover';   // #3088 (bg/leftover.js)
  if (id.startsWith(SEAT_CHECK_NOTIF_PREFIX)) return 'seat-check';   // #3089 B3 (bg/seat-checks.js)
  if (id.startsWith(VAT_NOTICE_NOTIF_PREFIX)) return 'vat-notice';   // #3418 (bg/vat-notices.js)
  if (id.startsWith('reset-soon-')) return 'reset-soon';
  if (id.startsWith('reset-done-')) return 'reset-done';
  if (id.startsWith('weekly-report-')) return 'weekly-report';
  // #2821 team skills auto-update: the fixed ids skill-upd-done / skill-upd-wait (background.js).
  if (id === 'skill-upd-done') return 'skill-upd-done';
  if (id === 'skill-upd-wait') return 'skill-upd-wait';
  // #3016 required team skills: the fixed id skill-req-added (background.js).
  if (id === 'skill-req-added') return 'skill-req-added';
  // #2092 P2 reset-pass cards: `rp-<family>-<provider>-<org uuid>` (checkResetPassNotifications).
  if (id.startsWith('rp-expiry-')) return 'rp-expiry';
  if (id.startsWith('rp-limit-')) return 'rp-limit';
  if (id.startsWith('rp-new-')) return 'rp-new';
  // #3405 auto-use outcome card: `rp-auto-<provider>-<org uuid>` (bg/reset-pass-auto.js).
  if (id.startsWith('rp-auto-')) return 'rp-auto';
  // #1971 debate cards (bg/debate-notify.js, `debate-<kind>-<tabId>-<run>`): one bucket per kind.
  if (id.startsWith('debate-done-')) return 'debate-done';
  if (id.startsWith('debate-asked-')) return 'debate-asked';
  if (id.startsWith('debate-budget-')) return 'debate-budget';
  if (id.startsWith('debate-cap-')) return 'debate-cap';
  if (id.startsWith('debate-usage-')) return 'debate-usage';
  if (id.startsWith('debate-stopped-')) return 'debate-stopped';
  // Severity-qualified first: these must return the SAME category the send recorded, or the two
  // streams land in different buckets and every CTR built on them is wrong.
  // Pre-1.29.28 ids carried no severity. They can still be clicked from the tray after an update,
  // and there is no way to tell which category sent them — so they get their own bucket instead
  // of being guessed into one and quietly skewing its CTR.
  if (id.startsWith(`${NOTIF_ID_ALERT}-danger-`)) return 'usage-danger';
  if (id.startsWith(`${NOTIF_ID_ALERT}-warn-`)) return 'usage-warn';
  if (id.startsWith(NOTIF_ID_ALERT)) return 'usage-alert-legacy';
  if (id === NOTIF_ID_OPTIMIZE) return 'plan-change';
  return 'other';
}

/**
 * Create a notification and count it as sent ONLY once the browser confirms it.
 *
 * The counter used to ride logNotification(), which every caller invokes whether or not
 * create() succeeded — so an install with notifications blocked at the OS level reported a full
 * stream of sends that never reached a screen (Codex). That is not a rounding error: it
 * systematically over-counts exactly the population whose notifications do not work, which is
 * the opposite of what a "are we sending too many?" number is for.
 *
 * logNotification() is intentionally left where each caller already had it: it feeds the nudge
 * BUDGET, and changing when the budget is spent is a behaviour change, not a measurement one.
 * Only the counter moved.
 *
 * 🔴 Callers must NOT await this, and none do. The raw create() it replaces was fire-and-forget,
 * so awaiting pushes the dedup write that follows it (`usageAlertState[stateKey] = true`,
 * `collectFailState.stage = …`) behind an async boundary — and a service worker torn down in that
 * window leaves the notification shown but unmarked, re-firing it next cycle. Adding duplicate
 * notifications while measuring notification volume would be its own punchline. The returned
 * promise is for tests, not for sequencing.
 *
 * `slack` ({ category, dedupKey, data }, optional) mirrors the card to the user's Slack DM (#3142
 * Unit 3) — forwarded HERE, only after the browser confirmed the card, so Slack never says more
 * than Chrome showed. forwardToSlack never rejects and is not awaited: it cannot delay or fail
 * the card, the counter or the superseding below.
 */
export function createCountedNotification(notifId, opts, category, supersedes, slack) {
  return new Promise((resolve) => {
    chrome.notifications.create(notifId, opts, (id) => {
      if (chrome.runtime.lastError || !id) { resolve(null); return; }
      bumpNotifCounter(category, 'sent');
      // 🔴 REPLACE, NEVER JUST REMOVE (#1132, Codex DEPLOY-BLOCKER). The superseded cards are
      // dropped only once the browser has CONFIRMED the successor exists. Clearing first looked
      // equivalent and is not: create() can fail (revoked permission, OS-level block), and the
      // callers cannot retry — collect-fail has already advanced its stage, the usage alert has
      // already written `usageAlertState[stateKey] = true`. The user would be left with neither
      // the old card nor the new one, having previously had a visible warning.
      //
      // It lives HERE rather than at the call sites so the ordering cannot be got wrong by the
      // next person to add a family: passing the list is the only way to express superseding.
      if (supersedes && supersedes.length) clearSupersededNotifications(supersedes);
      if (slack) forwardToSlack(slack.category, slack.dedupKey, slack.data);
      resolve(id);
    });
  });
}

/**
 * Drop the notifications a new one REPLACES (#1132).
 *
 * Chrome only substitutes automatically when the id is identical, and several of our families
 * deliberately vary the id so a click can be attributed to the right stage or severity
 * (`auth-blocked-r2` vs `auth-blocked`, `usage-alert-warn-…` vs `usage-alert-danger-…`). Those
 * stages SUPERSEDE each other — "the collection has been down for 24 hours" says everything "…for
 * 4 hours" said — so without this they simply queue up beside one another. On Windows they sit in
 * the notification centre until dismissed by hand, which is how somebody returning from sleep
 * finds five of ours waiting.
 *
 * ⚠️ It costs the superseded notification its chance to be clicked, so a family's CTR is measured
 * against fewer live cards. That is the intended trade: the baseline (2026-08-21..09-03) was
 * 314k sends earning 1,234 clicks — 0.39% — so the cards being removed are cards nobody acted on.
 *
 * Never awaited and never throws: clearing is best-effort housekeeping, and a notification that
 * fails to clear must not stop the new one from being shown.
 */
export function clearSupersededNotifications(ids) {
  for (const id of ids) {
    try { chrome.notifications.clear(id); } catch (e) { /* best effort */ }
  }
}

const NOTIF_EVENT_ENDPOINT = `${DEFAULT_SERVER_URL}/api/event`;
const NOTIF_FLUSH_MAX_ROWS = 50;    // matches the worker's row slice
const NOTIF_FLUSH_MAX_BYTES = 3600; // headroom under the worker's 6144-byte body cap

// Byte-accurate size. Blob is exact for any encoding; str.length is an ASCII-only fallback for
// the (impossible today) case where Blob is unavailable in the service worker.
function _utf8Bytes(str) {
  try { return new Blob([str]).size; } catch { return str.length; }
}

/**
 * Flush accumulated per-category counters to /api/event. Called from the ad-flush alarm
 * (background.js) so notification telemetry adds no request of its own.
 *
 * SUBTRACTS what was actually sent instead of clearing the store: a notification fired while the
 * POST was in flight would otherwise be erased. Same reason the ad flush subtracts. On any
 * failure the counters are left untouched and the next flush retries them — telemetry that
 * silently drops on a blip is worse than telemetry that arrives an hour late.
 */
export function flushNotifCounters() {
  return _notifEnqueue(async () => {
    const store = (await chrome.storage.local.get(NOTIF_COUNTERS_KEY))[NOTIF_COUNTERS_KEY] || {};
    const pending = Object.keys(store).filter((c) => (store[c].sent > 0 || store[c].clk > 0));
    if (!pending.length) return;
    const ver = chrome.runtime.getManifest().version;
    // Accumulate by BYTE BUDGET as well as row count, the same way the ad flush does. The
    // category set is short today and this loop will never trim anything — but the failure it
    // prevents is silent: over the worker's cap the body is dropped while the endpoint still
    // answers 204, and the subtract below would then delete counts that were never recorded.
    // Keys left out stay in the store and drain on the next tick.
    const cats = [];
    const rows = [];
    for (const c of pending) {
      const row = { cat: c, sent: store[c].sent || 0, clk: store[c].clk || 0 };
      const candidate = JSON.stringify({ type: 'notif_batch', ver, rows: rows.concat([row]) });
      // BYTE length, not string length: the worker caps Content-Length, and a non-ASCII category
      // costs up to 3 bytes per char — `.length` could read as under budget while the request is
      // over it, which the worker answers 204 to without parsing, and the subtract below would
      // then delete counts that were never recorded (Codex).
      if (_utf8Bytes(candidate) > NOTIF_FLUSH_MAX_BYTES) {
        if (rows.length) break; // batch full — the rest goes next flush
        continue;               // a lone oversized row: skip rather than force-send and lose it
      }
      rows.push(row);
      cats.push(c);
      if (cats.length >= NOTIF_FLUSH_MAX_ROWS) break;
    }
    if (!rows.length) return;
    let ok = false;
    try {
      // text/plain keeps this a CORS simple request (no preflight), matching the ad beacon.
      const r = await fetch(NOTIF_EVENT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ type: 'notif_batch', ver, rows }),
        keepalive: true,
      });
      ok = r.ok || r.status === 204;
    } catch { ok = false; }
    if (!ok) return; // leave counters intact; retry next flush
    const cur = (await chrome.storage.local.get(NOTIF_COUNTERS_KEY))[NOTIF_COUNTERS_KEY] || {};
    for (const c of cats) {
      if (!cur[c]) continue;
      cur[c].sent -= store[c].sent || 0;
      cur[c].clk -= store[c].clk || 0;
      if (cur[c].sent <= 0 && cur[c].clk <= 0) delete cur[c];
    }
    await chrome.storage.local.set({ [NOTIF_COUNTERS_KEY]: cur });
  });
}

/**
 * Ask for permission to interrupt the user with a NUDGE. Records the slot on success, so callers
 * must NOT also call logNotification() — claiming is the log write.
 *
 * Claim BEFORE chrome.notifications.create(), not after: create() is async, and a check-then-create
 * ordering lets two nudges in the same cycle both observe an unspent budget (checkPromoPush loops
 * over a list, so this is reachable, not theoretical). If create() then fails, release the slot.
 *
 * @returns {Promise<{granted: true, ts: number, category: string} | {granted: false, reason: string}>}
 */
export async function claimNudgeSlot(category, now = Date.now()) {
  return withNotifLogLock(async () => {
    if (inNudgeQuietHours(now)) return { granted: false, reason: 'quiet-hours' };
    const log = await readNotifLog(now);
    // ANY category spends the day, not just nudges — that is the one-directional rule.
    const ignored = Object.hasOwn(NUDGE_BUDGET_IGNORES, category) ? NUDGE_BUDGET_IGNORES[category] : null;
    if (log.some((e) => e.ts > now - NOTIF_BUDGET_WINDOW_MS && !(ignored && ignored.includes(e.c)))) {
      return { granted: false, reason: 'budget-spent' };
    }
    log.push({ c: category, ts: now });
    await chrome.storage.local.set({ _notifLog: log });
    // The SECOND telemetry chokepoint. Nudge-class notifications (promo-push,
    // auth-blocked-followup) never call logNotification — claiming the slot IS their log write —
    // so counting only there would make exactly the ad-like notifications invisible.
    bumpNotifCounter(category, 'sent');
    return { granted: true, ts: now, category };
  });
}

/**
 * Give back a claimed slot when the notification failed to appear (revoked permission, OS block).
 * Takes the object returned by claimNudgeSlot, not a bare timestamp.
 *
 * Takes `now` from the caller for the same reason claimNudgeSlot does: readNotifLog prunes against
 * it, so releasing on a different clock than the claim can prune the very entry it came to remove,
 * find nothing, and silently leave the day spent for a notification the user never saw.
 *
 * Matches on category AS WELL AS timestamp. A bare ts match can delete a DIFFERENT producer's entry
 * that landed in the same millisecond — which would hand the day back to a nudge on the strength of
 * an urgent notification the user actually saw, quietly inverting the one-directional rule.
 */
export async function releaseNudgeSlot(slot, now = Date.now()) {
  const ts = slot && slot.ts;
  const category = slot && slot.category;
  if (typeof ts !== 'number' || !category) return;
  return withNotifLogLock(async () => {
    const log = await readNotifLog(now);
    const i = log.findIndex((e) => e.ts === ts && e.c === category);
    if (i === -1) return; // already pruned, or never written — nothing to hand back
    log.splice(i, 1);
    await chrome.storage.local.set({ _notifLog: log });
    // Hand the telemetry count back too. The claim counted a notification that create() then
    // failed to produce; leaving it would report sends that never reached a screen — and this
    // path exists precisely because that failure is real (revoked permission, OS block).
    bumpNotifCounter(category, 'sent', -1);
  });
}

/**
 * Server sync blocked (email-provider guard 401) — fire ONCE per block episode.
 *
 * Why a notification at all: the popup CTA (and the Google one-click beside it) only reach a user
 * who opens the popup, and this extension is built to run unattended. Real accounts stayed broken
 * for days without noticing (2026-07-27); email reached them only because we had their address.
 * The badge is the persistent signal, this is the one-time interrupt that makes them look at it.
 *
 * ⚠️ THIS COMMENT USED TO SAY "deliberately NOT escalating" AND THE CODE NOW ESCALATES. That is a
 * moved boundary, not a contradiction — read checkAuthBlockedLadder() below before changing either.
 * The original objection stands and is still honoured: repeating *without limit* is nagging about
 * something only the user can fix, and the badge already persists until they do. What changed is
 * that the paragraph above gives the counter-evidence — real accounts stayed broken for DAYS and
 * only email reached them. So the ladder is bounded (4 total), spaced (>=72h), yields to every
 * other notification (nudge budget), and announces its own end. "Once" and "forever" were never
 * the only two options.
 *
 * Callers: the false→true edge in background.js AND a service-worker-wake catch-up there, because
 * an edge alone misses installs that were already blocked before this shipped. Both are safe to
 * call repeatedly — the marker below is what enforces "once".
 */
/**
 * macOS only: is the user away (idle / screen locked) right now? (#2967)
 *
 * WHY. On macOS Chrome hands notifications to the system Notification Center, where
 * `requireInteraction` is ignored unless the user switched Chrome's alert style from the default
 * "Banners" to "Alerts". So the stage-1 card is a few-second banner there — and collection keeps
 * running while the screen is locked or the user is away, so the card could fire into an empty room
 * and never be seen. We cannot change the OS setting; we CAN wait until someone is at the screen.
 * Callers simply do not post (no marker, no budget spent) and retry on the next wake — including
 * the idle → active edge in background.js, i.e. the moment the user comes back.
 *
 * Elsewhere `requireInteraction` keeps the card up, so other platforms are untouched. Fails OPEN
 * (returns false = "not away"): a missing API must never silence the notification.
 */
const MAC_ACTIVE_WINDOW_S = 60;
export async function isMacPlatform() {
  try { return (await chrome.runtime.getPlatformInfo())?.os === 'mac'; } catch { return false; }
}
export async function macUserAway() {
  try {
    if (!(await isMacPlatform())) return false;
    const state = await chrome.idle.queryState(MAC_ACTIVE_WINDOW_S);
    return state === 'idle' || state === 'locked';
  } catch {
    return false;
  }
}

// Shared by the auth-blocked ladder (bg/notif-auth-blocked.js) and the reset-pass cards
// (bg/notif-reset-pass.js) — one definition, exported.
export const DAY_MS = 24 * 60 * 60 * 1000;

// Slack mirror of a collect-fail card (#3142): Claude collection only, one DM per reason per day —
// the escalation stages of one episode are the same news to Slack.
function collectFailSlack(actionable) {
  const reason = actionable ? 'login' : 'error';
  return { category: 'collect_fail', dedupKey: slackDedupKey('claude', 'primary', reason, slackDay()), data: { provider: 'claude', reason } };
}

// === Collection failure notification (3-stage escalation) ===
export async function checkCollectFailNotification(errorMsg) {
  const { notifyCollectFail = true } = await chrome.storage.sync.get({ notifyCollectFail: true });
  if (!notifyCollectFail) return;

  // Rate limit is not a notification target (user is actively using)
  if (errorMsg.includes('err_rate_limit')) return;

  const { collectFailState = {} } = await chrome.storage.local.get({ collectFailState: {} });
  const status = await getLastStatus();
  const lastSuccess = collectFailState.firstFailAt
    ? (status?.lastSuccessTimestamp || null)
    : null;

  // Inactive user (no collection for 7+ days) → skip notification
  if (lastSuccess && (Date.now() - lastSuccess) > 7 * 24 * 60 * 60 * 1000) return;

  // Record first failure
  if (!collectFailState.firstFailAt) {
    await chrome.storage.local.set({
      collectFailState: {
        firstFailAt: Date.now(),
        lastErrorCode: errorMsg,
        stage: 'none',
        hasActionableError: ACTIONABLE_ERRORS.some(e => errorMsg.includes(e)),
      },
    });
    return;
  }

  // === First-run: never collected successfully before ===
  if (!lastSuccess && !status?.lastSuccessTimestamp) {
    const failDurationFirstrun = Date.now() - collectFailState.firstFailAt;
    if (failDurationFirstrun >= 10 * 60 * 1000 && collectFailState.stage !== 'first-run') {
      createCountedNotification('collect-fail-firstrun', {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: await bt('cf_firstrun_title'),
        message: await bt('cf_firstrun_msg'),
        priority: 2,
        buttons: [{ title: await bt('cf_btn_open') }],
      }, 'collect-fail', undefined, collectFailSlack(collectFailState.hasActionableError));
      logNotification('collect-fail');
      collectFailState.stage = 'first-run';
      collectFailState.lastErrorCode = errorMsg;
      await chrome.storage.local.set({ collectFailState });
    }
    return;
  }

  // Update whether an actionable error occurred during this episode
  const isActionable = collectFailState.hasActionableError || ACTIONABLE_ERRORS.some(e => errorMsg.includes(e));
  if (isActionable !== collectFailState.hasActionableError) {
    collectFailState.hasActionableError = isActionable;
    await chrome.storage.local.set({ collectFailState });
  }

  const failDuration = Date.now() - collectFailState.firstFailAt;
  const currentStage = collectFailState.stage || 'none';

  // Determine stage
  const FIRST_DELAY = isActionable ? 10 * 60 * 1000 : 15 * 60 * 1000; // 10min / 15min
  const REMINDER_DELAY = 4 * 60 * 60 * 1000;  // 4 hours
  const FINAL_DELAY = 24 * 60 * 60 * 1000;    // 24 hours

  let targetStage = 'none';
  if (failDuration >= FINAL_DELAY) targetStage = 'final';
  else if (failDuration >= REMINDER_DELAY) targetStage = 'reminder';
  else if (failDuration >= FIRST_DELAY) targetStage = 'first';

  const STAGE_ORDER = { none: 0, first: 1, reminder: 2, final: 3 };
  if (STAGE_ORDER[targetStage] <= STAGE_ORDER[currentStage]) return;

  // Send notification
  const hours = Math.round(failDuration / (60 * 60 * 1000));
  let title, message, notifId;

  if (targetStage === 'first') {
    title = isActionable ? await bt('cf_title') : await bt('cf_paused_title');
    message = isActionable ? await bt('cf_session_msg') : await bt('cf_transient_msg');
    notifId = 'collect-fail-first';
  } else if (targetStage === 'reminder') {
    title = await bt('cf_reminder_title', hours);
    message = isActionable ? await bt('cf_session_msg') : await bt('cf_transient_msg');
    notifId = 'collect-fail-reminder';
  } else {
    title = await bt('cf_final_title');
    message = await bt('cf_final_msg');
    notifId = 'collect-fail-final';
  }

  const opts = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    priority: targetStage === 'first' ? 1 : 2,
  };
  if (isActionable && targetStage !== 'final') {
    // No button needed at final stage (already informed)
    // No button needed for transient errors (auto-retry)
  }
  if (isActionable) {
    opts.buttons = [{ title: await bt('cf_btn_open') }];
  }

  // The stages of ONE episode: "down for 24 hours" says everything "down for 4 hours" said, so the
  // earlier cards are replaced rather than stacked (#1132). Ids stay distinct because the click
  // attribution needs them; the superseding is explicit instead — and applied only after the
  // successor is confirmed, because this function advances `collectFailState.stage` below and
  // therefore never retries.
  createCountedNotification(notifId, opts, 'collect-fail',
    ['collect-fail-firstrun', 'collect-fail-first', 'collect-fail-reminder', 'collect-fail-final']
      .filter((id) => id !== notifId), collectFailSlack(isActionable));
  logNotification('collect-fail');

  collectFailState.stage = targetStage;
  collectFailState.lastErrorCode = errorMsg;
  collectFailState.hasActionableError = isActionable;
  await chrome.storage.local.set({ collectFailState });
}

// === Usage threshold alerts ===
export async function checkUsageAlerts(snapshot) {
  const { thresholdWarn = 80, thresholdDanger = 95, notifyUsageWarn, notifyUsageDanger } = await chrome.storage.sync.get({ thresholdWarn: 80, thresholdDanger: 95, ...USAGE_NOTIFY_DEFAULTS });
  if (!notifyUsageWarn && !notifyUsageDanger) return;

  const alertThresholds = [];
  if (notifyUsageDanger) alertThresholds.push(thresholdDanger);
  if (notifyUsageWarn) alertThresholds.push(thresholdWarn);

  const { usageAlertState = {} } = await new Promise((resolve) =>
    chrome.storage.local.get({ usageAlertState: {} }, resolve)
  );

  // Check 5h and 7d separately
  const checks = [
    { key: '5h', util: snapshot.five_hour.utilization, resetsAt: snapshot.five_hour.resets_at, i18nKey: 'alert_5h' },
    { key: '7d', util: snapshot.seven_day.utilization, resetsAt: snapshot.seven_day.resets_at, i18nKey: 'alert_7d' },
  ];
  // Slack mirror (#3142): the provider/account the gauge is about. The per-window resets_at makes
  // the dedup key one event per window cycle; without it the day stands in.
  const slackProvider = snapshot.provider || 'claude';
  const slackAccount = snapshot.account || snapshot.claude_org_uuid || 'primary';

  for (const { key, util, resetsAt, i18nKey } of checks) {
    if (util === null) continue;

    for (const threshold of alertThresholds) {
      const stateKey = `${key}_${threshold}`;
      const alreadyNotified = usageAlertState[stateKey];

      if (util >= threshold && !alreadyNotified) {
        // The severity goes in the ID, not just in the category. Sends record 'usage-danger' or
        // 'usage-warn' (which of the two depends on the user's thresholdDanger setting), but a
        // click arrives carrying only the id — so an id of `usage-alert-5h_95` could not be
        // mapped back to the category that sent it, and a CTR grouped by category showed
        // usage-danger at 0% next to a usage-alert bucket with clicks and no sends (Codex).
        // Encoding it makes the two agree by construction rather than by a lookup that would
        // have to re-read a setting that may have changed since.
        // Still prefixed with NOTIF_ID_ALERT, so background.js's settings-button branch
        // (startsWith(NOTIF_ID_ALERT)) keeps matching.
        const severity = threshold >= thresholdDanger ? 'danger' : 'warn';
        // 🔴 Same WINDOW, higher severity → the warning is superseded, not repeated beside it
        // (#1132). Only in that direction: a warn firing while a danger card is up would be older
        // news, and alertThresholds is ordered danger-first so that cannot happen anyway.
        // Passed as `supersedes` rather than cleared here: `usageAlertState[stateKey] = true` is
        // written below whether or not create() succeeded, so a clear-then-fail would leave the
        // user with neither card and nothing that fires again until utilisation drops 10 points.
        const supersedes = severity === 'danger'
          ? [`${NOTIF_ID_ALERT}-warn-${key}_${thresholdWarn}`]
          : undefined;
        createCountedNotification(`${NOTIF_ID_ALERT}-${severity}-${stateKey}`, {
          type: 'basic',
          iconUrl: 'icons/icon128.png',
          title: await bt('alert_title', threshold),
          message: await bt(i18nKey, util.toFixed(1)) + '\n' + await bt('notif_settings_hint'),
          buttons: [{ title: await bt('notif_settings_btn') }],
          priority: threshold >= thresholdDanger ? 2 : 1,
        }, `usage-${severity}`, supersedes, {
          category: `usage_${severity}`,
          dedupKey: slackDedupKey(slackProvider, slackAccount, key, slackMs(resetsAt) ?? slackDay()),
          data: { provider: slackProvider, window: key, util: Math.round(util), resets_at_ms: slackMs(resetsAt) },
        });
        logNotification(`usage-${severity}`);
        usageAlertState[stateKey] = true;
      } else if (util < threshold - 10 && alreadyNotified) {
        usageAlertState[stateKey] = false;
      }
    }
  }

  await chrome.storage.local.set({ usageAlertState });
}

// === 「Continue as B」 offer, outside the popup (#3070 step 2) ===
//
// WHY. The offer (bg/silent-relogin.js discoverOffer) only showed on the popup's login card, and
// the first night proved the popup is where it dies: 59 installs got an offer, 1-2 opened the popup.
// This extension runs unattended — the same lesson as the auth-blocked card above.
//
// ONCE PER ACCOUNT: the account goes to SILENT_OFFER_NOTIFIED_KEY after create() is confirmed and the
// re-check passes; an offer for that same account is never announced again. It is PERSUASION, not a fault report, so it rides the
// nudge budget (one interrupt a day, never in quiet hours) and is not sticky. On macOS it waits
// until someone is at the screen (macUserAway) — a banner into an empty room is a wasted once.
// A denied or deferred attempt writes nothing, so the next wake (or the idle→active edge) retries.
// The click signs in from the background (background.js acceptLoginOffer) — nothing is signed in
// until the person clicks, the invariant of #3070.
// 🔴 THE CARD CARRIES ITS ACCOUNT IN ITS ID (`login-offer:<email>`), and a click signs in as the
// account read back from the clicked id — never from storage. A shared record + one fixed id made
// three review rounds of ordering races (a newer offer, a late write, an early restore: Codex
// R1/R2/R3-B1, arbiter redesign). The id a click delivers was fixed when that card was created, so
// "click B's card → B" holds whatever the timing. SILENT_OFFER_NOTIFIED_KEY is now only the
// once-per-account dedup; at worst a race shows the same account's card once more (the budget caps it).
export const LOGIN_OFFER_NOTIF_PREFIX = 'login-offer:';
export const LOGIN_OFFER_DONE_NOTIF_ID = 'login-offer-done';
export const loginOfferNotifId = (email) => LOGIN_OFFER_NOTIF_PREFIX + String(email).toLowerCase();
/** The account a 「Continue as B」 card was created for, or null when `id` is not one. */
export function loginOfferEmailFromId(id) {
  const s = String(id || '');
  if (!s.startsWith(LOGIN_OFFER_NOTIF_PREFIX)) return null;
  const email = s.slice(LOGIN_OFFER_NOTIF_PREFIX.length);
  return email.includes('@') ? email : null;
}
let _loginOfferInFlight = null;
// Outcomes as named values: notifCategoryFromId's `return '<category>';` lines are what the telemetry
// guard reads as categories, so a bare `return OFFER_NOTIF.skip;` here would read as one.
const OFFER_NOTIF = Object.freeze({ shown: 'shown', skip: 'skip', away: 'away', failed: 'failed', raced: 'raced' });
/** @returns {Promise<string>} 'shown' or why not (skip · away · quiet-hours · budget-spent · failed · raced) */
export function notifyLoginOfferOnce(now = Date.now()) {
  // A caller that JOINS a run in flight gets 'joined', so only the one that started it reports
  // 'shown' (GA offer_notified once per card, not once per caller).
  if (_loginOfferInFlight) return _loginOfferInFlight.then(() => 'joined');
  _loginOfferInFlight = notifyLoginOfferRun(now).catch(() => OFFER_NOTIF.failed).finally(() => { _loginOfferInFlight = null; });
  return _loginOfferInFlight;
}
const sameAddr = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
// Every account already announced, not just the last one (Codex R4-B2: A→B→A re-announced A).
// Bounded: a browser that cycles through more Google accounts than this is not worth the storage.
const OFFER_NOTIFIED_MAX = 20;
const notifiedEmails = (rec) => (Array.isArray(rec?.emails) ? rec.emails.filter((e) => typeof e === 'string') : []);

const OFFER_STATE_DEFAULTS = {
  [SILENT_OFFER_KEY]: null, [SILENT_OFFER_NOTIFIED_KEY]: null, extToken: null, account_deleted: false,
  [SILENT_OPT_OUT_KEY]: false, loginCtaCollapsed: false, serverSyncPaused: false,
};
async function notifyLoginOfferRun(now) {
  const st = await chrome.storage.local.get(OFFER_STATE_DEFAULTS);
  const raw = st[SILENT_OFFER_KEY];
  const offer = readSilentOffer(raw, now);
  if (!offer || notifiedEmails(st[SILENT_OFFER_NOTIFIED_KEY]).includes(offer.email.toLowerCase())) return OFFER_NOTIF.skip;
  if (st.extToken || st.account_deleted === true || declinedReason(st)) return OFFER_NOTIF.skip;
  if (await macUserAway()) return OFFER_NOTIF.away;
  const slot = await claimNudgeSlot('login-offer', now);
  if (!slot.granted) return slot.reason;
  const opts = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: await bt('login_offer_title'),
    message: await bt('login_offer_msg', offer.email),
    priority: 1,
    buttons: [{ title: await bt('login_offer_btn') }],
  };
  const myId = loginOfferNotifId(offer.email);
  // Cards for any OTHER account go first (a newer offer replaces an older one on screen).
  await new Promise((resolve) => chrome.notifications.getAll((all) => {
    void chrome.runtime.lastError;
    for (const id of Object.keys(all || {})) if (id.startsWith(LOGIN_OFFER_NOTIF_PREFIX) && id !== myId) chrome.notifications.clear(id);
    resolve();
  }));
  const created = await new Promise((resolve) => {
    chrome.notifications.create(myId, opts, (id) => resolve(chrome.runtime.lastError ? null : id));
  });
  if (!created) { await releaseNudgeSlot(slot, now); return OFFER_NOTIF.failed; }
  // A sign-in or a new offer may have landed while we awaited: the card would now be wrong.
  const again = await chrome.storage.local.get(OFFER_STATE_DEFAULTS);
  const cur = again[SILENT_OFFER_KEY];
  if (again.extToken || declinedReason(again) || !cur || !sameAddr(cur.email, offer.email)) {
    chrome.notifications.clear(myId);
    return OFFER_NOTIF.raced;
  }
  // Dedup only (a click never reads this — it reads the card's id). Re-read: the list is appended to.
  const prev = notifiedEmails((await chrome.storage.local.get({ [SILENT_OFFER_NOTIFIED_KEY]: null }))[SILENT_OFFER_NOTIFIED_KEY]);
  const emails = [...prev.filter((e) => e !== offer.email.toLowerCase()), offer.email.toLowerCase()].slice(-OFFER_NOTIFIED_MAX);
  await chrome.storage.local.set({ [SILENT_OFFER_NOTIFIED_KEY]: { emails, at: now } });
  return OFFER_NOTIF.shown;
}

// === Weekly usage report ===
// Schedule alarm for every Monday at 09:01-09:30 (#4694): at 09:00 sharp every install called the server within the
// same few seconds. The offset is drawn ONCE per install and kept, because an extension update clears alarms: the
// alarm re-created after an update on Monday 09:05 must be today's 09:20 again, and must not repeat one already shown.
const WEEKLY_OFFSET_KEY = 'weeklyReportOffsetMs';
const WEEKLY_JITTER_MIN_MS = 60_000;
const WEEKLY_JITTER_SPAN_MS = 29 * 60_000;
const WEEKLY_PERIOD_MIN = 7 * 24 * 60;

/** The next Monday 09:00 (local) + offset that is still ahead of `now`. */
function nextWeeklyReportAt(now, offsetMs) {
  const d = new Date(now);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));   // this week's Monday
  d.setHours(9, 0, 0, 0);
  if (d.getTime() + offsetMs <= now) d.setDate(d.getDate() + 7);
  return d.getTime() + offsetMs;
}

/** An alarm an older version set for Monday 09:00 sharp, still ahead (an overdue one must fire, not be moved). */
function isOldWeeklyAlarm(alarm, now) {
  const d = new Date(alarm.scheduledTime);
  return alarm.scheduledTime > now && d.getDay() === 1 && d.getHours() === 9 && d.getMinutes() === 0;
}

export async function scheduleWeeklyReport() {
  const now = Date.now();
  const existing = await chrome.alarms.get(ALARM_WEEKLY_REPORT);
  if (existing && !isOldWeeklyAlarm(existing, now)) return; // Already scheduled

  const stored = (await chrome.storage.local.get({ [WEEKLY_OFFSET_KEY]: null }))[WEEKLY_OFFSET_KEY];
  let offsetMs = stored;
  if (typeof stored !== 'number') {
    offsetMs = WEEKLY_JITTER_MIN_MS + Math.floor(Math.random() * WEEKLY_JITTER_SPAN_MS);
    await chrome.storage.local.set({ [WEEKLY_OFFSET_KEY]: offsetMs });
  }
  // An old alarm keeps its own Monday. With no offset yet, today's 09:00 one may already have fired → count from 09:00.
  const at = existing ? existing.scheduledTime + offsetMs
    : typeof stored === 'number' ? nextWeeklyReportAt(now, offsetMs) : nextWeeklyReportAt(now, 0) + offsetMs;
  chrome.alarms.create(ALARM_WEEKLY_REPORT, { delayInMinutes: (at - now) / 60000, periodInMinutes: WEEKLY_PERIOD_MIN });
  console.log(`[Claude Tuner] Weekly report scheduled for ${new Date(at).toISOString()}`);
}

// Monday (local) of the current week, `YYYY-MM-DD` — the weekly_report dedup key (#3142).
function weekStartDay(now = Date.now()) {
  const d = new Date(now);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return slackDay(d.getTime());
}

export async function sendWeeklyReport() {
  const { notifyWeeklyReport = true } = await chrome.storage.sync.get({ notifyWeeklyReport: true });
  if (!notifyWeeklyReport) return;

  const usageHistory = await readHistory();

  if (usageHistory.length < 10) return;

  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const weekData = usageHistory.filter((p) => p.t > weekAgo);
  if (weekData.length < 5) return;

  const d7vals = weekData.map((p) => p.d7).filter((v) => v !== null);
  const h5vals = weekData.map((p) => p.h5).filter((v) => v !== null);

  const avg7d = d7vals.length > 0 ? d7vals.reduce((a, b) => a + b, 0) / d7vals.length : 0;
  const peak7d = d7vals.length > 0 ? Math.max(...d7vals) : 0;
  const avg5h = h5vals.length > 0 ? h5vals.reduce((a, b) => a + b, 0) / h5vals.length : 0;
  const peak5h = h5vals.length > 0 ? Math.max(...h5vals) : 0;

  // 🔴 A STABLE id (#1132): last week's report is not information any more, and a unique id per
  // send meant every one of them stayed on screen. The `weekly-report-` prefix is load-bearing —
  // notifCategoryFromId() matches on it.
  createCountedNotification('weekly-report-latest', {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: await bt('weekly_title'),
    message: `7d avg ${avg7d.toFixed(1)}% (peak ${peak7d.toFixed(0)}%) · 5h avg ${avg5h.toFixed(1)}% (peak ${peak5h.toFixed(0)}%)\n${await bt('notif_settings_hint')}`,
    buttons: [{ title: await bt('notif_settings_btn') }],
    priority: 0,
  }, 'weekly-report', undefined, { category: 'weekly_report', dedupKey: slackDedupKey('weekly', weekStartDay()), data: {} });
  logNotification('weekly-report');
}
