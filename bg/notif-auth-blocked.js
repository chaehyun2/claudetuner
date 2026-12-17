// Auth-blocked notifications (#2967): the stage-1 card, the follow-up ladder (stages 2..4), the
// popup tab escalation and the recovery-edge GA params. Moved out of bg/notifications.js (#3389).
import { PROVIDER_LABELS, PROVIDER_ORDER } from './constants.js';
import { bt } from './i18n.js';
import { SILENT_RECOVERED_KEY } from './silent-relogin.js';
import { SIDEBAR_LOGIN_SIGNED_KEY } from './sidebar-login.js';
import { logNotification, bumpNotifCounter, clearSupersededNotifications, claimNudgeSlot, releaseNudgeSlot, isMacPlatform, macUserAway, DAY_MS } from './notifications.js';


/**
 * The services this install actually collects, as "Claude/ChatGPT/Gemini", for the auth-blocked
 * copy's "this is not your X login" clause.
 *
 * Naming only what the user has is the point: telling a ChatGPT-only user that this is "separate
 * from your Claude login" is noise about a product they do not use, and it makes the sentence look
 * like it was written for somebody else.
 *
 * 🔴 Falls back to ALL THREE when nothing is detected, never to a guess. The clause exists to
 * dissolve a specific confusion ("I just signed in, what is this?"), so naming the wrong service
 * is strictly worse than naming a superset — the superset is still true.
 *
 * `collectedOrgs` is written by LOCAL collection, which keeps running while authBlocked is set
 * (only the server POST is withheld) — but it is NOT guaranteed to be filled when stage 1 fires.
 * `authBlocked` is raised from the POST response (bg/storage.js) while the provider collectors
 * merge into `collectedOrgs` only after they return, so a first-ever block can land on an empty
 * array. That is not a bug to fix here; it is why the fallback exists. (Codex: an earlier version
 * of this comment claimed the ordering as a guarantee, which was false.)
 */
async function collectedProviderLabels() {
  const { collectedOrgs = [] } = await chrome.storage.local.get({ collectedOrgs: [] });
  // Claude orgs may omit `provider` — same default the popup's chips use.
  const seen = [...new Set((collectedOrgs || []).map((o) => o?.provider || 'claude'))];
  // Known services first, in canonical order; anything unrecognised follows under its raw value.
  // Dropping a provider we have no label for would make the sentence quietly WRONG for whoever
  // uses it — a bare slug is a smaller error than an omission. (Same choice popup.js's cap-drop
  // banner already made with `labels[o.provider] || o.provider`.)
  const known = PROVIDER_ORDER.filter((p) => seen.includes(p));
  const rest = seen.filter((p) => !PROVIDER_ORDER.includes(p));
  const present = [...known, ...rest];
  return (present.length ? present : PROVIDER_ORDER).map((p) => PROVIDER_LABELS[p] || p).join('/');
}

// Single-flight (#2967, Codex R1-B1): on macOS the card is deferred while the user is away, so the
// moment they come back the service-worker wake catch-up and the idle→active edge both call this.
// The episode marker is written only after create() confirms, so two overlapping calls would both
// pass the check and post twice (create() on the same id replaces the card, and logs it twice).
// Overlapping callers share the one in-flight run instead.
let _authBlockedNotifyInFlight = null;
export function notifyAuthBlockedOnce() {
  if (!_authBlockedNotifyInFlight) {
    _authBlockedNotifyInFlight = notifyAuthBlockedOnceRun()
      .finally(() => { _authBlockedNotifyInFlight = null; });
  }
  return _authBlockedNotifyInFlight;
}

