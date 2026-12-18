// bg/team-seat-orders.js — runs claude.ai Team seat orders placed on the team dashboard (#3781 2단계,
// worker/src/routes/ext-seat-orders.ts, docs/CLAUDE-TEAM-ADMIN-API.md 「시트 주문」).
//
// An admin places an order on Claude Tuner (「give <member> this seat」); THIS extension — the same admin's, signed in to
// claude.ai as an admin of that org — lists its own open orders, claims one, changes the seat through the same code as
// the 「Team 시트 관리」 page (bg/team-seat-admin.js applySeatChanges: fresh re-read, never buys a seat, pinned to the
// claude.ai account) and reports the outcome.
//
// 🔴 Rules:
//   - Only a login-proven ext_token; the server returns only orders this account placed. A token change mid-run stops it.
//   - Claim before any claude.ai write, report after. A claim that is not won (another browser of the same admin, an
//     expired or cancelled order) means nothing is written.
//   - The claude.ai org is the order's, or the single admin org where the member is found — two candidates = refuse.
//   - Not on the collection hot path: the 6-hour alarm for everyone (one small read), the poll tick only for accounts that
//     recently looked like a claude.ai Team admin (`ADMIN_SEEN_KEY`), and on demand from the 「Team 시트 관리」 page.
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { loadAccount, loadMembers, applySeatChanges } from './team-seat-admin.js';

