// Claude weekly usage by surface (#3525) — how this week's usage splits across Claude Code, chat,
// Cowork and other, as Claude's own /usage response reports it (`seven_day_breakdown`, parsed by
// parseClaudeSurfaceBreakdown in bg/parse-claude.js — two integers per known surface, nothing else).
//
// Sent on its own route (PUT /api/users/claude-surface-usage), not on the snapshot: the snapshot row is
// mirrored to Timescale by position and this is a weekly aggregate, one server row per account × org ×
// week. No extra read — the value rides the usage response the cycle already fetched.
//
// Cadence, per org: a new week sends at once; within a week a CHANGED value sends at most once an hour;
// an unchanged one is never resent. A failed send retries after the same hour. The send is claimed
// before the request so two overlapping cycles do not both send.
import { authedFetch, getConfig } from './storage.js';
import { sendableIdentity } from './vat.js';

const SEND_INTERVAL_MS = 60 * 60 * 1000;
const SENT_KEY_PREFIX = 'clSurfaceSent:';   // + org uuid → { email, window, sig, ok, ts }
// Two window starts this close are the same week (jitter; distinct weekly windows are hours apart).
// The server merges by the same tolerance (worker services/claude-surface-usage.ts SAME_WINDOW_MINUTES).
export const SAME_WINDOW_MS = 10 * 60 * 1000;
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Wire body. Built field by field so nothing else the breakdown object may carry is sent. Pure. */
export function surfaceUsageBody(orgUuid, breakdown) {
  const surfaces = {};
  for (const [key, v] of Object.entries(breakdown.surfaces)) surfaces[key] = { share: v.share, of_limit: v.of_limit };
  return { provider: 'claude', org_uuid: orgUuid, window_started_at: breakdown.window_started_at, surfaces };
}

function surfaceSig(breakdown) {
  return JSON.stringify(Object.keys(breakdown.surfaces).sort().map((k) => [k, breakdown.surfaces[k].share, breakdown.surfaces[k].of_limit]));
}

function sameWindow(a, b) {
  const d = Date.parse(a) - Date.parse(b);
  return Number.isFinite(d) && Math.abs(d) <= SAME_WINDOW_MS;
}

/** Whether a send is due given the stored marker for this org. Pure. */
export function surfaceUsageDue(sent, email, breakdown, nowMs) {
  if (!sent || sent.email !== email || !sameWindow(sent.window, breakdown.window_started_at)) return true;
  if (nowMs - (sent.ts || 0) < SEND_INTERVAL_MS) return false;
  return !sent.ok || sent.sig !== surfaceSig(breakdown);
}

/** bg/collect.js, once per Claude org read. Never throws. `breakdown` null = nothing to send. */
export async function syncClaudeSurfaceUsage(orgUuid, breakdown, ingestEmail) {
  try {
    if (!breakdown || typeof orgUuid !== 'string' || !ORG_UUID_RE.test(orgUuid)) return;
    const email = await sendableIdentity(ingestEmail);
    if (!email) return;
    const key = SENT_KEY_PREFIX + orgUuid;
    const { [key]: sent } = await chrome.storage.local.get(key);
    if (!surfaceUsageDue(sent, email, breakdown, Date.now())) return;
    const config = await getConfig();
    if (!config?.serverUrl) return;
    const marker = { email, window: breakdown.window_started_at, sig: surfaceSig(breakdown) };
    await chrome.storage.local.set({ [key]: { ...marker, ok: false, ts: Date.now() } });
    // The value was read under `email`; authedFetch sends nothing if the token it attaches is another account's.
    const resp = await authedFetch(config, `${config.serverUrl}/api/users/claude-surface-usage`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(surfaceUsageBody(orgUuid, breakdown)),
    }, { requireTokenEmail: email });
    if (!resp || !resp.ok) return;
    // 🔴 Only a STORED reading counts as sent. The server answers 200 { stored: false } while the kill
    // switch is on or Timescale is unbound; marking that sent would suppress this week's value for good
    // (an unchanged split is never resent). Anything but stored:true keeps the one-hour retry (Codex R1).
    const result = await resp.json().catch(() => null);
    if (result && result.stored === true) await chrome.storage.local.set({ [key]: { ...marker, ok: true, ts: Date.now() } });
  } catch (e) {
    console.warn('[Claude Tuner] Surface usage sync skipped:', e && typeof e.message === 'string' && /^[a-z_]+$/.test(e.message) ? e.message : 'error');
  }
}
