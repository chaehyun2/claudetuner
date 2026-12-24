// Recommendation card, plan fitness matrix, review nudge, and dashboard nudge for the popup.
// Leaf domain (does not call org-selector/prediction). Imports shared state + selectors, pure
// helpers, and the auth fetch wrapper; i18n `t` and CT_CONFIG are globals from classic scripts.
import { state, primaryPlanFor } from './state.js';
import { applyCollapseState } from './collapsible.js';
import { escHtml, _fmIcon, dashboardUrl, recType, planDisplayName } from './util.js';
import { _authedFetch } from './auth.js';
import { isServerSyncStalled } from '../bg/server-reach.js';
import { extTokenEmailRaw } from '../bg/ext-token-claims.js';
import { recDismissActive } from '../bg/rec-dismiss.js';
import { BILLDAY_MANAGED_KEY, billdayManagesOrg } from '../bg/billday-managed.js';
import { REVIEW_NUDGE_KEY, REVIEW_ACTION_CLICKED, REVIEW_ACTION_DISMISSED, REVIEW_ACTION_CONFIRMED, REVIEW_EVENT_SHOWN, REVIEW_EVENT_CLICKED, REVIEW_EVENT_DISMISSED, reviewNudgeDue, reviewFollowupDue, recordReviewNudgeAction } from '../bg/review-nudge.js';

const _planApiToLabel = { pro_monthly: 'Pro', max_5x_monthly: 'Max 5x', max_20x_monthly: 'Max 20x' };

// Normalize a plan value (server canonical label like "Max 20x" or api id like "max_20x_monthly")
// to a known canonical label, or null when absent/unrecognized. Returning null for unknown
// strings means the stale-plan guard only fires on a CONFIDENT mismatch (both sides are known
// labels and differ) — an unrecognized/new tier never causes a valid rec to be suppressed.
// ChatGPT tiers are included so the guard actually fires for ChatGPT recs too. 'Pro' is shared
// with Claude, which is harmless: both sides of a comparison always come from the same org, so a
// ChatGPT 'Pro' is only ever compared against another ChatGPT plan.
const _KNOWN_PLANS = ['Free', 'Pro', 'Team Standard', 'Team Premium', 'Max 5x', 'Max 20x', 'Enterprise',
  'Go', 'Plus', 'Pro 5x', 'Pro 20x', 'Pro 25x', 'Team', 'Business'];
const _canonPlan = (p) => {
  if (p == null) return null;
  const v = _planApiToLabel[p] || p;
  return _KNOWN_PLANS.includes(v) ? v : null;
};

// === REC PENDING SUPPRESSION: BEGIN (pinned by test/rec-pending-suppress-guard.mjs) ===
// Suppress a rec the user has ALREADY acted on. `pendingPlan` must come from the SAME provider as
// `rec` — see the caller note in ui/org-selector.js.
//
// 🔴 Both sides go through _canonPlan(). The two providers hand us the pending plan in DIFFERENT
// shapes: Claude stores an API id (`max_5x_monthly`, from subscription.pending_plan) and ChatGPT
// stores an already-display label (`Plus`, from bg/collect-chatgpt.js). The old comparison did a
// bare `_planApiToLabel[pendingPlan]` lookup, which is an API-id→label map — so a ChatGPT 'Plus'
// missed it and returned undefined, and the rec was never suppressed even when the right value was
// passed in. Canonicalizing both sides accepts either shape.
//
// A null canon means "unrecognized tier", NOT "no pending change" — requiring `pendingCanon` to be
// truthy keeps two unknown strings from comparing equal (null === null) and suppressing a valid rec.
export function _shouldSuppressRec(rec, pendingPlan) {
  const recTo = rec.to_plan || rec.toPlan;
  // The user's own "not now" / "don't show again", for as long as the SERVER said it lasts
  // (bg/rec-dismiss.js). Without this the card is only hidden until the popup is reopened (#1004).
  // Claude-scoped via the same `rec.provider || 'claude'` convention bg/rec-notice.js uses: the two
  // dismiss buttons refuse to run for any other provider, so their record must not silence one.
  if ((rec.provider || 'claude') === 'claude' && recDismissActive(state.recDismiss)) return true;
  // Suppress if same as just-executed plan change in this session
  if (state.planChangedTo && recTo === state.planChangedTo) return true;
  // Suppress if recommended plan matches an already scheduled pending plan
  const pendingCanon = _canonPlan(pendingPlan);
  if (pendingCanon && _canonPlan(recTo) === pendingCanon) return true;
  return false;
}
// === REC PENDING SUPPRESSION: END ===

const FM_CACHE_TTL = 8 * 3600000; // 8h
const FM_WINDOWS = ['24h', '7d', '14d'];

