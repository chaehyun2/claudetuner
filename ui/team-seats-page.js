// 「Team 시트 관리」 page (team-seats.html): a claude.ai Team admin changes members' seat tiers.
// Reads and writes go through bg/team-seat-admin.js (the signed-in claude.ai account); the rules
// (free seats, never buying, move order) are bg/team-seat-core.js, shared with the CLI.
// i18n.js is a classic script loaded before this module: t(), initI18n() are globals.
import { loadAccount, loadOrgState, previewChanges, applySeatChanges, readLog, loadBilling, previewReduction, applyReduction, quoteOf, previewPurchase, applyPurchase } from '../bg/team-seat-admin.js';
import { NO_SEAT, billingKey, countsKey, SEAT_PURCHASE_UI_ENABLED, MAX_SEATS_PER_PURCHASE } from '../bg/team-seat-core.js';
import { noteTeamSeatAdmin } from '../bg/team-seat-orders.js';
import { SEAT_TIER_MAP } from '../bg/constants.js';

const LOG_SHOWN = 20;
const ALL = '__all__';
// The permission rows worth showing on this page (subset of NOTABLE_PERMS, in this order).
const SHOWN_PERMS = ['iam:member:update', 'iam:member:manage-cai-owner', 'billing:account:update'];

const $ = (id) => document.getElementById(id);
let account = null;
let state = null;
const pending = new Map();   // email → target tier
// Each load gets a number; an answer for an older load is dropped, so the org the page shows is
// always the org it would write to (R1-B2).
let loadSeq = 0;
let applying = false;
// Purchased-quantity reduction (owner): the billing read, and the last price preview the user saw.
let billing = null;
let quote = null;   // quoteOf(): what the user confirmed — only an unchanged form can be applied
let quoteSeq = 0;   // a preview answer for an older form is dropped (R2-B4)
// Buying seats (#3844): its own confirmed quote, same rules as the reduction's.
let buyQuote = null;
let buyQuoteSeq = 0;
const BILLING_PERM = 'billing:account:update';
const PERM_PREFIX = 'team_seats_missing_perm:';

function tierName(tier) {
  if (tier === NO_SEAT) return t('ts_no_seat');
  return SEAT_TIER_MAP[tier] || tier;
}

// claude.ai role ids → label; an unknown id shows as is.
function roleName(role) {
  const key = `ts_role_${role}`;
  const label = t(key);
  return label === key ? role : label;
}

function setStatus(text, cls = 'muted') {
  const el = $('ts-status');
  el.textContent = text;
  el.className = cls;
}

function errorText(e) {
  const msg = String(e?.message || e);
  if (msg === 'team_seats_busy') return t('ts_err_busy');
  if (msg === 'team_seats_not_admin') return t('ts_err_not_admin');
  if (msg === 'team_seats_account_changed' || msg === 'err_account_mismatch') return t('ts_err_account_changed');
  if (msg.startsWith(PERM_PREFIX)) return t('ts_err_perm', msg.slice(PERM_PREFIX.length));
  if (/^(?:err_auth_failed|err_cloudflare|err_session_expired|err_no_cookies)\b/.test(msg)) return t('ts_err_auth');
  if (msg.includes('disagree')) return t('ts_inconsistent');
  return t('ts_err_generic', msg);
}

function el(tag, props = {}, children = []) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  for (const c of [].concat(children)) n.append(c);
  return n;
}

// ---------- rendering ----------
function renderSeats() {
  const body = $('ts-seats');
  body.replaceChildren();
  const bought = state.limits?.seat_tier_quantities || {};
  const used = state.counts?.by_seat_tier || {};
  for (const tier of Object.keys(state.free)) {
    const free = state.free[tier];
    body.append(el('tr', {}, [
      el('td', { textContent: tierName(tier) }),
      el('td', { className: 'num', textContent: String(used[tier] || 0) }),
      el('td', { className: 'num', textContent: free === Infinity ? '∞' : String(bought[tier] ?? 0) }),
      // Free = after pending invites and a scheduled reduction (#3825); more in use than kept shows as 0, not a minus.
      el('td', { className: `num ${free > 0 ? 'ok' : 'muted'}`, textContent: free === Infinity ? '∞' : String(Math.max(0, free)) }),
    ]));
  }
  body.append(el('tr', {}, [
    el('td', { textContent: tierName(NO_SEAT) }),
    el('td', { className: 'num', textContent: String(used[NO_SEAT] || 0) }),
    el('td', { textContent: '—' }), el('td', { textContent: '—' }),
  ]));

  const perms = $('ts-perms');
  perms.replaceChildren();
  if (!state.permissions) {
    perms.className = 'muted';
    perms.textContent = t('ts_perms_unknown');
  } else {
    const set = new Set(state.permissions);
    perms.className = '';
    perms.append(t('ts_perms_label'), ' ');
    for (const p of SHOWN_PERMS) {
      perms.append(el('span', { className: set.has(p) ? 'ok' : 'muted', textContent: `${set.has(p) ? '✓' : '✗'} ${t(`ts_perm_${p.replace(/[^a-z]/g, '_')}`)}  ` }));
    }
  }
  $('ts-inconsistent').hidden = state.consistent;
}

