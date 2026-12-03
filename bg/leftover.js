// === Leftover-usage notification (#3088, docs/plans/competitor-gap-p1.md §1) ===
//
// WHY. The reset alerts we already send fire ~5 minutes before a reset (and right after it): far
// too late to do anything with what is left, and they are 82.7% of every notification we send for
// a 0.31% click rate. This one fires ONCE per weekly window, 24h–3h before the reset, and only for
// a paid user who used the window a little but has at least half of it left — the one moment when
// "you still have 62% of this week" is something the user can act on.
//
// RULES (all must hold, per service × account):
//   - The window is a TRUE weekly window: its REPORTED length is 7 days. Never inferred from
//     `resets_at − now` — a monthly window (ChatGPT Free/Go, w7s = 30 days) is also shorter than a
//     week on its last day. Claude `seven_day` is weekly by definition; ChatGPT passes `w7s`.
//   - 3h ≤ time to reset ≤ 24h · 0 < utilization ≤ 50 · paid plan.
//   - A FRESH observation: the caller passes only what this collection actually read. A stored
//     value from an earlier cycle is never judged (an account we failed to read this time may have
//     used its whole week since).
//   - Once per (service, account, window). The window is identified by its resets_at. The mark is
//     written only AFTER the notification was shown; quiet hours and a spent budget write nothing,
//     so the next successful collection judges again. A window missed entirely (machine asleep for
//     the whole 24h–3h span) is an ACCEPTED miss.
//   - Marks are not cleared on sign-out (same-week re-login must not repeat) — they are pruned once
//     their resets_at has passed.
//
// Budget: claimNudgeSlot('leftover') — a nudge, so it yields to every other notification, with the
// single exception (NUDGE_BUDGET_IGNORES in notifications.js) that the reset-soon / reset-done
// alerts do not spend the day for it. claimNudgeSlot is also the telemetry write, so this module
// never calls logNotification() or createCountedNotification().
import { LEFTOVER_NOTIF_PREFIX, PROVIDER_LABELS, SITE_URL } from './constants.js';
import { claimNudgeSlot, releaseNudgeSlot } from './notifications.js';
import { bt } from './i18n.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';

export const LEFTOVER_STATE_KEY = '_leftoverNotified';
export const LEFTOVER_SETTING_KEY = 'notifyLeftover';
export const LEFTOVER_CATEGORY = 'leftover';
export const WEEK_SECONDS = 7 * 24 * 60 * 60;            // 604800 — a reported weekly window
const HOUR_MS = 60 * 60 * 1000;
export const LEFTOVER_MAX_LEAD_MS = 24 * HOUR_MS;
export const LEFTOVER_MIN_LEAD_MS = 3 * HOUR_MS;
export const LEFTOVER_MAX_UTIL = 50;                      // percent used; ≥ 50% left
// The 5-hour window at its limit: "use your week now" would contradict the limit-reached alert
// sent for the same account (batch review 1.56.36 R1-B1). Not sent until the 5h window frees up.
export const LEFTOVER_5H_BLOCKED_UTIL = 100;
// Two reads of one window can disagree on resets_at by seconds; two windows are a week apart.
const SAME_WINDOW_TOLERANCE_MS = 24 * HOUR_MS;
export const LEFTOVER_PROVIDERS = Object.freeze(['claude', 'chatgpt']);
// 🔴 An ALLOWLIST of known paid plan labels, never "not Free" (Codex R1-B2): detectPlan returns
// 'unknown' when it cannot tell, and a guess that an unknown account pays would send a "use what you
// paid for" nudge about nothing. Claude: Pro · Max (5x/20x, display Max/Ultra) · Team* · Enterprise.
// ChatGPT: Plus · Pro (5x/20x/25x) · Team · Business · Enterprise. Go has a 30-day window, excluded
// by the window rule anyway; 'Max (tier)' style labels still start with a paid word.
const PAID_PLAN = /^(pro|max|ultra|team|enterprise|plus|business)\b/i;

export function isPaidPlan(plan) {
  return typeof plan === 'string' && PAID_PLAN.test(plan.trim());
}

export const leftoverStateKey = (provider, account) => `${provider}|${account}|7d`;

function toMs(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; // unix seconds or ms
  return Date.parse(v);
}

/**
 * Pure decision. `observations` = [{ provider, account, plan, util, util5h, resetsAt, windowSeconds, name }]
 * — fresh reads only. `notified` = the stored marks ({ stateKey: resetsAtMs }).
 * Returns { send: [...eligible, most leftover first], prune: [stateKeys whose window has passed] }.
 */
