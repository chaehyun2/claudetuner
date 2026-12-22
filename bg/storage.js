import { extTokenScope, extTokenEmail, extTokenEmailRaw, extTokenSrc } from './ext-token-claims.js';
import { DEFAULT_INTERVAL_MINUTES, DEFAULT_SERVER_URL, ALARM_NAME, AUTH_BLOCK_BACKOFF_BASE_MS, AUTH_BLOCK_BACKOFF_CAP_MS, TOKEN_RETRY_BASE_MS, TOKEN_RETRY_MAX_ATTEMPTS, TOKEN_RETRY_COOLDOWN_MS } from './constants.js';
import { withStorageLock } from './serialize.js';
import { appendPoint, readHistory, HISTORY_UPDATED } from './usage-history-db.js';
import { noteServerFailure, noteServerSuccess } from './send-gate.js';
import { noteUpgradeRequired, isUpgradePostSuppressed, isUpgradeBlocked, clearUpgradeBlocked } from './upgrade-gate.js';
// badge.js does NOT import this module (it pulls only upgrade-gate + i18n), so this direction
// is safe. Routing the account-deleted paint through updateBadgeError() keeps the icon and the
// badge in one place — see #994.
import { updateBadgeError } from './badge.js';
import { applyServerCadence } from './cadence-config.js';
import { SILENT_OPT_OUT_KEY, SILENT_OFFER_KEY } from './silent-relogin.js';

export async function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(
      {
        serverUrl: DEFAULT_SERVER_URL,
        intervalMinutes: DEFAULT_INTERVAL_MINUTES,
        intervalExplicitlySet: false,
        optimizationMode: 'notify_only',
        selectedOrgId: null,
      },
      resolve
    );
  });
}

// `lastStatus` is the CLAUDE collector's status object, but it is also the only container the
// per-provider recommendation map (`recommendations_by_provider`, written by postSnapshot below)
// has ever lived in. Several Claude paths in bg/collect.js rewrite lastStatus as a FRESH object
// literal — carrying `recommendation` forward by hand but not the map — so every Claude alarm tick
// silently deleted the ChatGPT/Gemini recs that a provider POST had just stored.
//
// Preserving the map HERE, at the single choke point, rather than at each call site, is the point:
// patching the writers that exist today leaves the NEXT writer to rediscover the bug, which is
// exactly how this defect class kept recurring. A caller that genuinely means to drop the map can
// pass it explicitly (an own `recommendations_by_provider` key wins, including `undefined` via
// hasOwnProperty), and `setStatus(null)` still clears everything — background.js relies on that.
// Pinned by test/rec-delivery-guard.mjs.
export async function setStatus(status) {
  if (status && typeof status === 'object'
      && !Object.prototype.hasOwnProperty.call(status, 'recommendations_by_provider')) {
    const prev = await getLastStatus();
    if (prev && prev.recommendations_by_provider) {
      status = Object.assign({}, status, {
        recommendations_by_provider: prev.recommendations_by_provider,
      });
    }
  }
  return chrome.storage.local.set({ lastStatus: status });
}

export async function getLastStatus() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ lastStatus: null }, (result) => {
      resolve(result.lastStatus);
    });
  });
}

// Org-less bucket key. Must equal REC_ORG_NONE in worker/src/services/snapshot-service.ts and the
// literal in ui/org-selector.js — a runtime boundary, so the guard asserts the three agree.
export const REC_ORG_NONE = '-';

// === EXT REC INVALIDATION: BEGIN (pinned by test/rec-delivery-guard.mjs) ===
// setStatus() preserves `recommendations_by_provider` across every ordinary status write. That
// fixed rec LOSS (a Claude alarm tick used to wipe the ChatGPT rec), but preservation with no
// expiry is the opposite failure: a rec can outlive the signal it was computed from.
//
// Concretely: sign out of ChatGPT and collectChatGPT() returns no orgs, mergeChatGPTOrgs() leaves
// the previously-collected orgs in place, and the popup happily renders yesterday's downgrade —
// a confident recommendation with nothing behind it. That is THE invariant of this feature broken
// in slow motion: the current signal is MISSING, and missing means insufficient_data, never "keep
// showing the old answer" (docs/SPEC-chatgpt-plan-rec.md).
//
// So preservation must survive an ordinary status write but NOT a lost signal. This reconciles the
// stored map against what a provider collection just observed, at the one place that observation
// lands. Deliberately a reconciler rather than invalidation calls sprinkled at each call site: the
// same reasoning that put preservation in setStatus(). A new collector inherits the behaviour.
//
// Three ways a rec becomes stale, all handled here:
//   1. provider signed out / unreadable  → NO orgs observed → drop the provider's whole map
//   2. org no longer collected           → drop that org's entry
//   3. plan changed under the rec        → drop it; it judged a plan the user no longer holds
//
// Claude is exempt: it does not use this map (it writes the legacy single `recommendation` slot),
// and its own staleness is handled by setStatus(null) on the auth-failure paths in background.js.
export async function reconcileProviderRecs(provider, orgs) {
  if (!provider || provider === 'claude') return;
  const cur = await getLastStatus();
  const byProv = cur && cur.recommendations_by_provider;
  if (!byProv || !byProv[provider]) return; // nothing stored for this provider

  const observed = Array.isArray(orgs) ? orgs : [];
  const next = Object.assign({}, byProv);

  if (!observed.length) {
    // (1) The signal is gone, not merely quiet. Note this is the case where collectedOrgs still
    // holds the stale org, so the popup WOULD still render a row for it — dropping the rec is the
    // only thing standing between the user and a stale downgrade.
    delete next[provider];
  } else {
    const livePlanByOrg = new Map(observed.map((o) => [(o && o.uuid) || REC_ORG_NONE, o && o.plan]));
    const kept = {};
    for (const [orgKey, rec] of Object.entries(byProv[provider])) {
      if (!livePlanByOrg.has(orgKey)) continue;                          // (2)
      if (!_recMatchesPlan(rec, livePlanByOrg.get(orgKey))) continue;    // (3)
      kept[orgKey] = rec;
    }
    if (Object.keys(kept).length) next[provider] = kept;
    else delete next[provider];
  }

  // An OWN `recommendations_by_provider` key wins over setStatus()'s preservation — that escape
  // hatch is documented above and is exactly what a deliberate drop needs.
  await setStatus(Object.assign({}, cur, { recommendations_by_provider: next }));
}

// Did this rec judge the plan the org currently holds? The rec carries the plan it was computed
// against (`current_plan`, preserved through the server's formatForExtension shim on both
// branches).
//
// 🔴 THE TWO "NO PLAN" CASES ARE NOT THE SAME, and telling them apart is the whole of this
// function (#1434). The caller already separates them and this must not re-merge them:
//
//   org not in `livePlanByOrg`      → not collected this cycle. Handled by (2) above, never here.
//   org IS in the map, plan falsy   → COLLECTED, and the collector positively reports it cannot
//                                     read this workspace's tier.
//
// A missing BASIS is still kept: a rec that predates the `current_plan` field says nothing about
// change, and invalidating on that would silently delete good recs — the bug this area started
// with. But a missing LIVE plan on an org we DID collect is the opposite: we cannot confirm the
// user still holds the plan this advice was computed against, and this module's own invariant
// (see the header, and docs/SPEC-chatgpt-plan-rec.md) is that a missing current signal means
// insufficient_data, NEVER "keep showing the old answer".
//
// 🪤 This line did not change behaviour until 1.29.76, and that is exactly why it is dangerous:
// `chatgptWorkspacePlan()` used to fabricate 'Free' rather than report null, so `!livePlan` was
// effectively dead for ChatGPT. Making the producer honest gave this untouched branch a new
// meaning. Found by the pre-release batch review, reproduced end to end: a workspace that had
// cached a "downgrade from Pro 20x" kept rendering it — pricing link and all — after becoming an
// extra roster entry whose plan we can no longer read.
//
// 🔑 NOT the same question as a null `recommendation` in a POST response (see the ingest handler
// below): that is an ordinary cache miss and must NOT invalidate anything.
function _recMatchesPlan(rec, livePlan) {
  const basis = rec && rec.current_plan;
  if (!basis) return true;
  if (!livePlan) return false;
  return String(basis).trim().toLowerCase() === String(livePlan).trim().toLowerCase();
}
// === EXT REC INVALIDATION: END ===

// Usage history (kept for 30 days; sparkline only shows 24h). Lives in IndexedDB since #1957 — see
// bg/usage-history-db.js for why it left chrome.storage.local.
export async function appendUsageHistory(point) {
  if (!(await appendPoint(point))) return;
  // The popup used to redraw on the storage write; IndexedDB fires no event, so say it. No open
  // page is the normal case (sendMessage rejects then), never an error.
  try { chrome.runtime.sendMessage({ type: HISTORY_UPDATED })?.catch?.(() => {}); } catch { /* no listener */ }
}

