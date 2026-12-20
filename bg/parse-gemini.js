// Pure parsing for Gemini's RPC responses — no chrome.*, no fetch, no Date.now(), no storage.
//
// WHY THIS SPLIT, AND NOT A BIGGER INPUT (#1315). collectGemini() is genuinely NOT a
// response -> output function: the Ultra 5x/20x label depends on a REMEMBERED sub-tier, and the
// no-policy fallback reads usage history and sticky-metered state. Two shapes were available:
//   (a) define the input as {responses + prior state + injected env}, or
//   (b) split pure parsing from the state-dependent decision.
// This is (b). Under (a) a parsing regression and a state-decision regression land in the same
// case and the fixture can no longer say which one it pinned — and it is the PARSING that breaks
// when Google changes a response shape, which is what a provider fixture exists to catch.
//
// So resolveGeminiPlan() below decides the plan from parsed values alone and reports WHICH state
// lookups the caller must then perform (`needsUltraSubTier`, `needsStickyMetered`); it never
// performs them. The storage reads stay in collectGemini(), where they are visible next to the
// awaits they cost.
//
// 🔴 KEEP THIS FILE IMPORTABLE UNDER PLAIN NODE. It may depend on bg/reset-time.js's pure
// normalizeResetTime and the zero-import bg/gemini-plan-labels.js, nothing else — an import that
// touches chrome.* at module scope puts these functions back out of the contract runner's reach.
//
// Extracted from bg/collect-gemini.js with no behaviour change.
import { normalizeResetTime } from './reset-time.js';
import {
  GEMINI_PLAN_MAP, GEMINI_POLICY_LABEL, geminiPolicyTierWord,
} from './gemini-plan-labels.js';

// Plan vocabulary (planId map, tier-word labels, the policy→tier table) lives in
// bg/gemini-plan-labels.js — shared verbatim with the Worker's ingest-time correction.

// Recursively collect every "v3p2_<tier>_policy" (or any "*_policy") string in a nested
// otAQ7b response into acc (deduped, order-preserving).
export function extractGeminiPolicies(node, acc) {
  if (typeof node === 'string') {
    if (/_policy$/.test(node) && acc.indexOf(node) === -1) acc.push(node);
  } else if (Array.isArray(node)) {
    for (const v of node) extractGeminiPolicies(v, acc);
  }
  return acc;
}

// Observed AI Pro per-window quota (the 1x baseline). full_quota = remaining/(1-percent) is a
// tier constant; its ratio to Pro is the capacity multiplier. See docs/DESIGN §13–14.
export const GEMINI_PRO_QUOTA = { d7: 48384, h5: 2400 };
// Every AI Pro weekly baseline Google currently serves. Since 2026-12-11 Google is moving accounts,
// in stages and across every tier, to a weekly quota of exactly 8 five-hour windows: Pro 19,200
// (= 8 x 2,400), Plus 9,600, Free 4,800, the 5h quota unchanged (AE claude_gemini_signals
// 2026-12-16: 27 Pro / 15 Plus / 90 Free accounts, rising daily). The tier RATIOS are unchanged, so
// a weekly quota is judged against each baseline and the CLOSEST band wins. The two sets' ±15% bands
// do overlap at their edges (old Plus 24,192 vs new Pro 19,200 = 1.26x apart), so "first baseline
// that bands" would misjudge an edge value; the observed values are the exact constants (±1).
export const GEMINI_PRO_D7_QUOTAS = [GEMINI_PRO_QUOTA.d7, 8 * GEMINI_PRO_QUOTA.h5];

