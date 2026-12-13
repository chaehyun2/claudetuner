// Claude Duet credit (#3533): the PRIMARY Claude org's `maple_sundial` block, parsed by
// parseClaudeDuetCredit, kept for the in-page Duet card and chip (duet-usage.js).
//
// 🔴 LOCAL ONLY — chrome.storage.local, never a server route. The record carries the org uuid it
// describes, and the page checks it against the org claude.ai is on before drawing anything.
//
// One record, written on every primary collection (with `observed_at`), so the page can tell a
// fresh reading from one left behind when collection stopped. An org without the block clears it.
//
// No chrome.* at load: the storage is injected (defaulting to chrome.storage.local at CALL time),
// so a Node guard can import this module directly.

export const DUET_CREDIT_KEY = 'ct_duet_credit';

/**
 * Store (or clear) the Duet credit read for the primary org. `credit` = parseClaudeDuetCredit(...)
 * or null. Never throws — an optional decoration must not fail the collection it rides (#1592).
 */
export async function saveDuetCredit(orgUuid, credit, { storage = globalThis.chrome?.storage?.local, now = Date.now() } = {}) {
  try {
    if (!storage) return;
    if (!orgUuid || !credit) { await storage.remove(DUET_CREDIT_KEY); return; }
    await storage.set({ [DUET_CREDIT_KEY]: { org: orgUuid, ...credit, observed_at: new Date(now).toISOString() } });
  } catch (e) {
    console.warn('[Claude Tuner] Duet credit not saved:', e && e.message);
  }
}