function renderFitnessMatrix(data) {
  const section = document.getElementById('fitness-section');
  const content = document.getElementById('fm-content');
  if (!section || !content || !data || !data.plans || !data.plans.length) {
    if (section) section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  applyCollapseState(section, 'fitness');

  let html = '<table class="fm-table"><thead><tr>';
  html += '<th>' + t('fm_col_plan') + '</th>';
  for (const w of FM_WINDOWS) html += '<th>' + t('fm_window_' + w).replace('\n', '<br>') + '</th>';
  html += '</tr></thead><tbody>';

  for (const plan of data.plans) {
    const isRef = plan.ref;
    html += '<tr' + (isRef ? ' class="fm-ref"' : '') + '>';
    // Plan name + badges (provider-aware: ChatGPT 'Pro 5x' reads 'Pro 100', #3556)
    html += '<td>' + escHtml(planDisplayName(plan.name, data.provider));
    // No "recommended" badge: the rec card above is the one verdict. The table's own pick (the
    // server's `rec_plan`) called a 'tight' (>65%) current plan unfit and badged a pricier tier the
    // card was telling the user not to buy.
    if (!isRef && plan.name === data.current_plan) {
      html += '<span class="fm-badge fm-badge-current">' + t('fm_badge_current') + '</span>';
    }
    if (isRef) {
      html += '<span class="fm-badge fm-unknown">' + t('fm_ref') + '</span>';
    }
    html += '</td>';
    // Windows
    for (const w of FM_WINDOWS) {
      const cell = plan.windows && plan.windows[w];
      if (!cell) {
        html += '<td><span class="fm-icon fm-unknown">\u2014</span></td>';
        continue;
      }
      const m = _fmIcon(cell.level);
      let title = t(m.label);
      if (cell.projected != null) title += ' (' + Math.round(cell.projected) + '%)';
      if (cell.partial) title += ' *';
      // Show wait time for exceeded/tight cells on current plan
      if (plan.name === data.current_plan && data.wait_total && data.wait_total.total > 0 && (cell.level === 'exceeded' || cell.level === 'tight')) {
        const wt = data.wait_total;
        const _fmW = (m) => { const h = Math.floor(m/60); const mm = m%60; return h > 0 ? h + 'h ' + mm + 'm' : mm + 'm'; };
        title += '\n' + t('fm_wait_time') + ': ' + _fmW(wt.total);
      }
      html += '<td><span class="fm-icon ' + m.cls + '" title="' + escHtml(title) + '">' + m.icon + '</span></td>';
    }
    html += '</tr>';
  }
  html += '</tbody></table>';
  // Legend + view reasons
  const legend = [
    { cls: 'fm-exceeded', icon: '\u2715', label: t('fm_lv_exceeded') },
    { cls: 'fm-tight',    icon: '\u2713', label: t('fm_lv_tight') },
    { cls: 'fm-fit',      icon: '\u2713', label: t('fm_lv_fit') },
    { cls: 'fm-overspend',icon: '\u2193', label: t('fm_lv_overspend') },
    { cls: 'fm-unknown',  icon: '\u2014', label: t('fm_nodata') },
  ];
  html += '<div class="fm-legend"><div class="fm-legend-items">';
  for (const l of legend) {
    html += '<span class="fm-legend-item"><span class="fm-icon ' + l.cls + '">' + l.icon + '</span>' + l.label + '</span>';
  }
  html += '</div><a href="' + dashboardUrl(state.selectedOrgId) + '" target="_blank">' + t('fm_reason') + ' →</a></div>';
  content.innerHTML = html;
}

/**
 * Which table the section should hold RIGHT NOW, from what is selected — 'claude', 'none', or a
 * ChatGPT key `cg|<Tuner account>|<org>|<plan>`. One section, many async loaders (the Claude table,
 * a ChatGPT table per org, refreshes on resize/language change): each loader draws only while this
 * still names the view it was started for, so a late answer for the org, plan or account the user
 * has left can never paint over the current one — and a refresh of the SAME view never voids an
 * answer still in flight (#3556 R1, R2: a global "latest request" ticket did exactly that).
 */
export function fmView() {
  const org = state.selectedOrgId ? (state.collectedOrgs || []).find((o) => o.uuid === state.selectedOrgId) : null;
  if (org && org.provider === 'chatgpt') return ['cg', state.syncEmail || '', org.uuid, org.plan || ''].join('|');
  if (org && ((org.provider || 'claude') !== 'claude' || /Enterprise/i.test(org.plan || ''))) return 'none';
  return 'claude';
}

export async function loadFitnessMatrix() {
  const section = document.getElementById('fitness-section');
  if (!section) return;
  // A ChatGPT org has its own table (#3556), a Gemini/Enterprise org none.
  // (selectOrg loads the ChatGPT table itself, with the card it just drew; this path is the refresh.)
  const view = fmView();
  if (view !== 'claude') {
    const org = (state.collectedOrgs || []).find((o) => o.uuid === state.selectedOrgId);
    if (view.startsWith('cg|')) loadChatgptFitnessMatrix(org.uuid, org.plan);
    else section.classList.add('hidden');
    return;
  }
  const live = () => fmView() === 'claude';

  // Need user email from lastStatus
  const { lastStatus, fitnessCache } = await new Promise(r =>
    chrome.storage.local.get({ lastStatus: null, fitnessCache: null }, r)
  );
  const email = lastStatus?.snapshot?.user_email;
  const plan = lastStatus?.snapshot?.plan || '';
  // Enterprise users don't need fitness matrix
  if (!email || plan.toLowerCase().includes('enterprise')) {
    return;
  }

  if (!live()) return;
  // Show cached data immediately
  // renderFitnessMatrix shows the section itself, and hides it for an empty table — callers must
  // not un-hide after it, or an empty Claude table leaves the previous org's table up (deploy-1.59.2 B2).
  if (fitnessCache && fitnessCache.data) renderFitnessMatrix(fitnessCache.data);

  // Check if cache is fresh
  if (fitnessCache && fitnessCache.fetched_at && (Date.now() - fitnessCache.fetched_at < FM_CACHE_TTL)) {
    return; // Cache is fresh, no need to fetch
  }

  // Fetch from server
  try {
    const cfg = await new Promise(r =>
      chrome.storage.sync.get({ serverUrl: CT_CONFIG.DEFAULT_SERVER_URL }, r)
    );
    if (!cfg.serverUrl) return;

    const res = await _authedFetch(cfg, cfg.serverUrl + '/api/snapshots/fitness?user_email=' + encodeURIComponent(email));
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.plans) return;

    chrome.storage.local.set({ fitnessCache: { data, fetched_at: Date.now() } });
    if (!live()) return;
    renderFitnessMatrix(data);
  } catch (e) {
    // Silently fail — cached data (if any) is already shown
  }
}

