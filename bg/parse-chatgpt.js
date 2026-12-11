// Pure parsing for ChatGPT's provider responses — no chrome.*, no fetch, no Date.now().
//
// WHY THIS IS ITS OWN MODULE (#1315). bg/collect-chatgpt.js imports chrome-only siblings at the
// top (api-chatgpt.js, storage.js, send-gate.js), so nothing can import it outside a browser
// extension — not the contract runner, not a guard, not Node at all. Marking these functions
// `export` would not have changed that: the barrier is the module's own import list, one line
// above. So the parsing moved to a module whose only dependency is bg/reset-time.js's pure
// normalizeResetTime, and the collector imports it back.
//
// What that buys: test/provider-contract-guard.mjs calls these through a real `import` instead of
// slicing them out of the source text by signature string — a technique that silently stops
// covering a function the moment someone renames or reformats its declaration.
//
// 🔴 THIS FILE MUST STAY IMPORTABLE UNDER PLAIN NODE. Adding an import of storage.js, api-chatgpt.js
// or anything else that touches chrome.* at module scope re-erects exactly the barrier this module
// exists to remove, and the contract runner would start failing at load with an error that looks
// like a test bug rather than a design regression.
//
// Extracted from bg/collect-chatgpt.js with NO behaviour change — the #1316 contract's 149 case
// outputs were captured before and after the move and compared byte for byte.
import { normalizeResetTime } from './reset-time.js';
import {
  emptyResetPassKinds, emptyUsableKinds, FIVE_HOUR_SLOT, isPassCount, ticketsFromPasses, unknownResetPassSummary,
} from './reset-pass-model.js';

