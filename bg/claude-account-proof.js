// Which claude.ai account a Claude collection cycle's usage belongs to — sent as the snapshot's `provider_email`
// (#3800: the Team seat automation names the seat to change by it, docs/plans/team-seat-auto.md §4).
//
// 🔴 A wrong address here moves the WRONG person's seat, so it is sent only when proven, else null:
//   - the account cache (/api/account, 8 hours) is tied to the claude.ai session it was read under — a one-way
//     fingerprint of the session cookie. A session belongs to one account, so the same fingerprint = the same account.
//     Without it, two accounts of one Team org signing in to the same browser kept the first one's address (the cache
//     only refreshes when the org-derived address moves, and in a Team org that is the owner's for everyone);
//   - the session must be the same at the start of the cycle (before the account read) and after the usage read, so
//     a sign-in switch mid-cycle never files one account's usage under the other's address;
//   - an unreadable cookie proves nothing.
// Chrome-free and pure apart from crypto.subtle, so the guard runs it in node.

/** A one-way fingerprint of the session cookie value(s), hex; null when there is none. Never sent anywhere. */
export async function sessionFingerprint(values) {
  const list = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'string' && v);
  if (!list.length) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([...list].sort().join('\n')));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The session of the whole browser, from the session cookie of EVERY cookie store (the regular profile and, when the
 * extension may run there, incognito). Sessions in two stores that differ → null: the usage may be read through either
 * (a claude.ai tab of the other store), so which account it belongs to is not proven (R1-B1).
 * `valuesByStore` = one array of cookie values per store.
 */
export async function browserSessionFingerprint(valuesByStore) {
  const values = new Set();
  for (const list of Array.isArray(valuesByStore) ? valuesByStore : []) {
    for (const v of Array.isArray(list) ? list : []) if (typeof v === 'string' && v) values.add(v);
  }
  if (values.size > 1) return AMBIGUOUS_SESSION;
  return values.size === 1 ? sessionFingerprint([...values]) : null;
}

/** Two different sessions in the browser at once: no account is proven, and no account cache is trusted (R1-B1) — not
 *  even the 「session unreadable」 fallback, which would reuse the regular window's cached address for the other one. */
export const AMBIGUOUS_SESSION = 'ambiguous';

/** The cache may be used this cycle only if it was read under this session (or the session cannot be read — the old
 *  behaviour; nothing is then proven). */
export function cacheMatchesSession(cache, fpStart) {
  if (fpStart === AMBIGUOUS_SESSION) return false;
  return !fpStart || cache?.sessionFp === fpStart;
}

/**
 * The proven claude.ai account address of this cycle, or null.
 * `liveEmail` = /api/account read this cycle (after fpStart was taken); `cache` = the account cache that was used.
 */
export function provenClaudeAccount({ fpStart, fpEnd, liveEmail, cache }) {
  if (!fpStart || fpStart === AMBIGUOUS_SESSION || fpStart !== fpEnd) return null;
  const email = liveEmail || (cache?.sessionFp === fpStart ? cache?.email : null);
  return typeof email === 'string' && email.includes('@') ? email.trim().toLowerCase() : null;
}
