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
//   - #3800 auto orders (the team's seat automation, worker/src/services/seat-auto/) and the dashboard's 「좌석 바꾸기」
//     orders carry the seat the decision saw (`from_tier`); this executor declares that it keeps it (`caps=from_tier,
//     manual_from_tier`) — if the member holds another seat now (an admin changed it since) nothing is written
//     (`seat_changed`). An auto order without a readable `from_tier` is never run. Quantity orders (「bring each type's next-renewal count to the seats
//     in use」) run after the seat orders of the same run, from a fresh read: never above what is bought now, and only
//     through the same price-preview gate as the 「Team 시트 관리」 page (nothing charged now, effective at the renewal).
//   - Not on the collection hot path: the 6-hour alarm for everyone (one small read), the poll tick only for accounts that
//     recently looked like a claude.ai Team admin (`ADMIN_SEEN_KEY`), and on demand from the 「Team 시트 관리」 page.
import { getConfig, authedFetch } from './storage.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { loadAccount, loadMembers, applySeatChanges, loadBilling, previewReduction, applyReduction, quoteOf } from './team-seat-admin.js';
import { reduceTargets } from './team-seat-core.js';
import { idlePart } from './slow-poll.js';

const PATH = '/api/ext/seat-orders';
const REDUCE_PATH = '/api/ext/seat-reduce-orders';
// The contracts this executor keeps (worker routes/ext-seat-orders.ts): `from_tier` = it asks the confirm before every
// write and re-checks an auto order's from_tier; `manual_from_tier` = it re-checks a dashboard order's from_tier too
// (#3820-1); `seat_schedule` = it never moves a member into a seat the next renewal's schedule takes away (#3825) —
// the server serves auto and quantity orders only with it. Without them the server serves nothing / no dashboard order.
export const CAPS = '?caps=from_tier,manual_from_tier,seat_schedule';
// Asks for the quantity orders in the same answer when no seat order is listed (saves the second request of an idle run).
const INCLUDE_REDUCE = '&include=reduce';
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
// #3800 R1-B6: a result that could not be reported (the Tuner sign-in went away while claude.ai was being written — the
// write cannot be called back once its last check passed) is kept here and sent by the next run signed in as the SAME
// account (the server takes a result only from the order's claimer, before it expires).
const UNREPORTED_KEY = '_seatOrderUnreported';
const UNREPORTED_MAX = 20;
const UNREPORTED_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/** Pure: the server's list → orders we may act on (unknown shapes dropped). */
export function sanitizeSeatOrders(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((o) => o && Number.isInteger(o.id) && o.id > 0 && typeof o.target_email === 'string' && o.target_email.includes('@')
      && TIERS.has(o.seat_tier) && (o.claude_org === '' || UUID_RE.test(String(o.claude_org || '')))
      // An order runs only against the seat it was decided on: an auto order (#3800) needs a readable from_tier, and a
      // manual one that names a from_tier (the dashboard's 「좌석 바꾸기」) keeps it — an unreadable one → dropped (#3820-1).
      && (o.source === 'auto' ? TIERS.has(o.from_tier) : (o.from_tier == null || o.from_tier === '' || TIERS.has(o.from_tier))))
    .slice(0, ORDERS_MAX)
    .map((o) => ({ id: o.id, target_email: o.target_email.trim().toLowerCase(), seat_tier: o.seat_tier, claude_org: o.claude_org || '',
      expires_at: typeof o.expires_at === 'string' ? o.expires_at : '',
      ...(TIERS.has(o.from_tier) ? { from_tier: o.from_tier } : {}) }));
}

/** Pure: the server's quantity-order list → orders we may act on (a claude.ai org uuid is required). */
export function sanitizeReduceOrders(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((o) => o && Number.isInteger(o.id) && o.id > 0 && UUID_RE.test(String(o.claude_org || '')))
    .slice(0, ORDERS_MAX)
    .map((o) => ({ id: o.id, claude_org: o.claude_org, expires_at: typeof o.expires_at === 'string' ? o.expires_at : '' }));
}

/** Pure: the quantity orders that came with the seat list, or null = ask for them (an older server, or seat orders were
 *  listed: the counts are then the ones after those moves, so the list is read after them — R1-B7). */
export function reduceListOf(seatAnswer) {
  return Array.isArray(seatAnswer?.orders) && !seatAnswer.orders.length && Array.isArray(seatAnswer.reduce_orders) ? seatAnswer.reduce_orders : null;
}

