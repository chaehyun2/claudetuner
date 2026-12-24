import { PLAN_HIERARCHY, PLAN_API_MAP, NOTIF_ID_OPTIMIZE, ANTHROPIC_HEADERS, ERR_PLAN_CHANGED_EXTERNALLY, ERR_PLAN_ORDER_INACTIVE, ERR_PLAN_ORDER_RUNNING, ERR_BILLDAY_MANAGED, ERR_RAISE_BY_LINK } from './constants.js';
import { isDirectRaise, raiseOutcome, raisesByLink } from './raise-link.js';
import { isBilldayManagedOrg } from './billday-managed.js';
import { bt } from './i18n.js';
import { fetchClaudeApi } from './api.js';
import { getConfig, getLastStatus, authedFetch, getOrCreateInstallId } from './storage.js';
import { logNotification, createCountedNotification } from './notifications.js';
import { resetIcon , badgeLockedByAuthBlock, updateBadgeForSelectedOrg } from './badge.js';
import { recordRecDismiss, clearDismissedClaudeRec } from './rec-dismiss.js';
import { detectPlan, planFromSeatTier } from './plan-label.js';
import { planDisplayName } from '../ui/util.js';
import { isSubscriptionBody } from './subscription-obs.js';
import { pickClaudeOrg } from '../vendor-ai/models.js';
import { CLAUDE_ACTIVE_ORG_COOKIE, CLAUDE_ORGS_PATH, SITE_ORIGINS } from '../vendor-ai/sites.js';

// === Circular dependency resolution: inject collectAndSend reference ===
let _collectAndSendFn = null;
export function setCollectAndSendRef(fn) { _collectAndSendFn = fn; }
function forceCollect(context) {
  if (_collectAndSendFn) {
    _collectAndSendFn({ force: true }).catch(e =>
      console.warn(`[Claude Tuner] Force collect after ${context} failed:`, e.message));
  }
}

/** Show a plan-change notification if the user hasn't disabled them */
async function notifyPlanChange(title, message, priority = 1) {
  const { notifyPlanChange: enabled = true } = await chrome.storage.sync.get({ notifyPlanChange: true });
  if (enabled) {
    createCountedNotification(NOTIF_ID_OPTIMIZE, {
      type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority,
    }, 'plan-change');
    logNotification('plan-change');
  }
}

// 🔴 THE ORG A PLAN ACTION TOUCHES IS THE ORG THE USER SAW (#2064). These actions spend money on
// claude.ai, and they used to resolve `selectedOrgId || orgList[0]` — while the collector (and so
// the recommendation, the pending-plan row and the cancel button) picks with vendor-ai
// pickClaudeOrg: pin > lastActiveOrg cookie > plan score. An account with [Team, personal Pro] and
// the cookie on Pro saw "Pro → Max 5x", clicked it, and the check below read the TEAM org, reported
// "changed externally" and dismissed the server recommendation; cancelDowngrade looked for the
// scheduled downgrade on the wrong org.
// So: the org of the snapshot the popup rendered (`lastStatus.snapshot.claude_org_uuid`) first. If
// that org is no longer in the list (another account signed in since) we REFUSE rather than fall
// through to some other org. Only with no snapshot at all do we pick the way the collector does —
// re-reading the cookie here, not importing bg/collect.js (it imports this module).
const ERR_PLAN_ORG_UNVERIFIED = 'Failed to verify organization info';
async function readLastActiveOrgId() {
  try {
    return (await chrome.cookies.get({ name: CLAUDE_ACTIVE_ORG_COOKIE, url: SITE_ORIGINS.claude }))?.value || null;
  } catch {
    return null;
  }
}
// `expectedOrgId` = the org the popup rendered the action on, when it says. A mismatch means the
// button sat on another org's screen (Codex #2064 1R) — refuse instead of choosing either one.
async function getPlanTargetOrg(config, expectedOrgId = null) {
  const orgList = await fetchClaudeApi(CLAUDE_ORGS_PATH);
  if (!Array.isArray(orgList) || orgList.length === 0) {
    throw new Error(ERR_PLAN_ORG_UNVERIFIED);
  }
  const shownOrgId = (await getLastStatus())?.snapshot?.claude_org_uuid;
  let target;
  if (shownOrgId) {
    target = orgList.find(o => o.uuid === shownOrgId);
  } else {
    const { org } = pickClaudeOrg(orgList, {
      pinnedOrgId: config.selectedOrgId,
      lastActiveOrgId: await readLastActiveOrgId(),
    });
    // A single org is unambiguous even when pickClaudeOrg declines it (API-only) — the pre-#2064
    // behaviour for single-org accounts, where the plan check below reports the mismatch.
    target = org || (orgList.length === 1 ? orgList[0] : null);
  }
  if (!target || (expectedOrgId && target.uuid !== expectedOrgId)) {
    throw new Error(ERR_PLAN_ORG_UNVERIFIED);
  }
  return target;
}