// Capitalize first letter: "plus" → "Plus"
function capitalizeFirst(s) {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Map raw ChatGPT plan_type codes to intuitive display names.
// 'prolite' = the $100 Pro tier (5x Plus quota, launched 2026-04); 'pro' = $200 Pro (20x Plus);
// 'promax' = the $500 Pro tier (OpenAI "Pro 500", 25x Plus; first observed 2026-10-04, #1925).
const CHATGPT_PLAN_NAMES = {
  free: 'Free', go: 'Go', plus: 'Plus', prolite: 'Pro 5x', pro: 'Pro 20x', promax: 'Pro 25x',
  team: 'Team', business: 'Business', enterprise: 'Enterprise',
  education: 'Education', k12: 'Education (K-12)',
};
export function chatgptPlanName(code) {
  // A plan_type that is not a string is not a plan we can name — and `.toLowerCase()` on it threw
  // past the primary snapshot (Codex R1, `plan_type: 42`). Unknown, not "Free" (#1431).
  if (code != null && typeof code !== 'string') return null;
  return CHATGPT_PLAN_NAMES[(code || 'free').toLowerCase()] || capitalizeFirst(code || 'free');
}

// Map account-level plan codes from accounts/check to display names. These differ
// from /wham/usage's `plan_type`: workspaces carry an `entitlement.subscription_plan`
// (e.g. 'chatgptteamplan') and an account `plan_type` that can be a billing-shape
// code (e.g. 'self_serve_business_usage_based') rather than a plain tier code.
const CHATGPT_SUBSCRIPTION_PLAN_NAMES = {
  chatgptfreeplan: 'Free', chatgptfreeworkspaceplan: 'Free', chatgptgoplan: 'Go',
  // chatgptpromax is inferred from the chatgptprolite/chatgptpro naming — not yet observed (#1925).
  chatgptplusplan: 'Plus', chatgptprolite: 'Pro 5x', chatgptpro: 'Pro 20x', chatgptpromax: 'Pro 25x',
  chatgptteamplan: 'Team', chatgptbusinessplan: 'Business', chatgptenterpriseplan: 'Enterprise',
};
// ChatGPT Business Premium seat (OpenAI 2026-08-25): stored raw, see chatgptWorkspacePlan.
const BUSINESS_PREMIUM_PLAN_TYPE = 'self_serve_business_prolite';
const CHATGPT_ACCOUNT_PLAN_TYPE_NAMES = {
  self_serve_business_usage_based: 'Business',
};

// accounts/check `account.plan_display_name` — the label ChatGPT's own account menu shows. Read ONLY
// through this table, for tiers the codes above misreport. Measured 2026-10-26 on an Enterprise pilot
// workspace (`workspace_type: 'pilot'`): plan_display_name 'Enterprise', plan_type 'business',
// subscription_plan 'chatgptfreeplan' — the subscription code alone recorded it as Free, and the
// active-account path (/wham/usage plan_type) as Business, for a workspace the menu calls Enterprise.
// It is free text, so only exact known labels are trusted; anything else falls through to the codes
// ('Business Usage Based' on a usage-based Business workspace stays on its subscription code).
const CHATGPT_DISPLAY_PLAN_NAMES = { enterprise: 'Enterprise' };
export function chatgptDisplayPlan(displayName) {
  if (typeof displayName !== 'string') return null;
  return CHATGPT_DISPLAY_PLAN_NAMES[displayName.trim().toLowerCase()] || null;
}

// Every label this module can store for a ChatGPT plan it RECOGNISES — the values of the tables above,
// plus the Business Premium seat, which is recognised but stored raw (see chatgptWorkspacePlan).
// The Worker's daily plan watch (worker/src/services/plan-watch.ts) imports it so a known plan that
// merely returns after a quiet week (one Education (K-12) teacher, 2026-11-16) is not reported as new.
// A code missing from the tables still reaches storage capitalized and is absent here, so it alarms.
export const CHATGPT_KNOWN_PLAN_LABELS = new Set([
  ...Object.values(CHATGPT_PLAN_NAMES),
  ...Object.values(CHATGPT_SUBSCRIPTION_PLAN_NAMES),
  ...Object.values(CHATGPT_ACCOUNT_PLAN_TYPE_NAMES),
  ...Object.values(CHATGPT_DISPLAY_PLAN_NAMES),
  capitalizeFirst(BUSINESS_PREMIUM_PLAN_TYPE),
]);

// Derive a workspace's display plan without a per-workspace /wham/usage call:
// prefer the entitlement's subscription_plan, then the account plan_type, then
// fall back to the generic tier-code mapping. Returns null when NOTHING was observed.
//
// 🔴 NO SIGNAL → NO CLAIM, and the null is the whole point (#1431).
//
// This used to end at `chatgptPlanName(accountPlanType)`, whose own default turns an ABSENT code
// into 'free' — sensible for display, a fabrication here. An extra workspace is enumerated from
// the accounts/check roster, and a roster entry can carry neither an entitlement nor a plan_type;
// that workspace was then RECORDED as Free. Measured 2026-09-13 on 14 days of AE: of 2,121 ChatGPT
// orgs, 52 reported Free AND a paid tier from different browsers, and 32 of those (49%) were
// sitting in D1 `latest_snapshot` as Free. The row is per-org and last-write-wins, so alternating
// two browsers was a coin flip over a paying customer's plan.
//
// 🔑 NOT A DISPLAY BUG. `plan` is an INPUT to the recommendation engine (getRecFromCacheOnly) and
// to `isPaidPlanName` — a paying customer could be scored and classified as free.
//
// 🪤 The same defect was already found on the OBSERVATION axis (#1322) and solved there by passing
// the RAW signal beside the label, because the label alone cannot say "unreadable"
// (test/fixtures/provider/obs-plan.json). That workaround covers drift rows only; the STORED value
// still came from the label, so it stayed wrong. Fixing the label is compatible, not redundant:
// normalizeDriftPlan() judges on `raw` FIRST, so a null label still reports 'unknown' exactly as
// it does today.
//
// 🔑 The ACTIVE account is deliberately untouched, and the evidence for that is NARROWER than it
// first looks. The normalized drift plan axis (AE blob16) holds ZERO 'unknown' rows for chatgpt out
// of 68,514, which shows no ABSENT plan_type among the observations that were emitted. It does NOT
// cover the 'invalid' bucket (1,343 rows / 42 accounts): normalizeDriftPlan files a NON-STRING raw
// signal — `0`, `false` — as invalid, and chatgptPlanName maps exactly those to 'Free' too. Nor
// does it cover responses suppressed before a rider is built. So collect-chatgpt.js:147 may carry
// the same defect for a small population; it is left alone because fixing it means handling
// `users.current_plan` (the primary path is not is_extra_org), which is a larger change than this
// one. Tracked separately — do not read this paragraph as "the active path is clean".
//
// 🔴 The non-string throw contract is UNCHANGED: a numeric plan_type still reaches .toLowerCase()
// on the line above and throws, which parseChatGPTScheduledChange relies on validating against.
export function chatgptWorkspacePlan(entitlement, accountPlanType, displayName = null) {
  // A Business Premium seat reports subscription_plan 'chatgptprolite' (the PERSONAL Pro 100 code)
  // next to plan_type 'self_serve_business_prolite'. The seat code wins so an extra workspace is
  // stored exactly like the active-account path stores it, not as personal 'Pro 5x' (#1925).
  if (String(accountPlanType || '').toLowerCase() === BUSINESS_PREMIUM_PLAN_TYPE) return chatgptPlanName(accountPlanType);
  // A recognised menu label outranks the codes, which can say Free for an Enterprise pilot.
  const shown = chatgptDisplayPlan(displayName);
  if (shown) return shown;
  const sub = entitlement?.subscription_plan;
  if (sub && CHATGPT_SUBSCRIPTION_PLAN_NAMES[sub]) return CHATGPT_SUBSCRIPTION_PLAN_NAMES[sub];
  const pt = (accountPlanType || '').toLowerCase();
  if (CHATGPT_ACCOUNT_PLAN_TYPE_NAMES[pt]) return CHATGPT_ACCOUNT_PLAN_TYPE_NAMES[pt];
  // Trimmed, so a whitespace-only code counts as absent rather than producing a blank label.
  //
  // An ACCOUNT plan_type that is present but unrecognised still flows through (capitalized), so a
  // new tier keeps appearing in the data without a code change.
  //
  // 🪤 THAT DOES NOT EXTEND TO `subscription_plan`, and the asymmetry is worth knowing: it is
  // recognised ONLY through its lookup table, so an unknown subscription-only tier with no account
  // plan_type reaches here and returns null — the signal exists but we cannot read it. That is
  // still better than the 'Free' it used to produce, but it is not "nothing was reported": with
  // the server's COALESCE, such an org keeps its LAST KNOWN tier indefinitely instead of adopting
  // the new one. Add new subscription codes to CHATGPT_SUBSCRIPTION_PLAN_NAMES promptly.
  if (!pt.trim()) return null;
  return chatgptPlanName(accountPlanType);
}

// Parse a scheduled plan change ("plan changes to X on date Y") from an accounts/check
// account object. ChatGPT exposes it under `entitlement.scheduled_plan_change` (the same
// per-account object that carries `renews_at`): `plan_type` is the target tier code (e.g.
// 'plus') and `changes_at` is the effective date — the pair the ChatGPT UI renders as
// "플랜이 <date>에 <plan>(으)로 변경됩니다". Verified against a live accounts/check response
// (2026-07-21). Mirrors the Claude collector's `scheduled_downgrade` handling (bg/plan.js)
// so the server/dashboard treat both providers' pending plan changes identically. Returns
// the plan as a mapped display label (e.g. 'Plus') so it passes through the dashboard's
// Claude-only PLAN_LABEL unchanged.
export function parseChatGPTScheduledChange(acc) {
  const spc = acc?.entitlement?.scheduled_plan_change;
  // Defensive: a non-string plan_type would throw in chatgptPlanName().toLowerCase(),
  // dropping the whole roster parse; a malformed-but-truthy changes_at would be stored and
  // render as "NaN/NaN" on the dashboard. Validate both — plan_type gates the whole change,
  // an unparseable date is nulled (plan still shows, just without a date).
  if (!spc || typeof spc.plan_type !== 'string' || !spc.plan_type) {
    return { pendingPlan: null, pendingChangeDate: null };
  }
  const changesAt = typeof spc.changes_at === 'string' && !Number.isNaN(Date.parse(spc.changes_at))
    ? spc.changes_at
    : null;
  return {
    pendingPlan: chatgptPlanName(spc.plan_type),
    pendingChangeDate: changesAt,
  };
}

// Values at or above this are read as unix MILLISECONDS, below as SECONDS. 1e12 ms is 2001-09,
// 1e12 s is year 33658 — no real instant sits on the wrong side of the line in either unit.
const UNIX_MS_THRESHOLD = 1e12;
// The latest instant this function will admit. Not ECMAScript's own ±8.64e15 ms: normalizeResetTime
// rounds UP by a minute, and a Date within a minute of the limit throws on the way back out
// (Codex R1 reproduction: 8639999999999999 → RangeError in setUTCMinutes → toISOString). A reset
// time a thousand years out is not a reset time either way, so the bound is the year 3000.
const MAX_INSTANT_MS = Date.UTC(3000, 0, 1);

// An instant the provider sent → unix milliseconds, or null when it is not one.
function instantToMs(ts) {
  let ms;
  if (typeof ts === 'number') {
    ms = ts < UNIX_MS_THRESHOLD ? ts * 1000 : ts;
  } else if (typeof ts === 'string') {
    const s = ts.trim();
    if (!s) return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      // The unix value with quotes on — same units rule as a number.
      const n = Number(s);
      ms = n < UNIX_MS_THRESHOLD ? n * 1000 : n;
    } else {
      // A date string. Date.parse already answers in ms; re-applying the units rule to it would
      // read "2000-01-01" (9.4e11 ms) as seconds and land in year 31969 (Codex R1).
      ms = Date.parse(s);
    }
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_INSTANT_MS) return null;
  return ms;
}

// Convert a provider instant (documented shape: unix seconds) to an ISO string normalised to
// minute precision. Null when absent or unreadable.
//
// 🔴 NEVER THROWS. This used to be `new Date(ts * 1000).toISOString()`, and `toISOString()` throws
// a RangeError on an invalid Date — so any `reset_at` / `available_at` that was not a number (a
// string, an out-of-range value) took down the WHOLE ChatGPT collection for that account, every
// cycle, inside the same try as the primary 5h/7d numbers. It surfaced only as
// `err_chatgpt_unclassified`: 100–150 accounts/day (~6–8% of ChatGPT collectors), persistent per
// account, with the in-page strip saying "수집 중..." forever (#1592). A null reset time is a
// display gap; a throw here was a lost account.
//
// Accepts what a provider plausibly sends for an instant — unix seconds, unix milliseconds, a
// numeric string, an ISO string — and answers null for everything else. 0 and negatives are
// "no reset" rather than 1970. The try/catch is the contract stated mechanically: whatever a
// future change to normalizeResetTime does at the edges, the caller gets null, not a throw.
export function unixToResetTime(ts) {
  try {
    const ms = instantToMs(ts);
    return ms == null ? null : normalizeResetTime(new Date(ms).toISOString());
  } catch {
    return null;
  }
}