function renderTierFilter() {
  const sel = $('ts-tier-filter');
  const prev = sel.value || ALL;
  sel.replaceChildren(el('option', { value: ALL, textContent: t('ts_filter_all') }));
  for (const tier of [...Object.keys(state.free), NO_SEAT]) sel.append(el('option', { value: tier, textContent: tierName(tier) }));
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : ALL;
}

function renderMembers() {
  const q = $('ts-filter').value.trim().toLowerCase();
  const tierF = $('ts-tier-filter').value;
  const tiers = state.assignable || [...Object.keys(state.free), NO_SEAT];
  const body = $('ts-members');
  body.replaceChildren();
  const canEdit = !state.permissions || state.permissions.includes('iam:member:update');
  for (const m of state.members) {
    if (tierF !== ALL && m.tier !== tierF) continue;
    if (q && !`${m.name} ${m.email}`.toLowerCase().includes(q)) continue;
    const select = el('select', { disabled: !canEdit });
    select.setAttribute('aria-label', t('ts_col_new'));
    for (const tier of tiers) select.append(el('option', { value: tier, textContent: tierName(tier) }));
    select.value = pending.get(m.email) ?? m.tier;
    select.addEventListener('change', () => {
      if (select.value === m.tier) pending.delete(m.email); else pending.set(m.email, select.value);
      tr.classList.toggle('changed', pending.has(m.email));
      $('ts-confirm').checked = false;   // a confirmation covers the exact list it was given (R1-B1)
      renderPlan();
    });
    const tr = el('tr', { className: pending.has(m.email) ? 'changed' : '' }, [
      el('td', {}, [el('div', { textContent: m.name || m.email }), el('div', { className: 'muted', textContent: m.email })]),
      el('td', { className: 'muted', textContent: roleName(m.role) }),
      el('td', { textContent: tierName(m.tier) }),
      el('td', {}, [select]),
    ]);
    body.append(tr);
  }
}

function issueText(i) {
  return t(`ts_issue_${i.code}`, i.email, tierName(i.tier));
}

// Each change carries what the preview showed (account uuid, seat) so the apply step can refuse a
// member who changed in the meantime (R1-B4).
// One result row's failure, in words. `no_free_seat` = the move was stopped before its PUT.
function resultError(r) {
  if (r.error === 'no_free_seat' || r.error === 'scheduled_reduction') return issueText({ code: r.error, email: r.email, tier: r.to });
  // Stopped before its PUT: another admin changed this member's seat mid-batch (deploy-1.59.8 R1-B5).
  if (r.error === 'seat_changed') return r.now ? issueText({ code: 'changed', email: r.email, tier: r.now }) : issueText({ code: 'not_member', email: r.email });
  const why = errorText(r.error || r.got || '');
  return r.applied === null ? `${why} — ${t('ts_unknown')}` : why;
}

function currentChanges() {
  const byEmail = new Map(state.members.map((m) => [m.email, m]));
  return [...pending].map(([email, tier]) => ({ email, tier, uuid: byEmail.get(email)?.uuid, from: byEmail.get(email)?.tier }));
}

