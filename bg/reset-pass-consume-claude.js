// Spends ONE Claude usage-limit reset pass (#3405) — the only code in the extension allowed to.
//
// Reached only through RESET_PASS_CONSUMERS (bg/reset-pass-auto.js), which calls it after the
// person opted in (rpAutoClaude) AND our server granted a lease for this org and observation.
// Pure apart from the injected `fetchApi` (bg/api.js fetchClaudeApi), so the guard runs it in Node.
//
// Protocol, captured live on claude.ai 2026-12-11 (settings → usage → 「무료로 초기화」, Max account):
//   POST /api/organizations/<org>/reset_rate_limits
//        {"program":"cedar_ember","grant_id":"<grant id>","request_id":"<uuid v4>"}
//   200  {"result":"reset","reason":null,"reset":true,"grant_id":…,"resets_left":0,
//         "cleared":["seven_day","seven_day_overage_included"],"weekly_resets_at":…,"cooldown_until":…}
//   Refusals are ALSO 200, with reset:false — measured:
//        {"result":"already_used","reason":"already_used","reset":false,…}   (grant used up)
//        {"result":"ineligible","reason":"unknown_grant","reset":false,…}    (no such grant)
//   After a spend every grant reads usable_now:false, unavailable_reason "cooldown" for ~2 minutes;
//   the weekly reset kept `seven_day.resets_at` and set utilization to 0 (the plan's premise).
//
// 🔴 The grant is re-read right before the POST (`/usage?cedar_ember=1`, no-store) instead of trusting
// the collection-time view: the person may have spent it by hand since, and claude.ai's own button
// spends exactly `next_grant_id` for the account kinds. No matching usable grant → nothing is sent.
//
// Outcome contract (bg/reset-pass-auto.js): 'done' only on reset === true; 'released' only when the
// request provably did not apply (never sent, an explicit reset:false, or a 4xx/auth refusal);
// everything else — a 5xx, a dropped connection, an unreadable body — is 'unknown' and never retried.
import { claudeUsagePath } from './claude-usage-path.js';
import { claudeModelGrantUsed, claudeResetPassKind } from './parse-claude.js';
import { FIVE_HOUR_SLOT, WEEKLY_SLOT_RE } from './reset-pass-model.js';
import { CLAUDE_ORGS_PATH } from '../vendor-ai/sites.js';

export const CLAUDE_RESET_PROGRAM = 'cedar_ember';
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z0-9_]{1,40}$/;
// fetchClaudeApi errors that mean the request was refused before it could apply (or never left).
// Policy reasons (bg/reset-pass-auto-policy.js decideAutoUse) for a limit the person is at now.
const WALL_REASONS = new Set(['blocked', 'model_blocked']);
/** Readings differ by rounding and jitter; a pass or a reset moves them far more. */
const EXPECT_USED_SLACK = 5;
const EXPECT_RESET_SLACK_MS = 30 * 60 * 1000;
const RELEASED_ERR_RE = /^err_(?:auth_failed|rate_limit|http:4\d\d|no_cookies|session_expired|account_mismatch)\b/;

/** The spend path for an org — one place, so the guard can pin it to this file. */
export function claudeResetSpendPath(orgUuid) {
  return `${CLAUDE_ORGS_PATH}/${orgUuid}/reset_rate_limits`;
}

const isHeld = (g, nowMs) => g && typeof g === 'object' && typeof g.id === 'string' && g.id
  && Number.isInteger(g.resets_left) && g.resets_left > 0
  && typeof g.ends_at === 'string' && Date.parse(g.ends_at) > nowMs
  && g.usable_now === true && !(Array.isArray(g.blocking) && g.blocking.length > 0)
  && Array.isArray(g.clears) && g.clears.every((c) => typeof c === 'string');

/**
 * The grant id to spend for `kind`, from a fresh `/usage?cedar_ember=1` body, or null.
 * 🔴 Account kinds (full / five_hour / weekly) only as `next_grant_id` — the grant claude.ai's button
 * spends; no next_grant_id → nothing (R1-B2). `model` grants are offered beside it, so not gated.
 * 🔴 `last_chance` spends only the grant expiring at `expiresAt` — the pass the decision was about;
 * another (a pass with months left) is never spent in its place (R1-B1). The wall reasons
 * (`blocked`, `model_blocked` — WALL_REASONS) take the earliest-expiring usable one: any of them
 * clears the wall the person hit now (R2-B1). Any other or missing reason gets the strict rule.
 */
export function pickClaudeGrant(usageData, kind, expiresAt, nowMs = Date.now(), reason = 'last_chance') {
  const ce = usageData?.cedar_ember;
  if (!ce || typeof ce !== 'object' || ce.eligible !== true || !Array.isArray(ce.grants)) return null;
  const next = typeof ce.next_grant_id === 'string' ? ce.next_grant_id : null;
  const cands = ce.grants.filter((g) => {
    if (!isHeld(g, nowMs)) return false;
    const k = claudeResetPassKind(g.clears.filter((c) => c === FIVE_HOUR_SLOT || WEEKLY_SLOT_RE.test(c)));
    if (k !== kind) return false;
    return kind === 'model' || (next !== null && g.id === next);
  });
  if (!cands.length) return null;
  if (!WALL_REASONS.has(reason)) {
    const want = Date.parse(expiresAt);
    return Number.isFinite(want) ? (cands.find((g) => Date.parse(g.ends_at) === want)?.id ?? null) : null;
  }
  return cands.reduce((a, b) => (Date.parse(b.ends_at) < Date.parse(a.ends_at) ? b : a)).id;
}