// /wham/usage reports a PERSONAL account as `user-…` (its user id), an id accounts/check never
// carries — it keys the same account by a UUID. So whenever `default` did not name that account
// (absent, or pointing at a workspace), the account just collected WITH usage was enumerated again
// under its UUID: a second org row for one account (seen live: `user-…` Plus selected next to the
// same account's UUID offered as "Pro 5x"). parseAccountsRoster resolves the active entry with the
// rule below, the same one the auto-downgrade uses to pick the account it changes.
const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/**
 * The accounts/check entry an order keyed `usageKey` (the /wham/usage key) targets, or null:
 *   - `user-…` key → the ONE personal account whose account_user_id starts with it (two or none → null);
 *   - UUID key     → the account with that account_id.
 * Canonical (UUID-keyed) entries only — `default` is an alias. Pure.
 */
export function resolveActiveChatgptAccount(data, usageKey) {
  const accounts = isPlainObj(data?.accounts) ? data.accounts : null;
  if (!accounts || typeof usageKey !== 'string' || !usageKey || usageKey === 'unknown') return null;
  const entries = Object.entries(accounts).filter(([k, a]) => k !== 'default' && isPlainObj(a) && isPlainObj(a.account)).map(([, a]) => a);
  if (usageKey.startsWith('user-')) {
    // account_user_id = `${user_id}__${account_id}` (measured 2026-10-12, every account) — matched whole.
    const mine = entries.filter((a) => a.account.structure === 'personal'
      && a.account.account_user_id === `${usageKey}__${a.account.account_id}`);
    return mine.length === 1 ? mine[0] : null;
  }
  const hit = entries.filter((a) => a.account.account_id === usageKey);
  return hit.length === 1 ? hit[0] : null;
}

/**
 * The `user-…` org key for a PERSONAL account that /wham/usage reported under its UUID, or null (#2458).
 * /wham/usage keys a personal account by `user-…` almost always (2,105 of 2,106 personal-plan members,
 * 7 days to 2026-10-22) but now and then answers with the account UUID instead — the same account then
 * lands under a second org key (a stray UUID row, or, at the 3-org cap, a dropped send that leaves a
 * duplicate availorg entry). accounts/check ties the two: account_user_id = `${user_id}__${account_id}`.
 * Workspaces keep their UUID (they have no `user-…` key); a `user-…` key, an unknown account, or an
 * account_user_id of another shape → null, i.e. keep the key /wham/usage gave. Pure.
 */
export function chatgptPersonalOrgKey(data, usageKey) {
  if (typeof usageKey !== 'string' || usageKey.startsWith('user-')) return null;
  return personalUserKey(resolveActiveChatgptAccount(data, usageKey)?.account);
}

// A personal account's `user-…` org key from account_user_id = `${user_id}__${account_id}`, or null.
function personalUserKey(acc) {
  if (!isPlainObj(acc) || acc.structure !== 'personal') return null;
  const suffix = `__${acc.account_id}`;
  const au = acc.account_user_id;
  if (typeof au !== 'string' || !au.endsWith(suffix)) return null;
  const userKey = au.slice(0, -suffix.length);
  return /^user-[A-Za-z0-9]+$/.test(userKey) ? userKey : null;
}

/**
 * The PERSONAL account while a workspace is the active one — { orgKey, plan, renewal, pendingPlan,
 * pendingChangeDate } — or null. Pure.
 *
 * accounts/check keeps naming the personal account as `default` after the user switches the web app
 * to a workspace (measured 2026-10-26: default = personal Plus while /wham/usage answered for an
 * Enterprise workspace), and parseAccountsRoster excludes `default` from the extras (#1144). So the
 * personal account vanished from the popup the moment a workspace was active.
 *
 * 🔴 FOR THE LOCAL ORG LIST ONLY — NEVER SENT. /wham/usage describes the active account only, so this
 * account's usage is unknown here; a usage-null snapshot under its key would overwrite the real row
 * the server stored while it was active (the #1144 harm, by another route). Keyed `user-…` like the
 * active-path snapshot (#2458), so it is the same org as the server's and the dashboard's.
 *
 * Only when /wham/usage's account RESOLVES to a different account: an unresolved key might be this
 * very account under an id accounts/check does not carry.
 */
export function chatgptInactivePersonal(data, usageKey) {
  const def = isPlainObj(data?.accounts) && isPlainObj(data.accounts.default) ? data.accounts.default : null;
  const acc = def && isPlainObj(def.account) ? def.account : null;
  if (!acc || acc.is_deactivated || def.can_access_with_session === false) return null;
  const orgKey = personalUserKey(acc);
  if (!orgKey) return null;
  const active = resolveActiveChatgptAccount(data, usageKey);
  if (!active || active.account.account_id === acc.account_id) return null;
  return {
    orgKey,
    accountId: acc.account_id,
    plan: chatgptWorkspacePlan(def.entitlement, acc.plan_type, acc.plan_display_name),
    renewal: def.entitlement?.renews_at || null,
    ...parseChatGPTScheduledChange(def),
  };
}

/**
 * The active account's plan as ChatGPT's menu labels it, when that label is one chatgptDisplayPlan
 * trusts — else null, and the caller keeps /wham/usage's plan_type. /wham/usage says 'business' for an
 * Enterprise pilot workspace (measured 2026-10-26). Only the account /wham/usage reported on counts:
 * accounts/check's `default` can be a different account (here: the personal Plus one). Pure.
 */
export function chatgptActiveDisplayPlan(data, usageKey) {
  return chatgptDisplayPlan(resolveActiveChatgptAccount(data, usageKey)?.account?.plan_display_name);
}

/**
 * /wham/usage for an account with no metered windows: `rate_limit` explicitly null AND the provider
 * saying its credits are unlimited (an Enterprise pilot workspace, measured 2026-10-26). That is a
 * real answer — no 5h/7d to report — not a malformed response, so the account is still collected
 * with usage null (the UI renders an Enterprise org without usage as unlimited). Anything short of
 * both signals stays a parse failure. Pure.
 */
export function isUnmeteredChatgptUsage(usage) {
  return isPlainObj(usage) && usage.rate_limit === null && usage.credits?.unlimited === true;
}

/**
 * Parse an accounts/check response into a roster the collector can act on.
 *
 * ChatGPT's `/wham/usage` is scoped to a single account (the JWT's active
 * account), so per-workspace usage needs per-account tokens — deferred. What we
 * CAN enumerate cheaply from accounts/check is every workspace's plan + renewal.
 *
 * Returns { defaultAccountId, defaultRenewal, workspaces: [...] } where
 * `workspaces` excludes:
 *   - the account /wham/usage just collected, under EITHER identifier (see below),
 *   - deactivated accounts (expired/left workspaces — "unused orgs" we skip),
 *   - accounts the current session can't access.
 *
 * 🔴 `activeAccountId` is /wham/usage's `account_id` — the id the primary snapshot is actually
 * keyed by — and it is NOT always accounts/check's `default`. The two endpoints resolve the
 * "active" account independently, and when they disagree (or `accounts.default` is missing, so
 * `defaultAccountId` is null and excludes nothing) the account we just collected WITH usage gets
 * re-enumerated here as an extra workspace and sent again with usage null, ~0.7s later. The
 * latest_snapshot upsert is last-write-wins on collected_at, so that second row overwrites the
 * real one and the dashboard shows the plan with no usage while the popup — which renders from
 * local history — looks fine (#1144: 9 users measured, one at 100% utilization).
 *
 * 🪤 #1144 was opened off 문의 #191, but do NOT read that inquiry as a report of THIS bug. The
 * inquiries table carries no IP/UA/session/logged-in email, so nothing links an inquiry to an
 * account, and a SECOND live defect produces the same "popup fine, dashboard empty" complaint:
 * chart-utils.js `isWeeklyScopedRow` drops the scoped slot below a ~104,000s window, and OpenAI
 * moved the Codex bucket to 18,000s (255 users). The word "codex" in #191 fits that one better.
 * This fix stands on the measured duplicate rows, not on knowing who wrote #191.
 *
 * So the anchor is the entry for `activeAccountId` when accounts/check carries one, falling back
 * to `default`. That also fixes the same mismatch's quieter half: `defaultRenewal`/`defaultPending`
 * are attached to the PRIMARY org, so anchoring on the wrong account stamped another account's
 * renewal date and scheduled plan change onto it.
 */