function renderPlan() {
  const changes = currentChanges();
  const plan = previewChanges(state, changes);
  $('ts-plan-empty').hidden = changes.length > 0;
  $('ts-plan').replaceChildren(...plan.moves.map((mv) => el('li', { textContent: `${mv.name || mv.email} (${mv.email}): ${tierName(mv.from)} → ${tierName(mv.to)}` })));
  $('ts-plan-errors').replaceChildren(...plan.issues.map((i) => el('li', { textContent: issueText(i) })));
  const ready = plan.moves.length > 0 && plan.errors.length === 0 && state.consistent;
  $('ts-apply-row').hidden = changes.length === 0;
  $('ts-confirm-text').textContent = t('ts_confirm', plan.moves.length);
  if (!ready) $('ts-confirm').checked = false;
  $('ts-confirm').disabled = !ready;
  $('ts-apply').disabled = !ready || !$('ts-confirm').checked;
}

const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(); };

async function renderLog() {
  let log;
  try {
    log = (await readLog(account?.uuid)).slice(-LOG_SHOWN).reverse();
  } catch (e) {
    $('ts-log').replaceChildren(el('li', { className: 'err', textContent: t('ts_err_generic', e.message) }));
    return;
  }
  $('ts-log').replaceChildren(...(log.length ? log.map((e) => el('li', {
    className: e.alert || e.ok === false ? 'err' : '',
    textContent: e.alert
      ? `${when(e.at)} · ${e.orgName} · ${t('ts_log_alert', e.alert)}`
      : e.reduce
        ? `${when(e.at)} · ${e.orgName} · ${t(`ts_log_reduce_${e.reduce}`, e.reduce === 'refused' ? (e.error || '') : allocText(e.itemAllocations))}`
        : e.buy
          ? `${when(e.at)} · ${e.orgName} · ${t(`ts_log_buy_${e.buy}`, e.buy === 'refused' ? (e.error || '') : allocText(e.itemAllocations))}`
        : `${when(e.at)} · ${e.orgName} · ${e.email}: ${tierName(e.from)} → ${tierName(e.to)} ${e.ok ? '✓' : `✗ ${e.error || ''}`}`,
  })) : [el('li', { textContent: t('ts_log_empty') })]));
}

// ---------- purchased seats: lowering only ----------
const usd = (minor) => (Number.isFinite(minor) ? `$${(minor / 100).toFixed(2)}` : '?');
const day = (iso) => (iso ? String(iso).slice(0, 10) : '?');

// {item_type: qty} → "Standard 14, Premium 23" (item types mapped through the billing read when possible).
function allocText(alloc) {
  return Object.entries(alloc || {}).map(([itemType, qty]) => {
    const a = billing?.allocations.find((x) => x.itemType === itemType);
    return `${a ? tierName(a.seatTier) : itemType} ${qty}`;
  }).join(', ');
}

function reduceWant() {
  const want = {};
  for (const input of document.querySelectorAll('#ts-reduce-rows input')) want[input.dataset.tier] = input.value.trim();
  return want;
}

function clearQuote() {
  quote = null;
  quoteSeq++;
  $('ts-reduce-quote').hidden = true;
  $('ts-reduce-errors').replaceChildren();
  $('ts-reduce-apply-row').hidden = true;
  $('ts-reduce-confirm').checked = false;
  $('ts-reduce-apply').disabled = true;
}

function reduceStatus(text, cls = 'muted') {
  const n = $('ts-reduce-status');
  n.hidden = !text;
  n.textContent = text || '';
  n.className = cls;
}

function renderReduceTable() {
  const used = billing.counts.by_seat_tier || {};
  const invites = billing.counts.pending_invites_by_seat_tier || {};
  const next = (a) => billing.scheduled?.future[a.itemType] ?? a.current;
  $('ts-reduce-sched').hidden = !billing.scheduled;
  if (billing.scheduled) $('ts-reduce-sched').textContent = t('ts_reduce_sched', day(billing.scheduled.effectiveDate), allocText(billing.scheduled.future));
  $('ts-reduce-rows').replaceChildren(...billing.allocations.map((a) => {
    const held = (used[a.seatTier] || 0) + (invites[a.seatTier] || 0);
    // Up to what is bought now: higher than scheduled undoes a scheduled reduction ($0); above bought would buy.
    const input = el('input', { type: 'number', min: String(Math.max(held, a.min)), max: String(a.current), step: '1', value: String(next(a)) });
    input.dataset.tier = a.seatTier;
    input.setAttribute('aria-label', `${tierName(a.seatTier)} ${t('ts_reduce_col_target')}`);
    input.addEventListener('input', clearQuote);
    return el('tr', {}, [
      el('td', { textContent: tierName(a.seatTier) }),
      el('td', { className: 'num', textContent: String(held) }),
      el('td', { className: 'num', textContent: String(a.current) }),
      el('td', { className: 'num', textContent: String(next(a)) }),
      el('td', {}, [input]),
    ]);
  }));
  $('ts-reduce-preview').disabled = false;
}