/**
 * For a block: is a window this pass clears STILL at its limit in the fresh re-read? A pass spent by
 * hand since the decision lifts it, and spending another then wastes it (batch review 1.58.0 B1).
 * A model pass: the model ITS grant resets must be the one at the wall (another model's wall does not
 * count). Last chance needs no wall → true.
 */
export function claudeStillBlocked(usageData, kind, reason, grantId = null) {
  if (!WALL_REASONS.has(reason)) return true;
  const at = (v) => typeof v === 'number' && v >= 100;
  if (reason === 'model_blocked') return at(claudeModelGrantUsed(usageData, grantId));
  const five = at(usageData?.five_hour?.utilization), week = at(usageData?.seven_day?.utilization);
  if (kind === 'five_hour') return five;
  if (kind === 'weekly') return week;
  return kind === 'full' && (five || week);
}

/**
 * A reserved pass (#4181): is the fresh reading still the one the decision saw? `expect` = { used, resets_ms }. Usage only
 * falls inside one window when a pass was used, and a moved reset is a new window. Unreadable → false (nothing is sent).
 */
export function claudeStillAsExpected(usageData, kind, expect, grantId) {
  if (!expect) return true;
  if (typeof expect.used !== 'number') return false;
  if (kind === 'model') { const u = claudeModelGrantUsed(usageData, grantId); return typeof u === 'number' && u >= expect.used - EXPECT_USED_SLACK; }
  const w = kind === 'five_hour' ? usageData?.five_hour : (usageData?.seven_day || usageData?.five_hour);
  if (typeof w?.utilization !== 'number' || w.utilization < expect.used - EXPECT_USED_SLACK) return false;
  return expect.resets_ms == null || Math.abs(Date.parse(w.resets_at || '') - expect.resets_ms) <= EXPECT_RESET_SLACK_MS;
}

/** The spend answer → { outcome, code }. */
export function claudeSpendOutcome(body) {
  if (!body || typeof body !== 'object') return { outcome: 'unknown', code: 'unreadable' };
  const code = typeof body.result === 'string' && CODE_RE.test(body.result) ? body.result : null;
  if (body.reset === true) return { outcome: 'done', code: code || 'reset' };
  if (body.reset === false) return { outcome: 'released', code: code || 'not_reset' };
  return { outcome: 'unknown', code: 'unreadable' };
}

/** A thrown fetchClaudeApi error from the spend POST → { outcome, code }. */
export function claudeSpendErrorOutcome(err) {
  const msg = typeof err?.message === 'string' ? err.message : '';
  const code = (msg.match(/^err_[a-z_]+(?::\d{3})?/) || ['throw'])[0].replace(':', '_').slice(0, 40);
  return { outcome: RELEASED_ERR_RE.test(msg) ? 'released' : 'unknown', code };
}

/**
 * The RESET_PASS_CONSUMERS.claude contract: ({ org, kind, reason, expires_at }) → { outcome, code }.
 * deps.fetchApi = fetchClaudeApi; deps.now / deps.uuid for tests.
 */
export async function consumeClaudeResetPass({ org, kind, reason, expires_at: expiresAt, expect } = {}, deps = {}) {
  const fetchApi = deps.fetchApi;
  const nowMs = Number.isFinite(deps.now) ? deps.now : Date.now();
  if (typeof fetchApi !== 'function' || !ORG_UUID_RE.test(String(org?.uuid || ''))) return { outcome: 'released', code: 'bad_input' };

  let usage;
  try { usage = await fetchApi(claudeUsagePath(org.uuid, true), { quiet: true }); }
  catch { return { outcome: 'released', code: 'reread_failed' }; }
  const grantId = pickClaudeGrant(usage, kind, expiresAt, nowMs, reason);
  if (!grantId) return { outcome: 'released', code: 'no_grant' };
  if (!claudeStillBlocked(usage, kind, reason, grantId)) return { outcome: 'released', code: 'no_longer_blocked' };
  if (!claudeStillAsExpected(usage, kind, expect, grantId)) return { outcome: 'released', code: 'window_reset' };

  const requestId = typeof deps.uuid === 'function' ? deps.uuid() : crypto.randomUUID();
  let body;
  try {
    body = await fetchApi(claudeResetSpendPath(org.uuid), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ program: CLAUDE_RESET_PROGRAM, grant_id: grantId, request_id: requestId }),
      quiet: true,
    });
  } catch (e) { return claudeSpendErrorOutcome(e); }
  return claudeSpendOutcome(body);
}
