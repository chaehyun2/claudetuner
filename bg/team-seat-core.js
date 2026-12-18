// Pure helpers for claude.ai Team seat administration — shared by the extension's 「Team 시트 관리」
// page (ui/team-seats-page.js via bg/team-seat-admin.js) and the CLI (scripts/claude-team-admin/cta.mjs,
// which re-exports this file). No I/O here so it can be unit-tested.
// Endpoint shapes were captured from claude.ai's own admin UI (2026-12-18) — see
// docs/CLAUDE-TEAM-ADMIN-API.md for which ones were exercised live and which are bundle-derived.

import { CLAUDE_ORGS_PATH } from '../vendor-ai/sites.js';

export const TIER_ALIASES = Object.freeze({
  standard: 'team_standard',
  std: 'team_standard',
  team_standard: 'team_standard',
  premium: 'team_tier_1',
  prem: 'team_tier_1',
  team_tier_1: 'team_tier_1',
  none: 'unassigned',
  unassigned: 'unassigned',
});

export const TIER_LABELS = Object.freeze({
  team_standard: 'Standard',
  team_tier_1: 'Premium',
  unassigned: 'No seat',
});

// The tier a member holds when they have no paid seat. Moving INTO it never needs a purchased seat.
export const NO_SEAT = 'unassigned';

// Roles that may manage members in claude.ai (the members page is shown to these).
export const ADMIN_ROLES = Object.freeze(['primary_owner', 'owner', 'admin', 'membership_admin']);

export const orgPath = (orgUuid) => `${CLAUDE_ORGS_PATH}/${orgUuid}`;

export const endpoints = Object.freeze({
  account: () => '/api/account',
  members: (org, offset = 0, limit = 100) => `${orgPath(org)}/members_v2?offset=${offset}&limit=${limit}&types%5B%5D=member`,
  memberCounts: (org) => `${orgPath(org)}/members/counts`,
  membersLimit: (org) => `${orgPath(org)}/members_limit`,
  assignableTiers: (org) => `${orgPath(org)}/members/assignable_seat_tiers`,
  member: (org, accountUuid) => `${orgPath(org)}/members/${accountUuid}`,
  seatUpgradeRequests: (org) => `${orgPath(org)}/admin_requests/seat_upgrade`,
  joinRequests: (org) => `${orgPath(org)}/admin_requests/join_org`,
  scheduledSeatChanges: (org) => `${orgPath(org)}/subscription/scheduled_seat_tier_changes`,
  // Purchased seat quantities (owner / billing). Bundle-derived from claude.ai's 「Manage seats」 dialog and the
  // preview exercised live 2026-12-18; see docs/CLAUDE-TEAM-ADMIN-API.md 「좌석 수량 줄이기」.
  seatAllocations: (org) => `${orgPath(org)}/purchasable_seat_allocations`,
  previewSeatPurchase: (org) => `${orgPath(org)}/subscription/preview_seat_purchase`,
  purchaseSeats: (org) => `${orgPath(org)}/subscription/purchase_seats`,
  // Status, billing interval, next charge date, pending purchase (owner; read live 2026-12-18).
  subscriptionDetails: (org) => `${orgPath(org)}/subscription_details`,
  // The app's own boot call; `current_user_access.organization_permissions` is the caller's
  // effective permission list in that org (the only one readable without iam:role:get).
  bootstrap: (org) => `/edge-api/bootstrap/${org}/app_start?statsig_hashing_algorithm=djb2&growthbook_format=sdk`,
});

// An alias (standard/premium/none) or, when the org's assignable list is given, any tier id in it
// (nonprofit / labs orgs use their own ids, e.g. team_labs_premium).
export function normalizeTier(input, assignable = null) {
  const key = String(input || '').trim().toLowerCase();
  if (assignable && assignable.includes(key)) return key;
  return TIER_ALIASES[key] || null;
}

export function tierLabel(tier) {
  return TIER_LABELS[tier] || tier;
}

// Team/Enterprise orgs carry the `raven` capability; personal (Pro/Max) and API-only orgs do not,
// and they have no seats to manage.
export const SEAT_ORG_CAPABILITY = 'raven';

// Admin orgs with seats, from /api/account. `memberships[].organization` carries name/uuid/capabilities.
export function adminOrgs(account) {
  return (account?.memberships || [])
    .filter((m) => ADMIN_ROLES.includes(m.role) && (m.organization?.capabilities || []).includes(SEAT_ORG_CAPABILITY))
    .map((m) => ({ uuid: m.organization.uuid, name: m.organization.name, role: m.role, mySeat: m.seat_tier ?? null }));
}

// Resolve --org by exact uuid or case-insensitive exact name only. No substring matching: a name
// typed for an org we do not administer must never resolve to a different org we do. Two admin orgs
// with the same name are ambiguous — use the uuid. `allOrgs` = every org the account belongs to
// ({uuid, name}), so a same-named org we do NOT administer also makes the name ambiguous.
export function pickOrg(orgs, query, allOrgs = orgs) {
  const list = () => orgs.map((o) => `${o.name} (${o.uuid})`).join(', ') || 'none';
  if (query === undefined || query === null) {
    if (orgs.length === 1) return orgs[0];
    throw new Error(`--org is required (admin of: ${list()})`);
  }
  if (!String(query).trim()) throw new Error('--org is empty');
  const byUuid = orgs.find((o) => o.uuid === query);
  if (byUuid) return byUuid;
  const q = String(query).trim().toLowerCase();
  const sameName = (o) => String(o.name || '').trim().toLowerCase() === q;
  const everyNamed = [...new Map([...allOrgs, ...orgs].filter(sameName).map((o) => [o.uuid, o])).values()];
  if (everyNamed.length > 1) throw new Error(`--org "${query}" names ${everyNamed.length} orgs — pass the uuid: ${everyNamed.map((o) => o.uuid).join(', ')}`);
  const named = orgs.find(sameName);
  if (named) return named;
  throw new Error(`not an admin of an org named "${query}" (admin of: ${list()})`);
}

// members_v2 rows → flat records.
export function flattenMembers(rows) {
  return (rows || [])
    .filter((r) => r?.type === 'member' && r.member?.account)
    .map(({ member: m }) => ({
      uuid: m.account.uuid,
      email: String(m.account.email_address || '').toLowerCase(),
      name: m.account.full_name || '',
      role: m.role,
      tier: m.seat_tier || NO_SEAT,
    }));
}

const isCountMap = (o) => o && typeof o === 'object' && !Array.isArray(o)
  && Object.values(o).every((v) => Number.isInteger(v) && v >= 0);

// Free seats per tier = purchased − in use − pending invites (an invite holds its seat). Tiers with unlimited seats are
// reported as Infinity. A malformed response throws: guessing "0 used" would report every bought seat as free.
// `caps` = {seatTier: quantity kept at the next renewal} (scheduledSeatCaps): a tier with a scheduled reduction counts
// only up to that quantity — a seat that is gone at the renewal is not free (#3825). claude.ai takes a move into it (the
// schedule stays as it is) and the renewal then has more people than seats.
export function freeSeats(limits, counts, caps = null) {
  const bought = limits?.seat_tier_quantities;
  const used = counts?.by_seat_tier;
  const invites = counts?.pending_invites_by_seat_tier;
  if (!isCountMap(bought)) throw new Error('members_limit.seat_tier_quantities is missing or malformed — refusing to guess free seats');
  if (!isCountMap(used)) throw new Error('members/counts.by_seat_tier is missing or malformed — refusing to guess free seats');
  // Missing is unknown, not "no invites" (#3825 R1-B3). A read-only view that must still show seats uses freeSeatsForView.
  if (!isCountMap(invites)) throw new Error('members/counts.pending_invites_by_seat_tier is missing or malformed — refusing to guess free seats');
  if (caps != null && !isCountMap(caps)) throw new Error('scheduled seat caps are malformed — refusing to guess free seats');
  const unlimited = new Set(limits?.tiers_with_unlimited_seats || []);
  const out = {};
  const capped = caps && Object.keys(caps).length > 0;
  for (const tier of new Set([...Object.keys(bought), ...Object.keys(used), ...unlimited])) {
    if (tier === NO_SEAT) continue;
    // With a schedule, a bought tier it gives no quantity is unknown at the renewal, not uncut (R4-B3): NaN — never > 0,
    // so no move goes INTO it, while a move out of it (taking a seat back) still plans (R5-B1).
    if (capped && !(tier in caps) && !unlimited.has(tier) && (bought[tier] || 0) > 0) { out[tier] = NaN; continue; }
    const keep = caps && tier in caps ? Math.min(bought[tier] || 0, caps[tier]) : (bought[tier] || 0);
    out[tier] = unlimited.has(tier) ? Infinity : keep - (used[tier] || 0) - (invites[tier] || 0);
  }
  return out;
}

