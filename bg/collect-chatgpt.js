import { fetchChatGPTApi, fetchChatGPTApiWithToken, fetchChatGPTWithKeptToken, isChatGPTLoggedIn } from './api-chatgpt.js';
import { keepChatGPTToken, keptChatGPTToken, forgetChatGPTToken } from './chatgpt-token-cache.js';
import { platformField, installTypeField } from './platform.js';
// Pure response parsing lives in its own chrome-free module so the contract runner can import it
// (#1315). Names are unchanged on purpose: the call sites below are what several guards match on.
import {
  chatgptPlanName, unixToResetTime, parseAccountsRoster, windowSpan, classifyWindows,
  parseAdditionalLimits, parseModelAvailability, parseReachedType, summarizeLimitBuckets,
  pickScopedModel, parseChatGPTResetSummary, parseChatGPTResetDetail, mergeChatGPTResetDetail,
  CHATGPT_USAGE_PATH, chatgptUsageAccountId, chatgptPersonalOrgKey, chatgptActiveDisplayPlan, chatgptInactivePersonal,
  isUnmeteredChatgptUsage,
} from './parse-chatgpt.js';
import { unknownResetPassSummary } from './reset-pass-model.js';
import { resetPassField } from './reset-pass-payload.js';
import { attachResetPassDetail } from './reset-pass-wire.js';
import { chatgptUsageShape, unclassifiedCode } from './drift-obs.js';
import { noteDriftOutcome, noteDriftEvent, buildDriftRider } from './drift-store.js';
import { getConfig, appendUsageHistory, postSnapshot, getOrCreateInstallId, resolveIngestIdentity } from './storage.js';
import { syncChatGPTVatStatus } from './vat.js';
import { syncChatGPTTraining } from './training.js';
import { syncChatGPTProModelSignal } from './pro-model-signal.js';
import { AUTO_PATH_CAPABILITY, anyChatgptReservation, consentUiFor, flushAutoReports, ourReservation } from './plan-auto.js';
import { handleAutoChatgptOrder, checkChatgptReservation, readPlanAutoWait, clearPlanAutoWait, sweepOrphanChatgptTab } from './plan-auto-chatgpt.js';
import { trackPendingSend } from './collect-lock.js';
import { gateProviderSnapshot, shouldForceProviderPost } from './send-gate.js';
import { noteProviderAttempt, noteProviderSuccess, noteProviderError,
         noteProviderSendError, noteProviderSendOk } from './provider-state.js';

// An OPTIONAL field of the primary snapshot, parsed on its own. Whatever it does, the 5h/7d
// numbers go out.
//
// 🔴 These four parsers used to run inline inside the same try as the primary snapshot, so a shape
// we had not seen in ONE of them — a gated model's return time, a bucket's reset — threw past the
// snapshot and the account collected nothing, every cycle (#1592). Each is display-only or
// observation-only; none of them is worth the numbers. A failure is logged and counted as an
// unclassified event with its own stage so the readout can still tell "the decoration broke"
// from "the collection broke".
function decoration(name, parse, fallback) {
  try {
    return parse();
  } catch (e) {
    console.warn(`[Claude Tuner] ChatGPT ${name} skipped:`, e && e.message);
    // Fire-and-forget: noteDriftEvent never throws (drift-store safe()), and awaiting it here
    // would make a synchronous field initialiser asynchronous. An EVENT, not an outcome: this
    // cycle's attempt was already counted as a success.
    // The field is the stage (`decorate:model_usage`), so four different broken fields do not fold
    // into one `n:4` row the server cannot split (Codex R2). Names are fixed strings ≤ 23 chars,
    // inside the server's 32-char code rule.
    noteDriftEvent('chatgpt', { stage: `decorate:${name}`, code: unclassifiedCode('err_chatgpt_unclassified', e) });
    return fallback;
  }
}

// accounts/check exposes the full multi-workspace roster (one entry per account
// UUID plus a `default` alias for the session's active account) — and it's the
// only source of the next-billing ("renewal") date and any scheduled plan change,
// which /wham/usage omits.
//
// TTL is 1h (the send heartbeat floor), NOT the former 24h. That staleness bit us in
// practice (2026-07-22): the cache stores the PARSED roster, so it pinned a
// pre-scheduling / pre-parser-fix null-pending parse for a full day — every automatic
// send carried pending=null while the popup showed the change from an earlier good
// parse, and the scheduled change was never stored server-side before it applied.
// One authenticated GET per hour per browser is trivial (the ChatGPT webapp itself
// calls accounts/check far more often), so keep the roster no staler than a heartbeat.
const ROSTER_TTL_MS = 60 * 60 * 1000; // 1h — matches SEND_HEARTBEAT_FLOOR_MS
const ROSTER_CACHE_KEY = 'chatgptAccountsRoster';
// Bound how many extra workspaces we enumerate/send, so a profile signed into many
// accounts can't fan out unboundedly.
const MAX_EXTRA_WORKSPACES = 5;