// Capacity relative to AI Pro (full quota / Pro full quota) of ONE window, or null when unreadable.
// Both windows yield the same ratio (AE 2026-10: 5h 600/1200/2400/12000/48000 and 7d
// 12,096/24,192/48,384/241,920/967,680 → 0.25/0.5/1/5/20). The 7d ratio is taken against the
// baseline whose closest band fits best, else against the original baseline. Readable = the same
// gate as geminiBandOfWindow (rem > 0, 0 ≤ pct < 0.99, #4079): a 0 remaining or a negative percent
// is not a reading.
const geminiWindowReadable = (rem, pct) => Number.isFinite(rem) && rem > 0 && Number.isFinite(pct) && pct >= 0 && pct < 0.99;
function geminiCapacityRatio7d(rem7d, pct7d) {
  if (!geminiWindowReadable(rem7d, pct7d)) return null;
  const full = rem7d / (1 - pct7d);
  return full / (geminiClosestBand(full, GEMINI_PRO_D7_QUOTAS)?.base ?? GEMINI_PRO_QUOTA.d7);
}
function geminiCapacityRatio5h(rem5h, pct5h) {
  return geminiWindowReadable(rem5h, pct5h) ? (rem5h / (1 - pct5h)) / GEMINI_PRO_QUOTA.h5 : null;
}

// Tier word per capacity ratio. Each band is ±15% around a constant; the constants are ≥2x apart,
// so the bands never overlap.
const GEMINI_CAPACITY_TIERS = [['basic', 0.25], ['plus', 0.5], ['pro', 1], ['ultra', 5], ['ultra', 20]];
const GEMINI_CAPACITY_TOLERANCE = 0.15;

// AI Ultra 5x and 20x share ONE policy (v3p2_ultra_policy, since 2026-08-09 neon_policy) — only the quota tells them apart.
// Returns 'AI Ultra 5x' / 'AI Ultra 20x' from the capacity ratio, or null (unknown → keep base
// 'AI Ultra').
function geminiUltraSubTierOfRatio(q) {
  if (q == null) return null;
  // Epsilon: an exact edge (326,400 / 19,200 = 17) evaluates to 16.999999999999996 (deploy-1.59.6 R1-B1).
  if (Math.abs(q - 20) <= 3 + GEMINI_BAND_EPSILON) return 'AI Ultra 20x';     // 20x ± ~15%
  if (Math.abs(q - 5) <= 0.75 + GEMINI_BAND_EPSILON) return 'AI Ultra 5x';    // 5x ± ~15%
  return null;
}
// The 7d window wins when it names a sub-tier; a 7d window that names none (spent, zero, or in no
// band) falls through to the 5h window instead of hiding its signal (#4079, R1-B1).
export function geminiUltraSubTier(rem7d, pct7d, rem5h, pct5h) {
  const s7 = geminiUltraSubTierOfRatio(geminiCapacityRatio7d(rem7d, pct7d));
  if (s7) return s7;
  // A 7d window that reads ANOTHER tier (Pro, …) disagrees with Ultra — the 5h window may not override it.
  if (geminiBandOfWindow(rem7d, pct7d, GEMINI_PRO_D7_QUOTAS)) return null;
  return geminiUltraSubTierOfRatio(geminiCapacityRatio5h(rem5h, pct5h));
}

/**
 * The tier word the quota alone implies, or null. Used ONLY when the account carries a policy
 * string we do not recognize (#2706): Google has renamed every policy twice (2026-08-09,
 * 2026-10-09), and each time the planId fallback mislabelled accounts across capacities for weeks
 * (AI Ultra 20x as 'AI Plus', Free as 'Work'). The full quota is the one signal that survived both
 * renames unchanged, so it decides before planId does. A recognized policy still wins over it.
 */
export function geminiTierFromQuota(rem7d, pct7d, rem5h, pct5h) {
  // Each window is judged on its own; when both are readable they must agree, because a wrong
  // positive moves the multiplier and a null only defers to planId (Codex R1-B1).
  // Compared by band, not tier word: Ultra 5x and 20x share the word 'ultra' (Codex R2-B1).
  const b7 = geminiBandOfWindow(rem7d, pct7d, GEMINI_PRO_D7_QUOTAS);
  const b5 = geminiBandOfWindow(rem5h, pct5h, GEMINI_PRO_QUOTA.h5);
  if (b7 && b5 && b7 !== b5) return null;
  return (b7 || b5 || [null])[0];
}

