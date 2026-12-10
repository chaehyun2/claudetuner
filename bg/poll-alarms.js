// Alarm scheduling for the service worker: the adaptive poll alarm, the install-beacon and
// rec-fetch alarms, and the 5h usage boost. setupAlarm and the onAlarm handlers stay in
// background.js (setupAlarm also schedules the Slack cross-check runner, constructed there).
// Moved verbatim from background.js (#3400) — no listener is registered here.
import { ALARM_NAME, ALARM_BOOST, ALARM_REC, DEFAULT_INTERVAL_MINUTES, FREE_PLAN_INTERVAL_MINUTES, LOCAL_ACTIVE_INTERVAL_MINUTES, LOCAL_BACKGROUND_INTERVAL_MINUTES } from './constants.js';
import { getActivityState, ACTIVITY_STATES } from './activity.js';
import { getConfig, getLastStatus, getOrCreateInstallId } from './storage.js';
import { updateBadgeForSelectedOrg } from './badge.js';
import { getCadence, isCollectionPaused } from './cadence-config.js';
import { beaconJitterMinutes } from './install-beacon.js';
import { readLast } from './usage-history-db.js';

// Gated-install beacon alarm (#1122) — twice a day. Only a login-first / token-lost install ever
// sends anything; maybeSendInstallBeacon() returns immediately for everyone else, so the alarm can
// be scheduled unconditionally for the whole fleet.
export const ALARM_INSTALL_BEACON = 'installBeacon';
const INSTALL_BEACON_PERIOD_MINUTES = 720; // 12h

// 🔴 A PER-INSTALL FIXED OFFSET, hashed from install_id — not scheduleRecFetch's Math.random().
// The two alarms answer different problems. The rec fetch only needs its FIRST fire de-synced, and
// once created it never reschedules, so a random phase is enough. This alarm is recreated whenever
// the alarm is missing (a fresh install, a CWS update, storage loss), and a fresh random draw each
// time re-clusters the fleet around the update window it is supposed to spread away from. A hash
// of the install id gives each install one permanent slot in the 12h period, stable across every
// service-worker restart.
export async function scheduleInstallBeacon() {
  const existing = await chrome.alarms.get(ALARM_INSTALL_BEACON);
  if (existing) return; // already scheduled — recreating would reset its period
  const installId = await getOrCreateInstallId().catch(() => null);
  if (!installId) return; // no id → nothing to key the offset (or the payload) on; retry next start
  // +1 for the same reason TOKEN_RETRY_BASE_MS is a whole minute (bg/constants.js): Chrome clamps
  // sub-minute alarm delays, so an offset of 0 would not mean "now" anyway.
  const offsetMin = 1 + beaconJitterMinutes(installId, INSTALL_BEACON_PERIOD_MINUTES);
  chrome.alarms.create(ALARM_INSTALL_BEACON, {
    delayInMinutes: offsetMin,
    periodInMinutes: INSTALL_BEACON_PERIOD_MINUTES,
  });
  console.log(`[install-beacon] Alarm scheduled (offset ${offsetMin}m, then every 12h)`);
}

// Plan recommendation fetch alarm (~6h). Recs now arrive via GET /api/recommendations rather than
// the ingest POST response, so this slow timer keeps them fresh. Guarded so it isn't recreated on
// every startup (which would reset its period), mirroring scheduleWeeklyReport's precedent. A short
// initial delay does the first fetch so the user doesn't wait a full 6h after install/startup.
export async function scheduleRecFetch() {
  const existing = await chrome.alarms.get(ALARM_REC);
  if (existing) return; // already scheduled
  // De-sync jitter on the first fire, same rationale as updatePollAlarm's: Chrome fires periodic
  // alarms relative to creation, and a CWS auto-update recreates the fleet's alarms within a short
  // window — without jitter the whole fleet then hits GET /api/recommendations on the same 6h grid
  // (each fetch is a D1+Timescale read on a KV miss). A 0-59min random phase spreads that grid; the
  // rec is advisory, so the first fetch landing within the hour (not at 1m) costs nothing visible.
  const jitterMin = Math.random() * 59;
  chrome.alarms.create(ALARM_REC, { delayInMinutes: 1 + jitterMin, periodInMinutes: 360 });
  console.log(`[rec-fetch] Recommendation alarm scheduled (initial ${Math.round(1 + jitterMin)}m, then every 6h)`);
}

// A 410 removed the poll alarm and painted the red `!`; the next collection may be an hour away. An empty
// snapshot still goes through updateBadge, so an install with no usage yet loses the `!` too.
export async function restoreAfterAccountDeletedLifted() {
  await updatePollAlarm();
  const lastStatus = await getLastStatus();
  await updateBadgeForSelectedOrg(lastStatus?.snapshot || {});
}