// Shown only to an account that can change billing. Reads its own data; a failure stays in this section.
async function loadReduce(seq) {
  billing = null;
  clearQuote();
  clearBuyQuote();
  $('ts-buy').hidden = true;
  const box = $('ts-reduce');
  box.hidden = !state.permissions?.includes(BILLING_PERM);
  if (box.hidden) return;
  $('ts-reduce-rows').replaceChildren();
  $('ts-reduce-sched').hidden = true;
  $('ts-reduce-preview').disabled = true;
  reduceStatus(t('ts_reduce_loading'));
  try {
    const b = await loadBilling(state.orgUuid);
    if (seq !== loadSeq) return;
    billing = b;
    reduceStatus('');
    renderReduceTable();
    renderBuyTable();
  } catch (e) {
    if (seq !== loadSeq) return;
    reduceStatus(t('ts_reduce_load_failed', errorText(e)), 'err');
  }
}

$('ts-reduce-preview').addEventListener('click', async () => {
  if (!state || !billing || applying) return;
  const seq = loadSeq;
  const want = reduceWant();
  clearQuote();
  const mine = quoteSeq;
  $('ts-reduce-preview').disabled = true;
  let r;
  try {
    r = await previewReduction(state.orgUuid, want, { accountUuid: account.uuid });
  } catch (e) {
    if (seq === loadSeq) { $('ts-reduce-preview').disabled = false; reduceStatus(errorText(e), 'err'); }
    return;
  }
  if (seq !== loadSeq) return;
  $('ts-reduce-preview').disabled = false;
  // The form changed while the price was fetched: this answer is for another form (R2-B4).
  if (mine !== quoteSeq || JSON.stringify(reduceWant()) !== JSON.stringify(want)) return;
  if (billingKey(r.billing) !== billingKey(billing) || countsKey(r.billing.counts) !== countsKey(billing.counts)) {
    // Someone changed purchased or scheduled seats: show the new numbers before pricing anything (R2 follow-up).
    billing = r.billing;
    renderReduceTable();
    reduceStatus(t('ts_reduce_changed'), 'warn');
    return;
  }
  billing = r.billing;
  reduceStatus('');
  if (r.plan.errors.length) { $('ts-reduce-errors').replaceChildren(...r.plan.errors.map((x) => el('li', { textContent: x }))); return; }
  if (!r.plan.changes.length) { reduceStatus(t('ts_reduce_nothing')); return; }
  $('ts-reduce-quote').hidden = false;
  $('ts-reduce-quote').textContent = t('ts_reduce_quote', usd(r.money.chargedNow), usd(r.money.now), usd(r.money.after), day(r.money.from));
  if (r.problems.length) { $('ts-reduce-errors').replaceChildren(el('li', { textContent: t('ts_reduce_problem', r.problems.join('; ')) })); return; }
  quote = quoteOf(want, r);
  $('ts-reduce-confirm-text').textContent = t('ts_reduce_confirm', day(quote.effective), allocText(quote.itemAllocations));
  $('ts-reduce-apply-row').hidden = false;
});
$('ts-reduce-confirm').addEventListener('change', () => { $('ts-reduce-apply').disabled = !quote || !$('ts-reduce-confirm').checked; });
$('ts-reduce-apply').addEventListener('click', async () => {
  if (applying || !state || !account || !quote || !$('ts-reduce-confirm').checked) return;
  // The form must still be what the preview priced.
  if (JSON.stringify(reduceWant()) !== JSON.stringify(quote.want)) { clearQuote(); return; }
  const orgUuid = state.orgUuid;
  const confirmed = quote;
  clearQuote();
  setBusy(true);
  reduceStatus(t('ts_reduce_applying'));
  let out;
  try {
    out = await applyReduction(orgUuid, confirmed, { accountUuid: account.uuid });
  } catch (e) {
    setBusy(false);
    if (await init() !== 'superseded') setStatus(errorText(e), 'err');
    return;
  }
  let text;
  let cls = 'err';
  if (out.ok) { text = t('ts_reduce_done', day(out.scheduled.effectiveDate), allocText(out.scheduled.future)); cls = 'ok'; }
  else if (out.refused?.includes('changed_since_preview')) text = t('ts_reduce_changed');
  else if (out.refused) text = t('ts_reduce_problem', out.refused.join('; '));
  else if (out.unknown) text = t('ts_reduce_unknown', [out.error, ...(out.problems || [])].filter(Boolean).join('; '));
  else text = t('ts_reduce_refused', errorText(out.error));
  if (out.logError) text += ` · ${t('ts_log_failed', out.logError)}`;
  // Outcome first, in the account box that the reload below does not clear (R1-B5 of the seat page).
  $('ts-results').replaceChildren(el('li', { className: cls, textContent: text }));
  const reloaded = await loadOrg(orgUuid);
  setBusy(false);
  if (reloaded === 'superseded') return;
  // A failed reload keeps its own reason next to the outcome (R2 follow-up).
  setStatus(reloaded === 'ok' ? text : `${text} · ${$('ts-status').textContent}`, reloaded === 'ok' ? cls : 'err');
});

