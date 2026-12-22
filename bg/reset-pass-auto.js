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
import { planAutoRun, planReservedRun, recordPresence, RP_AUTO_PREF_KEYS, sanitizeReservations, shouldAskReservations } from './reset-pass-auto-policy.js';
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
// #4181: passes reserved from the phone app. { at: last asked, off: the server said the feature is off, list, listAt: when
// the server last gave that list }. A list older than RESERVED_LIST_MAX_MS is not acted on and holds nothing back.
const RESERVED_KEY = 'rpReservedState';
const RESERVED_LIST_MAX_MS = 150 * 60 * 1000;   // two cycles of the slowest rhythm (a free plan: 60 minutes)
const RESERVED_PATH = '/api/ext/reset-pass-auto/reserved';
const REFUSE_PATH = '/api/ext/reset-pass-auto/reserved/refuse';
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

/**
 * Asks the server for the person's reservations and keeps the answer for the NEXT cycle. Never awaited by the cycle: a slow
 * answer must not hold up the collection or the automatic use (R1-B3). Acting on a kept list is safe — the lease checks the
 * reservation is still waiting, so one cancelled since is simply not granted.
 */
async function askReservations(orgs, now, ask) {
  const { [RESERVED_KEY]: seen } = await chrome.storage.local.get({ [RESERVED_KEY]: null });
  const kept = keptList(seen, now);
  if (!shouldAskReservations({ orgs, lastAskedMs: seen?.at, waiting: kept.length > 0, off: seen?.off === true, nowMs: now })) return;
  // Stamped before the request: collections started while it is out do not ask again.
  await chrome.storage.local.set({ [RESERVED_KEY]: { ...seen, at: now } });
  const got = await ask();
  const answered = !!got && (got.off === true || Array.isArray(got.reservations));
  const { [RESERVED_KEY]: cur } = await chrome.storage.local.get({ [RESERVED_KEY]: null });
  if (!answered || cur?.at !== now) return;   // no answer, or a later request already took over
  await chrome.storage.local.set({ [RESERVED_KEY]: { at: now, off: got.off === true, list: got.off ? [] : sanitizeReservations(got.reservations), listAt: now } });
}

/** The reservations the server gave lately enough to act on (RESERVED_LIST_MAX_MS). */
function keptList(seen, now) {
  return Array.isArray(seen?.list) && Number.isFinite(seen.listAt) && now - seen.listAt < RESERVED_LIST_MAX_MS ? seen.list : [];
}