// The roster's `defaultAccountId`/`defaultRenewal` and its active-account exclusion
// are all relative to whichever account was active when accounts/check was fetched.
// If the user switches ChatGPT account/workspace within the TTL, a cache keyed only
// by time would be stale: the now-active account (fresh in /wham/usage) would still
// be listed as an "extra" workspace (→ duplicate null-usage snapshot) and the primary
// org would carry the previous account's renewal date. So bust the cache whenever the
// active-account fingerprint (usage account id + plan) changes, not just on TTL.
//
// `forceRefresh` (a user-manual "수집" click) bypasses the cache entirely so a
// just-scheduled plan change — which does NOT move the account/plan fingerprint and so
// wouldn't otherwise bust the cache — is picked up on the same cycle instead of waiting
// out the TTL.
//
// The cache entry is stamped with the extension version (`extVer`): what's cached is the
// PARSED roster, so without the stamp a parser fix keeps serving the OLD code's output
// until the TTL expires — exactly how the scheduled-plan-change parse fix (PR#623) sat
// invisible behind a cached null-pending parse (2026-07-22 incident). A version mismatch
// forces a refetch so new parser code always takes effect on its first cycle.
async function getChatGPTAccountsRoster(activeAccountId, activePlanType, forceRefresh = false) {
  const extVer = chrome.runtime.getManifest().version;
  const cached = (await chrome.storage.local.get({ [ROSTER_CACHE_KEY]: null }))[ROSTER_CACHE_KEY];
  if (!forceRefresh
      && cached?.roster
      && cached.extVer === extVer
      && cached.activeAccountId === activeAccountId
      && cached.activePlanType === activePlanType
      && (Date.now() - cached.fetchedAt) < ROSTER_TTL_MS) {
    return cached.roster;
  }
  try {
    const data = await fetchChatGPTApi('/backend-api/accounts/check/v4-2023-04-27');
    // The active id is part of the cache fingerprint above, so a cached roster was always parsed
    // against the same active account it is served for — the exclusion cannot go stale here.
    // `personalOrgKey` (#2458) rides the cached roster: it is a function of this same response and
    // active id, so it is exactly as fresh as the exclusion — no second cache to keep in step.
    // `activeDisplayPlan` rides it the same way.
    const roster = {
      ...parseAccountsRoster(data, activeAccountId),
      personalOrgKey: chatgptPersonalOrgKey(data, activeAccountId),
      activeDisplayPlan: chatgptActiveDisplayPlan(data, activeAccountId),
      inactivePersonal: chatgptInactivePersonal(data, activeAccountId),
    };
    // One line per (at most hourly) refresh: what the LIVE response carried. This is the
    // signal that was missing while diagnosing the null-pending incident — it separates
    // "the API didn't return a scheduled change" from "we parsed/sent it wrong" at a glance.
    console.log(`[Claude Tuner] ChatGPT roster refreshed: pending=${roster.defaultPendingPlan || 'none'}${roster.defaultPendingChangeDate ? ` @ ${roster.defaultPendingChangeDate}` : ''}, renewal=${roster.defaultRenewal || 'none'}, workspaces=${roster.workspaces.length}`);
    await chrome.storage.local.set({
      [ROSTER_CACHE_KEY]: { roster, fetchedAt: Date.now(), extVer, activeAccountId, activePlanType },
    });
    return roster;
  } catch (e) {
    console.warn('[Claude Tuner] ChatGPT accounts roster fetch failed:', e.message);
    // Reuse a stale roster if we have one; otherwise report an empty roster so the
    // active account (collected separately via /wham/usage) still goes through. Pending is
    // `undefined` (UNKNOWN), NOT null: we couldn't read accounts/check, so we must not let the
    // send gate read a fetch failure as "pending cancelled" and force-store a spurious NULL over a
    // real scheduled change (send-gate.js treats undefined as unknown → no trigger).
    //
    // 🔴 BUT ONLY A ROSTER FOR THE ACCOUNT WE ARE ACTUALLY LOOKING AT. The cache-hit test above
    // checks the fingerprint; this fallback used to ignore it, so a cycle where the user had
    // switched to account B and `accounts/check` happened to fail would replay account A's
    // workspaces — and they are then sent with B's email and B's identity, to the local store and
    // to the server (Codex round 5). "Stale" is acceptable for the SAME account, where the only
    // cost is a late plan change; for a DIFFERENT one it is fabricated data. An empty roster keeps
    // the active org collecting and simply omits extra workspaces for this cycle.
    const sameAccount = cached?.roster
      && cached.extVer === extVer
      && cached.activeAccountId === activeAccountId
      && cached.activePlanType === activePlanType;
    if (!sameAccount && cached?.roster) {
      console.warn('[Claude Tuner] ChatGPT roster cache belongs to another account/plan — not reusing');
    }
    return (sameAccount ? cached.roster : null)
      || { defaultAccountId: null, defaultRenewal: null, defaultPendingPlan: undefined, defaultPendingChangeDate: undefined, workspaces: [] };
  }
}

// ── Reset-credit detail (#2092 P1-4): kinds + expiry for the passes /wham/usage only counts ──
// 🔴 READ-ONLY, ONE FIXED PATH. Spending a pass is irreversible and belongs to the user on
// chatgpt.com. This is the only reset-credit path the extension may name (guarded in
// test/provider-fetch-no-store-guard.mjs [4]), and fetchChatGPTApi issues plain GETs only — it
// takes no method or body. Nothing here may pass it a second argument.
const CHATGPT_RESET_DETAIL_PATH = '/backend-api/wham/rate-limit-reset-credits';
const RESET_DETAIL_STATE_KEY = 'chatgptResetDetail';
// The usage endpoint — read once per cycle, and once more right after a reset-credit detail fetch.
// At most once a day per account, or when the held count changes (plan §4: low frequency only).
const RESET_DETAIL_TTL_MS = 24 * 60 * 60 * 1000;
// Failure backoff doubles from 1h up to the daily TTL; a failure never clears the last good detail.
const RESET_DETAIL_BACKOFF_BASE_MS = 60 * 60 * 1000;

function fetchChatGPTResetDetail() {
  return fetchChatGPTApi(CHATGPT_RESET_DETAIL_PATH);
}

// Whether a stored detail still describes what the summary counts: same account, same count.
const resetDetailMatches = (st, accountId, count) => !!st?.detail && st.accountId === accountId && st.count === count;

// One state entry PER ACCOUNT (batch review 1.55.0): a single shared entry let A↔B alternation
// refetch every cycle regardless of the daily TTL. Bounded to the most recently fetched accounts.
const RESET_DETAIL_MAX_ACCOUNTS = 5;

async function readResetDetailState(accountId) {
  const all = (await chrome.storage.local.get({ [RESET_DETAIL_STATE_KEY]: null }))[RESET_DETAIL_STATE_KEY];
  // Older single-entry shape ({ accountId, … }) reads as empty: its detail lacks availableCount and
  // would not merge anyway.
  const byAccount = all && typeof all === 'object' && all.byAccount && typeof all.byAccount === 'object' ? all.byAccount : {};
  return { byAccount, st: Object.hasOwn(byAccount, accountId) ? byAccount[accountId] : null };
}

async function writeResetDetailState(byAccount, accountId, entry) {
  const next = { ...byAccount, [accountId]: entry };
  const keep = Object.entries(next)
    .sort((a, b) => Math.max(b[1]?.fetchedAt || 0, b[1]?.failedAt || 0) - Math.max(a[1]?.fetchedAt || 0, a[1]?.failedAt || 0))
    .slice(0, RESET_DETAIL_MAX_ACCOUNTS);
  await chrome.storage.local.set({ [RESET_DETAIL_STATE_KEY]: { byAccount: Object.fromEntries(keep) } });
}

/**
 * The summary with the detail merged in, fetching the detail only when due. Never throws past the
 * caller's isolation; on any failure the summary is returned as it was (counts, no kinds/expiry).
 * State lives in chrome.storage.local, per account: { byAccount: { [accountId]: { accountId, count,
 * fetchedAt, detail, failedAt, failures } } }.
 */