/** Pure: the claim's list of addresses that are the order's placer (account + verified aliases), lowercased. */
export function sanitizeAccounts(raw) {
  return (Array.isArray(raw) ? raw : []).filter((e) => typeof e === 'string' && e.includes('@')).map((e) => e.trim().toLowerCase());
}

/** Pure: a claim's answer → who claude.ai may be signed in as, and the claim's own mark (its `claimed_at`). */
export function claimOf(json) {
  const mark = typeof json?.claimed_at === 'string' && json.claimed_at.length <= 40 ? json.claimed_at : null;
  return { placer: sanitizeAccounts(json?.accounts), mark };
}

/** Pure: an error → the short machine code the server stores. */
export function resultCode(e) {
  return String(e?.message || e || 'failed').replace(CODE_RE, '_').slice(0, 64) || 'failed';
}

/** Pure: may this run go on to the quantity step? Only when it read the whole seat list (a list as long as the server's cap
 *  may have more behind it) and handled every order on it (R1-B7). */
export function seatListSettled(raw, orders, handled) {
  return Array.isArray(raw) && raw.length < ORDERS_MAX && orders.length === raw.length && handled === orders.length;
}

/** Pure: the kept results → those this sign-in sends now, and those kept for another account. Old ones are dropped. */
export function splitUnreported(list, email, now = Date.now()) {
  const fresh = (Array.isArray(list) ? list : []).filter((r) => r && typeof r.email === 'string' && Number.isFinite(r.at)
    && now - r.at < UNREPORTED_TTL_MS && (r.base === PATH || r.base === REDUCE_PATH) && Number.isInteger(r.id));
  return { send: fresh.filter((r) => r.email === email), keep: fresh.filter((r) => r.email !== email) };
}

/** Result code for 「nothing was written, run it again later」: the server puts the order back to pending (a claim lost to
 *  a sign-in change, a confirm the server refused for now, counts that moved before the write — R4-B6·B7·B8). */
export const NOT_RUN = 'not_run';

/** The order routes' own refusals of a result: final (the order expired, is not this account's, or was malformed). */
const RESULT_FINAL_REFUSALS = [400, 404, 409];
/** Pure: keep a result for a later run? Only a 2xx (reported) or one of the routes' own refusals ends it. Anything else —
 *  unreachable, signed out, 401 (the token expired: the same account signs in again), 403, 429, 5xx — says nothing
 *  about the order and keeps it (R2-B4, R3-B4). */
export function resultNeedsRetry(resp) {
  if (!resp) return true;
  if (resp.status >= 200 && resp.status < 300) return false;
  return !RESULT_FINAL_REFUSALS.includes(resp.status);
}

/** The server's pre-write confirm said yes for this claude.ai account: 200, and the account is still one of the placer's
 *  addresses as the server reads them NOW — an alias unlinked after the claim no longer writes (R4-B1). */
export async function confirmedFor(resp, acct) {
  if (!resp?.ok || !acct) return false;
  const accounts = sanitizeAccounts((await resp.json().catch(() => null))?.accounts);
  return accounts.includes(String(acct).toLowerCase());
}

async function keepUnreported(entry) {
  try {
    const { [UNREPORTED_KEY]: list = [] } = await chrome.storage.local.get({ [UNREPORTED_KEY]: [] });
    await chrome.storage.local.set({ [UNREPORTED_KEY]: [...(Array.isArray(list) ? list : []), entry].slice(-UNREPORTED_MAX) });
  } catch { /* the order then expires as 「outcome unknown」 */ }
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
    // #3800: an auto order was decided on the seat the member held then; an admin may have changed it since — keep theirs.
    // Checked BEFORE 「already」: an admin who set the target seat themselves is not an auto move (R1-B8) — reported as
    // done, the cron would count it as one and hold the member's seat for the cooldown.
    if (order.from_tier && m.tier !== order.from_tier) return { ok: false, code: 'seat_changed', from: m.tier };
    if (m.tier === order.seat_tier) return { ok: true, code: 'already', from: m.tier };
    // The last word is asked about THIS claude.ai account: the server confirms it is still one of the placer's (R4-B1).
    const acctEmail = String(account.email || '').toLowerCase();
    const out = await deps.applySeatChanges(org.uuid,
      [{ email: order.target_email, tier: order.seat_tier, uuid: m.uuid, from: m.tier }],
      // The executor is the claude.ai owner: it reads the scheduled reduction, and refuses a move into a seat it takes away (#3825).
      { accountUuid: account.uuid, requireSchedule: true, beforeWrite: beforeWrite && (() => beforeWrite(acctEmail, org.uuid)) });
    if (out.refused?.length) return { ok: false, code: out.refused[0].code || 'refused', from: m.tier };
    const r = out.results?.[0];
    if (r?.ok) {
      const code = out.quantityChanges?.length ? 'done_quantity_changed' : out.recheckError ? 'done_recheck_failed' : 'done';
      return { ok: true, code, from: m.tier };
    }
    if (r?.applied === null) return { ok: false, code: 'unknown_outcome', from: m.tier };
    if (r?.error === 'caller_changed') return { ok: false, code: NOT_RUN, from: m.tier };   // nothing sent: run it later
    return { ok: false, code: resultCode(r?.error || out.error || 'failed'), from: m.tier };
  } catch (e) {
    return { ok: false, code: resultCode(e) };
  }
}