// RETIRED (2026-09-01, #1081): mergeServerSnapshots lived here and merged server snapshot rows
// into local usageHistory. Its only caller was the history backfill in bg/collect.js, which was
// dead end-to-end for four months and has been removed — see the retirement note there for why
// reviving it was rejected on measurement rather than taste.

export async function getUsageHistory() {
  return readHistory();
}

// --- Gemini metered-usage stickiness ---
// planId=2 is returned for BOTH genuine Google Workspace seats (usage pinned at 0%,
// truly unlimited) AND consumer paid accounts (e.g. AI Pro, real metered usage). The
// plan label alone can't tell them apart, so a plan-based no-limits check wrongly hides
// real usage for consumer accounts. Records, per provider account, whether we've EVER
// observed real (>0) utilization; once seen, the account is metered forever. Returns
// true if this account has ever been metered (so the caller can clear noLimits).
export async function recordGeminiMetered(accountId, hasUsageNow) {
  if (!accountId) return hasUsageNow;
  return new Promise((resolve) => {
    chrome.storage.local.get({ geminiMeteredSeen: {} }, (result) => {
      const seen = result.geminiMeteredSeen || {};
      if (seen[accountId]) { resolve(true); return; }
      if (!hasUsageNow) { resolve(false); return; }
      seen[accountId] = true;
      chrome.storage.local.set({ geminiMeteredSeen: seen }, () => resolve(true));
    });
  });
}

// --- Gemini Workspace seat whose usage Google withholds (1007, #3015/#3047) ---
// A denied usage answer is kept as a plan-only "Work" snapshot only when the policy RPC shows a
// Workspace seat — which needs a second RPC AND an identity match every cycle, and ~6.6% of cycles
// lost one of the two (1.56.31). So a seat CONFIRMED Workspace is remembered by its Google id and the
// memory stands in for a policy read that failed or could not be verified. A verified consumer
// policy erases it; it also lapses after GEMINI_DENIED_WS_TTL_MS without a fresh confirmation.
// action: 'lookup' → whether remembered · 'remember' → store/refresh · 'forget' → erase.
const GEMINI_DENIED_WS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 🔴 ONE QUEUE for every read-modify-write of this map (#3047 R1-B2): two accounts collected at once
// would each read the same map and the later write would restore an entry the earlier one erased.
let geminiDeniedWsQueue = Promise.resolve();
// 🔴 ORDER BY OBSERVATION, NOT BY ARRIVAL (deploy-1.56.32 R1-B1): two overlapping collections of the
// same account can finish out of order — an OLDER Workspace answer arriving after a NEWER consumer
// read would re-store what the consumer read erased. Each remember/forget carries `seq`, taken from
// geminiObservationSeq() when its policy RPC was SENT; a remember whose seq is not newer than the
// newest consumer read is dropped. A counter, not the wall clock: a clock that steps back must not
// reorder observations. In memory only: the race lives inside one worker lifetime, and forget must
// not write an entry for every consumer account on every cycle. The wall clock is only the TTL.
let geminiObsSeq = 0;
export function geminiObservationSeq() { return ++geminiObsSeq; }
const geminiConsumerSeenSeq = new Map();
export function rememberGeminiDeniedWorkspace(googleId, action, now = Date.now(), seq = null) {
  if (!googleId) return Promise.resolve(false);
  const run = geminiDeniedWsQueue.then(() => geminiDeniedWorkspaceOp(googleId, action, now, seq));
  geminiDeniedWsQueue = run.catch(() => {});
  return run;
}
function geminiDeniedWorkspaceOp(googleId, action, now, seq) {
  const consumerSeq = geminiConsumerSeenSeq.get(googleId) || 0;
  if (action === 'forget' && Number.isFinite(seq)) geminiConsumerSeenSeq.set(googleId, Math.max(consumerSeq, seq));
  if (action === 'remember' && Number.isFinite(seq) && seq <= consumerSeq) return Promise.resolve(false);
  return new Promise((resolve) => {
    chrome.storage.local.get({ geminiDeniedWorkspace: {} }, (result) => {
      const map = result.geminiDeniedWorkspace || {};
      if (action === 'lookup') {
        const at = map[googleId];
        resolve(Number.isFinite(at) && now - at < GEMINI_DENIED_WS_TTL_MS);
        return;
      }
      if (action === 'remember') map[googleId] = now;
      else if (action === 'forget') { if (!(googleId in map)) { resolve(false); return; } delete map[googleId]; }
      else { resolve(false); return; }
      chrome.storage.local.set({ geminiDeniedWorkspace: map }, () => resolve(action === 'remember'));
    });
  });
}

// --- Gemini Ultra sub-tier stickiness ---
// AI Ultra 5x and 20x share one policy; the sub-tier is derived from the quota (remaining
// window value). That quota signal is OPTIONAL and may go away — if it does, we must still
// serve the right multiplier. So we remember the last resolved sub-tier per account: pass the
// freshly-derived value to persist it, or pass null to look up the remembered one. Returns the
// effective sub-tier ('AI Ultra 5x' | 'AI Ultra 20x' | null when never determined).
// `seq` (optional) = geminiObservationSeq() taken before the usage RPC: a fresh sub-tier from an
// OLDER collection that finishes late is not stored (#4065 R2-B2); the remembered value is returned.
// 🔴 ONE QUEUE for this map's read-modify-write: two accounts collected at once would each read the
// same map and the later write would restore the other's old sub-tier (#4084 R1-B2).
const geminiUltraTierSeq = new Map();
let geminiUltraTierQueue = Promise.resolve();
export function rememberGeminiUltraTier(accountId, freshSub, seq = null) {
  if (!accountId) return Promise.resolve(freshSub || null);
  if (freshSub && Number.isFinite(seq)) {
    if (seq < (geminiUltraTierSeq.get(accountId) || 0)) freshSub = null;
    else geminiUltraTierSeq.set(accountId, seq);
  }
  const run = geminiUltraTierQueue.then(() => geminiUltraTierOp(accountId, freshSub));
  geminiUltraTierQueue = run.catch(() => {});
  return run;
}
function geminiUltraTierOp(accountId, freshSub) {
  return new Promise((resolve) => {
    chrome.storage.local.get({ geminiUltraTier: {} }, (result) => {
      const map = result.geminiUltraTier || {};
      if (!freshSub) { resolve(map[accountId] || null); return; }        // no quota this cycle → remembered
      if (map[accountId] === freshSub) { resolve(freshSub); return; }    // unchanged
      map[accountId] = freshSub;
      chrome.storage.local.set({ geminiUltraTier: map }, () => resolve(freshSub));
    });
  });
}

// #4065: the tier the QUOTA last showed for each Google account, with the verified policy list it
// was read under ('' when the policy was known, unverified or missing). A cycle with an unknown
// policy name and NO readable quota (both windows spent) uses it instead of the planId map (#2706)
// — only when its own verified policy list equals the stored one. Every cycle with a fresh quota
// tier records, so any plan change the quota shows (under any name) replaces the entry.
// action: 'record' (policy, tier, seq) · 'lookup' (policy) → the tier or null. `seq` is taken
// before the usage RPC (the quota's own request), not the policy RPC.
// 🔴 ONE QUEUE and ONE KEY PER ACCOUNT: two accounts collected at once never share a read-modify-
// write (each writes only its own key), and the queue orders writes of the same account.
// 🔴 ORDER BY OBSERVATION: `seq` is geminiObservationSeq() taken when the usage RPC was sent; a
// record older than the account's newest record is dropped (an older collection finishing late).
// In memory like the Workspace memory's order: the race lives inside one worker lifetime.
let geminiQuotaTierQueue = Promise.resolve();
const geminiQuotaTierSeq = new Map();
const geminiQuotaTierKey = (googleId) => `geminiQuotaTier:${googleId}`;
export function rememberGeminiQuotaTier(googleId, action, policy = '', tier = null, seq = null) {
  if (!googleId) return Promise.resolve(null);
  const run = geminiQuotaTierQueue.then(() => geminiQuotaTierOp(googleId, action, policy, tier, seq));
  geminiQuotaTierQueue = run.catch(() => {});
  return run;
}
function geminiQuotaTierOp(googleId, action, policy, tier, seq) {
  const key = geminiQuotaTierKey(googleId);
  if (action === 'record') {
    if (!tier) return Promise.resolve(null);
    const last = geminiQuotaTierSeq.get(googleId) || 0;
    if (Number.isFinite(seq)) {
      if (seq < last) return Promise.resolve(null);
      geminiQuotaTierSeq.set(googleId, seq);
    }
  } else if (action !== 'lookup') return Promise.resolve(null);
  return new Promise((resolve) => {
    chrome.storage.local.get({ [key]: null }, (result) => {
      // deploy-1.59.16 R1-B2: a failed read calls back with no result — never throw here (the promise would never settle
      // and the shared collect / account switch would wait on it forever).
      const prev = result ? result[key] : null;
      if (action === 'lookup') { resolve(prev && policy && prev.policy === policy ? prev.tier : null); return; }
      if (prev && prev.policy === policy && prev.tier === tier) { resolve(tier); return; }
      // A cycle whose policy was not read ('') but whose quota shows the SAME tier changes nothing:
      // the stored policy list stays (R2-B3). A different tier always replaces it (R1-B2).
      if (prev && !policy && prev.tier === tier) { resolve(tier); return; }
      chrome.storage.local.set({ [key]: { policy, tier } }, () => resolve(tier));
    });
  });
}

// --- ext_token management (per-user JWT for server auth) ---

export async function getExtToken() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ extToken: null }, (r) => resolve(r.extToken));
  });
}

