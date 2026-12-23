// Auto Bill Saver (구독료 자동 절약) — the extension's executor (#3868 B3-c1, docs/plans/plan-auto-billday.md §5 I-B2 ·
// I-B3 · I-B6 · I-B7 · §6.3 · §10.8 「B3-c 단위」).
//
// The server decides; this file only carries out ONE provider call per approved action:
//   state (GET /api/ext/billday/state — its `cycles[].may_*` are the lease predicate itself)
//   → pick one cycle and kind (billdayPick) → lease → read the subscription under a pinned ext_token
//   → target-state check (billdayCall: already there = no call, I-B3) → durable journal → approve (with the evidence)
//   → ONE PUT (plan-auto.js mutateOnce: one request, one transport, no retry) → result.
// 🔴 An approval whose answer was lost is never followed by a call (I-B2); a call whose outcome is unknown is reported
// `unknown` and never retried. The journal turns a service-worker death at any step into a result report, never into
// a second call.
// 🔴 `BILLDAY_CAP` is this install's E6 declaration (§1.2): 1 = "this install can run the automatic return". It ships
// in the same version as the return trigger (billdayWantReturn, B3-c1b) — an install that declared 1 without it would
// let the server reserve a down whose return nobody runs.
import { authedFetch, getConfig, getOrCreateInstallId, isAccountDeleted, extTokenEmailRaw } from './storage.js';
import { PLAN_API_MAP } from './constants.js';
import { CLAUDE_ORGS_PATH } from '../vendor-ai/sites.js';
import { subscriptionObs, currentExtToken, obsSig } from './subscription-obs.js';
import { mutateOnce } from './plan-auto.js';
import { fetchSubscriptionInfo, detectPlan } from './plan.js';
import { fetchClaudeApi } from './api.js';
import { claudeUsagePath } from './claude-usage-path.js';
import { sendableIdentity } from './vat.js';
import { saveBilldayManaged } from './billday-managed.js';
import { createCountedNotification, logNotification } from './notifications.js';
import { bt } from './i18n.js';
import { planDisplayName } from '../ui/util.js';

export const BILLDAY_CAP = 1;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
/** How often the state is read while the person has a consent (an open cycle: every collection, R1-B5). */
export const BILLDAY_STATE_EVERY_MS = 15 * MIN;
/** …and while they have neither, or the feature is off (404) — the state read is not free for the server. */
export const BILLDAY_IDLE_EVERY_MS = 6 * HOUR;
const JOURNAL_MAX_AGE_MS = 24 * HOUR;
export const BILLDAY_NEXT_KEY = 'billdayNextStateAt';
export const BILLDAY_JOURNAL_KEY = 'billdayJournal';   // { [action_id]: { email, attempt, phase, outcome?, code?, at } }
const TIER = { 'Max 5x': '5x', 'Max 20x': '20x' };
/** D2 trigger percent when the server's answer carries none (the simulation's 90, plan §10 B1-c). */
export const BILLDAY_RETURN_T_FALLBACK = 90;
/** A window that crosses T but resets within this much is waited out (§6.3 「그 창의 초기화가 가까우면 보류」). */
export const BILLDAY_HOLD_5H_MS = 30 * MIN;
export const BILLDAY_HOLD_7D_MS = 6 * HOUR;
/** No automatic return this close to the next charge (§6.3 「다음 결제일 직전이면 올리지 않는다」) — the renewal itself
 *  is the cheaper way back; the person can still confirm one from the dashboard. */
export const BILLDAY_RENEWAL_GUARD_MS = 24 * HOUR;
/** A charge time already past (claude.ai not moved on yet) holds the automatic return this long — not a lease every
 *  collection until it does (#4057). */
export const BILLDAY_STALE_CHARGE_HOLD_MS = HOUR;
/** A reservation is this cycle's when it takes effect within this much of the cycle's renewal — the server's
 *  BILLDAY_SCHEDULE_MATCH_HOURS (settle.ts billdayReservation; the guard keeps the two equal). */
export const BILLDAY_SCHEDULE_MATCH_MS = 36 * HOUR;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

