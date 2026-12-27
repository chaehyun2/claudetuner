// === Plan recommendation fetch ===
// Pull plan recommendations from the worker on a slow timer instead of relying on the ingest
// POST response. The snapshot POST response used to carry `result.recommendation`, but that path
// is now cache-only and mostly null, so a dedicated GET is the authoritative delivery channel.
//
// The GET returns ALL of the user's recommendations at once:
//   { recommendation, recommendations_by_provider: { <provider>: { <orgUuid|'-'>: <rec> } } }
// `recommendation` is the Claude (org-less) legacy slot; `recommendations_by_provider` holds the
// non-Claude per-org recs. Both rec objects are already extension-formatted (same shape the ingest
// POST response `result.recommendation` carried), so the popup renderer reads them verbatim from
// `lastStatus.recommendation` and `lastStatus.recommendations_by_provider[provider][org||'-']`.

import { authedFetch, getExtToken, getLastStatus, setStatus } from './storage.js';
import { getRecDismiss, recDismissActive } from './rec-dismiss.js';
import { refreshRecNotice, updateBadgeForSelectedOrg } from './badge.js';

/**
 * Fetch plan recommendations from the worker and persist them into lastStatus.
 *
 * Replaces `recommendations_by_provider` WHOLESALE: the GET returns every pair the user has, so a
 * full replace also removes recs for orgs the user no longer belongs to (stale-org cleanup). Both
 * `recommendation` and `recommendations_by_provider` are passed explicitly to setStatus so its
 * preservation escape-hatch writes exactly what we computed rather than carrying the old map.
 *
 * `prefetched` = the same body from the slow timer's shared request (bg/slow-poll.js); without it, its own GET.
 *
 * Best-effort: never throws and never disrupts collection. On a bad token authedFetch already
 * clears it (401), so a non-ok response is a silent no-op here.
 */
export async function fetchRecommendations(config, prefetched = null) {
  try {
    if (!config || !config.serverUrl) return;
    let data = prefetched;
    if (!data) {
      if (!await getExtToken()) return;   // signed out: the server answers 401 to a request without a token
      const response = await authedFetch(config, `${config.serverUrl}/api/recommendations`, { method: 'GET' });
      if (!response.ok) return; // authedFetch handles 401 token clearing; nothing else to do
      data = await response.json().catch(() => null);
    }
    if (!data) return;

    let recommendation = data.recommendation != null ? data.recommendation : null;
    const recommendations_by_provider = data.recommendations_by_provider || {};

    // Honour the user's own dismissal even when the server still sends the rec. The server's
    // in-memory rec cache is PER-ISOLATE (1h TTL), so the isolate that recorded the dismissal is
    // not necessarily the one answering this fetch — persisting what it says would put the
    // dismissed card, and its toolbar marker, straight back (#1004). Claude-only, matching the
    // scope of the dismiss buttons; a non-Claude rec in this slot is passed through untouched.
    if (recommendation && (recommendation.provider || 'claude') === 'claude'
        && recDismissActive(await getRecDismiss())) {
      recommendation = null;
    }

    // Overwrite stored recs ONLY on a COMPLETE, non-empty result. The server sets `complete:false`
    // when any read/compute failed, and returns an empty body when latest_snapshot has no row yet
    // (a fetch racing the first ingest write, or a not-yet-backfilled user). In either case a
    // wholesale write here would WIPE recs already stored by the POST path or a prior complete
    // fetch — so leave the stored map untouched and let the next fetch retry.
    const hasAny = recommendation != null || Object.keys(recommendations_by_provider).length > 0;
    if (data.complete === false || !hasAny) return;

    const cur = (await getLastStatus()) || {};
    // Spread to preserve every other lastStatus field; both rec keys passed explicitly so
    // setStatus writes them as-is (own `recommendations_by_provider` key wins its escape-hatch).
    // `recommendations_by_provider` is replaced wholesale — safe here because a complete result is
    // authoritative over the user's full set of pairs (this is what removes stale orgs).
    await setStatus(Object.assign({}, cur, {
      recommendation,
      recommendations_by_provider,
    }));
    // 🔴 THE AUTHORITATIVE DELIVERY PATH HAD NO REPAINT (#994 unit 2, Codex). This is where most
    // recommendations actually arrive — the alarm caller just returns afterwards — so storing one
    // and stopping meant the toolbar marker appeared a whole unrelated collection late, or never,
    // if the next paint happened to see it suppressed. Recompute the derived state and repaint.
    await refreshRecNotice();
    const st = await getLastStatus();
    if (st?.snapshot) await updateBadgeForSelectedOrg(st.snapshot);
  } catch (e) {
    console.warn('[rec-fetch] Failed to fetch recommendations:', e);
  }
}
