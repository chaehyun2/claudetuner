// Provider schema-drift observation — pure. No chrome.*, no fetch, no Date.now().
//
// WHY (#1322). When a provider changes its API shape, our only current detection path is a user
// inquiry. The obvious alternative — "spot it in the ingest payload we already receive" — does not
// work, because the information is destroyed BEFORE it reaches the server:
//
//   • additional_rate_limits is truncated to 5 while still on the client
//     (bg/parse-chatgpt.js MAX_ADDITIONAL_LIMITS, applied in parseAdditionalLimits)
//   • the observation rider carries a count + names summary, never the response
//   • 🔴 Gemini returns EARLY when the response shape is unreadable (bg/collect-gemini.js), so the
//     broken case disappears from the successful-ingest population entirely — the observation goes
//     blank at exactly the moment we most want it
//
// So this module summarises the response BEFORE any of that, in a form that is cheap to send and
// impossible to reconstruct a user's data from.
//
// 🔴 THIS FILE MUST STAY IMPORTABLE UNDER PLAIN NODE, and it imports NOTHING. That is what lets
// test/provider-contract-guard.mjs drive these functions from case files — the observation gets the
// same fixture treatment as the parsers it watches.
//
// 🔴 IT IS A SHAPE SUMMARY, NOT A RESPONSE DUMP. Nothing here may carry a value out of the
// response. Sizes, types, and the NAMES OF SCHEMA FIELDS only — never a field's contents, never a
// cookie or Authorization header (those are not in scope here and must never be added).

// ── Key filtering ────────────────────────────────────────────────────────────────────────────
//
// 🔴 THE REASON THIS IS AN ALLOWLIST AND NOT A DENYLIST. ChatGPT's accounts/check keys its
// `accounts` map BY ACCOUNT UUID (see parseAccountsRoster, which does
// `Object.keys(accounts).filter(k => k !== 'default')`). So "collect the keys we do not read" is
// one wrong turn away from shipping account UUIDs into an observation store — a user-data leak AND
// a cardinality explosion, in a place that is hard to walk back.
//
// Restricting to the TOP LEVEL happens to be safe today, but "it is top level so it is safe" is a
// property of the current response, not of this code. It would silently stop being true the first
// time someone descends one level. So the shape of the key is checked too, and a key has to look
// like a SCHEMA FIELD NAME to survive: a letter, then letters/digits/underscores, at most 40 chars.
// A UUID (`-`), an email (`@`), a `user-…` id (`-`) and a bare number all fail that on their own.
const SCHEMA_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
// …and the two shapes that would slip through the rule above: a dashless hex id, and anything
// carrying a long digit run (numeric ids, epoch stamps).
const ID_SHAPED_RE = /^[0-9a-fA-F]{16,}$|\d{8,}/;

// 🔴 SHAPE ALONE CANNOT PROVE A KEY IS NOT AN IDENTIFIER, and pretending otherwise is the trap.
// Codex got all three of these past the rules above:
//     user_alice                              a username, indistinguishable from a field name
//     aaaaaaaa_bbbb_cccc_dddd_eeeeeeeeeeee    a UUID with underscores instead of dashes
//     clz9x8y7w6v5u4t3s2r1q0p9o               a cuid
// No code path reaches such a key today (the walk is depth-1 and no top-level response key is
// user-keyed), so this is not evidence of a live leak — it is proof that the filter is a heuristic
// and must be treated as one.
//
// So the rules below are tightened toward SCHEMA FIELD NAMES SPECIFICALLY rather than toward
// "not obviously an id", and anything that fails is still COUNTED. That keeps the signal this
// observation exists for — "something new appeared" — while only the NAME depends on the key
// looking unambiguously like schema. A withheld count is a weaker signal than a name; silently
// dropping the key would be no signal at all.
// 🔴 THE RESIDUAL IS CLOSED ON THE READER SIDE, NOT HERE (agreed 2026-09-08).
// `user_alice` passes every rule below and always will — nothing about its shape distinguishes it
// from `user_agent` or `user_email`. The mitigation is a QUERY rule, recorded here because a rule
// that lives only in the consumer's notes is one refactor away from being lost:
//
//     An unknown key name counts as a schema signal ONLY when it appears on >= 2 DISTINCT accounts.
//
// A schema change shows up across the fleet; a user's own name appears on exactly one account. So
// even if one leaked, it cannot become a signal. The account hash is already blob8, so the query
// can express this without any new field from us.
const MAX_SCHEMA_KEY_LEN = 32;
const MAX_SCHEMA_SEGMENTS = 4;
const MAX_SEGMENT_LEN = 14;
// A segment with no vowel and real length is base62/hex-ish, not a word: `clz9x8y7w6v5u4t3s2r1`.
const VOWELLESS_RE = /^[^aeiouAEIOU]{8,}$/;

/** @returns {boolean} true when a key is safe to report as a schema field NAME. */
export function isSchemaFieldName(key) {
  if (typeof key !== 'string') return false;
  if (!SCHEMA_KEY_RE.test(key) || ID_SHAPED_RE.test(key)) return false;
  if (key.length > MAX_SCHEMA_KEY_LEN) return false;
  const segs = key.split('_');
  if (segs.length > MAX_SCHEMA_SEGMENTS) return false;
  return segs.every((seg) => seg.length <= MAX_SEGMENT_LEN && !VOWELLESS_RE.test(seg));
}

/**
 * Top-level keys of `obj` that `known` does not list — the "provider added a field" signal.
 *
 * 🔴 DEPTH 1, HARD. It never recurses, and it must never be made to: one level down in
 * accounts/check is a map keyed by account UUID. Do not "improve" this by walking the tree, and do
 * not descend into a map whose keys are identifiers under any circumstances.
 *
 * Bounded to `max` names so a provider cannot grow the payload, sorted so the same set is one
 * group in the query regardless of the order it arrived in.
 */
// Names per row; the worker restates the same cap (DRIFT_UNKNOWN_KEYS_MAX in services/ae/drift.ts).
const DRIFT_UNKNOWN_KEYS_MAX = 5;

export function unknownTopLevelKeys(obj, known, max = DRIFT_UNKNOWN_KEYS_MAX) {
  return unknownTopLevelKeyReport(obj, known, max).names;
}

/**
 * The same walk, reporting what was WITHHELD as well as what is named.
 *
 * 🔴 `withheld` is the honest half. A key that does not look unambiguously like a schema field is
 * not reported by name — but the fact that an unrecognised key APPEARED is still the signal this
 * observation exists for, and dropping it silently would turn a heuristic's caution into blindness.
 * A count says "something new is there, we would not name it"; the next step is a human looking.
 */