// B3-c3: what the person has to do themselves — a notification that opens the dashboard confirm page (§6.3 「확인
// 방식」, B3-c2). `confirm` = the trigger crossed on L and no automatic return may run (the direction is `confirm`, or
// E6 lapsed); `near` = an automatic return was due but the next charge is within BILLDAY_RENEWAL_GUARD_MS.
export const BILLDAY_NOTIF_PREFIX = 'billday-';
export const BILLDAY_NOTIFIED_KEY = 'billdayNotified';   // { [email|cycle|kind]: ms shown } — once per cycle and kind
/** cycle id → ms: no automatic return is tried before then (the next charge — a `near_renewal` refusal holds). */
export const BILLDAY_HOLD_KEY = 'billdayReturnHold';      // { [cycleId]: { email, until } }
const NOTIFIED_KEEP_MS = 60 * 24 * HOUR;                  // a cycle's L lasts a month; marks outlive it
export const BILLDAY_PAGE_URL = 'https://claudetuner.com/dashboard/billday/';
const NOTIF_RE = /^billday-(confirm|near)-(\d{1,12})$/;
export const billdayNotifId = (kind, cycleId) => `${BILLDAY_NOTIF_PREFIX}${kind}-${cycleId}`;
/** → { kind, cycleId } for one of ours, else null. */
export function billdayNotifParse(notifId) {
  const m = NOTIF_RE.exec(String(notifId || ''));
  return m ? { kind: m[1], cycleId: Number(m[2]) } : null;
}
export const billdayPageUrl = (cycleId) => `${BILLDAY_PAGE_URL}?cycle=${encodeURIComponent(cycleId)}&from=ext_notif`;

/** Pure: the paid mode of a cycle's direction from the state's `paid` (home plan → the server's BILLDAY_DIRECTIONS). A state without `paid` = null. */
export function billdayPaidOf(paid, c) {
  if (!paid) return null;
  return paid[c?.home_plan === 'Max 20x' ? 'max_ultra' : c?.home_plan === 'Max 5x' ? 'pro_max' : ''] ?? 'off';
}
/** The mark of a cycle whose 「close to the limit」 the server took over (app push / mail) — beside the notification marks. */
const serverMark = (email, cycleId) => `${email}|${cycleId}|server`;

/**
 * Pure: the `low` cycles whose trigger crossed (`want(c)`) while nothing will raise them by itself — no automatic or
 * protected return may be leased and no confirmation is already waiting. The person decides on the confirm page.
 */
export function billdayConfirmNeeded(cycles, want, paid = null) {
  // A return already approved (any return_state) cannot be confirmed again — the page only shows its progress (R1-B4).
  // Nor when the page would offer nothing (#4073): the direction is off (the server's `paid`), or the low period is over. Nor once
  // the person turned it off.
  return (Array.isArray(cycles) ? cycles : []).filter((c) => c && c.state === 'low' && c.return_state == null
    && c.consent_live !== false && c.low_period_open !== false && billdayPaidOf(paid, c) !== 'off'
    && !c.may_return_auto && !c.may_return_protect && !c.may_return_confirm && want(c));
}

/** Pure: whether `email|cycle|kind` was announced, and the marks to keep (pruned to NOTIFIED_KEEP_MS). */
export function billdayNoticePlan(notified, email, cycleId, kind, now = Date.now()) {
  const keep = {};
  for (const [k, ms] of Object.entries(notified || {})) if (typeof ms === 'number' && now - ms < NOTIFIED_KEEP_MS) keep[k] = ms;
  const key = `${email}|${cycleId}|${kind}`;
  return { due: !keep[key], key, keep };
}

/**
 * One notification per cycle and kind; marked only once the browser shows it. Never throws. `alive` is checked
 * synchronously right before the notification is created (the commit point, #4046 — see watchAccount).
 */
async function billdayNotify(email, cycle, kind, alive) {
  try {
    const { [BILLDAY_NOTIFIED_KEY]: notified } = await chrome.storage.local.get({ [BILLDAY_NOTIFIED_KEY]: {} });
    const now = Date.now();
    const { due, key, keep } = billdayNoticePlan(notified, email, cycle.id, kind, now);
    if (!due) return;
    const title = await bt(`billday_${kind}_title`, planDisplayName(cycle.home_plan));
    const message = await bt(`billday_${kind}_msg`, planDisplayName(cycle.home_plan));
    if (!alive()) return;
    const id = await createCountedNotification(billdayNotifId(kind, cycle.id), {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, title, message,
    }, `billday-${kind}`);
    if (id) {
      // The budget first, right after the create (R4-B3): a promo deciding meanwhile sees it, and a failed mark below
      // does not drop it.
      // Each write on its own (R5-B2): a failed budget write must not drop the mark (that would show it again).
      await logNotification(`billday-${kind}`).catch(() => {});   // counts toward the 24-hour budget (#4057)
      await chrome.storage.local.set({ [BILLDAY_NOTIFIED_KEY]: { ...keep, [key]: now } });
    }
  } catch (e) {
    console.warn('[Claude Tuner] Auto Bill Saver notice skipped:', e?.message || 'error');
  }
}