// Absorbs float error so a quota exactly on a ±15% edge is inside (16,320 / 19,200 − 1 evaluates to
// 0.15000000000000002).
const GEMINI_BAND_EPSILON = 1e-9;

// The band closest to a full quota (relative distance) across the given Pro baselines, within the
// ±15% tolerance: { band, base } or null.
function geminiClosestBand(full, bases) {
  let best = null, bestDist = Infinity;
  for (const base of bases) {
    const q = full / base;
    for (const band of GEMINI_CAPACITY_TIERS) {
      const dist = Math.abs(q - band[1]) / band[1];
      if (dist <= GEMINI_CAPACITY_TOLERANCE + GEMINI_BAND_EPSILON && dist < bestDist) { best = { band, base }; bestDist = dist; }
    }
  }
  return best;
}

// The GEMINI_CAPACITY_TIERS band one window falls in, or null when unreadable or in no band.
// proQuota is one Pro baseline or a list of them (GEMINI_PRO_D7_QUOTAS); the closest band wins.
// Exported for the Worker's daily AE watch (label vs observed quota, #2732).
export function geminiBandOfWindow(rem, pct, proQuota) {
  if (!Number.isFinite(rem) || rem <= 0 || !Number.isFinite(pct) || pct < 0 || pct >= 0.99) return null;
  return geminiClosestBand(rem / (1 - pct), Array.isArray(proQuota) ? proQuota : [proQuota])?.band ?? null;
}

// Convert [seconds, nanos] timestamp to ISO string, then normalize to minute precision
export function geminiTimestampToResetTime(ts) {
  if (!ts || !Array.isArray(ts) || !ts[0]) return null;
  return normalizeResetTime(new Date(ts[0] * 1000).toISOString());
}

/**
 * Parse a jSf9Qc response into the usage windows.
 * Response: [planId, [[remaining, percent, windowType, [[resetSec, resetNano]]], ...], false]
 *   windowType 1 = 5-hour, windowType 2 = weekly
 * Returns null for an unreadable response — the caller decides what to report, because "we could
 * not read it" is an error the user has to see (#852) and not something a parser should swallow.
 */
export function parseGeminiWindows(data) {
  if (!Array.isArray(data) || !Array.isArray(data[1])) return null;
    const planId = data[0];
    const windows = data[1];

    // Parse windows: each entry is [remaining, percent, windowType, [[resetSec, resetNano]]].
    // NOTE: w[0] is the REMAINING quota (counts DOWN as used), NOT consumption — proven by a
    // before/after capture. full_quota = remaining/(1-percent) is the tier constant.
    let h5 = null, d7 = null, resetsAt5h = null, resetsAt7d = null;
    // Raw per-window signal for AE collection: remaining quota + unrounded percent consumed.
    let remaining5h = null, remaining7d = null, pct5hRaw = null, pct7dRaw = null;
    // Metered detection uses the RAW percent (before display rounding) so a consumer
    // account with usage too small to round above 0% is still recognized as metered.
    let sawRawUsage = false;
    for (const w of windows) {
      if (!Array.isArray(w)) continue;
      const remaining = w[0];
      const percent = w[1];
      const windowType = w[2];
      if (!Number.isFinite(percent)) continue;
      if (percent > 0) sawRawUsage = true;
      const remainingVal = Number.isFinite(remaining) ? remaining : null;
      const resetTs = w[3]?.[0]; // [seconds, nanos]

      if (windowType === 1) {
        // 5-hour window
        h5 = Math.round(percent * 100);
        remaining5h = remainingVal; pct5hRaw = percent;
        resetsAt5h = geminiTimestampToResetTime(resetTs);
      } else if (windowType === 2) {
        // Weekly window
        d7 = Math.round(percent * 100);
        remaining7d = remainingVal; pct7dRaw = percent;
        resetsAt7d = geminiTimestampToResetTime(resetTs);
      }
    }

  return {
    planId, h5, d7, resetsAt5h, resetsAt7d,
    remaining5h, remaining7d, pct5hRaw, pct7dRaw, sawRawUsage,
  };
}

