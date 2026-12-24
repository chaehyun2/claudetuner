// bg/down-ask.js — the extension's side of 「ask before downgrading」 (#4145, docs/plans/plan-down-ask.md).
//
// The daily run found that a smaller Claude plan would do, and the person has not agreed to automatic downgrades. The
// server then holds ONE open question, `down_ask` in GET /api/snapshots/admin-order-setting. This module reads it for the
// popup card (ui/down-ask-card.js), shows one Chrome notification per stage (7 / 3 / 1 days before the renewal) and sends
// the answer (POST /api/snapshots/plan-down-ask).
//
// 🔴 Rules:
//   - The notification never changes a plan: its accept button opens the popup card, the only surface that can say that
//     accepting keeps automatic downgrades on and that going back up is charged the same day. Declining may be sent
//     straight from it.
//   - Identity = the ext_token account. Every request is pinned to it, the stored question carries it (`me`), and a
//     question is shown, announced or answered only while that account is still the signed-in one. No other question's
//     notification stays in the tray.
//   - Read only for an install that collects a Claude ladder plan, at most once per DOWN_ASK_CACHE_MS, and never when the
//     popup or the sidebar card has just read the same endpoint. Only an open question is re-read sooner.
//   - No `down_ask` field (flag off, or the server could not read it) = nothing at all on any surface.
import { getConfig, getExtToken, authedFetch } from './storage.js';
import { extTokenEmailRaw } from './ext-token-claims.js';
import { isServerSyncStalled } from './server-reach.js';
import { claimNudgeSlot, releaseNudgeSlot } from './notifications.js';
import { bgLang } from './i18n.js';
import { PAP_NUDGE_CACHE_KEY, PAP_NUDGE_CACHE_MS, PAP_NUDGE_FROM_PLANS } from '../ui/pap-nudge.js';
import { CG_PROMO_PLAN_KEY } from './cg-promo.js';
import { DOWN_ASK_KEY, sameAccount, downAskRecord, sanitizeDownAsk, downAskDaysLeft, downAskStage, visibleDownAsk, downAskCopy, downAskNotifId, downAskIdFromNotif } from './down-ask-model.js';

/** { `${ask_id}|${stage}`: ms shown } */
export const DOWN_ASK_NOTIFIED_KEY = '_downAskNotified';
// Its own telemetry bucket (#4162). The worker drops a category it does not list (ae/lifecycle.ts NOTIF_CATEGORIES),
// so the worker that lists 'down-ask' must be live before an extension sends it.
export const DOWN_ASK_CATEGORY = 'down-ask';
export const DOWN_ASK_CACHE_MS = PAP_NUDGE_CACHE_MS;
/** A question is announced, or drawn in a popup being opened, only from an answer this recent: it may have been answered
 *  by mail or in the app since. */
export const DOWN_ASK_FRESH_MS = 10 * 60 * 1000;
const READ_PATH = '/api/snapshots/admin-order-setting';
const ANSWER_PATH = '/api/snapshots/plan-down-ask';
const TIMEOUT_MS = 20 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOTIFIED_KEEP_MS = 60 * DAY_MS;
/** A question answered on another surface: the banner's preview only learns of the pause from the next daily run. */
const ELSEWHERE_HOLD_MS = 2 * DAY_MS;
const ACCOUNTS_MAX = 5;
export const DOWN_ASK_ACTIONS = Object.freeze(['accept', 'decline', 'stop', 'resume']);
/** Codes after which this question cannot be answered any more — the card says so and offers no button. */
export const DOWN_ASK_FINAL_CODES = Object.freeze(['ask_not_found', 'ask_expired', 'ask_declined', 'ask_stopped', 'ask_accepted', 'ask_stale', 'order_open', 'order_refused', 'feature_off']);

const currentEmail = async () => extTokenEmailRaw(await getExtToken());
const readMap = async () => (await chrome.storage.local.get({ [DOWN_ASK_KEY]: null }))[DOWN_ASK_KEY] || {};
const readRecord = async (email) => downAskRecord(await readMap(), email);
/** Only from inside `serialized`: the map is read, changed and written back. */
async function writeRecord(rec) {
  const all = { ...await readMap(), [rec.me.toLowerCase()]: rec };
  const keep = Object.entries(all).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).filter(([k], i) => i < ACCOUNTS_MAX || sameAccount(k, rec.me));
  await chrome.storage.local.set({ [DOWN_ASK_KEY]: Object.fromEntries(keep) });
}