/**
 * Pure: whether a `low` cycle's usage is worth reading this run — it may return by itself, or a crossed trigger would
 * still be the person's to confirm and has not been announced yet (#4057: once announced, no read every collection).
 */
export function billdayNeedsUsage(c, notified, email, paid = null) {
  if (!c || c.state !== 'low') return false;
  if (c.may_return_auto || c.may_return_protect) return true;
  const mode = billdayPaidOf(paid, c), marks = notified || {};
  if (c.may_return_confirm || c.return_state != null || mode === 'off' || c.consent_live === false || c.low_period_open === false) return false;
  return !marks[`${email}|${c.id}|confirm`] || (mode === 'link' && !marks[serverMark(email, c.id)]);
}

/** Pure: the holds still worth keeping — another account's untouched (R1-B2: this state lists only `email`'s cycles);
 *  `email`'s only for cycles it still lists; any hold past its end dropped. */
export function billdayHoldsKept(holds, cycles, email, now = Date.now()) {
  const ids = new Set((Array.isArray(cycles) ? cycles : []).map((c) => String(c?.id)));
  return Object.fromEntries(Object.entries(holds || {}).filter(([id, h]) =>
    h && typeof h.until === 'number' && now < h.until && (h.email !== email || ids.has(id))));
}

/** Pure: whether an automatic return on `cycle` is on hold for `email` (a near_renewal refusal until the charge). */
export function billdayHeld(holds, email, cycle, now = Date.now()) {
  const h = holds?.[cycle?.id];
  return !!h && h.email === email && typeof h.until === 'number' && now < h.until;
}

/**
 * Pure: which cycle to act on now, and how — or null. A withdrawal first (I-B7: only when the person turned it off or
 * the cycle already asked for it), then a return (a confirmed one needs no trigger — the person pressed it; an
 * automatic or protected one only when `wantReturn(cycle)`), then a reservation.
 */
export function billdayPick(cycles, wantReturn = () => false) {
  const list = Array.isArray(cycles) ? cycles : [];
  const pick = (cycle, kind, mode) => ({ cycle, kind, mode });
  for (const c of list) {
    if (c.may_cancel_down && (!c.consent_live || c.state === 'cancel_requested')) return pick(c, 'cancel_down', 'auto');
  }
  for (const c of list) {
    if (c.state !== 'low') continue;
    if (c.may_return_confirm) return pick(c, 'return', 'confirm');
    if (wantReturn(c)) {
      if (c.may_return_auto) return pick(c, 'return', 'auto');
      if (c.may_return_protect) return pick(c, 'return', 'protect');
    }
  }
  for (const c of list) if (c.may_down && c.consent_live) return pick(c, 'down', 'auto');
  return null;
}

/**
 * Pure: a server or claude.ai time → ms, UTC whatever this browser's zone — a copy of the server's billdayTimeMs
 * (worker/src/services/billday/settle.ts; the guard keeps the two bodies equal). SQLite `YYYY-MM-DD HH:MM:SS` and a bare
 * date are UTC there; `Date.parse` would read the first as local time (R2-B1).
 */
export function billdayTimeMs(v) {
  if (!v) return NaN;
  const s = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
  return Date.parse(s);
}

/**
 * Pure: whether a `low` cycle should go back up now (D2 trigger, §6.3). `usage` = this collection's reading
 * `{ orgUuid, h5, d7, r5, r7 }` (the lower plan's own percents — the same scale the simulation used). Only the cycle's
 * own subscription counts; a window at or above `t` that resets soon is waited out.
 */
export function billdayWantReturn(cycle, usage, t, nowMs) {
  if (!cycle || cycle.state !== 'low' || !usage || usage.orgUuid !== cycle.subscription_org_uuid) return false;
  // D17 · I-B6: extra usage turned on keeps the person working past the limit — no automatic charge for it (R1-B4); one
  // that cannot be read is treated the same (#4047: only a reading that says it is off lets the trigger count).
  if (usage.extra !== false) return false;
  const T = Number.isFinite(t) ? t : BILLDAY_RETURN_T_FALLBACK;
  // A window counts only while it is running: a reset already passed means the reading is of a window that is over
  // (R1-B1), one that resets soon is waited out.
  const counts = (v, resetAt, holdMs) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < T) return false;
    const ms = billdayTimeMs(resetAt);
    return !Number.isFinite(ms) || ms - nowMs > holdMs;
  };
  return counts(usage.h5, usage.r5, BILLDAY_HOLD_5H_MS) || counts(usage.d7, usage.r7, BILLDAY_HOLD_7D_MS);
}