async function withResetPassDetail(summary, accountId) {
  // 「모름」 stays 「모름」; 0 held needs no detail — there is nothing to classify.
  if (summary?.known !== true || summary.available === 0) return summary;
  const now = Date.now();
  const { byAccount, st } = await readResetDetailState(accountId);
  const fresh = resetDetailMatches(st, accountId, summary.available) && now - st.fetchedAt < RESET_DETAIL_TTL_MS;
  const sameAccountFailures = st?.failures || 0;
  const backoffMs = Math.min(RESET_DETAIL_TTL_MS, RESET_DETAIL_BACKOFF_BASE_MS * 2 ** Math.max(0, sameAccountFailures - 1));
  const inBackoff = sameAccountFailures > 0 && st?.failedAt && now - st.failedAt < backoffMs;
  if (fresh || inBackoff) {
    return resetDetailMatches(st, accountId, summary.available) ? mergeChatGPTResetDetail(summary, st.detail, now) : summary;
  }
  let detail = null;
  try {
    detail = parseChatGPTResetDetail(await fetchChatGPTResetDetail(), now);
    // 🔴 Same account? The detail GET is scoped to the site's ACTIVE workspace, which may have
    // switched since /wham/usage was read (batch review 1.55.0) — and two accounts can hold the
    // same count, so the count check in the merge alone cannot tell. Re-read the active account
    // right after; a different one discards the detail. Costs one GET only when a detail was fetched.
    if (detail) {
      const again = await fetchChatGPTApi(CHATGPT_USAGE_PATH);
      if (chatgptUsageAccountId(again) !== accountId) detail = null;
    }
    // A detail that cannot explain this summary (count mismatch) is not stored as fresh either —
    // it would pin 「kinds unknown」 for the whole TTL; it takes the failure path (short backoff).
    if (detail && detail.availableCount !== summary.available) detail = null;
  } catch (e) {
    console.warn('[Claude Tuner] ChatGPT reset-credit detail fetch failed:', e && e.message);
    detail = null;
  }
  if (!detail) {
    // Keep the last good detail (it still merges while the count is unchanged), count the failure.
    await writeResetDetailState(byAccount, accountId, {
      ...(st || { accountId, count: null, fetchedAt: 0, detail: null }),
      failedAt: now, failures: sameAccountFailures + 1,
    });
    return resetDetailMatches(st, accountId, summary.available) ? mergeChatGPTResetDetail(summary, st.detail, now) : summary;
  }
  await writeResetDetailState(byAccount, accountId, {
    accountId, count: summary.available, fetchedAt: now, detail, failedAt: null, failures: 0,
  });
  return mergeChatGPTResetDetail(summary, detail, now);
}

// The usage half of a ChatGPT org, from one /wham/usage answer — the active account's, or (#2620) an
// inactive one read with its kept bearer. One builder, so the two reads cannot drift apart.
function usageFieldsFrom(usage) {
  const { w5h, w7d } = classifyWindows(usage.rate_limit);
  return {
    h5: w5h?.used_percent ?? null,
    d7: w7d?.used_percent ?? null,
    resetsAt5h: unixToResetTime(w5h?.reset_at),
    resetsAt7d: unixToResetTime(w7d?.reset_at),
    // Reported window lengths. `w7s` is 2592000 (30 days) for Free/Go and 604800 for everyone
    // else — the popup labels from this rather than assuming the slot's nominal length (#954).
    w5s: windowSpan(w5h),
    w7s: windowSpan(w7d),
    // No metered windows at all (Enterprise pilot) — the in-page widgets say "no usage limits"
    // instead of "collecting…", which would never come true. Same flag the Gemini collector sets.
    noLimits: isUnmeteredChatgptUsage(usage),
    // Per-feature limit buckets (e.g. Codex weekly) — display-only, popup gauges.
    additionalLimits: decoration('additional_rate_limits', () => parseAdditionalLimits(usage), []),
    // Models the provider is currently gating (empty on a healthy account — see
    // parseModelAvailability: availability, NOT a usage percentage).
    modelGates: decoration('model_usage', () => parseModelAvailability(usage), []),
    // Which limit the account actually ran into, per the provider. null = nothing exhausted,
    // which is the normal state even at 100% on the weekly window (chat is unmetered since 08-06).
    reachedType: decoration('rate_limit_reached_type', () => parseReachedType(usage), undefined),
  };
}

// Statuses that mean a kept bearer will never read its account again: expired/revoked (401),
// workspace gone (402 deactivated_workspace). NOT 403 — that is also Cloudflare's answer, which says
// nothing about the token.
const KEPT_TOKEN_DEAD_STATUSES = new Set([401, 402]);

// #2620 — an account the web app is NOT on, read with the bearer kept from when it was. Its usage
// fields when the answer is that very account for that very ChatGPT user; null otherwise (no kept
// token, a failed read, or an answer about someone/something else — that token is dropped).
async function readWithKeptToken(orgKey, isThisAccount, userId) {
  const token = await keptChatGPTToken(orgKey, userId);
  if (!token) return null;
  const r = await fetchChatGPTWithKeptToken(CHATGPT_USAGE_PATH, token);
  if (!r.ok) {
    if (KEPT_TOKEN_DEAD_STATUSES.has(r.status)) await forgetChatGPTToken(orgKey);
    return null;
  }
  const u = r.data;
  if (!u || u.user_id !== userId || !isThisAccount(chatgptUsageAccountId(u))) {
    await forgetChatGPTToken(orgKey);
    return null;
  }
  if (!u.rate_limit && !isUnmeteredChatgptUsage(u)) return null;
  return usageFieldsFrom(u);
}

/**
 * Collect ChatGPT usage data.
 * Returns { success, orgs: [{ uuid, name, plan, provider, isPrimary, h5, d7, ... }] }
 * Fails silently (returns empty orgs) if user is not logged into ChatGPT.
 */