export function parseAccountsRoster(data, activeAccountId = null) {
  const accounts = data?.accounts || {};
  const def = accounts.default || null;
  // The entry describing the account /wham/usage reported on, when accounts/check names it: by
  // account_id for a UUID key, by account_user_id for a `user-…` key (see resolveActiveChatgptAccount).
  // It may be absent — then `default` remains the only anchor we have.
  //
  // 🪤 `default` is an ALIAS: it repeats one real entry under a second key, so two values can carry
  // the same account_id. The resolver searches the canonical UUID-keyed entries only — if the alias
  // is the sole match, the `|| def` fallback below reaches the same object anyway.
  const activeEntry = activeAccountId ? resolveActiveChatgptAccount(data, activeAccountId) : null;
  const anchor = activeEntry || def;
  // The id the primary snapshot's account carries in THIS response, whichever way it was found.
  const activeRosterId = activeEntry?.account?.account_id || null;
  // The `default` alias carries the real account UUID of the active account, which
  // lets us exclude it from the extra-workspace list (its usage comes from /wham/usage).
  const defaultAccountId = def?.account?.account_id || null;
  const defaultRenewal = anchor?.entitlement?.renews_at || null;
  const defaultPending = parseChatGPTScheduledChange(anchor);

  const order = Array.isArray(data?.account_ordering) && data.account_ordering.length
    ? data.account_ordering
    : Object.keys(accounts).filter((k) => k !== 'default');

  const workspaces = [];
  for (const id of order) {
    const a = accounts[id];
    const acc = a?.account;
    if (!acc) continue;
    // Both identifiers, not just `default`: either one matching means /wham/usage already
    // collected this account WITH usage, so enumerating it here would duplicate it as a
    // usage-null snapshot under the very same org key (#1144).
    if (acc.account_id === defaultAccountId) continue; // active account → /wham/usage handles it
    if (activeAccountId && acc.account_id === activeAccountId) continue; // ditto, per /wham/usage
    if (activeRosterId && acc.account_id === activeRosterId) continue;   // ditto, matched as the personal account
    if (acc.is_deactivated) continue;                  // expired/left workspace → skip (unused)
    if (a.can_access_with_session === false) continue; // session can't read this account
    workspaces.push({
      accountId: acc.account_id,
      name: acc.name || null,
      structure: acc.structure || null, // 'workspace' | 'personal'
      plan: chatgptWorkspacePlan(a.entitlement, acc.plan_type, acc.plan_display_name),
      renewal: a.entitlement?.renews_at || null,
      hasActiveSubscription: !!a.entitlement?.has_active_subscription,
      ...parseChatGPTScheduledChange(a),
    });
  }
  return {
    defaultAccountId,
    defaultRenewal,
    defaultPendingPlan: defaultPending.pendingPlan,
    defaultPendingChangeDate: defaultPending.pendingChangeDate,
    workspaces,
  };
}

// Window lengths (seconds) used to classify a rate-limit window by its span
// rather than by its position in the response. ChatGPT no longer guarantees
// primary_window == 5h / secondary_window == 7d: some plans (e.g. Pro 5x
// 'prolite') expose only the 7d window as `primary_window` with a null
// secondary. Classifying by `limit_window_seconds` keeps 5h/7d correct
// regardless of which slot each window arrives in.
const WINDOW_5H_SECONDS = 5 * 60 * 60;   // 18000
const WINDOW_7D_SECONDS = 7 * 24 * 60 * 60; // 604800
// Halfway (in log space) between 5h and 7d — a window shorter than this is
// treated as the 5h window, longer as the 7d window.
export const WINDOW_SPLIT_SECONDS = Math.round(Math.sqrt(WINDOW_5H_SECONDS * WINDOW_7D_SECONDS));

// The reported length of a window, or null when the provider did not say.
//
// 🔴 The slot a window lands in is NOT its length. ChatGPT Free/Go report a 30-DAY window, which
// classifyWindows() below correctly files in the 7d slot (there is nowhere else for it to go) —
// but reading that slot as "7 days" is then false for 1,018 users. Keeping the span as a VALUE is
// what lets a consumer label and reason about the real window, instead of guessing from the
// provider or plan name (which is wrong in both directions — see #952).
// See #954 and docs/DESIGN-window-span-preservation.md.
// 🔴 Must match windowSpanValue() in worker/src/services/snapshot-service.ts. A span the client
// calls valid but the server rejects is worse than either rule alone: the picker below can let a
// degenerate bucket WIN the scoped slot and then the server stores its span as NULL, so the row
// claims a window it never reported. Same bounds, same rounding, same "reject rather than clamp".
export const MAX_WINDOW_SECONDS = 366 * 24 * 60 * 60;

export function normalizeSpan(s) {
  if (typeof s !== 'number' || !isFinite(s) || s <= 0 || s > MAX_WINDOW_SECONDS) return null;
  const n = Math.round(s);
  return n > 0 ? n : null;
}

export function windowSpan(w) {
  return normalizeSpan(w?.limit_window_seconds);
}

// Pick the 5h and 7d windows out of the rate_limit object by their span.
export function classifyWindows(rateLimit) {
  const primary = rateLimit?.primary_window || null;
  const secondary = rateLimit?.secondary_window || null;
  let w5h = null;
  let w7d = null;
  const spanless = [];
  // First pass: classify every window that carries a usable span.
  for (const w of [primary, secondary]) {
    if (!w) continue;
    const span = w.limit_window_seconds;
    if (typeof span !== 'number') { spanless.push(w); continue; }
    if (span < WINDOW_SPLIT_SECONDS) w5h = w;
    else w7d = w;
  }
  // Second pass: fill still-empty slots from spanless windows using the legacy
  // positional assumption (primary=5h, secondary=7d), without ever overwriting
  // a span-classified result. Handles fully-legacy and mixed old/new shapes.
  if (spanless.length) {
    if (!w5h && primary && spanless.includes(primary)) w5h = primary;
    if (!w7d && secondary && spanless.includes(secondary)) w7d = secondary;
  }
  return { w5h, w7d };
}

// Bound how many extra limit buckets we surface, so a future response with many
// metered features can't bloat the popup.
const MAX_ADDITIONAL_LIMITS = 5;

// ChatGPT exposes per-feature rate-limit buckets alongside the main plan window in
// `usage.additional_rate_limits[]` — e.g. Codex's own weekly limit
// ({ limit_name:'GPT-5.3-Codex-Spark', metered_feature:'codex_bengalfox',
//    rate_limit:{ primary_window:{ used_percent, reset_at, limit_window_seconds } } }).
// Each bucket is shaped like a usage window; surface the meaningful window's
// percent + reset so the popup can render a gauge per bucket. Pure — no I/O.
// Long enough for every name the provider has actually sent (longest in our fixtures: 50) and short
// enough that one bucket cannot stretch the sidebar row it lands in.
const MAX_BUCKET_NAME_CHARS = 60;