const PATH = '/api/ext/seat-orders';
export const ADMIN_SEEN_KEY = '_teamSeatAdminSeen';            // ms — last time this browser looked like a Team admin
const ADMIN_SEEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TICK_MIN_MS = 5 * 60 * 1000;                             // poll-tick runs at most this often
const LAST_RUN_KEY = '_teamSeatOrdersAt';
const TIERS = new Set(['team_standard', 'team_tier_1', 'unassigned']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE_RE = /[^a-z0-9_:.\-]/gi;
const ORDERS_MAX = 10;
// Do not start an order this close to its expiry (local clock vs the server's; the server also refuses a claim with
// less than 15 minutes left).
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** Pure: the server's list → orders we may act on (unknown shapes dropped). */
export function sanitizeSeatOrders(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((o) => o && Number.isInteger(o.id) && o.id > 0 && typeof o.target_email === 'string' && o.target_email.includes('@')
      && TIERS.has(o.seat_tier) && (o.claude_org === '' || UUID_RE.test(String(o.claude_org || ''))))
    .slice(0, ORDERS_MAX)
    .map((o) => ({ id: o.id, target_email: o.target_email.trim().toLowerCase(), seat_tier: o.seat_tier, claude_org: o.claude_org || '',
      expires_at: typeof o.expires_at === 'string' ? o.expires_at : '' }));
}

/** Pure: the claim's list of addresses that are the order's placer (account + verified aliases), lowercased. */
export function sanitizeAccounts(raw) {
  return (Array.isArray(raw) ? raw : []).filter((e) => typeof e === 'string' && e.includes('@')).map((e) => e.trim().toLowerCase());
}

/** Pure: an error → the short machine code the server stores. */
export function resultCode(e) {
  return String(e?.message || e || 'failed').replace(CODE_RE, '_').slice(0, 64) || 'failed';
}

/** Mark this browser as a claude.ai Team admin's (the 「Team 시트 관리」 page found admin orgs, or an order arrived). */
export async function noteTeamSeatAdmin(now = Date.now()) {
  await chrome.storage.local.set({ [ADMIN_SEEN_KEY]: now }).catch(() => {});
}

/**
 * Execute one order against claude.ai. Never throws: returns {ok, code, from?}.
 * `placer` = the addresses that are the order's placer: claude.ai must be signed in as one of them (R1-B1).
 * `deps` is for tests (defaults = the real claude.ai calls).
 */
export async function executeSeatOrder(order, placer, deps = { loadAccount, loadMembers, applySeatChanges }, { beforeWrite } = {}) {
  try {
    const account = await deps.loadAccount();
    if (!placer?.includes(String(account.email || '').toLowerCase())) return { ok: false, code: 'claude_account_mismatch' };
    const candidates = order.claude_org ? account.orgs.filter((o) => o.uuid === order.claude_org) : account.orgs;
    if (!candidates.length) return { ok: false, code: order.claude_org ? 'team_seats_not_admin' : 'no_admin_org' };
    const found = [];
    for (const org of candidates) {
      const m = (await deps.loadMembers(org.uuid)).find((x) => x.email === order.target_email);
      if (m) found.push({ org, m });
    }
    if (found.length === 0) return { ok: false, code: 'not_member' };
    if (found.length > 1) return { ok: false, code: 'ambiguous_org' };
    const { org, m } = found[0];
    if (m.tier === order.seat_tier) return { ok: true, code: 'already', from: m.tier };
    const out = await deps.applySeatChanges(org.uuid,
      [{ email: order.target_email, tier: order.seat_tier, uuid: m.uuid, from: m.tier }], { accountUuid: account.uuid, beforeWrite });
    if (out.refused?.length) return { ok: false, code: out.refused[0].code || 'refused', from: m.tier };
    const r = out.results?.[0];
    if (r?.ok) {
      const code = out.quantityChanges?.length ? 'done_quantity_changed' : out.recheckError ? 'done_recheck_failed' : 'done';
      return { ok: true, code, from: m.tier };
    }
    if (r?.applied === null) return { ok: false, code: 'unknown_outcome', from: m.tier };
    return { ok: false, code: resultCode(r?.error || out.error || 'failed'), from: m.tier };
  } catch (e) {
    return { ok: false, code: resultCode(e) };
  }
}

// One run at a time (alarm + poll tick + page message). One MV3 worker instance → a module chain covers it;
// applySeatChanges also holds navigator.locks across extension pages.
let _chain = Promise.resolve();

/** List, claim, execute and report this account's open orders. Returns [{id, ok, code}] (empty when nothing ran). */
export function runSeatOrders(opts = {}) {
  const run = _chain.then(() => runOnce(opts), () => runOnce(opts));
  _chain = run.then(() => {}, () => {});
  return run;
}

/** The poll-tick entry: only for a recent Team admin, at most every TICK_MIN_MS (checked inside the chain). */
export function maybeRunSeatOrders(now = Date.now()) {
  return runSeatOrders({ now, tick: true });
}

async function runOnce({ now = Date.now(), tick = false } = {}) {
  const done = [];
  try {
    if (tick) {
      const st = await chrome.storage.local.get({ [ADMIN_SEEN_KEY]: 0, [LAST_RUN_KEY]: 0 });
      if (now - st[ADMIN_SEEN_KEY] > ADMIN_SEEN_TTL_MS || now - st[LAST_RUN_KEY] < TICK_MIN_MS) return done;
    }
    await chrome.storage.local.set({ [LAST_RUN_KEY]: now });
    const email = await loginProvenTokenEmail();
    if (!email) return done;
    const config = await getConfig().catch(() => null);
    if (!config?.serverUrl) return done;
    const post = (path, body) => authedFetch(config, `${config.serverUrl}${PATH}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    }, { requireTokenEmail: email }).catch(() => null);

    const resp = await authedFetch(config, `${config.serverUrl}${PATH}`, {}, { requireTokenEmail: email }).catch(() => null);
    if (!resp?.ok) return done;
    const data = await resp.json().catch(() => null);
    const orders = sanitizeSeatOrders(data?.orders);
    if (!orders.length) return done;
    await noteTeamSeatAdmin(now);
    for (const order of orders) {
      const exp = Date.parse(order.expires_at);
      if (!Number.isFinite(exp) || Date.now() > exp - EXPIRY_MARGIN_MS) continue;   // too close to expiry: leave it
      if ((await loginProvenTokenEmail()) !== email) break;   // signed out / switched: stop before claiming more
      const claim = await post(`/${order.id}/claim`);
      if (!claim?.ok) continue;                               // not won → nothing written
      // Who claude.ai may be signed in as, read by the server after the claim (R2-B3); missing → nobody → refused.
      const placer = sanitizeAccounts((await claim.json().catch(() => null))?.accounts);
      // The sign-in can change while the claim was in flight (R1-B2): no claude.ai write for an account that left.
      // The claimed order then expires unreported — nothing was written.
      if ((await loginProvenTokenEmail()) !== email) break;
      // …and again right before the claude.ai PUT itself (deploy-1.59.8 R1-B4): the reads in between take time.
      const beforeWrite = async () => (await loginProvenTokenEmail()) === email;
      const outcome = await executeSeatOrder(order, placer, undefined, { beforeWrite });
      const body = { ok: outcome.ok, code: outcome.code, ...(outcome.from ? { from: outcome.from } : {}) };
      // The write already happened (or not) in claude.ai; the report is retried once so the admin sees it.
      const rep = await post(`/${order.id}/result`, body);
      if (!rep?.ok) await post(`/${order.id}/result`, body);
      done.push({ id: order.id, ...body });
    }
  } catch (e) {
    console.warn('[seat-orders] run failed', e?.message || e);
  }
  return done;
}