export async function collectChatGPT(force = false, userManual = false) {
  await noteProviderAttempt('chatgpt');
  const loggedIn = await isChatGPTLoggedIn();
  if (!loggedIn) {
    // 🔴 Record it. This early return is the MOST COMMON failure — signed out of ChatGPT — and it
    // happens before any API call, so it never produced one of the `err_chatgpt_*` codes. Exposing
    // those codes without this would still leave the ordinary case invisible (#852).
    await noteProviderError('chatgpt', 'err_chatgpt_not_logged_in');
    // Counted only: a precheck has no response to have a shape, and being signed out is not drift.
    // It still belongs in the denominator, or "nobody uses it" and "it broke" read the same.
    await noteDriftOutcome('chatgpt', 'error', null);
    return { success: false, orgs: [] };
  }

  // Per-cycle send outcome. Applied once at the end, so a later workspace's success cannot erase
  // an earlier failure (see sendChatGPTSnapshot).
  const sendOutcome = { failed: null, ok: 0 };
  try {
    const { data: usage, token: usageToken } = await fetchChatGPTApiWithToken(CHATGPT_USAGE_PATH);

    // 🔴 Computed on the RAW response, before the give-up below and before parseAdditionalLimits
    // truncates the bucket list to 5. Neither the early return nor the payload can answer "what did
    // the response actually look like" once those have happened.
    const shape = chatgptUsageShape(usage);

    // An unmetered account (Enterprise pilot: rate_limit null, credits unlimited) is collected with
    // usage null rather than dropped as a malformed response.
    if (!usage?.rate_limit && !isUnmeteredChatgptUsage(usage)) {
      console.warn('[Claude Tuner] ChatGPT: unexpected /wham/usage response');
      await noteProviderError('chatgpt', 'err_chatgpt_collect_failed');
      // Same early-return hole as the Gemini twin: no snapshot means no observation unless the
      // shape is held for a carrier that is already going out.
      await noteDriftOutcome('chatgpt', 'parse_fail', {
        stage: 'parse', code: 'err_chatgpt_collect_failed',
        sig: shape.sig, unknownKeys: shape.unknownKeys, unknownWithheld: shape.unknownWithheld,
      });
      return { success: false, orgs: [] };
    }
    await noteDriftOutcome('chatgpt', 'success', null);

    const accountId = chatgptUsageAccountId(usage);
    const email = usage.email || null;

    // One accounts/check fetch (cached ~daily, but busted when the active account
    // changes) gives both the active account's renewal date and the full workspace
    // roster for multi-org enumeration. A user-manual "수집" refetches it now, so a
    // just-scheduled plan change lands on this cycle rather than waiting out the 24h roster TTL.
    // Only userManual busts the cache — NOT an automatic `force`, which for this provider comes
    // from an unrelated Claude trigger (e.g. a Claude 429) and shouldn't hit accounts/check.
    const roster = await getChatGPTAccountsRoster(accountId, usage.plan_type, userManual);
    const renewalDate = roster.defaultRenewal;
    // The menu's label when accounts/check gives a trusted one for THIS account (Enterprise pilot:
    // /wham/usage says 'business'), else /wham/usage's plan_type as before.
    const plan = roster.activeDisplayPlan || chatgptPlanName(usage.plan_type);
    // #2458: /wham/usage sometimes keys the PERSONAL account by its UUID instead of its usual `user-…`
    // id. File it under `user-…` so it stays one org (history, send gate, 3-org cap, auto orders) — the
    // reads that ask ChatGPT about "the active account" (reset detail, VAT, training) keep `accountId`.
    const orgKey = roster.personalOrgKey || accountId;
    // #2332: is a downgrade an automatic order scheduled on this account still in place? Read on THAT
    // account (not the roster's `default`), only while one is ours, at most hourly. Orders are keyed by
    // the org key, so this is too.
    void checkChatgptReservation(orgKey).catch(() => {});
    // #2620: keep this account's bearer (memory only) so it can still be read after the user switches
    // the web app to another account. Filed under the org key, for this ChatGPT user only.
    if (usageToken && typeof usage.user_id === 'string') {
      await keepChatGPTToken(orgKey, usageToken, usage.user_id).catch(() => {});
    }

    const org = {
      uuid: orgKey,
      name: email || 'ChatGPT',
      email: email || null, // provider account email (shown in the popup footer)
      plan: plan,
      provider: 'chatgpt',
      isPrimary: false,
      // The account chatgpt.com is on right now (/wham/usage answers for it). The in-page panel shows
      // this one even when another ChatGPT account is pinned (Codex R1-B2).
      isActive: true,
      ...usageFieldsFrom(usage),
      renewalDate, // next-billing date (accounts/check entitlement.renews_at); may be null
      // Scheduled plan change from accounts/check entitlement.scheduled_plan_change
      // (e.g. "changes to Plus on 7/22"); null when no downgrade/change is scheduled.
      pendingPlan: roster.defaultPendingPlan || null,
      pendingChangeDate: roster.defaultPendingChangeDate || null,
      spendUsed: null,
      spendLimit: null,
      extraUsage: null,
      // Raw-array census for server-side observation only — never rendered (#1184).
      bucketCensus: decoration('bucket_census', () => summarizeLimitBuckets(usage), null),
      // Reset passes held (#2092) — `rate_limit_reset_credits`, already in this response. Kept
      // locally as is; 🔴 the server gets only resetPassField()'s disclosed summary (P0b, /privacy
      // section 2), never this object. Extra workspaces get none — /wham/usage describes the
      // active account only.
      resetPasses: decoration('reset_passes', () => parseChatGPTResetSummary(usage).summary, unknownResetPassSummary('chatgpt')),
      // The account those passes belong to, as /wham/usage named it (not the #2458 org key): the
      // auto-use consumer spends only while /wham/usage still answers for this account (#3405).
      resetAccountId: accountId,
    };

    // Kinds + expiry from the detail GET (P1-4), inside the same failure isolation as decoration():
    // whatever happens there, the summary above stands and the 5h/7d numbers go out.
    try {
      org.resetPasses = await withResetPassDetail(org.resetPasses, accountId);
    } catch (e) {
      console.warn('[Claude Tuner] ChatGPT reset_pass_detail skipped:', e && e.message);
      noteDriftEvent('chatgpt', { stage: 'decorate:reset_pass_detail', code: unclassifiedCode('err_chatgpt_unclassified', e) });
    }

    // Append to local usage history (for chart display)
    await appendUsageHistory({
      t: Date.now(),
      h5: org.h5,
      d7: org.d7,
      p: plan,
      r7: org.resetsAt7d,
      org: org.uuid,
      eu: null,
      el: null,
    });

    // Send snapshot to server — delta-gated (shared with Claude collectors).
    // Skip unchanged heartbeats the server would only dedup; local history above
    // is always kept so the popup chart stays continuous. Returned org is
    // unaffected, so popup/merge display is independent of the gate.
    // `plan` + `pendingPlan` + `pendingChangeDate` opt this gate into plan/pending-change detection
    // (send-gate.js): a scheduled plan change carries no usage delta, so without these it would only
    // ride the heartbeat and could be dropped by the server's usage-only dedup. The pending fields
    // come from the RAW roster (not org.*, which coerces `|| null`) so a fetch-failure roster's
    // `undefined` stays UNKNOWN and the gate doesn't read it as a cancellation.
    const gateValues = { h5: org.h5, d7: org.d7, extraUsed: null, resetsAt5h: org.resetsAt5h, resetsAt7d: org.resetsAt7d, plan: org.plan, pendingPlan: roster.defaultPendingPlan, pendingChangeDate: roster.defaultPendingChangeDate };
    const gate = await gateProviderSnapshot(org.uuid, gateValues, { force, provider: 'chatgpt', userManual });
    if (gate.send) {
      // Commit only on a confirmed-successful POST so a failed send leaves the
      // gate unadvanced and the next cycle retries (no silent drop of a change).
      // Rides an existing POST; does not decide whether one happens. Committed only on success.
      const { rider: driftRider, commit: driftCommit } = await buildDriftRider('chatgpt', shape, { label: plan, raw: usage.plan_type });
      const res = await sendChatGPTSnapshot(org, email, plan, { force: shouldForceProviderPost(gate.reason, userManual), sendOutcome, driftRider, sendMeta: gate.meta, sessionKey: orgKey, sessionPlan: plan }).catch(e => {
        console.warn('[Claude Tuner] ChatGPT snapshot send failed:', e.message);
        sendOutcome.failed = sendOutcome.failed || 'err_send_failed';
        return null;
      });
      if (res) {
        await gate.commit();
        if (driftRider) await driftCommit();
        // Mirror the skip log for the sent case, WITH the subscription fields the payload
        // carried — a successful send being silent is what made the null-pending incident
        // undiagnosable from the SW console.
        console.log(`[Claude Tuner] ChatGPT snapshot sent (${gate.reason}, pending=${org.pendingPlan || 'none'})`);
      }
    } else {
      console.log(`[Claude Tuner] ChatGPT delta-gate skip (${gate.reason})`);
    }

    // #2157 — VAT verdict of the paid personal ChatGPT plan (Stripe tax on the plan-change preview, read
    // at most daily), sent on its own route when it changes (bg/vat.js) under the same identity and
    // blocks as this snapshot. NOT awaited: an optional read must never delay or hang the cycle.
    // Tracked so an account switch waits for it (see the Claude call in bg/collect.js).
    void trackPendingSend(resolveIngestIdentity(email).then((ingest) => syncChatGPTVatStatus(accountId, usage.plan_type, ingest)).catch(() => {}));
    // #1889 — the account's training-data setting, filed under its personal account (bg/training.js): read
    // at most every 30 min, sent on its own route only when it changes. Same identity, blocks and tracking.
    void trackPendingSend(resolveIngestIdentity(email).then((ingest) => syncChatGPTTraining(accountId, usage.plan_type, ingest)).catch(() => {}));
    // #2332 — whether Pro-only models are picked (two booleans from settings/user, bg/pro-model-signal.js): read
    // and sent at most once a day on its own route. Same identity, blocks and tracking.
    void trackPendingSend(resolveIngestIdentity(email).then((ingest) => syncChatGPTProModelSignal(accountId, ingest)).catch(() => {}));

    // Extra workspaces (Phase 1): enumerate every active, accessible workspace the
    // user belongs to beyond the active account. /wham/usage is scoped to the bearer's account, so
    // these carry plan + renewal only — UNLESS a bearer kept from when that workspace was active is
    // still alive (#2620): then its usage is read with it, below.
    //
    // 🔴 The `ws.accountId !== org.uuid` filter is the invariant itself, stated where the two
    // sends are visible together: ONE CYCLE NEVER SENDS TWO SNAPSHOTS FOR THE SAME ORG KEY. The
    // roster already excludes the active account, but that exclusion depends on accounts/check
    // agreeing with /wham/usage about which account is active — and it is exactly that agreement
    // that failed in #1144. This check needs no such agreement: it compares the id the primary
    // snapshot was keyed by against the id each extra send would be keyed by. Keep both. The raw
    // /wham/usage id is checked too: with #2458 the primary org key may be `user-…` while the
    // account's UUID is what a roster entry would carry.
    const extraOrgs = roster.workspaces
      .filter((ws) => ws.accountId !== org.uuid && ws.accountId !== accountId)
      .slice(0, MAX_EXTRA_WORKSPACES).map((ws) => ({
      uuid: ws.accountId,
      name: ws.name || 'ChatGPT Workspace',
      email: email || null,
      plan: ws.plan,
      provider: 'chatgpt',
      isPrimary: false,
      h5: null,
      d7: null,
      resetsAt5h: null,
      resetsAt7d: null,
      // Usage is null for extra workspaces (per-account token needed), so there is no window
      // either — stated explicitly so org-merge does not carry a stale span forward.
      w5s: null,
      w7s: null,
      renewalDate: ws.renewal,
      pendingPlan: ws.pendingPlan || null,
      pendingChangeDate: ws.pendingChangeDate || null,
      spendUsed: null,
      spendLimit: null,
      extraUsage: null,
    }));

    // #2620 — fill each inactive account's usage from its kept bearer, when there is one. The
    // personal account while a workspace is active (accounts/check still names it `default`, so the
    // roster leaves it out) is read the same way; read, it is sent like any workspace — unread, it is
    // LISTED, NEVER SENT (see chatgptInactivePersonal): a usage-null row under its key would overwrite
    // the real one, and a carried-over number would read as current (Codex R1-B1). `localOnly` also
    // keeps it out of rec reconciliation and history.
    const ip = roster.inactivePersonal;
    const localOrgs = [];
    try {
      const userId = typeof usage.user_id === 'string' ? usage.user_id : null;
      if (userId) {
        for (const ex of extraOrgs) {
          const read = await readWithKeptToken(ex.uuid, (id) => id === ex.uuid, userId);
          if (read) Object.assign(ex, read);
        }
      }
      if (ip && ip.orgKey !== org.uuid && !extraOrgs.some((ex) => ex.uuid === ip.orgKey)) {
        const personal = {
          uuid: ip.orgKey, name: email || 'ChatGPT', email: email || null, plan: ip.plan, provider: 'chatgpt',
          isPrimary: false, h5: null, d7: null, resetsAt5h: null, resetsAt7d: null, w5s: null, w7s: null,
          renewalDate: ip.renewal, pendingPlan: ip.pendingPlan || null, pendingChangeDate: ip.pendingChangeDate || null,
          spendUsed: null, spendLimit: null, extraUsage: null,
        };
        // /wham/usage names the personal account by its `user-…` key or, now and then, its UUID (#2458).
        const read = userId
          ? await readWithKeptToken(ip.orgKey, (id) => id === ip.orgKey || id === ip.accountId, userId)
          : null;
        if (read) extraOrgs.push(Object.assign(personal, read));
        else localOrgs.push({ ...personal, localOnly: true });
      }
    } catch (e) {
      console.warn('[Claude Tuner] ChatGPT kept-token reads skipped:', e && e.message);
    }

    // 🔴 THE WORKSPACE LOOP CANNOT TAKE THE PRIMARY ORG WITH IT. By this line the primary snapshot
    // has gone out (or been gated) and `org` holds the numbers every surface renders from; a throw
    // below used to fall through to the catch and return `orgs: []` — the server had the
    // snapshot, the popup and the in-page strip had nothing, forever, and only for accounts that
    // HAVE extra workspaces (Business/Enterprise). Recorded like any other failure, but the org
    // list is returned regardless.
    try {
    for (const ex of extraOrgs) {
      // Gate per workspace uuid so unchanged workspaces only re-send on the heartbeat floor. Usage is
      // null unless a kept bearer read it (#2620) — then a usage change triggers like the primary's.
      const exGate = await gateProviderSnapshot(
        ex.uuid,
        { h5: ex.h5, d7: ex.d7, extraUsed: null, resetsAt5h: ex.resetsAt5h, resetsAt7d: ex.resetsAt7d, plan: ex.plan, pendingPlan: ex.pendingPlan, pendingChangeDate: ex.pendingChangeDate },
        { force, provider: 'chatgpt', userManual },
      );
      if (!exGate.send) continue;
      // An account NOT read this cycle whose last send carried real usage (it was active, or read with
      // a kept token that has since expired): ANY snapshot now would overwrite those numbers on the
      // server — latest_snapshot takes the usage columns as sent, null included (#2620 R1-B1/R2-B1, the
      // #1144 harm by another route). Nothing goes out, not even a plan change: the gate keeps its last
      // sent values, so the change is sent the next time this account is actually read.
      const unread = ex.h5 == null && ex.d7 == null && !ex.noLimits;
      if (unread && exGate.hadUsage) continue;
      // A workspace is never the user's primary data source, so force is_extra_org
      // even for ChatGPT-only users (must not overwrite the users row's plan). A
      // plan/pending change (or a user-manual collect) marks the POST force so the server
      // stores it rather than deduping this usage-null workspace heartbeat.
      const res = await sendChatGPTSnapshot(ex, email, ex.plan, { forceExtraOrg: true, force: shouldForceProviderPost(exGate.reason, userManual), sendOutcome, sendMeta: exGate.meta, sessionKey: orgKey, sessionPlan: plan }).catch((e) => {
        console.warn('[Claude Tuner] ChatGPT workspace snapshot send failed:', e.message);
        sendOutcome.failed = sendOutcome.failed || 'err_send_failed';
        return null;
      });
      if (res) await exGate.commit();
    }
    } catch (e) {
      console.warn('[Claude Tuner] ChatGPT extra workspaces skipped:', e && e.message);
      await noteDriftEvent('chatgpt', { stage: 'workspaces', code: unclassifiedCode('err_chatgpt_unclassified', e) });
    }

    await noteProviderSuccess('chatgpt', email);
    // 🔴 ANY failed POST in this cycle keeps the send axis red, even if others succeeded. A
    // provider sends several snapshots (primary + extra workspaces); clearing per POST let a later
    // workspace 2xx erase the primary's failure (Codex DEPLOY-BLOCKER).
    if (sendOutcome.failed) await noteProviderSendError('chatgpt', sendOutcome.failed);
    else if (sendOutcome.ok) await noteProviderSendOk('chatgpt');
    return { success: true, orgs: [org, ...extraOrgs, ...localOrgs] };
  } catch (e) {
    console.warn('[Claude Tuner] ChatGPT collection failed:', e.message);
    // The reason dies here otherwise: the caller only sees `success:false`, and background.js
    // catches that again with `.catch(() => {})`. Store it before it is lost (#852).
    const st = await noteProviderError('chatgpt', e);
    // 🔴 AN EVENT, NOT ONLY A COUNTER — and the reason is the HTTP STATUS.
    //
    // `noteDriftOutcome(p, 'error', null)` increments a counter, and counters ride ONLY that
    // provider's shape rider, which needs a snapshot to have gone out. A provider that NEVER
    // succeeds therefore emitted nothing on this axis at all: verified on a real account
    // (2026-09-11), zero chatgpt rows over a week of continuous failure while claude and gemini
    // rows flowed from the same install.
    //
    // GA does count the reason, so this is not the only channel — but `noteProviderError` sends
    // `baseReason(code)`, which DROPS the status on purpose. So GA can say `err_chatgpt_http`
    // happened and can never say whether it was a 404 or a 500. This event is the only carrier
    // that keeps `:NNN`. A healthy provider's shape rider drains EVERY provider's events, so a
    // working Claude or Gemini carries a permanently failing ChatGPT's — the failing provider need
    // never succeed. 🪤 `buildDriftEventsRider` is NOT an unconditional heartbeat for that job: its
    // caller is the Claude FAILURE path (bg/collect.js), throttled and gated on an account email.
    //
    // 🪤 The PRECHECK path above is deliberately still counter-only. It is 5,185 install-days in
    // the 8 days to 2026-09-10 — the largest single reason — and it carries no status and nothing
    // we do not already know. Widening it would buy volume, not signal.
    // No shape: the throw may have come from the fetch, before there was a response to read.
    // 🔑 A FINER CODE FOR THE OBSERVATION ONLY — the stored, user-facing code is untouched above.
    //
    // The API layer converts everything it throws into an `err_chatgpt_*` code, so a message that
    // does NOT start with `err_` cannot have come from there: it is an exception out of OUR
    // collection logic (a parse, a field that was not the shape we assumed). Claude names that
    // `err_claude_unclassified` (bg/collect.js:1884) and it is the same question here — "is this
    // the provider or is this us" halves the search space.
    //
    // 🪤 It stays OUT of PROVIDER_ERROR_CODES on purpose. A user cannot act on "unclassified", and
    // the sentence they should read is the same one `collect_failed` already gives them. The split
    // is for the readout, so it lives only where the readout looks.
    const rawMsg = (e && e.message) || '';
    const storedCode = (st && st.lastError && st.lastError.code) || 'err_chatgpt_collect_failed';
    await noteDriftOutcome('chatgpt', 'error', {
      stage: 'collect',
      code: (storedCode === 'err_chatgpt_collect_failed' && rawMsg.indexOf('err_') !== 0)
        ? unclassifiedCode('err_chatgpt_unclassified', e)
        : storedCode,
    });
    return { success: false, orgs: [] };
  }
}

