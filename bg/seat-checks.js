// bg/seat-checks.js — the member's side of the idle-seat confirmation (#3089 B3, docs/plans/competitor-gap-p1.md §2.2 ② / §2.4).
//
// A team admin asks 「do you still use this paid Claude seat?」 for a seat with no visible usage in 3 weeks. This module reads
// the open requests addressed to the signed-in account (GET /api/ext/seat-checks), keeps them for the popup card, shows ONE
// notification per request, and sends the member's answer (POST /api/ext/seat-checks/:id {answer}).
//
// 🔴 Rules:
//   - Only a login-proven ext_token (the server refuses anything else). Every read is pinned to the token's account and is
//     dropped when the token changed while it was in flight; the stored list carries that account (`me`) and is shown only
//     while it is still the signed-in one — a sign-out or account switch never shows another account's request.
//   - Not on the collection hot path: read on the 6-hour recommendation alarm and when the popup opens.
//   - A 404 on answer = already answered / expired / no longer a member → the card goes, nothing is retried.
//   - The notification is a nudge (claimNudgeSlot: daily budget + quiet hours). It is marked only once it is on screen, so a
//     refused slot is tried again on the next read; the popup card shows the request regardless.
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { idlePart } from './slow-poll.js';
import { claimNudgeSlot, releaseNudgeSlot } from './notifications.js';
import { bt } from './i18n.js';
import { SEAT_CHECK_NOTIF_PREFIX } from './constants.js';

export const SEAT_CHECKS_KEY = '_seatChecks';                 // { me, checks: [...], at }
export const SEAT_CHECKS_NOTIFIED_KEY = '_seatChecksNotified'; // { [id]: ms shown }
export const SEAT_CHECK_CATEGORY = 'seat-check';
export const SEAT_CHECK_ANSWERS = Object.freeze(['using', 'not_using']);
const PATH = '/api/ext/seat-checks';
const LIST_MAX = 20;                                           // the server's LIST_MAX
const NOTIFIED_KEEP_MS = 60 * 24 * 60 * 60 * 1000;            // a request lives 14 days; marks outlive it comfortably

/** Pure: the server's list → the rows we keep (strings capped, unknown shapes dropped). */
export function sanitizeSeatChecks(raw) {
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return (Array.isArray(raw) ? raw : [])
    .filter((x) => x && Number.isInteger(x.id) && x.id > 0 && typeof x.plan === 'string')
    .slice(0, LIST_MAX)
    .map((x) => ({ id: x.id, plan: text(x.plan, 40), org_name: text(x.org_name, 100), requested_at: text(x.requested_at, 40), expires_at: text(x.expires_at, 40) }));
}

/** Pure: the stored list as the popup may show it — only for `email` (the signed-in account) and not expired. */
export function visibleSeatChecks(stored, email, now = Date.now()) {
  if (!stored || !email || stored.me !== email || !Array.isArray(stored.checks)) return [];
  return stored.checks.filter((x) => { const exp = Date.parse(x.expires_at); return !Number.isFinite(exp) || exp > now; });
}

/** Pure: the first request not yet announced, and the marks to keep (pruned to NOTIFIED_KEEP_MS). */
export function planSeatCheckNotice(checks, notified, now = Date.now()) {
  const keep = {};
  for (const [k, ms] of Object.entries(notified || {})) if (typeof ms === 'number' && now - ms < NOTIFIED_KEEP_MS) keep[k] = ms;
  const next = (checks || []).find((x) => !keep[String(x.id)]) || null;
  return { next, keep };
}

