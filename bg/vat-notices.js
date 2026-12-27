// bg/vat-notices.js — the member's side of the team admin's VAT note (#3418).
//
// A team admin stored the company's business registration number and pressed 「팀원에게 알리기」 for the members whose
// personal Claude / ChatGPT subscription still pays 10% VAT. This module reads the notes addressed to the signed-in
// account (GET /api/ext/vat-notices), keeps them for the popup card, shows ONE notification per note, and dismisses one
// (POST /api/ext/vat-notices/:orgId/dismiss). The extension never enters the number anywhere — the member copies it.
//
// 🔴 Rules (the same as bg/seat-checks.js):
//   - Only a login-proven ext_token (the server refuses anything else). Every read is pinned to the token's account and is
//     dropped when the token changed while it was in flight; the stored list carries that account (`me`) and is shown only
//     while it is still the signed-in one — a sign-out or account switch never shows another account's company number.
//   - Not on the collection hot path: read on the 6-hour recommendation alarm and when the popup opens.
//   - The notification is a nudge (claimNudgeSlot: daily budget + quiet hours), marked only once it is on screen.
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { idlePart } from './slow-poll.js';
import { claimNudgeSlot, releaseNudgeSlot } from './notifications.js';
import { bt } from './i18n.js';
import { VAT_NOTICE_NOTIF_PREFIX } from './constants.js';

export const VAT_NOTICES_KEY = '_vatNotices';                 // { me, notices: [...], at }
export const VAT_NOTICES_NOTIFIED_KEY = '_vatNoticesNotified'; // { [email|orgId|requested_at]: ms shown }
export const VAT_NOTICE_CATEGORY = 'vat-notice';
const PATH = '/api/ext/vat-notices';
const LIST_MAX = 5;                                            // the server's LIMIT
const NOTIFIED_KEEP_MS = 60 * 24 * 60 * 60 * 1000;            // a note shows 30 days; marks outlive it comfortably
const BUSINESS_NO_RE = /^\d{3}-\d{2}-\d{5}$/;
const CARD_DAYS = 30;                                          // = the server's VAT_NOTICE_CARD_DAYS (vat-notice-probe pins it)
const CARD_MS = CARD_DAYS * 24 * 60 * 60 * 1000;

/** Pure: the server's list → the rows we keep (strings capped, unknown shapes dropped). */
export function sanitizeVatNotices(raw) {
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return (Array.isArray(raw) ? raw : [])
    .filter((x) => x && Number.isInteger(x.org_id) && x.org_id > 0 && typeof x.business_no === 'string' && BUSINESS_NO_RE.test(x.business_no)
      && typeof x.company_name === 'string' && x.company_name && (x.claude === true || x.chatgpt === true))
    .slice(0, LIST_MAX)
    .map((x) => ({ org_id: x.org_id, org_name: text(x.org_name, 100), company_name: text(x.company_name, 100), business_no: x.business_no,
      requested_at: text(x.requested_at, 40), claude: x.claude === true, chatgpt: x.chatgpt === true,
      ...(x.chatgpt === true && typeof x.chatgpt_until === 'string' ? { chatgpt_until: x.chatgpt_until.slice(0, 40) } : {}) }));
}

/**
 * Pure: the stored list as the popup may show it — only for `email` (the signed-in account), and only notes the server
 * would still show (requested within CARD_DAYS). The popup paints the stored list before the fresh read and keeps it when
 * that read fails, so without the age check an offline popup kept showing a note past the server's window.
 */
export function visibleVatNotices(stored, email, now = Date.now()) {
  if (!stored || !email || stored.me !== email || !Array.isArray(stored.notices)) return [];
  return stored.notices.flatMap((n) => {
    const at = Date.parse(n?.requested_at);
    if (!Number.isFinite(at) || now - at > CARD_MS) return [];
    // #4229: the server stops counting a ChatGPT verdict nobody re-read (14 days, CHATGPT_VAT_FRESH_MS) and says when
    // (`chatgpt_until`). Past it the stored card drops its ChatGPT part — the whole card when nothing else is left.
    const until = Date.parse(n?.chatgpt_until);
    if (!n.chatgpt || !Number.isFinite(until) || now <= until) return [n];
    return n.claude ? [{ ...n, chatgpt: false }] : [];
  });
}

// Per account: one admin press notifies several members with the same org_id|requested_at — another account signed in
// on this browser later must still get its own notification.
const noticeKey = (email, n) => `${email}|${n.org_id}|${n.requested_at}`;

/** Pure: the first note not yet announced to `email`, and the marks to keep (pruned to NOTIFIED_KEEP_MS). */
export function planVatNotice(notices, notified, now = Date.now(), email = '') {
  const keep = {};
  for (const [k, ms] of Object.entries(notified || {})) if (typeof ms === 'number' && now - ms < NOTIFIED_KEEP_MS) keep[k] = ms;
  const next = (notices || []).find((x) => !keep[noticeKey(email, x)]) || null;
  return { next, keep };
}

