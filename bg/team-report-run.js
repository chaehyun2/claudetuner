// bg/team-report-run.js — the once-a-day run shared by the claude.ai Team reports an owner's / admin's extension sends:
// the bill (bg/team-billing.js, #3791) and the members' activity (bg/team-activity.js, #3794). One run, one set of rules:
//
// 🔴 Rules (deploy-1.59.8 R1-B1·B2·B6·B7):
//   - Nothing is read or sent while the user paused server sync or turned Claude collection off.
//   - Only when the claude.ai account IS the Tuner login's address (a verified alias is not known to the extension — such
//     an owner is not reported). The account is pinned for the run, read again after each org's reads (a switch stops
//     the run) and sent with every report; the server re-checks it (services/team-claude-billing.ts claudeAccountIsPosters).
//   - Sync pause / Claude off is checked again right before each POST.
//   - Only with a login-proven ext_token; a token change mid-run stops the run (and requireTokenEmail on the POST).
//   - Settled per Tuner login × claude.ai account × org (sent, or refused for good): one org failing does not re-send the others, and a
//     different account is not held back by the previous one's day. Orgs already settled today are skipped BEFORE the
//     per-run cap, so an org past the cap is reached on a later alarm.
import { getConfig, authedFetch, isServerSyncPaused } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { fetchClaudeApi } from './api.js';
import { endpoints } from './team-seat-core.js';

export const TEAM_REPORT_EVERY_MS = 20 * 60 * 60 * 1000;   // "once a day" on a 6-hour alarm
const DONE_TTL_MS = 3 * TEAM_REPORT_EVERY_MS;

export const claudeApi = (path) => fetchClaudeApi(path, { quiet: true });
// claude.ai's settled refusals (no permission here, no such resource): not retried until tomorrow. The cookie path
// reports claude.ai's 403 as `err_cloudflare` (bg/api.js) — settled too; a real challenge only costs that day.
const SETTLED_READ_ERR_RE = /^(?:err_auth_failed:403|err_http:4\d\d|err_cloudflare$)/;
export const isSettledReadError = (e) => SETTLED_READ_ERR_RE.test(String(e?.message || e));

const claudeEmail = (account) => {
  const e = typeof account?.email_address === 'string' ? account.email_address.trim().toLowerCase() : '';
  return e.includes('@') ? e : '';
};

/** Server sync paused, or Claude collection off → no Team report either. */
export async function teamReportsAllowed() {
  if (await isServerSyncPaused()) return false;
  const { collectClaude = true } = await chrome.storage.sync.get({ collectClaude: true });
  return collectClaude !== false;
}

/**
 * One run. Never throws; returns [{org, status}] for what ran.
 * @param o.path      the server route (POST)
 * @param o.doneKey   chrome.storage.local key of the account × org settled map
 * @param o.field     the body key the report goes under ('billing' | 'activity')
 * @param o.pickOrgs  (account) → [{uuid, name}] the orgs this report reads
 * @param o.read      (orgUuid, api) → the report (throws when it cannot be read)
 * @param o.maxOrgs   orgs read per run
 */
export async function runTeamReport({ path, doneKey, field, pickOrgs, read, maxOrgs, tag, now = Date.now(), force = false, deps }) {
  const done = [];
  try {
    const tokenEmail = deps?.tokenEmail || loginProvenTokenEmail;   // deps: tests only
    const post = deps?.post || authedFetch;
    if (!(await (deps?.allowed || teamReportsAllowed)())) return done;
    const email = await tokenEmail();
    if (!email) return done;
    const config = await (deps?.config || getConfig)().catch(() => null);
    if (!config?.serverUrl) return done;
    const st = await chrome.storage.local.get({ [doneKey]: {} });
    const doneAt = {};
    for (const [k, t] of Object.entries(st[doneKey] || {})) if (Number.isFinite(t) && now - t < DONE_TTL_MS) doneAt[k] = t;
    const call = deps?.api || claudeApi;
    const account = await call(endpoints.account());   // unreachable → throws → next alarm
    const who = claudeEmail(account);
    // Only the Tuner login's own claude.ai account is read and sent: another account's org figures never leave the
    // browser, even to be refused by the server (R1-B1). Nothing is marked settled — the right login reports at once (R2-B2).
    if (!who || who !== email.toLowerCase()) return done;
    const keyOf = (org) => `${email}|${who}|${org.uuid}`;
    const due = pickOrgs(account).filter((org) => force || now - (doneAt[keyOf(org)] || 0) >= TEAM_REPORT_EVERY_MS).slice(0, maxOrgs);
    for (const org of due) {
      let report;
      try {
        report = await read(org.uuid, call);
      } catch (e) {
        if (isSettledReadError(e)) doneAt[keyOf(org)] = now;
        done.push({ org: org.uuid, status: 'unreadable' });
        continue;
      }
      // What was read is this claude.ai account's, and the Tuner login is still the one we started with.
      const again = await call(endpoints.account()).catch(() => null);
      if (claudeEmail(again) !== who || (await tokenEmail()) !== email) break;
      if (!(await (deps?.allowed || teamReportsAllowed)())) break;   // paused (or Claude off) while reading (R2-B1)
      const resp = await post(config, `${config.serverUrl}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claude_org: org.uuid, claude_org_name: org.name, claude_account: who, [field]: report }),
      }, { requireTokenEmail: email }).catch(() => null);
      // 2xx stored · 404 no Tuner team of ours collects under this org · 400 refused shape: settled for today. 403 (not
      // this login's account — the server's own check), 5xx / 401 / 429 / network: the next alarm.
      if (resp && resp.status < 500 && ![401, 403, 429].includes(resp.status)) doneAt[keyOf(org)] = now;
      done.push({ org: org.uuid, status: resp ? resp.status : 'network' });
    }
    await chrome.storage.local.set({ [doneKey]: doneAt });
  } catch (e) {
    console.warn(`[${tag}] run failed`, e?.message || e);
  }
  return done;
}