export function unknownTopLevelKeyReport(obj, known, max = DRIFT_UNKNOWN_KEYS_MAX) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { names: [], withheld: 0 };
  const knownSet = new Set(known);
  const unknown = Object.keys(obj).filter((k) => !knownSet.has(k));
  const names = unknown.filter(isSchemaFieldName).sort().slice(0, max);
  // 🔴 EVERYTHING UNKNOWN THAT WE DID NOT NAME, which includes the ones the CAP dropped.
  //
  // This used to count only the name-filter's rejects, so a response with 14 unknown keys reported
  // 5 names and `withheld: 0` — and `0` reads as "nothing was hidden". Measured on the live Claude
  // usage response (2026-09-10): exactly that, on every plan. The five names that fit are the
  // alphabetically first, and because the cut is alphabetical it is not even a random sample —
  // `nimbus_quill` (a usage window object with the same shape as `five_hour`) and `spend` sat
  // permanently on the wrong side of it while five all-null codenames were reported instead.
  //
  // The cap itself stays: bounding the payload is what stops a provider growing it without limit.
  // What was wrong is that the loss was invisible. A count cannot say WHICH key was dropped, but
  // "5 named, 9 withheld" tells the reader the names are a sample rather than the set — and that
  // is the difference between a lead and a false all-clear.
  return { names, withheld: unknown.length - names.length };
}

// ── Shape signature ──────────────────────────────────────────────────────────────────────────

/**
 * One character per value, so a fixed key list becomes a fixed-length string.
 *
 * 🔴 THE ALPHABET IS A CROSS-COMPONENT CONTRACT. AGREED 2026-09-08, DO NOT CHANGE UNILATERALLY:
 *
 *     s string · n number · b bool · a array · o object · 0 null · - absent · ? anything else
 *
 * 🪤 The producer (this file) and the consumer (the worker's AE writer/queries) were drafted
 * independently and picked CONFLICTING letters: one had `n`=null and `d`=number, the other
 * `n`=number and `0`=null. Both are "one char per key", both look right in isolation, and the same
 * stored string reads as a different response shape depending on which side you ask. Nothing would
 * have thrown — the drift signal would just have been wrong, in a store that cannot be rewritten.
 * A shared alphabet is the whole value of the signature; changing a letter on one side only is
 * indistinguishable from the provider changing its schema.
 *
 * 🔴 `-` (absent) and `0` (null) are DIFFERENT characters, for the same reason parseReachedType has
 * three states: "the provider stopped sending this field" and "the provider sent it as null" are
 * different events, and a drift signal that cannot tell them apart cannot say what changed.
 *
 * `?` is the escape hatch for a type nobody anticipated. Without it a new type collapses into some
 * existing letter and the change reads as "no change".
 */
export function typeChar(value, present) {
  if (!present) return '-';
  if (value === null) return '0';
  if (value === undefined) return '-';
  if (Array.isArray(value)) return 'a';
  switch (typeof value) {
    case 'object': return 'o';
    case 'string': return 's';
    case 'number': return 'n';
    case 'boolean': return 'b';
    default: return '?';
  }
}

/**
 * Resolve a dotted path, reporting whether the leaf was actually PRESENT as an own property
 * (as opposed to reachable-but-undefined). Array indices are numeric segments.
 */
function at(root, path) {
  let node = root;
  const segs = path.split('.');
  for (let i = 0; i < segs.length; i++) {
    if (node === null || node === undefined) return { present: false, value: undefined };
    if (typeof node !== 'object') return { present: false, value: undefined };
    const seg = segs[i];
    const key = Array.isArray(node) ? Number(seg) : seg;
    const present = Array.isArray(node)
      ? Number.isInteger(key) && key >= 0 && key < node.length
      : Object.prototype.hasOwnProperty.call(node, seg);
    if (!present) return { present: false, value: undefined };
    node = node[key];
  }
  return { present: true, value: node };
}

/** @returns {string} one char per path, in the given order. Stable length = groupable in a query. */
export function shapeSig(root, paths) {
  return paths.map((p) => {
    const { present, value } = at(root, p);
    return typeChar(value, present);
  }).join('');
}

// ── Per-provider shape summaries ─────────────────────────────────────────────────────────────
//
// 🔴 THE PATH LISTS MIRROR WHAT THE PARSERS READ, and they live here rather than beside each
// parser so that bg/parse-*.js keeps importing nothing but ./api.js (the contract runner's section
// [5] asserts exactly that, and it is what keeps those modules loadable under Node). The coupling
// is real: if a parser starts reading a new field and this list is not updated, the new field shows
// up as an "unknown key" instead of a tracked one — noisy, but not silent, which is the failure
// direction to prefer.