/** The Claude plans of the downgrade ladder this install collects. */
async function ladderPlans() {
  const { collectedOrgs, lastStatus } = await chrome.storage.local.get({ collectedOrgs: [], lastStatus: null });
  const plans = (Array.isArray(collectedOrgs) ? collectedOrgs : []).filter((o) => o && (o.provider || 'claude') === 'claude').map((o) => o.plan);
  plans.push(lastStatus?.snapshot?.plan);
  return [...new Set(plans.filter((p) => PAP_NUDGE_FROM_PLANS.claude.includes(p)))];
}

/** Our notifications whose question id passes `gone` leave the tray. */
async function clearNotices(gone = () => true) {
  const all = await chrome.notifications.getAll();
  for (const id of Object.keys(all || {})) { const q = downAskIdFromNotif(id); if (q != null && gone(q)) chrome.notifications.clear(id); }
}

// One at a time — reads AND answers: a read that left before an answer must not write the answered question back.
let _chain = Promise.resolve();
function serialized(fn) {
  const run = _chain.then(fn, fn);
  _chain = run.then(() => {}, () => {});
  return run;
}

/** The newest answer already held for `email`, as a record: this module's, or the popup's / the sidebar card's read of the
 *  same endpoint — never one read before this person last answered. */
async function heldRecord(email, own, now) {
  const st = await chrome.storage.local.get({ [PAP_NUDGE_CACHE_KEY]: null, [CG_PROMO_PLAN_KEY]: null });
  const since = (own && own.since) || 0;
  const usable = (at) => typeof at === 'number' && at <= now && at > since;
  let best = own && usable(own.at) ? own : null;
  for (const [c, at] of [[st[PAP_NUDGE_CACHE_KEY], 'at'], [st[CG_PROMO_PLAN_KEY], 'startedAt']]) {
    if (!c || !c.data || !sameAccount(c.email, email) || !usable(c[at])) continue;
    if (!best || c[at] > best.at) best = fromAnswer(c.data, email, c[at], own);
  }
  return best;
}

/** One server answer → this account's record. A missing field says nothing about 「stop」: the last known value stays. */
function fromAnswer(data, email, at, prev) {
  const ask = sanitizeDownAsk(data.down_ask);
  const heldUntil = (prev && prev.heldUntil) || 0;
  return { me: email, at, since: (prev && prev.since) || 0, ask,
    stopped: typeof data.down_ask_stopped === 'boolean' ? data.down_ask_stopped : !!(prev && prev.stopped),
    heldUntil: prev && prev.ask && !ask && 'down_ask' in data ? Math.max(heldUntil, at + ELSEWHERE_HOLD_MS) : heldUntil };
}