// Stable per-installation id (effectively per browser profile, since
// chrome.storage.local is profile-scoped). Created once, then persisted. Sent
// with each snapshot so the server can attribute snapshots to a specific install
// and measure multi-browser usage (distinct install_id per user_email) — needed
// to decide whether server-side dedup can be removed.
//
// Memoized per service-worker instance: the 4 payloads in one cycle (and any
// overlapping cycle in the same SW) share one in-flight read-or-create, so they
// can't each generate a different UUID before the first persists (which would
// transiently overcount one install as several). Reset on failure so a transient
// storage error doesn't poison the cache forever.
let _installIdPromise = null;
export function getOrCreateInstallId() {
  if (!_installIdPromise) {
    _installIdPromise = (async () => {
      const { install_id } = await chrome.storage.local.get('install_id');
      if (install_id) return install_id;
      // 12 hex chars (48-bit). Only needs to distinguish a handful of installs
      // per user_email (we always group by it), so a full 36-char UUID is wasteful
      // on every snapshot row — this is ~1/3 the column size with collision odds
      // ~0 for a user's few browsers.
      const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
      await chrome.storage.local.set({ install_id: id });
      return id;
    })().catch((e) => { _installIdPromise = null; throw e; });
  }
  return _installIdPromise;
}

// Which `src` values mean "a human proved this identity". 🔴 It is a LIST, not a prefix rule, and
// every new server-side mint source has to be added here deliberately — the set decides whether an
// install that later loses its token is treated as "was authenticated" (show the login CTA) or
// "never was" (keep falling back to the shared key).
// `dash_claim` = the dashboard handoff where the provider label differed and the user confirmed the
// take (worker utils/ext-token.ts). It is exactly as proven as `dash_session` — same route, same
// verified 30-day session — so leaving it out would tell serverSyncWithheldReason() that a
// confirmed login never happened, and its install would silently fall back to the shared api_key
// instead of surfacing the CTA. Fail-open, hence not a break for the fleet that predates this
// build, but it is why the server change and this line ship together.
const PROVEN_SRC = new Set(['ext_google', 'ext_email', 'dash_session', 'dash_claim']);
/** A token a human login minted (full scope + a PROVEN_SRC) — what the server's login-proof routes accept. */
export function isLoginProvenToken(token) {
  return !!token && extTokenScope(token) === 'full' && PROVEN_SRC.has(extTokenSrc(token));
}

// ── One writer at a time (#2997, Codex R1-B1) ────────────────────────────────────────────────
// Every token persist goes through this chain, so a CONDITIONAL write (setExtTokenIf) can check
// the state and write in one step that no other login interleaves with. Without it, a click-free
// re-login whose server reply arrived late overwrote a manual sign-in that finished meanwhile.
// One service worker = one chain; the popup and dashboard paths all write from the background.
let _tokenWriteChain = Promise.resolve();
function withTokenWrite(fn) {
  const run = _tokenWriteChain.then(fn, fn);
  _tokenWriteChain = run.catch(() => {});
  return run;
}

export function setExtToken(token) {
  return withTokenWrite(() => writeExtToken(token));
}

/**
 * Persist `token` only if `predicate(state)` still holds at write time, then run `afterWrite`
 * inside the same turn of the chain (so the account record written with it cannot be overtaken by
 * another login's). Resolves true when written.
 * @param {string} token
 * @param {(st: {extToken: any, authBlocked: any, account_deleted: any, authSilentOptOut: any, loginCtaCollapsed: any, serverSyncPaused: any}) => boolean} predicate
 * @param {() => Promise<void>} [afterWrite]
 */
export function setExtTokenIf(token, predicate, afterWrite) {
  return withTokenWrite(async () => {
    const st = await chrome.storage.local.get({
      extToken: null, authBlocked: false, account_deleted: false,
      [SILENT_OPT_OUT_KEY]: false, loginCtaCollapsed: false, serverSyncPaused: false,
    });
    if (!predicate(st)) return false;
    await writeExtToken(token);
    if (afterWrite) await afterWrite();
    return true;
  });
}

async function writeExtToken(token) {
  // 🔴 `everHadProvenToken` means "this install has held a LOGIN-PROVEN token", and the
  // `scope === 'full'` test is the whole point — NOT "has held a token".
  //
  // The first draft set it for ANY token and was wrong in the one direction that matters (Codex
  // DEPLOY-BLOCKER): the server mints an `ingest` token by TOFU to anyone who POSTs with the
  // shared api_key, so a grandfathered user who never logged in holds one too. Marking them would
  // eventually withhold sync from ALMOST EVERY install — precisely the authentication enforcement
  // this change must not smuggle in (#767).
  //
  // Only login mints `full` (worker snapshots.ts: api_key TOFU is always 'ingest'). A scope-less
  // LEGACY token is deliberately NOT counted: it probably predates scopes and may well be login-
  // minted, but guessing wrong here withholds sync from a real user, so the unknown case stays
  // unmarked and keeps today's behaviour. Fail-open.
  //
  // Write-once: only ever `true`, never cleared. Clearing the TOKEN (clearExtToken, the 401
  // `ext_token_invalid` contract) leaves this standing — "has authenticated at least once" is a
  // fact about the install's HISTORY, and forgetting it is how a token loss goes back to silent.
  // 🔴 scope AND src. `full` alone is not proof: the server refreshes a LEGACY scope-less token
  // into `full` (snapshots.ts mintScope), so a grandfathered install that never logged in would be
  // marked and later have its sync withheld — the fail-CLOSED direction (Codex DEPLOY-BLOCKER).
  // `src` is only one of the PROVEN_SRC values when a human actually completed a login; it is
  // absent for legacy and 'api_key' for shared-key TOFU. Unknown stays unmarked = today's
  // behaviour. (The set was three values until 'dash_claim' joined it — count it from the set,
  // not from this sentence.)
  const proven = extTokenScope(token) === 'full' && PROVEN_SRC.has(extTokenSrc(token));
  await chrome.storage.local.set(proven ? { extToken: token, everHadProvenToken: true } : { extToken: token });
  // A token is now HELD, so any token-withheld retry episode is over. Clearing here — the one
  // place a token is ever persisted — rather than where a token is merely OBSERVED in a response:
  // simpleAuthedPost sees extra-org responses that carry `ext_token` and does NOT store them, so
  // clearing on observation would cancel the retry while the install stayed tokenless (Codex
  // review). This choke point also covers the login paths (verify-code / Google / dashboard
  // recovery), which should end an episode just as much as a TOFU mint does.
  // #2997: a stored token is a login, so a sign-out's "do not sign me back in"
  // (bg/silent-relogin.js SILENT_OPT_OUT_KEY) has done its job; the next sign-out sets it again.
  // …and a 「Continue as B」 offer (#3070) is answered: whoever signed in, it no longer applies.
  await chrome.storage.local.remove([TOKEN_RETRY_KEY, SILENT_OPT_OUT_KEY, SILENT_OFFER_KEY]);
}

// Token claim readers live in a leaf module (bg/ext-token-claims.js) so the popup can use
// them without importing this file's dependency chain. Re-exported so existing importers of
// storage.js keep working; imported too because setExtTokenNoDowngrade() calls extTokenScope
// locally (a bare `export ... from` would NOT create that local binding).
export { extTokenScope, extTokenEmail, extTokenEmailRaw, extTokenSrc };

/**
 * Persist a server-issued ext_token, but NEVER downgrade a login-proven `full` token
 * to an `ingest` one (Phase 2 단계 4, Fable review defense-in-depth). The server already
 * preserves scope on piggyback refresh (단계 2), but a client guard means a single stray
 * `ingest` refresh can't silently strip a logged-in user's `full` scope — which would
 * defeat the 단계-4 adoption gate. Use this for TOFU/refresh persists; the login flow
 * (verify-code) uses plain setExtToken since it is the authoritative `full` issuer.
 */
export async function setExtTokenNoDowngrade(token) {
  const current = await getExtToken();
  if (current && extTokenScope(current) === 'full' && extTokenScope(token) === 'ingest') {
    console.log('[Claude Tuner] kept full ext_token (refresh returned ingest — no downgrade)');
    return;
  }
  return setExtToken(token);
}