// === Fetch subscription info (personal org only) ===
// `out` (optional): receives `out.sub` = the raw subscription_details body, in memory only, for the
// allow-listed eligibility observation (bg/subscription-obs.js subscriptionObs). Never stored or sent as is.
export async function fetchSubscriptionInfo(orgUuid, out = null) {
  const info = {};
  // Call both APIs in parallel (each can fail independently)
  const [subResult, pausedResult] = await Promise.allSettled([
    fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgUuid}/subscription_details`, { quiet: true }),
    fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgUuid}/paused_subscription_details`, { quiet: true }),
  ]);
  // Anything but a real subscription (an HTTP-200 error body, a wrapped HTML page, an array) is a FAILED read, not
  // "no reservation" — read as a success it made noteSubscriptionObservation forget ours (attrib R2-B2, R3-B1).
  const subOk = subResult.status === 'fulfilled' && isSubscriptionBody(subResult.value);
  if (subOk) {
    const subDetails = subResult.value;
    if (out) out.sub = subDetails;
    info.renewal_date = subDetails?.next_charge_date || null;
    info.status = subDetails?.status || null;
    info.billing_interval = subDetails?.billing_interval || null;
    if (subDetails?.scheduled_downgrade) {
      const sd = subDetails.scheduled_downgrade;
      info.pending_plan = sd.plan_type || null;
      info.pending_change_date = sd.date || subDetails.next_charge_date || null;
    }
    if (subDetails?.plan_ending_before) {
      info.pending_plan = 'cancel';
      info.pending_change_date = subDetails.plan_ending_before;
    }
    if (subDetails?.payment_paused_until) {
      info.paused_until = subDetails.payment_paused_until;
    }
  } else {
    console.warn(`[Claude Tuner] Subscription details fetch failed for ${orgUuid} (non-critical):`, subResult.reason?.message || 'error body');
  }
  if (pausedResult.status === 'fulfilled') {
    const pausedDetails = pausedResult.value;
    if (pausedDetails && Object.keys(pausedDetails).length > 0) {
      info.paused_info = pausedDetails;
    }
  }
  return info;
}

// === Plan detection === (bg/plan-label.js — import-light, shared with bg/compare.js and the desktop app)
// planFromSeatTier moved there verbatim (#2153 A0) so the desktop collector refines plans with the SAME rule.
export { detectPlan, planFromSeatTier };

// Does this account hold a CONSUMER workspace (Free/Pro/Max)? The Grove "help improve Claude"
// setting is account-level but only applies to consumer workspaces — Team/Enterprise run under
// commercial terms. A team-only account (no personal workspace) was warned about, and mailed as a
// violator for, a setting with nothing to apply to (#1892).
//
// `seatTiers` = allSeatTiers keyed by org uuid, and ONLY when it is known to belong to the current
// account. null → we cannot tell a variant Team org (capabilities read as Pro, #1891) from a real
// Pro one, so answer null ("not observed") rather than a guess.
// 🔴 Conservative in one direction: any org we cannot positively call Team/Enterprise/API
// ('unknown', 'Max (tier)', a Pro with no seat) counts as consumer, so a real personal workspace
// is never hidden.
const NON_CONSUMER_PLAN = /^(Team|Enterprise|API)\b/;
export function hasConsumerOrg(orgList, seatTiers) {
  if (!Array.isArray(orgList) || orgList.length === 0 || !seatTiers || typeof seatTiers !== 'object') return null;
  return orgList.some((o) => !NON_CONSUMER_PLAN.test(planFromSeatTier(detectPlan(o), seatTiers[o?.uuid])));
}

