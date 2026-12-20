// Gemini plan vocabulary — the ONE definition shared by the extension and the Worker.
//
// 🔴 ZERO IMPORTS, NO chrome.*, NO GLOBALS. The Worker imports this file directly
// (worker/src/services/snapshot-service.ts + routes/snapshots.ts, via tsconfig allowJs + wrangler's
// esbuild bundle — the same way services/widget-forecast.ts imports ui/prediction-core.js), so the
// policy→tier table exists exactly once. A copy in the Worker would drift the first time Google
// renames a policy again, which is precisely what happened on 2026-08-09 (see GEMINI_POLICY_ALIAS).
// test/provider-contract-guard.mjs fails if the Worker stops importing from here or grows its own
// copy of a policy string.

// Gemini plan ID mapping (from jSf9Qc response first field).
// FALLBACK ONLY: planId is unreliable (observed 2=Workspace, 4=AI Plus, null=AI Pro —
// see docs/DESIGN-gemini-policy-detection.md). The authoritative tier signal is the
// otAQ7b policy string (geminiPolicyTierWord below). This map is used only when the policy
// names no recognized tier, or when the otAQ7b policy RPC fails.
export const GEMINI_PLAN_MAP = {
  // Numeric planId (jSf9Qc response)
  1: 'Free',
  2: 'Work',       // Google Workspace seat (Google's own UI labels it "Work"; covers Business Standard/Plus/Enterprise — planId can't distinguish them)
  3: 'AI Plus',    // $7.99/mo — entry-level paid tier (post I/O 2026)
  4: 'Advanced',   // Legacy name, but ≡ AI Plus by capacity: every classifiable 'Advanced' row in AE (92 days to 2026-09-30) has the AI Plus quota 24,192 — multiplier/key/price twins treat it as AI Plus
  5: 'AI Pro',     // $19.99/mo — full Gemini 3.1 Pro, 1M context
  6: 'AI Ultra',   // $99.99/mo — 5x Pro usage, developer tier
  // String variants (planId may arrive as string from some API paths)
  '1': 'Free',
  '2': 'Work',
  '3': 'AI Plus',
  '4': 'Advanced',
  '5': 'AI Pro',
  '6': 'AI Ultra',
  // Policy/label names (otAQ7b or alternative response formats)
  'Free': 'Free',
  'Plus': 'AI Pro',
  'Advanced': 'Advanced',
  'Business': 'Work',
  'Ultra': 'AI Ultra',
};

// Tier word → plan label. Unknown tier words fall back to a title-cased label (in
// resolveGeminiPlan) so a NEW tier surfaces in the data without a code change. Workspace seats
// return NO policy (empty) and are labeled 'Work'. See docs/DESIGN-gemini-policy-detection.md.
export const GEMINI_POLICY_LABEL = {
  free: 'Free',
  basic: 'Free',   // Free/entry tier — confirmed 2026-07-09 (known free acct: planId=1, v3p2_basic_policy). Maps to Free so planMultiplier() = 0.25x (was 1x via title-case fallback).
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  business: 'Work',
};

// The original policy shape: "v3p2_<tier>_policy", the tier word read straight off the name.
const GEMINI_V3P2_POLICY_RE = /v3p2_(\w+)_policy/;