export function planLeftover(observations, now, notified = {}) {
  const prune = Object.entries(notified || {})
    .filter(([, ms]) => !(typeof ms === 'number' && ms > now))
    .map(([k]) => k);
  const send = [];
  const seen = new Set();
  for (const o of Array.isArray(observations) ? observations : []) {
    if (!o || !LEFTOVER_PROVIDERS.includes(o.provider) || !o.account) continue;
    if (o.windowSeconds !== WEEK_SECONDS) continue;
    if (!isPaidPlan(o.plan)) continue;
    const util = typeof o.util === 'number' ? o.util : NaN;
    if (!(Number.isFinite(util) && util > 0 && util <= LEFTOVER_MAX_UTIL)) continue;
    if (typeof o.util5h === 'number' && o.util5h >= LEFTOVER_5H_BLOCKED_UTIL) continue;
    const resetsAtMs = toMs(o.resetsAt);
    if (!Number.isFinite(resetsAtMs)) continue;
    const lead = resetsAtMs - now;
    if (lead < LEFTOVER_MIN_LEAD_MS || lead > LEFTOVER_MAX_LEAD_MS) continue;
    const stateKey = leftoverStateKey(o.provider, o.account);
    if (seen.has(stateKey)) continue;
    seen.add(stateKey);
    const prev = notified ? notified[stateKey] : undefined;
    if (typeof prev === 'number' && Math.abs(prev - resetsAtMs) < SAME_WINDOW_TOLERANCE_MS) continue;
    send.push({ stateKey, provider: o.provider, util, resetsAtMs, name: o.name || null });
  }
  send.sort((a, b) => a.util - b.util);
  return { send, prune };
}

/** Notification id → the provider site to open on click (null = not a leftover card). */
export function leftoverNotifUrl(notifId) {
  const id = String(notifId || '');
  if (!id.startsWith(LEFTOVER_NOTIF_PREFIX)) return null;
  const provider = id.slice(LEFTOVER_NOTIF_PREFIX.length).split('-')[0];
  return SITE_ORIGINS[provider] || SITE_URL;
}

function resetClock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Judge this collection's fresh observations and send at most one leftover card.
 * Never throws: a notification problem must not fail a collection cycle.
 */
export async function checkLeftoverNotifications(observations, now = Date.now(), { isCurrent } = {}) {
  // `isCurrent` (optional): false once the observations describe an account the user has switched
  // away from (ChatGPT account generation — Codex R1-B1). Checked again right before create(),
  // because every await below is a point where the switch can land.
  const stale = () => typeof isCurrent === 'function' && !isCurrent();
  try {
    if (stale()) return null;
    if (!Array.isArray(observations) || observations.length === 0) return null;
    const { [LEFTOVER_SETTING_KEY]: enabled } = await chrome.storage.sync.get({ [LEFTOVER_SETTING_KEY]: true });
    const stored = (await chrome.storage.local.get({ [LEFTOVER_STATE_KEY]: {} }))[LEFTOVER_STATE_KEY] || {};
    const { send, prune } = planLeftover(observations, now, stored);
    if (prune.length) {
      for (const k of prune) delete stored[k];
      await chrome.storage.local.set({ [LEFTOVER_STATE_KEY]: stored });
    }
    if (!enabled || send.length === 0) return null;
    // One card per check: the budget would refuse a second one anyway, and a refused card stays
    // unmarked so it is judged again on a later collection.
    const c = send[0];
    const slot = await claimNudgeSlot(LEFTOVER_CATEGORY, now);
    if (!slot.granted) return null;
    const notifId = `${LEFTOVER_NOTIF_PREFIX}${c.provider}-${c.resetsAtMs}`;
    // 🔴 From the claim until the card is on screen, ANY failure (stale account, a copy lookup that
    // throws, create() refused) hands the slot back — otherwise one bad read silences every nudge
    // for 24h without the user having seen anything (Codex R2-B1).
    try {
      if (stale()) throw new Error('stale account');
      const label = PROVIDER_LABELS[c.provider] || c.provider;
      const title = await bt('leftover_title', label, Math.max(0, Math.round(100 - c.util)));
      const message = await bt('leftover_msg', resetClock(c.resetsAtMs));
      if (stale()) throw new Error('stale account');
      await chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title,
        message,
        priority: 1,
      });
    } catch (e) {
      await releaseNudgeSlot(slot, now).catch(() => {}); // nothing was shown → day not spent, nothing marked
      return null;
    }
    // Marked only once shown. Re-read so a concurrent prune/mark is not overwritten.
    const cur = (await chrome.storage.local.get({ [LEFTOVER_STATE_KEY]: {} }))[LEFTOVER_STATE_KEY] || {};
    cur[c.stateKey] = c.resetsAtMs;
    await chrome.storage.local.set({ [LEFTOVER_STATE_KEY]: cur });
    return notifId;
  } catch (e) {
    console.warn('[Claude Tuner] leftover notify:', e && e.message);
    return null;
  }
}

// Builders the collectors use, so the two call sites cannot disagree on the observation shape.
// Claude's seven_day is a weekly window by definition (no reported length).
export function claudeLeftoverObservation(uuid, plan, util, resetsAt, name, util5h = null) {
  return { provider: 'claude', account: uuid, plan, util, util5h, resetsAt, windowSeconds: WEEK_SECONDS, name: name || null };
}
export function chatgptLeftoverObservation(org) {
  return {
    provider: 'chatgpt', account: org.uuid, plan: org.plan, util: org.d7, util5h: org.h5 ?? null, resetsAt: org.resetsAt7d,
    windowSeconds: org.w7s ?? null, name: org.name || null,
  };
}
