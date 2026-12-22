// An org the server drops at the 3-org cap although it is in use → ask the server to re-pick now (#4311).
//
// Every org is posted each cycle and one outside the selection comes back `skip_org`; the server's
// automatic pick used to notice only once a day. This reports the org to POST /api/ext/selorg-signal.
// 🔴 It only says WHICH org — the server decides (it alone knows the orgs of the person's other
// browsers, whether they chose the selection themselves, and what they hid).
//
// Fire-and-forget: never throws, never delays a collection cycle. At most one request per org and
// account per day; the server may ask for an earlier retry (`retry_after_seconds`).
import { getConfig, authedFetch, isAccountDeleted, isServerSyncPaused } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';

const PATH = '/api/ext/selorg-signal';
/** Same threshold as the server's "in use" (worker/src/utils/selorg-auto.ts SELORG_AUTO_MIN_PCT, pinned by the guard). */
export const SELORG_SIGNAL_MIN_PCT = 1;
export const SELORG_SIGNAL_KEY = '_ct_selorg_signal';
const QUIET_MS = 24 * 60 * 60_000;
const FAIL_RETRY_MS = 60 * 60_000;
const RETRY_MIN_MS = 60_000;
/** Placeholder ids of an account whose real id could not be read (`gemini-unknown`) — never a selection. */
const PLACEHOLDER_ID = /-unknown$/;

let _queue = Promise.resolve();

/** `drop` = { provider, uuid, account, weekly } of one dropped snapshot. */
export function signalDroppedOrg(drop) {
  if (!drop || !drop.uuid || PLACEHOLDER_ID.test(drop.uuid) || !drop.account || !(drop.weekly >= SELORG_SIGNAL_MIN_PCT)) return Promise.resolve();
  // One at a time: extra orgs are answered concurrently, and each run reads and writes the same key.
  const run = () => send(drop).catch(() => {});
  _queue = _queue.then(run, run);
  return _queue;
}

async function send({ provider, uuid, account, weekly }) {
  const now = Date.now();
  const key = `${account}|${provider}|${uuid}`.toLowerCase();
  const { [SELORG_SIGNAL_KEY]: stored } = await chrome.storage.local.get(SELORG_SIGNAL_KEY);
  // Expired entries are dropped here, so the map holds at most a day of orgs. An entry further ahead than
  // any wait we set (the clock was moved back) counts as expired too.
  const next = Object.fromEntries(Object.entries(stored || {}).filter(([, at]) => at > now && at <= now + QUIET_MS));
  if (next[key]) return;

  // The snapshot was dropped for `account`; only that account's own login may ask for a change.
  const email = await loginProvenTokenEmail();
  if (!email || email.toLowerCase() !== account.toLowerCase()) return;
  const config = await getConfig();
  if (!config?.serverUrl) return;
  // This may have waited behind another request: the account can be found deleted, or sync paused, meanwhile.
  if (await isAccountDeleted() || await isServerSyncPaused()) return;

  // Written BEFORE the request: a worker torn down mid-flight must not re-send every cycle.
  next[key] = now + FAIL_RETRY_MS;
  await chrome.storage.local.set({ [SELORG_SIGNAL_KEY]: next });
  const resp = await authedFetch(config, `${config.serverUrl}${PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, org_uuid: uuid, weekly }),
  }, { requireTokenEmail: email });
  if (!resp || resp.status >= 500) return;   // the hour set above stands
  const body = resp.ok ? await resp.json().catch(() => null) : null;
  const retryMs = Number(body?.retry_after_seconds) * 1000;
  next[key] = now + (retryMs > 0 ? Math.min(Math.max(retryMs, RETRY_MIN_MS), QUIET_MS) : QUIET_MS);
  await chrome.storage.local.set({ [SELORG_SIGNAL_KEY]: next });
}
