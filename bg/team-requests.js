// bg/team-requests.js — the requests waiting for a claude.ai Team admin (a member asking for a seat or a better one, someone
// asking to join), reported by an admin's extension. Server: POST /api/ext/team-requests
// (worker/src/routes/ext-team-requests.ts) → the team dashboard's 「지금 확인할 항목」 puts each request next to the
// requester's own usage, so the admin can decide with the numbers (docs/plans/claude-admin-features.md ①).
//
// 🔴 Rules:
//   - Read-only towards claude.ai: two GETs (`admin_requests/seat_upgrade`, `admin_requests/join_org`). Approving or
//     dismissing stays on claude.ai's own screen — nothing here writes to claude.ai.
//   - Any admin role reads them (an ordinary `membership_admin` too, live 2026-12-18) — no owner permission needed.
//   - Only what buildTeamRequestsReport keeps leaves the browser — never names, notes, uuids or a raw answer.
//   - Read more often than the bill (each 6-hour alarm): a request the admin already handled should leave the dashboard
//     the same day. The run itself (sync pause / Claude collection off, the pinned claude.ai account, login-proven token,
//     per account × org settling) is bg/team-report-run.js, shared with the bill and the activity report.
import { runTeamReport, claudeApi } from './team-report-run.js';
import { adminOrgs, endpoints, buildTeamRequestsReport } from './team-seat-core.js';

const PATH = '/api/ext/team-requests';
const DONE_KEY = '_teamRequestsDone';   // per Tuner login × claude.ai account × org
/** Below the 6-hour alarm, so every alarm reads again. */
export const REQUESTS_REPORT_EVERY_MS = 5 * 60 * 60 * 1000;
const MAX_ORGS = 5;

/** Read one org's pending requests: both lists, or throw (a half-read list would hide the other half). */
export async function readTeamRequests(orgUuid, { api = claudeApi } = {}) {
  const seat = await api(endpoints.seatUpgradeRequests(orgUuid));
  const join = await api(endpoints.joinRequests(orgUuid));
  return buildTeamRequestsReport({ seat, join });
}

/**
 * Take the org's write lease BEFORE reading claude.ai (the server's write order: only the current lease's holder stores,
 * so a list read earlier never replaces one another admin read later — the arbiter's redesign after R1~R3-B1).
 * → `{extra: {lease_seq}}` · another admin's extension is reading it now / any failure → `{skip: 'retry'}` · no Tuner
 * team of ours collects under this org (404) or a refused body (400) → `{skip: 'settle'}`.
 */
export async function takeRequestsLease(org, postJson) {
  const resp = await postJson(`${PATH}/lease`, { claude_org: org.uuid, claude_account: org.account });
  if (!resp) return { skip: 'retry' };
  if (resp.status === 404 || resp.status === 400) return { skip: 'settle' };
  if (!resp.ok) return { skip: 'retry' };
  const body = await resp.json().catch(() => null);
  return Number.isSafeInteger(body?.seq) && body.seq > 0 ? { extra: { lease_seq: body.seq } } : { skip: 'retry' };
}

let _chain = Promise.resolve();

/** The 6-hour alarm entry. Returns [{org, status}] for what ran (empty when skipped). Never throws. */
export function refreshTeamRequests(opts = {}) {
  const run = _chain.then(() => runOnce(opts), () => runOnce(opts));
  _chain = run.then(() => {}, () => {});
  return run;
}

function runOnce({ now = Date.now(), force, deps } = {}) {
  return runTeamReport({
    path: PATH, doneKey: DONE_KEY, field: 'requests', tag: 'team-requests', maxOrgs: MAX_ORGS, everyMs: REQUESTS_REPORT_EVERY_MS,
    now, force, deps, pickOrgs: adminOrgs,
    prepare: takeRequestsLease,
    read: (org, call) => readTeamRequests(org, { api: call }),
  });
}