/** Pure: the usage response of one org → billdayWantReturn's reading, or null when it has no window at all. */
export function billdayUsageReading(orgUuid, u) {
  if (!u || typeof u !== 'object') return null;
  const pct = (w) => (w && typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? w.utilization : null);
  const h5 = pct(u.five_hour), d7 = pct(u.seven_day);
  if (h5 == null && d7 == null) return null;
  return { orgUuid, h5, d7, r5: u.five_hour?.resets_at ?? null, r7: u.seven_day?.resets_at ?? null,
    // true / false as claude.ai says; null = not readable — unknown is never "off" (#4047, D17 as the cycle cron reads it).
    extra: u.extra_usage && typeof u.extra_usage === 'object' && typeof u.extra_usage.is_enabled === 'boolean' ? u.extra_usage.is_enabled : null };
}

/**
 * Pure: the call that makes the subscription reach the kind's target state, or `{ final }` when no call may be made
 * (I-B3 target state, I-B6 the person's own reservation is never touched). `planNow` = detectPlan of that org.
 *   down         → L reserved at the renewal      (already reserved for L = no call)
 *   cancel_down  → no reservation of ours          (none = no call; a reservation for anything but L is not ours)
 *   return       → on H                            (already H = no call)
 * The server re-checks the same evidence at approval (billdayEvidenceFits) — this only spares a lease and a request.
 * `mode` 'auto'/'protect' returns stop within BILLDAY_RENEWAL_GUARD_MS of the next charge; a confirmed one does not.
 */
export function billdayCall(kind, cycle, planNow, sub, { mode = 'auto', nowMs = Date.now() } = {}) {
  if (!sub || typeof sub !== 'object' || typeof sub.status !== 'string') return { final: 'no_read' };
  const sd = sub.scheduled_downgrade && typeof sub.scheduled_downgrade === 'object' ? sub.scheduled_downgrade : null;
  // The same signals subscriptionObs reads as `ending` / `paused` (R2-B2: plan_ending_at alone also means ending).
  const ending = !!(sub.plan_ending_before || sub.plan_ending_at || sub.payment_paused_until || sub.manual_pause_scheduled_at);
  const low = PLAN_API_MAP[cycle?.low_plan];
  const base = `${CLAUDE_ORGS_PATH}/${cycle?.subscription_org_uuid}`;
  if (!low || !PLAN_API_MAP[cycle?.home_plan]) return { final: 'bad_cycle' };
  // Ours = the low plan, effective at this cycle's renewal (the server's billdayReservation, R1-B5).
  const at = billdayTimeMs(sd?.date), renewal = billdayTimeMs(cycle.renewal_at_utc);
  const ours = !!sd && sd.plan_type === low && Number.isFinite(at) && Number.isFinite(renewal) && Math.abs(at - renewal) <= BILLDAY_SCHEDULE_MATCH_MS;
  if (kind === 'down') {
    if (ours && planNow === cycle.home_plan) return { final: 'already' };
    if (planNow !== cycle.home_plan || sd || ending) return { final: 'changed' };
    return { call: { path: `${base}/downgrade_individual_claude_subscription`, method: 'PUT', body: { target_plan_type: low } } };
  }
  if (kind === 'cancel_down') {
    if (!sd) return { final: 'already' };
    if (!ours || planNow !== cycle.home_plan) return { final: 'not_ours' };
    if (ending) return { final: 'changed' };
    return { call: { path: `${base}/cancel_subscription_downgrade`, method: 'PUT', body: null } };
  }
  if (kind === 'return') {
    if (planNow === cycle.home_plan) return { final: 'already' };
    const tier = TIER[cycle.home_plan];
    if (planNow !== cycle.low_plan || !tier || sd || ending) return { final: 'changed' };
    const charge = [sub.next_charge_at, sub.next_charge_date].map(billdayTimeMs).find(Number.isFinite);
    // A charge time already past is a stale reading (the renewal happened; claude.ai has not moved it yet): no call,
    // and no "renews within a day" either (R1-B6).
    if (mode !== 'confirm' && charge !== undefined && charge <= nowMs) return { final: 'charge_passed' };
    if (mode !== 'confirm' && charge !== undefined && charge - nowMs <= BILLDAY_RENEWAL_GUARD_MS) return { final: 'near_renewal', chargeAt: charge };
    return { call: { path: `${base}/upgrade_to_max`, method: 'PUT', body: { max_tier: tier } } };
  }
  return { final: 'bad_kind' };
}