// 🔴 KEYSET IDS ARE APPEND-ONLY-BY-NEW-ID, NOT APPEND-ONLY-IN-PLACE.
//
// A signature is POSITIONAL: the third character means "rate_limit.secondary_window" only because
// that path is third in the list. Add a watched path and every signature already stored changes
// meaning — silently, retroactively, and in a store that cannot be rewritten. Yesterday's `oo0ao0ss`
// and today's are then different shapes wearing the same string.
//
// So the id travels WITH the signature, and changing a list means MINTING A NEW ID (cg1 → cg2),
// never editing an existing one. The old id keeps describing the old history correctly and the
// consumer can group by (keyset, sig) without straddling a redefinition.
//
// test/fixtures/provider/obs-keysets.json pins these lists exactly, so editing one in place fails
// the contract and the failure names this rule. That guard is the enforcement — the comment alone
// would not survive a hurried edit.
//
// 🔴 `source` distinguishes ENDPOINTS, not providers: ChatGPT alone answers on /wham/usage and on
// accounts/check, and their signatures share nothing. Grouping by provider would mix them into one
// meaningless population.
export const DRIFT_KEYSETS = {
  // ChatGPT /backend-api/wham/usage — read by parseAdditionalLimits/parseModelAvailability/…
  cg1: [
    'rate_limit',
    'rate_limit.primary_window',
    'rate_limit.secondary_window',
    'additional_rate_limits',
    'model_usage',
    'rate_limit_reached_type',
    'plan_type',
    'account_id',
  ],
  // Claude usage — read by parseClaudeUsageWindows/resolveScopedWeeklySlots/normalizeExtraUsage
  cl1: [
    'five_hour',
    'seven_day',
    'limits',
    'extra_usage',
    'seven_day_omelette',
    'seven_day_sonnet',
  ],
  // 🔴 cl2 = cl1 + the six keys the unknown-key cap was hiding. A NEW ID, not an edit to cl1:
  // a signature is positional, so appending to cl1 would silently redefine every cl1 row already
  // stored in a store that cannot be rewritten (test/fixtures/provider/obs-keysets.json exists to
  // fail if anyone tries). Old rows keep meaning what they meant, and a reader MUST group by
  // (keyset, sig) so it never straddles the seam.
  //
  // 🪤 That last sentence is a REQUIREMENT ON WHOEVER QUERIES THIS, not a description of something
  // the code does. There is no drift read path yet; the writer stores keyset and sig in separate
  // blobs and nothing joins them. An earlier draft of this comment said "the consumer groups by
  // (keyset, sig)" as though that were enforced — it is not, and stating an unbuilt defence as a
  // built one is how the account-blob rule went unnoticed in #1358.
  //
  // WHY THESE SIX. Claude stopped sending Free-plan accounts a `five_hour`/`seven_day` value on
  // 2026-08-21 17:00 UTC — the keys arrive as explicit `null` and `limits` as `[]` (821 weekly
  // active users, inquiry #198). Answering "is the usage available anywhere else in this response"
  // needs the rest of the payload watched, and these are the ones carrying data on a paid account:
  //   nimbus_quill        — {utilization, resets_at, limit_dollars, used_dollars, …}, i.e. the
  //                         SAME shape as five_hour. Live value observed on Max 20x.
  //   spend               — {used, limit, percent, severity, enabled, cap, …}
  //   seven_day_opus / _cowork / _oauth_apps / _breakdown — the window family
  // 🪤 Watching a key is NOT reading it: nothing here is parsed into a snapshot. This says only
  // "tell us its type", which is what the question needs and all it is entitled to.
  cl2: [
    'five_hour',
    'seven_day',
    'limits',
    'extra_usage',
    'seven_day_omelette',
    'seven_day_sonnet',
    'nimbus_quill',
    'spend',
    'seven_day_opus',
    'seven_day_cowork',
    'seven_day_oauth_apps',
    'seven_day_breakdown',
  ],
  // Gemini jSf9Qc — positional: [planId, [[remaining, percent, windowType, [[sec, nanos]]], …]]
  gm1: ['0', '1', '1.0', '1.0.1', '1.0.3'],
};

// 🔴 EVERY FIELD ANY OF OUR CODE READS, not just the ones whose TYPE we watch.
//
// `known` answers "do we recognise this field", which is a different question from the keyset
// paths above ("whose type do we track"). Conflating them broke the signal: `email` and `user_id`
// are read by collect-chatgpt.js but were absent here, so EVERY ChatGPT rider reported them as
// newly-appeared fields. A constant entry in `unknown_keys` does not make the signal noisy — it
// makes it USELESS, because "a new key appeared" is then always true and a real addition is
// indistinguishable from the permanent floor.
//
// 🪤 Include a field even when it is only read as a FALLBACK (`usage.account_id || usage.user_id`).
// The question is "do we know about it", not "do we depend on it".
//
// test/provider-contract-guard.mjs section [6] derives the read set from the source and fails if
// this list does not cover it — the two were hand-maintained copies, which is exactly how they
// drifted apart in the first place.
export const CHATGPT_USAGE_KNOWN = [
  'rate_limit', 'additional_rate_limits', 'model_usage', 'rate_limit_reached_type',
  'plan_type', 'account_id',
  'email', 'user_id',
  // Top-level /wham/usage fields that arrive on every account but that nothing parses yet
  // (docs/CHATGPT-USAGE-SEMANTICS.md). Unlisted, these five were EXACTLY the 5-name cap, so a
  // genuinely new key could never be named — the permanent-floor failure described above.
  // `rate_limit_reset_credits` is the reset-pass summary (#2092). Naming a field here does not
  // touch the cg1 signature (that is DRIFT_KEYSETS), so no new keyset id is needed.
  'rate_limit_reset_credits', 'credits', 'spend_control', 'promo', 'code_review_rate_limit',
];
export const CLAUDE_USAGE_KNOWN = [
  'five_hour', 'seven_day', 'limits', 'extra_usage', 'seven_day_omelette', 'seven_day_sonnet',
  // Watched by cl2 but not parsed. `known` answers "do we recognise this field", which is exactly
  // what watching its type makes true — and leaving them out would keep them in `unknown_keys`
  // forever, which is the permanent-floor failure the comment above describes: when "a new key
  // appeared" is always true, a real addition is indistinguishable from the floor.
  'nimbus_quill', 'spend', 'seven_day_opus', 'seven_day_cowork', 'seven_day_oauth_apps',
  'seven_day_breakdown',
  // Reset-pass block, sent when the collector asks `/usage?cedar_ember=1` (#2092). Known, not
  // watched: adding a name here leaves the cl2 signature unchanged, so no new keyset id.
  'cedar_ember',
  // Claude Duet credit block (#3533), parsed by parseClaudeDuetCredit for the in-page Duet card only.
  // Known, not watched: no new keyset id.
  'maple_sundial',
];

/**
 * @returns {{keyset: string, source: string, sig: string, unknownKeys: string[],
 *            rawBuckets: number, rawModels: number}}
 * 🔴 `rawBuckets`/`rawModels` are counted BEFORE the 5-item cap the parsers apply, which is the
 * whole point: the capped list cannot answer "did the provider start sending more".
 */
export function chatgptUsageShape(usage) {
  const arr = usage && usage.additional_rate_limits;
  const mu = usage && usage.model_usage;
  return {
    keyset: 'cg1',
    source: 'wham_usage',
    sig: shapeSig(usage, DRIFT_KEYSETS.cg1),
    unknownKeys: unknownTopLevelKeyReport(usage, CHATGPT_USAGE_KNOWN).names,
    unknownWithheld: unknownTopLevelKeyReport(usage, CHATGPT_USAGE_KNOWN).withheld,
    rawBuckets: Array.isArray(arr) ? arr.length : -1,
    rawModels: mu && typeof mu === 'object' && !Array.isArray(mu) ? Object.keys(mu).length : -1,
  };
}

// Window types parseGeminiWindows reads (1 = 5-hour, 2 = weekly). Any other type is dropped by the
// parser without a trace, so the shape reports it instead.
const GEMINI_KNOWN_WINDOW_TYPES = new Set([1, 2]);
const GEMINI_WINDOW_TYPE_MAX = 99;   // a bigger or non-integer type is reported as `_other`

