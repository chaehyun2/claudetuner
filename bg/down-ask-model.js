// bg/down-ask-model.js — the pure half of the downgrade question (#4145): its stored shape, its stages and its words.
// No chrome.* here, so the popup (ui/down-ask-card.js, ui/pap-nudge.js) and the worker (bg/down-ask.js) share it.
import { BG_I18N, DOWN_ASK_NOTIF_PREFIX } from './constants.js';

/** storage.local { [account, lowercased]: { me, at, since, ask, stopped, heldUntil } } — written by bg/down-ask.js.
 *  Per account, so a sign-out or a switch and back never forgets a 「no」. `at` = when the answer was read; `since` = when
 *  this person last answered here: anything read before it is void. */
export const DOWN_ASK_KEY = '_downAsk';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Pure: one account, whatever the case of its address. */
export const sameAccount = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

/** Pure: this account's record, or null. */
export const downAskRecord = (map, email) => (map && email && map[String(email).toLowerCase()]) || null;

/** Pure: the server's `down_ask` → the question we keep, or null for anything that is not an answerable Claude one. */
export function sanitizeDownAsk(raw) {
  if (!raw || typeof raw !== 'object' || raw.provider !== 'claude' || raw.status !== 'open' || raw.available !== true) return null;
  if (!Number.isSafeInteger(raw.ask_id) || raw.ask_id <= 0) return null;
  const day = /^\d{4}-\d{2}-\d{2}/.exec(typeof raw.renewal_date === 'string' ? raw.renewal_date : '');
  const str = (v) => (typeof v === 'string' && v && v.length <= 40 ? v : null);
  const from_plan = str(raw.from_plan), to_plan = str(raw.to_plan), from_label = str(raw.from_label), to_label = str(raw.to_label);
  if (!day || !Number.isFinite(Date.parse(day[0])) || !from_plan || !to_plan || !from_label || !to_label) return null;
  if (typeof raw.save_usd !== 'number' || !(raw.save_usd > 0)) return null;
  return { ask_id: raw.ask_id, from_plan, to_plan, from_label, to_label, save_usd: raw.save_usd, renewal_date: day[0], team: raw.team === true };
}

/** Pure: whole UTC days from today to the renewal day (the server counts the same way). */
export const downAskDaysLeft = (ask, now) => Math.round((Date.parse(ask.renewal_date) - Math.floor(now / DAY_MS) * DAY_MS) / DAY_MS);

/** Pure: the stage the day belongs to — worker down-ask-send.ts askStage (pinned equal in test/plan-auto/07). */
export function downAskStage(days) {
  if (days >= 4 && days <= 7) return '7d';
  if (days === 2 || days === 3) return '3d';
  return days === 1 ? '1d' : null;
}

/** Pure: the stored question as `email` may see it now: its own account's, before the renewal, and about a plan this
 *  install still collects (a plan already changed by hand is not asked about again). */
export function visibleDownAsk(stored, email, plans, now) {
  const ask = stored && sameAccount(stored.me, email) ? stored.ask : null;
  return ask && plans.includes(ask.from_plan) && downAskDaysLeft(ask, now) > 0 ? ask : null;
}

/** Pure: what the older 「turn on auto-optimization」 banner must not repeat — 'all' while the question's own card is there,
 *  'claude' after a decline (until the pause ends) or a stop, else null. `data` = the banner's own server answer, read at
 *  `dataAt`: the newer of the two answers says whether the question is still open. `plans` = the Claude plans collected
 *  here: a question this install draws no card for holds only the Claude part. */
export function downAskHoldsNudge(rec, data, dataAt, plans, now) {
  const ask = rec && rec.at > dataAt ? rec.ask : sanitizeDownAsk(data && data.down_ask);
  if (ask && downAskDaysLeft(ask, now) > 0) return plans.includes(ask.from_plan) ? 'all' : 'claude';
  if ((data && data.down_ask_stopped === true) || (rec && (rec.stopped === true || (typeof rec.heldUntil === 'number' && now < rec.heldUntil)))) return 'claude';
  return null;
}

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Pure: "12월 28일" / "Dec 28" of a YYYY-MM-DD day (no time zone: it is a billing DAY). */
export function downAskDay(day, lang) {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(day || ''));
  if (!m) return '';
  return lang === 'ko' ? `${Number(m[1])}월 ${Number(m[2])}일` : `${MONTHS_EN[Number(m[1]) - 1]} ${Number(m[2])}`;
}

/** Pure: the approved words, the same in the notification, the card and the app push (worker down-ask-text.ts). */
export function downAskCopy(ask, lang) {
  const dict = BG_I18N[lang] || BG_I18N.en;
  const usd = Number.isInteger(ask.save_usd) ? String(ask.save_usd) : ask.save_usd.toFixed(2);
  const vars = { from: ask.from_label, to: ask.to_label, save: usd, day: downAskDay(ask.renewal_date, lang) };
  const fill = (key) => dict[key].replace(/\{(from|to|save|day)\}/g, (_, k) => vars[k]);
  return { title: fill('down_ask_title'), body: fill('down_ask_body'), accept: fill('down_ask_accept'), decline: fill('down_ask_decline') };
}

export const downAskNotifId = (id, stage) => `${DOWN_ASK_NOTIF_PREFIX}${id}-${stage}`;
/** Notification id → question id (null = not one of ours). */
export function downAskIdFromNotif(notifId) {
  const m = /^(\d{1,15})-[0-9a-z]+$/.exec(String(notifId || '').startsWith(DOWN_ASK_NOTIF_PREFIX) ? String(notifId).slice(DOWN_ASK_NOTIF_PREFIX.length) : '');
  return m ? Number(m[1]) : null;
}