export const seatCheckNotifId = (id) => `${SEAT_CHECK_NOTIF_PREFIX}${id}`;
/** Notification id → request id (null = not a seat-check card). */
export function seatCheckIdFromNotif(notifId) {
  const s = String(notifId || '');
  if (!s.startsWith(SEAT_CHECK_NOTIF_PREFIX)) return null;
  const id = Number(s.slice(SEAT_CHECK_NOTIF_PREFIX.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function readStored() {
  return (await chrome.storage.local.get({ [SEAT_CHECKS_KEY]: null }))[SEAT_CHECKS_KEY];
}

/** The open requests for the signed-in account, from storage (no network). */
export async function getSeatChecks(now = Date.now()) {
  const email = await loginProvenTokenEmail();
  return visibleSeatChecks(await readStored(), email, now);
}

/**
 * Read the open requests from the server, store them, and announce one new request. Returns the visible list, or null
 * when nothing could be read (no login-proven token, network/server error, account switched mid-flight — the stored
 * list is then left as it was, and still shown only to its own account).
 */
// One refresh at a time (R1-B4): two refreshes (alarm + popup) reading the same notice marks would let the second
// write back a stale copy and announce the same request again. One MV3 worker instance → a module chain covers it.
let _refreshChain = Promise.resolve();

export function refreshSeatChecks(opts = {}) {
  const run = _refreshChain.then(() => refreshOnce(opts), () => refreshOnce(opts));
  _refreshChain = run.then(() => {}, () => {});
  return run;
}

async function refreshOnce({ notify = true, now = Date.now(), poll = null } = {}) {
  try {
    const email = await loginProvenTokenEmail();
    if (!email) return null;
    const config = await getConfig().catch(() => null);
    if (!config?.serverUrl) return null;
    let data = idlePart(poll, email, 'seat_checks', 'checks', (await readStored())?.at);   // the slow timer's shared answer
    if (!data) {
      const resp = await authedFetch(config, `${config.serverUrl}${PATH}`, {}, { requireTokenEmail: email }).catch(() => null);
      if (!resp || !resp.ok) return null;
      data = await resp.json().catch(() => null);
    }
    if (!data || (await loginProvenTokenEmail()) !== email) return null;
    const checks = sanitizeSeatChecks(data.checks);
    await chrome.storage.local.set({ [SEAT_CHECKS_KEY]: { me: email, checks, at: now } });
    if (notify) await announce(email, checks, now);
    // The account can change during the notice's awaits (R1-B1): never hand one account's list to another's popup.
    if ((await loginProvenTokenEmail()) !== email) return null;
    return visibleSeatChecks({ me: email, checks }, email, now);
  } catch (e) {
    console.warn('[seat-checks] refresh failed', e?.message || e);
    return null;
  }
}

async function announce(email, checks, now) {
  const { [SEAT_CHECKS_NOTIFIED_KEY]: notified } = await chrome.storage.local.get({ [SEAT_CHECKS_NOTIFIED_KEY]: {} });
  const { next, keep } = planSeatCheckNotice(checks, notified, now);
  if (!next) { await chrome.storage.local.set({ [SEAT_CHECKS_NOTIFIED_KEY]: keep }); return; }
  const slot = await claimNudgeSlot(SEAT_CHECK_CATEGORY, now);
  if (!slot.granted) { await chrome.storage.local.set({ [SEAT_CHECKS_NOTIFIED_KEY]: keep }); return; }
  try {
    if ((await loginProvenTokenEmail()) !== email) throw new Error('account changed');
    await chrome.notifications.create(seatCheckNotifId(next.id), {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: await bt('seat_check_notif_title'),
      message: await bt('seat_check_notif_msg', next.org_name || '—', next.plan),
      buttons: [{ title: await bt('seat_check_using') }, { title: await bt('seat_check_not_using') }],
      requireInteraction: true,
      priority: 1,
    });
  } catch (e) {
    await releaseNudgeSlot(slot, now).catch(() => {});   // nothing on screen → the day is not spent, nothing marked
    await chrome.storage.local.set({ [SEAT_CHECKS_NOTIFIED_KEY]: keep });
    return;
  }
  keep[String(next.id)] = now;
  await chrome.storage.local.set({ [SEAT_CHECKS_NOTIFIED_KEY]: keep });
}

/** Drop one request from the stored list (answered, or gone on the server) and clear its notification. */
async function forget(id) {
  const stored = await readStored();
  if (stored && Array.isArray(stored.checks)) {
    await chrome.storage.local.set({ [SEAT_CHECKS_KEY]: { ...stored, checks: stored.checks.filter((x) => x.id !== id) } });
  }
  chrome.notifications.clear(seatCheckNotifId(id), () => void chrome.runtime.lastError);
}

/**
 * The member's answer. { ok: true } = recorded; { ok: true, gone: true } = the server no longer has it open (404 —
 * answered elsewhere, expired, or no longer a member): the card goes either way. { ok: false } = try again later.
 */
export async function answerSeatCheck(id, answer) {
  if (!Number.isInteger(id) || id <= 0 || !SEAT_CHECK_ANSWERS.includes(answer)) return { ok: false, reason: 'invalid' };
  const email = await loginProvenTokenEmail();
  if (!email) return { ok: false, reason: 'tuner_login' };
  const stored = await readStored();
  if (!visibleSeatChecks(stored, email).some((x) => x.id === id)) return { ok: false, reason: 'not_found' };
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return { ok: false, reason: 'error' };
  const resp = await authedFetch(config, `${config.serverUrl}${PATH}/${id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer }),
  }, { requireTokenEmail: email }).catch(() => null);
  if (resp && resp.status === 404) { await forget(id); return { ok: true, gone: true }; }
  if (!resp || !resp.ok) return { ok: false, reason: 'error' };
  await forget(id);
  return { ok: true };
}
