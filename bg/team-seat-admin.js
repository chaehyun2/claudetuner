// claude.ai Team seat administration from the extension (the 「Team 시트 관리」 page, team-seats.html).
//
// Runs as the signed-in claude.ai account through fetchClaudeApi (a claude.ai tab, or the cookie
// fallback) — the same transport every other claude.ai call in the extension uses. The decisions
// (who is an admin, free seats, move order) come from team-seat-core.js, shared with the CLI.
//
// 🔴 Invariants (docs/CLAUDE-TEAM-ADMIN-API.md):
//   - never buys seats: a move into a tier with no purchased seat free is refused before any write;
//   - everything is re-read right before applying (permissions → members → seat counts), and the
//     member tally must equal the server's counts, so the plan never runs on a stale picture;
//   - purchased quantities are re-read after every batch, even a failed one, and any change is reported;
//   - one batch at a time across every extension page (navigator.locks);
//   - only as the account the page showed: every PUT is pinned to it (`expectAccount`, checked in the
//     claude.ai tab right before the write) and only for moves that still match the preview;
//   - a move that takes a seat re-reads the free seats right before its PUT (an earlier move or
//     another admin may have used the last one);
//   - every move re-reads its member right before its PUT and is sent only while the member still holds the
//     seat the plan read (another admin may have changed it mid-batch — deploy-1.59.8 R1-B5);
//   - a caller's `beforeWrite` (e.g. the order executor: the Tuner sign-in that claimed the order is still
//     this browser's) is asked right before every PUT; false → nothing more is sent (deploy-1.59.8 R1-B4).
import { fetchClaudeApi, ERR_GUARD_CHANGED, canonJson } from './api.js';
import { ANTHROPIC_HEADERS } from './constants.js';
import {
  endpoints, adminOrgs, flattenMembers, freeSeats, planSeatChanges, quantitiesChanged,
  assertCountsMatchMembers, extractPermissions, missingPermissions, staleAgainstPreview, REQUIRED_PERMS, NO_SEAT,
  parseSeatAllocations, parseScheduledChanges, planSeatReduction, checkReductionPreview, recheckBeforeWrite, reductionOutcome, isoDay,
  billingKey, countsKey,
} from './team-seat-core.js';

const MEMBERS_PAGE_SIZE = 100;
// Guards the pagination loop against a server that never returns a short page.
const MAX_MEMBER_PAGES = 50;
const APPLY_LOCK = 'ct-team-seat-apply';
const LOG_KEY = 'teamSeatLog';
const LOG_MAX = 200;

const api = (path, options = {}) => fetchClaudeApi(path, { quiet: true, ...options });

// Failures that prove the PUT was not applied: claude.ai refused it (4xx), or the write was stopped
// before it was sent. Anything else (a 5xx, the connection broke, the tab went away) may have
// reached claude.ai — the member is re-read to find out (R2-B4).
const NOT_APPLIED_RE = /^(?:err_auth_failed|err_http|err_rate_limit|err_account_mismatch|err_guard_changed|err_cloudflare|err_session_expired|err_no_cookies|no_free_seat|seat_changed|caller_changed)\b/;

export async function loadAccount() {
  const account = await api(endpoints.account());
  return {
    email: account?.email_address || '',
    uuid: account?.uuid || '',
    orgs: adminOrgs(account),
  };
}

async function loadPermissions(orgUuid) {
  try {
    return extractPermissions(await api(endpoints.bootstrap(orgUuid)));
  } catch {
    return null;   // unreadable → the page says so and claude.ai still enforces every permission
  }
}

// Each member carries `pagePath`, the members page it was read from — the seat write re-reads that page in the claude.ai
// tab right before the PUT (guardMember, #3800 seat-exec R4-B3).
export async function loadMembers(orgUuid) {
  const out = [];
  for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
    const pagePath = endpoints.members(orgUuid, page * MEMBERS_PAGE_SIZE, MEMBERS_PAGE_SIZE);
    const res = await api(pagePath);
    const data = Array.isArray(res?.data) ? res.data : null;
    if (!data) throw new Error('members_v2 answered without a data list');
    out.push(...flattenMembers(data).map((m) => ({ ...m, pagePath })));
    if (data.length < MEMBERS_PAGE_SIZE) return out;
  }
  throw new Error(`more than ${MAX_MEMBER_PAGES * MEMBERS_PAGE_SIZE} members — refusing to work from a partial list`);
}

