// The reset-pass auto-use switches, shared with the phone app (#4390). The rules are bg/reset-pass-auto-policy.js (pure); this
// file reads and writes storage and talks to the server, for the collection cycle and for the options page.
//
// 🔴 Order is the server's order of arrival — no clock of ours takes part. So a switch moved here is told at once:
//   - turned off: kept as waiting (RP_AUTO_OFFS_KEY) and told again until the server has it. Late is safe;
//   - turned on: told once, never again later — it could undo an "off" set since.
import { RP_AUTO_DEFAULTS } from './constants.js';
import {
  autoReport, forgetOffs, hearWords, offsFor, RP_AUTO_LOCAL_DEFAULTS, RP_AUTO_MOVE_KEY, RP_AUTO_NOLIST_KEY, RP_AUTO_OFFS_KEY, RP_AUTO_PREF_KEYS,
  RP_AUTO_WORDS_KEY, unwrittenOffs, waitOff, writtenOff,
} from './reset-pass-auto-policy.js';
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';

const SYNCED_KEY = 'rpAutoSynced';
const SETTINGS_PATH = '/api/ext/reset-pass-auto/settings';

/** The signed-in account these switches count for, or null. */
export const autoAccount = async () => (await loginProvenTokenEmail().catch(() => null))?.toLowerCase() || null;

/** POST/PUT to our server as `forEmail`, login-proven. null = no answer we can trust, or another account is signed in now. */
export async function serverCall(method, path, body, forEmail) {
  try {
    const email = await loginProvenTokenEmail();
    const config = await getConfig();
    if (!email || email.toLowerCase() !== forEmail || !config?.serverUrl) return null;
    const res = await authedFetch(config, `${config.serverUrl}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, { requireTokenEmail: email });
    if (!res || !res.ok) return null;
    return await res.json().catch(() => null);
  } catch { return null; }
}

/** What autoReport & co. read: the switches and what this browser knows of the app's. */
export async function readAutoState() {
  const [sync, local] = await Promise.all([chrome.storage.sync.get(RP_AUTO_DEFAULTS), chrome.storage.local.get(RP_AUTO_LOCAL_DEFAULTS)]);
  return { sync, local };
}

/** Takes the server's list (or that it names none) — unless a switch was moved here since `seen`: the answer may not know of it. */
export async function takeWords(auto, email, seen, { told = null, turnedOn = null } = {}) {
  const { sync, local } = await readAutoState();
  if (local[RP_AUTO_MOVE_KEY] !== seen) return false;
  const list = Array.isArray(auto);
  await chrome.storage.local.set({
    [RP_AUTO_WORDS_KEY]: hearWords({ words: local[RP_AUTO_WORDS_KEY], sync, email, auto, turnedOn }), [RP_AUTO_NOLIST_KEY]: !list,
    ...(list && told ? { [RP_AUTO_OFFS_KEY]: forgetOffs(local[RP_AUTO_OFFS_KEY], told) } : {}),
  });
  return true;
}

/** Turns off the switches that could not be written when the person did (storage.sync refused): until then the "off" keeps waiting. */
async function writeOffs(email) {
  const { local } = await readAutoState();
  for (const p of unwrittenOffs(offsFor(local[RP_AUTO_OFFS_KEY], email))) await settleOff(p);
}
async function settleOff(provider) {
  await chrome.storage.sync.set({ [RP_AUTO_PREF_KEYS[provider]]: false });
  await chrome.storage.local.set({ [RP_AUTO_OFFS_KEY]: writtenOff((await readAutoState()).local[RP_AUTO_OFFS_KEY], provider) });
}

/** Tells the server the switches when they changed since it last heard, with any "off" still waiting. `moved` = `{ provider, on }` just moved here. */
export async function syncSettings(email, call = serverCall, moved = null) {
  if (!email) return;
  await writeOffs(email).catch(() => {});
  for (let i = 0; i < 2; i++) {   // the answer may bring a word from the app, or be the first to name a list: told once more
    const { sync, local } = await readAutoState();
    const { [SYNCED_KEY]: synced } = await chrome.storage.local.get({ [SYNCED_KEY]: null });
    const { sig, body } = autoReport({ sync, local, email });
    const offs = offsFor(local[RP_AUTO_OFFS_KEY], email), fresh = i === 0 ? moved : null;
    const change = Object.fromEntries(Object.keys(offs).filter((p) => local[RP_AUTO_NOLIST_KEY] !== true || p === fresh?.provider).map((p) => [p, false]));
    // An "on" only while it still is: turned off again since, that "off" may be with the server already.
    const turnedOn = fresh?.on === true && !offs[fresh.provider] && sync[RP_AUTO_PREF_KEYS[fresh.provider]] === true ? fresh.provider : null;
    if (turnedOn) change[turnedOn] = true;
    const changes = Object.keys(change).length > 0;
    if (synced === sig && !changes) return;
    const ack = await call('PUT', SETTINGS_PATH, { ...body, ...(changes ? { change } : {}) }, email);
    if (!ack || ack.ok !== true) return;
    await chrome.storage.local.set({ [SYNCED_KEY]: sig });
    const told = Object.fromEntries(Object.entries(offs).filter(([p]) => change[p] === false));
    if (changes && !(await takeWords(ack.auto, email, local[RP_AUTO_MOVE_KEY], { told, turnedOn }))) return;
  }
}

/** The options page, step 1: the person moved a switch. Local writes only — done at once, so closing the page loses nothing. Resolves to the account it was moved for. */
export async function markAutoSwitch(provider, on, deps = {}) {
  const email = await (deps.account || autoAccount)();
  const { local } = await readAutoState();
  // An "off" is waiting before anything else: from here on nothing on this computer goes by a word from the app.
  await chrome.storage.local.set({ [RP_AUTO_MOVE_KEY]: `${Date.now()}.${Math.random()}`, [RP_AUTO_OFFS_KEY]: waitOff(local[RP_AUTO_OFFS_KEY], provider, email, !on) });
  if (on) await chrome.storage.sync.set({ [RP_AUTO_PREF_KEYS[provider]]: true });
  else await settleOff(provider);
  return email;
}

/** Step 2: tell the server, as the account it was moved for — nobody else's (serverCall refuses). Resolves once it was told, or could not be. */
export const tellAutoSwitch = (provider, on, email, deps = {}) => syncSettings(email, deps.serverCall || serverCall, { provider, on });