/**
 * Window types the parser does not read, as schema-style names for the `unknownKeys` slot.
 *
 * WHY (#3342). Some jSf9Qc answers carry a third window (rawBuckets = 3 on ~1,600 accounts since
 * 2026-11-09, every plan) and parseGeminiWindows skips it silently. Without this nobody can tell
 * what the type is or whether usage lands there — e.g. an AI Ultra user whose two read windows
 * stay full all week. `window_type_<n>` = present, `window_type_<n>_used` = its percent > 0.
 * Only the type number and a used flag leave the browser: no amounts, no reset times.
 */
function geminiUnknownWindowNames(windows) {
  if (!Array.isArray(windows)) return [];
  const names = new Set();
  for (const w of windows) {
    if (!Array.isArray(w)) continue;
    const t = w[2];
    if (GEMINI_KNOWN_WINDOW_TYPES.has(t)) continue;
    const name = Number.isInteger(t) && t >= 0 && t <= GEMINI_WINDOW_TYPE_MAX ? `window_type_${t}` : 'window_type_other';
    names.add(name);
    if (Number.isFinite(w[1]) && w[1] > 0) names.add(`${name}_used`);
  }
  return [...names].sort();
}

/** Gemini jSf9Qc. Positional, so there are no object keys that could carry an identifier. */
export function geminiUsageShape(data) {
  const windows = Array.isArray(data) ? data[1] : null;
  const unknownWindows = geminiUnknownWindowNames(windows);
  const reported = unknownWindows.slice(0, DRIFT_UNKNOWN_KEYS_MAX);
  return {
    keyset: 'gm1',
    source: 'jSf9Qc',
    sig: shapeSig(data, DRIFT_KEYSETS.gm1),
    // No field names in an array response; the slot carries window types the parser skips instead.
    unknownKeys: reported,
    unknownWithheld: unknownWindows.length - reported.length,
    rawBuckets: Array.isArray(windows) ? windows.length : -1,
    rawModels: -1,
  };
}

/** Claude usage. */
export function claudeUsageShape(usageData) {
  const limits = usageData && usageData.limits;
  return {
    keyset: 'cl2',
    source: 'claude_usage',
    sig: shapeSig(usageData, DRIFT_KEYSETS.cl2),
    unknownKeys: unknownTopLevelKeyReport(usageData, CLAUDE_USAGE_KNOWN).names,
    unknownWithheld: unknownTopLevelKeyReport(usageData, CLAUDE_USAGE_KNOWN).withheld,
    rawBuckets: Array.isArray(limits) ? limits.length : -1,
    rawModels: -1,
  };
}

// ── Claude org capability NAMES (#2054 item 2) ───────────────────────────────────────────────
//
// WHY. Until vendor-ai v0.43.0 `claudeOrgPlan` decided a claude.ai org's plan by SUBSTRINGS of its
// `capabilities` names (`max`, `pro`, `raven`, `team`, `enterprise`, `free`): the day claude.ai gave
// Free orgs a capability like `projects`, the collector AND the cross-check would both read Pro. We
// could not tell whether narrowing to exact names was safe, because the names that exist in the field
// were never collected. This reports them: NAMES only, never values. The data (#2062, 2026-10-04,
// 1,123 accounts) answered it — every observed org keeps its plan under exact names, and the substring
// already misread `nonprofit_approved`/`labs_approved` — so v0.43.0 matches `claude_pro`, `claude_max`,
// `raven`, `raven_enterprise` exactly. The report stays: now a trigger bit means "an unknown name the
// OLD rule would have followed" — the sign of a renamed tier the exact rule no longer reads.
//
// 🔴 NOT A *Shape FUNCTION, ON PURPOSE. The worker's DRIFT_SOURCE_ALLOWLIST is compared against the
// sources of every exported `*Shape` function (drift-contract-probe [4d]); this report rides its
// own wire field with its own source, which the worker allow-lists separately and only on a Claude
// carrier. Naming it `…Shape` would put the capability source on the usage-key allowlist.
//
// 🔴 A KNOWN NAME IS REPORTED AS A BIT, NOT AS A STRING. Every org carries `chat`; naming it would
// fill the 5-name budget with the permanent floor (the CLAUDE_USAGE_KNOWN lesson above) and push
// the one name we care about past the cap. A bitmask over a fixed list costs one double and says
// "this Pro org has `claude_pro`" exactly — which is the question narrowing needs answered.
//
// 🪤 RESIDUAL, STATED RATHER THAN HIDDEN (Codex 1R): `isSchemaFieldName` cannot tell `user_alice`
// from `user_agent`, so a user-ish capability name would be named. Capabilities are claude.ai's
// own feature-flag vocabulary, not user-authored text, and three things bound the case: the worker
// HASHES the account on this row (no email beside a name), names only for this source on a Claude
// carrier, and the documented reading counts a name only on ≥ 2 distinct accounts — a per-user
// string cannot become a signal. The trigger mask carries the decision even with every name withheld.
//
// 🔴 THE LIST IS POSITIONAL, SO IT IS VERSIONED LIKE A KEYSET: bit i means CLAUDE_CAPS_KEYSETS.cc1[i]
// only because it is i-th. Changing the list means minting cc2, never editing cc1
// (test/fixtures/provider/obs-claude-caps.json pins it).
export const CLAUDE_CAPS_KEYSETS = {
  // The capability names our plan rule (vendor-ai claudeOrgPlan) or its documented facts name
  // literally. Exact matches — the candidates for a narrowed rule.
  cc1: ['chat', 'claude_pro', 'claude_max', 'api', 'raven', 'raven_enterprise'],
};
export const CLAUDE_CAPS_KEYSET = 'cc1';
/** Distinct from every `*Shape` source — see above. The worker names caps only for this source. */
export const CLAUDE_CAPS_SOURCE = 'claude_org_caps';
/**
 * The substrings claudeOrgPlan tested before v0.43.0 (#2062), in its order. Bit i of `trigger_mask` = some UNKNOWN name
 * contains TRIGGERS[i]. Computed over every unknown name, INCLUDING the ones withheld from naming —
 * so "an unrecognised capability is steering the plan" survives even when we refuse to say what it
 * was called. That is the primary question of #2054 item 2, answerable without any name at all.
 */
export const CLAUDE_CAPS_TRIGGERS = ['max', 'pro', 'raven', 'team', 'enterprise', 'free'];
const CLAUDE_CAPS_NAMES_MAX = 5;

/**
 * Capability report for ONE claude.ai org (the one the snapshot is for).
 *
 * `orgPlan` is the caller's vendor-ai `claudeOrgPlan(org)` key — passed in because this file imports
 * nothing (see the header). It is the RULE's verdict on these capabilities, before the collector's
 * seat refinement, so a reader can line the names up against what the rule concluded.
 *
 * @returns {null | {keyset: string, source: string, total: number, knownMask: number,
 *   unknownNames: string[], unknownWithheld: number, triggerMask: number, orgPlan: string}}
 *   null when there is no org. `total` is -1 when `capabilities` is not an array.
 */