// For DISPLAY only (a seat table, a status line): a missing invite tally shows as none, so the page still opens. Never plan
// a write with it — every write plans with freeSeats, which refuses (#3825 R2-B2·R3-B1).
export function freeSeatsForView(limits, counts, caps = null) {
  const c = { ...counts, pending_invites_by_seat_tier: counts?.pending_invites_by_seat_tier ?? {} };
  const free = freeSeats(limits, c, caps);
  // A tier the schedule gives no quantity shows its bought-now count, not NaN.
  const now = freeSeats(limits, c);
  for (const t of Object.keys(free)) if (Number.isNaN(free[t])) free[t] = now[t];
  return free;
}

// #3825: parsed allocations + parsed schedule → {seatTier: quantity at the next renewal} for every tier a schedule names
// ({} = nothing scheduled). For freeSeats' `caps`. A schedule that does not give every seat item a quantity is unreadable,
// not "no reduction" — it throws (as planSeatReduction refuses it, #3825 R1-B2).
export function scheduledSeatCaps(allocations, scheduled) {
  const out = {};
  if (!scheduled) return out;
  // An item the schedule names that the allocations do not list is a cap we could not place (R4-B3).
  const unknown = Object.keys(scheduled.future || {}).filter((k) => !(allocations || []).some((a) => a.itemType === k));
  if (unknown.length) throw new Error(`the scheduled seat change names items this org does not list (${unknown.join(', ')}) — refusing to guess free seats`);
  for (const a of allocations || []) {
    const q = scheduled.future?.[a.itemType];
    if (!isQty(q)) throw new Error(`the scheduled seat change gives ${a.itemType} no quantity — refusing to guess free seats`);
    out[a.seatTier] = q;
  }
  return out;
}

// planSeatChanges with the scheduled caps (#3825). A move that only fails because of the cap — it would fit in the seats
// bought now — is refused as `scheduled_reduction`, not `no_free_seat`: there is a seat today, but it is gone at the
// renewal. `caps` null = the schedule was not read (an admin without billing:plan:get): the plan is the bought-now one.
export function planSeatChangesScheduled({ members, limits, counts, caps, assignable, changes }) {
  const plan = planSeatChanges({ members, free: freeSeats(limits, counts, caps), assignable, changes });
  if (!caps || !plan.issues.some((i) => i.code === 'no_free_seat')) return plan;
  const fitsNow = new Set(planSeatChanges({ members, free: freeSeats(limits, counts), assignable, changes }).moves.map((m) => m.email));
  // Only a tier the schedule actually cuts below what is bought is 「taken away at the renewal」 (R1-B5).
  const bought = limits?.seat_tier_quantities || {};
  const cut = (tier) => tier in caps && caps[tier] < (bought[tier] || 0);
  plan.issues.forEach((i, k) => {
    if (i.code !== 'no_free_seat' || !fitsNow.has(i.email) || !cut(i.tier)) return;
    plan.issues[k] = { ...i, code: 'scheduled_reduction' };
    plan.errors[k] = `${i.email}: the ${tierLabel(i.tier)} seat free now is cut by the scheduled reduction at the next renewal — not moved`;
  });
  return plan;
}

// The member list and the seat counts are separate requests; if someone changed a seat in between,
// free-seat math would be off. Every tier's member tally must equal the server's count.
export function assertCountsMatchMembers(members, counts) {
  const tally = {};
  for (const m of members) tally[m.tier] = (tally[m.tier] || 0) + 1;
  const used = counts?.by_seat_tier || {};
  const diff = [...new Set([...Object.keys(tally), ...Object.keys(used)])]
    .filter((t) => (tally[t] || 0) !== (used[t] || 0))
    .map((t) => `${t}: listed ${tally[t] || 0} vs counted ${used[t] || 0}`);
  if (diff.length) throw new Error(`member list and seat counts disagree (seats changed while reading?) — ${diff.join('; ')}. Nothing was changed; try again.`);
}

// Order class: moves to "no seat" only free a seat; seat→seat moves free one and take one; moves
// from "no seat" only take one. Freeing first and taking last never makes a feasible batch fail.
function moveClass(mv) {
  if (mv.to === NO_SEAT) return 0;
  if (mv.from !== NO_SEAT) return 1;
  return 2;
}

// Turn requested {email, tier} changes into an ordered list of moves that never needs a seat the
// org has not already bought. Moves that free a seat run first, so a premium→standard plus a
// standard→premium pair works when both tiers are full only if some other move frees a seat;
// a pure swap with no free seat is refused (claude.ai would offer a purchase, which we never do).
export function planSeatChanges({ members, free, assignable, changes }) {
  const byEmail = new Map(members.map((m) => [m.email, m]));
  const errors = [];
  // Same problems as `errors`, as {code, email, tier} for a translated UI (the CLI prints `errors`).
  const issues = [];
  const fail = (code, email, tier, text) => { issues.push({ code, email, tier }); errors.push(text); };
  const noops = [];
  const pending = [];
  const seen = new Set();
  for (const c of changes) {
    const email = String(c.email || '').trim().toLowerCase();
    const tier = normalizeTier(c.tier, assignable);
    if (!email) { fail('no_email', '', c.tier ?? '', `row with tier "${c.tier ?? ''}" has no email`); continue; }
    if (seen.has(email)) { fail('duplicate', email, c.tier, `${email}: listed more than once`); continue; }
    seen.add(email);
    if (!tier) { fail('unknown_tier', email, c.tier, `${email}: unknown seat tier "${c.tier}" (use standard | premium | none)`); continue; }
    if (assignable && !assignable.includes(tier)) { fail('not_assignable', email, tier, `${email}: tier ${tier} is not assignable in this org (${assignable.join(', ')})`); continue; }
    const m = byEmail.get(email);
    if (!m) { fail('not_member', email, tier, `${email}: not a member of this org`); continue; }
    if (m.tier === tier) { noops.push({ ...m, to: tier }); continue; }
    pending.push({ ...m, from: m.tier, to: tier });
  }

  const sim = { ...free };
  const ordered = [];
  pending.sort((a, b) => moveClass(a) - moveClass(b));
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = 0; i < pending.length; i++) {
      const mv = pending[i];
      const needs = mv.to !== NO_SEAT;
      if (needs && !((sim[mv.to] ?? 0) > 0)) continue;
      if (needs) sim[mv.to] -= 1;
      if (mv.from !== NO_SEAT) sim[mv.from] = (sim[mv.from] ?? 0) + 1;
      ordered.push(mv);
      pending.splice(i, 1);
      progress = true;
      break;
    }
  }
  for (const mv of pending) {
    fail('no_free_seat', mv.email, mv.to, `${mv.email}: no free ${tierLabel(mv.to)} seat (would need a seat purchase — buy seats in claude.ai first)`);
  }
  return { moves: ordered, noops, errors, issues, freeAfter: sim };
}

// A change made from a reviewed preview carries what the admin saw: the member's account uuid and
// seat then ({email, tier, uuid, from}). Right before writing, a fresh plan must still match it —
// otherwise the write would hit a seat (or an account) nobody looked at. Returns issues
// ({code: 'changed', email, tier: fresh seat}); a change without `uuid` and `from` is itself stale.
export function staleAgainstPreview(plan, changes) {
  const seen = new Map(changes.map((c) => [String(c.email || '').trim().toLowerCase(), c]));
  const issues = [];
  for (const mv of plan.moves) {
    const c = seen.get(mv.email);
    if (!c || !c.uuid || !c.from || c.uuid !== mv.uuid || c.from !== mv.from) issues.push({ code: 'changed', email: mv.email, tier: mv.from });
  }
  // A previewed change is a move (from ≠ to). If it is now a no-op, the member's seat changed
  // since the preview — the rest of the batch was planned around a picture that no longer holds.
  for (const n of plan.noops) {
    const c = seen.get(n.email);
    if (c && (c.uuid !== n.uuid || c.from !== n.tier)) issues.push({ code: 'changed', email: n.email, tier: n.tier });
  }
  return issues;
}