export function parseAdditionalLimits(usage) {
  const arr = Array.isArray(usage?.additional_rate_limits) ? usage.additional_rate_limits : [];
  const out = [];
  for (const item of arr) {
    const rl = item?.rate_limit;
    const w = rl?.primary_window || rl?.secondary_window || null;
    const used = w?.used_percent;
    if (typeof used !== 'number') continue; // skip buckets without a usable window
    out.push({
      // 🪤 TRIMMED, because `' '` is truthy: a whitespace-only limit_name sailed past the `||`
      // chain and rendered as a nameless gauge on both surfaces. Bounded too — the slug reaches a
      // sidebar row that has no length cap of its own.
      // 🪤 The cap has to sit on the RESULT, not on one branch: it was written as
      // `limit_name.trim() || feature.trim().slice(0, 60)`, which bounded the fallback and left the
      // field the provider actually sends unbounded — a 500-char limit_name came through whole.
      name: (String(item.limit_name || '').trim()
        || String(item.metered_feature || '').trim()
        || 'Limit').slice(0, MAX_BUCKET_NAME_CHARS),
      feature: item.metered_feature || null,
      used,
      resetsAt: unixToResetTime(w.reset_at),
      // Normalized through the SAME rule the server stores by, so "this bucket has a span" means
      // the same thing here, in the picker below, and in the snapshots row (#926).
      windowSeconds: windowSpan(w),
    });
    if (out.length >= MAX_ADDITIONAL_LIMITS) break;
  }
  return out;
}

// ChatGPT reports per-MODEL state separately from the percentage windows, in `usage.model_usage`
// — keyed by model slug (observed 2026-09-07 on Plus: `{ 'gpt-6-astra': { available: true,
// available_at: null, credits_would_enable: false } }`, Astra having launched 09-03).
//
// 🔴 THIS IS NOT A USAGE METER, and the temptation to draw it as one is the whole reason this
// comment is long. The value carries no percent and no window: it answers "can you use this model
// right now", not "how much of it have you spent". Rendering it as a gauge would invent a number
// the provider never sent — the same class of error #1209 had to correct on the dashboard, where a
// percentage stood without saying what it counted and two users (문의 #195·#196) read it wrong.
//
// So we surface AVAILABILITY only, and only when the model is actually unavailable — an available
// model is the boring default and a row saying "Astra: available" is noise on every account.
//   available          — false means the model is gated right now
//   available_at       — unix seconds when it comes back, or null if unknown
//   creditsWouldEnable — buying credits would unlock it now (an upsell state, not a limit)
// Pure — no I/O.
export function parseModelAvailability(usage) {
  const mu = usage?.model_usage;
  // 🪤 `Array.isArray` is not redundant: `typeof [] === 'object'`, so an array-shaped
  // `model_usage` would sail through and `Object.keys` would hand back '0', '1', … — producing a
  // gate row for a model literally named "0". The stated intent two lines down is that an unknown
  // shape raises NO row, and without this the guard did not match it.
  if (!mu || typeof mu !== 'object' || Array.isArray(mu)) return [];
  const out = [];
  for (const slug of Object.keys(mu)) {
    const m = mu[slug];
    if (!m || typeof m !== 'object') continue;
    // `available` missing is NOT "unavailable" — an unknown shape must not raise a warning row.
    if (m.available !== false) continue;
    out.push({
      model: String(slug).slice(0, 40),
      availableAt: unixToResetTime(m.available_at),
      creditsWouldEnable: m.credits_would_enable === true,
    });
    if (out.length >= MAX_ADDITIONAL_LIMITS) break;
  }
  return out;
}

// Which limit the account actually ran into, straight from the provider (`rate_limit_reached_type`,
// null when nothing is exhausted). This is the field that answers the question our gauge cannot:
// a weekly window at 100% does NOT mean chat is blocked, because OpenAI removed the text-chat limit
// on 2026-08-06 — see docs/CHATGPT-USAGE-SEMANTICS.md for the policy timeline and the measured
// population (kept there, with its queries, rather than restated here as a bare number that later
// gets cited as settled). `limit_reached` (per-window) and this (account-wide) are the provider's own answer;
// everything else we show is inference. Kept as an opaque short string — the vocabulary is OpenAI's
// and rotates, so we store what they said rather than mapping it to an enum we would have to chase.
export function parseReachedType(usage) {
  // 🔴 THREE states, for the same reason summarizeLimitBuckets has three (and this function is
  // where that lesson had to be learned twice). Collapsing "the provider never sent this field"
  // into "the provider said nothing is exhausted" would record an UNREPORTED field as positive
  // confirmation of a healthy account — contaminating the very census that exists to tell a
  // cosmetic 100% from a real one.
  //
  //   undefined — never reported, or reported unreadably. We do not know. (AE: 'unknown')
  //   null      — reported, and nothing is exhausted. This is the healthy live value. (AE: 'none')
  //   string    — reported, and this is what is exhausted. Passed through unmapped; the vocabulary
  //               is OpenAI's and rotates.
  //
  // A present-but-junk value (a number, an object, '') is UNKNOWN, not healthy: we could not read
  // it, and "could not read" is never evidence of anything.
  if (!usage || !('rate_limit_reached_type' in usage)) return undefined;
  const v = usage.rate_limit_reached_type;
  if (v === null) return null;
  return typeof v === 'string' && v ? v.slice(0, 32) : undefined;
}

// Low-dimensional census of the RAW `additional_rate_limits[]` array, for server-side observation
// (#1184 option 1 — Analytics Engine, no hot-path D1).
//
// 🔴 It must read the raw array, NOT parseAdditionalLimits() output. That function caps at 5 and
// drops buckets whose window has no usable percent, so counting its result would answer a
// different question than the one #1184 asks. The open ambiguity there is precisely "is Plus
// sending an empty array, or is pickScopedModel just not choosing?" — and only the raw count
// separates those two. Names only, no percentages: this exists to learn WHICH buckets exist on
// which plans, and a name plus a count is enough for that.
export function summarizeLimitBuckets(usage) {
  const arr = usage?.additional_rate_limits;
  // 🔴 ABSENT IS NOT EMPTY, and collapsing the two would defeat the whole point one level down.
  // The question this census exists to answer is "does this account send an empty array, or do we
  // just fail to pick from a non-empty one" — so `count: 0` has to mean "the provider sent an
  // array and it had nothing in it". If a response omits the field entirely (an older shape, a
  // partial payload, a future rename), coercing that to `[]` would file it as a confirmed empty
  // array and inflate exactly the population we are trying to measure. Returning null keeps the
  // two apart all the way to AE, where a missing bucket_count is recorded as -1 = "not reported".
  if (!Array.isArray(arr)) return null;
  return {
    count: arr.length,
    names: arr
      .slice(0, MAX_ADDITIONAL_LIMITS)
      .map((it) => String(it?.limit_name || it?.metered_feature || '?').slice(0, 40)),
  };
}