async function loadFree(orgUuid) {
  const [limits, counts] = await Promise.all([api(endpoints.membersLimit(orgUuid)), api(endpoints.memberCounts(orgUuid))]);
  return freeSeats(limits, counts);
}

async function loadSeats(orgUuid) {
  const [limits, counts, assignable] = await Promise.all([
    api(endpoints.membersLimit(orgUuid)),
    api(endpoints.memberCounts(orgUuid)),
    api(endpoints.assignableTiers(orgUuid)),
  ]);
  return { limits, counts, assignable: assignable?.assignable_seat_tiers || null, free: freeSeats(limits, counts) };
}

// Everything the page shows for one org. Permissions first, members and counts last, so the
// snapshot the user plans against is as fresh as possible (cta R1-B1).
export async function loadOrgState(orgUuid) {
  const permissions = await loadPermissions(orgUuid);
  const members = await loadMembers(orgUuid);
  const seats = await loadSeats(orgUuid);
  let consistent = true;
  try { assertCountsMatchMembers(members, seats.counts); } catch { consistent = false; }
  return { orgUuid, permissions, members, ...seats, consistent };
}

// Preview with the same rules the apply step uses. `state` is from loadOrgState.
export function previewChanges(state, changes) {
  return planSeatChanges({ members: state.members, free: state.free, assignable: state.assignable, changes });
}

async function appendLog(entries) {
  const { [LOG_KEY]: prev = [] } = await chrome.storage.local.get(LOG_KEY);
  const next = [...(Array.isArray(prev) ? prev : []), ...entries].slice(-LOG_MAX);
  await chrome.storage.local.set({ [LOG_KEY]: next });
}

// Only the given claude.ai account's own entries: another account signed in to this browser later
// must not see which orgs and members the first one changed (R1-B6).
export async function readLog(accountUuid) {
  const { [LOG_KEY]: log = [] } = await chrome.storage.local.get(LOG_KEY);
  return Array.isArray(log) && accountUuid ? log.filter((e) => e?.byUuid === accountUuid) : [];
}

/**
 * Apply seat changes in one org. Re-reads everything first and refuses (nothing written) when:
 * claude.ai is signed in as another account than `accountUuid` (the one the page showed), the
 * account is not an admin of the org, lacks iam:member:update, the member list disagrees with the
 * seat counts, any requested move is invalid / would need a seat purchase, or a member's seat or
 * account changed since the preview (`changes` carry {email, tier, uuid, from}).
 * @returns {{ results: Array<{email, from, to, ok, error?}>, quantityChanges: Array, recheckError?: string,
 *             logError?: string, error?: string, refused?: Array }}
 */