export function claudeCapsReport(org, orgPlan) {
  if (!org || typeof org !== 'object') return null;
  const caps = Array.isArray(org.capabilities) ? org.capabilities : null;
  const known = CLAUDE_CAPS_KEYSETS[CLAUDE_CAPS_KEYSET];
  let knownMask = 0;
  let triggerMask = 0;
  const unknown = [];
  let nonString = 0;
  for (const c of caps || []) {
    if (typeof c !== 'string') { nonString++; continue; }
    const i = known.indexOf(c);
    if (i >= 0) { knownMask |= (1 << i); continue; }
    unknown.push(c);
    const lc = c.toLowerCase();
    CLAUDE_CAPS_TRIGGERS.forEach((t, b) => { if (lc.includes(t)) triggerMask |= (1 << b); });
  }
  const distinct = [...new Set(unknown)];
  const names = distinct.filter(isSchemaFieldName).sort().slice(0, CLAUDE_CAPS_NAMES_MAX);
  return {
    keyset: CLAUDE_CAPS_KEYSET,
    source: CLAUDE_CAPS_SOURCE,
    total: caps ? caps.length : -1,
    knownMask,
    unknownNames: names,
    // Everything unknown we did not name — the name filter's rejects, the cap's overflow, and
    // non-string entries — so a short name list never reads as the whole set.
    unknownWithheld: distinct.length - names.length + nonString,
    triggerMask,
    orgPlan: typeof orgPlan === 'string' ? orgPlan : 'unknown',
  };
}

/** What makes two reports "the same observation" for the resend throttle. */
export function claudeCapsFingerprint(report) {
  if (!report) return '';
  return [report.keyset, report.total, report.knownMask, report.unknownNames.join(','),
    report.unknownWithheld, report.triggerMask, report.orgPlan].join('|');
}

/**
 * The report is a STATE, not a counter, so a skipped send loses nothing: it rides when it changed
 * or every DRIFT_TOTALS_MIN_INTERVAL_MS otherwise. Without the throttle it would add a row to every
 * Claude flush (≈ hourly per install), doubling Claude's drift volume for a value that rarely moves.
 * A stamp from the future is treated as due, for the reason driftTotalsDue gives.
 */
export function claudeCapsDue(sent, report, now) {
  if (!report) return false;
  if (!sent || typeof sent !== 'object' || typeof sent.at !== 'number' || !sent.at) return true;
  if (sent.fp !== claudeCapsFingerprint(report)) return true;
  if (sent.at > now) return true;
  return now - sent.at >= DRIFT_TOTALS_MIN_INTERVAL_MS;
}

// ── Plan, the axis the signature must be cut by ───────────────────────────────────────────────

/** No plan was available for this observation. */
export const DRIFT_PLAN_UNKNOWN = 'unknown';
/** A plan WAS present but is not a label we can put in a GROUP BY key. */
export const DRIFT_PLAN_INVALID = 'invalid';
const DRIFT_PLAN_MAX_LEN = 32;
// Existing display labels: 'Free' 'Go' 'Plus' 'Pro 5x' 'Pro 20x' 'Team' 'Business' 'Enterprise'
// 'Work' 'AI Pro' 'AI Plus' 'AI Ultra 5x' 'AI Ultra 20x' 'Advanced'. Spaces and digits are part of
// the vocabulary, so the charset has to allow them.
const DRIFT_PLAN_RE = /^[A-Za-z0-9][A-Za-z0-9 .+()-]*$/;

/**
 * The plan label this observation belongs to.
 *
 * 🔴 THE SIGNATURE IS MEANINGLESS UNCUT BY PLAN. Free and Go legitimately report a 30-DAY window
 * where Plus reports 7 days, so one provider carries several correct signatures at once. Without
 * this axis a shift in the PLAN MIX — a marketing push bringing in Free users — moves signature
 * share while the provider changed nothing, and the alarm fires on our own growth.
 *
 * 🔴 IT TAKES THE RAW SIGNAL, NOT JUST THE LABEL, AND THAT IS THE WHOLE POINT.
 *
 * The collectors' labels are built for DISPLAY, and display sensibly guesses: chatgptPlanName()
 * maps a missing `plan_type` to 'Free' (`CHATGPT_PLAN_NAMES[(code || 'free')…]`), and Gemini's
 * fallback produces the string 'Plan null'. Feeding those labels straight in was measured to put
 * every unreadable plan into the **Free** bucket — the one plan whose 30-day window is the reason
 * this cut exists. "We could not read the plan" would have been counted as evidence about Free.
 *
 * So presence and validity are judged on the SIGNAL the label was derived from, and the label is
 * only trusted once that signal is there. Each collector passes what its own label rests on; a
 * numeric signal (Gemini's planId) is stringified by the caller so this rule stays uniform.
 *
 * 🪤 The unit was correct in isolation and the COMPOSITION was not — the fourth time that gap
 * appeared in this feature. test/drift-carrier-guard.mjs drives the real collector labels through
 * this function for exactly that reason.
 *
 * Three states, for the same reason parseReachedType has three:
 *   'unknown' — no signal (a failure path, an unauthenticated cycle, a field the provider dropped)
 *   'invalid' — a signal was present but is not usable as a GROUP BY key
 *   the label  — spelled as the collectors spell it, so it joins the snapshot's own `plan` with no
 *                second mapping to keep in sync
 */
export function normalizeDriftPlan(label, raw) {
  if (raw === null || raw === undefined) return DRIFT_PLAN_UNKNOWN;
  // A non-string signal is a client bug, NOT an absence — `0` and `false` reached here as
  // `plan_type` and both used to become 'Free'.
  if (typeof raw !== 'string') return DRIFT_PLAN_INVALID;
  if (!raw.trim()) return DRIFT_PLAN_UNKNOWN;
  if (label === null || label === undefined || label === '') return DRIFT_PLAN_UNKNOWN;
  if (typeof label !== 'string') return DRIFT_PLAN_INVALID;
  const trimmed = label.trim();
  if (!trimmed) return DRIFT_PLAN_UNKNOWN;
  if (trimmed.length > DRIFT_PLAN_MAX_LEN) return DRIFT_PLAN_INVALID;
  if (!DRIFT_PLAN_RE.test(trimmed)) return DRIFT_PLAN_INVALID;
  // 🔴 A READABLE label that SPELLS a sentinel is unrepresentable, and it must not be returned as
  // a label. The reader's first cut on this field is `plan = 'unknown'` = "we could not read it",
  // so an account whose label trims to that string would be counted as a parse failure forever.
  //
  // It is reachable: the collectors capitalize their FALLBACK label, but `capitalizeFirst(' free')`
  // uppercases the leading SPACE and leaves the word lowercase — then the trim above turns
  // ' unknown' into exactly the sentinel. Found by Codex; capitalization is not a defence.
  //
  // `invalid` (not `unknown`) is the honest answer: the signal WAS readable, we simply cannot
  // encode it unambiguously — so it must not dilute the absent-signal bucket.
  //
  // Compared case-SENSITIVELY on purpose. Gemini deliberately title-cases an unrecognised tier so
  // a NEW tier surfaces in the data (parse-gemini.js), and 'Unknown' is a legitimate, unambiguous
  // label; folding it in here would delete exactly the signal that fallback exists to produce.
  if (trimmed === DRIFT_PLAN_UNKNOWN || trimmed === DRIFT_PLAN_INVALID) return DRIFT_PLAN_INVALID;
  return trimmed;
}