/**
 * Backfill `everHadProvenToken` from a token this install ALREADY holds.
 *
 * 🔴 WHY THIS IS NEEDED (Codex DEPLOY-BLOCKER, round 4). The flag is written by setExtToken(), so
 * it only appears on the next token WRITE. An install that updates to this build already holding a
 * login-proven token therefore has no flag; if that token is 401-cleared before the next refresh
 * lands, serverSyncWithheldReason() sees "grandfathered, no token, no flag" and returns null — the
 * shared-key fallback stays silent for exactly the user this change exists to protect.
 *
 * The window is one collection cycle (the piggyback refresh calls setExtToken on every successful
 * send), so this is a TRANSITION gap rather than a permanent one — but it lands on the population
 * whose token is dying, which is the population that hits it.
 *
 * Reads only; marks only when the stored token is provably login-minted. Never clears.
 */
export async function markProvenIfStored() {
  try {
    const { extToken, everHadProvenToken } = await chrome.storage.local.get(['extToken', 'everHadProvenToken']);
    if (everHadProvenToken === true || !extToken) return;
    if (extTokenScope(extToken) === 'full' && PROVEN_SRC.has(extTokenSrc(extToken))) {
      await chrome.storage.local.set({ everHadProvenToken: true });
    }
  } catch (_) { /* best effort: the next setExtToken marks it anyway */ }
}

export async function clearExtToken() {
  return chrome.storage.local.remove('extToken');
}

/**
 * The identity an ingest POST is attributed to. ONE implementation for all three collectors —
 * they each carried their own precedence, which is how Claude drifted into a different rule
 * from ChatGPT/Gemini (docs/DESIGN-authenticated-attribution.md).
 *
 * 🔑 THE RULE: identity comes from AUTHENTICATION; a provider's own email is only a label.
 * If this install proved it is A, everything it collects belongs to A — including providers
 * whose accounts are B and C. That inverts the old trust direction, in which the body email of
 * an UNAUTHENTICATED POST was taken as identity: the #179/#180 oracle, the [C1] guard and the
 * disclosure that killed D-2 all trace back to that one assumption.
 *
 * Priority:
 *  1. linkedCanonical — a verified `claudeAliasLink`. See the 🔴 note below: this outranks the
 *     token on purpose.
 *  2. ext_token email — the identity the SERVER minted for this install. `extTokenEmailRaw`
 *     checks issuer + expiry, so a stale token falls through instead of misattributing.
 *     🔴 …and it is the RAW accessor, not `extTokenEmail`. The latter lowercases for display;
 *     sending that instead made mixed-case accounts 403 against their own token forever (#830).
 *  3. accountCache.email — the Claude account. Legacy canonical, kept for installs with no
 *     token yet (their first POST is still api_key TOFU until 단계 6 removes that path).
 *  4. independentAccount.email — email-login identity for users with no Claude account.
 *  5. the provider's own email — TOFU last resort.
 *
 * 🔴 WHY A LINK OUTRANKS THE TOKEN (Codex review of PR #702 caught the inverse, with a runnable
 * repro). Linking does NOT refresh the token: `_finishEmailLink` (ui/render.js) only writes
 * `claudeAliasLink`, and `/api/auth/claude-link/verify` returns no token. So the moment after a
 * user links personal@ → work@, the install still holds a token bound to personal@ — valid, not
 * expired, so rule 2 happily returns it. Ranking the token first therefore UNDOES the link the
 * user just made, and it is stable, not transient: the server sees authedEmail === bodyEmail,
 * skips its alias lookup, and re-mints under personal@ every cycle. The user is told "Linked —
 * Claude usage will start syncing shortly" while nothing of the sort happens.
 * A verified link is itself a server-established fact (verify requires a valid token AND inbox
 * proof), so it is the NEWER authenticated statement — not an exception to "authentication
 * decides identity" but an application of it.
 *
 * 🔴 Rule 2 is what makes `user_aliases` unnecessary GOING FORWARD: an install that reports the
 * address its own token already names cannot hit ingest's 403 email mismatch, so it never falls
 * back to the shared api_key and never needs a link. It applies to installs with no link.
 */

/**
 * Pure precedence, split out so it can be tested by executing it rather than by regex-matching
 * this file. The first cut of the guard only pattern-matched, which is exactly why it could not
 * catch the link regression above.
 */
export function pickIngestIdentity({ linkedCanonical, tokenEmail, accountEmail, independentEmail, providerEmail }) {
  return linkedCanonical || tokenEmail || accountEmail || independentEmail || providerEmail || null;
}

/**
 * The verified cross-email link for THIS provider address, or undefined.
 *
 * Extracted 2026-08-06 (#834) because a second caller appeared: the heartbeat used to read
 * `accountCache.email` raw and skip the resolver entirely, which is how 23 accounts/day ended up
 * 403-ing on /api/heartbeat while their snapshots landed fine. Two call sites deriving a link the
 * same way is exactly the duplication that let the two paths drift apart in the first place.
 *
 * 🔴 The `claudeEmail === providerEmail` test is load-bearing, not a formality: a link belongs to
 * ONE claude.ai address, and returning it for a different one would re-point an install at an
 * account the user never linked from.
 */
export async function readLinkedCanonical(providerEmail) {
  if (!providerEmail) return undefined;
  const { claudeAliasLink } = await chrome.storage.local.get('claudeAliasLink');
  if (claudeAliasLink && claudeAliasLink.claudeEmail === providerEmail && claudeAliasLink.canonicalEmail) {
    return claudeAliasLink.canonicalEmail;
  }
  return undefined;
}

export async function resolveIngestIdentity(providerEmail, linkedCanonical) {
  const { extToken, accountCache, independentAccount } = await chrome.storage.local.get({
    extToken: null, accountCache: null, independentAccount: null,
  });
  return pickIngestIdentity({
    linkedCanonical,
    tokenEmail: extTokenEmailRaw(extToken),
    accountEmail: accountCache?.email,
    independentEmail: independentAccount?.email,
    providerEmail,
  });
}

/**
 * Race-safe token clear. Only clears if a Bearer token was sent AND the stored
 * token still matches that exact token. This prevents a late-arriving auth
 * failure from one request from deleting a freshly rotated token stored by
 * another concurrent request, and skips the clear entirely when the request
 * used API_KEY fallback (no Bearer sent).
 */
export async function clearExtTokenIfMatches(sentToken) {
  if (!sentToken) return false;
  const currentToken = await getExtToken();
  if (currentToken !== sentToken) return false;
  await clearExtToken();
  return true;
}

/**
 * Phase 2 단계 4 login-first gate. True when this install must NOT POST via the shared api_key:
 * it has no token AND was not grandfathered. Such installs show usage LOCALLY only, so no
 * ingest-token TOFU is minted for them. Existing users are grandfathered on 'update' (=== true);
 * any extToken (login or prior token) opens the gate.
 *
 * 🔴 THE ARRAY READ IS THE ORIGINAL FIX. This used to be
 * `get({ serverSyncGrandfathered: undefined, extToken: null })`, and Chrome DROPS an object-form
 * key whose default is `undefined` — measured 2026-08-01: a stored `false` came back as `{}`. So
 * the comparison could never be true and this gate never gated a single install. Banned repo-wide
 * by test/storage-undefined-default-guard.mjs (#785, #787).
 *
 * 🔴 A MISSING FLAG IS GATED (`!== true`), not allowed. Both directions were tried; this is the
 * one where the wrong answer is RECOVERABLE. A missing flag is ambiguous — a fresh install whose
 * write was lost, or an existing user whose storage was cleared/restored — and:
 *   - gating a real existing user sets `showLoginPrompt`, so they SEE a login CTA and one click
 *     fixes it permanently (a token opens the gate for good);
 *   - allowing an unknown install mints a shared-key TOFU token silently, with no signal to
 *     anyone, permanently — which is the exact leak this gate exists to stop.
 * The update-time window is not a real cost: the 'update' branch writes `true` as its FIRST
 * statement, while a collection reaches this check only after ~2.4s of network work (measured), so
 * a grandfathered user is not realistically caught mid-write.
 *
 * 🔴 Do NOT add a self-healing writer that infers the cohort. That was tried: every decider is a
 * guess, `_lastServerPost` was wrong in both directions, and writing at worker start raced
 * onInstalled into permanently gating an existing install. `onInstalled('update')` already repairs
 * a missing flag with the right value, because the event itself proves the install pre-existed.
 */
export async function isServerSyncGated() {
  return (await serverSyncWithheldReason()) === 'login_first';
}

/**
 * WHY server sync is being withheld right now — `null` | `'login_first'` | `'token_lost'`.
 *
 * The single decision point. `isServerSyncGated()` is now defined in terms of THIS function
 * rather than re-deriving the rule, because a second copy of a gate is precisely what drifted in
 * #786 the moment the real predicate changed.
 *
 *   null          holds a token, OR is a grandfathered install that never had one. Send as today.
 *   'login_first' fresh install that has not authenticated (the existing 단계 4 gate, unchanged).
 *   'token_lost'  🔴 NEW: an install that HELD a token and no longer does. Falling back to the
 *                 shared key here is a SILENT DOWNGRADE — the account keeps syncing, so nothing
 *                 looks broken, while its writes stop being attributable to a proven identity.
 *                 Measured 2026-07-29→08-02: the api_key population fell 4,342 → 251 accounts
 *                 (-94%) once #745 stopped destroying tokens, which is exactly how large this
 *                 downgrade path had grown while looking like nothing was wrong.
 *
 * 🔴 FAIL-OPEN BY CONSTRUCTION, and this is the whole safety argument. `everHadProvenToken` is
 * only ever written next to a token whose scope is `full`, so an install that lost its token BEFORE this shipped has no
 * flag and keeps falling back exactly as today. The new behaviour can only apply to installs we
 * have positively observed holding a token. A missing flag never withholds anything.
 *
 * 🔴 It must NEVER return 'token_lost' for a grandfathered install that never authenticated.
 * Withholding from them is authentication enforcement, which is an open product decision (#767),
 * not something this change is allowed to smuggle in.
 */
