// The billing entitlement cache instance (bg/entitlement-cache.js holds the rules) wired to
// chrome.storage and the server, and the compare-status write-through.
// Moved verbatim from background.js (#3400) — no listener is registered here.
import { getConfig, getLastStatus, authedFetch } from './storage.js';
import { createEntitlementCache } from './entitlement-cache.js';

// === Billing entitlement cache (`ct_entitlement`) — bg/entitlement-cache.js ===
// One shape, two writers, a 1h NEGATIVE entry for failed fetches and one in-flight fetch per
// account (1.32.0). The module owns the rules; this file supplies the account, the storage and the
// network step, so test/entitlement-cache-guard.mjs executes the same code with stubs.
/** The account the cache is scoped to: the last snapshot's email, else the independent account's. */
export async function resolveEntitlementEmail() {
  const status = await getLastStatus().catch(() => null);
  let email = status?.snapshot?.user_email;
  if (!email) {
    try {
      const { independentAccount } = await chrome.storage.local.get({ independentAccount: null });
      email = independentAccount?.email || null;
    } catch { email = null; }
  }
  return email || null;
}
export const entitlementCache = createEntitlementCache({
  storage: chrome.storage.local,
  // `/api/users/entitlement` is behind authMiddleware, which DOES accept our ext_token, and reports
  // the flat billingSummary. Deliberately NOT `/api/me` (googleAuthMiddleware: session/Google only —
  // the extension holds no session token, so it 401'd forever and the folders gate was permanently
  // free) and NOT `/api/folders` (404 on FOLDER_SYNC_ENABLED=0 says nothing about Pro; its 403 is
  // 'Pro required' OR 'Email mismatch'). A non-2xx is `{ok:false}` (the module caches the failure);
  // transport / body errors throw (same).
  fetchEntitlement: async (email) => {
    const config = await getConfig().catch(() => null);
    if (!config?.serverUrl) return { ok: false };
    const resp = await authedFetch(config, `${config.serverUrl}/api/users/entitlement`, {
      headers: { 'X-User-Email': email },
    });
    if (!resp.ok) return { ok: false };
    const data = await resp.json();
    // Flat billingSummary — NOT nested under `billing` like /api/me's payload was.
    return { ok: true, plan: data?.plan === 'pro' ? 'pro' : 'free' };
  },
});
/**
 * Write-through from the compare status (plan compare-quota-premium §2 / AC3): the server's `pro`
 * on a SUCCESSFUL `GET /api/compare/status` is the same isPro(users row) the entitlement endpoint
 * reports — the ad gate flips on the next render instead of in 24h. Called only from readQuota's
 * ok:true branch: a failed / 401 / 404 status never writes, so a transient error cannot demote a
 * real Premium to free. Never throws (the status must not depend on storage health).
 */
export async function syncEntitlementFromCompare(pro) {
  try {
    await entitlementCache.syncFromStatus(await resolveEntitlementEmail(), pro);
  } catch { /* storage unavailable: the 24h path still applies */ }
}