/** No table for this org (Gemini, Enterprise). Loads still in flight see fmView() !== theirs. */
export function hideFitnessMatrix() {
  const section = document.getElementById('fitness-section');
  if (section) section.classList.add('hidden');
}

/**
 * Claude org selected again from the org switcher: draw the Claude table from its cache, else hide
 * whatever the section still holds. A Claude load already in flight still draws when it lands.
 */
export function showClaudeFitnessCache() {
  chrome.storage.local.get({ fitnessCache: null }, (fc) => {
    const section = document.getElementById('fitness-section');
    if (!section || fmView() !== 'claude') return;
    if (fc.fitnessCache?.data) renderFitnessMatrix(fc.fitnessCache.data);
    else section.classList.add('hidden');
  });
}

// === ChatGPT plan fitness (#3556 stage 2) ===
// The server draws it (/api/snapshots/fitness?provider=chatgpt, services/fitness-service.ts — a port
// of the dashboard's table on the same raw snapshots) for ONE ChatGPT org. Cached per Tuner account,
// org AND plan: another account's, org's or plan's table must never show here.
const FM_CG_CACHE_KEY = 'fitnessCacheCg';
const FM_CG_CACHE_MAX = 20; // entries kept (account × org × plan)

// Writes are read-modify-write of one object, so two answers landing together (two orgs) both read
// the same old map and the second set() dropped the first one's entry (#3580). One queue per popup
// serialises them: each write reads what the previous one stored.
// A write that throws, or a storage call that never settles, must not stall every later write: each
// step is bounded (FM_CG_WRITE_MAX_MS) and its failure only drops THAT entry (R1 of the fix).
// A step that timed out is abandoned: if its get() settles later it must not set() the old map it
// read over what later steps stored (R2 of the fix).
const FM_CG_WRITE_MAX_MS = 5000;
let fmCgWriteQueue = Promise.resolve();
function fmCgCacheWrite(key, data) {
  let abandoned = false;
  const step = async () => {
    const cur = await chrome.storage.local.get({ [FM_CG_CACHE_KEY]: {} });
    if (abandoned) return;
    const entries = Object.entries({ ...(cur?.[FM_CG_CACHE_KEY] || {}), [key]: { data, fetched_at: Date.now() } })
      .sort((x, y) => (y[1].fetched_at || 0) - (x[1].fetched_at || 0)).slice(0, FM_CG_CACHE_MAX);
    await chrome.storage.local.set({ [FM_CG_CACHE_KEY]: Object.fromEntries(entries) });
  };
  const bounded = () => Promise.race([step(), new Promise((r) => setTimeout(() => { abandoned = true; r(); }, FM_CG_WRITE_MAX_MS))]);
  fmCgWriteQueue = fmCgWriteQueue.then(bounded).catch(() => {});
  return fmCgWriteQueue;
}

const fmCgInflight = new Map(); // cache key → Promise<table | null>

