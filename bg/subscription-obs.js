// Personal Claude subscription eligibility observation (#3868 B1-b, Auto Bill Saver).
//
// What Auto Bill Saver needs to know about a personal Claude subscription before it may ever touch it — is it
// a web, monthly, active, ordinary (no trial / gift / discount) subscription, when does it next charge, is a
// change already scheduled. Read from the subscription_details response the collector already fetches
// (bg/plan.js fetchSubscriptionInfo); no extra request.
//
// 🔴 Allow-list only. The same response carries the payment method (card brand, last4, country), prices and
// quotes — none of that may leave the browser (privacy policy §2: "the payment method, card details, prices
// and quoted amounts in the same response are not sent"). subscriptionObs() builds the wire object field by
// field from a closed set of values; anything unknown becomes 'other' or a yes/no, never the raw value.
//
// Sent on its own route (PUT /api/users/claude-subscription-obs), not on the snapshot. Cadence per org: a
// changed observation sends at once; the same one again after an hour, whether the last send worked or not.
// The server keeps one row per account × org × UTC day; a new UTC day here also sends at once, and the
// hourly resend covers a clock that turned the day early.
// 🔴 This browser's clock never orders or dates a row (the server stamps both with its own time, Codex B1-b
// R3 arbiter redesign); here it only asks "an hour since the last send / a new day yet". A day boundary, a corrected
// clock, a send still in flight, a same-day account re-creation: none can keep a row off a day for more
// than an hour (Codex B1-b cycle 2 R1 B2–B5).
import { authedFetch, getConfig, extTokenEmailRaw, isAccountDeleted } from './storage.js';
import { sendableIdentity } from './vat.js';

const RESEND_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SENT_KEY_PREFIX = 'clSubObsSent:';   // + org uuid → { email, sig, ts } of the last send started
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Closed value sets. The server accepts exactly these (worker services/claude-subscription-obs.ts).
export const SUB_STATUSES = ['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete', 'paused'];
export const SUB_INTERVALS = ['monthly', 'yearly'];
export const SUB_COLLECTION_METHODS = ['charge_automatically', 'send_invoice'];
const CURRENCY_RE = /^[A-Z]{3}$/;
// Claude's plan type tokens, e.g. 'max_5x_monthly', 'pro_monthly' (bg/constants.js PLAN_API_MAP).
const PLAN_TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;
// Plan labels the collector produces for a personal org (bg/plan-label.js detectPlan).
export const SUB_PLAN_LABELS = ['Free', 'Pro', 'Max 5x', 'Max 20x'];

const oneOf = (v, list) => (v === null || v === undefined ? null : typeof v === 'string' && list.includes(v) ? v : 'other');
// The server refuses the WHOLE observation when a date is more than 400 days from its clock (worker
// services/claude-subscription-obs.ts DATE_RANGE_MS) — such a date is sent as null instead, with a margin
// for this browser's clock (#3957).
const OBS_DATE_RANGE_MS = 395 * DAY_MS;
const isoOrNull = (v, nowMs) => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  if (Number.isFinite(nowMs) && Math.abs(t - nowMs) > OBS_DATE_RANGE_MS) return null;
  return new Date(t).toISOString();
};
// A field that, when present at all, means "not an ordinary subscription" — only whether it is set leaves.
const present = (v) => v !== null && v !== undefined && v !== false && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

/**
 * subscription_details body → the observation sent to the server, or null when there is nothing to read.
 * `planLabel` = detectPlan() of that org. `nowMs` (the send path passes it): a date beyond the server's range
 * from it becomes null. Pure.
 */
/** 🔴 Whether a subscription_details answer is a real subscription. A real one always carries a status string; an
 *  error body Claude answers with HTTP 200 ({type:'error', …}), a wrapped non-JSON page ({_raw}) or an array has none —
 *  observing it would overwrite the day's real state with nulls and false (Codex B1-b R1 B2), and reading it as "no
 *  reservation" would forget ours (bg/plan.js fetchSubscriptionInfo, attrib R2-B2/R3-B1). The ONE test for both. */
export function isSubscriptionBody(sub) {
  return !!sub && typeof sub === 'object' && !Array.isArray(sub)
    && typeof sub.status === 'string' && sub.type !== 'error' && !('_raw' in sub);
}
export function subscriptionObs(sub, planLabel, nowMs) {
  if (!isSubscriptionBody(sub)) return null;
  const sd = sub.scheduled_downgrade && typeof sub.scheduled_downgrade === 'object' ? sub.scheduled_downgrade : null;
  return {
    plan: SUB_PLAN_LABELS.includes(planLabel) ? planLabel : 'other',
    status: oneOf(sub.status, SUB_STATUSES),
    billing_interval: oneOf(sub.billing_interval, SUB_INTERVALS),
    currency: typeof sub.currency === 'string' && CURRENCY_RE.test(sub.currency.toUpperCase()) ? sub.currency.toUpperCase() : null,
    next_charge_at: isoOrNull(sub.next_charge_at, nowMs) || isoOrNull(sub.next_charge_date, nowMs),
    app_store: present(sub.app_store_app),
    collection_method: oneOf(sub.subscription_collection_method, SUB_COLLECTION_METHODS),
    has_discounts: sub.has_discounts === true,
    trial: present(sub.trial_end_ts),
    free_period: present(sub.free_until),
    gift: present(sub.gift_details),
    retention_discount: present(sub.retention_discount),
    past_due: present(sub.past_due_access_until),
    pending_purchase: present(sub.pending_purchase),
    paused: present(sub.payment_paused_until) || present(sub.manual_pause_scheduled_at),
    ending: present(sub.plan_ending_before) || present(sub.plan_ending_at),
    scheduled_plan: sd ? (typeof sd.plan_type === 'string' && PLAN_TYPE_RE.test(sd.plan_type) ? sd.plan_type : 'other') : null,
    scheduled_at: sd ? isoOrNull(sd.date, nowMs) : null,
    scheduled_interval: sd ? oneOf(sd.billing_interval, SUB_INTERVALS) : null,
    renewal_quote: sd ? present(sd.renewal_quote) : false,
  };
}