export async function applySeatChanges(orgUuid, changes, { accountUuid, beforeWrite } = {}) {
  return navigator.locks.request(APPLY_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('team_seats_busy');
    const account = await loadAccount();
    if (!accountUuid || account.uuid !== accountUuid) throw new Error('team_seats_account_changed');
    const org = account.orgs.find((o) => o.uuid === orgUuid);
    if (!org) throw new Error('team_seats_not_admin');

    const missing = missingPermissions(await loadPermissions(orgUuid), REQUIRED_PERMS['set-seat']);
    if (missing && missing.length) throw new Error(`team_seats_missing_perm:${missing.join(',')}`);

    const members = await loadMembers(orgUuid);
    const seats = await loadSeats(orgUuid);
    assertCountsMatchMembers(members, seats.counts);
    const plan = planSeatChanges({ members, free: seats.free, assignable: seats.assignable, changes });
    if (plan.errors.length) return { results: [], quantityChanges: [], refused: plan.issues };
    const stale = staleAgainstPreview(plan, changes);
    if (stale.length) return { results: [], quantityChanges: [], refused: stale };

    const base = { at: null, by: account.email, byUuid: account.uuid, org: orgUuid, orgName: org.name };
    const results = [];
    let failure = null;
    let logError = null;
    // Per move: a page closed mid-batch keeps what ran. A storage failure is reported, not swallowed (R1-B11).
    const log = async (entries) => { try { await appendLog(entries); } catch (e) { logError = logError || e.message; } };
    for (const mv of plan.moves) {
      const entry = { ...base, at: new Date().toISOString(), email: mv.email, from: mv.from, to: mv.to };
      // Set right before the PUT: a failure before it (a re-read, the free-seat read, beforeWrite) sent nothing — it is
      // never 「outcome unknown」, and the member is not re-read as if it might have been written (deploy-1.59.8 R2-B3).
      let sent = false;
      try {
        if (mv.to !== NO_SEAT && !((await loadFree(orgUuid))[mv.to] > 0)) {
          // Nothing sent for this move: the seat it needs is gone (R1-B7). Never buy one.
          const done = { ...entry, ok: false, error: 'no_free_seat' };
          results.push(done);
          await log([done]);
          failure = 'no_free_seat';
          break;
        }
        // The member as claude.ai has it now: a seat another admin changed since the plan's read is left alone (R1-B5).
        // The LAST claude.ai read before the PUT (#3800 R1-B4): read before the free-seat check, a change made during
        // that check was written over.
        const cur = (await loadMembers(orgUuid)).find((m) => m.uuid === mv.uuid);
        if (!cur || cur.tier !== mv.from || cur.email !== mv.email) {
          const done = { ...entry, ok: false, error: 'seat_changed', now: cur ? cur.tier : null };
          results.push(done);
          await log([done]);
          failure = 'seat_changed';
          break;
        }
        if (beforeWrite && !(await beforeWrite())) {
          // Nothing sent: whoever asked for this batch is no longer the one signed in (R1-B4).
          const done = { ...entry, ok: false, error: 'caller_changed' };
          results.push(done);
          await log([done]);
          failure = 'caller_changed';
          break;
        }
        sent = true;
        const res = await api(endpoints.member(orgUuid, mv.uuid), {
          method: 'PUT',
          body: JSON.stringify({ seat_tier: mv.to }),
          headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS },
          expectAccount: accountUuid,
          // The members are read page by page: a seat changed on an earlier page while a later one was read passed the
          // check above. The claude.ai tab re-reads this member's page right before the PUT (R4-B3).
          guardMember: { path: cur.pagePath, uuid: mv.uuid, tier: mv.from, none: NO_SEAT },
        });
        const ok = res?.seat_tier === mv.to;
        const done = { ...entry, ok, got: res?.seat_tier ?? null };
        results.push(done);
        await log([done]);
        if (!ok) { failure = `server answered seat_tier=${res?.seat_tier ?? 'none'} for ${mv.email}`; break; }
      } catch (e) {
        const done = { ...entry, ok: false, error: e.message };
        if (!sent) {
          // Nothing was sent for this move; stop the batch here (the rest was planned on a picture we could not re-check).
          done.applied = false;
          results.push(done);
          await log([done]);
          failure = e.message;
          break;
        }
        if (!NOT_APPLIED_RE.test(e.message)) {
          // Unknown outcome: read the member back. `applied` true/false = confirmed, null = still unknown.
          try {
            const now = (await loadMembers(orgUuid)).find((m) => m.uuid === mv.uuid);
            done.applied = now ? now.tier === mv.to : null;
          } catch { done.applied = null; }
        }
        if (done.applied === true) {
          // Read back as applied: the write went through, only its answer was lost.
          done.ok = true;
          results.push(done);
          await log([done]);
          continue;
        }
        results.push(done);
        await log([done]);
        failure = e.message;
        break;
      }
    }
    // Re-read purchased quantities even after a failure: an earlier move may have changed billing.
    let quantityChanges = [];
    let recheckError = null;
    try {
      const after = await api(endpoints.membersLimit(orgUuid));
      quantityChanges = quantitiesChanged(seats.limits, after);
    } catch (e) {
      recheckError = e.message;
    }
    const alerts = [];
    if (quantityChanges.length) alerts.push({ ...base, at: new Date().toISOString(), alert: 'quantity_changed', quantityChanges });
    if (recheckError) alerts.push({ ...base, at: new Date().toISOString(), alert: 'recheck_failed', error: recheckError });
    if (alerts.length) await log(alerts);
    return { results, quantityChanges, recheckError, logError, error: failure };
  });
}

// ---------- purchased seat quantity: lower or restore, never buy (owner, billing:account:update) ----------
// 🔴 Money: the same claude.ai write buys and lowers. This path sets the next renewal's quantity: lower than scheduled,
// or back up to what is bought now (undoing a scheduled reduction) — never above what is bought — and writes only when
// claude.ai's own price preview shows nothing charged now and no item going up (team-seat-core.js).

const JSON_POST = { method: 'POST', headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS } };

// `guards` = the three reads as answered, for the write's guardGets: the claude.ai tab reads them again right before the
// POST and sends nothing if any answer changed.
export async function loadBilling(orgUuid) {
  const paths = [endpoints.seatAllocations(orgUuid), endpoints.scheduledSeatChanges(orgUuid), endpoints.memberCounts(orgUuid)];
  const [alloc, sched, counts] = await Promise.all(paths.map((p) => api(p)));
  return {
    allocations: parseSeatAllocations(alloc), scheduled: parseScheduledChanges(sched), counts,
    // The schedule last: it is read closest to the POST (R5-B1 follow-up).
    guards: [[paths[0], alloc], [paths[2], counts], [paths[1], sched]].map(([path, raw]) => ({ path, expect: canonJson(raw) })),
  };
}

// Monthly totals at the next renewal from a preview's charge lines: before this change = the plan's base (the quantity
// already scheduled, else bought now), after = the preview's quantity. Measured from the base so an earlier scheduled
// reduction is not counted as this change's saving.
function monthly(preview, plan) {
  const items = preview?.future_recurring_charges?.charge_items;
  // A line without a readable price makes the totals unknown, never $0 (R2-B3).
  if (!Array.isArray(items) || !items.every((i) => Number.isFinite(i?.cost_per_seat))) return { now: null, after: null };
  const sum = (f) => items.reduce((s, i) => s + i.cost_per_seat * f(i), 0);
  return { now: sum((i) => plan.base[i.item_type] ?? NaN), after: sum((i) => i.quantity) };
}

// Plan + claude.ai's price preview (no change, no charge). `want` = {seatTier: target}.
// @returns {{ billing, plan, preview?, problems: string[], money? }}
export async function previewReduction(orgUuid, want, { accountUuid } = {}) {
  // Priced as the account the page shows, so a quote seen under another login is never applied (R5-B5).
  if (accountUuid && (await loadAccount()).uuid !== accountUuid) throw new Error('team_seats_account_changed');
  const b = await loadBilling(orgUuid);
  const plan = planSeatReduction({ ...b, want });
  if (plan.errors.length || !plan.changes.length) return { billing: b, plan, problems: [] };
  const preview = await api(endpoints.previewSeatPurchase(orgUuid), {
    ...JSON_POST, body: JSON.stringify({ item_allocations: plan.itemAllocations }), ...(accountUuid ? { expectAccount: accountUuid } : {}),
  });
  return {
    billing: b, plan, preview, problems: checkReductionPreview(preview, plan),
    money: { chargedNow: preview?.total_in_minor_units, ...monthly(preview, plan), from: preview?.future_recurring_charges?.effective_date || null },
  };
}