// "email,tier" lines (header optional, # comments allowed) → changes.
export function parsePlanCsv(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [email, tier] = line.split(/[,\t]/).map((s) => (s || '').trim());
    if (/^e-?mail$/i.test(email)) continue;
    out.push({ email, tier });
  }
  return out;
}

// Purchased quantities must not move when we only reassign seats; any change means billing changed.
export function quantitiesChanged(before, after) {
  const a = before?.seat_tier_quantities || {};
  const b = after?.seat_tier_quantities || {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => (a[k] || 0) !== (b[k] || 0)).map((k) => ({ tier: k, before: a[k] || 0, after: b[k] || 0 }));
}

// ---------- purchased seat quantities: lower or restore (buying is its own path below, #3844) ----------
// claude.ai has one write for purchased quantities, `POST subscription/purchase_seats {item_allocations}`, where
// item_allocations is the TARGET quantity of every seat item (not a delta). It both buys and reduces: a number above what
// is bought now charges now (prorated), a lower one is scheduled for the next renewal. We never buy: a target may go
// below the scheduled quantity (lower) or back up to what is bought now (undo a scheduled reduction, $0 — live
// 2026-12-18), never above what is bought, and the server's own price preview must show nothing charged.

// How claude.ai applies a reduction we understand. Anything else (e.g. an immediate reduction with a credit) is refused.
export const REDUCTION_BEHAVIOR = 'scheduled_at_period_end';
// The preview's line for a lowered item must take effect at the next renewal, never now.
export const REDUCTION_EFFECTIVE = 'next_renewal';

const isQty = (v) => Number.isInteger(v) && v >= 0;

// A restore (target above the scheduled quantity) is refused this close to the renewal: if the renewal lands between the
// last guarded read and the POST, what is bought drops to the schedule and the same target BUYS the difference (R1-B1).
export const RESTORE_MIN_LEAD_MS = 24 * 60 * 60 * 1000;
// The renewal instant a restore is timed against: a full timestamp with hour 00–23 and an explicit zone, as claude.ai
// sends it ("2027-01-05T09:45:31Z") — no T24:00, no zone-less local time (R2-B2).
const STRICT_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

// purchasable_seat_allocations → [{itemType, seatTier, current, min, reductionBehavior, salesManaged}]. Throws on an
// unexpected shape: a wrong reading here could undo a scheduled reduction or keep a seat nobody wanted.
export function parseSeatAllocations(raw) {
  const list = raw?.allocations;
  if (!Array.isArray(list) || !list.length) throw new Error('purchasable_seat_allocations is missing or empty — refusing to plan');
  const out = list.map((a) => {
    if (typeof a?.item_type !== 'string' || typeof a?.seat_tier !== 'string' || !isQty(a?.current_quantity)) {
      throw new Error('purchasable_seat_allocations has an item without item_type / seat_tier / current_quantity — refusing to plan');
    }
    // An unreadable minimum or sales flag is unknown, not "0" / "not managed" (#3789).
    if (!isQty(a.min_quantity) || typeof a.sales_managed !== 'boolean') {
      throw new Error(`purchasable_seat_allocations: ${a.item_type} has no readable min_quantity / sales_managed — refusing to plan`);
    }
    // max_quantity: null = no per-item cap (live 2026-12-18); anything else that is not a count is unreadable (#3844).
    if (a.max_quantity != null && !isQty(a.max_quantity)) {
      throw new Error(`purchasable_seat_allocations: ${a.item_type} has an unreadable max_quantity — refusing to plan`);
    }
    return {
      itemType: a.item_type, seatTier: a.seat_tier, current: a.current_quantity,
      min: a.min_quantity, max: a.max_quantity ?? null, reductionBehavior: a.reduction_behavior ?? null, salesManaged: a.sales_managed,
    };
  });
  if (new Set(out.map((a) => a.itemType)).size !== out.length || new Set(out.map((a) => a.seatTier)).size !== out.length) {
    throw new Error('purchasable_seat_allocations lists an item or seat tier twice — refusing to plan');
  }
  return out;
}

// scheduled_seat_tier_changes → null (nothing scheduled) or {effectiveDate, future: {itemType: qty}, plain}.
// `plain` = only quantities are scheduled; a schedule that also picks members or moves them is something we would
// rewrite blindly, so the plan refuses it.
export function parseScheduledChanges(raw) {
  if (!raw || typeof raw !== 'object' || !('scheduled_changes' in raw)) throw new Error('scheduled_seat_tier_changes has an unexpected shape — refusing to plan');
  const s = raw.scheduled_changes;
  if (s === null) return null;
  const future = s?.future_allocations;
  if (!future || typeof future !== 'object' || Array.isArray(future) || !Object.values(future).every(isQty)) throw new Error('scheduled seat change without readable future_allocations — refusing to plan');
  const picked = s.picked_member_account_uuids;
  const moving = s.members_moving;
  return {
    effectiveDate: s.effective_date ?? null, future: { ...future },
    plain: (picked == null || (Array.isArray(picked) && !picked.length)) && (moving == null || (Array.isArray(moving) && !moving.length)),
  };
}

// Plan the next renewal's quantities. `want` = {seatTier: target} (e.g. {team_standard: 14}). The base is the quantity
// already scheduled for the next renewal when there is one, else what is bought now — an item not named keeps it, so an
// earlier scheduled reduction is never undone by accident. A named item may go lower, or back up as far as what is bought
// now (undoing that item's scheduled reduction); above what is bought would buy seats and is refused. Every item is sent
// (item_allocations is the whole target), unchanged ones at their base.
// `counts` = members/counts: a target below seats in use plus pending invites is refused (claude.ai would refuse too).
export function planSeatReduction({ allocations, scheduled, counts, want, now = Date.now() }) {
  const issues = [];
  const errors = [];
  const fail = (code, seatTier, text) => { issues.push({ code, seatTier }); errors.push(text); };
  const used = counts?.by_seat_tier;
  const invites = counts?.pending_invites_by_seat_tier;
  if (!isCountMap(used) || !isCountMap(invites)) throw new Error('members/counts is missing or malformed — refusing to plan');
  if (scheduled && !scheduled.plain) fail('scheduled_complex', '', 'a scheduled seat change that also picks or moves members is pending — change it in claude.ai');
  if (scheduled) {
    const unknown = Object.keys(scheduled.future).filter((k) => !allocations.some((a) => a.itemType === k));
    if (unknown.length) fail('scheduled_unknown_item', '', `the scheduled change names seat items this org does not list (${unknown.join(', ')}) — change it in claude.ai`);
    // A schedule that leaves an item out cannot be kept: we would fill it with what is bought now (#3789).
    const missing = allocations.filter((a) => !(a.itemType in scheduled.future)).map((a) => a.itemType);
    if (missing.length) fail('scheduled_incomplete', '', `the scheduled change does not list every seat item (${missing.join(', ')}) — change it in claude.ai`);
  }
  const base = Object.fromEntries(allocations.map((a) => [a.itemType, scheduled?.future[a.itemType] ?? a.current]));
  const target = { ...base };
  const changes = [];
  const seenTiers = new Set();
  for (const [rawTier, rawQty] of Object.entries(want || {})) {
    const tier = normalizeTier(rawTier, allocations.map((a) => a.seatTier));
    const a = tier && allocations.find((x) => x.seatTier === tier);
    if (!a) { fail('unknown_tier', String(rawTier), `${rawTier}: not a seat type this org buys (${allocations.map((x) => tierLabel(x.seatTier)).join(', ')})`); continue; }
    if (seenTiers.has(tier)) { fail('duplicate', tier, `${tierLabel(tier)}: given more than once`); continue; }
    seenTiers.add(tier);
    const qty = typeof rawQty === 'string' && /^\d+$/.test(rawQty.trim()) ? Number(rawQty) : rawQty;
    if (!isQty(qty)) { fail('bad_quantity', tier, `${tierLabel(tier)}: "${rawQty}" is not a whole number of seats`); continue; }
    if (a.salesManaged) { fail('sales_managed', tier, `${tierLabel(tier)}: managed by Anthropic sales — change it through them`); continue; }
    if (a.reductionBehavior !== REDUCTION_BEHAVIOR) { fail('unknown_reduction', tier, `${tierLabel(tier)}: claude.ai reduces it as "${a.reductionBehavior}", not at the next renewal — refusing`); continue; }
    const from = base[a.itemType];
    if (qty > a.current) { fail('increase_refused', tier, `${tierLabel(tier)}: ${qty} is more than the ${a.current} bought now — this tool never buys seats (buy them in claude.ai)`); continue; }
    if (qty === from) continue;
    const held = (used[tier] || 0) + (invites[tier] || 0);
    if (qty < held) { fail('below_in_use', tier, `${tierLabel(tier)}: ${qty} is fewer than the ${held} in use (members + pending invites) — free seats first`); continue; }
    if (qty < a.min) { fail('below_minimum', tier, `${tierLabel(tier)}: the plan's minimum is ${a.min}`); continue; }
    target[a.itemType] = qty;
    changes.push({ itemType: a.itemType, seatTier: tier, current: a.current, base: from, target: qty });
  }
  const current = Object.fromEntries(allocations.map((a) => [a.itemType, a.current]));
  // Nothing may leave above what is bought now — not even an item sent at a schedule that (oddly) holds more: that buys.
  for (const a of allocations) {
    if (target[a.itemType] > a.current && !issues.some((i) => i.seatTier === a.seatTier)) {
      fail('above_bought', a.seatTier, `${tierLabel(a.seatTier)}: ${target[a.itemType]} would be more than the ${a.current} bought now — refusing (it would buy seats)`);
    }
  }
  if (changes.some((c) => c.target > c.base)) {
    // A real calendar date only (isoDay — Date.parse rolls 2027-02-30 over), and a full day or more away (R2-B1·B2).
    const v = scheduled?.effectiveDate;
    const at = typeof v === 'string' && STRICT_INSTANT_RE.test(v) && isoDay(v.slice(0, 10)) ? Date.parse(v) : NaN;
    if (!Number.isFinite(at) || at - now <= RESTORE_MIN_LEAD_MS) {
      fail('restore_too_close', '', `the renewal (${scheduled?.effectiveDate ?? '?'}) is less than a day away — going back up now could buy seats if it lands mid-write; do it in claude.ai`);
    }
  }
  // Every item back at what is bought = undoing the whole schedule: purchase_seats answers 400 "No changes requested"
  // to that (live 2026-12-18); only claude.ai's separate cancel does it, which this tool does not call.
  if (scheduled && changes.length && allocations.every((a) => target[a.itemType] === a.current)) {
    fail('cancels_schedule', '', 'this would undo the whole scheduled change — claude.ai only takes that as a cancel; cancel it in claude.ai billing, or keep one seat type lower');
  }
  // Items sent unchanged too: re-sending a scheduled quantity below what is now in use would be refused or force a pick (R1-B5).
  for (const a of allocations) {
    const held = (used[a.seatTier] || 0) + (invites[a.seatTier] || 0);
    if (!changes.some((c) => c.itemType === a.itemType) && target[a.itemType] < held && !issues.some((i) => i.seatTier === a.seatTier)) {
      fail('scheduled_below_in_use', a.seatTier, `${tierLabel(a.seatTier)}: ${target[a.itemType]} is already scheduled but ${held} are in use (members + pending invites) — fix it in claude.ai`);
    }
  }
  return { itemAllocations: target, base, current, changes, errors, issues };
}

