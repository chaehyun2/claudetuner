// bg/slow-poll.js — the 6-hour timer's reads in one request (worker routes/ext-slow-poll.ts, #4682): recommendations, idle-seat
// checks, VAT notes and Team seat orders. Each part is the body its own route returns.
//
// 🔴 Only an EMPTY answer is acted on for the last three (idlePart). A list with something in it is read again by its own
// module on its own route: those modules order their read against the person's answers (a dismissed note must not come
// back) and against their own runs (an order is claimed from a list read then). Nearly every answer is empty.
// Anything missing — an older server, a failed part, no login proof, another account by now — means the module asks itself.
import { authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';

const PATH = '/api/ext/slow-poll';

/** → { email, at, parts } or null. Never throws. `query` = the seat executor's `?caps=` (bg/team-seat-orders.js). */
export async function fetchSlowPoll(config, query = '') {
  try {
    const email = await loginProvenTokenEmail();
    if (!email || !config?.serverUrl) return null;
    const at = Date.now();
    const resp = await authedFetch(config, `${config.serverUrl}${PATH}${query}`, {}, { requireTokenEmail: email });
    const parts = resp?.ok ? await resp.json().catch(() => null) : null;
    if (!parts || typeof parts !== 'object' || (await loginProvenTokenEmail()) !== email) return null;
    return { email, at, parts };
  } catch { return null; }
}

/**
 * Pure: the part `name` when it says 「nothing」 for `email` — its list `key` is there and empty — else null (ask the own
 * route). `newerThan` = when the module last stored an answer of its own: an older 「nothing」 must not replace it.
 */
export function idlePart(poll, email, name, key, newerThan = 0) {
  if (!poll || !email || poll.email !== email || !(poll.at > (newerThan || 0))) return null;
  const part = poll.parts?.[name];
  return Array.isArray(part?.[key]) && !part[key].length ? part : null;
}