const sameAllocations = (a, b) => {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

// What the user saw and confirmed: the quote the page keeps, built from a previewReduction result.
export function quoteOf(want, r) {
  return {
    want, itemAllocations: r.plan.itemAllocations, effective: r.money.from,
    billingKey: billingKey(r.billing), countsKey: countsKey(r.billing.counts),
    monthlyNow: r.money.now, monthlyAfter: r.money.after, chargedNow: r.money.chargedNow,
    subtotalAfter: r.preview?.future_recurring_charges?.subtotal_in_minor_units,
  };
}

// The fresh preview inside the lock must be the very quote the user confirmed: same seats, same base and counts (another
// admin's cancel or a new invite, R5-B2·B4), same date (R2-B2) and the same money (R5-B3). [] = same.
function quoteDrift(quote, r) {
  const d = [];
  if (!sameAllocations(r.plan.itemAllocations, quote.itemAllocations)) d.push('seats');
  if (billingKey(r.billing) !== quote.billingKey || countsKey(r.billing.counts) !== quote.countsKey) d.push('base');
  if (!isoDay(quote.effective) || r.money?.from !== quote.effective) d.push('date');
  for (const [k, v] of [['now', quote.monthlyNow], ['after', quote.monthlyAfter], ['chargedNow', quote.chargedNow]]) {
    if (!Number.isFinite(v) || r.money?.[k] !== v) d.push('price');
  }
  // The server's own renewal total too, not only our sum of its lines (R5 follow-up).
  const sub = r.preview?.future_recurring_charges?.subtotal_in_minor_units;
  if (!Number.isFinite(quote.subtotalAfter) || sub !== quote.subtotalAfter) d.push('price');
  return d;
}

/**
 * Schedule a seat reduction. Re-reads everything under the page-wide lock and writes only when: the signed-in
 * claude.ai account is still `accountUuid`, it is an admin of the org with billing:account:update, and a fresh plan +
 * claude.ai price preview is a pure reduction identical to `quote` (quoteOf: seats, base, counts, date, money). The last
 * reads are repeated in the claude.ai tab right before the POST (guardGets), and the schedule is read back afterwards.
 * 🔴 claude.ai has no compare-and-set: what remains is the gap of one request between the tab's guarded read and the
 * POST itself.
 * @returns {{ ok: boolean, refused?: string[], error?: string, problems?: string[], scheduled?: object, logError?: string }}
 */
export async function applyReduction(orgUuid, quote, { accountUuid, beforeWrite } = {}) {
  return navigator.locks.request(APPLY_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('team_seats_busy');
    const account = await loadAccount();
    if (!accountUuid || account.uuid !== accountUuid) throw new Error('team_seats_account_changed');
    const org = account.orgs.find((o) => o.uuid === orgUuid);
    if (!org) throw new Error('team_seats_not_admin');
    const missing = missingPermissions(await loadPermissions(orgUuid), REQUIRED_PERMS.reduce);
    // Unreadable permissions are not a pass here: this write moves money.
    if (!missing || missing.length) throw new Error(`team_seats_missing_perm:${(missing || REQUIRED_PERMS.reduce).join(',')}`);

    const before = await previewReduction(orgUuid, quote.want, { accountUuid });
    if (before.plan.errors.length) return { ok: false, refused: before.plan.errors };
    if (!before.plan.changes.length) return { ok: false, refused: ['nothing to lower'] };
    if (before.problems.length) return { ok: false, refused: before.problems };
    if (quoteDrift(quote, before).length) return { ok: false, refused: ['changed_since_preview'] };

    const base = { by: account.email, byUuid: account.uuid, org: orgUuid, orgName: org.name };
    let logError = null;
    const log = async (entry) => { try { await appendLog([{ ...base, at: new Date().toISOString(), ...entry }]); } catch (e) { logError = logError || e.message; } };
    await log({ reduce: 'attempt', itemAllocations: before.plan.itemAllocations, fromQty: before.plan.base });
    // Last read here, then the claude.ai tab reads the same three again right before the POST (guardGets: after the
    // account check, no round trip in between) and sends nothing if any changed (R1-B1, R5-B1).
    const fresh = await loadBilling(orgUuid);
    if (recheckBeforeWrite({ plan: before.plan, before: before.billing, fresh, want: quote.want }).length) {
      await log({ reduce: 'refused', ok: false, error: 'changed_since_preview' });
      return { ok: false, refused: ['changed_since_preview'], logError };
    }
    // The caller's own last word (the order executor: the Tuner sign-in that claimed the order is still this browser's).
    if (beforeWrite && !(await beforeWrite())) {
      await log({ reduce: 'refused', ok: false, error: 'caller_changed' });
      return { ok: false, refused: ['caller_changed'], logError };
    }
    let failure = null;
    try {
      await api(endpoints.purchaseSeats(orgUuid), {
        ...JSON_POST, body: JSON.stringify({ item_allocations: before.plan.itemAllocations }), expectAccount: accountUuid,
        guardGets: fresh.guards,
      });
    } catch (e) {
      failure = e;
    }
    if (failure?.message === ERR_GUARD_CHANGED) {
      // Nothing was sent: seats, the schedule or invites changed in the last moment.
      await log({ reduce: 'refused', ok: false, error: 'changed_since_preview' });
      return { ok: false, refused: ['changed_since_preview'], logError };
    }
    // Read back whatever the write answered: an error after claude.ai applied it must not hide the change.
    let after;
    try {
      after = await loadBilling(orgUuid);
    } catch (e) {
      await log({ alert: 'reduce_recheck_failed', error: e.message });
      return { ok: false, unknown: true, error: `recheck_failed:${e.message}${failure ? ` (write: ${failure.message})` : ''}`, logError };
    }
    // Only a refusal proven by its code counts as "nothing changed"; a timeout or 5xx may still land (R1-B7).
    const refusedForSure = Boolean(failure && NOT_APPLIED_RE.test(failure.message));
    const { outcome, problems } = reductionOutcome({ plan: before.plan, before: fresh, after, refusedForSure, effective: quote.effective });
    if (outcome === 'done') {
      await log({ reduce: 'done', ok: true, itemAllocations: before.plan.itemAllocations, effective: after.scheduled.effectiveDate });
      return { ok: true, scheduled: after.scheduled, writeError: failure?.message ?? null, logError };
    }
    if (outcome === 'refused') {
      await log({ reduce: 'refused', ok: false, error: failure.message });
      return { ok: false, error: failure.message, logError };
    }
    await log({ alert: 'reduce_unverified', problems });
    return { ok: false, unknown: true, error: failure?.message ?? null, problems, logError };
  });
}

export { NO_SEAT };