/** One server GET for (account, org, plan) → the ChatGPT table (cached here, once), or null. */
async function fetchChatgptFitness(email, orgId, plan, key) {
  const cfg = await new Promise((r) => chrome.storage.sync.get({ serverUrl: CT_CONFIG.DEFAULT_SERVER_URL }, r));
  if (!cfg.serverUrl) return null;
  const qs = 'user_email=' + encodeURIComponent(email) + '&provider=chatgpt&org=' + encodeURIComponent(orgId)
    + '&plan=' + encodeURIComponent(plan || '');
  const res = await _authedFetch(cfg, cfg.serverUrl + '/api/snapshots/fitness?' + qs);
  if (!res.ok) return null;
  const data = await res.json();
  // Only a ChatGPT answer: an older worker ignores provider=chatgpt and returns the CLAUDE table,
  // which must be neither drawn nor cached for 8h under this org (deploy-1.59.2 B1).
  if (!data || data.provider !== 'chatgpt' || !Array.isArray(data.plans)) return null;
  // Keyed by what was ASKED (account, org, plan), so a late answer can only fill its own slot.
  fmCgCacheWrite(key, data);
  return data;
}

export async function loadChatgptFitnessMatrix(orgId, plan) {
  const section = document.getElementById('fitness-section');
  if (!section || !orgId) return;
  // The view this load is for — this org, this plan, the current Tuner account. Nothing is drawn
  // once the selection, the org's plan or the account (state.syncEmail, kept live by popup.js) moves.
  const myView = fmView();
  if (myView !== ['cg', state.syncEmail || '', orgId, plan || ''].join('|')) return;
  const live = () => fmView() === myView;
  const store = await new Promise((r) => chrome.storage.local.get({ [FM_CG_CACHE_KEY]: {}, extToken: null }, r));
  if (!live()) return;
  // The Tuner account the rows are stored under = the ext_token identity, spelled exactly as the
  // token carries it (the server compares it to the token byte for byte — state.syncEmail is
  // lowercased). No token = no table: falling back to another address (lastStatus) re-showed a
  // previous account's cached table after the new token was rejected, and its GET could only 401
  // (deploy-1.59.2 R4-B1, #3588).
  const email = extTokenEmailRaw(store.extToken);
  if (!email) { section.classList.add('hidden'); return; }
  // The token can change while this load is out — even only in letter case, which state.syncEmail
  // (lowercased, in fmView) does not see. Draw only while it still names the account asked for (R4-B2).
  const sameToken = async () => extTokenEmailRaw((await chrome.storage.local.get({ extToken: null })).extToken) === email;
  const draw = renderFitnessMatrix;
  const key = [email || '', orgId, plan || ''].join('|');
  const hit = (store[FM_CG_CACHE_KEY] || {})[key];
  // Nothing on screen may belong to a previous org: show this org's cached table or none.
  if (hit && hit.data) draw(hit.data);
  else section.classList.add('hidden');
  if (hit && hit.fetched_at && Date.now() - hit.fetched_at < FM_CACHE_TTL) return;
  try {
    // Loads of the same (account, org, plan) share the request in flight: restoring a multi-org
    // ChatGPT view asked the same GET and wrote the cache once per caller (#3587).
    let answer = fmCgInflight.get(key);
    if (!answer) {
      answer = fetchChatgptFitness(email, orgId, plan, key).finally(() => fmCgInflight.delete(key));
      fmCgInflight.set(key, answer);
    }
    const data = await answer;
    if (!data) return;
    if (live() && await sameToken() && live()) draw(data); // an empty `plans` hides the section
  } catch (e) {
    // Silently fail — this org's cached table (if any) is already shown
  }
}

export function checkReviewNudge() {
  chrome.storage.local.get({ [REVIEW_NUDGE_KEY]: null, ct_review_followup_for: null }, (store) => {
    const rn = store[REVIEW_NUDGE_KEY];
    const followup = reviewFollowupDue(rn, { snapshot: state.currentSnapshot,
      promptedFor: store.ct_review_followup_for });
    if (!followup && !reviewNudgeDue(rn, { snapshot: state.currentSnapshot })) return;

    const el = document.getElementById('review-nudge');
    el.style.display = 'flex';
    document.getElementById('review-nudge-text').textContent = t(followup ? 'review_nudge_followup' : 'review_nudge_text');
    const link = document.getElementById('review-nudge-link');
    link.style.display = followup ? 'none' : '';
    link.textContent = t('review_nudge_cta');
    if (followup) chrome.storage.local.set({ ct_review_followup_for: rn.clicked_at });
    sendGAEvent(REVIEW_EVENT_SHOWN, { source: 'popup' });

    link.addEventListener('click', () => {
      sendReviewNudgeAction(REVIEW_ACTION_CLICKED);
      sendGAEvent(REVIEW_EVENT_CLICKED, { source: 'popup' });
    });
    document.getElementById('review-nudge-close').addEventListener('click', () => {
      el.style.display = 'none';
      if (!followup) {
        sendReviewNudgeAction(REVIEW_ACTION_DISMISSED);
        sendGAEvent(REVIEW_EVENT_DISMISSED, { source: 'popup' });
      }
    });
    document.getElementById('review-nudge-confirm').addEventListener('click', () => {
      el.style.display = 'none';
      sendReviewNudgeAction(REVIEW_ACTION_CONFIRMED);
      sendGAEvent('review_nudge_confirmed', { source: 'popup' });
    });
  });
}