// ---------- buying seats (#3844) — hidden until a live purchase is measured ----------
function buyWant() {
  const want = {};
  for (const input of document.querySelectorAll('#ts-buy-rows input')) want[input.dataset.tier] = input.value.trim();
  return want;
}

function clearBuyQuote() {
  buyQuote = null;
  buyQuoteSeq++;
  $('ts-buy-quote').hidden = true;
  $('ts-buy-errors').replaceChildren();
  $('ts-buy-apply-row').hidden = true;
  $('ts-buy-confirm').checked = false;
  $('ts-buy-apply').disabled = true;
}

function renderBuyTable() {
  $('ts-buy').hidden = !SEAT_PURCHASE_UI_ENABLED || !billing;
  if ($('ts-buy').hidden) return;
  $('ts-buy').querySelector('[data-i18n="ts_buy_note"]').textContent = t('ts_buy_note', MAX_SEATS_PER_PURCHASE);
  $('ts-buy-rows').replaceChildren(...billing.allocations.filter((a) => !a.salesManaged).map((a) => {
    const input = el('input', { type: 'number', min: String(a.current), max: String(a.current + MAX_SEATS_PER_PURCHASE), step: '1', value: String(a.current) });
    input.dataset.tier = a.seatTier;
    input.setAttribute('aria-label', `${tierName(a.seatTier)} ${t('ts_buy_col_target')}`);
    input.addEventListener('input', clearBuyQuote);
    return el('tr', {}, [
      el('td', { textContent: tierName(a.seatTier) }),
      el('td', { className: 'num', textContent: String(a.current) }),
      el('td', {}, [input]),
    ]);
  }));
  $('ts-buy-preview').disabled = false;
}