// Buckets that ride the additional_rate_limits array without being MODEL limits (observed
// 2026-08-22: 'gpt-reserve', OpenAI's Luna Reserve — a fallback allowance that engages only after
// the regular 5h/weekly limits are exhausted). pickScopedModel() excludes them from the scoped
// slot; see the long note there for why, per surface.
//
// 🔴 THIS LIST HAS TWO HAND-SYNCED TWINS, in classic scripts that cannot import it:
//   claude-tuner-extension/usage-shared.js   NON_MODEL_BUCKET_NAMES
//   site/shared/chart-renderers.js           NON_MODEL_SLOT_NAMES
// The runtime boundary (extension ESM / dashboard classic) forces the copies, so the project rule
// applies: single canonical source + drift guard. THIS is the canonical one, and
// test/chatgpt-astra-obs-guard.mjs is the guard — it now imports this array and EXECUTES
// pickScopedModel against every name in it, instead of comparing three regex matches. A text
// comparison could only prove the three lists were spelled the same; it could not prove the picker
// actually excludes what the list says, which is the thing that matters.
//
// It used to live inside pickScopedModel's body, because scripts/scoped-weekly-slots.test.mjs
// compiled that body in isolation and an outer constant would have had to be stubbed. That file is
// gone (#1316) and the picker is a real export (#1315), so the constraint that kept it inline no
// longer exists.
export const NON_MODEL_LIMIT_NAMES = ['gpt-reserve'];

// Select the model-scoped bucket (e.g. Codex 'GPT-5.3-Codex-Spark') from the per-feature limits
// and shape it like Claude's weekly_scoped slot ({ utilization, resets_at, model, window_seconds })
// so it can ride the shared `seven_day_omelette` slot. Pure — no I/O.
//
// 🔴 This used to REQUIRE a weekly span and return null otherwise, so a 5h bucket could never be
// mis-persisted into a slot every reader treated as weekly. On 2026-08-20 OpenAI moved the Codex
// Spark bucket from 604800 to 18000 seconds, and that guard did exactly what it promised: 232
// users' Spark usage silently stopped being stored (#926 — omelette holders 232 → 2 overnight).
//
// The guard is obsolete because the row now records the span itself
// (`seven_day_omelette_window_seconds`, Phase 2a). The slot means "the model-scoped bucket"; how
// long its window is, is DATA. Same rule the model name already follows — the model rotates, the
// column does not; now the window rotates too and the column still does not.
//
// Selection keeps the OLD weekly-first `find` and only replaces what happened when it missed:
// `null` becomes "take the first model bucket anyway". Every account that has a weekly bucket
// therefore selects byte-identically to before — including when a LONGER bucket exists.
//
// 🪤 An earlier draft used "longest span wins", which is NOT a generalization: given
// [Weekly 604800, Monthly 2592000] the old rule picks Weekly and longest-span picks Monthly. Free
// and Go already report 30-day windows, so that input is reachable, not hypothetical.
export function pickScopedModel(additionalLimits) {
  if (!Array.isArray(additionalLimits) || !additionalLimits.length) return null;
  // Non-model buckets that ride the same additional_rate_limits array (observed 2026-08-22:
  // 'gpt-reserve', #926). They are not model limits, so they must neither occupy the scoped slot
  // nor outrank a real model bucket when both are present; the popup still shows them via
  // parseAdditionalLimits.
  //
  // WHAT 'gpt-reserve' ACTUALLY IS (settled 2026-09-08): OpenAI's **Luna Reserve** — a separate
  // fallback allowance that engages only AFTER the regular 5h/weekly limits are exhausted, on
  // selected Plus/Pro accounts, and that runs GPT-5.6 Luna and nothing else. Official wording:
  // "regular usage supports the models available with your plan, and Luna Reserve provides
  // additional usage only with Luna after regular usage is exhausted." Corroborated by
  // openai/codex#42217 (a /status showing `gpt-reserve Weekly limit: 100% left` beside
  // `Weekly limit: 0% left`) and #42830 (Reserve activation overrides the composer model to
  // `gpt-reserve`). See docs/CHATGPT-USAGE-SEMANTICS.md.
  //
  // 🪤 TWO EARLIER VERSIONS OF THIS COMMENT GUESSED, AND BOTH GUESSED WRONG. The first called it
  // "OpenAI's banked-reset pool" (no evidence; banked reset credits arrive in a SEPARATE top-level
  // field, `rate_limit_reset_credits`). The second replaced that with "looks far more like the
  // base-model (chat) meter", reasoning from `metered_feature: 'base_model_inference'` — but
  // codex#42830 observes the Reserve bucket carrying exactly that metered_feature, so the field is
  // Reserve's own labelling, not a chat meter. Do not read meaning out of payload field names
  // here; that inference has now failed twice on this one bucket.
  //
  // 🔴 THE ZEROS ARE CONSISTENT WITH THIS, NOT EXPLAINED BY IT. Across 71 accounts / 662 rows
  // (08-22~09-07) utilization is essentially all zero, and a reserve that only accrues after the
  // regular allowance is burnt would look like that — but we never checked whether those accounts
  // ever exhausted their regular limit, whether they had Reserve access at all, or whether they
  // used a supported surface, and the sample is biased (only old clients stored this bucket). So
  // the cause of the zeros is UNVERIFIED. Do not treat a zero here as self-evidently correct: if
  // an account demonstrably ran past its regular limit into Reserve and this still reads 0, that
  // is a collection defect, not the expected value. Equally, a NON-zero reading while regular
  // usage is still available would refute the whole identification above — reopen it then.
  //
  // THE EXCLUSION STANDS, on reasons that are per-surface and worth keeping distinct (#1312 will
  // need them separated):
  //   - scoped slot: it is a single WINNER slot, so letting a non-model bucket win would displace
  //     a real model bucket. (The slot itself no longer implies "weekly" — it records
  //     `window_seconds`, see the note above — so "it would assert a weekly limit" is NOT the
  //     reason.)
  //   - 7d chart: the chart draws plan-quota guide lines, which mean nothing for an allowance that
  //     is not the plan's quota.
  //   - feature-limit card: it frames its number as one of the account's per-feature LIMITS, and
  //     an independent fallback allowance is not one.
  // It is NOT excluded for being unnameable any more — it has a name now; display is #1312.
  // The list itself is module-scope and EXPORTED (see NON_MODEL_LIMIT_NAMES above).
  const isModelBucket = (b) => NON_MODEL_LIMIT_NAMES.indexOf(b.name) < 0;
  // Usable percent is required to WIN, not just to be returned. The old code tested it after
  // choosing, so a weekly bucket with a junk percent produced null and hid a perfectly good
  // sibling. parseAdditionalLimits already drops those, so this is defence in depth.
  const models = additionalLimits.filter((b) => isModelBucket(b) && typeof b.used === 'number');
  if (!models.length) return null;
  // `windowSeconds` arrives normalized (parseAdditionalLimits → windowSpan), so a positive number
  // here means a span the SERVER will also accept. Re-checking `> 0` keeps a hand-built object in
  // a test from asserting a contract the pipeline cannot actually produce.
  const isKnownSpan = (b) => typeof b.windowSeconds === 'number' && b.windowSeconds > 0;
  const weekly = models.find((b) => isKnownSpan(b) && b.windowSeconds >= WINDOW_SPLIT_SECONDS);
  // The one behaviour change: no weekly bucket no longer means "store nothing". The row records
  // the window length now, so a 5h (or spanless) bucket can ride the slot without implying 7d.
  const chosen = weekly || models[0];
  return {
    utilization: chosen.used,
    resets_at: chosen.resetsAt || null,
    model: chosen.name || null,
    // 🔴 The whole point. Without this the server stores a 5h bucket's utilization in a slot named
    // seven_day_* with no way to tell, which is the mis-persist the old guard existed to prevent.
    window_seconds: isKnownSpan(chosen) ? chosen.windowSeconds : null,
  };
}