/** Pure: mutateOnce's answer → the server's result outcome and code. */
export function billdayOutcome(r) {
  const outcome = r?.result === 'completed' ? 'succeeded' : r?.result === 'failed' ? 'failed' : 'unknown';
  // claude.ai's refusal reason first (#4096: `missing_client_attestation`), else mutateOnce's outcome.
  const claude = Array.isArray(r?.diag_keys) && typeof r.diag_keys[0] === 'string' && CODE_RE.test(r.diag_keys[0]) ? r.diag_keys[0] : null;
  const code = claude ?? (typeof r?.outcome === 'string' && CODE_RE.test(r.outcome) ? r.outcome : outcome === 'succeeded' ? 'ok' : 'unknown');
  return { outcome, code };
}

/** Pure: a journal entry that outlived its run → the result to report (never a call). */
export function billdayJournalResult(e) {
  if (e?.phase === 'called') return { outcome: e.outcome, code: e.code };
  if (e?.phase === 'calling') return { outcome: 'unknown', code: 'interrupted' };
  // 'approving': the approval's answer never arrived here, so Claude was NOT called. If the server did approve, this
  // closes it as failed; if it did not, the server ignores a result for an unapproved attempt.
  return { outcome: 'failed', code: 'approve_lost' };
}

const journalSet = async (id, entry) => {
  const { [BILLDAY_JOURNAL_KEY]: j = {} } = await chrome.storage.local.get(BILLDAY_JOURNAL_KEY);
  if (entry) j[id] = entry; else delete j[id];
  await chrome.storage.local.set({ [BILLDAY_JOURNAL_KEY]: j });
};

/** This account's holds of closed cycles and every lapsed hold go; the kept map is returned (#4057). */
async function pruneHolds(email, cycles) {
  const { [BILLDAY_HOLD_KEY]: stored = {} } = await chrome.storage.local.get(BILLDAY_HOLD_KEY);
  const kept = billdayHoldsKept(stored, cycles, email);
  if (Object.keys(kept).length !== Object.keys(stored).length) await chrome.storage.local.set({ [BILLDAY_HOLD_KEY]: kept });
  return kept;
}

let _running = null;

/**
 * bg/collect.js, after the Claude collection (same gate as the subscription observation). Never throws; one run at a
 * time. `ingestEmail` = the account this collection sends for (the org list and each L subscription's usage are read
 * fresh here).
 */
/**
 * Watches this run's account (#4046): a deletion mark, or a stored token of another account, ends the run for good —
 * even if a later write brings the same email back (a re-signup is not a refresh). A same-account token refresh does
 * not.
 * 🔴 The invariant (Codex arbiter, #4046 R3): a switch observed BEFORE a side effect's commit point stops it; the commit
 * point is a synchronous check with no await before the irreversible call — the provider request (`beforeSend` in
 * bg/api.js, right before fetch / executeScript) and the notification (`alive` in billdayNotify, right before
 * notifications.create). A switch after the commit point cannot be told apart from one right after the call: it is
 * this account's action, reported in this account's journal. The PUT names the cycle's org and the server's approval
 * is bound to the cycle, so what is charged does not depend on when the switch happened. Do not add re-checks after
 * other awaits — they close nothing the commit point does not.
 */
function watchAccount(email) {
  const w = { broken: false };
  const on = (changes, area) => {
    if (area !== 'local') return;
    if (changes.account_deleted && changes.account_deleted.newValue === true) w.broken = true;
    if (changes.extToken) {
      const t = changes.extToken.newValue;
      if (!(typeof t === 'string' && extTokenEmailRaw(t) === email)) w.broken = true;
    }
  };
  chrome.storage.onChanged.addListener(on);
  w.stop = () => chrome.storage.onChanged.removeListener(on);
  return w;
}

export function runBillday(args) {
  if (_running) return _running;
  _running = runOnce(args).catch((e) => {
    console.warn('[Claude Tuner] Auto Bill Saver skipped:', e && typeof e.message === 'string' && /^[a-z_]+$/.test(e.message) ? e.message : 'error');
  }).finally(() => { _running = null; });
  return _running;
}

