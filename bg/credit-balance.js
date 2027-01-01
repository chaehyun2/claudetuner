// Claude usage credits: free (promotional) vs purchased (#4778).
//
// /usage reports extra usage as ONE number (`extra_usage.used_credits`) — spending a free promotional
// credit and spending purchased credit look the same there, so a team admin was told a member was
// "billed" for money nobody paid. claude.ai's own settings screen splits the two from
// `/prepaid/credits`; this reads that, and sends only the amounts (parseClaudePrepaidCredits).
//
// Cost: only an org that HAS extra usage this cycle is read, once a day. A read that failed for a reason that passes
// (network, rate limit, a server error) is tried again after 6 hours, so at most 4 times a day; one that will fail the same
// way again (not allowed, unreadable answer) waits the day like a success. /privacy states these numbers.
// Everyone else makes no request. Read only — it never buys, toggles or changes a limit.
// A failed read reports its reason and the plan kind, nothing else (#4783): without it, every Enterprise account was
// missing and nothing said why.
// Sent on its own route (PUT /api/users/credit-balance), never on the snapshot hot path.
import { fetchClaudeApi } from './api.js';
import { claudeExtraUsageCents, claudeExtraUsageUnit, parseClaudePrepaidCredits, prepaidCreditsProblem } from './parse-claude.js';
import { authedFetch, extTokenEmailRaw, getConfig, isAccountDeleted } from './storage.js';
import { CLAUDE_ORGS_PATH } from '../vendor-ai/sites.js';
import { sendableIdentity, withTimeout } from './vat.js';

const READ_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 6 * 60 * 60 * 1000;
const READ_KEY_PREFIX = 'creditRead:claude:';   // + org uuid → { email, ok, final, ts }
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether this org's balance is due a read, given the stored marker. Pure. */
export function creditBalanceDue(mark, email, nowMs) {
  if (!mark || mark.email !== email || !Number.isFinite(mark.ts)) return true;
  const age = nowMs - mark.ts;
  if (age < 0) return true;   // clock went back: do not stall
  return age >= (mark.ok || mark.final ? READ_TTL_MS : RETRY_MS);
}

/** 'personal' | 'team' | 'enterprise' — who the org's credit belongs to. Pure. */
export function creditPlanKind(plan) {
  const p = typeof plan === 'string' ? plan.toLowerCase() : '';
  return p.includes('enterprise') ? 'enterprise' : p.includes('team') ? 'team' : 'personal';
}

/**
 * A failed balance read's error code → { reason, final }. `final` = asking again the same day gets the same answer. Pure.
 * A 403 is taken as "not allowed", though the cookie path words it as a Cloudflare block (bg/api.js): the same org's /usage
 * was answered over the same path moments before.
 */
export function creditReadFailure(message) {
  const m = typeof message === 'string' ? message : '';
  if (m === 'err_auth_failed:403' || m === 'err_cloudflare') return { reason: 'denied', final: true };
  if (/^err_http:4\d\d\b/.test(m)) return { reason: 'http_4xx', final: true };
  if (m === 'err_auth_failed:401' || m === 'err_session_expired' || m === 'err_no_cookies') return { reason: 'session', final: false };
  if (m === 'err_rate_limit') return { reason: 'rate_limit', final: false };
  if (m.startsWith('err_server')) return { reason: 'server', final: false };
  if (m === 'err_network' || m === 'err_tab_no_result') return { reason: 'network', final: false };
  if (m === 'vat_read_timeout') return { reason: 'timeout', final: false };
  return { reason: 'other', final: false };
}

/**
 * Wire body, built field by field so nothing else the response carries is sent. Pure. The route and its table are shared by
 * every service (`provider`, `unit`); a service that does not report a value sends null, never 0.
 */
export function creditBalanceBody(orgUuid, credits, cycleUsedCents, planKind) {
  return {
    provider: 'claude',
    org_key: orgUuid,
    unit: credits.unit,
    plan_kind: planKind,
    cycle_used: cycleUsedCents,
    promo_granted: credits.promo_granted,
    promo_remaining: credits.promo_remaining,
    paid_granted: credits.paid_granted,
    paid_remaining: credits.paid_remaining,
    paid_seen: credits.paid_seen,
    history_seen: credits.history_seen,
  };
}

/**
 * bg/collect.js, once per Claude org read, with that org's raw /usage response. Never throws.
 * `readUnder` = the ext_token held before that response was requested; the send carries exactly it. An account erased and
 * signed up again under the same address since then must not get the old account's figures — the server refuses a token
 * from before the erasure, and a newer stored token would hide that.
 */
export async function syncClaudeCreditBalance(orgUuid, usageData, ingestEmail, readUnder, plan) {
  try {
    const cents = claudeExtraUsageCents(usageData);
    if (cents === null || typeof orgUuid !== 'string' || !ORG_UUID_RE.test(orgUuid)) return;
    // Before the read: a paused or blocked install does not touch the balance endpoint at all (as bg/vat.js).
    const email = await sendableIdentity(ingestEmail);
    if (!email) return;
    if (typeof readUnder !== 'string' || !readUnder || extTokenEmailRaw(readUnder) !== email) return;
    const key = READ_KEY_PREFIX + orgUuid;
    const { [key]: mark } = await chrome.storage.local.get(key);
    if (!creditBalanceDue(mark, email, Date.now())) return;
    const config = await getConfig();
    if (!config?.serverUrl) return;
    // Claimed before the request, so two overlapping cycles do not both read.
    await chrome.storage.local.set({ [key]: { email, ok: false, ts: Date.now() } });
    const planKind = creditPlanKind(plan);
    const put = async (body) => {
      // Checked last, with no await before the request (as bg/subscription-obs.js): a deleted account sends nothing.
      if (await isAccountDeleted()) return null;
      return authedFetch(config, `${config.serverUrl}/api/users/credit-balance`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }, { requireTokenEmail: email, useToken: readUnder });
    };
    let credits = null;
    let failure = null;
    try {
      const body = await withTimeout(fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgUuid}/prepaid/credits`, { quiet: true }));
      credits = parseClaudePrepaidCredits(body);
      // The balance must be in the counter's own currency, when /usage states one.
      const counterUnit = claudeExtraUsageUnit(usageData);
      if (!credits) failure = { reason: prepaidCreditsProblem(body), final: true };
      else if (counterUnit && counterUnit !== credits.unit) failure = { reason: 'currency', final: true };
    } catch (e) {
      failure = creditReadFailure(e && e.message);
    }
    if (failure) {
      // Nothing is claimed about the spend: the reason and the plan kind go out, no org and no amount.
      if (failure.final) await chrome.storage.local.set({ [key]: { email, ok: false, final: true, ts: Date.now() } });
      await put({ provider: 'claude', unreadable: failure.reason, plan_kind: planKind });
      return;
    }
    const resp = await put(creditBalanceBody(orgUuid, credits, cents, planKind));
    if (!resp || !resp.ok) return;
    // An answered reading is done for the day, stored or not: stored:false (kill switch, an org the member does not
    // collect) would otherwise re-read the balance every 6 hours for nothing.
    const result = await resp.json().catch(() => null);
    if (typeof result?.stored === 'boolean') await chrome.storage.local.set({ [key]: { email, ok: true, ts: Date.now() } });
  } catch (e) {
    // A code only: a provider error message can carry part of a billing response.
    console.warn('[Claude Tuner] Credit balance sync skipped:', e && typeof e.message === 'string' && /^[a-z_]+$/.test(e.message) ? e.message : 'error');
  }
}