$('ts-buy-preview').addEventListener('click', async () => {
  if (!SEAT_PURCHASE_UI_ENABLED || !state || !billing || applying) return;
  const seq = loadSeq;
  const want = buyWant();
  clearBuyQuote();
  const mine = buyQuoteSeq;
  $('ts-buy-preview').disabled = true;
  let r;
  try {
    r = await previewPurchase(state.orgUuid, want, { accountUuid: account.uuid });
  } catch (e) {
    if (seq === loadSeq) { $('ts-buy-preview').disabled = false; reduceStatus(errorText(e), 'err'); }
    return;
  }
  if (seq !== loadSeq) return;
  $('ts-buy-preview').disabled = false;
  if (mine !== buyQuoteSeq || JSON.stringify(buyWant()) !== JSON.stringify(want)) return;
  if (r.plan.errors.length) { $('ts-buy-errors').replaceChildren(...r.plan.errors.map((x) => el('li', { textContent: x }))); return; }
  if (!r.plan.changes.length) { $('ts-buy-errors').replaceChildren(el('li', { textContent: t('ts_reduce_nothing') })); return; }
  $('ts-buy-quote').hidden = false;
  $('ts-buy-quote').textContent = t('ts_buy_quote', usd(r.money.chargedNow), usd(r.money.now), usd(r.money.after));
  if (r.problems.length) { $('ts-buy-errors').replaceChildren(el('li', { textContent: t('ts_buy_problem', r.problems.join('; ')) })); return; }
  buyQuote = quoteOf(want, r, 'buy');
  $('ts-buy-confirm-text').textContent = t('ts_buy_confirm', usd(buyQuote.chargedNow), allocText(buyQuote.itemAllocations));
  $('ts-buy-apply-row').hidden = false;
});
$('ts-buy-confirm').addEventListener('change', () => { $('ts-buy-apply').disabled = !buyQuote || !$('ts-buy-confirm').checked; });
$('ts-buy-apply').addEventListener('click', async () => {
  if (!SEAT_PURCHASE_UI_ENABLED || applying || !state || !account || !buyQuote || !$('ts-buy-confirm').checked) return;
  if (JSON.stringify(buyWant()) !== JSON.stringify(buyQuote.want)) { clearBuyQuote(); return; }
  const orgUuid = state.orgUuid;
  const confirmed = buyQuote;
  clearBuyQuote();
  setBusy(true);
  reduceStatus(t('ts_buy_applying'));
  let out;
  try {
    out = await applyPurchase(orgUuid, confirmed, { accountUuid: account.uuid });
  } catch (e) {
    setBusy(false);
    if (await init() !== 'superseded') setStatus(errorText(e), 'err');
    return;
  }
  let text;
  let cls = 'err';
  const detail = [out.error, ...(out.problems || [])].filter(Boolean).join('; ');
  if (out.ok) { text = t('ts_buy_done', allocText(confirmed.itemAllocations)); cls = 'ok'; }
  else if (out.refused?.includes('changed_since_preview')) text = t('ts_buy_changed');
  else if (out.refused) text = t('ts_buy_problem', out.refused.join('; '));
  else if (out.paymentPending) text = t('ts_buy_payment', detail);
  else if (out.unknown) text = t('ts_reduce_unknown', detail);
  else text = t('ts_buy_refused', errorText(out.error));
  if (out.logError) text += ` · ${t('ts_log_failed', out.logError)}`;
  $('ts-results').replaceChildren(el('li', { className: cls, textContent: text }));
  const reloaded = await loadOrg(orgUuid);
  setBusy(false);
  if (reloaded === 'superseded') return;
  setStatus(reloaded === 'ok' ? text : `${text} · ${$('ts-status').textContent}`, reloaded === 'ok' ? cls : 'err');
});

// ---------- loading ----------
// Loads one org's state. Returns 'ok', 'failed', or 'superseded' (a newer load replaced it — its
// caller must not touch the page any more, R2-B3).
async function loadOrg(orgUuid) {
  if (!account) return 'failed';
  const seq = ++loadSeq;
  state = null;
  setStatus(t('ts_loading'));
  $('ts-body').hidden = true;
  pending.clear();
  let next;
  try {
    next = await loadOrgState(orgUuid);
  } catch (e) {
    if (seq !== loadSeq) return 'superseded';
    setStatus(errorText(e), 'err');
    return 'failed';
  }
  if (seq !== loadSeq) return 'superseded';
  state = next;
  const org = account.orgs.find((o) => o.uuid === orgUuid);
  setStatus(t('ts_role', org?.name || '', roleName(org?.role || '')));
  renderSeats();
  renderTierFilter();
  renderMembers();
  renderPlan();
  await renderLog();
  if (seq !== loadSeq) return 'superseded';
  $('ts-body').hidden = false;
  await loadReduce(seq);
  if (seq !== loadSeq) return 'superseded';
  return 'ok';
}

// (Re)reads the signed-in claude.ai account, then loads the selected org if it is still one of its
// admin orgs. Reload goes through here too, so a different login is picked up (R1-B10).
async function init() {
  const seq = ++loadSeq;
  state = null;
  account = null;
  $('ts-body').hidden = true;
  $('ts-org').disabled = true;   // no org change while the account is read (R2-B1)
  setStatus(t('ts_loading'));
  let next;
  try {
    next = await loadAccount();
  } catch (e) {
    if (seq !== loadSeq) return 'superseded';
    setStatus(errorText(e), 'err');
    return 'failed';
  }
  if (seq !== loadSeq) return 'superseded';
  account = next;
  $('ts-org').disabled = applying;
  // #3781: this browser can run seat orders placed on Claude Tuner — let the poll tick look for them.
  // Orders waiting for this admin run now, not at the next alarm (R1-B8); the result shows in their list on Claude Tuner.
  if (account.orgs.length) {
    noteTeamSeatAdmin().catch(() => {});
    chrome.runtime.sendMessage({ type: 'SEAT_ORDERS_RUN' }).catch(() => {});
  }
  $('ts-who').textContent = t('ts_who', account.email || '?');
  const sel = $('ts-org');
  const prev = sel.value;
  sel.replaceChildren(...account.orgs.map((o) => el('option', { value: o.uuid, textContent: o.name })));
  $('ts-org-wrap').hidden = account.orgs.length < 2;
  if (!account.orgs.length) { setStatus(t('ts_no_orgs'), 'warn'); return 'failed'; }
  sel.value = account.orgs.some((o) => o.uuid === prev) ? prev : account.orgs[0].uuid;
  return loadOrg(sel.value);
}