async function notifyAuthBlockedOnceRun() {
  // Episode marker, not an edge. onChanged fires only on a CHANGE, so an install that was ALREADY
  // blocked before this build shipped would never be told — and that is exactly the population
  // this exists for (PR #682 set the flag; the notification only shipped after). The marker makes
  // the call idempotent across service-worker wakes and is cleared on recovery, so a later block
  // notifies again. (Codex HIGH.)
  // 🔴 Re-read `authBlocked`, do not trust the caller's. Two independent event sources race here:
  // the service-worker-wake catch-up (which read the flag before awaiting) and the dashboard's
  // RECOVER_EXT_TOKEN, which clears the flag, the notification and the marker. Without this the
  // catch-up can announce a problem that was fixed a moment ago — and worse, re-set the marker
  // afterwards, swallowing the notification for the NEXT real block. (Codex integration review.)
  const { authBlockedNotifiedAt, authBlocked } = await chrome.storage.local.get([
    'authBlockedNotifiedAt', 'authBlocked',
  ]);
  if (authBlockedNotifiedAt) return;
  if (authBlocked !== true) return; // recovered between the caller's read and now
  // The user's opt-out covers THIS notification too, not just the follow-up ladder. Until now only
  // rungs 2-4 were gated, so someone who turned every toggle off still got this one — and since the
  // episode marker is cleared on recovery (background.js), a block that keeps recurring kept
  // re-announcing itself with no way to stop it. One uninstall said exactly that ("알림이 너무 많이
  // 와요") from an account with all eight toggles already off.
  // 🔴 The storage key still says `Followup` while the setting now governs the whole feature. That
  // mismatch is deliberate: renaming the key would reset it to the default `true` for everyone who
  // had deliberately turned it OFF, i.e. would start notifying exactly the people who asked us not
  // to. The label and description are what changed (i18n `notify_authblock_followup*`).
  const { notifyAuthBlockedFollowup = true } =
    await chrome.storage.sync.get({ notifyAuthBlockedFollowup: true });
  if (!notifyAuthBlockedFollowup) return;
  if (await macUserAway()) return; // mac banner would pass unseen — retried when the user is back
  // 🔴 Mark ONLY after creation is CONFIRMED. Reordering the calls was not enough (first attempt):
  // create() is callback-based, so setting the marker on the next line still records "notified"
  // for a call that may have failed — a revoked notifications permission, an OS-level block. The
  // marker is what suppresses retries, so a stranded one means the user is never told at all.
  // Awaiting the callback and bailing on lastError leaves the marker unset, and the
  // service-worker-wake catch-up in background.js simply tries again. (Codex review ×2.)
  const opts = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: await bt('authblocked_title'),
    message: await bt('authblocked_msg', await collectedProviderLabels()),
    priority: 2,
    // Stay on screen until the user deals with it. Stage 1 is a FAULT REPORT — data is not reaching
    // the server and only the user can fix it — so a banner that slides away after a few seconds
    // can lose the one moment we get. Deliberately NOT applied to stages 2..4: those are
    // persuasion, and the ladder is allowed to exist only because it is bounded, spaced and
    // yields. A sticky persuasion notification is the nagging that whole design rules out, and
    // rung 4 literally promises to stop.
    // ⚠️ Platform-dependent: honoured on Windows/Linux/ChromeOS; macOS routes through the system
    // notification centre where the effect is limited. Cheap either way, no downside where it is
    // ignored.
    requireInteraction: true,
    buttons: [{ title: await bt('authblocked_btn') }],
  };
  const created = await new Promise((resolve) => {
    chrome.notifications.create('auth-blocked', opts, (id) => resolve(chrome.runtime.lastError ? null : id));
  });
  if (!created) return; // no marker → the next wake retries
  // Check again: awaiting bt() and create() leaves a window for recovery to land. Marking now
  // would strand a marker for an episode that is over, and the notification we just created is
  // already wrong — clear it rather than leave a fixed problem on screen.
  const { authBlocked: stillBlocked } = await chrome.storage.local.get('authBlocked');
  if (stillBlocked !== true) {
    chrome.notifications.clear('auth-blocked');
    return;
  }
  await chrome.storage.local.set({ authBlockedNotifiedAt: Date.now() });
  logNotification('auth-blocked');
  // Already past the confirmed-create bail-out above, so this needs no wrapper.
  bumpNotifCounter('auth-blocked', 'sent');
}

// === Auth-blocked follow-up ladder (stages 2..4) ===
//
// Stage 1 is notifyAuthBlockedOnce() above and is NEVER budgeted — "your data stopped reaching the
// server" is a fault report, and a fault report must not lose to anything. Stages 2..4 are
// persuasion, so they ride the nudge budget and yield to every other notification.
//
// Days are measured from when the BLOCK started, not from when we last spoke.
const AUTH_LADDER_DAYS = [3, 10, 24];             // stage 2, 3, 4
const AUTH_LADDER_MIN_GAP_MS = 72 * 60 * 60 * 1000;
export const AUTH_LADDER_LAST_STAGE = 1 + AUTH_LADDER_DAYS.length;
// Every key that describes one block episode. Exported so the recovery branch in background.js
// clears exactly this set — two hand-maintained lists would drift, and a single survivor is enough
// to start the NEXT episode mid-ladder.
export const AUTH_LADDER_KEYS = [
  'authBlockedNotifiedAt', 'authBlockedSince', 'authBlockedStage', 'authBlockedLastNotifiedAt',
];