// Per-org plan refinement: look up this org's seat_tier from the allSeatTiers cache
export async function refineTeamPlan(plan, orgUuid) {
  if (!orgUuid) return plan;
  const { accountCache } = await chrome.storage.local.get({ accountCache: null });
  return planFromSeatTier(plan, accountCache?.allSeatTiers?.[orgUuid]);
}

// === Report plan change order result ===
// Returns { ok, status } (status 0 = no answer). Callers that clear the local order must check it: a rejection
// the server never recorded would come back with the next collection (Codex up-ask R1-B5).
/** #4096: claude.ai's upgrade screen is about to open from this order — recorded once by the server, moves no status.
 *  Answers whether the order is still open: one that is gone leaves the slot, and the screen is not opened for it. */
export async function reportRaiseLinkOpened(config, po, userEmail) {
  const sent = await reportPlanOrderResult(config, po.order_id, userEmail, 'link_opened');
  if (planOrderGone(sent)) { await clearPlanOrderSlot(po.order_id); return false; }
  return true;
}

/** …and it did open: the banner says we are waiting, and the notification is not repeated. */
export function markRaiseLinkOpened(orderId) {
  return updatePlanOrderSlot((cur) => (cur?.order_id === orderId ? { ...cur, link_opened_at: Date.now() } : null));
}

/** #4096: every Claude collection (also one with nothing to send) — the order in the slot is over once its org shows the
 *  plan it asked for, or another one, whether or not our button was used. Returns true when it ended here. One at a time:
 *  overlapping collections would report twice. */
export function settleRaisedOrder(config, userEmail, orgList) {
  const run = () => settleRaisedOrderOnce(config, userEmail, orgList);
  return globalThis.navigator?.locks?.request
    ? navigator.locks.request('ct-raise-settle', { ifAvailable: true }, (lock) => (lock ? run() : false)) : run();
}
async function settleRaisedOrderOnce(config, userEmail, orgList) {
  const { pendingPlanOrder: po } = await chrome.storage.local.get('pendingPlanOrder');
  const outcome = raiseOutcome(po, orgList, userEmail);
  if (!outcome) return false;
  const done = outcome === 'done';
  const kept = await reportResultOrQueue(config, po.order_id, userEmail, done ? 'completed' : 'failed', done ? undefined : ERR_PLAN_CHANGED_EXTERNALLY, done ? po.raise_org : null);
  // Refused = the order had already ended on the server (withdrawn, long expired, or settled there): nothing to announce.
  await clearPlanOrderSlot(po.order_id, done && kept ? { completedPlanOrder: { ...po, completedAt: Date.now() } } : {});
  chrome.notifications.clear(`plan-order-${po.order_id}`);   // it stays until answered, and its buttons answer nothing now
  return true;
}