/**
 * Parse an otAQ7b response into the policy signals.
 *
 * `otOk` is the caller's answer to "did the RPC return a well-formed (array) response", which is
 * NOT the same question as "were there any policies" — a well-formed response with NO policy means
 * Google Workspace seat, while a failed RPC means we know nothing and must fall back to planId.
 * Collapsing the two would relabel every failed fetch as a Workspace account.
 */
export function parseGeminiPolicy(otResponse, otOk) {
  const policies = otOk ? extractGeminiPolicies(otResponse, []) : [];
  // Prefer a tier-bearing policy — a v3p2_<tier>_policy OR a post-2026-08-09 alias
  // (GEMINI_POLICY_ALIAS; 🔴 note `plus_policy` is the PRO tier) — over unrecognized ones; fall back
  // to the first policy string for the raw value sent to AE. geminiPolicy stays the RAW string.
  // A policy whose tier word we KNOW (a GEMINI_POLICY_LABEL key) beats one whose word we merely
  // read off a v3p2 name: `v3p2_default_policy` yields 'default', which would otherwise win by
  // position over a later plus_policy and label a Pro account 'Default'. An unknown v3p2 word is
  // still used when nothing better exists, so a NEW tier keeps surfacing in the data.
  const knownTier = (p) => {
    const w = geminiPolicyTierWord(p);
    return w !== null && Object.prototype.hasOwnProperty.call(GEMINI_POLICY_LABEL, w);
  };
  const tierPolicy = policies.find(knownTier) || policies.find(p => geminiPolicyTierWord(p) !== null) || null;
  const geminiPolicy = tierPolicy || policies[0] || '';   // raw policy string collected into AE
  const tierWord = tierPolicy ? geminiPolicyTierWord(tierPolicy) : null;
  return { policies, tierPolicy, geminiPolicy, tierWord };
}

/**
 * Decide the plan label and metering from parsed signals alone.
 *
 * Returns { plan, noLimits, needsUltraSubTier, needsStickyMetered }. The two `needs*` flags are
 * requests, not results: they tell the caller which stored state to consult and then apply, which
 * is what keeps this function pure (see the module header on the (a)/(b) choice).
 *   needsUltraSubTier   — Ultra 5x and 20x share one policy, so only the quota ratio separates
 *                         them; the caller resolves it via geminiUltraSubTier + the remembered
 *                         sub-tier and overrides `plan` when it gets an answer.
 *   needsStickyMetered  — the planId-based Workspace guess needs the sticky-metered check before
 *                         `noLimits` can be trusted; the caller overrides `noLimits` with it.
 */
const GEMINI_WORKSPACE_LABEL = /Business|Enterprise|Work/i;
// Workspace policy names carry the word as a segment (`neon_launch_workspace_aureus_*`, #3006).
export const GEMINI_WORKSPACE_POLICY = /(^|_)workspace(_|$)/;

/**
 * Plan for an account whose usage RPC was DENIED in-band (1007, #3015) — or `null` to keep the
 * failure. A plan-only snapshot is sent only for a seat shown to be Workspace: a Workspace policy
 * name, or a well-formed policy answer with no policy (the classic Workspace signal above). Anything
 * else stays a failed collection, so a denied CONSUMER account is never relabeled "Work, no limits".
 */
export function geminiUsageDeniedPlan({ policies, otOk }) {
  const workspace = policies.some((p) => GEMINI_WORKSPACE_POLICY.test(p)) || (otOk && policies.length === 0);
  if (!workspace) return null;
  return { plan: 'Work', noLimits: true, needsUltraSubTier: false, needsStickyMetered: false };
}

