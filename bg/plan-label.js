// The collector's Claude plan LABEL for a claude.ai org ('Pro', 'Max 5x', 'Max (<tier>)', …), before
// the seat refinement in bg/plan.js. Its own file because bg/compare.js labels the cross-check
// column with it too (#2054) and must not pull in bg/plan.js's notification/badge graph.
import { claudeMaxTierSuffix, claudeOrgPlan } from '../vendor-ai/models.js';
import { SEAT_TIER_MAP } from './constants.js';

// 🔴 KEEP THIS FILE IMPORTABLE UNDER PLAIN NODE (#2153 A0): the desktop app's main process loads it
// (desktop/scripts/vendor-ext-ui.mjs). Its graph is constants.js + vendor-ai/models.js + sites.js,
// pinned by test/prediction-core-purity-guard.mjs [9].

// The rule lives in vendor-ai (`claudeOrgPlan`) — the ONE answer to "what plan is this claude.ai
// org" for the collector AND the cross-check. Until vendor-ai v0.35.0 each side had its own copy;
// they drifted, and the cross-check read every Pro account as Free (Opus locked, 2026-10-03). This
// function only turns that answer into the collector's display label; the plan itself must not be
// decided here again.
const CLAUDE_PLAN_LABELS = Object.freeze({
  max_20x: 'Max 20x', max_5x: 'Max 5x', max: 'Max', pro: 'Pro', enterprise: 'Enterprise',
  team: 'Team', free: 'Free', api: 'API', unknown: 'unknown',
});
export function detectPlan(org) {
  const plan = CLAUDE_PLAN_LABELS[claudeOrgPlan(org)] || 'unknown';
  // A plain Max whose tier names no 5x/20x keeps the raw tier visible, except the package's plain
  // tiers (vendor-ai v0.40.0 CLAUDE_PLAIN_MAX_TIERS — the same list its org score reads, #2067).
  const tier = claudeMaxTierSuffix(org);
  if (plan === 'Max' && tier) return `Max (${tier})`;
  return plan;
}

// Plans a `team_*` seat must not override: Enterprise seats are reported as-is, and an API-only
// org has no claude.ai seat to speak of.
const SEAT_TIER_OVERRIDE_EXEMPT = ['Enterprise', 'API'];

// Seat tier → plan label. A `team_*` seat outranks capabilities (#1891): variant Team orgs
// (nonprofit, labs) carry capabilities containing "pro"/"max", so detectPlan() calls them Pro or
// Max 5x, and the refinement that only ran for plan === 'Team' never got to see the seat.
// 🔴 The caller must pass the seat tier of THIS org's membership. A tier borrowed from another org
// (the memberships[0] fallback) would turn a personal Pro into Team.
// No seat tier → plan unchanged, so a bare 'Team' stays bare: the caller has NOT observed Standard,
// it has observed nothing, and keeping the two distinguishable is what lets #969 be fixed at the
// source rather than guessed at downstream.
export function planFromSeatTier(plan, seatTier) {
  if (!seatTier) return plan;
  const teamSeat = seatTier.startsWith('team_');
  if (plan !== 'Team' && !(teamSeat && !SEAT_TIER_OVERRIDE_EXEMPT.includes(plan))) return plan;
  if (SEAT_TIER_MAP[seatTier]) return SEAT_TIER_MAP[seatTier];
  if (teamSeat && seatTier.endsWith('_premium')) return 'Team Premium';
  if (teamSeat && seatTier.endsWith('_standard')) return 'Team Standard';
  // An unmapped tier (a new 'team_tier_N' Anthropic adds) would otherwise become Team Standard
  // with no trace — the same silent downgrade as a missing tier, just from a different cause.
  console.warn(`[Claude Tuner] unmapped seat_tier "${seatTier}" — falling back to Team Standard (#969)`);
  return 'Team Standard';
}

// Which Claude orgs a collector polls (#2153 A0 — moved from bg/collect.js so the desktop app polls
// the SAME set; a different org set would split one account's streams across orgs):
// API-only orgs never; Free orgs only on a single-org account. No count cap — the server's
// `selected_orgs` decides what is stored (non-selected orgs come back `skip_org`).
// `planOf` is injectable for test/collected-orgs-scope-guard.mjs; callers use the default.
export function claudeCollectTargets(orgList, planOf = detectPlan) {
  const isMultiOrg = orgList.filter(o => planOf(o) !== 'API').length > 1;
  return orgList.filter(o => {
    const p = planOf(o);
    if (p === 'API') return false;
    if (isMultiOrg && p === 'Free') return false;
    return true;
  });
}