/**
 * #3800 quantity orders: each seat type's next-renewal target = the seats it holds (members + pending invites), never
 * under the plan's minimum, never over what is bought now (that would buy). `want` names only the types whose target
 * differs from their base (the scheduled quantity, else bought now) — so nothing is sent when the counts already match.
 * A type claude.ai does not let us lower at the renewal (sales-managed, another reduction behaviour) is left out: its base
 * stays as it is. Throws on unreadable counts (planSeatReduction's own rule).
 */
export function reduceTargets({ allocations, scheduled, counts }) {
  const used = counts?.by_seat_tier;
  const invites = counts?.pending_invites_by_seat_tier;
  if (!isCountMap(used) || !isCountMap(invites)) throw new Error('members/counts is missing or malformed — refusing to plan');
  const want = {};
  for (const a of allocations) {
    if (a.salesManaged || a.reductionBehavior !== REDUCTION_BEHAVIOR) continue;
    const held = (used[a.seatTier] || 0) + (invites[a.seatTier] || 0);
    const target = Math.min(a.current, Math.max(held, a.min));
    const base = scheduled?.future?.[a.itemType] ?? a.current;
    if (target !== base) want[a.seatTier] = target;
  }
  return want;
}

// The server's price preview for the plan must show a pure reduction: nothing charged now, every item at the planned
// quantity, no item going up, and each lowered item taking effect at the next renewal. Returns problems ([] = fine).
export function checkReductionPreview(preview, plan) {
  const problems = [];
  if (!preview || typeof preview !== 'object') return ['the price preview could not be read'];
  for (const k of ['total_in_minor_units', 'subtotal_in_minor_units']) {
    if (preview[k] !== 0) problems.push(`the preview charges something now (${k} = ${preview[k]})`);
  }
  // Missing or reshaped proration is unknown, not "none" (R1-B2).
  if (!Array.isArray(preview.proration_details) || preview.proration_details.length) problems.push('the preview has prorated charges (or an unreadable proration_details)');
  const items = preview.future_recurring_charges?.charge_items;
  if (!Array.isArray(items)) return [...problems, 'the preview has no charge_items'];
  for (const [itemType, qty] of Object.entries(plan.itemAllocations)) {
    const lines = items.filter((i) => i?.item_type === itemType);
    if (lines.length !== 1) { problems.push(`the preview has ${lines.length} lines for ${itemType}`); continue; }   // R1-B3
    const [line] = lines;
    if (line.quantity !== qty) problems.push(`the preview has ${line.quantity} × ${itemType}, the plan ${qty}`);
    // The delta is checked against what the plan expects (target − bought now), not trusted on its own (R1-B4).
    const expected = qty - plan.current?.[itemType];
    if (!Number.isInteger(expected) || line.delta !== expected) problems.push(`the preview's change for ${itemType} is ${line.delta}, expected ${expected}`);
    if (!(Number.isInteger(line.delta) && line.delta <= 0)) problems.push(`the preview raises ${itemType} (delta ${line.delta})`);
    if (expected < 0 && line.effective !== REDUCTION_EFFECTIVE) problems.push(`${itemType} would be lowered "${line.effective}", not at the next renewal`);
  }
  // The renewal subtotal must be readable and be the sum of its own lines — the money the user is shown (R1-B2).
  const sub = preview.future_recurring_charges?.subtotal_in_minor_units;
  const sum = items.reduce((s, i) => s + (Number.isInteger(i?.cost_per_seat) && Number.isInteger(i?.quantity) ? i.cost_per_seat * i.quantity : NaN), 0);
  if (!Number.isInteger(sub) || sub !== sum) problems.push(`the preview's renewal subtotal (${sub}) is not the sum of its lines (${sum})`);
  const extra = items.filter((i) => !(i?.item_type in plan.itemAllocations));
  if (extra.length) problems.push(`the preview has items the plan does not (${extra.map((i) => i?.item_type).join(', ')})`);
  return problems;
}

// A comparable key for {allocations, scheduled}: key order and list order do not matter (R1-B9).
export function billingKey({ allocations, scheduled }) {
  const alloc = [...allocations].map((a) => [a.itemType, a.seatTier, a.current, a.min, a.max ?? null, a.reductionBehavior, a.salesManaged])
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const sched = scheduled && [scheduled.effectiveDate, scheduled.plain, Object.entries(scheduled.future).sort((x, y) => (x[0] < y[0] ? -1 : 1))];
  return JSON.stringify([alloc, sched]);
}

// After the write: the schedule must now hold exactly the planned quantities, and nothing bought now may have moved
// (a reduction never applies before the renewal). Returns problems ([] = verified).
// A claude.ai date string → its calendar day, or null when it is not a date (R3-B1).
// Only a real calendar day counts (2027-02-29 does not), and a time part must parse.
export function isoDay(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(v)) return null;
  const day = v.slice(0, 10);
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) return null;
  // With a time, the instant itself must fall on that UTC day ("…T24:00:00Z" is the next day, R5-B6).
  if (v.length > 10) {
    const t = Date.parse(v);
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) return null;
  }
  return day;
}