function sendReviewNudgeAction(action) {
  recordReviewNudgeAction(action, {
    storage: chrome.storage.local,
    getConfig: () => new Promise((r) =>
      chrome.storage.sync.get({ serverUrl: CT_CONFIG.DEFAULT_SERVER_URL }, r)),
    authedFetch: _authedFetch,
  });
}

export function showRecFeedback(recType) {
  if (!recType) return;
  chrome.storage.local.get({ ['ct_rec_fb_' + recType]: false }, (r) => {
    if (r['ct_rec_fb_' + recType]) return;
    const toast = document.getElementById('rec-feedback-toast');
    if (!toast) return;
    const actions = document.getElementById('rft-actions');
    const question = document.getElementById('rft-question');
    const share = document.getElementById('rft-share');
    const closeBtn = document.getElementById('rft-close');
    const yesBtn = document.getElementById('rft-yes');
    const noBtn = document.getElementById('rft-no');
    if (!actions || !question || !share || !closeBtn || !yesBtn || !noBtn) return;
    toast.style.display = 'block';
    toast.style.position = 'relative';
    actions.style.display = 'flex';
    question.style.display = 'block';
    share.style.display = 'none';
    closeBtn.onclick = () => {
      toast.style.display = 'none';
      sendGAEvent('rec_toast_close');
    };
    question.textContent = t('rec_fb_question');
    yesBtn.textContent = '👍 ' + t('rec_fb_yes');
    noBtn.textContent = t('rec_fb_no');

    const autoHide = setTimeout(() => { toast.style.display = 'none'; }, 10000);

    yesBtn.onclick = () => {
      clearTimeout(autoHide);
      sendGAEvent('rec_feedback_yes');
      chrome.storage.local.set({ ['ct_rec_fb_' + recType]: true });
      actions.style.display = 'none';
      question.style.display = 'none';
      share.style.display = 'block';
      const shareText = document.getElementById('rft-share-text');
      const review = document.getElementById('rft-review');
      const twitter = document.getElementById('rft-twitter');
      const copy = document.getElementById('rft-copy');
      if (shareText) shareText.textContent = t('rec_fb_share');
      if (review) { review.textContent = t('rec_fb_review'); review.onclick = () => { sendGAEvent('rec_share_review'); }; }
      if (twitter) twitter.href = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent('Claude Tuner helped me optimize my Claude AI plan! Try it free: https://claudetuner.com #Claude #ClaudeTuner');
      if (copy) { copy.textContent = t('rec_fb_copy'); copy.onclick = () => { navigator.clipboard.writeText('https://claudetuner.com'); copy.textContent = 'Copied!'; }; }
      setTimeout(() => { toast.style.display = 'none'; }, 15000);
    };

    noBtn.onclick = () => {
      clearTimeout(autoHide);
      sendGAEvent('rec_feedback_no');
      chrome.storage.local.set({ ['ct_rec_fb_' + recType]: true });
      toast.style.display = 'none';
    };
  });
}

// provider: which org's rec this is. Plan-change EXECUTION is Claude-only (bg/plan.js drives
// claude.ai's subscription API), so a non-Claude rec renders as advice with no action button.
// #3868 B2-d: on a subscription Auto Bill Saver manages, the execute button steps aside for 「구독료 자동 절약이 관리 중」
// (bg/billday-managed.js — the last state read; bg/plan.js refuses a press too). Async after the render: the latest
// render wins (a render for another org or provider since then drops this answer).
let _billdaySeq = 0;
function _applyBilldayManaged(isClaude) {
  const seq = ++_billdaySeq;
  const note = document.getElementById('smart-rec-billday');
  if (note) note.classList.add('hidden');
  if (!isClaude) return;
  const shownOrg = state.selectedOrgId || null;
  chrome.storage.local.get(BILLDAY_MANAGED_KEY, (r) => {
    if (seq !== _billdaySeq || !billdayManagesOrg(r?.[BILLDAY_MANAGED_KEY], shownOrg)) return;
    document.getElementById('smart-rec-btn')?.classList.add('hidden');
    if (note) note.classList.remove('hidden');
  });
}