// Storage is not a type system. A corrupted or hand-edited value must degrade to "start over",
// never to `auth-blocked-rNaN` or a stage that skips the bound.
const asStage = (v) => (Number.isFinite(v) && v >= 1 ? Math.min(Math.floor(v), AUTH_LADDER_LAST_STAGE) : 1);
const asTime = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Advance the auth-blocked ladder if it is due. Safe to call on every wake and every collect cycle:
 * it costs one storage read when nothing is blocked, and every guard below is idempotent.
 */
export async function checkAuthBlockedLadder(now = Date.now()) {
  const { authBlocked } = await chrome.storage.local.get({ authBlocked: false });
  if (authBlocked !== true) return;                 // recovered → nothing to escalate

  // 🔴 The episode start is its OWN key. Reusing `authBlockedNotifiedAt` would look equivalent and
  // is not: that marker is deliberately left UNSET when stage 1's create() fails (revoked
  // notifications permission, OS-level block — see the comment above it). Deriving the ladder from
  // it would mean the user whose first notification never appeared never gets a second one either
  // — precisely the person the ladder exists for. "When did it break" and "when did we speak" are
  // different facts and need different keys.
  const { authBlockedSince } = await chrome.storage.local.get('authBlockedSince');
  if (!Number.isFinite(authBlockedSince) || authBlockedSince <= 0) {
    // An install already blocked before this shipped has no true start date, so it gets `now`.
    // That UNDERSTATES the outage, which is the safe direction — it delays the ladder rather than
    // firing "last reminder" at someone on their very first wake.
    await chrome.storage.local.set({ authBlockedSince: now });
    return;
  }

  const { notifyAuthBlockedFollowup = true } =
    await chrome.storage.sync.get({ notifyAuthBlockedFollowup: true });
  if (!notifyAuthBlockedFollowup) return;           // opt-out that needs no login (see options page)

  const raw = await chrome.storage.local.get({ authBlockedStage: 1, authBlockedLastNotifiedAt: 0 });
  const authBlockedStage = asStage(raw.authBlockedStage);
  const authBlockedLastNotifiedAt = asTime(raw.authBlockedLastNotifiedAt);
  if (authBlockedStage >= AUTH_LADDER_LAST_STAGE) return;            // ladder spent for this episode
  if ((now - authBlockedSince) / DAY_MS < AUTH_LADDER_DAYS[authBlockedStage - 1]) return;
  // Belt and braces next to the day schedule: if `authBlockedSince` is ever stamped late (an
  // install that recovers and re-blocks quickly), the schedule alone could bunch two stages up.
  if (now - authBlockedLastNotifiedAt < AUTH_LADDER_MIN_GAP_MS) return;

  const stage = authBlockedStage + 1;
  if (await macUserAway()) return;                  // same as stage 1: no banner into an empty room
  // On macOS stage 1 can be DEFERRED (macUserAway), so a rung must never overtake it — the user
  // would get the persuasion before the fault report, then the fault report on top the same day
  // (stage 1 ignores the budget). Elsewhere stage 1 is never deferred, so the existing rule — a
  // FAILED stage 1 still starts the ladder — is unchanged (deploy-1.56.27 R1-B1).
  if (!(await chrome.storage.local.get('authBlockedNotifiedAt')).authBlockedNotifiedAt && (await isMacPlatform())) return;
  const slot = await claimNudgeSlot('auth-blocked-followup', now);
  // Denied = the user already heard from us today, or it is the middle of their night. Return
  // WITHOUT advancing the stage so this exact step retries on a later wake. The ladder slips; it
  // never skips.
  if (!slot.granted) return;

  const notifId = `auth-blocked-r${stage}`;
  // Rung N replaces every earlier card of the same episode (#1132). The ladder is already bounded
  // at 4 and spaced >=72h, but nothing ever removed a rung once shown, so a 24-day block left FOUR
  // of our notifications sitting in the OS notification centre at once.
  const opts = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: await bt(`authblock_r${stage}_title`),
    message: await bt(`authblock_r${stage}_msg`),
    priority: 1,                                    // below stage 1: persuasion, not a fault report
    buttons: [{ title: await bt('authblocked_btn') }],
  };
  // 🔴 CONSUME THE RUNG BEFORE create(), NOT AFTER. MV3 kills the worker at any await, and the two
  // orderings fail in opposite directions:
  //   set-after-create  → worker dies with the notification ON SCREEN and the rung unconsumed, so
  //                       the same rung fires again once the budget refreshes. "Bounded at 4"
  //                       silently becomes unbounded — the exact thing this design promises not to
  //                       do, and the reason the old code refused to escalate at all.
  //   set-before-create → worker dies before the notification exists and the rung is spent, so the
  //                       user misses one reminder.
  // For a notification whose entire justification is "bounded, not nagging", a skipped rung is
  // strictly better than a repeated one. (Codex DEPLOY-BLOCKER.)
  const prevStage = authBlockedStage;
  const prevLast = authBlockedLastNotifiedAt;
  await chrome.storage.local.set({ authBlockedStage: stage, authBlockedLastNotifiedAt: now });

  // Undo is recovery-aware on purpose. If the user logged in while we were mid-flight, the recovery
  // branch in background.js may ALREADY have wiped the ladder keys — in which case the reservation
  // above resurrected them, and restoring `prevStage` would leave the next episode starting
  // mid-ladder. For a recovered install the correct state is no ladder keys at all, so undo
  // re-runs the cleanup instead of restoring. (Codex DEPLOY-BLOCKER.)
  const undo = async () => {
    const { authBlocked: nowBlocked } = await chrome.storage.local.get({ authBlocked: false });
    if (nowBlocked === true) {
      await chrome.storage.local.set({ authBlockedStage: prevStage, authBlockedLastNotifiedAt: prevLast });
    } else {
      await chrome.storage.local.remove(AUTH_LADDER_KEYS);
    }
    await releaseNudgeSlot(slot, now);            // nothing was shown → the day is not spent
  };

  const created = await new Promise((resolve) => {
    chrome.notifications.create(notifId, opts, (id) => resolve(chrome.runtime.lastError ? null : id));
  });
  if (!created) { await undo(); return; }

  // Same recovery race as stage 1: awaiting bt() and create() leaves a window for a login to land.
  // Keeping the rung burned would be survivable, but leaving "you're missing 10 days of insights"
  // on screen right after the login that fixed it is not.
  const { authBlocked: stillBlocked } = await chrome.storage.local.get({ authBlocked: false });
  if (stillBlocked !== true) {
    chrome.notifications.clear(notifId);
    await undo();
    return;
  }

  // Only NOW do the earlier cards of this episode go away (#1132). Two orderings were wrong before
  // this one:
  //   clear-then-create → create() fails (revoked permission, OS block) and the user is left with
  //                       NOTHING, having had a sticky `auth-blocked` fault card a moment earlier.
  //                       Stage 1 is a fault report; losing it is strictly worse than a duplicate.
  //   clear rung `stage` → the off-by-one that removes the card just created.
  // 🪤 EARLIER rungs only, r2..r(stage-1) — test/authblock-ladder-guard.mjs caught that mistake.
  clearSupersededNotifications(
    ['auth-blocked', ...Array.from({ length: Math.max(0, stage - 2) }, (_, i) => `auth-blocked-r${i + 2}`)]);
  // No logNotification() — claimNudgeSlot already wrote this notification's log entry.
}