// `effective` (optional) = the date the user confirmed: the schedule must take effect on that day (R3-B2).
export function verifyScheduledReduction({ plan, allocationsBefore, allocationsAfter, scheduledAfter, effective }) {
  const problems = [];
  for (const a of allocationsBefore) {
    const b = allocationsAfter.find((x) => x.itemType === a.itemType);
    if (!b || b.current !== a.current) problems.push(`${a.itemType}: bought now changed ${a.current} → ${b?.current ?? 'missing'}`);
  }
  const extraBought = allocationsAfter.filter((b) => !allocationsBefore.some((a) => a.itemType === b.itemType));
  if (extraBought.length) problems.push(`new seat items after the write (${extraBought.map((b) => b.itemType).join(', ')})`);
  if (!scheduledAfter) return [...problems, 'no scheduled change after the write'];
  if (!scheduledAfter.plain) problems.push('the schedule now picks or moves members');
  if (effective !== undefined && (!isoDay(effective) || isoDay(scheduledAfter.effectiveDate) !== isoDay(effective))) {
    problems.push(`the schedule takes effect ${scheduledAfter.effectiveDate ?? '?'}, not on the confirmed ${effective ?? '?'}`);
  }
  for (const [itemType, qty] of Object.entries(plan.itemAllocations)) {
    if (scheduledAfter.future[itemType] !== qty) problems.push(`${itemType}: scheduled ${scheduledAfter.future[itemType] ?? 'missing'}, planned ${qty}`);
  }
  const extraSched = Object.keys(scheduledAfter.future).filter((k) => !(k in plan.itemAllocations));
  if (extraSched.length) problems.push(`the schedule has items the plan does not (${extraSched.join(', ')})`);
  return problems;
}

// Right before the write: the plan rebuilt from a fresh read must still be valid and identical, on the same purchased /
// scheduled quantities (R1-B1) — seats in use and invites are re-checked through the rebuilt plan (R2-B1).
// Seats in use and pending invites, comparable regardless of key order.
export function countsKey(counts) {
  const sorted = (o) => Object.entries(o || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return JSON.stringify([sorted(counts?.by_seat_tier), sorted(counts?.pending_invites_by_seat_tier)]);
}

// `planner` = the planner that made `plan` (planSeatReduction, or planSeatPurchase for a purchase — #3844).
export function recheckBeforeWrite({ plan, before, fresh, want, planner = planSeatReduction }) {
  if (billingKey(fresh) !== billingKey(before)) return ['purchased or scheduled seats changed since the price preview'];
  // Any new member or invite stops the write, even one the target still covers: the user priced another picture (R5-B4).
  if (countsKey(fresh.counts) !== countsKey(before.counts)) return ['seats in use or pending invites changed since the price preview'];
  // A purchase also rests on the subscription and the org's seat limit.
  if (planner === planSeatPurchase && purchaseContextKey(fresh) !== purchaseContextKey(before)) return ['the subscription or the seat limit changed since the price preview'];
  const again = planner({ ...fresh, want });
  if (again.errors.length) return again.errors;
  const a = plan.itemAllocations;
  const b = again.itemAllocations;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length || keys.some((k) => a[k] !== b[k])) return ['the plan changed since the price preview'];
  return [];
}

// What a reduction write did, from the billing read before it and after it (R1-B6~B9):
// 'done' = the schedule holds the plan; 'refused' = claude.ai said no for sure (`refusedForSure`, e.g. an HTTP 4xx)
// and nothing moved; 'unknown' = anything else — a timeout may still land later, so it is never "nothing changed".
export function reductionOutcome({ plan, before, after, refusedForSure, effective }) {
  const problems = verifyScheduledReduction({ plan, allocationsBefore: before.allocations, allocationsAfter: after.allocations, scheduledAfter: after.scheduled, effective });
  if (!problems.length) return { outcome: 'done', problems };
  if (refusedForSure && billingKey(before) === billingKey(after)) return { outcome: 'refused', problems };
  return { outcome: 'unknown', problems };
}

// ---------- buying seats (#3844) — 🔴 written WITHOUT a live purchase ----------
// The same `POST subscription/purchase_seats {item_allocations}` with a target ABOVE what is bought now buys the
// difference and charges now, prorated. Only its price preview was exercised live (2026-12-18: Premium 24→25 = $58.47
// now, and a reduction sent with it turned "now" too). What a real purchase answers — success shape, a card that needs
// 3-D Secure (`payment_intent_client_secret`), a captcha (`client_attestation`) — has never been seen. So:
//   - nothing else may ride along: no scheduled change pending, every item not bought sent at what is bought now;
//   - monthly, active subscriptions only, nothing purchase-pending, within the org's seat limit and a per-run cap;
//   - the write goes only when claude.ai's preview charges something now that is no more than the added seats' full
//     month, and every line is exactly the plan;
//   - afterwards only "bought now = the plan" is done; anything that looks like a payment step is 'payment_pending'
//     (finish it in claude.ai billing), anything else is 'unknown' — never "nothing happened".
// The extension page keeps it hidden (SEAT_PURCHASE_UI_ENABLED) until a live purchase has confirmed these guesses.

/** The extension's 「buy seats」 form stays hidden until a real purchase has been measured (#3844). */
export const SEAT_PURCHASE_UI_ENABLED = false;
/** Seats one run may add, over all types — a typo (150 for 15) must not reach the card. */
export const MAX_SEATS_PER_PURCHASE = 10;
/** The preview's line for a bought item takes effect now (live preview 2026-12-18). */
export const PURCHASE_EFFECTIVE = 'now';
/** subscription_details.billing_interval of a monthly Team plan (every report in team_claude_billing, 2026-12-18). */
export const MONTHLY_INTERVAL = 'monthly';
const ACTIVE_STATUS = 'active';
/** Tax on top of the prorated subtotal is accepted up to this share (KR VAT is 10%); more is a price we do not understand. */
export const MAX_PURCHASE_TAX_RATE = 0.3;

const subField = (sub, k) => (sub && typeof sub === 'object' && !Array.isArray(sub) ? sub[k] : undefined);

/**
 * What a purchase rests on besides the seat items, comparable between the preview and the write: the subscription's
 * status, interval and pending purchase, and the org's seat limit.
 */
export function purchaseContextKey({ sub, limit }) {
  // The next charge date too: a renewal between the preview and the write changes the prorated price (R1-B4).
  return JSON.stringify([subField(sub, 'status') ?? null, subField(sub, 'billing_interval') ?? null,
    subField(sub, 'pending_purchase') ?? null, subField(sub, 'next_charge_date') ?? null, limit?.members_limit ?? null]);
}

// Values of secret-looking keys in an error text (a Stripe client secret in a 402 body) — never logged or printed (R1-B5).
const SECRET_VALUE_RE = /("?[a-z_]*(?:secret|token|password)[a-z_]*"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)/gi;
const STRIPE_SECRET_RE = /\b(?:pi|seti|cs)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+\b/g;
/** Pure: `text` with secret values replaced by [redacted]. */
export function redactSecrets(text) {
  return String(text ?? '').replace(SECRET_VALUE_RE, '$1[redacted]').replace(STRIPE_SECRET_RE, '[redacted]');
}

/**
 * Plan a purchase. `want` = {seatTier: target bought now} (e.g. {team_standard: 16}). Every item is sent: a named one at
 * its target (more than bought now), every other at what is bought now. Never lowers (that is planSeatReduction).
 * @param sub   subscription_details
 * @param limit members_limit (its `members_limit` = the org's seat cap, Team 150)
 * @returns {{ itemAllocations, base, current, changes, added, errors, issues }}
 */