/** The observation's identity (key order fixed) — two reads are the same subscription state iff equal. */
export const obsSig = (obs) => JSON.stringify(Object.keys(obs).sort().map((k) => [k, obs[k]]));

/** Whether a send is due given the marker of the last send started for this org. Pure. */
export function subscriptionObsDue(sent, email, obs, nowMs) {
  if (!sent || sent.email !== email) return true;
  const age = nowMs - (sent.ts || 0);
  if (age < 0) return true;                       // the clock moved back past the last send
  if (sent.sig !== obsSig(obs)) return true;      // changed — also while a send of the old state is in flight
  // A new UTC day here → at once, so a send at 23:55 cannot leave the next day empty when the browser closes
  // before the hour is up (Codex B1-b c2 R1 B2). This only asks; the server still dates the row by its own
  // clock, and the hourly resend covers a clock that turns the day early.
  if (Math.floor(nowMs / DAY_MS) !== Math.floor((sent.ts || 0) / DAY_MS)) return true;
  return age >= RESEND_MS;
}

/**
 * The stored ext_token right now, or null. Never throws and never hangs: a storage error reads as "no token"
 * (the read is then credited to nobody) instead of failing or stalling the snapshot collect it sits inside
 * (Codex deploy-1.59.12 R1 B4 — getExtToken's callback form threw on a lastError and never settled).
 */
export async function currentExtToken() {
  try {
    const r = await chrome.storage.local.get({ extToken: null });
    return r && typeof r.extToken === 'string' && r.extToken ? r.extToken : null;
  } catch {
    return null;
  }
}

/**
 * Read one personal org's subscription for the observation, bracketed by the ext_token before and after the
 * read: a sign-in switch does not wait for the collect lock, so a read that straddles one is dropped
 * (readUnder null → syncClaudeSubscriptionObs sends nothing) rather than credited to either account (Codex B1-b
 * R1 B4). 🔴 The token itself, not its email: the same address erased and signed up again is a different
 * account, and the send below carries this exact token so the server's erasure check (token minted before
 * the erasure → refused) sees the account the read happened under (Codex deploy-1.59.12 R1 B3).
 * `read(out)` = bg/plan.js fetchSubscriptionInfo(orgUuid, out). Returns { info, pending }.
 */
export async function readSubscriptionForObs(orgUuid, planLabel, read, tokenNow = currentExtToken) {
  const safe = async () => { try { return await tokenNow(); } catch { return null; } };
  const before = await safe();
  const out = {};
  const info = await read(out);
  const after = await safe();
  const readUnder = before && before === after ? after : null;
  let obs = null;
  try { obs = subscriptionObs(out.sub, planLabel, Date.now()); } catch { obs = null; }
  return { info, pending: { orgId: orgUuid, obs, readUnder } };
}

/**
 * bg/collect.js, after a personal org's subscription read. Never throws. `obs` null = nothing to send.
 * `readUnderToken` = the ext_token the read happened under (readSubscriptionForObs). The send is dropped when
 * that token does not name the account this collect sends for, and otherwise carries THAT token — not
 * whatever is stored by now — so a sign-in switch or a same-address re-signup since the read cannot credit the
 * observation to the new account (Codex B1-b R1 B4, deploy-1.59.12 R1 B3).
 */
export async function syncClaudeSubscriptionObs(orgUuid, obs, ingestEmail, readUnderToken) {
  try {
    if (!obs || typeof orgUuid !== 'string' || !ORG_UUID_RE.test(orgUuid)) return;
    if (typeof readUnderToken !== 'string' || !readUnderToken) return;
    const email = await sendableIdentity(ingestEmail);
    if (!email || extTokenEmailRaw(readUnderToken) !== email) return;
    const key = SENT_KEY_PREFIX + orgUuid;
    const { [key]: sent } = await chrome.storage.local.get(key);
    if (!subscriptionObsDue(sent, email, obs, Date.now())) return;
    const config = await getConfig();
    if (!config?.serverUrl) return;
    // Recorded before the request so two overlapping cycles do not both send the same state. A failed or
    // refused send (stored:false = kill switch / Timescale unbound / org not collected) is simply retried
    // with the hourly resend.
    await chrome.storage.local.set({ [key]: { email, sig: obsSig(obs), ts: Date.now() } });
    // 🔴 The server said this account is deleted (410 → markAccountDeleted, possibly earlier in this very
    // collect): nothing about it leaves the browser any more (Codex deploy-1.59.12 R1 B2). Checked LAST, with
    // no await between it and the request (authedFetch with useToken dispatches fetch synchronously), so a
    // 410 handled while the marker was written is seen (R2 B2).
    if (await isAccountDeleted()) return;
    await authedFetch(config, `${config.serverUrl}/api/users/claude-subscription-obs`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', org_uuid: orgUuid, obs }),
    }, { requireTokenEmail: email, useToken: readUnderToken });
  } catch (e) {
    console.warn('[Claude Tuner] Subscription observation sync skipped:', e && typeof e.message === 'string' && /^[a-z_]+$/.test(e.message) ? e.message : 'error');
  }
}