export async function serverSyncWithheldReason() {
  // Array form, never `get({ k: undefined })` — Chrome drops an object-form key whose default is
  // undefined, which is what made the original gate a no-op (#785/#787).
  const { serverSyncGrandfathered, extToken, everHadProvenToken } =
    await chrome.storage.local.get(['serverSyncGrandfathered', 'extToken', 'everHadProvenToken']);
  if (extToken) return null;                              // authenticated — nothing withheld
  if (serverSyncGrandfathered !== true) return 'login_first';
  if (everHadProvenToken === true) return 'token_lost';
  return null;                                            // grandfathered, never authenticated
}


// ── User-chosen sync pause (#1119) ────────────────────────────────────────────────────────────
//
// 🔴 A SEPARATE AXIS FROM serverSyncWithheldReason() ABOVE, DELIBERATELY. Folding "the user turned
// sync off" into that function is the obvious move and it is wrong three times over:
//   1. Every consumer reads a non-null reason as "show a login/recovery surface" — the re-auth
//      widget (`gated`), the login CTA (`withheldMini`), bg/block-state.js (token_lost and
//      login_first are both AUTH causes). A paused install holds a valid token; sending it to a
//      login screen answers a question nobody asked, and would change the gates of two surfaces
//      that exist for a different population.
//   2. That function's first line is `if (extToken) return null` — "withheld" there means NO
//      USABLE CREDENTIAL. A pause keeps the credential, so making it answer would invert the
//      predicate every one of those callers was written against.
//   3. bg/analytics.js authState() reports its values as a GA dimension, and the
//      login_first / token_lost split is joined against series recorded before this build (#1023
//      sizing, the Phase 2 adoption curves). A new value in that slot silently invalidates the
//      comparison — the same hazard bg/collect.js already refuses for `collect_success`.
//
// 🔴 AND IT NEVER TOUCHES A CREDENTIAL. That is the whole feature. The footer control this
// replaces removed `extToken` + `independentAccount`, and under API_KEY_INGEST_ENABLED=enforce
// (live 2026-09-01) that is not reversible: a PROVEN_SRC token leaves `everHadProvenToken` set,
// serverSyncWithheldReason() then answers 'token_lost' and withholds even the shared-key
// fallback, and nothing re-mints. So pausing writes ONE boolean and resuming removes it.
// test/sync-pause-guard.mjs pins that neither path can grow a credential write.
export const SYNC_PAUSE_KEY = 'serverSyncPaused';

/** True while the user has explicitly paused server sync. Local collection keeps running. */
export async function isServerSyncPaused() {
  // Array form, never `get({ k: undefined })` — Chrome drops an object-form key whose default is
  // undefined, which is what made the login-first gate a no-op (#785/#787).
  const { [SYNC_PAUSE_KEY]: paused } = await chrome.storage.local.get([SYNC_PAUSE_KEY]);
  return paused === true;
}

/**
 * Turn the pause on or off. Resume is a KEY REMOVAL and nothing else — no re-login, no re-mint,
 * no token write — which is what makes "one click to undo" true rather than aspirational.
 */
export async function setServerSyncPaused(paused) {
  if (paused === true) await chrome.storage.local.set({ [SYNC_PAUSE_KEY]: true });
  else await chrome.storage.local.remove(SYNC_PAUSE_KEY);
}


/**
 * Build auth headers for server requests: the ext_token (Bearer) if there is one, otherwise NONE.
 *
 * 🔴 There is no shared-key fallback any more (#3428). The extension used to send a shared API key
 * that shipped in this public bundle; the server refused it everywhere that mattered, and a key
 * every install carries authenticates nobody. A signed-out install now sends no credential, and the
 * server answers the ingest/heartbeat POSTs with the same 401 `login_required` it gave the key.
 */
export async function getAuthHeaders(_config) {
  const extToken = await getExtToken();
  return extToken ? { 'Authorization': `Bearer ${extToken}` } : {};
}

/**
 * True only when the server says THIS ext_token failed verification
 * (`code: 'ext_token_invalid'`, middleware/auth.ts). Never throws; a body that is
 * missing, non-JSON, or carries any other code reads as "not about my token".
 *
 * 🔴 WHY A 401 ALONE IS NOT ENOUGH. Until 1.29.21 this wrapper cleared the token on ANY 401,
 * and that destroyed VALID tokens at ~620/hour. The extension also calls endpoints that never
 * accept an ext_token at all — `/api/me` and `/api/me/selected-orgs` run under the server's
 * googleAuthMiddleware, which only takes session/Google credentials — so their 401 means
 * "wrong credential for this door", not "your token is dead". Clearing on it produced a loop:
 * a token existed → that made the call happen (it is gated on having one) → the call deleted it
 * → the next snapshot POST re-issued one via TOFU → repeat. The `code` is the only thing that
 * separates the two cases, so it, and nothing else, may authorise a delete.
 *
 * Reads the body via clone() so callers can still consume the response — same technique as
 * noteScopeInsufficient below.
 */
async function isExtTokenRejected(response) {
  try {
    const body = await response.clone().json();
    return !!body && body.code === 'ext_token_invalid';
  } catch {
    return false; // no/!JSON body → we cannot claim the token was rejected → keep it
  }
}

/**
 * fetch wrapper with auto auth header injection. On a 401 that the server marks as
 * `ext_token_invalid`, clears the stored ext_token so the next call falls back to API_KEY and
 * re-issues a fresh token.
 *
 * Guarded against three failure modes:
 *  - Late-arriving 401 for an in-flight request after the token was rotated
 *    (only clears if the stored token still matches the one we actually sent).
 *  - API_KEY fallback paths receiving a 401 (no Bearer was sent → never clear).
 *  - 🔴 A 401 from an endpoint that does not accept ext_tokens at all (see isExtTokenRejected):
 *    the token is fine, the door is wrong. Requires the server's `code` before clearing.
 *
 * Generic 403 is intentionally NOT treated as a stale token (the server uses it for
 * email-mismatch and other non-auth reasons; the snapshot POST is the canary that clears
 * on its own 401/403). The ONE 403 handled here is the Phase 2 `scope_insufficient` case:
 * an `ingest`-scoped token hit a full-required endpoint under enforce. That token is VALID,
 * so we must NOT clear it (clearing → API_KEY re-TOFU → another `ingest` token → loop). We
 * only raise `needsFullLogin` so the UI can surface the login CTA; the feature degrades to a
 * login prompt instead of a frozen/looping call.
 */
// `requireTokenEmail`: send only when the token attached to THIS request carries that identity, else
// resolve null without sending. The check and the send use the same headers, so a token swapped in
// between (an account switch) cannot slip through — a separate getExtToken() check beforehand could.
// `useToken`: send with this exact ext_token instead of the stored one (a side send whose data was read under
// that token — bg/subscription-obs.js). 🔴 Such a send never touches the stored token or the login flags on a
// 401/403: the token it carried may already be an old one, and clearing "if it still matches" races a login
// that stores a new one (Codex deploy-1.59.12 R2 B3). The stored token's own requests handle its health.
export async function authedFetch(config, url, options = {}, { requireTokenEmail, useToken } = {}) {
  const auth = typeof useToken === 'string' && useToken ? { Authorization: `Bearer ${useToken}` } : await getAuthHeaders(config);
  const sentToken = auth.Authorization?.startsWith('Bearer ')
    ? auth.Authorization.slice(7)
    : null;
  if (requireTokenEmail !== undefined && (!sentToken || extTokenEmailRaw(sentToken) !== requireTokenEmail)) return null;
  const headers = { ...(options.headers || {}), ...auth };
  const response = await fetch(url, { ...options, headers });
  const pinned = typeof useToken === 'string' && !!useToken;
  if (pinned) return response;
  if (response.status === 401 && sentToken && await isExtTokenRejected(response)) {
    const cleared = await clearExtTokenIfMatches(sentToken);
    if (cleared) {
      try {
        const path = new URL(url).pathname;
        console.log(`[Claude Tuner] ext_token cleared (401 ext_token_invalid) at ${path}`);
      } catch { /* ignore URL parse errors */ }
    }
  } else if (response.status === 403 && sentToken) {
    await noteScopeInsufficient(response, url, sentToken);
  }
  return response;
}

/**
 * Peek a 403 body (via clone, so the caller can still read it) for the Phase 2
 * `scope_insufficient` or `login_proof_required` code and raise the needsFullLogin flag. Never clears
 * the token (it is valid — just insufficient scope) and never throws. Only flags while `sentToken`
 * (the token that request carried) is still the stored one.
 */