export function planSeatPurchase({ allocations, scheduled, sub, limit, want }) {
  const issues = [];
  const errors = [];
  const fail = (code, seatTier, text) => { issues.push({ code, seatTier }); errors.push(text); };
  // A pending schedule would be rewritten by the same write, and its reduction would apply now (live preview) — refuse.
  if (scheduled) fail('scheduled_pending', '', `a seat change is scheduled for ${scheduled.effectiveDate ?? '?'} — buying now would apply or undo it; settle it in claude.ai first`);
  const status = subField(sub, 'status');
  if (status !== ACTIVE_STATUS) fail('not_active', '', `the subscription is not active (${status ?? 'unreadable'}) — buy in claude.ai`);
  const interval = subField(sub, 'billing_interval');
  // Annual plans prorate differently and have never been seen: refused.
  if (interval !== MONTHLY_INTERVAL) fail('not_monthly', '', `the plan is billed "${interval ?? 'unreadable'}", not monthly — buy in claude.ai`);
  // A missing field is unknown, not "nothing pending".
  if (!sub || typeof sub !== 'object' || !('pending_purchase' in sub) || sub.pending_purchase != null) fail('purchase_pending', '', 'a purchase may still be pending (or that could not be read) — check claude.ai billing first');
  const cap = limit?.members_limit;
  if (!isQty(cap)) fail('limit_unreadable', '', 'the org\'s seat limit could not be read — refusing');

  const current = Object.fromEntries(allocations.map((a) => [a.itemType, a.current]));
  const target = { ...current };
  const changes = [];
  const seenTiers = new Set();
  for (const [rawTier, rawQty] of Object.entries(want || {})) {
    const tier = normalizeTier(rawTier, allocations.map((a) => a.seatTier));
    const a = tier && allocations.find((x) => x.seatTier === tier);
    if (!a) { fail('unknown_tier', String(rawTier), `${rawTier}: not a seat type this org buys (${allocations.map((x) => tierLabel(x.seatTier)).join(', ')})`); continue; }
    if (seenTiers.has(tier)) { fail('duplicate', tier, `${tierLabel(tier)}: given more than once`); continue; }
    seenTiers.add(tier);
    const qty = typeof rawQty === 'string' && /^\d+$/.test(rawQty.trim()) ? Number(rawQty) : rawQty;
    if (!isQty(qty)) { fail('bad_quantity', tier, `${tierLabel(tier)}: "${rawQty}" is not a whole number of seats`); continue; }
    if (a.salesManaged) { fail('sales_managed', tier, `${tierLabel(tier)}: managed by Anthropic sales — buy through them`); continue; }
    if (qty < a.current) { fail('decrease_refused', tier, `${tierLabel(tier)}: ${qty} is fewer than the ${a.current} bought now — lower seats with reduce, not buy`); continue; }
    if (qty === a.current) continue;
    if (a.max !== null && qty > a.max) { fail('above_max', tier, `${tierLabel(tier)}: the plan allows at most ${a.max}`); continue; }
    target[a.itemType] = qty;
    changes.push({ itemType: a.itemType, seatTier: tier, current: a.current, base: a.current, target: qty });
  }
  const added = changes.reduce((s, c) => s + (c.target - c.current), 0);
  if (added > MAX_SEATS_PER_PURCHASE) fail('too_many', '', `${added} seats at once is more than this tool buys in one go (${MAX_SEATS_PER_PURCHASE}) — buy in steps or in claude.ai`);
  const total = Object.values(target).reduce((s, q) => s + q, 0);
  if (isQty(cap) && total > cap) fail('above_org_limit', '', `${total} seats in all is more than the org's limit of ${cap}`);
  return { itemAllocations: target, base: current, current, changes, added, errors, issues };
}

/**
 * claude.ai's price preview for a purchase must be exactly the plan: a positive charge now that is no more than the
 * added seats' full month (plus tax up to MAX_PURCHASE_TAX_RATE), one line per item at the planned quantity, a bought
 * item's change = target − bought now and effective now, every other item unchanged, and a renewal subtotal that is the
 * sum of its lines. Returns problems ([] = fine). A missing field is a problem, never a pass.
 */
export function checkPurchasePreview(preview, plan) {
  const problems = [];
  if (!preview || typeof preview !== 'object') return ['the price preview could not be read'];
  const total = preview.total_in_minor_units;
  const subtotal = preview.subtotal_in_minor_units;
  if (!Number.isInteger(subtotal) || subtotal <= 0) problems.push(`the preview charges nothing now (subtotal ${subtotal}) — not a purchase we understand`);
  if (!Number.isInteger(total) || !Number.isInteger(subtotal) || total < subtotal || total > Math.floor(subtotal * (1 + MAX_PURCHASE_TAX_RATE))) {
    problems.push(`the preview's charge now (${total}) does not follow its subtotal (${subtotal})`);
  }
  const items = preview.future_recurring_charges?.charge_items;
  if (!Array.isArray(items)) return [...problems, 'the preview has no charge_items'];
  let fullMonth = 0;
  for (const [itemType, qty] of Object.entries(plan.itemAllocations)) {
    const lines = items.filter((i) => i?.item_type === itemType);
    if (lines.length !== 1) { problems.push(`the preview has ${lines.length} lines for ${itemType}`); continue; }
    const [line] = lines;
    if (line.quantity !== qty) problems.push(`the preview has ${line.quantity} × ${itemType}, the plan ${qty}`);
    const expected = qty - plan.current?.[itemType];
    if (!Number.isInteger(expected) || line.delta !== expected) problems.push(`the preview's change for ${itemType} is ${line.delta}, expected ${expected}`);
    if (expected > 0) {
      if (line.effective !== PURCHASE_EFFECTIVE) problems.push(`${itemType} would be bought "${line.effective}", not now`);
      if (!Number.isInteger(line.cost_per_seat) || line.cost_per_seat <= 0) problems.push(`the preview has no price for ${itemType}`);
      else fullMonth += expected * line.cost_per_seat;
    }
  }
  // Prorated = at most a full month of the added seats.
  if (Number.isInteger(subtotal) && subtotal > fullMonth) problems.push(`the preview charges ${subtotal} now, more than a full month of the added seats (${fullMonth})`);
  const sub = preview.future_recurring_charges?.subtotal_in_minor_units;
  const sum = items.reduce((s, i) => s + (Number.isInteger(i?.cost_per_seat) && Number.isInteger(i?.quantity) ? i.cost_per_seat * i.quantity : NaN), 0);
  if (!Number.isInteger(sub) || sub !== sum) problems.push(`the preview's renewal subtotal (${sub}) is not the sum of its lines (${sum})`);
  const extra = items.filter((i) => !(i?.item_type in plan.itemAllocations));
  if (extra.length) problems.push(`the preview has items the plan does not (${extra.map((i) => i?.item_type).join(', ')})`);
  return problems;
}

// Answer keys / states that mean the card still needs the buyer (Stripe's 3-D Secure, an unpaid invoice). Never seen
// live for this endpoint — a guess from Stripe's vocabulary and the join-request answer (`payment_intent_client_secret`).
const PAYMENT_KEY_RE = /client_secret|payment_intent|requires_action|next_action|hosted_invoice_url|redirect_to_url/i;
const PAYMENT_STATE_RE = /^(?:requires_action|requires_payment_method|requires_confirmation|incomplete|processing|open)$/i;
// Keys whose string value is a payment status (Stripe: status, payment_status).
const STATUS_KEY_RE = /status$/i;
const PAYMENT_SCAN_DEPTH = 4;

/** Pure: does a purchase answer (or a pending_purchase) ask the buyer to finish paying? Scans a few levels deep. */
export function needsPaymentAction(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > PAYMENT_SCAN_DEPTH) return false;
  for (const [k, x] of Object.entries(v)) {
    if (x == null || x === false || x === '') continue;
    if (PAYMENT_KEY_RE.test(k)) return true;
    if (STATUS_KEY_RE.test(k) && typeof x === 'string' && PAYMENT_STATE_RE.test(x)) return true;
    if (typeof x === 'object' && needsPaymentAction(x, depth + 1)) return true;
  }
  return false;
}

/** HTTP 402 Payment Required: whatever the body says, the buyer has a payment step left. */
export const HTTP_PAYMENT_REQUIRED = 402;

/**
 * What a purchase write did, from the reads before and after it and the write's own answer:
 * 'done' = the write answered 2xx (`answered`), bought now is exactly the plan, no other item moved, nothing scheduled,
 *          nothing purchase-pending and the subscription is still active;
 * 'payment_pending' = the answer (a 2xx body, or an error body when the caller has it), a 402, or the subscription after
 *          the write shows a payment step (finish it in claude.ai billing);
 * 'refused' = claude.ai said no for sure (`refusedForSure`, an HTTP 4xx) and neither the seats nor the subscription moved;
 * 'unknown' = anything else — a timeout may still land, and seats that landed without an answer are not "paid" (R1-B8).
 * @param before / after {allocations, scheduled, sub, limit?}
 * @param response     the 2xx body, or the error body when known (CLI)
 * @param failureStatus the error's HTTP status, when the write failed
 */