function setBusy(busy) {
  applying = busy;
  for (const id of ['ts-org', 'ts-reload']) $(id).disabled = busy;
  $('ts-body').inert = busy;   // no edits while a batch runs: they would be cleared by the reload after it
}

function outcomeStatus(out) {
  const changed = out.results.filter((r) => r.ok).length;
  if (out.refused?.length) return [t('ts_refused'), 'err'];
  if (out.error) {
    const last = out.results[out.results.length - 1] || { error: out.error };
    const why = resultError(last);
    // Not knowing whether the last write landed is not "nothing changed" (R2-B4).
    return [changed || last.applied === null ? t('ts_partial', why) : t('ts_failed', why), 'err'];
  }
  if (out.quantityChanges?.length) return [t('ts_qty_changed', JSON.stringify(out.quantityChanges)), 'err'];
  if (out.recheckError) return [t('ts_recheck_failed', out.recheckError), 'err'];
  return [t('ts_done', changed), 'ok'];
}

$('ts-org').addEventListener('change', () => { $('ts-results').replaceChildren(); loadOrg($('ts-org').value); });
$('ts-filter').addEventListener('input', () => state && renderMembers());
$('ts-tier-filter').addEventListener('change', () => state && renderMembers());
$('ts-reload').addEventListener('click', () => { $('ts-results').replaceChildren(); init(); });
$('ts-confirm').addEventListener('change', renderPlan);
$('ts-clear').addEventListener('click', () => { pending.clear(); $('ts-confirm').checked = false; renderMembers(); renderPlan(); });
$('ts-apply').addEventListener('click', async () => {
  if (applying || !state || !account) return;
  const orgUuid = state.orgUuid;
  const changes = currentChanges();
  $('ts-apply').disabled = true;
  $('ts-confirm').checked = false;
  $('ts-results').replaceChildren();
  setBusy(true);
  setStatus(t('ts_applying'));
  let out;
  try {
    out = await applySeatChanges(orgUuid, changes, { accountUuid: account.uuid });
  } catch (e) {
    setBusy(false);
    // Account, admin role or permissions changed: re-read them so the page stops offering edits (R1-B9).
    if (await init() !== 'superseded') setStatus(errorText(e), 'err');
    return;
  }
  const lines = [];
  if (out.refused?.length) for (const r of out.refused) lines.push(el('li', { className: 'err', textContent: issueText(r) }));
  for (const r of out.results) {
    lines.push(el('li', { className: r.ok ? 'ok' : 'err', textContent: `${r.email}: ${tierName(r.from)} → ${tierName(r.to)} ${r.ok ? '✓' : `✗ ${resultError(r)}`}` }));
  }
  if (out.quantityChanges?.length) lines.push(el('li', { className: 'err', textContent: t('ts_qty_changed', JSON.stringify(out.quantityChanges)) }));
  if (out.recheckError) lines.push(el('li', { className: 'err', textContent: t('ts_recheck_failed', out.recheckError) }));
  if (out.logError) lines.push(el('li', { className: 'err', textContent: t('ts_log_failed', out.logError) }));
  // The outcome is shown first and stays (#ts-results sits outside #ts-body): a failed reload below
  // must not hide it or turn it into a success (R1-B5).
  $('ts-results').replaceChildren(...lines);
  const [text, cls] = outcomeStatus(out);
  // Fresh state; clears the pending changes that ran. Org switch and reload stay locked until it is
  // in, so the outcome below always belongs to the org on screen (R2-B3).
  const reloaded = await loadOrg(orgUuid);
  setBusy(false);
  if (reloaded === 'superseded') return;
  setStatus(reloaded === 'ok' ? text : `${text} · ${$('ts-status').textContent}`, reloaded === 'ok' ? cls : 'err');
});

initI18n().then(init);