// ── Drift event buffer ───────────────────────────────────────────────────────────────────────
//
// 🔴 WHY A BUFFER AT ALL. A parse failure produces NO snapshot POST, so there is nothing for the
// observation to ride on — which is the structural hole #1322 names. Events are held locally and
// flushed onto requests that are ALREADY GOING OUT.
//
// 🔴 THE CARRIER INVARIANT, and it is the reason this is safe:
//
//     FIELDS ARE ADDED TO THE BODY OF REQUESTS THAT ALREADY FIRE.
//     WHICH REQUESTS FIRE, AND WHEN, IS NEVER CHANGED.
//
// The rider goes on the snapshot POST and on the heartbeat — both dual-carrier, so a Gemini
// failure still reports via a Claude success, and an install where everything fails still reports
// via the heartbeat. What must NOT happen is widening a send gate to get more coverage:
// postHeartbeat is gated on `accountCache?.email`, and installs that are silent today would then
// start heartbeating on the SHARED API KEY, enlarging the `hb_gate` shadow population that #758's
// pending HEARTBEAT_IDENTITY_ENFORCE decision rests on. collect.js says it directly — "Fixing one
// thing must not redefine the population another decision rests on". An observation that changes
// who is observed has broken the thing it was measuring.
//
// 🔴 AND WHY THEY EXPIRE. AE's writeDataPoint has NO timestamp parameter: every point is stamped
// at ingestion and cannot be backdated (worker/src/services/ae.ts header). So a drained event is
// recorded as happening NOW, whenever it was actually observed. Two consequences, both bad if
// ignored: an alarm fires today for an incident that ended days ago, and "when did the provider
// change" — the single most valuable output of drift detection — becomes unanswerable.
//
// So every event carries an AGE BUCKET computed at drain time, and anything older than the TTL is
// DISCARDED rather than sent. A stale event's information value is lower than its power to
// mislead, and a real provider change keeps producing fresh events anyway.

/** Events older than this are dropped at drain time rather than mis-stamped as current. */
export const DRIFT_EVENT_TTL_MS = 48 * 60 * 60 * 1000;
/** Distinct (provider, stage, code, sig) entries kept. Beyond this the oldest are dropped. */
export const DRIFT_BUFFER_MAX = 12;
/** Counters stop here; see noteDriftAttempt. */
export const DRIFT_COUNTER_MAX = 9999;

/**
 * Coarse age of an observation at the moment it is drained.
 * Coarse on purpose: the consumer needs "is this a fresh signal or a backlog" and nothing finer,
 * and a precise age would be one more value riding along for no decision.
 */
export function driftAgeBucket(observedAt, now) {
  const ageMs = now - observedAt;
  if (!(ageMs >= 0)) return 'fresh';           // clock went backwards; not worth a second bucket
  if (ageMs < 60 * 60 * 1000) return 'fresh';
  if (ageMs < 6 * 60 * 60 * 1000) return '6h';
  if (ageMs < 24 * 60 * 60 * 1000) return '24h';
  return '48h';
}

/**
 * Fold an event into the buffer, deduped on its identity.
 *
 * Dedup is what bounds this: a provider that fails every cycle for a day produces ONE entry with a
 * count, not 96 entries. The cap below is therefore a backstop for many DISTINCT failures, not for
 * a repeated one.
 *
 * @returns {Array} a new buffer (the input is not mutated).
 */