export function _renderRecommendation(rec, provider, basisPlan) {
  if (!rec) return;
  const recProvider = provider || rec.provider || 'claude';
  state.recProvider = recProvider;
  const recEl = document.getElementById('recommendation');
  if (!recEl) return;

  // insufficient_data is a distinct state from "adequate": the utilization signal is missing, so
  // there is nothing to advise. Hide the row entirely rather than implying the plan is a good fit
  // — and never let it reach the actionable branch (docs/SPEC-chatgpt-plan-rec.md).
  // Read via recType(): this rec arrives from the extension shim, which moves `type` to
  // `rec_type` for exactly the to_plan-less recs — a bare rec.type is undefined here.
  if (recType(rec) === 'insufficient_data') {
    const row = document.getElementById('recommendation-row');
    if (row) row.classList.add('hidden');
    const detail = document.getElementById('smart-rec-detail');
    if (detail) detail.classList.add('hidden');
    return;
  }

  // Stale-plan guard: a cached actionable rec whose basis plan no longer matches the
  // user's current plan (e.g. they changed plans since the rec was computed; server
  // 24h-throttle + snapshot dedup can leave the prior rec cached) must NOT be shown —
  // otherwise e.g. a Max 20x user sees a stale "upgrade to Max 5x" card. Only suppress
  // on a confident mismatch (both sides resolve to known canonical labels and differ);
  // if either is unknown we render as before (no regression).
  // ⚠️ The basis plan must come from the SAME org/provider the rec was computed for.
  // state.currentPlan is refreshed from the PRIMARY (Claude) snapshot in render.js and is NOT
  // updated when a non-Claude org is selected — org-selector only swaps the displayed plan text.
  // Comparing a ChatGPT rec against it made a Claude Pro + ChatGPT Plus user's real
  // Plus→Go recommendation look "stale" ('Plus' !== 'Pro'), silently degrading it to
  // "current plan ok". Callers that render a specific org pass that org's plan explicitly;
  // the Claude/primary path passes nothing and keeps the original behaviour.
  const _recFromPlan = _canonPlan(rec.from_plan || rec.fromPlan);
  // 🔴 The fallback is Claude-only (primaryPlanFor, ui/state.js). `basisPlan` is null exactly when
  // a provider org reports no plan, and reading state.currentPlan there compared a ChatGPT rec
  // against the CLAUDE plan: a cached "Free → Go" card plus Claude Max 5x resolved to a mismatch
  // and rendered "current plan ok" — a false all-clear over a real upgrade (#1433 ④). With an
  // unknown basis `_curPlan` is null, `_planStale` requires BOTH sides known, so the rec renders
  // as computed. That is the documented intent one comment above: suppress only on a CONFIDENT
  // mismatch.
  const _curPlan = _canonPlan(basisPlan != null ? basisPlan : primaryPlanFor(recProvider));
  const _planStale = _recFromPlan != null && _curPlan != null && _recFromPlan !== _curPlan;
  if (_planStale) {
    recEl.textContent = t('current_plan_ok');
    recEl.style.color = 'var(--text-primary)';
    const detail = document.getElementById('smart-rec-detail');
    if (detail) detail.classList.add('hidden');
    return;
  }

  const _type = recType(rec);
  const isActionable = (_type === 'upgrade' || _type === 'downgrade') && rec.to_plan;
  if (isActionable) {
    const isUpgrade = _type === 'upgrade';
    // Non-Claude recs (ChatGPT) surface the target plan in the row itself
    // ("Plus로 다운그레이드 추천"): their #smart-rec-detail carries no working execute/dismiss
    // buttons and no cost line, only a reason that duplicates the target — so the row is the only
    // place the plan should appear. Claude keeps the plain title + its actionable detail block.
    let _target = null;
    if (recProvider !== 'claude' && rec.to_plan) {
      const _label = planDisplayName(rec.to_plan, recProvider);
      _target = _label ? _label.charAt(0).toUpperCase() + _label.slice(1) : null;
    }
    const _recColor = isUpgrade
      ? (rec.urgency === 'urgent' ? '#dc2626' : '#d97706')
      : '#059669';
    if (_target) {
      // Highlight the target plan as a filled chip so it stands out in the row
      // ("[Plus] 으로 다운그레이드 추천"). Split the localized template on a private-use sentinel
      // substituted for {0}, then rebuild with an escaped chip span (template + target both escaped).
      const SENT = String.fromCharCode(0xE000); // unique sentinel, never in i18n text
      const _parts = t(isUpgrade ? 'opt_upgrade_to' : 'opt_downgrade_to', SENT).split(SENT);
      const _chip = '<span style="background:' + _recColor + ';color:#fff;padding:0 6px;border-radius:4px;font-weight:700">' + escHtml(_target) + '</span>';
      let _recHtml = _parts.map(escHtml).join(_chip);
      // ChatGPT plan changes can't be executed from the extension (no API, unlike Claude), so
      // append a link to ChatGPT's subscription page instead of a Claude-style execute button.
      if (recProvider === 'chatgpt') {
        _recHtml += ' <a href="https://chatgpt.com/#pricing" target="_blank" rel="noopener" style="color:' + _recColor + ';font-weight:600;white-space:nowrap">' + escHtml(t('rec_change_link')) + '</a>';
      }
      recEl.innerHTML = _recHtml;
    } else {
      recEl.textContent = t(isUpgrade ? 'opt_upgrade' : 'opt_downgrade');
    }
    recEl.style.color = _recColor;

    const detail = document.getElementById('smart-rec-detail');
    if (detail) {
      // Claude: show the actionable detail (reason + execute/dismiss buttons). Non-Claude: the
      // target plan is already in the row and the detail has no working buttons/cost — showing it
      // would only render a redundant reason line + empty padding, so hide it.
      if (recProvider === 'claude') detail.classList.remove('hidden');
      else detail.classList.add('hidden');
    }

    const reasonEl = document.getElementById('smart-rec-reason');
    if (reasonEl) {
      if (rec.reason_key && rec.reason_args) {
        reasonEl.textContent = t(rec.reason_key, ...(rec.reason_args || []));
      } else if (rec.text_key) {
        const translated = t(rec.text_key);
        reasonEl.textContent = translated !== rec.text_key ? translated : (rec.text || '');
      } else {
        reasonEl.textContent = rec.text || '';
      }
    }

    const costEl = document.getElementById('smart-rec-cost');
    if (costEl) {
      if (rec.from_cost != null && rec.to_cost != null) {
        costEl.textContent = isUpgrade
          ? t('opt_cost_up', rec.from_cost, rec.to_cost, rec.cost_diff)
          : t('opt_cost_down', rec.from_cost, rec.to_cost, rec.cost_diff);
      } else {
        costEl.textContent = '';
      }
    }

    const btn = document.getElementById('smart-rec-btn');
    if (btn) {
      // Only Claude can be changed from here. Showing this button for a ChatGPT rec would fire a
      // claude.ai plan change from a ChatGPT recommendation — wrong provider, wrong plan.
      if (recProvider === 'claude') {
        btn.classList.remove('hidden');
        btn.textContent = t(isUpgrade ? 'opt_upgrade_btn' : 'opt_downgrade_btn', planDisplayName(rec.to_plan));
        btn.style.background = isUpgrade ? '#d97706' : '#059669';
      } else {
        btn.classList.add('hidden');
      }
    }

    _applyBilldayManaged(recProvider === 'claude');

    // Dismiss/mute persist through the Claude-only /api/snapshots/dismiss cooldown. The ChatGPT
    // engine has no dismiss state (getChatgptRecommendation), so for a ChatGPT/Gemini rec these
    // buttons were no-ops: clicking one showed a misleading "current plan ok" and the rec came
    // straight back on the next collection. Show them only where they actually work — like the
    // execute button above, which is already Claude-gated.
    const dismissBtn = document.getElementById('smart-rec-dismiss');
    const muteBtn = document.getElementById('smart-rec-mute');
    if (recProvider === 'claude') {
      if (dismissBtn) { dismissBtn.classList.remove('hidden'); dismissBtn.textContent = t('opt_dismiss'); }
      if (muteBtn) { muteBtn.classList.remove('hidden'); muteBtn.textContent = t('rec_mute'); }
    } else {
      if (dismissBtn) dismissBtn.classList.add('hidden');
      if (muteBtn) muteBtn.classList.add('hidden');
    }
  } else {
    let displayText = rec.text || '';
    // A cooled-down downgrade keeps its original text_key (plan-auto reads it, #2412) while the
    // verdict shown is "fits" — translate what is shown, not the hidden verdict (#2799).
    const shownKey = rec.cooled_from === 'downgrade' ? 'rec_good' : rec.text_key;
    if (shownKey) {
      const translated = t(shownKey);
      if (translated !== shownKey) displayText = translated;
    }
    if (rec.data_days != null && rec.min_days != null && rec.data_days < rec.min_days) {
      displayText = t('opt_data_collecting', rec.data_days, rec.min_days);
    }
    recEl.textContent = displayText;

    // Was an inline `rec.rec_type || rec.type` — the sprinkled form the shared helper replaces.
    const typeColors = { upgrade: '#d97706', downgrade: '#059669', high: '#ef4444', adequate: '#854d0e', good: 'var(--text-primary)', collecting: '#6b7280', nodata: '#6b7280' };
    recEl.style.color = typeColors[_type] || 'var(--text-primary)';
    const detail = document.getElementById('smart-rec-detail');
    if (detail) detail.classList.add('hidden');
  }
}