// === Auth-blocked: one sign-in TAB per episode, at browser start (#2967) ===
//
// WHY a tab on top of the ladder. Measured after the 2026-11-17 shared-key sunset: ~2,000 accounts
// a day blocked, the stage-1 card reached nearly all of them (3,003 sent) but only 9% clicked, and
// only ~600 ever opened the popup. A notification is easy to swipe away; a tab is what the user
// actually looks at. It is also the most intrusive surface we have, so it is fenced hard:
//   - ONCE per block episode, and at most once per 30 days across episodes. The marker is
//     deliberately NOT in AUTH_LADDER_KEYS, so recovery does not reset it — a block that keeps
//     recurring must not reopen a tab every time.
//   - Only at browser START (caller: chrome.runtime.onStartup). Tabs open then anyway, so it does
//     not pop up in the middle of work.
//   - Only after the stage-1 card was already shown and the block is ≥1 day old: the card gets
//     its chance first; the tab is the escalation, not the opener.
//   - Same opt-out as the ladder (notifyAuthBlockedFollowup governs the whole feature) and the
//     same daily nudge budget + quiet hours (claimNudgeSlot), so it never stacks on another
//     interruption the same day.
// The tab is popup.html — exactly what the cards' Verify button opens, and it renders the
// auth-blocked login CTA, whose sign-in clears `authBlocked` directly.
const AUTH_TAB_MIN_BLOCKED_MS = DAY_MS;
const AUTH_TAB_COOLDOWN_MS = 30 * DAY_MS;
export const AUTH_TAB_MARKER_KEY = 'authBlockedTabOpenedAt';
export const AUTH_TAB_CATEGORY = 'auth-blocked-tab';