/**
 * The denied-usage decision WITH the remembered Workspace confirmation (#3047). Returns
 * `{ resolved, memory }`: `resolved` is the plan (as geminiUsageDeniedPlan) or `null` to keep the
 * failure; `memory` is what the caller must do to the stored confirmation ('remember' | 'forget' |
 * null). `otOk` here already means "a well-formed policy answer from THIS account" — the collector
 * drops an unverified answer before calling.
 *   Workspace shown      → Work, remember (refresh).
 *   consumer policy read → failure, forget: the seat is no longer shown to be Workspace.
 *   no usable answer     → the memory decides: Work if this account was confirmed before, else failure.
 */
/** A policy answer that names a policy and no Workspace one — a consumer seat (#3047 R1-B1). */
export function geminiPoliciesShowConsumer(policies) {
  return policies.length > 0 && !policies.some((p) => GEMINI_WORKSPACE_POLICY.test(p));
}

export function geminiUsageDeniedDecision({ policies, otOk, remembered }) {
  const shown = geminiUsageDeniedPlan({ policies, otOk });
  if (shown) return { resolved: shown, memory: 'remember' };
  if (otOk && geminiPoliciesShowConsumer(policies)) return { resolved: null, memory: 'forget' };
  return { resolved: remembered ? geminiUsageDeniedPlan({ policies: [], otOk: true }) : null, memory: null };
}

export function resolveGeminiPlan({ policies, tierWord, planId, otOk, quotaTier = null }) {
  if (policies.length > 0) {
    // A policy is present → metered consumer account (NEVER Workspace, even if the tier
    // word is unrecognized). Label from the tier word (unknown → title-cased so it surfaces in
    // data); if a policy exists but names no recognized tier, the quota decides
    // (geminiTierFromQuota, #2706), and only without a readable quota the planId label.
    const word = tierWord || quotaTier;
    const plan = word
      ? (GEMINI_POLICY_LABEL[word] || (word.charAt(0).toUpperCase() + word.slice(1)))
      : (GEMINI_PLAN_MAP[planId] || 'Gemini');
    return { plan, noLimits: false, needsUltraSubTier: word === 'ultra', needsStickyMetered: false };
  }
  if (otOk) {
    // Well-formed otAQ7b response with NO policy → Google Workspace seat (unmetered).
    return { plan: 'Work', noLimits: true, needsUltraSubTier: false, needsStickyMetered: false };
  }
  // otAQ7b failed. The quota is a tier constant and planId is not (#2864: three 20x rows stored as
  // 'AI Plus' with the quota readable in the same response). Not for a Workspace guess: Workspace seats
  // have mixed quotas (DESIGN-gemini-policy-detection §17), so a quota cannot name them.
  const mapped = GEMINI_PLAN_MAP[planId];
  if (quotaTier && !GEMINI_WORKSPACE_LABEL.test(mapped || '')) {
    return {
      plan: GEMINI_POLICY_LABEL[quotaTier] || (quotaTier.charAt(0).toUpperCase() + quotaTier.slice(1)),
      noLimits: false,
      needsUltraSubTier: quotaTier === 'ultra',
      needsStickyMetered: false,
    };
  }
  // No readable quota, or a Workspace guess → the (unreliable) planId map. `noLimits` here is PROVISIONAL:
  // the sticky-metered guard the caller runs next is what settles it, by treating the account as
  // metered the moment we ever see real (>0) usage and remembering that, so a later 0% window
  // doesn't re-hide a consumer account. Genuine Workspace seats stay pinned at 0%, never get
  // marked, and keep noLimits.
  const plan = mapped || `Plan ${planId}`;
  const planBasedNoLimits = GEMINI_WORKSPACE_LABEL.test(plan);
  return { plan, noLimits: planBasedNoLimits, needsUltraSubTier: false, needsStickyMetered: planBasedNoLimits };
}
