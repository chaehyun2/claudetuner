// bg/team-activity.js — the members' claude.ai activity (active days, last active day), reported by a claude.ai Team
// owner's extension once a day. Server: POST /api/ext/team-activity (worker/src/routes/ext-team-activity.ts) → the team
// dashboard's 「서비스별 시트」 tab shows seats nobody used in 30 days, including members without Claude Tuner.
//
// 🔴 Rules:
//   - Read-only towards claude.ai: `analytics/activity/users` (owner analytics, paged) and the members list. Nothing here
//     writes to claude.ai. Kept to ONE analytics endpoint on purpose: it is an internal API that can change, and the
//     fewer we depend on, the less there is to break (docs/CLAUDE-TEAM-ADMIN-API.md 「멤버 활동」).
//   - Tried in every claude.ai Team org this account administers; claude.ai answers 403 where the role cannot read
//     analytics (settled for the day).
//   - Only what buildTeamActivityReport keeps leaves the browser — never names, spend or a raw answer.
//   - The run itself (sync pause / Claude collection off, the pinned claude.ai account, login-proven token, once a day per
//     account × org) is bg/team-report-run.js, shared with the Team bill.
import { runTeamReport, claudeApi, TEAM_REPORT_EVERY_MS, isSettledReadError } from './team-report-run.js';
import { loadMembers } from './team-seat-admin.js';
import {
  adminOrgs, activityUsersPath, activityWindowStart, buildTeamActivityReport, ACTIVITY_PAGE_SIZE, ACTIVITY_MAX_MEMBERS,
} from './team-seat-core.js';

export { isSettledReadError };
const PATH = '/api/ext/team-activity';
const DONE_KEY = '_teamActivityDone';   // per claude.ai account × org (R1-B7)
export const ACTIVITY_REPORT_EVERY_MS = TEAM_REPORT_EVERY_MS;
// Orgs read per run; orgs already settled today are skipped first, so a sixth org is reached on a later alarm (R1-B6).
const MAX_ORGS = 5;
const MAX_PAGES = Math.ceil(ACTIVITY_MAX_MEMBERS / ACTIVITY_PAGE_SIZE);

const api = claudeApi;

/** Read one org's report: the analytics pages first (a 403 stops here), then the members list (required, R1-B6). */
export async function readTeamActivity(orgUuid, { now = Date.now(), deps = { api, loadMembers } } = {}) {
  const windowStart = activityWindowStart(now);
  const pages = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await deps.api(activityUsersPath(orgUuid, page, windowStart));
    pages.push(res);
    if (typeof res?.has_more !== 'boolean') throw new Error('activity page without has_more');   // never guess the end (R1-B2)
    if (!res.has_more) break;
    if (page === MAX_PAGES) throw new Error('too many activity pages');
  }
  const roster = await deps.loadMembers(orgUuid);
  return buildTeamActivityReport({ pages, roster, windowStart });
}

let _chain = Promise.resolve();

/** The 6-hour alarm entry. Returns [{org, status}] for what ran (empty when skipped). Never throws. */
export function refreshTeamActivity(opts = {}) {
  const run = _chain.then(() => runOnce(opts), () => runOnce(opts));
  _chain = run.then(() => {}, () => {});
  return run;
}

function runOnce({ now = Date.now(), force, deps } = {}) {
  return runTeamReport({
    path: PATH, doneKey: DONE_KEY, field: 'activity', tag: 'team-activity', maxOrgs: MAX_ORGS, now, force, deps,
    pickOrgs: adminOrgs,
    read: (org, call) => readTeamActivity(org, { now, deps: { api: call, loadMembers: deps?.loadMembers || loadMembers } }),
  });
}