export async function reportPlanOrderResult(config, orderId, userEmail, action, result, failureReason, changedOrgUuid = null, rejectReason = null, installId = null) {
  // No collected account yet (a failed collection drops lastStatus.snapshot): the server would answer 400 "missing
  // fields", which reads as "order gone" — it is no answer at all (deploy-1.59.11 R1-B1).
  if (!userEmail) return { ok: false, status: 0 };
  try {
    const res = await authedFetch(config, `${config.serverUrl}/api/snapshots/plan-order-response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // #2181 U4: `changed_org_uuid` = the org this browser actually changed — the server links the
      // order to it, so the revert sweep judges the right org (closes U0 R5 for manual orders).
      body: JSON.stringify({
        order_id: orderId, user_email: userEmail, action, result, failure_reason: failureReason,
        ...(changedOrgUuid ? { changed_org_uuid: changedOrgUuid } : {}),
        // #2435: the member's preset reason (+ note) for a rejection — optional, never blocks it.
        ...(rejectReason?.reason ? { reason_code: rejectReason.reason, note: rejectReason.note || null } : {}),
        // The claim names this browser: only it may repeat a claim whose answer was lost (deploy-1.59.11 R2-B2).
        ...(installId ? { install_id: installId } : {}),
      }),
    });
    return { ok: !!res?.ok, status: res?.status || 0 };
  } catch (e) {
    console.error('[Claude Tuner] Failed to report plan order result:', e.message);
    return { ok: false, status: 0 };
  }
}

/** The server's answer that the order is gone for good (not open, not found, not this member's) — as opposed
 *  to no answer / a server error, after which the order may still be open. */
export function planOrderGone(report) {
  return report?.status === 400 || report?.status === 403 || report?.status === 404;
}

/** Compare-and-clear of the one-slot `pendingPlanOrder`: retire ONLY the order this answer was about (#994). A newer
 *  order can land in the slot while a network call is awaited (bg/collect.js), and an unconditional clear would drop
 *  an order nobody answered (deploy-1.59.11 R1-B2). `extra` is stored either way. */
export async function clearPlanOrderSlot(orderId, extra = {}) {
  // Read and write under one lock with the slot's only other writer (updatePlanOrderSlot): an order landing between this
  // read and this write would otherwise be cleared (deploy-1.59.11 R2, R1-B2).
  await withPlanOrderSlotLock(async () => {
    const { pendingPlanOrder: cur } = await chrome.storage.local.get('pendingPlanOrder');
    if (cur && cur.order_id !== orderId) {
      console.log(`[Claude Tuner] plan order slot moved on (${orderId} → ${cur.order_id}); leaving it`);
      if (Object.keys(extra).length) await chrome.storage.local.set(extra);
      return;
    }
    await chrome.storage.local.set({ pendingPlanOrder: null, ...extra });
  });
}

/** Read-modify-write of the slot under the same lock as clearPlanOrderSlot: `next(current)` is stored and returned;
 *  null leaves the slot as it is. The delivered order goes in through here too (bg/collect.js). */
export function updatePlanOrderSlot(next) {
  return withPlanOrderSlotLock(async () => {
    const { pendingPlanOrder: cur } = await chrome.storage.local.get('pendingPlanOrder');
    const po = next(cur || null);
    if (po) await chrome.storage.local.set({ pendingPlanOrder: po });
    return po;
  });
}

const PLAN_ORDER_SLOT_LOCK = 'ct-plan-order-slot';
// Web Locks: one manager per extension origin (service worker + popup). Never nested. No API → run unlocked.
function withPlanOrderSlotLock(fn) {
  return globalThis.navigator?.locks?.request ? navigator.locks.request(PLAN_ORDER_SLOT_LOCK, fn) : fn();
}

// A result report (completed / failed) the server did not record. The order stays `accepted` there until it hears,
// and the settle cron would otherwise judge it from observations a day later — a scheduled downgrade is not visible
// until renewal, so it would be closed as "change not observed" (deploy-1.59.11 R1-B4). Re-sent on every collection.
const RESULT_OUTBOX_KEY = 'planOrderResultOutbox';
const RESULT_OUTBOX_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

/** Resolves false when the server refused the report for good (the order is gone), true when recorded or queued. */
export async function reportResultOrQueue(config, orderId, userEmail, result, failureReason, changedOrgUuid) {
  const sent = await reportPlanOrderResult(config, orderId, userEmail, 'accepted', result, failureReason, changedOrgUuid);
  if (sent.ok) return true;
  if (planOrderGone(sent)) return false;
  const { [RESULT_OUTBOX_KEY]: box } = await chrome.storage.local.get(RESULT_OUTBOX_KEY);
  await chrome.storage.local.set({ [RESULT_OUTBOX_KEY]: {
    ...(box && typeof box === 'object' ? box : {}),
    // The account it belongs to: a flush under another account would be refused (403) and lose it (deploy-1.59.11 R2-B3).
    [orderId]: { order_id: orderId, user_email: userEmail, result, failure_reason: failureReason ?? null, changed_org_uuid: changedOrgUuid ?? null, at: Date.now() },
  } });
  return true;
}

/** Re-send queued result reports; an entry leaves on a recorded answer, a "gone" answer, or after two days. */
export async function flushPlanOrderResultOutbox(config, userEmail) {
  const { [RESULT_OUTBOX_KEY]: box } = await chrome.storage.local.get(RESULT_OUTBOX_KEY);
  if (!box || typeof box !== 'object' || !Object.keys(box).length || !userEmail) return;
  const done = [];
  for (const [id, e] of Object.entries(box)) {
    if (!e || !e.user_email || Date.now() - (e.at || 0) > RESULT_OUTBOX_MAX_AGE_MS) { done.push(id); continue; }
    if (e.user_email !== userEmail) continue; // another account's report waits for that account
    const sent = await reportPlanOrderResult(config, e.order_id, userEmail, 'accepted', e.result, e.failure_reason ?? undefined, e.changed_org_uuid);
    if (sent.ok || planOrderGone(sent)) done.push(id);
  }
  if (!done.length) return;
  const { [RESULT_OUTBOX_KEY]: cur } = await chrome.storage.local.get(RESULT_OUTBOX_KEY);
  const next = { ...(cur || {}) };
  for (const id of done) delete next[id];
  await chrome.storage.local.set({ [RESULT_OUTBOX_KEY]: next });
}

/** Accept a plan order: execute change + report result + update storage.
 *  One run per order at a time, across the popup and the service worker: the slot is cleared only after the change, so
 *  a reopened popup offers the same order again, and the server answers this browser's repeated claim ok — a second
 *  accept during the first PUT would run the change twice (deploy-1.59.11 R3-B1). The lock dies with its holder. */
export async function acceptPlanOrder(config, po, userEmail, opts = {}) {
  if (!globalThis.navigator?.locks?.request) return acceptPlanOrderOnce(config, po, userEmail, opts);
  return navigator.locks.request(`ct-plan-order-run-${po?.order_id}`, { ifAvailable: true },
    (lock) => (lock ? acceptPlanOrderOnce(config, po, userEmail, opts) : { success: false, error: ERR_PLAN_ORDER_RUNNING }));
}

async function acceptPlanOrderOnce(config, po, userEmail, { auto = false } = {}) {
  // 🔴 Never an auto order: those run only through bg/plan-auto.js (execute approval, no fallback).
  if (po?.source === 'auto') return { success: false, error: 'auto order on the manual path' };
  // 🔴 COMPARE-AND-CLEAR: only retire the order this call was about (#994, Codex 3rd pass).
  // `pendingPlanOrder` is a ONE-SLOT key and this used to null it unconditionally. Server POST
  // results are handled in an unawaited `.then` (bg/collect.js), so a second order can land in
  // that slot while this accept is still awaiting network calls — and the unconditional clear
  // would retire an order nobody resolved. That was survivable when the slot only drove a banner;
  // it is not now that the same key decides whether the user is notified at all.
  // #4096: an upgrade the person makes on claude.ai is never claimed or sent from here.
  if (raisesByLink(po)) return { success: false, error: ERR_RAISE_BY_LINK };
  const clearIfStillOurs = (extra = {}) => clearPlanOrderSlot(po.order_id, extra);
  // 🔴 Claim the order on the server BEFORE anything is changed (pending/delivered → accepted). The local slot
  // can hold an order the admin or the system withdrew, or one past its expiry (the server only re-sends open
  // ones); without this the Claude change — a charge, for an upgrade — ran first (Codex up-ask R1-B2).
  const installId = await getOrCreateInstallId().catch(() => null);
  const claim = await reportPlanOrderResult(config, po.order_id, userEmail, 'accepted', undefined, undefined, null, null, installId);
  if (!claim.ok) {
    if (planOrderGone(claim)) await clearIfStillOurs();
    return { success: false, error: planOrderGone(claim) ? ERR_PLAN_ORDER_INACTIVE : 'Could not reach the server' };
  }
  // #2181 U4: an order whose target org was proven at creation changes ONLY that org
  // (ERR_PLAN_ORG_UNVERIFIED when this popup shows another one).
  const changeResult = await executePlanChange({
    type: PLAN_HIERARCHY.indexOf(po.to_plan) > PLAN_HIERARCHY.indexOf(po.from_plan) ? 'upgrade' : 'downgrade',
    to_plan: po.to_plan, from_plan: po.from_plan,
  }, { orgUuid: po.target_org_uuid || null, raiseVia: po.raise_via });
  await reportResultOrQueue(config, po.order_id, userEmail,
    changeResult?.success ? 'completed' : 'failed',
    changeResult?.success ? undefined : (changeResult?.error || 'Plan change failed'),
    changeResult?.success ? changeResult.orgUuid : null);
  if (changeResult?.success) {
    await clearIfStillOurs({
      completedPlanOrder: { ...po, ...(auto ? { auto: true } : {}), completedAt: Date.now() },
    });
    // 🔴 NOTHING TO UNDO HERE ANY MORE, AND UNDOING IT WOULD DESTROY THE NUMBER (#994). These
    // lines used to clear the 📋 badge and the order icon that a pending order had painted. A
    // pending order no longer paints either (bg/badge.js), so the badge now holds the usage
    // percentage — and `setBadgeText({ text: '' })` would blank it until the next collection,
    // i.e. up to an hour of an empty toolbar because a plan order happened to succeed.
  } else {
    // The order was claimed and has now failed (or the plan was changed outside it): the server holds it as
    // failed, so it cannot be retried — drop it, or the banner offers a button that can only be refused
    // (Codex up-ask R2-B4). Same compare-and-clear: a newer order in the slot is not resolved by this one.
    await clearIfStillOurs();
  }
  return changeResult;
}

// === Dismiss recommendation → send to server ===
//
// 🔴 THE SERVER CALL IS NOT THE WHOLE DISMISSAL. It used to be all this did, fire-and-forget — and
// the card came back within the hour, because every popup surface re-renders from
// `lastStatus.recommendation` and nothing here ever cleared it (#1004). Three things have to
// happen, and the local two are what the user actually sees:
//   1. tell the server (it owns the escalating 3/7/14-day cooldown),
//   2. store the window it reports, so a stale server answer can't resurrect the card, and
//   3. drop the rec from storage, so the popup has nothing to redraw.
// Awaited rather than fired and forgotten: the response IS the window, and a caller told
// "dismissed" while nothing was recorded is the bug this replaced.
export async function dismissRecommendationServer({ permanent = false } = {}) {
  const config = await getConfig();
  const status = await getLastStatus();
  const email = status?.snapshot?.user_email;
  let result = null;
  if (email && config.serverUrl) {
    const payload = { user_email: email };
    if (permanent) payload.permanent = true;
    try {
      const res = await authedFetch(config, `${config.serverUrl}/api/snapshots/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) result = await res.json().catch(() => null);
    } catch { /* offline/blocked — recordRecDismiss falls back to its local floor */ }
  }
  // Order matters: record the window BEFORE dropping the rec, so a crash between the two leaves a
  // suppressed-but-present rec (harmless) rather than a deleted-and-unsuppressed one (the rec
  // silently returns on the next fetch with nothing to stop it).
  const record = await recordRecDismiss(result, permanent);
  await clearDismissedClaudeRec();
  // Repaint rather than blank — same reason as executePlanChange above (#994). Dismissing a
  // recommendation must remove the recommendation, not the percentage.
  if (!(await badgeLockedByAuthBlock())) {
    await updateBadgeForSelectedOrg((await getLastStatus())?.snapshot || null);
  }
  chrome.notifications.clear(NOTIF_ID_OPTIMIZE);
  return record;
}