export const vatNoticeNotifId = (orgId) => `${VAT_NOTICE_NOTIF_PREFIX}${orgId}`;
export const isVatNoticeNotif = (notifId) => String(notifId || '').startsWith(VAT_NOTICE_NOTIF_PREFIX);

async function readStored() {
  return (await chrome.storage.local.get({ [VAT_NOTICES_KEY]: null }))[VAT_NOTICES_KEY];
}

/** The notes for the signed-in account, from storage (no network). */
export async function getVatNotices() {
  const email = await loginProvenTokenEmail();
  return visibleVatNotices(await readStored(), email);
}

// One at a time — refreshes AND dismisses: two refreshes reading the same marks would announce one note twice, and a
// refresh whose GET left before a dismiss would write the dismissed note back after it.
let _refreshChain = Promise.resolve();

function serialized(fn) {
  const run = _refreshChain.then(fn, fn);
  _refreshChain = run.then(() => {}, () => {});
  return run;
}

export function refreshVatNotices(opts = {}) {
  return serialized(() => refreshOnce(opts));
}

/** null = nothing could be read (no login-proven token, network/server error, account switched mid-flight). */
async function refreshOnce({ notify = true, now = Date.now(), poll = null } = {}) {
  try {
    const email = await loginProvenTokenEmail();
    if (!email) return null;
    const config = await getConfig().catch(() => null);
    if (!config?.serverUrl) return null;
    let data = idlePart(poll, email, 'vat_notices', 'notices', (await readStored())?.at);   // the slow timer's shared answer
    if (!data) {
      const resp = await authedFetch(config, `${config.serverUrl}${PATH}`, {}, { requireTokenEmail: email }).catch(() => null);
      if (!resp || !resp.ok) return null;
      data = await resp.json().catch(() => null);
    }
    if (!data || (await loginProvenTokenEmail()) !== email) return null;
    const notices = sanitizeVatNotices(data.notices);
    await chrome.storage.local.set({ [VAT_NOTICES_KEY]: { me: email, notices, at: now } });
    if (notify) await announce(email, notices, now);
    if ((await loginProvenTokenEmail()) !== email) return null;
    return visibleVatNotices({ me: email, notices }, email);
  } catch (e) {
    console.warn('[vat-notices] refresh failed', e?.message || e);
    return null;
  }
}

async function announce(email, notices, now) {
  const { [VAT_NOTICES_NOTIFIED_KEY]: notified } = await chrome.storage.local.get({ [VAT_NOTICES_NOTIFIED_KEY]: {} });
  const { next, keep } = planVatNotice(notices, notified, now, email);
  if (!next) { await chrome.storage.local.set({ [VAT_NOTICES_NOTIFIED_KEY]: keep }); return; }
  const slot = await claimNudgeSlot(VAT_NOTICE_CATEGORY, now);
  if (!slot.granted) { await chrome.storage.local.set({ [VAT_NOTICES_NOTIFIED_KEY]: keep }); return; }
  try {
    if ((await loginProvenTokenEmail()) !== email) throw new Error('account changed');
    await chrome.notifications.create(vatNoticeNotifId(next.org_id), {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: await bt('vat_notice_notif_title'),
      message: await bt('vat_notice_notif_msg', next.org_name || '—'),
      priority: 1,
    });
  } catch (e) {
    await releaseNudgeSlot(slot, now).catch(() => {});   // nothing on screen → the day is not spent, nothing marked
    await chrome.storage.local.set({ [VAT_NOTICES_NOTIFIED_KEY]: keep });
    return;
  }
  keep[noticeKey(email, next)] = now;
  await chrome.storage.local.set({ [VAT_NOTICES_NOTIFIED_KEY]: keep });
}

/** Hide one org's note: the server stops listing it (404 = already gone — the card goes either way). */
export function dismissVatNotice(orgId) {
  return serialized(() => dismissOnce(orgId));
}

async function dismissOnce(orgId) {
  if (!Number.isInteger(orgId) || orgId <= 0) return { ok: false, reason: 'invalid' };
  const email = await loginProvenTokenEmail();
  if (!email) return { ok: false, reason: 'tuner_login' };
  if (!visibleVatNotices(await readStored(), email).some((x) => x.org_id === orgId)) return { ok: false, reason: 'not_found' };
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return { ok: false, reason: 'error' };
  const resp = await authedFetch(config, `${config.serverUrl}${PATH}/${orgId}/dismiss`, { method: 'POST' }, { requireTokenEmail: email }).catch(() => null);
  if (!resp || (!resp.ok && resp.status !== 404)) return { ok: false, reason: 'error' };
  const stored = await readStored();
  if (stored && stored.me === email && Array.isArray(stored.notices)) {
    await chrome.storage.local.set({ [VAT_NOTICES_KEY]: { ...stored, notices: stored.notices.filter((x) => x.org_id !== orgId) } });
  }
  chrome.notifications.clear(vatNoticeNotifId(orgId), () => void chrome.runtime.lastError);
  return { ok: true };
}