export function purchaseOutcome({ plan, before, after, refusedForSure, response, answered = false, failureStatus = null }) {
  const problems = [];
  for (const [itemType, qty] of Object.entries(plan.itemAllocations)) {
    const b = after.allocations.find((x) => x.itemType === itemType);
    if (!b || b.current !== qty) problems.push(`${itemType}: bought now ${b?.current ?? 'missing'}, planned ${qty}`);
  }
  const extra = after.allocations.filter((b) => !(b.itemType in plan.itemAllocations));
  if (extra.length) problems.push(`new seat items after the write (${extra.map((b) => b.itemType).join(', ')})`);
  if (after.scheduled) problems.push('a seat change is scheduled after the write');
  const pending = subField(after.sub, 'pending_purchase');
  // Unreadable is not "nothing pending" (R2-B1): no done, no refused.
  const pendingRead = Boolean(after.sub && typeof after.sub === 'object' && 'pending_purchase' in after.sub);
  if (!pendingRead) problems.push('whether a purchase is pending could not be read after the write');
  if (pending != null) problems.push('a purchase is pending after the write');
  const status = subField(after.sub, 'status');
  if (status !== ACTIVE_STATUS) problems.push(`the subscription is "${status ?? 'unreadable'}" after the write`);   // R1-B7
  if (!answered) problems.push('the write did not answer — payment not confirmed');
  // Seats that landed with an unpaid invoice are not done either: the buyer still has to pay (#3844, R1-B6·B7).
  const payment = needsPaymentAction(response) || needsPaymentAction(after.sub) || pending != null || failureStatus === HTTP_PAYMENT_REQUIRED;
  if (!problems.length && !payment) return { outcome: 'done', problems };
  if (payment) return { outcome: 'payment_pending', problems };
  if (refusedForSure && pendingRead && billingKey(before) === billingKey(after) && purchaseContextKey(before) === purchaseContextKey(after)) return { outcome: 'refused', problems };
  return { outcome: 'unknown', problems };
}

// Permissions each cta write needs (names from claude.ai's own permission checks).
export const REQUIRED_PERMS = Object.freeze({
  'set-seat': ['iam:member:update'],
  remove: ['iam:member:delete'],
  reduce: ['billing:account:update'],
  buy: ['billing:account:update'],
});

// Permissions worth calling out in `cta perms` (what they unlock in the admin console).
export const NOTABLE_PERMS = Object.freeze([
  ['iam:member:update', 'change seat tier / role of members'],
  ['iam:member:delete', 'remove members from the org'],
  ['iam:member:manage-cai-admin', 'make members admins'],
  ['iam:member:manage-cai-owner', 'make members owners'],
  ['iam:join-request:approve', 'approve join requests'],
  ['iam:invite:create', 'invite members'],
  ['iam:role:get', 'read role assignments (RBAC)'],
  ['billing:account:get', 'see billing / subscription'],
  ['billing:account:update', 'buy or change seats'],
  ['billing:plan:get', 'see scheduled seat changes'],
]);

export function extractPermissions(bootstrap) {
  const list = bootstrap?.current_user_access?.organization_permissions;
  return Array.isArray(list) && list.every((p) => typeof p === 'string') ? list : null;
}

// Returns the permissions from `needed` that `granted` lacks. `granted === null` (could not read)
// returns null so the caller can decide; the server still enforces every permission itself.
export function missingPermissions(granted, needed) {
  if (!granted) return null;
  const set = new Set(granted);
  return needed.filter((p) => !set.has(p));
}

// ── #3791 the org's bill, as the claude.ai owner's extension reports it once a day ─────────────────────────────────
// bg/team-billing.js → POST /api/ext/team-billing (server: worker/src/services/team-claude-billing.ts normalizeClaudeBilling).
// Only these fields leave the browser: quantities, dates, status, currency and the next invoice's amounts and line text.
// 🔴 Never the payment method, the billing address or any raw answer.

// Permissions the owner needs to read the bill (claude.ai answers 403 otherwise).
export const BILLING_READ_PERMS = Object.freeze(['billing:account:get', 'billing:plan:get']);
// Roles that can read billing (membership_admin / admin cannot).
export const BILLING_ROLES = Object.freeze(['primary_owner', 'owner']);

const MAX_REPORT_LINES = 20;
const LINE_LABEL_MAX = 200;
// The invoice line text names the seat type ("14 × Team plan - Standard (at $25.00 / month)", live 2026-12-18).
const LINE_TIERS = [[/\bPremium\b/i, 'team_tier_1'], [/\bStandard\b/i, 'team_standard']];

const unixDay = (ts) => (Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : null);
const lowerWord = (v) => (typeof v === 'string' && /^[a-z_]{1,32}$/i.test(v) ? v.toLowerCase() : null);
const lowerCurrency = (v) => (typeof v === 'string' && /^[a-z]{3}$/i.test(v) ? v.toLowerCase() : null);

/**
 * Pure: the four billing reads → the report body's `billing`. Throws when the seat quantities cannot be read (nothing is
 * sent then — a wrong count is worse than a missing day). The invoice is optional: unreadable → null.
 * @param allocations parseSeatAllocations(purchasable_seat_allocations)
 * @param scheduled   parseScheduledChanges(scheduled_seat_tier_changes)
 * @param sub         subscription_details (only status / billing_interval / next_charge_date / currency are read)
 * @param upcoming    /api/stripe/{org}/upcoming_invoice
 */
export function buildTeamBillingReport({ allocations, scheduled, sub, upcoming, counts = null }) {
  if (!Array.isArray(allocations) || !allocations.length) throw new Error('no seat allocations');
  let effective = null;
  if (scheduled) {
    effective = isoDay(scheduled.effectiveDate);
    // A schedule we cannot date would show as "no change"; report nothing instead.
    if (!effective) throw new Error('scheduled seat change without a readable effective date');
  }
  const okCounts = isCountMap(counts?.by_seat_tier) && isCountMap(counts?.pending_invites_by_seat_tier);
  const seats = allocations.map((a) => {
    const f = scheduled ? scheduled.future[a.itemType] : undefined;
    // #3800: seats in use and pending invites of this type (members/counts) — the team dashboard's 「empty seats」. Unread
    // counts → null (unknown, never 0).
    const n = (m) => (okCounts && Number.isInteger(m[a.seatTier] ?? 0) && (m[a.seatTier] ?? 0) >= 0 ? (m[a.seatTier] ?? 0) : null);
    return { item_type: a.itemType, seat_tier: a.seatTier, bought: a.current, scheduled: Number.isInteger(f) && f >= 0 ? f : null,
      assigned: n(counts?.by_seat_tier), invites: n(counts?.pending_invites_by_seat_tier) };
  });
  const anyScheduled = seats.some((s) => s.scheduled !== null);
  const inv = upcoming?.invoice;
  let invoice = null;
  if (inv && typeof inv === 'object' && Number.isInteger(inv.total) && inv.total >= 0 && lowerCurrency(inv.currency) && Array.isArray(inv.lines)) {
    const lines = [];
    for (const l of inv.lines.slice(0, MAX_REPORT_LINES)) {
      const label = typeof l?.description === 'string' ? l.description.trim().slice(0, LINE_LABEL_MAX) : '';
      if (!label || !Number.isInteger(l?.total)) { lines.length = 0; break; }
      const tier = LINE_TIERS.find(([re]) => re.test(label))?.[1] ?? null;
      lines.push({ label, seats: Number.isInteger(l.num_seats) && l.num_seats >= 0 ? l.num_seats : null, amount: l.total, seat_tier: tier, proration: l.proration === true });
    }
    // Lines that do not add up to the total are shown as the total only (a line we could not read is not dropped silently).
    const sum = lines.reduce((s, l) => s + l.amount, 0);
    invoice = { total: inv.total, currency: inv.currency.toLowerCase(), period_end: unixDay(inv.period_end_ts), lines: sum === inv.total ? lines : [] };
  }
  return {
    status: lowerWord(sub?.status),
    interval: lowerWord(sub?.billing_interval),
    currency: lowerCurrency(sub?.currency) ?? invoice?.currency ?? null,
    next_charge_date: isoDay(sub?.next_charge_date ?? ''),
    seats,
    scheduled_effective: anyScheduled ? effective : null,
    invoice,
  };
}

// ── the members' claude.ai activity, from the org's admin analytics, once a day ────────────────────────────────────
// bg/team-activity.js → POST /api/ext/team-activity (server: worker/src/services/team-claude-activity.ts).
// ONE claude.ai endpoint (`analytics/activity/users`, the owner's 「Analytics」 member table — live 2026-12-18) plus the
// members list the seat page already reads. Only per-member counts leave the browser: email, seat type, active days,
// last active day and four counts. 🔴 Never names, spend or any raw answer.

/** Days the report covers (claude.ai's own analytics page asks for the same 30-day window). */
export const ACTIVITY_WINDOW_DAYS = 30;
/** claude.ai refuses a bigger page (400 「page_size ≤ 100」, live 2026-12-18). */
export const ACTIVITY_PAGE_SIZE = 100;
export const ACTIVITY_MAX_MEMBERS = 2000;
/** claude.ai's analytics lag a day or two; a staler answer is not reported (its 「0 days」 would miss recent days, R1-B5).
 *  The answer's last day must be within the window's last ACTIVITY_WINDOW_DAYS - ACTIVITY_MIN_SPAN_DAYS + 1 days and never
 *  after today (a future day would also block the next real report on the server, R2-B3). */
