// #4096 — a Claude upgrade ("raise") is made by the person on claude.ai's own upgrade screen: claude.ai refuses one the
// extension sends (400 missing_client_attestation, a captcha its checkout solves). We open that screen and report the
// order done once the new plan is SEEN. Design: docs/plans/plan-raise-link.md.
// The server says how: `raise_via` on an order and on the collection answer. Only the exact 'direct' lets the extension
// call claude.ai itself (bg/plan.js, bg/plan-auto.js) — absent or unknown is 'link', so turning it back needs no release.
// Popup-safe: storage and pure functions only (no network, no notifications).
import { PLAN_HIERARCHY } from './constants.js';
import { detectPlan } from './plan-label.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';

/** Sent as `raise_link` on the Claude snapshot POST. Equals RAISE_LINK_CAPABILITY in worker plan-auto/raise-mode.ts:
 *  without it the server holds upgrade orders back from this browser. */
export const RAISE_LINK_CAPABILITY = 1;
/** claude.ai's plan screen. It opens for the org last used there, so the target account is named next to the button. */
export const CLAUDE_UPGRADE_URL = `${SITE_ORIGINS.claude}/upgrade`;
/** The raise mode of the last collection answer (the recommendation card's button has no order to read it from). */
export const RAISE_VIA_KEY = 'claudeRaiseVia';

export const isDirectRaise = (via) => via === 'direct';
export const isUpgradeMove = (from, to) => PLAN_HIERARCHY.indexOf(to) > PLAN_HIERARCHY.indexOf(from);
/** An order the person finishes on claude.ai. */
export const raisesByLink = (po) => !!po && isUpgradeMove(po.from_plan, po.to_plan) && !isDirectRaise(po.raise_via);

/** The org an order raises: the proven target (also when this browser does not hold it), else the ONLY org on
 *  from_plan. null = cannot tell. */
function raiseOrgOf(po, orgList) {
  const orgs = Array.isArray(orgList) ? orgList : [];
  if (po.target_org_uuid) return orgs.find((o) => o.uuid === po.target_org_uuid) || { uuid: po.target_org_uuid };
  const on = orgs.filter((o) => detectPlan(o) === po.from_plan);
  return on.length === 1 ? on[0] : null;
}

/** The order as stored in the slot (`prev` = what is there now, read under the slot lock). Which org it raises — or that
 *  it cannot be told — is fixed when it first lands: after the raise another org may be the only one left on from_plan.
 *  `raise_account` = the Tuner account it was delivered to; only that account may complete it. null = keep `prev`: a late
 *  answer must not put an older order of the same account back over a newer one. */
export function raiseSlotOrder(po, prev, orgList, account) {
  if (!raisesByLink(po)) return po;
  const mine = prev?.raise_account === account ? prev : null;
  if (mine && mine.order_id > po.order_id) return null;
  if (mine?.order_id === po.order_id) {
    return { ...po, raise_account: account, raise_org: mine.raise_org, raise_org_name: mine.raise_org_name, link_opened_at: mine.link_opened_at };
  }
  const org = raiseOrgOf(po, orgList);
  return { ...po, raise_account: account, raise_org: org?.uuid || null, raise_org_name: org?.name || null, link_opened_at: null };
}

/** What the raised org shows now: 'done' (the plan asked for — the only thing that completes the order), 'changed'
 *  (another known plan: the request no longer fits), or null (nothing to conclude). */
export function raiseOutcome(slot, orgList, account) {
  if (!raisesByLink(slot) || !slot.raise_org || slot.raise_account !== account) return null;
  const org = (Array.isArray(orgList) ? orgList : []).find((o) => o.uuid === slot.raise_org);
  const plan = org ? detectPlan(org) : null;
  if (!PLAN_HIERARCHY.includes(plan) || plan === slot.from_plan) return null;
  return plan === slot.to_plan ? 'done' : 'changed';
}