async function fetchAnswer(email) {
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return null;
  const resp = await authedFetch(config, `${config.serverUrl.replace(/\/+$/, '')}${READ_PATH}?user_email=${encodeURIComponent(email)}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) }, { requireTokenEmail: email }).catch(() => null);
  if (!resp || !resp.ok) return null;
  const data = await resp.json().catch(() => null);
  return data && typeof data === 'object' ? data : null;
}

/** What the popup may draw from storage alone (no network): { ask, me }; `stale` = not without a read first. */
export async function getDownAsk(now = Date.now()) {
  const email = await currentEmail();
  if (!email || await isServerSyncStalled()) return { ask: null, me: email };
  const rec = await readRecord(email);
  const ask = visibleDownAsk(rec, email, await ladderPlans(), now);
  // An old answer, or one from before a reply that was lost, may have been answered since: only a read may draw it.
  const stale = !!ask && (now - rec.at >= DOWN_ASK_FRESH_MS || rec.at <= rec.since);
  return sameAccount(await currentEmail(), email) ? { ask, me: email, ...(stale ? { stale } : {}) } : { ask: null, me: null };
}

/**
 * Bring the question up to date. `notify` (the 6-hour alarm): also show the notification of the current stage.
 * → { ask, me } as the popup may draw it, or null when nothing could be judged (signed out, sync stopped, server unreachable).
 */
export function refreshDownAsk(opts = {}) {
  return serialized(() => refreshOnce(opts).catch((e) => { console.warn('[down-ask] refresh failed', e?.message || e); return null; }));
}

async function refreshOnce({ notify = false, now = Date.now() } = {}) {
  const email = await currentEmail();
  let plans = await ladderPlans();
  const own = await readRecord(email);
  if (!visibleDownAsk(own, email, plans, now)) await clearNotices();   // past its renewal: known without the server
  if (!email || await isServerSyncStalled()) return null;
  if (!plans.length) return { ask: null, me: email };
  let rec = await heldRecord(email, own, now);
  const open = visibleDownAsk(rec, email, plans, now);
  const { [DOWN_ASK_NOTIFIED_KEY]: marks } = await chrome.storage.local.get({ [DOWN_ASK_NOTIFIED_KEY]: {} });
  const due = (ask) => { const s = ask && downAskStage(downAskDaysLeft(ask, now)); return s && !marks[`${ask.ask_id}|${s}`] ? s : null; };
  const maxAge = open && (!notify || due(open)) ? DOWN_ASK_FRESH_MS : DOWN_ASK_CACHE_MS;
  if (!rec || now - rec.at >= maxAge) {
    // The last read failed a moment ago and nothing was being asked: a popup opened again does not ask again. One held
    // back only by a lost answer is still read (#4177).
    if (!open && !own?.ask && own?.tried > own?.since && now >= own.tried && now - own.tried < DOWN_ASK_FRESH_MS) return null;
    const data = await fetchAnswer(email);
    if (!sameAccount(await currentEmail(), email)) return null;
    if (!data) {
      if (rec?.stopped) await clearNotices();   // stopped on another surface: known without the server
      await writeRecord({ ...(own || { me: email, at: 0, since: 0, ask: null, stopped: false, heldUntil: 0 }), tried: now });
      return null;
    }
    rec = fromAnswer(data, email, now, rec || own);
    // While it was out another surface may have read a newer answer, or the collect another plan.
    const later = await heldRecord(email, own, Math.max(now, Date.now()));
    if (later && later.at > rec.at) rec = later;
    plans = await ladderPlans();
  }
  await writeRecord(rec);
  const ask = visibleDownAsk(rec, email, plans, now);
  // A notification stays only while it still says what the question says (its date or plan can move under the same id).
  const unchanged = !!ask && JSON.stringify(own?.ask) === JSON.stringify(ask);
  await clearNotices((q) => !unchanged || q !== ask.ask_id);
  const stage = notify && ask ? due(ask) : null;
  if (stage) await announce(email, ask, stage, marks, now);
  return sameAccount(await currentEmail(), email) ? { ask, me: email } : null;
}

async function announce(email, ask, stage, marks, now) {
  const slot = await claimNudgeSlot(DOWN_ASK_CATEGORY, now);
  if (!slot.granted) return;   // quiet hours or another notification today: the next alarm of this stage tries again
  const id = downAskNotifId(ask.ask_id, stage);
  const kept = Object.fromEntries(Object.entries(marks).filter(([, ms]) => typeof ms === 'number' && now - ms < NOTIFIED_KEEP_MS));
  // Marked BEFORE it is shown: a worker stopped in between loses a reminder instead of sending it twice.
  await chrome.storage.local.set({ [DOWN_ASK_NOTIFIED_KEY]: { ...kept, [`${ask.ask_id}|${stage}`]: now } });
  try {
    const copy = downAskCopy(ask, await bgLang());
    await clearNotices();      // an earlier stage's card still in the tray
    if (!sameAccount(await currentEmail(), email)) throw new Error('account changed');
    await chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title: copy.title, message: copy.body,
      buttons: [{ title: copy.accept }, { title: copy.decline }], requireInteraction: true, priority: 1 });
  } catch {
    await releaseNudgeSlot(slot, now).catch(() => {});   // nothing on screen → neither the day nor the stage is spent
    await chrome.storage.local.set({ [DOWN_ASK_NOTIFIED_KEY]: kept });
    return;
  }
  if (!sameAccount(await currentEmail(), email)) chrome.notifications.clear(id);   // switched while the card was being shown
}

/**
 * Send the person's answer to question `askId`, as they saw it (`toPlan`, `team`, `once`).
 * → { ok: true, ... } or { ok: false, code, final, ask? }: `final` = nothing left to press, `ask` = the question that
 * replaced it (ask_changed). Pressing again after a lost answer is safe: the server answers with the same order.
 */
export function answerDownAsk(req = {}) {
  return serialized(() => answerOnce(req).catch(() => ({ ok: false, code: 'error', final: false })));
}

async function answerOnce({ action, askId, toPlan, team, once, me }) {
  const no = (code, extra = {}) => ({ ok: false, code, final: DOWN_ASK_FINAL_CODES.includes(code), ...extra });
  if (!DOWN_ASK_ACTIONS.includes(action)) return no('invalid');
  const email = await currentEmail();
  if (!email) return no('signed_out');
  // `me` = the account the card was drawn for: a page left open over an account switch answers for nobody.
  if (me !== undefined && !sameAccount(me, email)) return no('ask_not_found');
  const rec = await readRecord(email);
  if (!rec || (action !== 'resume' && rec.ask?.ask_id !== askId)) return no('ask_not_found');
  if (action === 'accept' && (typeof once !== 'boolean' || typeof toPlan !== 'string')) return no('invalid');
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return no('error');
  const save = async (patch) => writeRecord({ ...(await readRecord(email) || rec), ...patch });
  // From here on whatever was read before is void, also when the reply is lost: the next read asks the server.
  // (TIMEOUT_MS ahead: a worker stopped mid-request never gets to write the real end below.)
  await save({ since: Date.now() + TIMEOUT_MS });
  const body = { user_email: email, action, ...(action === 'resume' ? {} : { ask_id: askId }), ...(action === 'accept' ? { to_plan: toPlan, team: team === true, once } : {}) };
  const resp = await authedFetch(config, `${config.serverUrl.replace(/\/+$/, '')}${ANSWER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
  }, { requireTokenEmail: email }).catch(() => null);
  const d = resp ? await resp.json().catch(() => null) : null;
  const now = Date.now();
  await save({ since: now });   // a read another surface started while this was out may predate the answer too
  if (!resp) return no('error');
  // The question is closed: this account's record says so, whoever is signed in by now; the banner reads `since` from it.
  const close = async (patch) => {
    await save({ at: now + 1, since: now, ask: null, ...patch });
    await clearNotices((q) => q === askId);
  };
  if (!resp.ok || !d || d.ok !== true) {
    const said = d && typeof d.code === 'string' ? d.code : resp.status === 401 || resp.status === 403 ? 'signed_out' : 'error';
    const next = said === 'ask_changed' ? sanitizeDownAsk(d.down_ask) : null;
    const code = said === 'ask_changed' && !next ? 'ask_stale' : said;   // changed into one that cannot be answered
    if (next) { await save({ at: now + 1, since: now, ask: next }); await clearNotices((q) => q === askId); return no(code, { ask: next }); }
    if (DOWN_ASK_FINAL_CODES.includes(code)) await close(code === 'ask_stopped' ? { stopped: true } : code === 'ask_declined' ? { heldUntil: Math.max(rec.heldUntil || 0, now + ELSEWHERE_HOLD_MS) } : {});
    return no(code);
  }
  if (action === 'resume') {
    await save({ stopped: false, at: 0 });   // at 0: the read below really asks
    return { ok: true, view: await refreshOnce().catch(() => null) };   // the server may have opened the question again
  }
  const iso = typeof d.pause_until === 'string' ? d.pause_until.replace(' ', 'T') : '';
  const paused = Date.parse(/(Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : `${iso}Z`);
  const stopped = action === 'stop' || d.status === 'stopped';   // 「not this time」 to a question stopped on another surface
  await close({ ...(stopped ? { stopped: true } : {}), ...(Number.isFinite(paused) ? { heldUntil: paused } : {}) });
  return { ok: true, stopped, team: typeof d.team === 'boolean' ? d.team : null, once: typeof d.once === 'boolean' ? d.once : null,   // null: the server could not read back what it stored
    pauseUntil: Number.isFinite(paused) ? paused : null,
    // What was really ordered — an earlier answer of this question may have been given elsewhere, or its date moved.
    already: d.already === true, orderStatus: typeof d.order_status === 'string' ? d.order_status : null,
    toPlan: typeof d.to_plan === 'string' ? d.to_plan : null, effectiveDate: typeof d.effective_date === 'string' ? d.effective_date : null };
}

/** storage.onChanged: another account signed in (or out) → the previous account's card leaves the tray at once. */
export async function onDownAskStorageChange(changes, area) {
  if (area !== 'local' || !changes.extToken) return;
  const sweep = async () => { const keep = (await readRecord(await currentEmail()))?.ask?.ask_id; await clearNotices((q) => q !== keep); };
  await sweep().catch(() => {});              // now, not after a request that is still out
  await serialized(sweep).catch(() => {});    // and after it, in case it was just showing one
}