export const muteRecommendationServer = () => dismissRecommendationServer({ permanent: true });

// === Execute plan change (based on server recommendation) ===
export async function executePlanChange(recommendation, { orgUuid = null, fromRecommendation = false, raiseVia = null } = {}) {
  const fromPlan = recommendation.from_plan || recommendation.fromPlan;
  const toPlan = recommendation.to_plan || recommendation.toPlan;
  // #4096: only the server's explicit 'direct' lets an upgrade be sent from here — claude.ai refuses it otherwise.
  if (recommendation.type === 'upgrade' && !isDirectRaise(raiseVia)) return { success: false, error: ERR_RAISE_BY_LINK };

  try {
    // Re-verify current plan before executing
    const config = await getConfig();
    const verifyOrg = await getPlanTargetOrg(config, orgUuid);
    const orgId = verifyOrg.uuid;
    // #3868 B2-d: Auto Bill Saver moves this subscription itself — the recommendation button must not reserve, cancel
    // or charge behind its cycle (the popup hides it; this refuses a press that got through anyway). Only that path:
    // an admin order the person accepts stays as it was (§6.2 「B2 범위 축소」, R1-B3).
    if (fromRecommendation && await isBilldayManagedOrg(orgId)) return { success: false, error: ERR_BILLDAY_MANAGED };
    const currentPlan = detectPlan(verifyOrg);
    if (currentPlan !== fromPlan) {
      console.log(`[Claude Tuner] Plan changed externally: expected ${fromPlan}, got ${currentPlan}`);
      await notifyPlanChange(await bt('opt_already_title'), await bt('opt_already_msg', planDisplayName(currentPlan)));
      await dismissRecommendationServer();
      return { success: false, error: ERR_PLAN_CHANGED_EXTERNALLY };
    }

    const isUpgrade = recommendation.type === 'upgrade';
    console.log(`[Claude Tuner] Executing ${isUpgrade ? 'upgrade' : 'downgrade'}: ${fromPlan} → ${toPlan}`);

    if (isUpgrade) {
      const tierMap = { 'Max 5x': '5x', 'Max 20x': '20x' };
      const maxTier = tierMap[toPlan];
      if (!maxTier) throw new Error(`Unknown upgrade target: ${toPlan}`);

      await fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgId}/upgrade_to_max`, {
        method: 'PUT',
        body: JSON.stringify({ max_tier: maxTier }),
        headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS },
        // #4096: keep claude.ai's machine reason (e.g. `missing_client_attestation`) in the failure — it was a bare
        // `err_http:400` for a month after claude.ai started requiring an hCaptcha token on upgrades.
        errorCode: true,
      });
    } else {
      const targetApiType = PLAN_API_MAP[toPlan];
      if (!targetApiType) throw new Error(`Unknown downgrade target: ${toPlan}`);

      await fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgId}/downgrade_individual_claude_subscription`, {
        method: 'PUT',
        body: JSON.stringify({ target_plan_type: targetApiType }),
        headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS },
        errorCode: true,
      });
    }

    // Success — clear the RECOMMENDATION badge that prompted this change. Not when the auth-block
    // alarm owns the badge: sync is still dead, so clearing would hide that.
    // (The "order icon may be active" this used to also cover is gone — a pending order no longer
    // paints an icon or a badge, #994. The recommendation still does, until #994 unit 2.)
    // 🔴 REPAINT, DO NOT BLANK (#994, Codex DEPLOY-BLOCKER). This used to `setBadgeText('')`,
    // which was survivable when the slot held a 📋 or a recommendation glyph — the next collect
    // would put the number back. It is not survivable now that the slot holds the PERCENTAGE:
    // blanking leaves an empty toolbar until the next collection, and the 3s forced collect that
    // was supposed to cover it (background.js) is a timer in an MV3 worker that can be killed.
    // Repainting from the last snapshot restores the number synchronously and still removes the
    // recommendation badge that prompted this change.
    // 🔴 NEVER LET COSMETICS FAIL THE TRANSACTION (Codex). This sits inside the try that decides
    // whether the plan change succeeded. The Anthropic call has already returned OK by now, so a
    // throw from a badge repaint would report failure for a change that DID happen — leaving
    // pendingPlanOrder around and inviting a retry of a partially applied change.
    try {
      if (!(await badgeLockedByAuthBlock())) {
        resetIcon();
        await updateBadgeForSelectedOrg((await getLastStatus())?.snapshot || null);
      }
    } catch (e) {
      console.warn('[Claude Tuner] badge repaint after plan change failed:', e?.message);
    }
    await notifyPlanChange(await bt('opt_done_title'), await bt('opt_done_msg', planDisplayName(fromPlan), planDisplayName(toPlan)), 2);

    console.log(`[Claude Tuner] Plan change successful: ${fromPlan} → ${toPlan}`);

    // Record state change immediately (skip dedup; server auto-updates last_plan_change_at)
    forceCollect('plan change');

    return { success: true, orgUuid: orgId };

  } catch (error) {
    console.error(`[Claude Tuner] Plan change failed:`, error.message);
    await notifyPlanChange(await bt('opt_fail_title'), error.message, 2);
    return { success: false, error: error.message };
  }
}