export async function noteScopeInsufficient(response, url, sentToken) {
  try {
    const body = await response.clone().json();
    if (body && (body.code === 'scope_insufficient' || body.code === 'login_proof_required')) {
      // A late 403 for a token already replaced by a login must not re-raise the CTA for the new one.
      if (await getExtToken() !== sentToken) return;
      await chrome.storage.local.set({ needsFullLogin: true });
      try {
        const path = new URL(url).pathname;
        console.log(`[Claude Tuner] scope_insufficient at ${path} — full login needed for this feature`);
      } catch { /* ignore URL parse errors */ }
    }
  } catch { /* not JSON / no code — leave the response untouched */ }
}

/**
 * Server contract: the 401 code returned by the email-provider guard
 * (worker/src/routes/snapshots.ts, resolveEmailProviderGuard). An account whose
 * auth_provider is 'email' may NOT authenticate with the shared api_key (shared-key
 * impersonation guard, 문의 #179/#180 / PR #464) — the snapshot is rejected AND not
 * stored. Those installs hold no ext_token, so the generic 401 path below can only
 * call clearExtTokenIfMatches(null) → nothing cleared, nothing flagged, and the block
 * is completely invisible: usage keeps rendering locally while the server never
 * receives a row. This code is what makes that case machine-detectable client-side.
 */
export const AUTH_BLOCKED_CODE = 'login_required';

/**
 * Peek a 401 body (via clone, so the caller can still read it) for the email-provider
 * guard's `login_required` code and, if present, raise the `authBlocked` flag that the
 * popup CTA consumes (popup.js renderLoginCta). Mirrors noteScopeInsufficient: never
 * throws, never clears the token.
 *
 * Only fires when NO Bearer was sent (sentToken === null): the guard rejects api_key
 * auth specifically, so a 401 that carried a token is an ordinary stale-token 401 and
 * belongs to the clear-and-reauth path instead.
 *
 * Returns true when the flag was raised, so callers can return early without running
 * the stale-token clear.
 */
export async function noteAuthBlocked(response, sentToken, url, email = null, now = Date.now()) {
  if (sentToken) return false;
  try {
    const body = await response.clone().json();
    if (body && body.code === AUTH_BLOCKED_CODE) {
      await chrome.storage.local.set({ authBlocked: true });
      await noteAuthBlockBackoff(email, now);
      try {
        const path = new URL(url).pathname;
        console.log(`[Claude Tuner] login_required at ${path} — email account cannot use the shared key; log in to sync`);
      } catch { /* ignore URL parse errors */ }
      return true;
    }
  } catch { /* not JSON / no code — leave the response untouched */ }
  return false;
}

// ── authBlocked retry backoff ───────────────────────────────────────────────────────────────
// The 401 was already correct; the RETRY was not. A blocked account re-POSTed every cycle until
// the user logged in — the bulk of the measured 3,557 401/day. Like the 426 block
// (bg/upgrade-gate.js) this only resolves when the USER acts, so it gets the same capped ladder.
//
// 🔴 Login recovers INSTANTLY: the predicate below reads `authBlocked` FIRST, so all three login
// paths (background.js VERIFY_MAGIC_CODE / GOOGLE_SIGNIN / dashboard-session recovery) release it
// via the `remove('authBlocked')` they already do. The record is advisory on top of the flag.
//
// 🔴 Scoped to the blocked EMAIL: with no Claude account each provider resolves its own identity
// (resolveIngestIdentity → providerEmail), so a blocked ChatGPT must not silence a healthy Gemini.
// A global suppression would turn a partial block into a total outage — worse than the retry storm
// it fixes. With a Claude/independent account every stream resolves alike, so scoping is a no-op.
const AUTH_BLOCK_BACKOFF_KEY = '_authBlockedBackoff';

async function noteAuthBlockBackoff(email, now = Date.now()) {
  await withStorageLock(async () => {
    const { [AUTH_BLOCK_BACKOFF_KEY]: prev } = await chrome.storage.local.get({ [AUTH_BLOCK_BACKOFF_KEY]: null });
    // A block for a DIFFERENT email is a different block — it must not inherit the fail count.
    const fails = (prev && prev.email === email ? (prev.fails || 0) : 0) + 1;
    const capped = Math.min(AUTH_BLOCK_BACKOFF_BASE_MS * Math.pow(2, fails - 1), AUTH_BLOCK_BACKOFF_CAP_MS);
    const wait = Math.round(capped * (0.85 + Math.random() * 0.3));
    await chrome.storage.local.set({ [AUTH_BLOCK_BACKOFF_KEY]: { email, until: now + wait, fails } });
  });
}

/**
 * True while a POST for `email` must be skipped: that account is auth-blocked AND still inside its
 * backoff window. False the instant `authBlocked` is gone (the user logged in), whatever the
 * record says. A null email on either side means "no finer information" → applies to this install.
 */
export async function isAuthBlockSuppressed(email = null, now = Date.now()) {
  const { authBlocked, [AUTH_BLOCK_BACKOFF_KEY]: b } =
    await chrome.storage.local.get({ authBlocked: false, [AUTH_BLOCK_BACKOFF_KEY]: null });
  if (authBlocked !== true) return false;          // logged in / recovered → never suppress
  if (!b || !b.until || now >= b.until) return false; // window open → let one probe through
  return b.email == null || email == null || b.email === email;
}

/**
 * Drop the authBlocked flag after a POST the server actually accepted. Without this the
 * CTA would survive the login that fixed it (same reason background.js clears
 * showLoginPrompt/needsFullLogin on VERIFY_MAGIC_CODE). Drops the backoff record with it so a
 * later, unrelated block starts its ladder from the base wait rather than inheriting this one's.
 */
/** The server answered 410 for this install's account. Every collector stops until a login clears it. */
export async function isAccountDeleted() {
  const { account_deleted } = await chrome.storage.local.get({ account_deleted: false });
  return account_deleted === true;
}

/**
 * Applies a 410 `account_deleted`. Ignored when the token the POST carried is no longer the stored one:
 * a login replaced it while the answer was in flight, and that login is what brought the account back.
 * The flag stops every collector, so a stale 410 would otherwise undo the login (#2863 R1-B1).
 */
export async function markAccountDeleted(sentToken) {
  if (((await getExtToken()) || null) !== (sentToken || null)) {
    console.log('[Claude Tuner] Ignoring account_deleted for a token that has since been replaced.');
    return;
  }
  console.log('[Claude Tuner] Account has been deleted. Stopping collection.');
  await chrome.storage.local.set({ account_deleted: true });
  chrome.alarms.clear(ALARM_NAME);
  // 🔴 Through updateBadgeError(), not a raw setBadgeText (#994). The icon is now a
  // semantic channel: painting the `!` badge without the error icon leaves the NORMAL
  // icon next to an alarm badge, which reads as two states at once. Chrome persists the
  // icon across service-worker restarts, so a missed paint is permanent, not transient.
  updateBadgeError();
}

export async function clearAuthBlocked() {
  // Two calls, not one remove([...]): test/login-first-guard.mjs pins this exact
  // `remove('authBlocked')` as the recovery contract, and quietly reshaping it into an array
  // would blind that guard to a future edit that drops the flag clear entirely.
  await chrome.storage.local.remove('authBlocked');
  await chrome.storage.local.remove(AUTH_BLOCK_BACKOFF_KEY);
}

// ── Token-withheld fast retry ───────────────────────────────────────────────────────────────
// The server answers an api_key POST 200 with NO `ext_token` when the [C1] guard's D1 read
// degrades (worker resolveEmailProviderGuard). A tokened install just defers; a TOKENLESS one
// loses its only supply and waits a full 10min cycle for a condition usually over in seconds.
// Detectable client-side with no server change: sentToken === null AND 2xx AND no ext_token.
// Background + measured impact: .omc/report-token-loss.md, test/token-retry-guard.mjs.
// ONE helper, three call sites (collect.js primary, simpleAuthedPost, postSnapshot).
const TOKEN_RETRY_KEY = '_tokenRetry';
export const TOKEN_RETRY_ALARM = 'token-retry';

/** Drop the retry record — the token arrived, so the episode is over. */
export async function clearTokenRetry() {
  await chrome.storage.local.remove(TOKEN_RETRY_KEY);
}

/**
 * Detect "200 but still tokenless" and schedule ONE short, jittered, capped retry.
 * Returns true when a retry was scheduled (nothing branches on it).
 *
 * 🔴 BLOCK FLAGS ARE READ FIRST. authBlocked (401) / upgradeBlocked (426) mean the block ends only
 * when the USER acts — the every-cycle retry they replaced was most of a measured 3,557 401/day,
 * and an auth-blocked account cannot obtain a token via api_key at all. Retrying is both harmful
 * and pointless there.
 * 🔴 ONE ESCALATION PER WINDOW. A cycle fans out up to 4 payloads; escalating only when
 * `now >= until` stops one cycle burning the whole ladder. Same shape as the other records.
 * 🔴 JITTER. The degrade is fleet-wide correlated, so an unjittered ladder returns the whole fleet
 * at once to the D1 that is already stalling.
 */
