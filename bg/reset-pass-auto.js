// Auto-use of usage-limit reset passes — the executor (#3405, parent #2092).
//
// Runs once per collection cycle, after every provider merged (background.js), BEFORE the reset-pass
// cards: an org whose pass was just spent must not also get 「한도 도달 — 지금 풀 수 있어요」.
// The decision is bg/reset-pass-auto-policy.js (pure, guarded); this file only does I/O:
//
//   1. stamp this hour in the presence history (always — local only, so the last-chance planner has
//      weeks of data the day the user turns the feature on);
//   2. tell the server the user's opt-in when it changed (the server's offline alert reads it);
//   3. for each org planAutoRun picks: claim it on the server, spend through the provider's
//      consumer, report the outcome, show a card.
//
// 🔴 The claim comes BEFORE the spend. The server grants a lease only for data collected AFTER the
// org's last spend from any of the person's browsers (observed_ms), so two browsers — even with
// different, stale views of the passes — spend at most once per fresh observation. No claim
// (offline, server error, older server) → no spend: a missed auto-use is recoverable by hand, a
// double spend is not.
//
// 🔴 ONE CONSUMER PER PROVIDER, and only for a spend endpoint captured live (both 2026-12-11):
// bg/reset-pass-consume-claude.js and bg/reset-pass-consume-chatgpt.js. A provider without one is
// never claimed or spent for, and its options toggle stays hidden (RP_AUTO_PROVIDERS).
//
// Consumer contract: async ({ org, kind, reason, expires_at }) → { outcome, code? } where outcome is
//   'done'     the provider confirmed the pass was spent;
//   'released' provably NOT spent (never sent, or refused before applying) — may be retried;
//   'unknown'  anything else (timeout after sending, unreadable answer) — never retried.
import { PROVIDER_LABELS, RP_AUTO_DEFAULTS, RP_AUTO_ENABLED } from './constants.js';
import { bt } from './i18n.js';
import { readHistory } from './usage-history-db.js';
import { planAutoRun, recordPresence, RP_AUTO_PREF_KEYS } from './reset-pass-auto-policy.js';
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { createCountedNotification, logNotification } from './notifications.js';
import { fetchClaudeApi } from './api.js';
import { consumeClaudeResetPass } from './reset-pass-consume-claude.js';
import { consumeChatGPTResetPass } from './reset-pass-consume-chatgpt.js';

const PRESENCE_KEY = 'rpPresence';
const STATE_KEY = 'rpAutoState';
const SYNCED_KEY = 'rpAutoSynced';
const STATE_TTL_MS = 30 * 24 * 3600000;
const CLAIM_PATH = '/api/ext/reset-pass-auto/lease';
const RESULT_PATH = '/api/ext/reset-pass-auto/result';
const SETTINGS_PATH = '/api/ext/reset-pass-auto/settings';
const OUTCOMES = new Set(['done', 'released', 'unknown']);

/** provider → consumer. Keys must equal RP_AUTO_PROVIDERS (bg/constants.js) — pinned by the guard. */
export const RESET_PASS_CONSUMERS = Object.freeze({
  claude: (args) => consumeClaudeResetPass(args, { fetchApi: fetchClaudeApi }),
  chatgpt: (args) => consumeChatGPTResetPass(args),
});

const consumerOf = (consumers, provider) => (typeof consumers?.[provider] === 'function' ? consumers[provider] : null);

