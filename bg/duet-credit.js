// Claude Duet credit (#3533): the PRIMARY Claude org's `maple_sundial` block, parsed by
// parseClaudeDuetCredit, kept for the in-page Duet card and chip (duet-usage.js).
//
// Two copies:
//  - chrome.storage.local (saveDuetCredit) — one record for the in-page card, written on every primary
//    collection (with `observed_at`), ungated: it is the user's own reading drawn in their own tab. The
//    record carries the org uuid it describes, and the page checks it against the org claude.ai is on.
//  - the server (attachDuetCredit, #3608, 2026-12-14 user decision) — so the mobile App and widgets can
//    show it. 🔑 NO REQUEST OF ITS OWN: a `duet` field rides the primary Claude snapshot POST that is
//    going out anyway (the reset-pass detail's pattern, bg/reset-pass-wire.js), and the server strips it
//    before the ingest queue. Attached only when it changed (at most every 15 minutes) or every 6 hours
//    so the App can tell a live reading from an abandoned one; an account that never had the block never
//    carries the field. Only the dollar amounts, times and status token — never the plan windows or the
//    extra-usage switch the local record also carries (the snapshot already has those).
//
// No chrome.* at load: the storage is injected / read at CALL time, so a Node guard can import this
// module directly.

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

// ── Server copy (#3608) ──
const SEND_MIN_GAP_MS = 15 * 60 * 1000;          // a changed reading waits at least this long
const SEND_REFRESH_MS = 6 * 60 * 60 * 1000;      // an unchanged one is resent this often
const SENT_KEY = 'duetCreditSent';               // { "<ingest email>|<org uuid>": { sig, at } }
const NONE_SIG = 'none';
const PENDING_SIG = 'pending';                  // sent, not yet confirmed: the server may hold a credit
const SERVER_FIELDS = ['state', 'limit', 'remaining', 'daily_limit', 'daily_remaining',
  'resets_at', 'daily_resets_at', 'available_again_at', 'ends_at'];
const NOOP = async () => {};
// Every read-modify-write of SENT_KEY runs through this chain: two snapshots of different orgs in flight
// at once (a manual collect after switching the primary org) must not drop each other's mark.
let sentChain = Promise.resolve();
function updateSent(fn) {
  const run = sentChain.then(async () => {
    const { [SENT_KEY]: cur = {} } = await chrome.storage.local.get(SENT_KEY);
    const next = fn(cur);
    if (next) await chrome.storage.local.set({ [SENT_KEY]: next });
  });
  sentChain = run.catch(() => {});
  return run;
}

/** The `duet` wire value: the credit's own fields only (null = the org no longer has one). Pure. */
export function duetCreditWire(credit) {
  if (!credit) return null;
  const out = {};
  for (const k of SERVER_FIELDS) out[k] = credit[k] ?? null;
  return out;
}

function duetSig(credit) {
  return credit ? JSON.stringify(SERVER_FIELDS.map((k) => credit[k] ?? null)) : NONE_SIG;
}

/** Is the field due? `prev` = { sig, at } recorded the last time the server confirmed it. Pure. */
export function duetCreditDue(prev, credit, nowMs) {
  const sig = duetSig(credit);
  // Never stored a credit under this identity and still has none: nothing to tell the server, ever.
  if (!prev || !Number.isFinite(prev.at)) return sig !== NONE_SIG;
  const age = nowMs - prev.at;
  if (age < 0) return true;                       // clock went back: do not stall for hours
  if (prev.sig !== sig) return age >= SEND_MIN_GAP_MS;
  // Unchanged: a removal is told once; a live credit is refreshed every 6 hours.
  return sig !== NONE_SIG && age >= SEND_REFRESH_MS;
}

/**
 * Put `duet` on the outbound primary Claude snapshot when due. Mutates `payload`; returns
 * `commit(responseBody)`, which records the send only when the server answers `duet_stored: true`
 * (a gate-withheld, failed or unstored POST leaves the mark, so the next snapshot carries it again).
 * Keyed by the identity the snapshot is sent under + org, like the reset-pass detail. Never throws.
 */
export async function attachDuetCredit(payload, credit, nowMs = Date.now()) {
  try {
    if (!payload || (payload.provider && payload.provider !== 'claude') || !payload.claude_org_uuid) return NOOP;
    // Lower-cased like the server's key, so a case change of the uuid cannot strand a removal.
    const id = `${payload.user_email || ''}|${String(payload.claude_org_uuid).toLowerCase()}`;
    const { [SENT_KEY]: sent = {} } = await chrome.storage.local.get(SENT_KEY);
    if (!duetCreditDue(sent[id], credit, nowMs)) return NOOP;
    const sig = duetSig(credit);
    // Sending a credit where none was confirmed: note that the server MAY now hold one before the POST, so
    // a lost reply cannot leave "never had a credit" standing and silently swallow the later removal.
    // `at` keeps the last confirmed time, so this only makes a later change due, never an earlier one.
    const prev = sent[id];
    if (sig !== NONE_SIG && (!prev || prev.sig === NONE_SIG)) {
      await updateSent((cur) => ({ ...cur, [id]: { sig: PENDING_SIG, at: Number.isFinite(cur[id]?.at) ? cur[id].at : 0 } }));
    }
    payload.duet = duetCreditWire(credit);
    return async (reply) => {
      if (!reply || reply.duet_stored !== true) return;
      try {
        // Last confirmed reply wins. No wall-clock ordering here: a clock set back would make every later
        // confirmation look older and strand the mark (deploy-1.59.4 R2-B1).
        await updateSent((cur) => ({ ...cur, [id]: { sig, at: nowMs } }));
      } catch { /* the next send re-attaches */ }
    };
  } catch (e) {
    console.warn('[Claude Tuner] Duet credit field skipped:', e && e.message);
    return NOOP;
  }
}