export async function noteTokenWithheld(response, sentToken, { result, email = null, now = Date.now() } = {}) {
  // api_key path only. A request that CARRIED a token and got none back is a refresh that didn't
  // rotate — the client keeps the token it already has, so there is nothing to recover.
  if (sentToken) return false;
  if (!response || !response.ok) return false;

  // Body may already be consumed by the caller, so accept a pre-parsed one; only clone when we
  // must. A body we cannot read is not evidence of withholding — bail rather than guess.
  let body = result;
  if (body === undefined) {
    try { body = await response.clone().json(); } catch { return false; }
  }
  if (!body || typeof body !== 'object') return false;
  // Token present → nothing to schedule. Deliberately does NOT clear the record: this helper runs
  // in wrappers that only OBSERVE the body (simpleAuthedPost never stores it), so ending the
  // episode here would cancel the retry for an install that gained nothing. setExtToken() clears
  // it, because that is where a token is actually held (Codex review).
  if (body.ext_token) return false;

  // 🔴 Blocked installs first (see above).
  const { authBlocked } = await chrome.storage.local.get({ authBlocked: false });
  if (authBlocked === true) return false;
  if (await isUpgradeBlocked()) return false;
  // login-first / token-lost: an install that must not POST via the shared key at all must not be
  // retried into doing so faster either. Asks the same single decision point as the POST paths —
  // a retry that ignored 'token_lost' would keep hammering the fallback this change withholds.
  if (await serverSyncWithheldReason()) return false;

  let scheduled = false;
  await withStorageLock(async () => {
    const { [TOKEN_RETRY_KEY]: prev } = await chrome.storage.local.get({ [TOKEN_RETRY_KEY]: null });
    // Still inside the current window → this is a sibling payload from the same cycle (or the
    // post-cap cooldown). Do not escalate, do not re-arm.
    if (prev && prev.until && now < prev.until) return;
    const fails = ((prev && prev.fails) || 0) + 1;
    if (fails > TOKEN_RETRY_MAX_ATTEMPTS) {
      // Ladder spent. Sit out the cooldown with the counter reset, so a later, unrelated degrade
      // starts fresh from the base wait instead of inheriting this episode's exhaustion.
      await chrome.storage.local.set({ [TOKEN_RETRY_KEY]: { fails: 0, until: now + TOKEN_RETRY_COOLDOWN_MS, ts: now } });
      return;
    }
    const wait = Math.round(TOKEN_RETRY_BASE_MS * Math.pow(2, fails - 1) * (0.85 + Math.random() * 0.3));
    await chrome.storage.local.set({ [TOKEN_RETRY_KEY]: { fails, until: now + wait, ts: now } });
    // Deterministic alarm name → create() overwrites rather than piling up timers.
    chrome.alarms.create(TOKEN_RETRY_ALARM, { delayInMinutes: wait / 60_000 });
    scheduled = true;
    console.log(`[Claude Tuner] 200 with no ext_token (api_key) — still tokenless; retry ${fails}/${TOKEN_RETRY_MAX_ATTEMPTS} in ${Math.round(wait / 1000)}s`);
  });
  return scheduled;
}

/** Extract the Bearer token from a getAuthHeaders() result, or null when signed out. */
export function bearerFromAuthHeaders(auth) {
  return auth?.Authorization?.startsWith('Bearer ') ? auth.Authorization.slice(7) : null;
}

/**
 * POST JSON as a CORS "simple request" — NO custom headers (a string body defaults
 * to Content-Type: text/plain), auth embedded in the body as `_auth` (ext_token if
 * present, nothing otherwise — #3428). Because no preflight-triggering header is
 * set, the browser skips the OPTIONS round-trip entirely (~53k req/day on
 * /api/snapshots — ~11% of all worker traffic). Server counterpart: authMiddleware
 * scheme 3 (worker/src/middleware/auth.ts), which strips `_auth` before processing.
 * Requires the worker deployed with body-auth support BEFORE this ships in a release.
 *
 * Returns { response, sentToken } — sentToken is the ext_token actually sent
 * (null when signed out) for race-safe clearExtTokenIfMatches on 401/403.
 */
export async function simplePost(config, url, payload) {
  const extToken = await getExtToken();
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify(extToken ? { ...payload, _auth: extToken } : payload),
  });
  return { response, sentToken: extToken || null };
}

/**
 * simplePost with authedFetch's 401 auto-clear semantics, for fire-and-forget
 * callers that only inspect response.ok. Returns the Response.
 */
export async function simpleAuthedPost(config, url, payload) {
  // No block check here, deliberately: this wrapper owes its caller a Response, and any synthetic
  // one lies — a 2xx runs the caller's r.ok branch and clears a 5xx backoff nothing recovered
  // from; a non-2xx logs a failure for a request never sent. Callers gate themselves instead
  // (bg/collect.js extra-org send, where the identity is known).
  const { response, sentToken } = await simplePost(config, url, payload);
  if (response.status === 401) {
    // The extra-org POST rides this wrapper, so without this its `login_required` 401 could never
    // RAISE the block — only observe one raised elsewhere (Codex review). Early return is safe:
    // this fires only when no Bearer was sent, so the clear below would be a no-op.
    if (await noteAuthBlocked(response, sentToken, url, payload && payload.user_email)) return response;
    const cleared = await clearExtTokenIfMatches(sentToken);
    if (cleared) {
      try {
        const path = new URL(url).pathname;
        console.log(`[Claude Tuner] ext_token cleared (401) at ${path}`);
      } catch { /* ignore URL parse errors */ }
    }
  } else if (response.status === 403 && sentToken) {
    await noteScopeInsufficient(response, url, sentToken);
  } else if (response.status === 426) {
    // MIN_INGEST_VERSION gate, handled in this shared wrapper because the extra-org POST goes out
    // through here and inspects only `r.ok` — otherwise a version-blocked install's extra orgs
    // would keep POSTing at full cadence while its primary org was already backed off.
    await noteUpgradeRequired(response, url);
  } else if (response.ok) {
    // Token-withheld detection for the extra-org POST. It lives HERE, not at the call site, for
    // the same reason the 401/426 handling does: this wrapper is the only place that still knows
    // `sentToken`, and the caller sees a Response it inspects for `.ok` alone. The helper clones
    // the body, so the caller's own r.json() is unaffected.
    await noteTokenWithheld(response, sentToken, { email: payload && payload.user_email });
  }
  return response;
}

/**
 * POST a snapshot to /api/snapshots with auth handling shared across all
 * collection paths (Claude, ChatGPT, Gemini). Mirrors the auth-recovery logic
 * the Claude path uses so that provider-only (independent) accounts — whose
 * provider snapshots are their ONLY snapshot path — also recover from token
 * invalidation and detect account deletion.
 *
 * Handles:
 *  - 401/403: stale/invalid ext_token → race-safe clear so the next cycle
 *    re-issues a fresh token (or falls back to API_KEY for Claude accounts).
 *    Sets needsReauth so independent accounts (which cannot use API_KEY) can
 *    re-show the sign-in UI.
 *  - 410 account_deleted: stop collection, flag deletion, set badge.
 *  - result.ext_token: persist rotated/issued token (TOFU).
 *
 * Returns the parsed result object on success, or null on any error/auth path.
 */
/**
 * @param onSendFailure optional (code) => void, called ONLY for failures no other surface reports.
 *
 * 🔴 A callback rather than an import: `provider-state.js` imports `analytics.js`, which imports
 * THIS file — recording from here directly would close that cycle. The caller owns the recording,
 * this function owns knowing which failures are already spoken for (#1020).
 */