const DASH_NUDGE_MAX_SHOWS = 3;
const DASH_NUDGE_DAY_MS = 24 * 60 * 60 * 1000;
// 🔴 The cap used to be three POPUP OPENS with no clock, so it burned out in the first minutes
// after install — three opens takes no time at all. That is the worst possible timing for this
// audience: they are, by definition, people who have not yet found a reason to open the dashboard.
// The two gates below are what turn "3 shows" into "3 shows spread over about three weeks".
const DASH_NUDGE_MIN_AGE_MS = 3 * DASH_NUDGE_DAY_MS;                          // never on a fresh install
const DASH_NUDGE_GAP_MS = [7 * DASH_NUDGE_DAY_MS, 14 * DASH_NUDGE_DAY_MS];    // → ≈ D+3 / +10 / +24
// Rotate the wording: the same sentence three times is what gets tuned out fastest.
const DASH_NUDGE_KEYS = ['dash_nudge_paid', 'dash_nudge_paid_2', 'dash_nudge_paid_3'];

export async function maybeShowDashNudge() {
  if (state.dashNudgeEvaluated) return; // evaluate once per popup open
  // Claimed SYNCHRONOUSLY: two renders in the same tick must not both evaluate and both burn a
  // show. Handed back below if we bail on a server-block state.
  state.dashNudgeEvaluated = true;
  const el = document.getElementById('dash-nudge');
  if (!el) return;
  // Ask the ONE predicate that owns "is our data reaching the server". Naming states here is how
  // this check ended up incomplete three rounds running — see bg/server-reach.js.
  const stalled = await isServerSyncStalled();
  chrome.storage.local.get({
    dashNudge: { done: false, shows: 0, lastShownAt: 0 }, dashNudgeServer: null,
  }, (r) => {
    const st = (r && r.dashNudge) || { done: false, shows: 0, lastShownAt: 0 };
    if (st.done) return;
    // 🔴 Say NOTHING while this install cannot reach the server, and do not spend a show on it.
    // Two separate reasons, either one sufficient:
    //   - It would be a lie. "See your trends on the dashboard" points at data that stopped
    //     arriving; what they would find there is stale.
    //   - It competes with the one action that matters. The popup already renders the auth-blocked
    //     login CTA right above this, and a second, softer call to action next to it dilutes it.
    // Returning BEFORE the counter is touched means the nudge resumes intact once they recover,
    // rather than having burnt a rung on a day it could not have worked. (Cross-cutting review:
    // each feature was correct alone; only together did the popup end up saying both at once.)
    // 🔴 HAND THE EVALUATION BACK when we bail on a block state. Keeping it spent meant a popup
    // that was open when the user logged in could neither show nor retire the banner until it was
    // reopened — the one evaluation had been consumed by a state that is now gone. Giving it back
    // (rather than claiming it late) keeps the same-tick double-evaluation guard intact. (Codex.)
    if (stalled) { state.dashNudgeEvaluated = false; return; }
    const srv = r && r.dashNudgeServer;
    // No server verdict yet → stay quiet. Absence means "we don't know", and this banner tells the
    // user they are on a paid plan; saying that to a free user is worse than saying nothing.
    if (!srv || !srv.paid) return;
    // They opened the dashboard — on ANY device, which is the whole reason this fact comes from the
    // server. The nudge has served its purpose; retire it instead of waiting out the cap.
    if (!srv.neverVisited) { chrome.storage.local.set({ dashNudge: { ...st, done: true } }); return; }

    const now = Date.now();
    // 🔴 The trailing 'Z' is required, same as reviewNudgeDue (bg/review-nudge.js): D1 `datetime()` renders UTC
    // with no timezone marker, so parsing it bare reads as LOCAL time and skews the age gate by up
    // to a day depending on the user's offset.
    const firstSeen = srv.firstSeenAt ? new Date(srv.firstSeenAt + 'Z').getTime() : 0;
    if (firstSeen && now - firstSeen < DASH_NUDGE_MIN_AGE_MS) return;   // too new to be nudged
    const shows = (st.shows || 0) + 1;
    const gap = DASH_NUDGE_GAP_MS[(st.shows || 0) - 1];
    if (st.lastShownAt && gap && now - st.lastShownAt < gap) return;    // not due yet

    // #3370: never next to the personal auto-optimization banner, even when this callback lands after it showed.
    const pap = document.getElementById('pap-nudge');
    if (pap && !pap.classList.contains('hidden')) return;
    const label = el.querySelector('[data-i18n]');
    if (label) {
      const key = DASH_NUDGE_KEYS[Math.min(shows, DASH_NUDGE_KEYS.length) - 1];
      label.setAttribute('data-i18n', key);
      label.textContent = t(key);
    }
    el.classList.remove('hidden');
    // Stop showing after the cap even if the user never interacts.
    chrome.storage.local.set({ dashNudge: { done: shows >= DASH_NUDGE_MAX_SHOWS, shows, lastShownAt: now } });
    const end = () => {
      el.classList.add('hidden');
      chrome.storage.local.set({ dashNudge: { done: true, shows, lastShownAt: now } });
    };
    const link = document.getElementById('dash-nudge-link');
    if (link) link.addEventListener('click', () => { // opens dashboard in a new tab
      chrome.storage.local.set({ dashNudge: { done: true, shows, lastShownAt: now } });
    });
    const close = document.getElementById('dash-nudge-close');
    if (close) close.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); end(); });
  });
}