/** POST/PUT to our server as the login-proven user. null = no answer we can trust. */
async function serverCall(method, path, body) {
  try {
    const email = await loginProvenTokenEmail();
    const config = await getConfig();
    if (!email || !config?.serverUrl) return null;
    const res = await authedFetch(config, `${config.serverUrl}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, { requireTokenEmail: email });
    if (!res || !res.ok) return null;
    return await res.json().catch(() => null);
  } catch { return null; }
}

/** Opt-in → server, only when it changed since the last acknowledged sync. */
async function syncSettings(prefs, synced) {
  const body = { claude: prefs[RP_AUTO_PREF_KEYS.claude] === true, chatgpt: prefs[RP_AUTO_PREF_KEYS.chatgpt] === true };
  const sig = `${body.claude ? 1 : 0}${body.chatgpt ? 1 : 0}`;
  if (synced === sig) return;
  const ack = await serverCall('PUT', SETTINGS_PATH, body);
  if (ack && ack.ok === true) await chrome.storage.local.set({ [SYNCED_KEY]: sig });
}

/**
 * One cycle. Returns the set of org keys (`provider:uuid`) whose pass was spent or attempted, so the
 * reset-pass cards skip their limit card. `deps` is for tests (consumers, clock).
 */
export async function runResetPassAuto(now = Date.now(), deps = {}) {
  const handled = new Set();
  const local = await chrome.storage.local.get({ [PRESENCE_KEY]: [], [STATE_KEY]: {}, [SYNCED_KEY]: null, collectedOrgs: [] });
  const presence = recordPresence(local[PRESENCE_KEY], now);
  await chrome.storage.local.set({ [PRESENCE_KEY]: presence });
  if (!RP_AUTO_ENABLED && deps.enabled !== true) return handled;

  const prefs = await chrome.storage.sync.get(RP_AUTO_DEFAULTS);
  await syncSettings(prefs, local[SYNCED_KEY]);
  const consumers = deps.consumers || RESET_PASS_CONSUMERS;

  const state = {};
  const raw = local[STATE_KEY];
  for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (v && typeof v === 'object' && Number.isFinite(v.at) && now - v.at < STATE_TTL_MS) state[k] = v;
  }
  let history = [];
  const anyOn = Object.values(RP_AUTO_PREF_KEYS).some((k) => prefs[k] === true);
  if (anyOn) { try { history = await readHistory(); } catch { history = []; } }
  const picks = planAutoRun({
    orgs: local.collectedOrgs, prefs, state, history, presence, nowMs: now,
    canConsume: (p) => !!consumerOf(consumers, p),
  });

  for (const { key, provider, org, decision, observedMs } of picks) {
    const prev = state[key];
    const attempts = prev && prev.claim === decision.claim ? (prev.attempts || 0) + 1 : 1;
    const ident = { provider, org_key: String(org.uuid), claim_key: decision.claim };
    const grant = await serverCall('POST', CLAIM_PATH, { ...ident, kind: decision.kind, reason: decision.reason, observed_ms: observedMs });
    if (!grant || grant.granted !== true) {
      // Another browser holds it, or no trustworthy answer: hold this org for a while either way.
      state[key] = { at: now, claim: decision.claim, outcome: grant ? 'taken' : 'no_claim', attempts };
      continue;
    }
    // Recorded BEFORE the spend: a worker torn down mid-spend leaves 'pending', which is never retried.
    state[key] = { at: now, claim: decision.claim, outcome: 'pending', attempts };
    await chrome.storage.local.set({ [STATE_KEY]: state });
    handled.add(key);
    let result;
    try {
      result = await consumerOf(consumers, provider)({ org, kind: decision.kind, reason: decision.reason, expires_at: decision.expires_at });
    } catch { result = { outcome: 'unknown', code: 'throw' }; }
    const outcome = OUTCOMES.has(result?.outcome) ? result.outcome : 'unknown';
    state[key] = { at: now, claim: decision.claim, outcome, attempts };
    await chrome.storage.local.set({ [STATE_KEY]: state });
    if (outcome !== 'released') await forgetPassesOf(provider, org.uuid, now);
    await serverCall('POST', RESULT_PATH, { ...ident, outcome, code: typeof result?.code === 'string' ? result.code.slice(0, 40) : null });
    await autoCard(provider, org, decision, outcome);
  }
  await chrome.storage.local.set({ [STATE_KEY]: state });
  return handled;
}

/**
 * After a spend that went out (done / unknown) the stored pass count is no longer true: until the next
 * collection re-reads it, the org's passes are 「모름」 (known:false) — the cards, the 「지금 풀 수
 * 있어요」 call and the expiry notices all stand down on that (batch review 1.58.0 B2), and auto-use
 * itself makes no new decision from the old count.
 */
export async function forgetPassesOf(provider, uuid, now) {
  const { collectedOrgs, orgPollState } = await chrome.storage.local.get({ collectedOrgs: [], orgPollState: {} });
  const forget = (rp) => ({ ...rp, known: false, spent_at: now });
  const out = {};
  if (Array.isArray(collectedOrgs)) {
    let hit = false;
    const next = collectedOrgs.map((o) => {
      if (!o || String(o.uuid) !== String(uuid) || ((o.provider || 'claude') !== provider) || !o.resetPasses) return o;
      hit = true;
      return { ...o, resetPasses: forget(o.resetPasses) };
    });
    if (hit) out.collectedOrgs = next;
  }
  // A Claude extra org skipped by adaptive polling is re-stored from its poll cache (bg/collect.js) —
  // that copy must forget too, or the next skipped tick writes the old count back (R2).
  const ps = provider === 'claude' && orgPollState && typeof orgPollState === 'object' ? orgPollState[uuid] : null;
  if (ps?.lastValues?.resetPasses) {
    out.orgPollState = { ...orgPollState, [uuid]: { ...ps, lastValues: { ...ps.lastValues, resetPasses: forget(ps.lastValues.resetPasses) } } };
  }
  if (Object.keys(out).length) await chrome.storage.local.set(out);
}

async function autoCard(provider, org, decision, outcome) {
  if (outcome === 'released') return;  // nothing happened; the next cycle may try again
  const label = PROVIDER_LABELS[provider] || provider;
  const ok = outcome === 'done';
  const reason = decision.reason === 'last_chance' ? 'rp_auto_reason_expiry' : 'rp_auto_reason_blocked';
  createCountedNotification(`rp-auto-${provider}-${org.uuid}`, {
    type: 'basic', iconUrl: 'icons/icon128.png',
    title: await bt(ok ? 'rp_auto_done_title' : 'rp_auto_unknown_title', label),
    message: await bt(ok ? 'rp_auto_done_msg' : 'rp_auto_unknown_msg', await bt(reason)),
    priority: ok ? 1 : 2,
  }, 'rp-auto');
  logNotification('rp-auto');
}