export async function postSnapshot(config, payload, onSendFailure) {
  if (!config.serverUrl) return null;
  // login-first / token-lost gate (ChatGPT/Gemini path — Claude is gated in collect.js). An
  // install that has not authenticated, OR that HELD a token and lost it, shows usage locally (the
  // caller already appended history) but does NOT send via the shared api_key. Surface the login
  // CTA once.
  // 🔴 Both providers go through the SAME reason function as the Claude path. Gating only Claude
  // would leave the shared-key downgrade wide open on ChatGPT/Gemini, i.e. the change would read
  // as done while the hole stayed open for a chunk of the fleet.
  if (await serverSyncWithheldReason()) {
    await chrome.storage.local.set({ showLoginPrompt: true });
    return null;
  }
  // 🔴 #1119 — THE USER'S OWN PAUSE, AND IT BELONGS HERE, NOT IN THE COLLECTORS. bg/collect.js
  // gates the CLAUDE POST inside collectAndSend, but background.js runs mergeChatGPTOrgs /
  // mergeGeminiOrgs afterwards and they reach the server through this function — so a pause that
  // lived only in collect.js stopped Claude while ChatGPT and Gemini usage kept flowing, with the
  // popup saying "동기화 멈춤". Not a partial feature: a screen telling the user something false.
  // (Codex DEPLOY-BLOCKER.)
  //
  // This is the single chokepoint for every ChatGPT/Gemini POST — the same reason the two backoff
  // checks below live here rather than in each collector — so a FOURTH provider is covered on the
  // day it is written. Copying the condition into each collector is how this was missed once.
  //
  // 🔴 AFTER the withheld gate, never before: that gate raises `showLoginPrompt`, and a paused
  // install that ALSO lost its token still needs the login CTA — resuming alone would not start
  // its sync back up. Ordering it this way leaves the withheld path byte-for-byte unchanged.
  //
  // 🔴 And it does NOT touch `showLoginPrompt` itself. A paused user is logged in; raising the CTA
  // at them answers a question nobody asked.
  //
  // Returning null (rather than calling onSendFailure) is what the withheld and backoff gates
  // already do: the caller has appended local history, so usage still renders — only the send
  // stops — and the cycle is not reported as a send FAILURE, which it is not.
  if (await isServerSyncPaused()) return null;
  // Both persistent-block backoffs. This is the single chokepoint for every ChatGPT/Gemini POST,
  // so one check each covers both providers and any future caller. Like the login-first gate
  // above, the caller has already appended local history — usage still renders, only the send
  // stops. The authBlocked check is scoped to THIS payload's identity, so a second provider under
  // a different email keeps sending.
  if (await isUpgradePostSuppressed()) return null;
  if (await isAuthBlockSuppressed(payload && payload.user_email)) return null;
  // Preflight-free simple request (see simplePost) — auth rides in the body.
  const { response, sentToken } = await simplePost(config, `${config.serverUrl}/api/snapshots`, payload);

  // Phase 2 scope_insufficient: /api/snapshots is NOT scope-gated today (an ingest token is
  // MEANT to write snapshots, §4.1.1), so this cannot fire now — but if a future contract ever
  // scope-gates the ingest POST, a valid ingest token must NOT be cleared here (clearing →
  // api_key re-TOFU → ingest loop). Peek first and raise needsFullLogin instead (Codex review).
  if (response.status === 403 && sentToken) {
    const body = await response.clone().json().catch(() => null);
    if (body && body.code === 'scope_insufficient') {
      await chrome.storage.local.set({ needsFullLogin: true });
      return null;
    }
  }
  // email-provider guard (401 login_required, api_key auth only): the reject is intended and
  // stays, but it must not be silent — raise authBlocked so the popup can ask for a login.
  if (response.status === 401 && await noteAuthBlocked(response, sentToken, `${config.serverUrl}/api/snapshots`, payload && payload.user_email)) {
    return null;
  }
  if (response.status === 401 || response.status === 403) {
    const cleared = await clearExtTokenIfMatches(sentToken);
    if (cleared) {
      console.log(`[Claude Tuner] ext_token cleared (${response.status}). Will re-auth on next cycle.`);
      // Independent accounts cannot fall back to API_KEY — flag for re-sign-in UI.
      await chrome.storage.local.set({ needsReauth: true });
    }
    return null;
  }

  if (response.status === 410) {
    const errData = await response.json().catch(() => ({}));
    if (errData.account_deleted) {
      await markAccountDeleted(sentToken);
    }
    return null;
  }

  // MIN_INGEST_VERSION gate: nothing was stored and nothing will be until this build updates.
  // Return before the generic !ok warn so the block (backoff + badge + banner) is the outcome,
  // not a silent console line. 🔴 No token is cleared here — the ext_token is valid, the
  // extension is old; clearing would force an api_key re-TOFU back into the ingest loop.
  if (response.status === 426 && await noteUpgradeRequired(response, `${config.serverUrl}/api/snapshots`)) {
    return null;
  }

  if (!response.ok) {
    console.warn(`[Claude Tuner] Server POST failed: ${response.status} ${response.statusText}`);
    // 5xx → server/D1 overload: extend the shared backoff. (401/403/410 returned
    // above are persistent per-user issues, not server health — they don't back off.)
    if (response.status >= 500) await noteServerFailure();
    // Everything that returned earlier has its own popup state (login prompt, authBlocked,
    // needsFullLogin/needsReauth, account_deleted, the 426 upgrade block). THIS branch is the one
    // that only ever produced the console line above — the silence #1020 is about.
    if (onSendFailure) onSendFailure(response.status >= 500 ? 'err_send_server' : 'err_send_rejected');
    return null;
  }

  const result = await response.json().catch(() => ({}));
  await noteServerSuccess(); // confirmed-healthy POST clears any backoff
  if (onSendFailure) onSendFailure(null);   // accepted → the caller clears its send error
  // Drop the CTA flag once auth demonstrably works again — but ONLY on evidence of a
  // TOKEN, not on any 2xx. A plain accepted api_key POST does not prove recovery: when the
  // [C1] guard's D1 read times out it fails open on ingest (extTokenAllowed=false, NO 401,
  // worker snapshots.ts resolveEmailProviderGuard), so a still-blocked account gets a 200
  // during a primary stall and would flicker its CTA off for the whole stall window.
  // A Bearer we sent, or a token the server minted, is the real proof (Codex review).
  if (sentToken || result?.ext_token) await clearAuthBlocked();
  // Version block: cleared on ANY 2xx (no token condition). The version gate does zero I/O — it
  // is a pure function of the env threshold and ext_version (version-gate.ts) — so unlike the
  // authBlocked guard it has no fail-open branch that could fake a recovery.
  await clearUpgradeBlocked();
  // Store any server-tunable cadence override here — the shared chokepoint for ALL
  // POSTs (Claude + ChatGPT + Gemini), so provider-only accounts get cadence too. The
  // payload names the stream this response answers, so a per-stream standby verdict
  // (design 안 B) lands on the right stream and nowhere else.
  await applyServerCadence(result, Date.now(), {
    uuid: payload && payload.claude_org_uuid,
    provider: (payload && payload.provider) || 'claude',
    account: payload && payload.user_email,
    weekly: payload?.seven_day?.utilization ?? null,
  });
  // Store ext_token from server (TOFU issuance or refresh). No-downgrade: a refresh that
  // returns 'ingest' must not strip a logged-in user's 'full' token (Phase 2 단계 4).
  if (result.ext_token) {
    await setExtTokenNoDowngrade(result.ext_token);
    // A fresh token arrived — clear any stale re-auth flag.
    await chrome.storage.local.remove('needsReauth');
  }
  // …and the inverse: a 200 that carried NO token, on a request we sent WITHOUT one, means this
  // install is still tokenless and the server simply withheld it (degraded [C1] guard read).
  // Body is already parsed here, so hand it over rather than making the helper re-clone.
  await noteTokenWithheld(response, sentToken, { result, email: payload && payload.user_email });
  // === EXT REC PERSIST (per provider AND org): BEGIN (pinned by test/rec-delivery-guard.mjs) ===
  // Per-provider recommendation. lastStatus.recommendation is a SINGLE slot written by the Claude
  // path, so writing a ChatGPT rec there would make the Claude org show ChatGPT's advice (and vice
  // versa) for anyone using both. Keep providers in their own map and leave the legacy slot alone.
  // insufficient_data is stored as-is; the popup treats it as "show nothing", not as a rec.
  //
  // ⚠️ The map is keyed (provider, ORG), not provider alone. The server computes this rec over the
  // 14-day window of THIS POST's org, and a member with two ChatGPT orgs POSTs for both on the same
  // ~10-minute cadence. A provider-only slot means each POST overwrites the other, and the popup
  // then renders whichever landed last against whichever org is SELECTED — org A's row showing
  // org B's downgrade. That is the same defect as the team dashboard's email-only lookup, one
  // runtime over. REC_ORG_NONE is '-' here too (worker/src/services/snapshot-service.ts); an
  // org-less POST gets its own bucket rather than matching a real org.
  const _recProvider = (payload && payload.provider) || 'claude';
  const _recOrg = (payload && payload.claude_org_uuid) || '-';
  if (_recProvider !== 'claude' && result.recommendation) {
    // ⚠️ `|| {}` SEEDS the container — do NOT reintroduce an `if (cur)` gate here.
    // lastStatus is created only by the CLAUDE collector, so a ChatGPT-only user (no Claude org,
    // or signed out of Claude) has none at all: gating the write on it dropped their rec outright,
    // on the delivery path that is supposed to be the ONLY one they have. Hanging a provider's
    // data off another provider's status object is the underlying mistake; seeding is the minimal
    // fix that does not restructure storage. A seeded status carries no `snapshot`, and the popup
    // renderer treats a status without one as no-data (ui/render.js), so it shows nothing new.
    const cur = (await getLastStatus()) || {};
    {
      const _byProv = Object.assign({}, cur.recommendations_by_provider);
      _byProv[_recProvider] = Object.assign({}, _byProv[_recProvider], {
        [_recOrg]: result.recommendation,
      });
      cur.recommendations_by_provider = _byProv;
      await setStatus(cur);
    }
  }
  // === EXT REC PERSIST (per provider AND org): END ===
  return result;
}