export const ACTIVITY_MIN_SPAN_DAYS = 29;   // = a last day at most 2 days back (live: yesterday)
/** A plain address only — the server applies the same rule (services/team-claude-activity.ts EMAIL_RE, R1-B1). */
export const ACTIVITY_EMAIL_RE = /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;
export const activityUsersPath = (org, page, startDate) =>
  `${orgPath(org)}/analytics/activity/users?page=${page}&page_size=${ACTIVITY_PAGE_SIZE}&start_date=${startDate}`;

const ACT_COUNTS = Object.freeze([['messages', 'message_count'], ['code_sessions', 'code_session_count'], ['cowork_sessions', 'cowork_session_count']]);
const actInt = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const actEmail = (v) => { const e = typeof v === 'string' ? v.trim().toLowerCase() : ''; return e.length <= 254 && ACTIVITY_EMAIL_RE.test(e) ? e : null; };
const actTier = (v) => (typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v) ? v : null);
// claude.ai org roles as members_v2 names them. Anything else (a role claude.ai adds later) is reported as unknown (null),
// never guessed into one of these. Same list as the server (services/team-claude-activity.ts CLAUDE_ROLES, #3854).
export const CLAUDE_ORG_ROLES = Object.freeze(['primary_owner', 'owner', 'admin', 'membership_admin', 'user']);
const actRole = (v) => (CLAUDE_ORG_ROLES.includes(v) ? v : null);

/** UTC day `days` before `now` ('YYYY-MM-DD') — the window's first day. */
export function activityWindowStart(now = Date.now(), days = ACTIVITY_WINDOW_DAYS) {
  return new Date(now - days * 86400000).toISOString().slice(0, 10);
}

/**
 * Pure: analytics pages (+ the members list when readable) → the report body's `activity`.
 * claude.ai lists only members active in the window, so a member on the list of members but not on any page had no
 * activity at all — counted as 0 days. A member is matched by account uuid first (an address can change, R1-B3), then email.
 * Throws when the answer is not what we read (a member without a plain email or active-day count, a page without
 * `has_more`, a truncated list, a window shorter than ACTIVITY_MIN_SPAN_DAYS): a wrong 「unused seat」 is worse than a
 * missing day.
 * @param pages      analytics/activity/users answers, in page order
 * @param roster     flattenMembers(members_v2) — required (without it an unused seat cannot be told apart, R1-B6)
 * @param windowStart the start_date asked for
 */
export function buildTeamActivityReport({ pages, roster, windowStart }) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('no activity pages');
  const asOf = isoDay(pages[0]?.data_as_of ?? '');
  if (!asOf || !isoDay(windowStart)) throw new Error('activity without a readable day');
  const span = Math.round((Date.parse(asOf) - Date.parse(windowStart)) / 86400000) + 1;   // days covered, both ends
  if (span < ACTIVITY_MIN_SPAN_DAYS || span > ACTIVITY_WINDOW_DAYS + 1) throw new Error('activity window too short or in the future');
  if (!Array.isArray(roster)) throw new Error('no members list');
  const rows = [];
  for (const p of pages) {
    if (!Array.isArray(p?.members) || p.truncated === true || typeof p.has_more !== 'boolean') throw new Error('activity list missing or truncated');
    for (const m of p.members) {
      const email = actEmail(m?.email);
      const days = actInt(m?.days_active);
      if (!email || days === null || days > span) throw new Error('activity row without email or days_active');
      const row = { email, seat_tier: actTier(m.seat_tier), days_active: days, last_active: isoDay(m.last_active ?? '') };
      for (const [k, src] of ACT_COUNTS) row[k] = actInt(m[src]);
      rows.push({ uuid: typeof m.account_uuid === 'string' ? m.account_uuid : '', row });
    }
  }
  const byUuid = new Map(rows.filter((x) => x.uuid).map((x) => [x.uuid, x]));
  const byEmail = new Map(rows.map((x) => [x.row.email, x]));
  const used = new Set();
  const current = roster.map((r) => ({ r, email: actEmail(r?.email), uuid: typeof r?.uuid === 'string' ? r.uuid : '' })).filter((x) => x.email);
  const hits = new Map();
  // Every account uuid first, then an address — and an address only when the two accounts cannot be told apart: an
  // address a departed account used and a new one took over is not the new one's activity (R2-B1).
  for (const c of current) { const x = c.uuid && byUuid.get(c.uuid); if (x && !used.has(x)) { used.add(x); hits.set(c, x); } }
  for (const c of current) {
    if (hits.has(c)) continue;
    const x = byEmail.get(c.email);
    if (x && !used.has(x) && !(x.uuid && c.uuid && x.uuid !== c.uuid)) { used.add(x); hits.set(c, x); }
  }
  const members = current.map((c) => {
    const hit = hits.get(c);
    // The members list is current (address, seat); the analytics row may carry earlier ones from inside the window.
    // The role comes from the members list only: it is the current one (#3854).
    return hit ? { ...hit.row, email: c.email, seat_tier: actTier(c.r.tier) ?? hit.row.seat_tier, role: actRole(c.r.role) }
      : { email: c.email, seat_tier: actTier(c.r.tier), days_active: 0, last_active: null, messages: 0, code_sessions: 0, cowork_sessions: 0, role: actRole(c.r.role) };
  });
  const listed = new Set(members.map((m) => m.email));
  // Active in the window but no longer a member: reported without a seat or role — neither is a current one (R2-B2).
  // An address already reported once is not reported twice.
  for (const x of rows) if (!used.has(x) && !listed.has(x.row.email)) { listed.add(x.row.email); members.push({ ...x.row, seat_tier: null, role: null }); }
  if (members.length > ACTIVITY_MAX_MEMBERS) throw new Error('too many members');
  return { window_start: windowStart, data_as_of: asOf, roster: true, members };
}

// ─── Pending admin requests (docs/plans/claude-admin-features.md ①) ─────────────────────────────────────────────────
// Two claude.ai endpoints an ordinary admin (`membership_admin`) can read — live 2026-12-18: `admin_requests/seat_upgrade`
// (a member asks for a seat / a better one) and `admin_requests/join_org` (someone asks to join). Only what the team
// dashboard needs to put the request next to the requester's usage leaves the browser: type, address, current seat type,
// the day it was asked. 🔴 Never names, notes, uuids or any raw answer.

/** More pending requests than this in one org is not a list we read right (claude.ai shows them one screen at a time). */
export const REQUESTS_MAX = 500;
export const REQUEST_TYPES = Object.freeze(['seat_upgrade', 'join_org']);

/**
 * Pure: the two answers → the report body's `requests`. Only `status: 'pending'` rows. Throws when an answer is not a
 * list, a row has no status, or a pending row has no plain address or no readable day: a wrong list is worse than none (the stored report
 * replaces the previous one, so a half-read list would hide requests that are still waiting).
 * @param seat  admin_requests/seat_upgrade answer
 * @param join  admin_requests/join_org answer
 */
export function buildTeamRequestsReport({ seat, join }) {
  const requests = [];
  const seen = new Set();
  for (const [type, list] of [['seat_upgrade', seat], ['join_org', join]]) {
    if (!Array.isArray(list)) throw new Error(`${type} answer is not a list`);
    for (const r of list) {
      // A row without a readable status is not 「handled」: skipping it would send a list without it (R1-B2).
      if (!r || typeof r !== 'object' || typeof r.status !== 'string' || !/^[a-z][a-z_]*$/.test(r.status)) throw new Error(`${type} row without a status`);   // '' too (R2-B2)
      if (r.status !== 'pending') continue;
      if (r.request_type != null && r.request_type !== type) throw new Error(`${type} answer holds another request type`);
      const email = actEmail(r.requester?.email_address);
      const day = isoDay(r.created_at ?? '');
      if (!email || !day) throw new Error(`${type} request without a plain address or day`);
      const key = `${type}|${email}`;
      if (seen.has(key)) continue;   // the same person asking twice is one request to look at
      seen.add(key);
      requests.push({ type, email, current_seat_tier: type === 'seat_upgrade' ? actTier(r.details?.current_seat_tier) : null, created_at: day });
    }
  }
  if (requests.length > REQUESTS_MAX) throw new Error('too many requests');
  return { requests };
}