// Policy strings Google switched to on 2026-08-09 22:31 UTC, when it dropped the "v3p2_<tier>_"
// shape. Exact string → tier word. Derived from AE claude_gemini_signals (92 days): the 7-day FULL
// quota (remaining / (1 - percent)) is a per-tier constant, and each new name reproduces exactly
// one old tier's constant:
//
//   old name            new name(s)                              full 7d quota   tier
//   v3p2_basic_policy   basic_policy, brownfield_basic_policy    12,096          basic (Free)
//   v3p2_plus_policy    brownfield_paid_policy                   24,192          plus  (AI Plus)
//   v3p2_pro_policy     plus_policy                              48,384          pro   (AI Pro)
//   v3p2_ultra_policy   neon_policy                              241,920 / 967,680  ultra (5x / 20x)
//
// 🔴🔴 THE NAME `plus_policy` IS THE **PRO** TIER, NOT AI PLUS. Its quota is 48,384 — the Pro
// constant, 2x the AI Plus constant (24,192, which is what brownfield_paid_policy carries). Do not
// "fix" this to plus: it would score every AI Pro account at the 0.5x AI Plus multiplier.
// 🪤 Transitional exception, and why it does not change the mapping: from 2026-08-09 to 08-14
// plus_policy ALSO carried some AI Plus accounts (quota 24,192). Since 2026-08-14 every plus_policy
// row is 48,384 (Pro), so 'pro' is correct for current data; only that 5-day window is mixed.
//
// Deliberately NOT mapped (ambiguous or too few samples): lite_two_thinking_levels_policy and
// lite_three_thinking_levels_policy (their quota mixes the Free and Plus constants),
// brownfield_default_policy, default_policy. They keep the planId fallback until the data says
// which tier they are — a wrong entry here is worse than none, because it overrides planId.
//
// SECOND RENAME, 2026-10-09 (#2706). From 2026-10-10 00:53 UTC no pre-October name arrives; Google
// moved to `launch_chat_<x>_policy` (10-09 17:13 ~ 10-13 16:04 UTC) and then `launch_<x>_policy` /
// `launch_ultra_mode_<x>_policy` (10-13 15:52 UTC ~). Mapped by the same full-7d-quota constant
// (AE, 25 days; every name sits on exactly one constant):
//   12,096  basic  launch_chat_free, launch_free, launch_free_server_only (8 of ~54k rows at 24,192)
//   24,192  plus   launch_chat_plus, launch_plus
//   48,384  pro    launch_chat_pro, launch_pro, launch_ultra_mode_pro
//   241,920 ultra  launch_chat_neon, launch_ultra_mode_neon   (5x)
//   967,680 ultra  launch_chat_ultra, launch_ultra_mode_ultra (20x — the sub-tier comes from quota)
// 🔴 `launch_ultra_mode_pro_policy` IS AI PRO (48,384), not Ultra: the "ultra_mode" in these names
// is a model-picker mode, not the seat. Never read a tier off a launch_* name.
// THIRD NAME, 2026-10-28 21:11 UTC (#2732): `launch_ultra_mode_no_deepthink_policy` replaced both Ultra
// names (neon/ultra stop the same day) and carries BOTH Ultra constants, 241,920 and 967,680 — so it is
// 'ultra' and the 5x/20x sub-tier comes from quota as before. Found by the daily AE watch
// (worker/src/services/gemini-signal-watch.ts), which alarms on any name not in this table.
// FOURTH NAME, 2026-11-10 (daily watch): `carbon_multi_ultra_<x>_policy`. AE 48h, each on one constant:
//   24,192 plus · 48,384 pro · 241,920 neon→ultra (5x) · 967,680 ultra→ultra (20x).
// 🔴 Again `carbon_multi_ultra_pro_policy` IS AI PRO and `_plus_` IS AI PLUS — "multi_ultra" is not the seat.
// FIFTH NAME, 2026-11-18 (daily watch, AE 30 days): `neon_*` and `brownfield_lite_*`, each on one constant:
//   12,096 basic  brownfield_lite_launch_free · 24,192 plus  brownfield_lite_carbon_multi_ultra_plus
//   48,384 pro    neon_pro, neon_launch_pro, neon_launch_pro_u18
//   241,920 / 967,680 ultra  neon_launch_ultra, neon_launch_ultra_mode_quota_ultra (5x and 20x on one name)
// 🔴 The "neon" prefix is NOT the Ultra seat any more (old `neon_policy` was): `neon_pro_policy` is AI PRO.
// Left unmapped on purpose (see GEMINI_POLICY_UNMAPPED): `*_signed_out_policy` (mixes 12k/24k/48k) and the
// Workspace `neon_launch_workspace_aureus_*` names (custom domains, a handful of accounts, and
// `aureus_pro_o18` sits on the FREE constant 12,096 while `aureus_tier1_o18` sits on Pro 48,384 — the
// name does not say the seat). They are labelled by quota (#2708) until the data settles.
// SIXTH NAME, 2026-12-18 (daily watch, AE 72h): the same names with a `_helium` suffix, plus
// `u18_gluon_u18` teen variants. Each sits on one tier's pair of constants (full 7d quota, and the
// second baseline Google added in December — 4,800 / 9,600 / 19,200, see #3722):
//   12,096 / 4,800   basic  launch_free_helium, brownfield_lite_launch_free_u18_gluon_u18(_helium)
//   24,192 / 9,600   plus   carbon_multi_ultra_plus_helium
//   48,384 / 19,200  pro    neon_launch_pro_frontend_helium
//   241,920          ultra  neon_launch_ultra_mode_quota_neon_helium (5x)
//   967,680          ultra  neon_launch_ultra_mode_quota_ultra_helium (20x)
// The Workspace `neon_launch_workspace_aureus_*` names (helium or not) carry no quota at all — every
// row is a usage-hidden (1007) plan-only snapshot — so they stay unmapped like their predecessors.
// 2026-12-20 (daily watch): more Workspace seat words on the same family — `pro_u18`, `ultra_o18`,
// `premium_o18`, bare `pro` (helium or not). AE 7d: 0 rows with a quota, every row labelled Work, so
// they join the unmapped list too (the watch only needs to stop alarming; Workspace is read by regex).
export const GEMINI_POLICY_ALIAS = {
  basic_policy: 'basic',
  brownfield_basic_policy: 'basic',
  brownfield_paid_policy: 'plus',
  plus_policy: 'pro',     // 🔴 NOT plus — see above.
  neon_policy: 'ultra',
  launch_chat_free_policy: 'basic',
  launch_free_policy: 'basic',
  launch_free_server_only_policy: 'basic',
  launch_chat_plus_policy: 'plus',
  launch_plus_policy: 'plus',
  launch_chat_pro_policy: 'pro',
  launch_pro_policy: 'pro',
  launch_ultra_mode_pro_policy: 'pro',     // 🔴 Pro — see above.
  launch_chat_neon_policy: 'ultra',
  launch_ultra_mode_neon_policy: 'ultra',
  launch_chat_ultra_policy: 'ultra',
  launch_ultra_mode_ultra_policy: 'ultra',
  launch_ultra_mode_no_deepthink_policy: 'ultra',
  carbon_multi_ultra_plus_policy: 'plus',
  carbon_multi_ultra_pro_policy: 'pro',     // 🔴 Pro — see above.
  carbon_multi_ultra_neon_policy: 'ultra',
  carbon_multi_ultra_ultra_policy: 'ultra',
  brownfield_lite_launch_free_policy: 'basic',
  brownfield_lite_carbon_multi_ultra_plus_policy: 'plus',
  neon_pro_policy: 'pro',     // 🔴 Pro, not Ultra — see above.
  neon_launch_pro_policy: 'pro',
  neon_launch_pro_u18_policy: 'pro',
  neon_launch_ultra_policy: 'ultra',
  neon_launch_ultra_mode_quota_ultra_policy: 'ultra',
  launch_free_helium_policy: 'basic',
  brownfield_lite_launch_free_u18_gluon_u18_policy: 'basic',
  brownfield_lite_launch_free_u18_gluon_u18_helium_policy: 'basic',
  carbon_multi_ultra_plus_helium_policy: 'plus',
  neon_launch_pro_frontend_helium_policy: 'pro',
  neon_launch_ultra_mode_quota_neon_helium_policy: 'ultra',
  neon_launch_ultra_mode_quota_ultra_helium_policy: 'ultra',
  // 2026-12-20 (#4065): teen (u18) Pro seats — every AE row in 21 days on the Pro 48,384 constant,
  // "ultra_mode_quota" in the name notwithstanding (the same trap as launch_ultra_mode_pro).
  neon_launch_ultra_mode_quota_pro_u18_policy: 'pro',
  neon_u18_launch_ultra_mode_quota_pro_u18_gluon_u18_policy: 'pro',
  neon_u18_launch_ultra_mode_quota_pro_u18_gluon_u18_helium_policy: 'pro',
};