// Adaptive poll alarm: adjusts interval based on activity state.
// Server POST is gated separately inside the alarm handler.
export async function updatePollAlarm() {
  const config = await getConfig();
  const baseInterval = config.intervalMinutes || DEFAULT_INTERVAL_MINUTES;
  const cadence = await getCadence();

  // Base interval by plan/activity. Free plan is fixed 60min (ignores activity); paid
  // plans use the activity tiers.
  let interval;
  if (baseInterval === FREE_PLAN_INTERVAL_MINUTES) {
    interval = FREE_PLAN_INTERVAL_MINUTES;
  } else {
    const state = getActivityState();
    switch (state) {
      case ACTIVITY_STATES.ACTIVE:     interval = LOCAL_ACTIVE_INTERVAL_MINUTES; break;     // 2min (floored below)
      case ACTIVITY_STATES.BACKGROUND: interval = LOCAL_BACKGROUND_INTERVAL_MINUTES; break; // 5min
      default:                         interval = baseInterval; break;                       // 10min (server default)
    }
  }

  // Collection floor applies to ALL plans (incl. Free): never collect faster than the
  // resolved collect floor (hard 5min min + any server collect_floor for provider
  // incidents). MAX so the server can only SLOW collection, never speed it past the
  // 5min hard floor (too fast → provider ban). Active's 2min effectively becomes >=5min;
  // a fleet collect_floor above 60 also slows Free.
  const collectFloorMin = cadence.collectFloorMs / 60000;
  interval = Math.max(interval, collectFloorMin);
  // Corrupt-config guard: a malformed stored `intervalMinutes` or server `poll_interval_minutes`
  // can make `interval` NaN/Infinity (Math.max(NaN, n) === NaN), which would make delayInMinutes
  // NaN — Chrome silently drops the alarm and collection STOPS. Fall back to the default interval
  // (always finite; collectFloorMin is itself clamped finite by cadence-config). Pre-existing risk;
  // the jitter below would propagate it, so harden here.
  if (!Number.isFinite(interval) || interval <= 0) interval = DEFAULT_INTERVAL_MINUTES;
  // Collection pause (provider-incident circuit breaker): delay the next tick to the
  // pause end so the fleet stops hitting the provider; the collectAndSend pause guard
  // is the authoritative skip if a tick still fires.
  const paused = isCollectionPaused(cadence);
  // De-sync jitter: give the FIRST fire a per-client random phase offset so clients that
  // (re)create their alarm at the same instant don't all fire on the same wall-clock minute.
  // The synchronizer is the Monday-morning wave of users opening Claude: they transition to
  // the active tier together (interval 10→5min), the alarm is re-created at ~the same time,
  // and Chrome fires periodic alarms RELATIVE TO CREATION — so every client's phase clusters
  // and ~1/3 of the active fleet then POSTs on one server minute every `interval`, stalling
  // the single-D1 primary (2026-06-21 incident). NB collection ≠ posting, but the periodic
  // server POST only happens inside collectAndSend (the ALARM_NAME wake) — the SW is dormant
  // otherwise — so spreading the collection grid spreads the POSTs too; per-user POST rate is
  // still the 15min send floor, this only spreads WHEN each client's grid lands.
  // The jitter is ADDED to `interval` (never below it → can't undercut the collect floor /
  // provider protection) and CAPPED at the collect floor (collectFloorMin) so the extra
  // first-fire delay is bounded (~5min) even for the 60min free-plan interval — while the
  // dominant 5min active/bg tier (the wave) still gets a full-period spread (cap == its period).
  // `interval` is server-tunable (collectFloor pushed via /api/snapshots) so the jitter scales.
  // The phase persists because the alarm isn't re-created while the interval is unchanged (guard below).
  let delay = interval + Math.random() * Math.min(interval, collectFloorMin);
  if (paused) {
    delay = Math.max(interval, Math.ceil((cadence.collectPauseUntil - Date.now()) / 60000));
  }

  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!paused && existing && Math.abs(existing.periodInMinutes - interval) < 0.5) return; // no change needed

  chrome.alarms.create(ALARM_NAME, { delayInMinutes: delay, periodInMinutes: interval });
  console.log(`[Claude Tuner] Poll alarm: ${interval}m (collectFloor=${collectFloorMin}m${paused ? `, paused ${delay}m` : ''})`);
}

// === Adaptive Boost: double local collection frequency on usage surge ===
export async function evaluateBoost(snapshot) {
  if (snapshot?.five_hour?.utilization == null) {
    // No 5h window at all (Claude Ultra since 2026-10-30, #2768): a boost turned on while the window
    // still existed would otherwise poll at double rate forever — nothing below runs to clear it.
    if (snapshot?.seven_day?.utilization != null && await chrome.alarms.get(ALARM_BOOST)) {
      chrome.alarms.clear(ALARM_BOOST);
      await chrome.storage.local.set({ boostActive: false });
      console.log('[Claude Tuner] Boost OFF: no 5h window');
    }
    return;
  }
  const util5h = snapshot.five_hour.utilization;
  // Determine if usage is rising based on the last 2 data points
  const recent = await readLast(2, p => p.h5 != null);
  const isRising = recent.length >= 2 && recent[1].h5 > recent[0].h5;

  const shouldBoost = util5h >= 50 && isRising;
  const existing = await chrome.alarms.get(ALARM_BOOST);

  if (shouldBoost && !existing) {
    const { intervalMinutes = DEFAULT_INTERVAL_MINUTES } = await chrome.storage.sync.get({ intervalMinutes: DEFAULT_INTERVAL_MINUTES });
    const boostInterval = Math.max(intervalMinutes / 2, 1);
    chrome.alarms.create(ALARM_BOOST, { delayInMinutes: boostInterval, periodInMinutes: boostInterval });
    await chrome.storage.local.set({ boostActive: true });
    console.log(`[Claude Tuner] Boost ON: 5h=${util5h}%, interval=${boostInterval}m`);
  } else if (!shouldBoost && existing) {
    chrome.alarms.clear(ALARM_BOOST);
    await chrome.storage.local.set({ boostActive: false });
    console.log(`[Claude Tuner] Boost OFF: 5h=${util5h}%, rising=${isRising}`);
  }
}