// The producer-side code for "an exception out of OUR collection logic" — `err_<p>_unclassified`
// — with the exception CLASS on the end: `…:range`, `…:type`, `…:error`.
//
// 🔴 The bare code could not be acted on. It said "not the provider, us", and the AE event row
// carries no message — so 100–150 ChatGPT accounts/day sat under one label for ten days with
// nothing to point at a line (#1592). The class is the cheapest thing that halves the search
// again: a RangeError after a successful usage fetch is a Date/number that was not one (the
// `toISOString()` throw fixed alongside this), a TypeError is a field read off the wrong shape.
//
// Class, not message: the message can carry response fragments, and this code is GROUP BY'd on
// the server. Sized to the server's 32-char code rule (DRIFT_CODE_RE in worker ae.ts):
// 24-char base + ':' + 7. The `Error` suffix is dropped so `RangeError` reads `:range`; a bare
// `Error` (or no name at all) reads `:error`.
export const UNCLASSIFIED_CLASS_MAX_CHARS = 7;
export function unclassifiedCode(base, e) {
  const name = String((e && e.name) || '').replace(/Error$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${base}:${(name || 'error').slice(0, UNCLASSIFIED_CLASS_MAX_CHARS)}`;
}

export function mergeDriftEvent(buffer, event, now) {
  // 🔴 Entries are COPIED, not just the array. `buffer.slice()` is shallow, so folding a repeat
  // into `found` would reach through and mutate the caller's own objects — and the caller here is
  // a chrome.storage read, so the "old" value and the "new" value would silently become the same
  // object and any before/after comparison would compare a thing to itself.
  const list = (Array.isArray(buffer) ? buffer : []).map((e) => ({ ...e }));
  const key = `${event.provider}|${event.stage}|${event.code}|${event.sig || ''}`;
  const foundAt = list.findIndex((e) => e.k === key);
  const found = foundAt >= 0 ? list[foundAt] : null;
  // 🔴 A RECURRENCE PAST THE TTL STARTS A NEW OBSERVATION; IT DOES NOT FOLD INTO THE DEAD ONE.
  //
  // Expiry is measured from `first`, so an entry older than the TTL is already un-drainable. Folding
  // a fresh occurrence into it (which only bumped `last`) inherited that dead `first` — so a failure
  // recurring every cycle for a week produced ONE entry that was permanently expired and never sent.
  // A PERSISTENT provider outage was the case least likely to be reported, which inverts the whole
  // point. Codex reproduced it: two drains, both `events_dropped: 1`, no event ever emitted.
  if (found && now - found.first >= DRIFT_EVENT_TTL_MS) {
    list.splice(foundAt, 1);
  } else if (found) {
    found.n = Math.min((found.n || 1) + 1, DRIFT_COUNTER_MAX);
    found.last = now;
    // 🔴 UNKNOWN KEYS ARE MERGED, NOT LEFT AT THE FIRST OCCURRENCE'S VALUE.
    //
    // The identity key is (provider, stage, code, sig), and `sig` describes only the WATCHED paths
    // — unknown keys are by definition not among them. So two occurrences that dedup together can
    // carry DIFFERENT new keys, and keeping the first one's set silently discards the second's.
    // That is the same "a new key appeared and nobody hears it" failure this field exists to
    // prevent, one level in.
    const union = new Set([...(found.keys || []), ...(Array.isArray(event.unknownKeys) ? event.unknownKeys : [])]);
    found.keys = [...union].sort().slice(0, 5);
    // The MAX, not the latest: the count is a floor on "how many unnamed new keys showed up", and
    // taking the latest would let one clean cycle erase what an earlier one saw.
    found.withheld = Math.max(found.withheld || 0, Number(event.unknownWithheld) || 0);
    return list;
  }
  list.push({
    k: key,
    provider: event.provider,
    stage: event.stage,
    code: event.code,
    sig: event.sig || '',
    keys: Array.isArray(event.unknownKeys) ? event.unknownKeys.slice(0, 5) : [],
    // 🔴 Carried per EVENT, not only per shape. The approval to send unknown key NAMES rested on
    // two things, and this is one of them: a key the filter rejects is still COUNTED, so "something
    // new appeared and we would not name it" never reads as "nothing appeared". Without it, a
    // response whose only new keys were filtered is indistinguishable on this path from one with no
    // new keys at all — the guarantee silently stops holding for every event-carried observation.
    withheld: Number(event.unknownWithheld) || 0,
    n: 1,
    first: now,
    last: now,
  });
  // Oldest-first eviction, by when the entry was FIRST seen: a long-running failure that keeps
  // getting folded into one entry should not be evicted by a burst of new distinct ones.
  if (list.length > DRIFT_BUFFER_MAX) {
    list.sort((a, b) => a.first - b.first);
    return list.slice(list.length - DRIFT_BUFFER_MAX);
  }
  return list;
}

/** Drop entries the TTL has expired. Exported so the storage layer can actually REMOVE them —
 * drainDriftBuffer only decides what to SEND, and an expired entry that is never deleted keeps
 * occupying a buffer slot and (before the fix in mergeDriftEvent) kept absorbing recurrences. */
export function purgeExpired(buffer, now) {
  return (Array.isArray(buffer) ? buffer : []).filter((e) => now - e.first < DRIFT_EVENT_TTL_MS);
}

/**
 * Split a buffer into what may be sent now and what must be kept.
 *
 * @returns {{events: Array, kept: Array, dropped: number}}
 *   `events` carries the age bucket and is ready for the payload; `kept` is always empty today
 *   (everything within the TTL is sent) but the shape leaves room for a future partial drain
 *   without changing callers. `dropped` counts TTL-expired entries, so "we discarded stale
 *   observations" is itself visible rather than silent.
 */
export function drainDriftBuffer(buffer, now) {
  const list = Array.isArray(buffer) ? buffer : [];
  const events = [];
  let dropped = 0;
  for (const e of list) {
    if (now - e.first >= DRIFT_EVENT_TTL_MS) { dropped++; continue; }
    events.push({
      provider: e.provider,
      stage: e.stage,
      code: e.code,
      sig: e.sig,
      ...(e.keys && e.keys.length ? { unknown_keys: e.keys } : {}),
      ...(e.withheld ? { unknown_keys_withheld: e.withheld } : {}),
      count: e.n,
      age: driftAgeBucket(e.first, now),
    });
  }
  return { events, kept: [], dropped };
}

/**
 * Fold one collection attempt into the per-provider counters.
 *
 * 🔴 COUNTERS SATURATE, THEY DO NOT WRAP OR RESET THEMSELVES. They are cleared when a report
 * actually lands; if reporting keeps failing they would otherwise grow without bound. At the cap
 * the install has gone a very long time without reporting, and `capped` says so — the consumer
 * reads attempts as a FLOOR from then on, rather than reading a wrapped number as a small one.
 *
 * @returns {object} a new counter record (the input is not mutated).
 */
// 🔴 THESE COUNTS ARE A FLOOR, NOT AN EXACT TALLY — say so wherever they are read.
// Two known sources of imprecision, both accepted deliberately (this feature detects SHAPE CHANGE,
// not exact rates): the storage record is read-modify-written without serialization, so a tab
// collection overlapping a scheduled one can lose an increment; and delivery is not exactly-once,
// so a lost 2xx re-sends on the next carrier. Anyone reading `successes / attempts` as a precise
// ratio — an alarm threshold especially — will be wrong in the direction of over-reacting.
export function noteDriftAttempt(counters, outcome) {
  const c = {
    attempts: 0, successes: 0, parse_fails: 0, capped: false,
    ...(counters && typeof counters === 'object' ? counters : {}),
  };
  const bump = (n) => Math.min(n + 1, DRIFT_COUNTER_MAX);
  const next = {
    attempts: bump(c.attempts),
    successes: outcome === 'success' ? bump(c.successes) : c.successes,
    parse_fails: outcome === 'parse_fail' ? bump(c.parse_fails) : c.parse_fails,
    capped: c.capped,
  };
  if (next.attempts >= DRIFT_COUNTER_MAX) next.capped = true;
  return next;
}

/**
 * CUMULATIVE lifetime counters for a provider — never reset, never drained.
 *
 * 🔴 A SEPARATE QUANTITY FROM `noteDriftAttempt`, AND THE DIFFERENCE IS THE WHOLE POINT (#1430).
 * Those counters are a RATE: they are cleared on every flush so the next report divides fresh
 * counts by a fresh window. That works only for a provider that FLUSHES — i.e. one that succeeds.
 * A provider that never succeeds has no rider of its own, so its rate was never reported at all,
 * and "the collector ran and bailed" was indistinguishable from "it never ran".
 *
 * These are the answer to that, and they are cumulative ON PURPOSE:
 *
 *   no clearing  → nothing can be LOST by another provider's commit, and nothing can be
 *                  DOUBLE-COUNTED by two carriers reporting the same window. Two riders carrying
 *                  this value carry the SAME cumulative snapshot, and the reader takes the MAX per
 *                  (install, provider) rather than a sum. Both failure modes stop being possible
 *                  rather than being defended against — the first design tried to defend, and
 *                  review reproduced a loss AND a duplication in it.
 *   `since`      → anchored the first time the provider is observed AT ALL, not at first flush.
 *                  The earlier attempt read the flush anchor, which is `undefined` until a flush
 *                  happens — so the never-succeeding provider, the entire target population,
 *                  reported a zero-length window. The anchor has to exist before the thing it
 *                  measures, which means it belongs here.
 *
 * Saturates at DRIFT_COUNTER_MAX like its windowed twin; `capped` then marks the counts as lower
 * bounds. At a 10-minute cadence that is ~69 days, and the question these answer ("did this
 * collector run at all") survives saturation intact.
 */
export function noteDriftTotal(total, outcome, now) {
  const t = {
    attempts: 0, successes: 0, parse_fails: 0, capped: false, since: now, lastAt: now, sentAt: 0,
    ...(total && typeof total === 'object' ? total : {}),
  };
  const bump = (n) => Math.min(n + 1, DRIFT_COUNTER_MAX);
  const next = {
    attempts: bump(t.attempts),
    successes: outcome === 'success' ? bump(t.successes) : t.successes,
    parse_fails: outcome === 'parse_fail' ? bump(t.parse_fails) : t.parse_fails,
    capped: t.capped,
    // 🔴 NEVER MOVED once set. It is the denominator's origin; sliding it forward would silently
    // shorten every rate computed from these counts.
    since: typeof t.since === 'number' ? t.since : now,
    // 🔴 MOVES on every attempt, unlike `since`. A cumulative count alone cannot tell "still failing
    // every cycle" from "ran once and stopped" — after saturation they are literally the same
    // numbers forever. This is the field that separates them.
    lastAt: now,
    sentAt: typeof t.sentAt === 'number' ? t.sentAt : 0,
  };
  if (next.attempts >= DRIFT_COUNTER_MAX) next.capped = true;
  return next;
}

/**
 * How often a provider's cumulative totals are worth re-sending.
 *
 * 🔴 THIS IS A VOLUME CONTROL AND IT IS SAFE ONLY BECAUSE THE VALUE IS CUMULATIVE. Skipping a
 * report loses nothing — the next one carries everything that happened, including what the skipped
 * one would have said. The first design had no such freedom: its counts were drained, so every
 * unsent report was data destroyed, which is why it rode every flush and measured 48–144 extra AE
 * rows per install per day. Six hours puts it at ≤4 rows per provider per day.
 *
 * 🪤 A cumulative value does not need fine time resolution. "Has this collector ever run" is
 * answered by ANY sample; the cadence only bounds how stale the newest answer can be.
 */
export const DRIFT_TOTALS_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Is this provider's cumulative snapshot due to ride along again? */
export function driftTotalsDue(total, now) {
  if (!total || typeof total !== 'object' || !total.attempts) return false;
  const sentAt = typeof total.sentAt === 'number' ? total.sentAt : 0;
  // Never sent → due now. Spelled out rather than left to `now - 0 >= interval`, which is true only
  // because epoch timestamps are large; it would read as "not due" under any small-`now` fixture.
  if (!sentAt) return true;
  // 🔴 A STAMP IN THE FUTURE IS NOT TRUSTWORTHY — treat it as due (#1430). A backward clock
  // correction (DST tooling, NTP step, a restored profile) leaves `sentAt` ahead of `now`, and
  // trusting it silences this provider until real time catches up PLUS the interval: review
  // reproduced a one-day correction producing 30 HOURS of silence, and a larger step scales with it.
  // Reporting one redundant copy of a cumulative value is free; going blind is not.
  if (sentAt > now) return true;
  return now - sentAt >= DRIFT_TOTALS_MIN_INTERVAL_MS;
}

/** Quiet period between flushes for a provider whose signature has not moved. */
export const DRIFT_FLUSH_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Should this provider's observation go out now?
 *
 * 🔴 TWO TRIGGERS, AND THEY ANSWER DIFFERENT QUESTIONS. A CHANGED SIGNATURE FLUSHES IMMEDIATELY —
 * that is the drift event itself, and delaying it by up to an hour would blunt the one signal the
 * whole feature exists for. An UNCHANGED signature flushes hourly, which is what keeps the volume
 * bounded: without it every collection cycle would carry a rider saying nothing changed.
 *
 * The first observation for a provider always flushes: there is no previous signature to compare,
 * and "we have never seen this install's shape" is worth knowing promptly.
 *
 * @returns {{flush: boolean, reason: string}} `reason` rides along so the consumer can tell a
 *   drift-triggered row from a routine heartbeat row — otherwise a burst of hourly rows and a
 *   burst of real changes look identical in the data.
 */
export function shouldFlushDrift(state, sig, now) {
  if (!state || typeof state !== 'object') return { flush: true, reason: 'first' };
  if (state.lastSig !== sig) return { flush: true, reason: 'sig_change' };
  const since = now - (typeof state.lastFlushAt === 'number' ? state.lastFlushAt : 0);
  if (!(since >= 0)) return { flush: true, reason: 'clock' };
  if (since >= DRIFT_FLUSH_INTERVAL_MS) return { flush: true, reason: 'interval' };
  return { flush: false, reason: 'quiet' };
}

/**
 * How long the counters being flushed have been accumulating.
 *
 * 🔴 THIS IS WHAT MAKES THE COUNTERS READABLE AT ALL. AE stamps every point at ingestion and cannot
 * backdate, so "12 attempts, 0 successes" carries no rate until you know whether it covers the last
 * hour or the last three days. With the window, the consumer divides; without it, a long-silent
 * install and a currently-failing one produce the same numbers.
 *
 * It does NOT replace dropping stale events — a mis-stamped OLD event is still wrong about when it
 * happened, and no window field fixes that. The two mechanisms cover different halves: the window
 * makes aggregate counters divisible, the TTL keeps individual events honest.
 */
export function flushWindowSeconds(state, now) {
  const start = state && typeof state.windowStart === 'number' ? state.windowStart : null;
  if (start === null) return 0;
  const secs = Math.round((now - start) / 1000);
  return secs > 0 ? secs : 0;
}

/** The state to persist after a flush actually lands. Pure; the caller does the storage write. */
export function nextDriftState(sig, now) {
  return { lastSig: sig, lastFlushAt: now, windowStart: now };
}