/**
 * #3800: execute one quantity order — bring each seat type's next-renewal count to the seats it holds (members + pending
 * invites), never above what is bought now. Never throws: returns {ok, code, result?: {before, after, bought}} (item_type →
 * quantity). Nothing is written when the counts already match, or when claude.ai's price preview is not a pure, no-charge
 * change effective at the renewal (the 「Team 시트 관리」 page's own gate, applyReduction re-checks it under its lock).
 */
export async function executeReduceOrder(order, placer, deps = { loadAccount, loadBilling, previewReduction, applyReduction }, { beforeWrite } = {}) {
  try {
    const account = await deps.loadAccount();
    if (!placer?.includes(String(account.email || '').toLowerCase())) return { ok: false, code: 'claude_account_mismatch' };
    const org = account.orgs.find((o) => o.uuid === order.claude_org);
    if (!org) return { ok: false, code: 'team_seats_not_admin' };
    const b = await deps.loadBilling(org.uuid);
    const want = reduceTargets(b);
    const bought = Object.fromEntries(b.allocations.map((a) => [a.itemType, a.current]));
    const baseOf = () => Object.fromEntries(b.allocations.map((a) => [a.itemType, b.scheduled?.future?.[a.itemType] ?? a.current]));
    if (!Object.keys(want).length) return { ok: true, code: 'already', result: { before: baseOf(), after: baseOf(), bought } };
    const r = await deps.previewReduction(org.uuid, want, { accountUuid: account.uuid });
    if (r.plan.errors.length) return { ok: false, code: resultCode(r.plan.issues?.[0]?.code || 'plan_refused') };
    // The targets are re-derived from a fresh read right before the write (R1-B5): an invite cancelled or a member
    // removed after the first read lowers them, and the planned (now too high) counts must not be sent.
    const sameTargets = async () => {
      const again = reduceTargets(await deps.loadBilling(org.uuid));
      const keys = new Set([...Object.keys(want), ...Object.keys(again)]);
      return [...keys].every((k) => want[k] === again[k]);
    };
    if (!r.plan.changes.length) {
      // 「Already」 only when a fresh read's schedule already is that read's own targets: the preview's read may show
      // another admin's schedule equal to targets that have since moved (R4-B8), or the schedule may move again after it
      // (R5-B2) — a read with anything left to lower decides nothing; run it again.
      const fresh = await deps.loadBilling(org.uuid);
      if (Object.keys(reduceTargets(fresh)).length) return { ok: false, code: NOT_RUN };
      const base = Object.fromEntries(fresh.allocations.map((a) => [a.itemType, fresh.scheduled?.future?.[a.itemType] ?? a.current]));
      return { ok: true, code: 'already', result: { before: base, after: base, bought: Object.fromEntries(fresh.allocations.map((a) => [a.itemType, a.current])) } };
    }
    if (r.problems.length) return { ok: false, code: 'preview_refused' };
    let targetsMoved = false;
    const acctEmail = String(account.email || '').toLowerCase();
    const lastWord = async () => {
      if (!(await sameTargets())) { targetsMoved = true; return false; }
      return !beforeWrite || await beforeWrite(acctEmail);
    };
    const out = await deps.applyReduction(org.uuid, quoteOf(want, r), { accountUuid: account.uuid, beforeWrite: lastWord });
    const result = { before: r.plan.base, after: r.plan.itemAllocations, bought: r.plan.current };
    if (targetsMoved) return { ok: false, code: NOT_RUN };   // nothing written: the next run reads the new counts
    if (out.ok) return { ok: true, code: 'done', result };
    if (out.unknown) return { ok: false, code: 'unknown_outcome', result };
    // Nothing written and nothing wrong with the order: the counts moved, or the server's confirm said 「not now」 (a seat
    // order of its workspace came alive after the claim) — run it again once that settles (R4-B6).
    if (out.refused?.length && (out.refused[0] === 'changed_since_preview' || out.refused[0] === 'caller_changed')) return { ok: false, code: NOT_RUN };
    if (out.refused?.length) return { ok: false, code: 'refused' };
    return { ok: false, code: resultCode(out.error || 'failed') };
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

async function runOnce({ now = Date.now(), tick = false, poll = null } = {}) {
  const done = [];
  try {
    if (tick) {
      const st = await chrome.storage.local.get({ [ADMIN_SEEN_KEY]: 0, [LAST_RUN_KEY]: 0 });
      if (now - st[ADMIN_SEEN_KEY] > ADMIN_SEEN_TTL_MS || now - st[LAST_RUN_KEY] < TICK_MIN_MS) return done;
    }
    const lastRun = (await chrome.storage.local.get({ [LAST_RUN_KEY]: 0 }))[LAST_RUN_KEY];
    await chrome.storage.local.set({ [LAST_RUN_KEY]: now });
    const email = await loginProvenTokenEmail();
    if (!email) return done;
    const config = await getConfig().catch(() => null);
    if (!config?.serverUrl) return done;
    const postTo = (base, path, body) => authedFetch(config, `${config.serverUrl}${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    }, { requireTokenEmail: email }).catch(() => null);
    const post = (path, body) => postTo(PATH, path, body);
    // Report what an earlier run could not (R1-B6). Only a report the server answered is let go: a refusal (4xx — the
    // order expired or is no longer this account's) ends it; a failure to reach the server keeps it until its TTL (R2-B4).
    const kept = (await chrome.storage.local.get({ [UNREPORTED_KEY]: [] }))[UNREPORTED_KEY];
    const { send, keep } = splitUnreported(kept, email, now);
    const again = [];
    for (const r of send) {
      const rep = await postTo(r.base, `/${r.id}/result`, r.body);
      if (resultNeedsRetry(rep)) again.push(r);
    }
    if (send.length || keep.length !== (Array.isArray(kept) ? kept.length : 0)) {
      await chrome.storage.local.set({ [UNREPORTED_KEY]: [...keep, ...again].slice(-UNREPORTED_MAX) });
    }
    // A result is reported, retried once, then kept for this account's next run.
    const report = async (base, id, body) => {
      let rep = await postTo(base, `/${id}/result`, body);
      if (!rep?.ok) rep = await postTo(base, `/${id}/result`, body);
      if (!resultNeedsRetry(rep)) return;   // reported, or refused for good (expired, not this account's)
      await keepUnreported({ base, id, email, body, at: Date.now() });
    };

    const list = async (path, extra = '') => {
      const resp = await authedFetch(config, `${config.serverUrl}${path}${CAPS}${extra}`, {}, { requireTokenEmail: email }).catch(() => null);
      return resp?.ok ? resp.json().catch(() => null) : null;
    };
    const seenAdmin = async () => now - (await chrome.storage.local.get({ [ADMIN_SEEN_KEY]: 0 }))[ADMIN_SEEN_KEY] <= ADMIN_SEEN_TTL_MS;
    // The slow timer's shared answer serves only when it lists nothing; a tick that ran since read a newer list, and
    // a result just reported above may have put its order back on the list (R1-B1).
    const seatAnswer = idlePart(send.length ? null : poll, email, 'seat_orders', 'orders', lastRun)
      ?? await list(PATH, await seenAdmin() ? INCLUDE_REDUCE : '');
    const rawSeatOrders = seatAnswer?.orders;
    const orders = sanitizeSeatOrders(rawSeatOrders);
    if (orders.length) await noteTeamSeatAdmin(now);
    // The quantity step counts the seats as they are AFTER the seat orders (a seat taken back lowers it): it runs only
    // when this run read the whole seat list and handled every order on it (R1-B7) — an unreadable or full list, or an
    // order left for later or run by another browser, puts the quantity step off to the next run.
    let settledCount = 0;
    for (const order of orders) {
      const exp = Date.parse(order.expires_at);
      if (!Number.isFinite(exp) || Date.now() > exp - EXPIRY_MARGIN_MS) continue;   // too close to expiry: leave it
      if ((await loginProvenTokenEmail()) !== email) break;   // signed out / switched: stop before claiming more
      const claim = await post(`/${order.id}/claim${CAPS}`);
      if (!claim?.ok) continue;                               // not won → nothing written
      // Who claude.ai may be signed in as, read by the server after the claim (R2-B3); missing → nobody → refused. The
      // claim's own mark goes with every result of it: a late report from an earlier claim cannot touch a newer one (R5-B1).
      const { placer, mark } = claimOf(await claim.json().catch(() => null));
      // The sign-in can change while the claim was in flight (R1-B2): no claude.ai write for an account that left.
      // Nothing was written — kept as 「not run」 for this account, so its next run puts the order back (R4-B7).
      if ((await loginProvenTokenEmail()) !== email) { await keepUnreported({ base: PATH, id: order.id, email, body: { ok: false, code: NOT_RUN, claim: mark }, at: Date.now() }); break; }
      // …and again right before the claude.ai PUT itself (deploy-1.59.8 R1-B4): the reads in between take time. The server
      // then confirms by its own clock that the order is still claimed, unexpired and valid (R3 redesign) — a PC that slept
      // past the expiry, or an order an activity report voided mid-run, writes nothing.
      // The workspace it is about to write in goes with the confirm: the server pins it to the order and refuses while a
      // quantity order of that workspace is running (R5-B3).
      const beforeWrite = async (acct, ws) => (await loginProvenTokenEmail()) === email
        && confirmedFor(await post(`/${order.id}/confirm${CAPS}&ws=${encodeURIComponent(ws)}`), acct);
      const outcome = await executeSeatOrder(order, placer, undefined, { beforeWrite });
      const body = { ok: outcome.ok, code: outcome.code, claim: mark, ...(outcome.from ? { from: outcome.from } : {}) };
      // The write already happened (or not) in claude.ai; the report is retried, then kept, so the admin sees it.
      await report(PATH, order.id, body);
      done.push({ id: order.id, ...body });
      settledCount++;
    }
    const seatsSettled = seatListSettled(rawSeatOrders, orders, settledCount);
    // #3800: quantity orders after the seat orders — the counts are read after this run's seat moves. Only an owner has
    // them, so only a browser that recently looked like a Team admin asks (the owner's bill report marks it too).
    const reduceOrders = seatsSettled && await seenAdmin()
      ? sanitizeReduceOrders(reduceListOf(seatAnswer) ?? (await list(REDUCE_PATH))?.orders) : [];
    if (reduceOrders.length) await noteTeamSeatAdmin(now);
    for (const order of reduceOrders) {
      const exp = Date.parse(order.expires_at);
      if (!Number.isFinite(exp) || Date.now() > exp - EXPIRY_MARGIN_MS) continue;
      if ((await loginProvenTokenEmail()) !== email) break;
      const claim = await postTo(REDUCE_PATH, `/${order.id}/claim${CAPS}`);
      if (!claim?.ok) continue;
      const { placer, mark } = claimOf(await claim.json().catch(() => null));
      if ((await loginProvenTokenEmail()) !== email) { await keepUnreported({ base: REDUCE_PATH, id: order.id, email, body: { ok: false, code: NOT_RUN, claim: mark }, at: Date.now() }); break; }
      const beforeWrite = async (acct) => (await loginProvenTokenEmail()) === email
        && confirmedFor(await postTo(REDUCE_PATH, `/${order.id}/confirm${CAPS}`), acct);
      const outcome = await executeReduceOrder(order, placer, undefined, { beforeWrite });
      const body = { ok: outcome.ok, code: outcome.code, claim: mark, ...(outcome.result ? { result: outcome.result } : {}) };
      await report(REDUCE_PATH, order.id, body);
      done.push({ id: order.id, kind: 'quantity', ok: body.ok, code: body.code });
    }
  } catch (e) {
    console.warn('[seat-orders] run failed', e?.message || e);
  }
  return done;
}