// Reset-credit summary from the `/wham/usage` response we already fetch (#2092) → { summary, passes }
// (ResetPassSummary / ResetPass[], bg/reset-pass-model.js). Pure; never throws.
//
// The block carries counts only — `{available_count, applicable_available_count}`. Kinds and
// expiry live in the separate `/wham/rate-limit-reset-credits` detail, so here `by_kind` stays all
// zero, `next_expires_at` null and `passes` empty; `available` is the provider's own total
// (it cannot exclude *_shadow credits — only the detail can tell them apart).
//
// 🔴 「모름」 IS NOT 0장. An absent block, or a count that is not a non-negative integer, is
// known:false — a missing field must not render as "you hold no passes".
export function parseChatGPTResetSummary(usage, now = Date.now()) {
  try {
    const rc = usage?.rate_limit_reset_credits;
    if (!rc || typeof rc !== 'object' || Array.isArray(rc) || !isPassCount(rc.available_count)) {
      return { summary: unknownResetPassSummary('chatgpt', now), passes: [] };
    }
    return {
      summary: {
        provider: 'chatgpt',
        known: true,
        available: rc.available_count,
        // Meaning inferred ("passes that would help right now") — kept raw, not reinterpreted.
        usable_now: isPassCount(rc.applicable_available_count) ? rc.applicable_available_count : null,
        by_kind: emptyResetPassKinds(),
        next_expires_at: null,
        blocked_by_other: false,
        cooldown_until: null,
        observed_at: now,
        eligible: null,
        ineligible_reason: null,
        // Kinds come only from the detail endpoint (mergeChatGPTResetDetail flips this).
        kinds_known: false,
        usable_by_kind: emptyUsableKinds(),
        tickets: [],
      },
      passes: [],
    };
  } catch {
    return { summary: unknownResetPassSummary('chatgpt', now), passes: [] };
  }
}

// ── Reset-credit DETAIL (`GET /backend-api/wham/rate-limit-reset-credits`, #2092 P1-4) ──────────
// reset_type → our kind (docs/plans/usage-reset-passes.md §2). Anything else — `*_shadow` (applies
// to nothing) or a type we have not seen — is `unknown`: kept for observation, never shown or summed.
const CHATGPT_RESET_TYPE_KIND = {
  codex_rate_limits: 'full',
  codex_five_hour: 'five_hour',
  codex_weekly: 'weekly',
};
// The slots each kind clears, in our ChatGPT slot names (classifyWindows: 300 min → five_hour,
// 10080 min → seven_day). A Free/Go 30-day window is not a `codex_weekly` target (§1.2).
const CHATGPT_KIND_CLEARS = {
  full: [FIVE_HOUR_SLOT, 'seven_day'],
  five_hour: [FIVE_HOUR_SLOT],
  weekly: ['seven_day'],
  unknown: [],
};
const CHATGPT_CREDIT_AVAILABLE = 'available';
// reset_type is a provider enum; only an enum-shaped token is kept as raw_type.
const CHATGPT_RESET_TYPE_RE = /^[a-z0-9_]{1,60}$/;
const CHATGPT_PASS_KEY_PREFIX = 'cg_';

const isIsoTime = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));

// FNV-1a 32-bit → 8 hex chars. Not security: it only keeps the credit's raw id out of storage while
// still letting P2 notice "a pass we have not seen before".
function chatgptPassKey(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return CHATGPT_PASS_KEY_PREFIX + h.toString(16).padStart(8, '0');
}

/**
 * The reset-credit detail → { passes: ResetPass[] } | null. Pure; never throws.
 *
 * Dropped: `is_supported_by_plan === false`, `status !== 'available'`, already expired.
 * Kept per credit: kind (from reset_type), expiry, a hash of the id. 🔴 Never kept: the raw id,
 * `title` / `description` (locale display strings), `profile_*`.
 * null = unreadable (top level or ANY credit malformed) — the caller keeps the summary as it was
 * rather than claiming kinds it could not read.
 */
export function parseChatGPTResetDetail(json, now = Date.now()) {
  try {
    if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray(json.credits)) return null;
    const passes = [];
    for (const c of json.credits) {
      if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.id !== 'string' || !c.id
        || typeof c.reset_type !== 'string' || !isIsoTime(c.expires_at)) {
        return null;
      }
      if (c.is_supported_by_plan === false || c.status !== CHATGPT_CREDIT_AVAILABLE) continue;
      if (Date.parse(c.expires_at) <= now) continue;
      const kind = CHATGPT_RESET_TYPE_KIND[c.reset_type] || 'unknown';
      passes.push({
        provider: 'chatgpt',
        kind,
        clears: [...CHATGPT_KIND_CLEARS[kind]],
        left: 1,
        total: 1,
        starts_at: isIsoTime(c.granted_at) ? c.granted_at : null,
        expires_at: c.expires_at,
        usable_now: null,
        requires_limit: null,
        pass_key: chatgptPassKey(c.id),
        raw_type: CHATGPT_RESET_TYPE_RE.test(c.reset_type) ? c.reset_type : 'other',
      });
    }
    // `total` counts every credit BEFORE exclusion — the merge checks it against the summary.
    // `availableCount` is the detail response's own count: the merge requires it to EQUAL the
    // summary's, so a detail answered for another account (the active workspace switched between
    // the two GETs — batch review 1.55.0) is not folded into this account's summary.
    return { passes, total: json.credits.length, availableCount: isPassCount(json.available_count) ? json.available_count : null };
  } catch {
    return null;
  }
}

/**
 * Fold a parsed detail into the `/wham/usage` summary → a new ResetPassSummary. Pure.
 *
 * The detail is authoritative for counts: `available` is recomputed from it, which drops the
 * `*_shadow` credits the summary's `available_count` cannot tell apart.
 *
 * 🔴 …but only a detail that can explain the summary. Every available credit is in the detail's
 * list (excluded ones included), so fewer credits in total than `available_count` is a
 * contradiction — a partial or wrong-account answer. Merging it would turn held passes into a
 * known 0장 (Codex 1R); the summary is kept as it was instead (kinds_known stays false). A
 * shadow-only list with a matching total is NOT a contradiction and merges to 0 held. Passes that expired since
 * the detail was fetched are dropped here, at `now`.
 *
 * usable_by_kind: the provider gives one applicable count, not per credit. It is assigned to kinds
 * only when that is unambiguous — every held pass is applicable, or only one kind is held (then
 * min(applicable, held)). Otherwise 0: canClearNow must not promise a kind the count may not mean.
 */
export function mergeChatGPTResetDetail(summary, detail, now = Date.now()) {
  if (summary?.known !== true || !detail || !Array.isArray(detail.passes)) return summary;
  if (!isPassCount(detail.total) || detail.total < summary.available) return summary;
  // Same account check: both endpoints report the held count; a mismatch (or a stored detail from
  // before this field) is not merged — the summary stays as it was (kinds unknown, 「N장 보유」).
  if (detail.availableCount !== summary.available) return summary;
  const live = detail.passes.filter((p) => isIsoTime(p?.expires_at) && Date.parse(p.expires_at) > now);
  const byKind = emptyResetPassKinds();
  let available = 0;
  let nextExpires = null;
  for (const p of live) {
    const kind = Object.hasOwn(byKind, p.kind) ? p.kind : 'unknown';
    byKind[kind] += 1;
    if (kind === 'unknown') continue;
    available += 1;
    if (nextExpires === null || Date.parse(p.expires_at) < Date.parse(nextExpires)) nextExpires = p.expires_at;
  }
  const usableByKind = emptyUsableKinds();
  const applicable = isPassCount(summary.usable_now) ? summary.usable_now : 0;
  const heldKinds = Object.keys(usableByKind).filter((k) => byKind[k] > 0);
  if (applicable > 0 && applicable >= available) {
    for (const k of heldKinds) usableByKind[k] = byKind[k];
  } else if (applicable > 0 && heldKinds.length === 1) {
    usableByKind[heldKinds[0]] = Math.min(applicable, byKind[heldKinds[0]]);
  }
  return {
    ...summary,
    available,
    by_kind: byKind,
    next_expires_at: nextExpires,
    kinds_known: true,
    usable_by_kind: usableByKind,
    tickets: ticketsFromPasses(live, now),
  };
}