// Send ChatGPT snapshot to server (same /api/snapshots endpoint)
// Uses ext_token email (Claude email) as user_email for server identity,
// preserves ChatGPT email in provider_email for reference.
/** Personal plans an automatic ChatGPT order changes (bg/plan-auto-chatgpt.js CHATGPT_PLAN_SLUG). */
const AUTO_CHATGPT_PLANS = ['Plus', 'Pro 5x', 'Pro 20x'];
/** #3955 C-2: `plan_auto_orgs` for a ChatGPT POST — the session's org key (orders are keyed `user-…`, #4030).
 *  A personal plan whose key is still the UUID (accounts/check failed this cycle — the executor maps it then,
 *  activeUsageKey) is undeclared = unrestricted, as before (Codex R4-B2); a workspace or unknown session = none. */
export function chatgptSessionOrgs(sessionKey, sessionPlan = null) {
  if (typeof sessionKey !== 'string' || !sessionKey || sessionKey === 'unknown') return [];
  if (sessionKey.startsWith('user-')) return [sessionKey];
  return AUTO_CHATGPT_PLANS.includes(sessionPlan) ? undefined : [];
}

async function sendChatGPTSnapshot(org, chatgptEmail, plan, { forceExtraOrg = false, force = false, sendOutcome = null, driftRider = null, sendMeta = null, sessionKey = null, sessionPlan = null } = {}) {
  const config = await getConfig();
  if (!config.serverUrl) return;

  // Server identity — ONE rule for every collector, in bg/storage.js (see
  // docs/DESIGN-authenticated-attribution.md). The ext_token identity now wins: if this install
  // proved it is A, this provider's usage belongs to A even though the ChatGPT account is B.
  // `accountCache` is still read here for isExtraOrg below (a Claude account means this
  // provider is an extra org, which is a different question from identity).
  const { accountCache } = await chrome.storage.local.get({ accountCache: null });
  const serverEmail = await resolveIngestIdentity(chatgptEmail);
  if (!serverEmail) {
    console.warn('[Claude Tuner] ChatGPT snapshot skipped: no email (no Claude/independent account and no ChatGPT email)');
    return;
  }

  // When there is no Claude account, this provider is the user's primary data,
  // so the snapshot must maintain the users row (current_plan, last_seen_at).
  // For Claude users it's an "extra org" that must not overwrite current_plan.
  // Extra ChatGPT workspaces are never primary data, so callers force this true.
  const isExtraOrg = forceExtraOrg || !!accountCache?.email;

  const extVersion = chrome.runtime.getManifest().version;

  const payload = {
    user_email: serverEmail,
    plan: plan,
    collected_at: new Date().toISOString(),
    ext_version: extVersion,
    // `window_seconds` is additive and OPTIONAL: today's server ignores it, and Phase 2 of
    // docs/DESIGN-window-span-preservation.md persists it. Sending it now means that when the
    // server side ships, the clients already updated are contributing spans immediately instead
    // of waiting out a second CWS review. Absent/null on old clients → NULL column, which every
    // consumer must read as "not reported" (§7 of that doc).
    five_hour: {
      utilization: org.h5,
      resets_at: org.resetsAt5h,
      window_seconds: org.w5s ?? null,
    },
    seven_day: {
      utilization: org.d7,
      resets_at: org.resetsAt7d,
      window_seconds: org.w7s ?? null,
    },
    claude_org_uuid: org.uuid,
    provider: 'chatgpt',
    provider_email: chatgptEmail || null,
    is_extra_org: isExtraOrg,
    install_id: await getOrCreateInstallId(),
    // #1445 step B. 🔴 A CLAIM from the request BODY — the server stores it under `claimed_`
    // and never lets it overwrite what it derived from the request's own headers.
    // Spread, not assigned: an unreadable platform must be ABSENT, never `null`.
    ...(await platformField()),
    ...(await installTypeField()), // #3593 — how Chrome installed this extension (company policy = 'admin')
    // Reset-pass summary (#2092 P0b) — the disclosed fields only, never the org object's summary
    // itself. Extra workspaces carry none (absent → `{}`).
    ...resetPassField(org.resetPasses),
    // Force = "store, don't dedup": the server's usage-only dedup (sig cache / D1) keys on
    // h5/d7/r7, so a plan/pending change with flat usage would otherwise be dropped. Set only on
    // plan/pending-change or user-manual sends (shouldForceProviderPost) — flat heartbeats stay dedupable.
    ...(force ? { force: true } : {}),
    // #2333: is_heartbeat + send_reason (send-gate.js sendMeta) — observation, not a dedup input.
    ...(sendMeta || {}),
  };

  // Model-scoped limit (e.g. Codex 'GPT-5.3-Codex-Spark') rides the shared `seven_day_omelette`
  // slot — the same slot Claude reuses for its weekly_scoped model. The slot name says 7d for
  // historical reasons only; the row's `seven_day_omelette_window_seconds` says how long the
  // window actually is, which is why a 5h bucket may ride it now (#926). Only the primary org
  // carries additionalLimits; extra workspaces have none → slot stays unset.
  const scopedModel = pickScopedModel(org.additionalLimits);
  if (scopedModel) payload.seven_day_omelette = scopedModel;

  // Observation-only rider (#1184). The server writes this to Analytics Engine and stores NOTHING
  // in D1 — the hot path may not take on another D1 statement, read or write. Sent only when there
  // is something to say, so an ordinary heartbeat's body does not grow.
  //
  // 🔴 Deliberately NOT part of the dedup signature. The server's usage-only dedup keys on
  // h5/d7/r7, and that is correct here: if a bucket appears or a model gets gated while usage sits
  // flat, we would rather lose that observation than start forcing stores on every heartbeat.
  // The census is a population question ("which plans see which buckets"), not a per-account
  // timeline, so sampling it through whatever the dedup lets through is sufficient.
  // 🔴 `bucket_count` IS SENT WHEN IT IS ZERO. An earlier cut gated the whole rider on
  // "is there anything to say", counting 0 as nothing — which silently excluded the exact
  // population this rider exists to measure. #1184's open question is "when a Plus account has no
  // scoped bucket, is `additional_rate_limits[]` empty, or did pickScopedModel just not choose?"
  // Only a count-0 row answers that, and under the old gate the ordinary healthy account
  // ({ additional_rate_limits: [], model_usage: {...available...}, rate_limit_reached_type: null })
  // emitted no row at all. Its silence would then be indistinguishable from "not ChatGPT" /
  // "old client" / "dedup-skipped" / "flag off" — so the query in ae.ts would read
  // "no Plus account has an empty array", which is the opposite of what it means.
  //
  // Cost of always sending it: ~20 bytes, on ChatGPT snapshots that already passed the send gate.
  // The optional members below stay conditional — those really are "nothing to say" when absent.
  // 🔴 THREE states, not two, and every pair of them has been conflated at some point in this file:
  //
  //   key absent   — we never fetched /wham/usage for this org at all. EXTRA WORKSPACES are this:
  //                  the roster names them but usage needs a per-account token, so they arrive with
  //                  h5/d7 null and none of these fields set. They must emit NOTHING. Attaching an
  //                  empty rider would have AE record reached_type='none' + bucket_count=-1 for a
  //                  workspace we never looked at — phantom "healthy" rows contaminating the census.
  //   null         — we fetched, and the response had no `additional_rate_limits` field.
  //   object       — we fetched, and the field was there (count may legitimately be 0).
  //
  // `in` rather than a truthiness test precisely because null and undefined must part ways here:
  // the primary org always sets the key (to an object or to null), extra workspaces never set it.
  // 🔴 Separate from provider_obs below, which is a per-ACCOUNT census keyed to this snapshot.
  // This one is a per-INSTALL schema observation with its own flush cadence, and merging them
  // would tie a population question to a per-account dedup that drops most of its rows.
  if (driftRider) payload.drift_obs = driftRider;

  if ('bucketCensus' in org) {
    const census = org.bucketCensus;
    payload.provider_obs = {
      ...(census ? { bucket_count: census.count } : {}),
      ...(census && census.names.length ? { bucket_names: census.names } : {}),
      // `!== undefined` and NOT a truthiness test: null is a real, load-bearing value here
      // ("reported, nothing exhausted") and must survive into the payload as an explicit null.
      ...(org.reachedType !== undefined ? { reached_type: org.reachedType } : {}),
      ...(org.modelGates && org.modelGates.length
        ? { gated_models: org.modelGates.map((g) => g.model) }
        : {}),
    };
  }

  // Attach the next-billing date and any scheduled plan change so the server persists
  // them on this org's snapshot row (same `subscription` shape the Claude collector
  // uses). The server keeps `users.renewal_date`/`users.pending_plan` Claude-only, so
  // these never overwrite a Claude renewal/pending; the per-(org,provider) snapshot row
  // is what the dashboards read for ChatGPT.
  if (org.renewalDate || org.pendingPlan) {
    payload.subscription = {};
    if (org.renewalDate) payload.subscription.renewal_date = org.renewalDate;
    if (org.pendingPlan) {
      payload.subscription.pending_plan = org.pendingPlan;
      payload.subscription.pending_change_date = org.pendingChangeDate || null;
    }
  }

  // Shared helper handles auth recovery (401/403), account deletion (410),
  // and ext_token rotation — critical for independent accounts whose provider
  // snapshots are their only server contact. Returns the server result on
  // success, or null on any failure (caller uses this to gate the commit).
  // #1020: a send that never lands is invisible otherwise — the popup keeps showing local data
  // while the dashboard stays empty. `postSnapshot` only calls this for failures that have no
  // other surface; everything auth/upgrade/deletion related already raises its own popup state.
  //
  // 🔴 The outcome is ACCUMULATED for the whole cycle, not applied per POST. One provider can send
  // several snapshots (primary + extra workspaces); clearing on each success let a later workspace
  // 2xx erase the primary's failure, so the user was told everything was fine while their main
  // account never reached the server (Codex DEPLOY-BLOCKER).
  // Per-pass detail (#2092 P3) — only on a snapshot that is actually being sent.
  // #2332: this build executes automatic ChatGPT downgrade orders (bg/plan-auto-chatgpt.js). The server
  // delivers one only on a ChatGPT POST that declares it (and ≥ its ChatGPT version floor).
  payload.plan_auto_exec = AUTO_PATH_CAPABILITY;
  // #3955 C-2: the one account this browser can run an order on is the SESSION's (bg/plan-auto-chatgpt.js waits
  // until activeUsageKey() is the target) — declared on every POST, an extra account's included, so the server
  // delivers an order to a browser whose session is its target and never to one that only reads it by token.
  payload.plan_auto_orgs = chatgptSessionOrgs(sessionKey, sessionPlan);
  // A cancel order needs this browser's own record of the reservation (planAutoPrecheckChatgpt) — declared so the
  // server gives it to such a browser first (Codex C-2d R2-B1; any browser after a priority window, exec.ts).
  // Only the session account's own record: a cancel runs only on the session's account, and no other account's key
  // (a Claude org, an earlier ChatGPT account) rides this POST.
  // A personal session still keyed by UUID (plan_auto_orgs undeclared): unrestricted, as before (R5-B1) — unless this
  // browser holds no ChatGPT reservation record at all (#4043): then it declares none, so it never takes a cancel
  // order's priority window from the browser that holds the record. Unreadable storage keeps it undeclared.
  payload.plan_auto_reserved = payload.plan_auto_orgs === undefined
    ? (await anyChatgptReservation().catch(() => true) ? undefined : [])
    : sessionKey && await ourReservation(sessionKey).catch(() => null) ? [sessionKey] : [];
  const consentUi = await consentUiFor(payload.user_email);   // #3281 §9.2 I5 — see bg/plan-auto.js
  if (consentUi) payload.consent_ui = consentUi;
  void sweepOrphanChatgptTab();
  // #2503: why the last automatic order run waited (no tab, session, read) — the server records it in AE only.
  const planAutoWait = await readPlanAutoWait();
  if (planAutoWait) payload.plan_auto_wait = { order_id: planAutoWait.order_id, reason: planAutoWait.reason };
  const commitResetPassDetail = await attachResetPassDetail(payload, org.resetPasses);
  const posted = await postSnapshot(config, payload, (code) => {
    if (!sendOutcome) return;
    if (code) sendOutcome.failed = sendOutcome.failed || code;
    else sendOutcome.ok += 1;
  });
  // postSnapshot returns null when it withheld or failed the POST, else the server's reply — the
  // detail counts as sent only when that reply says it was stored (reset_pass_stored).
  await commitResetPassDetail(posted);
  // A skip_org reply returns before the server records it (Codex R1 후속) — keep it for the next POST.
  if (posted && !posted.skip_org && planAutoWait) await clearPlanAutoWait(planAutoWait);
  // #2332: an automatic ChatGPT order rides the reply. Its own module, its own checks (the session must
  // be the order's account — so it needs no account-switch tracking); any other reply flushes queued
  // reports. NOT awaited (CWS batch review): the collection cycle — and the Gemini collection and account
  // switch after it — must never wait on an order or a report.
  if (posted?.plan_order?.source === 'auto' && posted.plan_order.provider === 'chatgpt') {
    void handleAutoChatgptOrder(config, posted.plan_order, payload.user_email)
      .catch((e) => console.warn('[Claude Tuner] auto ChatGPT order handling failed:', e?.message));
  } else if (posted) {
    void flushAutoReports(config).catch(() => {});
  }
  return posted;
}