/** GET the reservations: the body, { off: true } when the feature is off or not on this server, null for no answer. */
async function fetchReservations() {
  try {
    const email = await loginProvenTokenEmail();
    const config = await getConfig();
    if (!email || !config?.serverUrl) return null;
    const res = await authedFetch(config, `${config.serverUrl}${RESERVED_PATH}`, {}, { requireTokenEmail: email });
    if (res?.status === 404) return { off: true };
    return res?.ok ? await res.json().catch(() => null) : null;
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
 * reset-pass cards skip their limit card. `deps` is for tests (consumers, serverCall, fetchReservations, readHistory; `settled` waits for the server follow-up).
 */
export async function runResetPassAuto(now = Date.now(), deps = {}) {
  const handled = new Set();
  const local = await chrome.storage.local.get({ [PRESENCE_KEY]: [], [STATE_KEY]: {}, [SYNCED_KEY]: null, [RESERVED_KEY]: null, collectedOrgs: [] });
  const presence = recordPresence(local[PRESENCE_KEY], now);
  await chrome.storage.local.set({ [PRESENCE_KEY]: presence });
  if (!RP_AUTO_ENABLED && deps.enabled !== true) return handled;

  const prefs = await chrome.storage.sync.get(RP_AUTO_DEFAULTS);
  if (!deps.serverCall) await syncSettings(prefs, local[SYNCED_KEY]);
  const consumers = deps.consumers || RESET_PASS_CONSUMERS;
  const call = deps.serverCall || serverCall;
  const canConsume = (p) => !!consumerOf(consumers, p);

  const state = {};
  const raw = local[STATE_KEY];
  for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (v && typeof v === 'object' && Number.isFinite(v.at) && now - v.at < STATE_TTL_MS) state[k] = v;
  }
  let history = [];
  const anyOn = Object.values(RP_AUTO_PREF_KEYS).some((k) => prefs[k] === true);
  if (anyOn) { try { history = await (deps.readHistory || readHistory)(); } catch { history = []; } }
  // What the person asked for by hand comes first; the automatic rule leaves an account with a reservation alone.
  const kept = keptList(local[RESERVED_KEY], now);
  const ended = new Set();
  const { picks: reserved, refusals, held } = planReservedRun({ reservations: kept, orgs: local.collectedOrgs, state, nowMs: now, canConsume });
  const taken = new Set(held);
  const picks = [...reserved, ...planAutoRun({
    orgs: local.collectedOrgs, prefs, state, history, presence, nowMs: now, canConsume,
  }).filter((p) => !taken.has(p.key))];

  for (const { key, provider, org, decision, observedMs, reservationId } of picks) {
    const prev = state[key];
    const attempts = prev && prev.claim === decision.claim ? (prev.attempts || 0) + 1 : 1;
    const ident = { provider, org_key: String(org.uuid), claim_key: decision.claim };
    const grant = await call('POST', CLAIM_PATH, { ...ident, kind: decision.kind, reason: decision.reason, observed_ms: observedMs,
      ...(reservationId ? { reservation_id: reservationId } : {}) });
    if (reservationId && grant?.granted !== true) {
      // Refused = no longer waiting (cancelled, used elsewhere): forget it — the server offers it again if it is. No answer =
      // next cycle. Neither holds the account back from the automatic use.
      if (grant) ended.add(reservationId);
      continue;
    }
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
      result = await consumerOf(consumers, provider)({ org, kind: decision.kind, reason: decision.reason, expires_at: decision.expires_at, ...(decision.expect ? { expect: decision.expect } : {}) });
    } catch { result = { outcome: 'unknown', code: 'throw' }; }
    const outcome = OUTCOMES.has(result?.outcome) ? result.outcome : 'unknown';
    state[key] = { at: now, claim: decision.claim, outcome, attempts };
    await chrome.storage.local.set({ [STATE_KEY]: state });
    if (outcome !== 'released') await forgetPassesOf(provider, org.uuid, now);
    await call('POST', RESULT_PATH, { ...ident, outcome, code: typeof result?.code === 'string' ? result.code.slice(0, 40) : null });
    await autoCard(provider, org, decision, outcome);
  }
  await chrome.storage.local.set({ [STATE_KEY]: state });
  for (const r of refusals) ended.add(r.id);
  for (const p of reserved) if (['done', 'unknown'].includes(state[p.key]?.outcome)) ended.add(p.reservationId);
  if (ended.size) {
    // Read again: an answer asked for by an earlier cycle may have landed while this one was working.
    const { [RESERVED_KEY]: cur } = await chrome.storage.local.get({ [RESERVED_KEY]: null });
    if (Array.isArray(cur?.list)) await chrome.storage.local.set({ [RESERVED_KEY]: { ...cur, list: cur.list.filter((r) => !ended.has(r?.id)) } });
  }
  const later = (async () => {
    for (const r of refusals) await call('POST', REFUSE_PATH, r);
    await askReservations(local.collectedOrgs, now, deps.fetchReservations || fetchReservations);
  })().catch(() => {});
  if (deps.settled) await later;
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
  const byHand = decision.reason === 'reserved';
  const reason = byHand ? 'rp_auto_reason_reserved' : decision.reason === 'last_chance' ? 'rp_auto_reason_expiry' : 'rp_auto_reason_blocked';
  createCountedNotification(`rp-auto-${provider}-${org.uuid}`, {
    type: 'basic', iconUrl: 'icons/icon128.png',
    title: await bt(ok ? (byHand ? 'rp_reserved_done_title' : 'rp_auto_done_title') : (byHand ? 'rp_reserved_unknown_title' : 'rp_auto_unknown_title'), label),
    message: await bt(ok ? (byHand ? 'rp_reserved_done_msg' : 'rp_auto_done_msg') : 'rp_auto_unknown_msg', await bt(reason)),
    priority: ok ? 1 : 2,
  }, 'rp-auto');
  logNotification('rp-auto');
}