async function runOnce({ ingestEmail }) {
  const email = await sendableIdentity(ingestEmail);
  if (!email) return;
  const watch = watchAccount(email);
  try { await runFor(email, watch); } finally { watch.stop(); }
}

async function runFor(email, watch) {
  const config = await getConfig();
  if (!config?.serverUrl) return;
  // Pin the account: every request below carries a token of THIS account, and stops when the stored token no longer
  // names it. The account, not the token string (#4046): a same-account refresh mid-run is not a switch — comparing
  // strings spent a once-per-cycle approval on `changed_after_approve`.
  const ourToken = async () => {
    if (watch.broken) return null;
    const t = await currentExtToken();
    return t && extTokenEmailRaw(t) === email ? t : null;
  };
  if (!(await ourToken())) return;
  const stillOurs = async () => !watch.broken && !(await isAccountDeleted()) && !!(await ourToken());
  const alive = () => !watch.broken;   // the synchronous commit-point check (see watchAccount)
  const send = async (path, init) => {
    if (await isAccountDeleted()) throw new Error('account_deleted');
    const token = await ourToken();
    if (!token) throw new Error('account_changed');
    return authedFetch(config, `${config.serverUrl}/api/ext/billday/${path}`, init, { requireTokenEmail: email, useToken: token });
  };
  /** → { ok, status, body } — the status matters: only an explicit refusal may drop the approval journal (R1-B8). */
  const post = async (path, body) => {
    const res = await send(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: !!res?.ok, status: res?.status || 0, body: res ? await res.json().catch(() => null) : null };
  };

  await flushJournal(post, email);

  // Per account (R1-B7): another account's idle answer must not silence this one.
  const now = Date.now();
  // { [email]: { at, open } } — one entry per account (#4035 R1-B3: another account's read must not erase this one's).
  const { [BILLDAY_NEXT_KEY]: nextMap } = await chrome.storage.local.get(BILLDAY_NEXT_KEY);
  const next = nextMap && typeof nextMap === 'object' && !('email' in nextMap) ? nextMap[email] : null;
  if (next && now < next.at) return;
  // `open` = the last answer for this account listed a cycle. Written BEFORE the read (R1-B6): an error or a throw
  // below retries after the normal interval, never in 6 hours — and at the next collection while a cycle was open
  // (#4035: a 15-minute wait after one failed read could outlast a confirmed return's window).
  const hadOpen = !!(next && next.open === true);
  const setNext = async (ms, open = hadOpen) => {
    const { [BILLDAY_NEXT_KEY]: cur } = await chrome.storage.local.get(BILLDAY_NEXT_KEY);
    const map = cur && typeof cur === 'object' && !('email' in cur) ? cur : {};
    await chrome.storage.local.set({ [BILLDAY_NEXT_KEY]: { ...map, [email]: { at: now + ms, open } } });
  };
  await setNext(hadOpen ? 0 : BILLDAY_STATE_EVERY_MS);
  const install = await getOrCreateInstallId();
  const res = await send(`state?install_id=${encodeURIComponent(install)}&cap=${BILLDAY_CAP}`, { method: 'GET' });
  if (!res) return;
  if (res.status === 404) { await saveBilldayManaged(email, null); await pruneHolds(email, []); await setNext(BILLDAY_IDLE_EVERY_MS, false); return; }   // the feature is off and nothing is open
  if (!res.ok) return;
  const state = await res.json().catch(() => null);
  if (!state) return;
  const cycles = Array.isArray(state.cycles) ? state.cycles : [];
  // B2-d: the recommendation card's execute button steps aside on what this answer manages (bg/billday-managed.js).
  await saveBilldayManaged(email, state);
  if (!state.consent && !cycles.length) { await pruneHolds(email, []); await setNext(BILLDAY_IDLE_EVERY_MS, false); return; }
  // An open cycle is read at every collection (R1-B5): a confirmed return has a 15-minute window.
  await setNext(cycles.length ? 0 : BILLDAY_STATE_EVERY_MS, cycles.length > 0);

  // The trigger reads each L subscription's own usage now (R1-B2: not the collection's org; R1-B1: not an old reading) —
  // every L, not only those that may return by themselves: a crossed trigger without one is the person's to confirm (B3-c3).
  const { [BILLDAY_NOTIFIED_KEY]: notified = {} } = await chrome.storage.local.get(BILLDAY_NOTIFIED_KEY);
  const usage = {};
  for (const c of cycles) {
    const id = c.subscription_org_uuid;
    if (c.state !== 'low' || id in usage || !billdayNeedsUsage(c, notified, email, state.paid)) continue;
    usage[id] = billdayUsageReading(id, await fetchClaudeApi(claudeUsagePath(id, false), { quiet: true }).catch(() => null));
  }
  if (!(await stillOurs())) return;
  // Lapsed holds and this account's holds of closed cycles go now, not only when a new hold is written (#4057).
  const holds = await pruneHolds(email, cycles);
  const want = (c) => billdayWantReturn(c, usage[c.subscription_org_uuid], state.return_t, Date.now());
  for (const c of billdayConfirmNeeded(cycles, want, state.paid)) {
    await billdayNotify(email, c, 'confirm', alive);
    // Paid mode `link` (#4096): only the person can raise it, and they may be away from this browser — the server sends an
    // app push or a mail, once per cycle by its own claim. Marked only on its answer; otherwise asked again next time.
    if (billdayPaidOf(state.paid, c) !== 'link' || notified[serverMark(email, c.id)]) continue;
    const told = await post('near-limit', { cycle_id: c.id }).catch((e) => {
      if (e && (e.message === 'account_changed' || e.message === 'account_deleted')) throw e;
      return null;
    });
    if (told?.ok) {
      const { [BILLDAY_NOTIFIED_KEY]: marks = {} } = await chrome.storage.local.get(BILLDAY_NOTIFIED_KEY);
      await chrome.storage.local.set({ [BILLDAY_NOTIFIED_KEY]: { ...marks, [serverMark(email, c.id)]: Date.now() } });
    }
  }
  // While held, the near notice is retried until it is on screen (R1-B5 — once shown, the mark stops it).
  // Not once the person confirmed on the page (#4074): the return is already on its way.
  for (const c of cycles) if (c.return_state == null && !c.may_return_confirm && billdayHeld(holds, email, c) && holds[c.id].kind === 'near') await billdayNotify(email, c, 'near', () => alive() && Date.now() < holds[c.id].until);
  const p = billdayPick(cycles, (c) => !billdayHeld(holds, email, c) && want(c));
  if (!p) return;
  const orgUuid = p.cycle.subscription_org_uuid;
  const lease = (await post('lease', { cycle_id: p.cycle.id, kind: p.kind, mode: p.mode, install_id: install })).body;
  if (!lease?.granted) return;
  const ids = { action_id: lease.action_id, attempt_id: lease.attempt_id };
  // A release that cannot be sent must not skip the hold and the notice after it (#4057) — the lease lapses by itself.
  // An account switch or deletion still ends the run (R1-B5) — only a network failure is swallowed.
  const release = () => post('release', ids).catch((e) => {
    if (e && (e.message === 'account_changed' || e.message === 'account_deleted')) throw e;
    return null;
  });

  /** The subscription as claude.ai shows it NOW, read under the pinned token — the org list too, not the collection's
   *  (R1-B1: the plan may have changed since). null = not readable, or the account changed during the read. */
  const t0 = Date.now();   // one clock for both reads: the 24-hour guard cannot flip between them (R1-B7)
  const readNow = async () => {
    const list = await fetchClaudeApi(CLAUDE_ORGS_PATH, { quiet: true }).catch(() => null);
    const org = (Array.isArray(list) ? list : []).find((o) => o && o.uuid === orgUuid);
    if (!org) return null;   // this browser's claude.ai account does not hold that subscription — another install may
    const out = {};
    await fetchSubscriptionInfo(orgUuid, out);
    if (!(await stillOurs())) return null;
    const planNow = detectPlan(org);
    const obs = subscriptionObs(out.sub, planNow);
    return obs ? { obs, d: billdayCall(p.kind, p.cycle, planNow, out.sub, { mode: p.mode, nowMs: t0 }) } : null;
  };
  const before = await readNow();
  if (!before || before.d.final) {
    await release();
    // B3-c3: due but the charge is near — hold the automatic return until the charge (no lease every collection for a
    // day) and tell the person once; the confirm page can still raise it now.
    // The charge may have passed while the release was answered (R4-B2): then it is not "near" any more.
    if (before?.d.final === 'near_renewal' && before.d.chargeAt > Date.now()) {
      await chrome.storage.local.set({ [BILLDAY_HOLD_KEY]: { ...holds, [p.cycle.id]: { email, until: before.d.chargeAt, kind: 'near' } } });
      // Still before the charge at the notice's commit point too (R5-B1) — the hold write above is an await.
      const chargeAt = before.d.chargeAt;
      await billdayNotify(email, p.cycle, 'near', () => alive() && chargeAt > Date.now());
    } else if (before?.d.final === 'charge_passed') {
      await chrome.storage.local.set({ [BILLDAY_HOLD_KEY]: { ...holds, [p.cycle.id]: { email, until: Date.now() + BILLDAY_STALE_CHARGE_HOLD_MS, kind: 'stale' } } });
    }
    return;
  }

  // Durable before asking: whatever happens after this line ends in a result report, never a second call.
  const journal = (phase, extra = {}) => journalSet(ids.action_id, { email, attempt: ids.attempt_id, phase, ...extra, at: Date.now() });
  await journal('approving');
  let ap;
  try {
    ap = await post('approve', { ...ids, install_id: install, evidence: { provider: 'claude', org_uuid: orgUuid, obs: before.obs } });
  } catch {
    return;   // the answer is lost: no call (I-B2) — the journal reports approve_lost
  }
  if (ap.body?.approved !== true) {
    // Only an explicit refusal proves nothing was approved; any other answer (5xx, a cut body, already_approved) may
    // follow a server commit, so the journal stays and later closes the attempt as failed (R1-B8).
    const refused = (ap.status === 200 && ap.body?.approved === false && ap.body.reason !== 'already_approved')
      || (ap.status === 409 && ap.body?.reason === 'evidence_mismatch');
    if (refused) await journalSet(ids.action_id, null);
    return;
  }

  // Approved — but the person may have changed the subscription or the account while we waited (R1-B2 · R1-B3).
  // Read again; the subscription must be exactly what was approved — any change (another reservation, a status, a
  // pending purchase, an end date: R1-B2 · R2-B1) = no call, reported failed.
  const after = await readNow();
  if (!after || after.d.final || obsSig(after.obs) !== obsSig(before.obs) || JSON.stringify(after.d.call) !== JSON.stringify(before.d.call)) {
    await journal('called', { outcome: 'failed', code: 'changed_after_approve' });
    if ((await post('result', { ...ids, outcome: 'failed', code: 'changed_after_approve' }).catch(() => null))?.ok) await journalSet(ids.action_id, null);
    return;
  }

  await journal('calling');
  // The commit point is inside the transport (beforeSend, right before the request): a switch before it = `not_sent`,
  // reported failed (nothing was called).
  const got = billdayOutcome(await mutateOnce(before.d.call, { proceed: alive }));
  // Read back (#4036): a "completed" answer counts only when claude.ai now shows the target state; the read is the
  // result's evidence. Until then the journal says unknown (R1-B3: a death during the read-back must not report a
  // success nobody saw). Not shown (or not readable) = unknown — settlement decides from observations, never a retry.
  let r = got.outcome === 'succeeded' ? { outcome: 'unknown', code: 'not_observed' } : got;
  await journal('called', r);
  let evidence = null;
  if (got.outcome === 'succeeded') {
    const check = await readNow().catch(() => null);
    if (check) evidence = { provider: 'claude', org_uuid: orgUuid, obs: check.obs };
    if (check?.d.final === 'already') r = got;
    await journal('called', { ...r, ...(evidence ? { evidence } : {}) });
  }
  const done = await post('result', { ...ids, ...r, ...(evidence ? { evidence } : {}) }).catch(() => null);
  if (done?.ok) await journalSet(ids.action_id, null);
}

/** Report every journal entry left by an earlier run (the service worker died, or the result send failed). */
async function flushJournal(post, email) {
  const { [BILLDAY_JOURNAL_KEY]: j = {} } = await chrome.storage.local.get(BILLDAY_JOURNAL_KEY);
  for (const [id, e] of Object.entries(j)) {
    if (!e || Date.now() - (e.at || 0) > JOURNAL_MAX_AGE_MS) { await journalSet(id, null); continue; }
    if (e.email !== email) continue;   // another account's action — reported when that account collects again
    const ev = e.phase === 'called' && e.evidence ? { evidence: e.evidence } : {};
    const done = await post('result', { action_id: Number(id), attempt_id: e.attempt, ...billdayJournalResult(e), ...ev }).catch(() => null);
    if (done?.ok) await journalSet(id, null);
  }
}