// === Cancel downgrade (keep current plan) ===
export async function cancelDowngrade({ orgUuid = null } = {}) {
  try {
    const config = await getConfig();
    const orgId = (await getPlanTargetOrg(config, orgUuid)).uuid;

    // Check current scheduled status
    const subDetails = await fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgId}/subscription_details`);
    if (!subDetails?.scheduled_downgrade) {
      return { success: false, error: 'No scheduled downgrade found' };
    }

    const fromPlan = subDetails.scheduled_downgrade.plan_type;

    await fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgId}/cancel_subscription_downgrade`, {
      method: 'PUT',
      headers: ANTHROPIC_HEADERS,
      errorCode: true,
    });

    console.log(`[Claude Tuner] Downgrade cancelled (was → ${fromPlan})`);
    await notifyPlanChange(await bt('opt_cancel_title'), await bt('opt_cancel_msg', planDisplayName(fromPlan)), 2);

    // Record state change immediately (skip dedup)
    forceCollect('cancel');

    return { success: true, cancelledPlan: fromPlan };

  } catch (error) {
    console.error('[Claude Tuner] Cancel downgrade failed:', error.message);
    return { success: false, error: error.message };
  }
}

// === Execute direct downgrade ===
export async function downgradeTo(targetPlanApi, { orgUuid = null } = {}) {
  try {
    if (!PLAN_API_MAP || !Object.values(PLAN_API_MAP).includes(targetPlanApi)) {
      return { success: false, error: `Unknown plan: ${targetPlanApi}` };
    }

    const config = await getConfig();
    const targetOrg = await getPlanTargetOrg(config, orgUuid);
    const orgId = targetOrg.uuid;
    const currentPlan = detectPlan(targetOrg);

    // Only downgrade to a plan lower than current
    const targetLabel = Object.entries(PLAN_API_MAP).find(([, v]) => v === targetPlanApi)?.[0] || targetPlanApi;

    console.log(`[Claude Tuner] Direct downgrade: ${currentPlan} → ${targetLabel} (${targetPlanApi})`);

    await fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgId}/downgrade_individual_claude_subscription`, {
      method: 'PUT',
      body: JSON.stringify({ target_plan_type: targetPlanApi }),
      headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS },
      errorCode: true,
    });

    // Record state change immediately
    forceCollect('downgrade');

    return { success: true, from: currentPlan, to: targetLabel };

  } catch (error) {
    console.error('[Claude Tuner] Direct downgrade failed:', error.message);
    return { success: false, error: error.message };
  }
}
