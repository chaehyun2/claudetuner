// Claude usage credits: free (promotional) vs purchased (#4778).
//
// /usage reports extra usage as ONE number (`extra_usage.used_credits`) — spending a free promotional
// credit and spending purchased credit look the same there, so a team admin was told a member was
// "billed" for money nobody paid. claude.ai's own settings screen splits the two from
// `/prepaid/credits`; this reads that, and sends only the amounts (parseClaudePrepaidCredits).
//
// Cost: only an org that HAS extra usage this cycle is read, at most once a day (a failure is retried
// after 6 hours). Everyone else makes no request. Read only — it never buys, toggles or changes a limit.
// Sent on its own route (PUT /api/users/credit-balance), never on the snapshot hot path.
import { fetchClaudeApi } from './api.js';
import { claudeExtraUsageCents, parseClaudePrepaidCredits } from './parse-claude.js';
import { authedFetch, extTokenEmailRaw, getConfig, isAccountDeleted } from './storage.js';
import { CLAUDE_ORGS_PATH } from '../vendor-ai/sites.js';
import { sendableIdentity, withTimeout } from './vat.js';

const READ_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 6 * 60 * 60 * 1000;
const READ_KEY_PREFIX = 'creditRead:claude:';   // + org uuid → { email, ok, ts }
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether this org's balance is due a read, given the stored marker. Pure. */
export function creditBalanceDue(mark, email, nowMs) {
  if (!mark || mark.email !== email || !Number.isFinite(mark.ts)) return true;
  const age = nowMs - mark.ts;
  if (age < 0) return true;   // clock went back: do not stall
  return age >= (mark.ok ? READ_TTL_MS : RETRY_MS);
}

/**
 * Wire body, built field by field so nothing else the response carries is sent. Pure. The route and its table are shared by
 * every service (`provider`, `unit`); a service that does not report a value sends null, never 0.
 */
export function creditBalanceBody(orgUuid, credits, cycleUsedCents) {
  return {
    provider: 'claude',
    org_key: orgUuid,
    unit: 'usd_cents',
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
export async function syncClaudeCreditBalance(orgUuid, usageData, ingestEmail, readUnder) {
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
    const credits = parseClaudePrepaidCredits(
      await withTimeout(fetchClaudeApi(`${CLAUDE_ORGS_PATH}/${orgUuid}/prepaid/credits`, { quiet: true })));
    if (!credits) return;   // unreadable: nothing is claimed about the spend
    // Checked last, with no await before the request (as bg/subscription-obs.js): a deleted account sends nothing.
    if (await isAccountDeleted()) return;
    const resp = await authedFetch(config, `${config.serverUrl}/api/users/credit-balance`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(creditBalanceBody(orgUuid, credits, cents)),
    }, { requireTokenEmail: email, useToken: readUnder });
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