// Policy strings seen in AE and deliberately left unmapped (see above: ambiguous quota or too few
// samples). The daily watch skips them; every OTHER unrecognized name alarms as a probable rename.
export const GEMINI_POLICY_UNMAPPED = [
  'lite_two_thinking_levels_policy',
  'lite_three_thinking_levels_policy',
  'brownfield_default_policy',
  'default_policy',
  'carbon_multi_ultra_signed_out_policy',
  'neon_launch_signed_out_policy',
  'neon_launch_workspace_aureus_pro_o18_policy',
  'neon_launch_workspace_aureus_tier1_o18_policy',
  'neon_launch_workspace_aureus_pro_o18_helium_policy',
  'neon_launch_workspace_aureus_tier1_o18_helium_policy',
  'neon_launch_workspace_aureus_pro_policy',
  'neon_launch_workspace_aureus_pro_u18_helium_policy',
  'neon_launch_workspace_aureus_premium_o18_policy',
  'neon_launch_workspace_aureus_premium_o18_helium_policy',
  'neon_launch_workspace_aureus_ultra_o18_policy',
  'neon_launch_workspace_aureus_ultra_o18_helium_policy',
];

/**
 * The tier word a single policy string names, or null when it names none we recognize.
 * The exact alias table wins over the v3p2 pattern (an alias is a verified fact about one string;
 * the pattern reads the word out of the name, and the rename proved names can lie).
 *
 * @param {unknown} policy
 * @returns {string | null}
 */
