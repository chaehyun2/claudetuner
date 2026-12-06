// Personal Slack notifications, Unit 3 (#3142, docs/plans/slack-personal.md §9–§10).
//
// Mirrors a Chrome card the extension has ALREADY shown to `POST /api/ext/slack-notify`; the
// server checks the user's Slack link and per-category opt-in, dedups and sends the DM. The only
// caller is createCountedNotification's success callback (bg/notifications.js), so a card that was
// never created (toggle off, permission revoked, OS block) is never forwarded.
//
// 🔴 Fire-and-forget: never throws, never rejects, never retried. The server answers 200 for every
// outcome it decides (not linked, disabled, duplicate, send failure) and 400 only for a malformed
// body, which a retry would not fix. `leftover` is deliberately absent: the server cron owns it.
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';

const PATH = '/api/ext/slack-notify';
export const SLACK_FORWARD_CATEGORIES = Object.freeze([
  'usage_danger', 'usage_warn', 'reset_done', 'reset_pass', 'collect_fail', 'weekly_report',
]);
// Server contract: ^[A-Za-z0-9_.:|-]{1,128}$ — no spaces, no '@' (never put an email in a key).
const DEDUP_KEY_MAX = 128;
const DEDUP_UNSAFE = /[^A-Za-z0-9_.:|-]/g;
const DEDUP_VALID = /^[A-Za-z0-9_.:|-]{1,128}$/;

/** One dedup key segment: unsafe characters become '_', an empty value becomes '-'. */
function seg(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return s.replace(DEDUP_UNSAFE, '_') || '-';
}

/** Build a server-valid dedup key from parts joined by '|' (truncated to the server's 128). */
export function slackDedupKey(...parts) {
  return parts.map(seg).join('|').slice(0, DEDUP_KEY_MAX);
}

/** Epoch ms of a timestamp-ish value (ms, ISO string), or null. */
export function slackMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  if (typeof v === 'string' && v) { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}

/** Local calendar day `YYYY-MM-DD` — the bucket for events with no natural timestamp. */
export function slackDay(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Forward one shown card. Resolves (never rejects) once the attempt is over; callers do not await.
 * Skips silently when the category is not forwardable or there is no login-proven token (the
 * server's extLoginIdentity would refuse it anyway).
 */
export function forwardToSlack(category, dedupKey, data) {
  return (async () => {
    if (!SLACK_FORWARD_CATEGORIES.includes(category)) return;
    if (typeof dedupKey !== 'string' || !DEDUP_VALID.test(dedupKey)) return;
    const email = await loginProvenTokenEmail();
    if (!email) return;
    const config = await getConfig();
    if (!config?.serverUrl) return;
    await authedFetch(config, `${config.serverUrl}${PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category, dedup_key: dedupKey, data: data && typeof data === 'object' ? data : {} }),
    }, { requireTokenEmail: email });
  })().catch(() => {});
}
