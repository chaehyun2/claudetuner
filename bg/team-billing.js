// bg/team-billing.js — the claude.ai Team bill, reported by the org OWNER's extension once a day (#3791).
// Server: POST /api/ext/team-billing (worker/src/routes/ext-team-billing.ts) → the team dashboard's Costs tab.
//
// 🔴 Rules:
//   - Read-only towards claude.ai: five GETs per owned org (seat quantities, scheduled change, subscription, next invoice,
//     seats in use per type).
//     Nothing here writes to claude.ai.
//   - Only orgs where this claude.ai account is owner / primary owner (only they can read billing).
//   - Only what buildTeamBillingReport keeps leaves the browser — never the payment method or a raw answer.
//   - The run itself (sync pause / Claude collection off, the pinned claude.ai account, login-proven token, once a day per
//     account × org) is bg/team-report-run.js, shared with the members' activity.
import { runTeamReport, claudeApi, TEAM_REPORT_EVERY_MS } from './team-report-run.js';
import { noteTeamSeatAdmin } from './team-seat-orders.js';
import {
  endpoints, orgPath, SEAT_ORG_CAPABILITY, BILLING_ROLES, parseSeatAllocations, parseScheduledChanges, buildTeamBillingReport,
} from './team-seat-core.js';

const PATH = '/api/ext/team-billing';
const DONE_KEY = '_teamBillingDone';   // per claude.ai account × org (was one global time, R1-B7)
export const BILLING_REPORT_EVERY_MS = TEAM_REPORT_EVERY_MS;
// Every owned Team org is read (an owner of more than this is not a real case; the bound only stops a runaway answer).
const MAX_ORGS = 50;

const api = claudeApi;
const upcomingInvoicePath = (org) => `/api/stripe/${org}/upcoming_invoice`;
const subscriptionPath = (org) => `${orgPath(org)}/subscription_details`;

/** Pure: /api/account → the Team orgs this account OWNS ({uuid, name}). */
export function ownedTeamOrgs(account) {
  return (account?.memberships || [])
    .filter((m) => BILLING_ROLES.includes(m.role)
      && (m.organization?.capabilities || []).includes(SEAT_ORG_CAPABILITY) && typeof m.organization?.uuid === 'string')
    .slice(0, MAX_ORGS)
    .map((m) => ({ uuid: m.organization.uuid, name: typeof m.organization.name === 'string' ? m.organization.name : '' }));
}

/** Read one org's bill. Throws when the seat quantities cannot be read; the invoice and subscription are optional. */
export async function readTeamBilling(orgUuid, deps = { api }) {
  const [alloc, sched] = await Promise.all([deps.api(endpoints.seatAllocations(orgUuid)), deps.api(endpoints.scheduledSeatChanges(orgUuid))]);
  const [sub, upcoming, counts] = await Promise.all([
    deps.api(subscriptionPath(orgUuid)).catch(() => null),
    deps.api(upcomingInvoicePath(orgUuid)).catch(() => null),
    // #3800: seats in use + pending invites per type (optional — unreadable → the report says null).
    deps.api(endpoints.memberCounts(orgUuid)).catch(() => null),
  ]);
  return buildTeamBillingReport({ allocations: parseSeatAllocations(alloc), scheduled: parseScheduledChanges(sched), sub, upcoming, counts });
}

let _chain = Promise.resolve();

/** The 6-hour alarm entry. Returns [{org, status}] for what ran (empty when skipped). Never throws. */
export function refreshTeamBilling(opts = {}) {
  const run = _chain.then(() => runOnce(opts), () => runOnce(opts));
  _chain = run.then(() => {}, () => {});
  return run;
}

async function runOnce({ now, force, deps } = {}) {
  const out = await runTeamReport({
    path: PATH, doneKey: DONE_KEY, field: 'billing', tag: 'team-billing', maxOrgs: MAX_ORGS, now, force, deps,
    pickOrgs: ownedTeamOrgs, read: (org, call) => readTeamBilling(org, { api: call }),
  });
  // #3800: this account owns a Team org — its seat-order executor also asks for quantity orders (only owners get them).
  if (out?.length) await noteTeamSeatAdmin(now ?? Date.now());
  return out;
}