export function geminiPolicyTierWord(policy) {
  if (typeof policy !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(GEMINI_POLICY_ALIAS, policy)) return GEMINI_POLICY_ALIAS[policy];
  const m = policy.match(GEMINI_V3P2_POLICY_RE);
  return m ? m[1] : null;
}

// The ONLY relabels the server performs: tier → the planId-fallback labels it replaces. Each pair is
// SAME-CAPACITY — the old and new label share one canonicalPlanKey and one multiplier in every twin
// (worker usage-calculator.ts, site chart-utils.js, ext ui/util.js; pinned by
// test/plan-mult-twins-guard.mjs [9]) — so the relabel changes what is SHOWN and priced, never what
// is counted. That is the whole safety argument, and it is why the table is this short:
//   pro  ← 'Work'     : gemini-pro2 = gemini-pro2, 1x = 1x (planId 2 fallback on plus_policy accounts)
//   plus ← 'Advanced' : gemini-plus = gemini-plus, 0.5x = 0.5x ('Advanced' ≡ AI Plus by quota)
// 🔴 Anything that would change the multiplier is deliberately NOT here — e.g. 'Work' + basic_policy
// → 'Free' (~29 gmail users, 1x vs 0.25x). Flipping a label across capacities at ingest makes the
// daily recalc treat it as a real plan change: earlier same-day snapshots scored at the old
// multiplier get re-expressed in the new one (a 1x→0.25x flip turns an 80% peak into 320%) and the
// transition delta is zeroed (Codex 1R, 2026-09-30). 'Work' also cannot be aliased to Free because
// real Workspace seats use it. Those accounts are relabelled by the extension itself once updated.
// Ultra is never touched: the 5x/20x sub-tier is only resolvable client-side.
export const GEMINI_INGEST_RELABELS = {
  pro: ['Work'],
  plus: ['Advanced'],
};

/**
 * Ingest-time correction for extensions that predate GEMINI_POLICY_ALIAS (≤ 1.48.0).
 *
 * Those clients see a renamed policy, find no v3p2 tier word, and label the account from the
 * unreliable planId — so an AI Pro account (plus_policy) arrives as 'Work' and an AI Plus account
 * (brownfield_paid_policy) as 'Advanced'. The raw policy rides the same payload (`gemini_policy`),
 * so the server can re-derive the tier from the SAME table the current extension uses.
 *
 * Returns the plan label to store: unchanged unless the policy names a tier in
 * GEMINI_INGEST_RELABELS and the incoming (trimmed) label is one that tier replaces. Every such
 * pair is same-capacity (see above), so this never moves a multiplier. For a current extension the
 * label is already the tier label → no-op; idempotent, safe on both producer and consumer side.
 * Pure: no I/O. Hot-path safe.
 *
 * @param {{ provider?: string | null, plan?: string | null, gemini_policy?: string | null }} payload
 * @returns {string | null | undefined}
 */
export function correctGeminiIngestPlan({ provider, plan, gemini_policy }) {
  if (provider !== 'gemini' || typeof plan !== 'string' || !gemini_policy) return plan;
  const tier = geminiPolicyTierWord(gemini_policy);
  const replaces = tier && Object.prototype.hasOwnProperty.call(GEMINI_INGEST_RELABELS, tier)
    ? GEMINI_INGEST_RELABELS[tier] : null;
  if (!replaces || !replaces.includes(plan.trim())) return plan;
  return GEMINI_POLICY_LABEL[tier];
}
