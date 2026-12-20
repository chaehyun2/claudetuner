// Auto Bill Saver (구독료 자동 절약) — which Claude subscriptions it manages, as the last state read said (#3868 B3-c3 ·
// B2-d, docs/plans/plan-auto-billday.md §6.2 「B2 범위 축소」 · §10.8).
//
// bg/billday.js writes it after every state read; the popup reads it to hide the recommendation card's execute button
// on a managed subscription (「구독료 자동 절약이 관리 중」), and bg/plan.js refuses a recommendation-driven change on one.
// Two automatic paths must not move the same subscription: the recommendation button calls claude.ai directly (no server
// gate), so a press while a cycle is open could reserve, cancel or charge behind the cycle's back.
// 🔴 Wrong-hidden is the safe side: a stale entry only hides a button (claude.ai still changes the plan). So an entry
// is dropped only on an explicit "nothing managed" answer, or after BILLDAY_MANAGED_MAX_AGE_MS without any state read.
// Popup-safe: storage only (no notifications, no network).

export const BILLDAY_MANAGED_KEY = 'billdayManaged';   // { [email]: { orgs: [uuid…], at } } — per account (R1-B1)
/** An entry this old (no state read since — signed out, collection stopped) no longer hides anything. */
export const BILLDAY_MANAGED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UUID_RE = /^[A-Za-z0-9-]{8,64}$/;

/** Pure: the subscriptions a state answer manages — the live consent's and every open cycle's. */
export function billdayManagedOrgs(state) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && UUID_RE.test(v)) out.add(v); };
  if (state && typeof state === 'object') {
    add(state.consent?.subscription_org_uuid);
    for (const c of Array.isArray(state.cycles) ? state.cycles : []) add(c?.subscription_org_uuid);
  }
  return [...out];
}

/**
 * Pure: whether `orgUuid` is managed per ANY account's entry (an org is one subscription whoever reads it — another
 * account signed in here must not lift account A's hold, R1-B1). An unknown org (null) counts when anything is managed.
 */
export function billdayManagesOrg(stored, orgUuid, now = Date.now()) {
  return Object.values(stored && typeof stored === 'object' ? stored : {}).some((e) =>
    e && Array.isArray(e.orgs) && e.orgs.length && typeof e.at === 'number' && now - e.at <= BILLDAY_MANAGED_MAX_AGE_MS
    && (orgUuid ? e.orgs.includes(orgUuid) : true));
}

/** Pure: the stored map with `email`'s entry replaced (removed when nothing is managed); lapsed entries dropped. */
export function billdayManagedNext(stored, email, orgs, now = Date.now()) {
  const out = {};
  for (const [k, e] of Object.entries(stored && typeof stored === 'object' ? stored : {})) {
    if (k !== email && e && typeof e.at === 'number' && now - e.at <= BILLDAY_MANAGED_MAX_AGE_MS) out[k] = e;
  }
  if (orgs.length) out[email] = { orgs, at: now };
  return out;
}

/** bg/billday.js: this account's state answer (null = nothing managed: off, no consent, no cycle). */
export async function saveBilldayManaged(email, state) {
  const { [BILLDAY_MANAGED_KEY]: stored } = await chrome.storage.local.get(BILLDAY_MANAGED_KEY);
  await chrome.storage.local.set({ [BILLDAY_MANAGED_KEY]: billdayManagedNext(stored, email, billdayManagedOrgs(state)) });
}

export async function isBilldayManagedOrg(orgUuid) {
  const { [BILLDAY_MANAGED_KEY]: stored } = await chrome.storage.local.get(BILLDAY_MANAGED_KEY);
  return billdayManagesOrg(stored, orgUuid);
}