// ── VAT verdict of the personal ChatGPT subscription (#2157) ─────────────────────────────────────
// Source: `GET /backend-api/payments/billing_info?account_id=<UUID>` — what chatgpt.com/settings/billing
// shows as 「세금 식별 번호」. A tax ID on the account = VAT not charged (reverse charge).
// 🪤 NOT the plan-change preview: its `tax_amount` was 0 for everyone (1.55.5 data: 27 members paying
// VAT on Claude read `none` there), so it says nothing about the business number.
// 🔴 Call with the accounts/check account id (UUID), as the billing page does.

// Personal paid tiers. Team/Business seats are billed to the company.
const CHATGPT_VAT_PLANS = ['go', 'plus', 'prolite', 'pro'];

// `/wham/usage` — the active account's usage, and the id the team-sharing policy keys that account by.
export const CHATGPT_USAGE_PATH = '/backend-api/wham/usage';
/** The org key a `/wham/usage` response files the ACTIVE account under (sometimes a `user-…` id, which
 * accounts/check never carries — so the two cannot be compared directly). */
export function chatgptUsageAccountId(usage) {
  return usage?.account_id || usage?.user_id || 'unknown';
}

/**
 * The member's own personal account in an accounts/check response, or null. `paidOnly` keeps only a
 * paid personal subscription (VAT); without it any personal account counts (the training-data setting,
 * #1889 — Free accounts are the ones most likely to have it ON).
 * @returns {{ accountId: string, planType: string, isDefault: boolean } | null}
 */
export function pickChatGPTPersonalAccount(data, { paidOnly = false } = {}) {
  const accounts = data?.accounts;
  if (!accounts || typeof accounts !== 'object') return null;
  const defaultId = accounts.default?.account?.account_id || null;
  for (const [key, a] of Object.entries(accounts)) {
    if (key === 'default') continue;               // an alias of a real entry
    const acc = a?.account;
    if (!acc || acc.structure !== 'personal' || acc.is_deactivated) continue;
    if (paidOnly) {
      if (!CHATGPT_VAT_PLANS.includes(acc.plan_type)) continue;
      const ent = a.entitlement || {};
      if (!ent.has_active_subscription || ent.is_active_subscription_gratis) continue;
    }
    if (typeof acc.account_id !== 'string' || !acc.account_id) continue;
    return { accountId: acc.account_id, planType: acc.plan_type, isDefault: acc.account_id === defaultId };
  }
  return null;
}

/** The member's own paid personal account in an accounts/check response, or null. */
export function pickChatGPTVatAccount(data) {
  return pickChatGPTPersonalAccount(data, { paidOnly: true });
}

/**
 * Verdict from billing_info, with the billing country. Tax ID present → 'none'; no tax ID → 'charged'
 * ("no business tax ID on file" — in Korea that always means 10% VAT). Abroad, no tax ID does not prove
 * VAT applies, so the country rides along and the server decides where a verdict is shown (Korea only,
 * #2157 10-07) — collecting abroad keeps the option to widen that later. No tax ID and no readable country
 * → null (undecidable: the verdict could not be placed). Unreadable body → undefined (a failed read).
 * Only the verdict and the country code leave this function — never the number or the address.
 * @returns {{ status: 'charged'|'none', country: string|null } | null | undefined}
 */
export function parseChatGPTBillingInfo(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return undefined;
  const raw = info.address && typeof info.address === 'object' ? info.address.country : null;
  const country = typeof raw === 'string' && /^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : null;
  const tax = info.tax_id;
  if (tax != null) {
    // A tax ID entry whose value we cannot read is an unreadable answer, not "no tax ID" (Codex — a
    // malformed `value` must not turn into a confident 'charged').
    if (typeof tax !== 'object' || typeof tax.value !== 'string' || !tax.value.trim()) return undefined;
    return { status: 'none', country };
  }
  return country ? { status: 'charged', country } : null;
}

// ─── Pro-model use signal (#2332 U8, step 1) ───
// Whether the member uses the models only a Pro plan offers — the evidence an automatic Pro → Plus
// downgrade must respect. Read from `GET /backend-api/settings/user` → settings.last_used_model_config
// (a settings API, no conversations). Measured 2026-10-12 (Plus account that used to be Pro):
//   slugs:  { web: 'gpt-6-thinking', default: 'gpt-6-thinking', android_app: 'gpt-6' } — picked NOW
//   juices: { default: { 'gpt-6-pro': 'standard', 'gpt-5-6-pro': 'standard', … } }  — EVER picked
//           (no time, no count; old models stay)
// Only two booleans leave this function — never a model name.

/** A Pro-only model slug: a `pro` TOKEN between hyphens (`gpt-6-pro`, `o1-pro`, `gpt-6-pro-x`), never a
 *  substring — `prolite` (a plan) or `prompt-…` must not count. */
const PRO_MODEL_SLUG_RE = /(?:^|-)pro(?:-|$)/i;
export function isProModelSlug(slug) {
  return typeof slug === 'string' && PRO_MODEL_SLUG_RE.test(slug);
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * settings/user → `{ pro_used, pro_selected }`, each true / false / null (null = that part of the
 * answer was missing or unreadable — kept apart from false so the server can measure how often the
 * shape is absent per plan). An unreadable body (no `settings` object) → undefined: a failed read,
 * nothing to send.
 * @returns {{ pro_used: boolean|null, pro_selected: boolean|null } | undefined}
 */
export function parseChatGPTProModelSignal(data) {
  const settings = isPlainObject(data) ? data.settings : null;
  if (!isPlainObject(settings)) return undefined;
  const cfg = settings.last_used_model_config;
  const juices = isPlainObject(cfg) && isPlainObject(cfg.juices) ? cfg.juices : null;
  const slugs = isPlainObject(cfg) && isPlainObject(cfg.slugs) ? cfg.slugs : null;
  return {
    pro_used: juices
      ? Object.values(juices).some((surface) => isPlainObject(surface) && Object.keys(surface).some(isProModelSlug))
      : null,
    pro_selected: slugs ? Object.values(slugs).some(isProModelSlug) : null,
  };
}

// The `.chatgpt.com`-wide cookie naming the web app's active account: 'personal' for the personal
// account, the workspace's account UUID otherwise (measured 2026-10-26: a switch reloads the page and
// /wham/usage already answers for the new account right after). bg/providers.js collects on a change.
export const CHATGPT_ACCOUNT_COOKIE = '_account';
/** True when this cookie change is a ChatGPT account switch we should collect for. Pure. */
export function isChatGPTAccountSwitch(info, lastSeen) {
  const c = info && info.cookie;
  if (!c || info.removed || c.name !== CHATGPT_ACCOUNT_COOKIE) return false;
  if (typeof c.domain !== 'string' || !/(^|\.)chatgpt\.com$/.test(c.domain)) return false;
  return typeof c.value === 'string' && c.value !== '' && c.value !== lastSeen;
}

/**
 * A JWT's `exp` as unix milliseconds, or null when it cannot be read. Reads the payload only — no
 * signature check (the provider is the one that validates it); used to bound how long a kept bearer
 * is retried (#2620). Pure; never throws.
 */
export function decodeJwtExpiry(token) {
  try {
    if (typeof token !== 'string') return null;
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    const exp = json && json.exp;
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}