export async function maybeOpenAuthBlockedTab(now = Date.now()) {
  const st = await chrome.storage.local.get({
    authBlocked: false, extToken: null, authBlockedSince: 0, authBlockedNotifiedAt: 0, [AUTH_TAB_MARKER_KEY]: 0,
    loginCtaCollapsed: false, authBlockedStage: 1,
  });
  // Same predicate as the popup CTA (ui/login-cta.js authIsBlocked): a held token means the
  // block is not this one, and the CTA the tab would show is not up.
  if (st.authBlocked !== true || st.extToken) return false;
  const since = asTime(st.authBlockedSince);
  if (!since || now - since < AUTH_TAB_MIN_BLOCKED_MS) return false;
  if (!asTime(st.authBlockedNotifiedAt)) return false;
  // "Use locally only" on the popup card is an explicit no. The card itself stays reachable as the
  // collapsed bar; opening a tab over that choice is exactly the nagging this is fenced against.
  if (st.loginCtaCollapsed === true) return false;
  // The ladder's last rung PROMISES "we won't remind you again" — a tab after it breaks that
  // promise, which is worse than any nudge (deploy-1.56.26 R1-B1: 1.56.25 users already at stage 4).
  if (asStage(st.authBlockedStage) >= AUTH_LADDER_LAST_STAGE) return false;
  const last = asTime(st[AUTH_TAB_MARKER_KEY]);
  // Two separate caps: already opened in THIS episode (a long block must not reopen every 30 days),
  // and once per 30 days across episodes (a recurring block must not reopen every time).
  if (last && last >= since) return false;
  if (last && now - last < AUTH_TAB_COOLDOWN_MS) return false;

  const { notifyAuthBlockedFollowup = true } =
    await chrome.storage.sync.get({ notifyAuthBlockedFollowup: true });
  if (!notifyAuthBlockedFollowup) return false;

  const slot = await claimNudgeSlot(AUTH_TAB_CATEGORY, now);
  if (!slot.granted) return false;
  // Marker BEFORE create: two startup paths racing must not both open a tab. If create fails,
  // hand back both the marker and the day.
  // Re-check after the awaits above: a restored dashboard tab can recover the token at startup
  // (RECOVER_EXT_TOKEN) while we were reading, and a tab opened after that shows no login card at all.
  const fresh = await chrome.storage.local.get({ authBlocked: false, extToken: null });
  if (fresh.authBlocked !== true || fresh.extToken) { await releaseNudgeSlot(slot, now); return false; }
  await chrome.storage.local.set({ [AUTH_TAB_MARKER_KEY]: now });
  const undo = async () => {
    await chrome.storage.local.set({ [AUTH_TAB_MARKER_KEY]: last });
    await releaseNudgeSlot(slot, now);
  };
  let tab;
  try {
    tab = await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: true });
  } catch {
    await undo();
    return false;
  }
  // Storage reads and writes are async, so no pre-check can close the window entirely (Codex R2:
  // recovery can still land during the marker write). Check once more AFTER the tab exists and take
  // it back: a tab showing no login card, stealing focus after the user is already signed in, is
  // worse than the extra call.
  const after = await chrome.storage.local.get({ authBlocked: false, extToken: null });
  if (after.authBlocked !== true || after.extToken) {
    try { if (tab?.id != null) await chrome.tabs.remove(tab.id); } catch { /* already closed */ }
    await undo();
    return false;
  }
  return true;
}

/**
 * GA params for the auth-block RECOVERY edge (#2967): did this episode's tab open before the user
 * signed in, and how far the notification ladder had climbed. Reuses the property's already-
 * registered custom dimensions `kind` / `reason` (the ones login_cta_shown uses) so the funnel is
 * queryable without GA admin changes. Must be read BEFORE AUTH_LADDER_KEYS are removed.
 */
export function authBlockRecoveryParams(st = {}) {
  const since = asTime(st.authBlockedSince);
  const tabAt = asTime(st[AUTH_TAB_MARKER_KEY]);
  // #2997: the click-free Google re-login recovered it — nobody signed in by hand, so neither
  // 'tab' nor 'no_tab' would be true. Same episode rule as the tab marker.
  const silentAt = asTime(st[SILENT_RECOVERED_KEY]);
  // #3751: signed in from the claude.ai sidebar card — a click, but not in the tab.
  const sidebarAt = asTime(st[SIDEBAR_LOGIN_SIGNED_KEY]);
  return {
    kind: since && silentAt >= since ? 'silent' : since && sidebarAt >= since ? 'sidebar' : since && tabAt >= since ? 'tab' : 'no_tab',
    reason: `stage${asStage(st.authBlockedStage)}`,
  };
}
