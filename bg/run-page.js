// The compare tab a background run uses — shared by the Slack runner (bg/cse-jobs.js) and the MCP relay
// (bg/relay-runs.js). 🔴 Admission: a one-time nonce in the page URL, good for the first connection from the tab the
// runner opened, its top frame and that exact URL, inside the window. Never restored after an SW restart.

export const COMPARE_PAGE = 'compare.html';
/** The opened page must connect within this. */
export const RUN_ADMIT_WINDOW_MS = 60_000;
const NONCE_BYTES = 32;

export function newRunNonce(randomBytes) {
  return Array.from(randomBytes(NONCE_BYTES), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A background tab for the run, or null. No normal window to put it in → a new, unfocused one. */
export async function openRunTab({ tabs, windows }, url) {
  try {
    return await tabs.create({ url, active: false, pinned: true });
  } catch {
    try {
      const w = await windows?.create({ url, focused: false, state: 'minimized' });
      return w?.tabs?.[0] || null;
    } catch { return null; }
  }
}

/** Is `port` the first connection of run `a` ({tabId, url, admitBy, admitted, settled})? */
export function admitsRunPort(a, port, at) {
  const s = port?.sender;
  return !!a && !a.admitted && !a.settled && a.tabId !== null && at <= a.admitBy
    && s?.tab?.id === a.tabId && s?.frameId === 0 && s?.url === a.url;
}

/** Close the tab the runner opened — unless the person brought it to the front to read. */
export async function closeRunTab(tabs, tabId) {
  if (tabId === null) return;
  try {
    const t = await tabs.get(tabId);
    if (t && !t.active) await tabs.remove(tabId);
  } catch { /* the user closed it */ }
}
