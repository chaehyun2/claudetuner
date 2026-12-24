// popup.js is the ES-module orchestrator (see popup.html). Domains live in ui/*.js.
import { drawCharts, _switchChartTab, _startChartAutoRoll, _stopChartAutoRoll, _toggleChartAutoRoll, _toggleChartYAxis, isChartAutoRoll, isChartRolling } from './ui/charts.js';
import { renderStatusBanner, initRunner } from './ui/prediction.js';
import { state, _filteredHistory, isDetailHidden } from './ui/state.js';
import { getRecDismiss } from './bg/rec-dismiss.js';
import { withSwitchLock } from './bg/collect-lock.js';
import { extTokenEmail } from './bg/ext-token-claims.js';
import { PROFILE_PHOTO_KEY } from './bg/profile-photo.js';
import { pinnedState } from './bg/analytics.js';
import { GRANTABLE, notUsingPatch, providerWanted, PROVIDER_PREF_DEFAULTS, PERM_BANNER_SHOWN_KEY, localDay, permBannerShownDue } from './bg/grantable.js';

const hasPermissionFor = (p) => chrome.permissions.contains({ origins: [GRANTABLE[p].origin] }).catch(() => false);
import { serverSyncWithheldReason, getLastStatus, isServerSyncPaused } from './bg/storage.js';
import { liveProviderErrors, providerErrorAction, providerErrorSnoozed } from './bg/provider-state.js';
import { readBlockState, resolveBlockState, noteSurface, surfacesShown } from './bg/block-state.js';
import { isUpgradeBlocked } from './bg/upgrade-gate.js';
import { createCapDropBanner, CAP_DROP_KEY, CAP_DROP_ACK_KEY } from './ui/capdrop-banner.js';
import { PROVIDER_LABELS, PLAN_HIERARCHY, PLAN_MONTHLY_COST_USD, ERR_PLAN_CHANGED_EXTERNALLY, ERR_PLAN_ORDER_INACTIVE, ERR_PLAN_ORDER_RUNNING, ERR_BILLDAY_MANAGED } from './bg/constants.js';
import { isDirectRaise, raisesByLink, RAISE_VIA_KEY } from './bg/raise-link.js';
import { planDisplayName, dashboardUrl, refreshDashboardLinks, _isDark, applyGaugeWindowLabels, dismissPrivacyRow } from './ui/util.js';
import { relabelElapsedMarkers } from './ui/gauge-elapsed.js';
import { loadFitnessMatrix, fmView, checkReviewNudge, showRecFeedback } from './ui/recommend.js';
import { loadCollapseState, initCollapsibles } from './ui/collapsible.js';
import { renderPlanAutoCard, watchPlanAutoCards } from './ui/plan-auto-card.js';
import { renderSeatCheckCards } from './ui/seat-check-card.js';
import { renderDownAskCard } from './ui/down-ask-card.js';
import { renderVatNoticeCards } from './ui/vat-notice-card.js';
import { buildRefuseForm } from './ui/refuse-form.js';
import { manualRejectReasons } from './bg/plan-auto.js';
import { loadOrgSelector, selectOrg, showMultiOrgBadges, renderAdditionalLimits } from './ui/org-selector.js';
import { enterOverview, enterDetail, renderOverview, isOverviewActive, exitOverview, syncViewTabs, isDragging } from './ui/overview.js';
import { _updateUICore, renderSyncAccountNote, renderUpgradeWarning } from './ui/render.js';
import { loadPopupAnnouncements } from './ui/notices.js';
import { initPopupTheme, updateThemeBtn } from './ui/theme.js';
import { renderSyncPause } from './ui/sync-pause.js';
import { renderReauth } from './ui/reauth.js';
import { renderClaimSwitch } from './ui/claim-switch.js';
import { renderLoginCta } from './ui/login-cta.js';
import { initLoginNudge, renderLoginNudge, renderLoginNudgeSpark, relabelLoginNudge } from './ui/login-nudge.js';
import { readHistory, HISTORY_UPDATED } from './bg/usage-history-db.js';
import { readCompareEntryVariant, ENTRY_CROSSCHECK, ENTRY_DEBATE, ENTRY_PLACEMENT } from './ui/compare-entry.js';
import { rpOfferChanged } from './bg/reset-pass-offer.js';
import { refreshResetPassOffer } from './ui/reset-pass-ui.js';
import { SILENT_OPT_OUT_KEY, SILENT_NOTICE_KEY, SILENT_OFFER_KEY } from './bg/silent-relogin.js';

// How long the width has to hold still before the detail charts re-rasterise to it. Long enough
// that dragging the side panel divider settles into a single redraw, short enough that the
// stretched frame is not read as the final rendering.
const RESIZE_REDRAW_MS = 120;

// True once the storage.onChanged listener has reported an ext_token, which makes state.syncEmail
// authoritative. The startup storage read then leaves it alone — the two are independent async
// operations and the read can return an OLDER token after a rotation has already been notified.
let _syncEmailLive = false;

// chrome.storage.local.get(defaults) plus the usage history, which lives in IndexedDB since #1957.
// The history lands in state before `cb` runs, so every reader below sees both from one moment.
function getLocalWithHistory(defaults, cb) {
  Promise.all([new Promise((resolve) => chrome.storage.local.get(defaults, resolve)), readHistory()]).then(([r, history]) => {
    state.usageHistory = history;
    state.historyLoaded = true;
    cb(r);
  });
}










// Orgs the server is silently dropping at the 3-org cap (recorded by recordCapDrop in
// bg/cadence-config.js on every `skip_org` POST response).
//
// This is the only place the drop surfaces where the user actually is. The dashboard warns
// too, but a dropped org produces NO data — so nothing ever pulls that user to the dashboard
// to see the warning, which is exactly how the drop stayed invisible.
//
// The read (with its stale-read sequence), the paint and the dismissal (hide first, persist
// second, remembered in memory when the write fails) live in ui/capdrop-banner.js, behind a
// factory that takes storage and the document — so test/capdrop-banner-guard.mjs EXECUTES them
// with stubs instead of pattern-matching this file (#1416). What the banner says is decided by
// bg/capdrop-view.js (#1408); its tone — informational, under the actionable provider-error
// banner and visibly lighter than it — is set by the module (#1419).
const capDropBanner = createCapDropBanner({
  storage: chrome.storage.local, doc: document, labels: PROVIDER_LABELS,
  t: (key, ...args) => t(key, ...args),          // i18n.js is a classic global; resolved at call time
  openUrl: (url) => { chrome.tabs.create({ url }); },
});
function checkCapDrops() { return capDropBanner.check(); }

// Why a provider stopped collecting (#852).
//
// The 14 `err_*` codes the API layer throws were referenced nowhere outside the file that threw
// them, so a failing provider was indistinguishable from one the user does not have — that is how
// 문의 #190 reached support. This renders the stored reason, which is chosen for the ACTION it
// implies: sign in / open a tab / just wait.
//
// 🔴 Never shown together with the permission banner above. "Permission not granted" and "signed
// out" are different problems with different fixes, and stacking two amber blocks that both say
// "do something about ChatGPT" is how #967 misdirected people to a service that was not broken.
// Permission missing wins, because nothing else can even be attempted until it is granted.
// The last permission set seen, so a re-render triggered by a storage change keeps the two banners
// mutually exclusive without re-probing permissions.
let _lastPermMissing = null;

// 🔴 Only the NEWEST render may touch the DOM. Three callers repaint this banner — popup open, the
// `providerCollectionState` storage listener, and the × below — and the dismissal fires two of them
// at once (its own repaint, plus the listener woken by its own write). Each one cleared the banner
// and then appended AFTER an await, so two overlapping runs could both clear, then both append, and
// the row the user just dismissed would come back doubled. A sequence number costs nothing and
// makes the interleaving impossible; the clear moved after the read so a stale run cannot blank a
// banner it no longer owns.
let _provErrRenderSeq = 0;

// The overview summary reads state.summaryUnreadProviders; repaint it only when the set changed.
function setSummaryUnread(next) {
  const prev = state.summaryUnreadProviders;
  if (prev && prev.size === next.size && [...next].every((k) => prev.has(k))) return;
  state.summaryUnreadProviders = next;
  if (isOverviewActive() && !isDragging()) renderOverview();
}

async function checkProviderErrors(permMissing) {
  _lastPermMissing = permMissing || _lastPermMissing;
  const banner = document.getElementById('prov-err-banner');
  if (!banner) return;
  const seq = ++_provErrRenderSeq;
  const [{ providerCollectionState = {}, collectedOrgs = [] }, sync, syncPaused] = await Promise.all([
    chrome.storage.local.get({ providerCollectionState: {}, collectedOrgs: [] }),
    chrome.storage.sync.get(PROVIDER_PREF_DEFAULTS),
    // A paused install is not failing to send — it was asked to stop (#1136). See
    // liveProviderErrors(): the send axis goes quiet, the read axis does not.
    isServerSyncPaused(),
  ]);
  if (seq !== _provErrRenderSeq) return;          // a newer render is in flight — it owns the DOM
  banner.classList.add('hidden');
  banner.innerHTML = '';
  // Granted → the mark is irrelevant and errors must show; not granted → there is nothing to report
  // beyond the permission banner's question. providerWanted(…, granted) encodes both.
  const [cgGranted, gmGranted] = await Promise.all(['chatgpt', 'gemini'].map((p) => hasPermissionFor(p)));
  if (seq !== _provErrRenderSeq) return;
  const enabled = { chatgpt: providerWanted(sync, 'chatgpt', cgGranted), gemini: providerWanted(sync, 'gemini', gmGranted) };
  const lines = [];
  const unread = new Set(); // providers whose last numbers say nothing about now (deploy-1.59.5 R1-B4)
  const granted = { chatgpt: cgGranted, gemini: gmGranted };
  for (const key of ['chatgpt', 'gemini']) {
    // Not collecting (no permission — probed just above, not the last banner's set — or turned off):
    // its cards keep old numbers, so the summary must not read them as now (deploy-1.59.5 R2-B3/B4).
    if (!granted[key] || !enabled[key]) unread.add(key);
    if (!enabled[key]) continue;                 // the user turned this provider off — not a fault
    if (permMissing && permMissing.has(key)) continue;   // the permission banner already owns this
    const st = providerCollectionState[key];
    // 🔴 Never collected on this install → not a fault (#1112). The permission banner and
    // onboarding already cover "you have not connected this yet"; repeating it here as an error is
    // the noise the dashboard fix removes. It stays skipped outright rather than merely becoming
    // dismissible: a provider that never worked has nothing to REPORT, so there is no message to
    // dismiss, and the × below exists for failures that are true.
    // Same backstop as the web: local orgs for this provider prove it collected at some point,
    // including on builds that predate `lastSuccessAt` (Codex DEPLOY-BLOCKER).
    const everCollected = (typeof st?.lastSuccessAt === 'number' && st.lastSuccessAt > 0)
      || collectedOrgs.some(o => (o.provider || 'claude') === key);
    if (!everCollected) continue;
    // The first live failure the user has NOT dismissed (#1130). Asking for the list rather than
    // the single top answer matters: read failures outrank send failures, so taking only the top
    // one and skipping the provider when it was dismissed also muted a live `err_send_*` the user
    // never dismissed — a different problem with a different fix (Codex DEPLOY-BLOCKER).
    const live = liveProviderErrors(st, undefined, syncPaused);
    // A READ failure (signed out, auth) — not our server's send failure — means the card is stale,
    // dismissed or not: the overview summary must not call it usable.
    if (live.some((e) => !/^err_send_/.test(e.code))) unread.add(key);
    const err = live.find((e) => !providerErrorSnoozed(st, e.code));
    if (!err) continue;
    lines.push({ key, code: err.code });
  }
  setSummaryUnread(unread);
  if (!lines.length) return;
  // ONE ROW PER MESSAGE, not per provider (#1134).
  //
  // 🔴 `err_send_*` is OUR failure — our server rejected the snapshot, or the network to us is
  // down — so it says nothing about the provider it was collected from. Rendered per provider it
  // printed the same sentence twice, word for word, and #1130 then put a 「그만 보기」 on each with
  // no way to tell them apart: dismissing one left an identical line behind, reading as a button
  // that did nothing. Two sentences also overstate the problem — there is one outage, not two.
  //
  // Grouped by CODE, so two providers failing the same way merge and two failing DIFFERENTLY stay
  // apart (`send_server` and `send_failed` are different sentences with different advice). Read
  // failures never merge: they are per-provider facts and their copy already names the provider.
  const groups = [];
  for (const line of lines) {
    const mergeable = /^err_send_/.test(line.code);
    const existing = mergeable && groups.find((g) => g.code === line.code);
    if (existing) existing.keys.push(line.key);
    else groups.push({ code: line.code, keys: [line.key] });
  }
  for (const { code, keys } of groups) {
    const colon = code.indexOf(':');
    // 🔴 `{0}` MEANS DIFFERENT THINGS IN THE TWO FAMILIES, so they cannot share one call:
    //   read codes  — `{0}` is the HTTP status ("ChatGPT 인증에 실패했습니다 ({0})"), and the copy
    //                 already names the provider in prose.
    //   send codes  — `{0}` is the provider list this line speaks for, added in #1134. They never
    //                 carry a status: noteProviderSendError() stores a bare whitelisted code.
    // Passing the provider list positionally to a read code would print it where the status goes.
    const text = /^err_send_/.test(code)
      ? t(code, keys.map((k) => PROVIDER_LABELS[k] || k).join(' · '))
      : (colon > 0 ? t(code.slice(0, colon), code.slice(colon + 1)) : t(code));
    const row = document.createElement('div');
    row.textContent = text;
    // The copy names the site to sign in at ("gemini.google.com에 로그인해 주세요") and, until now,
    // gave no way to get there — the gap the dashboard closed for its own surfaces in #1020.
    // Only for reasons the trip actually fixes: rate_limit (wait) and err_send_* (our server) get
    // no button, because sending someone to the provider would blame what is not broken.
    const act = providerErrorAction(code);
    if (act) {
      const btn = document.createElement('button');
      btn.textContent = t('prov_err_open', act.label);
      btn.addEventListener('click', () => { chrome.tabs.create({ url: act.url }); });
      row.appendChild(btn);
    }
    // The way out (#1130). Every row here is a TRUE statement the user may already have acted on —
    // or decided not to: somebody who stopped using ChatGPT is told they are signed out of it on
    // every popup open, forever, because the collector retries and re-records the same reason every
    // alarm tick. The dismissal is per reason and expires (PROVIDER_ERROR_SNOOZE_MS), so it mutes
    // this message, not the provider and not the future.
    const dismiss = document.createElement('button');
    dismiss.className = 'prov-err-dismiss';
    dismiss.textContent = t('prov_err_dismiss');
    dismiss.title = t('prov_err_dismiss_title');
    dismiss.addEventListener('click', async () => {
      // 🔴 Asked of the service worker, never written here — bg/provider-state.js serializes this
      // key on the assumption of a single writer, and the collector patches it every alarm tick.
      // See the SNOOZE_PROVIDER_ERROR handler in background.js.
      try {
        // Every provider this ROW spoke for — the dismissal has to cover what the sentence
        // covered, or a merged line comes straight back naming the providers that were not muted.
        for (const provider of keys) {
          await chrome.runtime.sendMessage({ type: 'SNOOZE_PROVIDER_ERROR', provider, code });
        }
      } catch (e) {
        // The worker was asleep and the wake failed. Nothing was stored, so say nothing and leave
        // the row up: a × that silently did nothing is worse than a × that visibly did not work.
        console.warn('[Claude Tuner] provider error dismiss failed:', e?.message);
        return;
      }
      // Repaint from storage rather than hiding the row here: the same guard the render uses then
      // decides what is left, so a second failing provider keeps its banner instead of vanishing
      // with the row that was dismissed.
      await checkProviderErrors(_lastPermMissing);
    });
    row.appendChild(dismiss);
    banner.appendChild(row);
  }
  banner.classList.remove('hidden');
}

// GA `perm_banner_shown` once per local day (bg/grantable.js). Detached: telemetry never holds up
// the banner. The page flag is set synchronously, so the several renders of one open (load, account
// switch, after an answer) cannot each read the stored day before any of them writes it.
// Keyed by day, so a side panel left open overnight still reports the next day (Codex R1).
let _permBannerShownPageDay = null;
function reportPermBannerShown(gaProvider) {
  const today = localDay();
  if (_permBannerShownPageDay === today) return;
  _permBannerShownPageDay = today;
  (async () => {
    const { [PERM_BANNER_SHOWN_KEY]: lastDay } = await chrome.storage.local.get(PERM_BANNER_SHOWN_KEY);
    if (!permBannerShownDue(lastDay, today)) return;
    await chrome.storage.local.set({ [PERM_BANNER_SHOWN_KEY]: today });
    sendGAEvent('perm_banner_shown', { provider: gaProvider });
  })().catch(() => {});
}

// Check optional provider permissions and show banner if needed
async function checkProviderPermissions() {
  const banner = document.getElementById('perm-banner');
  if (!banner) return;
  const prefs = await chrome.storage.sync.get(PROVIDER_PREF_DEFAULTS);
  const missing = [];
  if (providerWanted(prefs, 'chatgpt', false)) {
    const ok = await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] });
    if (!ok) missing.push({ key: 'chatgpt', label: 'ChatGPT', origins: ['https://chatgpt.com/*'] });
  }
  if (providerWanted(prefs, 'gemini', false)) {
    const ok = await chrome.permissions.contains({ origins: ['https://gemini.google.com/*'] });
    if (!ok) missing.push({ key: 'gemini', label: 'Gemini', origins: ['https://gemini.google.com/*'] });
  }
  // The set of providers blocked on permission, so the error banner below can stay silent about
  // them — one problem, one message.
  const missingKeys = new Set(missing.map(m => m.key));
  if (missing.length === 0) { banner.classList.add('hidden'); return missingKeys; }
  const names = missing.map(m => m.label).join(', ');
  banner.innerHTML = '';
  banner.appendChild(document.createTextNode(t('perm_banner_text', names) || names + ' collection requires permission.'));
  const btn = document.createElement('button');
  btn.textContent = t('perm_banner_btn') || 'Grant';
  // GA `provider` value for this banner: the providers it named, joined (chatgpt | gemini | chatgpt_gemini).
  const gaProvider = missing.map(m => m.key).join('_');
  btn.addEventListener('click', async () => {
    try {
      const allOrigins = missing.flatMap(m => m.origins);
      const granted = await chrome.permissions.request({ origins: allOrigins });
      sendGAEvent('perm_banner_action', { action: granted ? 'grant' : 'grant_denied', provider: gaProvider });
      if (granted) {
        banner.classList.add('hidden');
        chrome.runtime.sendMessage({ type: 'MANUAL_COLLECT' }).catch(() => {});
      }
    } catch (e) {
      console.warn('[Claude Tuner] Permission request failed:', e.message);
    }
  });
  banner.appendChild(btn);
  // "I don't use it" (#2628): without the permission the extension cannot tell a ChatGPT/Gemini
  // user from someone who never uses them, so the banner asks. The answer is a mark of its own
  // (bg/grantable.js notUsingPatch — it never touches the Settings toggle): this banner and the
  // error banner stay quiet, GA reports the install as `off`, the dashboard stops offering the
  // connection. Granting access later from anywhere just works; Settings' toggle clears the mark.
  const notUsing = document.createElement('button');
  notUsing.className = 'perm-not-using';
  notUsing.textContent = t('perm_banner_not_using');
  notUsing.title = t('perm_banner_not_using_title');
  notUsing.addEventListener('click', async () => {
    try {
      await chrome.storage.sync.set(notUsingPatch(missing.map(m => m.key)));
    } catch (e) {
      // Nothing was stored: leave the banner up rather than hide it and have it come back.
      console.warn('[Claude Tuner] perm banner opt-out failed:', e?.message);
      return;
    }
    sendGAEvent('perm_banner_action', { action: 'not_using', provider: gaProvider });
    checkProviderPermissions().then(checkProviderErrors);
  });
  banner.appendChild(notUsing);
  banner.classList.remove('hidden');
  reportPermBannerShown(gaProvider);
  return missingKeys;
}


// Auto org mode removed in v1.24.3 — see memory/auto-org-feature-archive.md for restoration

// Check if selected org is NOT the Claude primary org (used to skip Claude-only rendering)

// Hide provider-specific UI (fitness, privacy, pending plan, renewal) for an org that cannot
// support it. NOTE: currently unreferenced — the live gating lives in ui/org-selector.js §4-§7.
// Kept in sync with that policy so a future caller does not silently reintroduce a stale rule.
// recommendation-row / smart-rec-detail are deliberately NOT listed: recommendations now exist for
// ChatGPT too (docs/SPEC-chatgpt-plan-rec.md), and org-selector decides per provider.
function _hideClaudeOnlyUI() {
  const ids = ['fitness-section', 'privacy-row', 'pending-row'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }
  const cancelWrap = document.getElementById('cancel-downgrade-wrap');
  if (cancelWrap) cancelWrap.style.display = 'none';
  const renewalGroup = document.getElementById('renewal-group');
  if (renewalGroup) renewalGroup.style.display = 'none';
}


// Build auth headers for server requests (ext_token > API key fallback).
// Keep in sync with bg/storage.js#getAuthHeaders.


// Return only history matching the selected org

// === Announcements ===








// === Organization Selection ===

// === Plan Fitness Matrix ===

// === AI Cross-Check shortcut (2026-09-22) ===
// One row under the gauges (#compare-entry) that opens the /multiai page. Gated on the PAGE flag
// alone (COMPARE_FLAG.on = the site shell is live), not on `cta`: the in-page button can stay dark
// while the page is public, and this row is the popup's way in. The SW owns the URL — a src-less
// OPEN_COMPARE with placement `popup` / `popup_debate` (bg/compare.js openCompare) — so the utm/GA
// shape lives in one place. Two banners take turns in this one row, every 4 h per install
// (ui/compare-entry.js): 「AI 크로스체크」 and 「AI끼리 토론시키기」 (opens the debate tab). The
// variant is picked once per open — it never swaps under the user.
const COMPARE_ENTRY_COPY = Object.freeze({
  [ENTRY_CROSSCHECK]: { title: 'compare_entry_title', sub: 'compare_entry_sub' },
  [ENTRY_DEBATE]: { title: 'compare_entry_debate_title', sub: 'compare_entry_debate_sub' },
});
async function initCompareEntry() {
  const row = document.getElementById('compare-entry');
  const btn = document.getElementById('compare-entry-open');
  if (!row || !btn) return;
  const variant = await readCompareEntryVariant({ storage: chrome.storage.local });
  const copy = COMPARE_ENTRY_COPY[variant];
  // data-i18n too: applyI18n() re-runs on a language change and would paint the HTML's keys back.
  for (const [sel, key] of [['.compare-entry-title', copy.title], ['.compare-entry-sub', copy.sub]]) {
    const node = row.querySelector(sel);
    node.setAttribute('data-i18n', key);
    node.textContent = t(key);
  }
  row.classList.toggle('is-debate', variant === ENTRY_DEBATE);
  chrome.runtime.sendMessage({ type: 'COMPARE_FLAG' }, (r) => {
    // A missing SW answer (lastError / null) keeps the row hidden — fail closed, like the strips.
    void chrome.runtime.lastError;
    if (r && r.on === true) row.classList.remove('hidden');
  });
  btn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_COMPARE', placement: ENTRY_PLACEMENT[variant] }, () => { void chrome.runtime.lastError; });
  });
}

/** The header's 「팀 스킬」 icon (#2771): only when the signed-in account's org has team skills. Fails closed. */
function initSkillsLink() {
  const a = document.getElementById('skills-link');
  if (!a) return;
  chrome.runtime.sendMessage({ type: 'ct_prompts', op: 'skill_orgs' }, (r) => {
    void chrome.runtime.lastError;
    if (r && Array.isArray(r.orgs) && r.orgs.length) a.classList.remove('hidden');
  });
}

/** 「팀 스킬: 업데이트 N개 · 확인 필요 N개」 (#2821) — only when something waits; the dashboard's update card does the rest. */
function initSkillUpdateLine() {
  const a = document.getElementById('skill-update-line');
  if (!a) return;
  chrome.runtime.sendMessage({ type: 'ct_skill_update', op: 'state' }, (r) => {
    void chrome.runtime.lastError;
    const items = r && Array.isArray(r.items) ? r.items : [];
    const wait = items.filter((i) => i.state === 'wait').length, check = items.filter((i) => i.state === 'check').length;
    if (!wait && !check) return;
    a.textContent = [wait ? t('sku_line_wait', wait) : '', check ? t('sku_line_check', check) : ''].filter(Boolean).join(' · ');
    a.classList.remove('hidden');
  });
}

/** 「관리자 요청으로 추가된 팀 스킬: <이름> · 삭제」 (#3016) — 7 days after a required add, until removed or closed. */
function initSkillReqLine() {
  const box = document.getElementById('skill-req-line');
  if (!box) return;
  chrome.runtime.sendMessage({ type: 'ct_skill_update', op: 'state' }, (r) => {
    void chrome.runtime.lastError;
    const item = r && Array.isArray(r.req) ? r.req[0] : null;
    if (!item || typeof item.team_id !== 'string') return;
    document.getElementById('skill-req-line-msg').textContent = t('skr_line', String(item.name || ''));
    box.classList.remove('hidden');
    const send = (op) => new Promise((res) => chrome.runtime.sendMessage({ type: 'ct_skill_update', op, team_id: item.team_id }, (x) => { void chrome.runtime.lastError; res(x); }));
    document.getElementById('skill-req-line-close').addEventListener('click', () => { box.classList.add('hidden'); send('req_dismiss'); });
    const rm = document.getElementById('skill-req-line-remove');
    rm.addEventListener('click', async (e) => {
      e.preventDefault();
      if (rm.dataset.busy) return;
      rm.dataset.busy = '1';
      const x = await send('req_remove');
      if (x && x.ok) { box.classList.add('hidden'); return; }
      delete rm.dataset.busy;
      document.getElementById('skill-req-line-msg').textContent = t('skr_line_failed', String(item.name || ''));
    });
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  await initI18n();
  initSkillsLink();
  initSkillUpdateLine();
  initSkillReqLine();
  // Before ANY section renders: the remembered collapse state must be in hand so a collapsed
  // section is painted collapsed, not painted open and then snapped shut on every popup open.
  await loadCollapseState();
  initCollapsibles();
  // Load the active dismissal before anything renders: _shouldSuppressRec reads it synchronously,
  // so a rec arriving ahead of this would draw a card the user already dismissed (#1004).
  state.recDismiss = await getRecDismiss();
  initPopupTheme();
  // 🔴 `pinned` rides THIS event so the two can be crossed for one install. They are already
  // reported separately (`extension_loaded` carries pinned, `popup_open` does not), and that shape
  // cannot answer "what share of installs are reachable at all" — GA has no way to join two events
  // to the same user, so the union of "pinned OR opens the popup" could only be bounded
  // (measured 2026-08-03: somewhere in 46–52%, which is too wide to decide anything on).
  // Carrying it here collapses that to a measurement.
  // 🔑 IMPORTED, not re-derived: pinnedState() owns the Chrome-91 'unknown' case, and folding a
  // missing API into 'no' would invent unpinned users (#798).
  sendGAEvent('popup_open', { pinned: await pinnedState() });

  // Request immediate local-only refresh if data is stale (>1 min)
  chrome.runtime.sendMessage({ type: 'POPUP_OPENED' }).catch(() => {});

  // === #942 stage 1: SHADOW ONLY ===
  // Compute the single-cause verdict and report it next to what the UI actually un-hid. Nothing
  // branches on it — the point is to find, on real installs, the combinations where the seven
  // independent predicates disagree with one resolver, BEFORE any surface starts consuming it.
  // Delayed because the surfaces render async: sampling at once would report an empty set and
  // manufacture a disagreement that never happened. Once per popup open (this handler runs once).
  setTimeout(() => {
    (async () => {
      const st = await readBlockState({ isUpgradeBlocked, serverSyncWithheldReason, getLastStatus });
      const verdict = resolveBlockState(st) || 'none';
      const surfaces = surfacesShown();
      if (typeof sendGAEvent === 'function') {
        // `surfaces` is a sorted, bounded join — a stable low-cardinality key GA can group by.
        sendGAEvent('block_state_shadow', {
          verdict,
          surfaces: surfaces.join('|') || 'none',
          n: surfaces.length,
          // Separates "the UI showed nothing because it is designed not to" from a real gap.
          err_suppressed: st.errorUiSuppressed || 'none',
        });
      }
    })().catch(() => { /* observation must never break the popup */ });
  }, 2000);
  // === end shadow === (the guard pins every resolver reference inside these two markers, so a
  // switch/ternary/alias cannot start consuming the verdict without the boundary moving)

  // Check for deleted account
  const { account_deleted } = await chrome.storage.local.get({ account_deleted: false });
  if (account_deleted) {
    document.getElementById('status-indicator').className = 'status-dot red';
    document.getElementById('status-text').textContent = t('account_deleted_msg') || 'Account deleted';
    const errorBanner = document.getElementById('error-banner');
    const errorMsg = document.getElementById('error-msg');
    errorMsg.innerHTML = (t('account_deleted_detail') || 'This account has been deleted. Data collection has stopped.')
      + '<br><a id="recover-link" href="#" style="display:inline-block;margin-top:8px;padding:6px 14px;background:#7c3aed;color:#fff;border-radius:6px;font-size:12px;font-weight:600;text-decoration:none">'
      + (t('account_recover_btn') || 'Recover Account') + '</a>'
      + '<br><span style="display:inline-block;margin-top:6px;font-size:11px;opacity:.8">'
      + (t('account_recover_hint') || 'Sign in on the dashboard and collection resumes on its own.') + '</span>';
    errorBanner.classList.remove('hidden');
    noteSurface('account_deleted');
    // Hide hint area
    const hintEl = errorBanner.querySelector('.error-hint');
    if (hintEl) hintEl.style.display = 'none';
    // 🔴 The link only opens the dashboard; it never clears `account_deleted` (#2871). The server
    // account is still deleted until the user signs in, so clearing here repainted a normal badge
    // until the next POST's 410. The flag is lifted by sign-in / token handoff only
    // (background.js RECOVER_EXT_TOKEN, VERIFY_MAGIC_CODE, GOOGLE_SIGNIN).
    document.getElementById('recover-link').addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: 'https://claudetuner.com/dashboard/settings/' });
    });
    return;
  }

  // === Independent Account: show email auth / re-auth / signed-in state ===
  const { accountCache: _ac, independentAccount: _ia, collectedOrgs: _co } =
    await chrome.storage.local.get({
      accountCache: null, independentAccount: null, collectedOrgs: [],
    });
  // Genuine independent = email account, no Claude session, AND no Claude org
  // data. The Claude-org check avoids a false positive (showing the independent
  // row + footer Claude email at once) while accountCache is still being
  // populated on a Claude user's first collection of the session.
  const _hasClaudeOrg = (_co || []).some(o => (o.provider || 'claude') === 'claude');
  const isIndependent = !_ac?.email && !!_ia?.email && !_hasClaudeOrg;
  state.isIndependent = isIndependent; // expose to _updateUICore (suppress Claude-centric UI)
  state.independentEmail = isIndependent ? (_ia.email || '') : ''; // shown in the footer
  // The in-popup email signup form was removed: with TOFU symmetric identity,
  // simply signing in to Claude/ChatGPT/Gemini auto-syncs usage — no signup
  // needed. The magic-link flow now only exists as a dashboard login fallback.
  // Existing independent (email) accounts still get the footer sign-out link.
  // 🔴 #1119 — THE FOOTER SIGN-OUT IS GONE, REPLACED BY renderSyncPauseWidget(). It removed
  // `independentAccount` + `extToken` + `needsReauth`, which is a permanent stop under
  // API_KEY_INGEST_ENABLED=enforce and not the reversible "go local-only" its label promised (the
  // full chain is on renderSyncPauseWidget above). #1109 could only withhold it from `dash_claim`
  // installs — widening the hide would have taken the control away from the genuine independent
  // accounts it exists for — so the fix had to be to the ACTION, not to who is shown it.
  //
  // Nothing here clears a credential any more. The element keeps its second role (the account
  // switch, below), and the pause control is a separate element so that one element never again
  // has to mean both "stop sending" and "give up your identity".
  if (isIndependent) {
    const signOut = document.getElementById('independent-signout');
    if (signOut) signOut.classList.add('hidden');
  } else {
    // Phase 2 단계 4: a login-first (gated-regime) user who VERIFIED has a provider account, so
    // isIndependent is false — but they still need a subtle "인증 해제" (de-verify → local-only) in
    // the footer next to their email. No prominent banner (user feedback). Grandfathered installs
    // get it too (#800): the control already requires an ext_token, and since api_key ingest is
    // enforced a token-less install does not collect at all, so there is no "local-only" meaning
    // left for them to lose.
    const { extToken: _tok } = await chrome.storage.local.get(['extToken']);
    if (!!_ia?.email && !!_tok) {
      const signOut = document.getElementById('independent-signout');
      if (signOut) {
        // Named for the GOAL, not the mechanism. "인증 해제 / Disconnect" describes what the code
        // does; nobody wants to de-authenticate — they want to be on a different account, and had
        // to work out for themselves that it takes disconnect-then-log-in-again.
        //
        // 🔴 The KEY moves with the label, not just the text. This element is `data-i18n="sign_out"`
        // in the markup and a live language switch re-applies every [data-i18n] from source — which
        // silently relabelled this control "로그아웃 / Sign out", i.e. promised a reversible logout
        // for a switch that permanently splits the history. (Codex.)
        signOut.setAttribute('data-i18n', 'account_switch_cta');
        signOut.textContent = t('account_switch_cta') || 'Switch account';
        signOut.classList.remove('hidden');
        if (!signOut.dataset.deauthBound) {
          signOut.dataset.deauthBound = '1';
          const box = document.getElementById('account-switch-confirm');
          const go = document.getElementById('account-switch-go');
          const cancel = document.getElementById('account-switch-cancel');
          // Ask before switching. The data already collected stays under the CURRENT account and
          // the two are never merged (no merge exists — DESIGN-authenticated-attribution §7.4), so
          // this is not the reversible "log out" it looks like. Name the account that keeps the
          // history: that is the fact the user needs and cannot see anywhere else.
          const doSwitch = async () => {
            // #2210: wait for any in-flight collection and keep new ones out while the gate and the
            // token change (bg/collect-lock.js). Without it a collect that already decided
            // "authenticated" can POST with the shared key (401) or repaint "synced" afterwards.
            if (go) go.disabled = true;
            const msgEl = document.getElementById('account-switch-msg');
            if (msgEl) msgEl.textContent = t('account_switch_waiting') || 'Switching once the current sync finishes…';
            try {
            await withSwitchLock(async () => {
              // #800: re-arm the gate BEFORE dropping the token, so no reader ever sees
              // "no token, not withheld" for a grandfathered install. A deliberate switch is a
              // fresh login, so the install joins the gated regime. The reload's own collect can
              // be throttled (POPUP_OPENED), so mark the stored status withheld now — the next
              // collect REPLACES lastStatus, so this cannot latch.
              const { lastStatus } = await chrome.storage.local.get(['lastStatus']);
              await chrome.storage.local.set({
                serverSyncGrandfathered: false,
                showLoginPrompt: true,
                // #2997: they signed out on purpose — the click-free re-login must not put the old
                // account straight back. Cleared by the next stored token (bg/storage.js).
                [SILENT_OPT_OUT_KEY]: true,
                ...(lastStatus && typeof lastStatus === 'object'
                  ? { lastStatus: { ...lastStatus, serverWithheld: 'login_first' } } : {}),
              });
              await chrome.storage.local.remove(['extToken', 'independentAccount', 'loginCtaCollapsed', PROFILE_PHOTO_KEY]);
            });
            } catch (e) {
              // A storage failure leaves the switch retryable instead of a dead disabled button.
              console.warn('[Claude Tuner] account switch failed:', e?.message || e);
              if (go) go.disabled = false;
              return;
            }
            location.reload();
          };
          signOut.addEventListener('click', (e) => {
            e.preventDefault();
            // No confirm UI → do NOTHING. Switching unasked is the one outcome worth avoiding here
            // (it splits the history silently and nothing merges it back), so a missing element
            // fails closed: the user retries once the markup is fixed, having lost nothing.
            if (!box) return;
            document.getElementById('account-switch-msg').textContent =
              t('account_switch_confirm', _ia.email)
              || `Usage collected so far stays under ${_ia.email}. The new account starts from now, and the two are not merged.`;
            go.textContent = t('account_switch_go') || 'Switch account';
            cancel.textContent = t('account_switch_cancel') || 'Cancel';
            box.classList.remove('hidden');
            box.scrollIntoView({ block: 'nearest' });
          });
          go?.addEventListener('click', doSwitch);
          cancel?.addEventListener('click', () => box?.classList.add('hidden'));
        }
      }
    }
  }

  renderSilentLoginNotice();
  renderReauth();
  renderLoginCta();
  // Felt-need login nudge (#2420) — counts this open and renders for a no-account repeat visitor.
  // After renderLoginCta so it can read the same storage and defer to the CTA when that is live.
  initLoginNudge();
  renderClaimSwitch();
  renderSyncPause();
  // showLoginPrompt is written by the first gated collect cycle, which can land AFTER this
  // initial render (POPUP_OPENED → collect). Re-render the CTA when it flips so the login
  // control appears on the FIRST popup open, not only the second (Fable review LOW).
  if (!window._loginCtaWatch) {
    window._loginCtaWatch = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      // needsFullLogin lands the same way (a 403 from a background collect or an in-popup
      // /fitness read), so it must re-render too or the CTA waits for the next popup open.
      // authBlocked lands the same way (a 401 from a background collect) and, unlike the others,
      // it can also be CLEARED mid-session by a recovering POST — re-render on both edges.
      if (area === 'local' && (changes.showLoginPrompt || changes.extToken || changes.needsFullLogin || changes.authBlocked || changes[SILENT_OFFER_KEY])) renderLoginCta();
      // The felt-need nudge (#2420) defers to every one of those flags, so re-render it on the same
      // edges — a login landing mid-session must hide it, and showLoginPrompt flipping (its own CTA
      // hand-off, or a gated collect) must stop it doubling up with #login-cta. No open is counted
      // here: this is a re-render, not a new panel open.
      if (area === 'local' && (changes.showLoginPrompt || changes.extToken || changes.needsFullLogin || changes.authBlocked || changes.independentAccount)) renderLoginNudge();
      // #852 — the provider failure reason is written by the SERVICE WORKER while the popup is
      // open (a manual collect that fails right after granting permission is the common case).
      // Piggy-backing on THIS listener rather than adding a second one: test/login-first-guard.mjs
      // locates "the popup's local storage.onChanged listener" by shape, and a second one silently
      // became the match — the guard then asserted its rules against a listener that has none.
      // 🔴 AND the CTA — the disclosure inside it is built from this very key (#1038). The first
      // popup of a fresh install is the exact case: the CTA renders on `showLoginPrompt` BEFORE any
      // provider has collected, so the disclosure is empty, and the label that arrives seconds
      // later would sit in storage unread until the next popup open. That is the "empty on a fresh
      // install" failure this change exists to remove, reproduced one layer up (Codex).
      if (area === 'local' && changes.providerCollectionState) { checkProviderErrors(_lastPermMissing); renderLoginCta(); }
      // #789 — the re-auth widget needs the same treatment, on ITS inputs (independentAccount /
      // extToken / claudeLinkDone, plus the gate flag it asks isServerSyncGated about). Until now
      // its only callers were the initial render and a language switch, so a token cleared by a
      // background 401 mid-session hid BOTH recovery controls at once: renderLoginCta yields
      // whenever `independentAccount?.email` exists (it defers to this widget by design), and this
      // widget never re-ran. It healed on the next popup open — exactly one popup open too late,
      // and precisely while the user is watching sync stop.
      if (area === 'local' && (changes.extToken || changes.independentAccount
          || changes.claudeLinkDone || changes.serverSyncGrandfathered)) renderReauth();
      // Same treatment for the claim switch, on ITS inputs. The `extToken` edge is the one that
      // matters: a dashboard handoff can land while this popup is open (the user is on the
      // dashboard in another tab), and that is the exact moment the entry point becomes relevant.
      // `accountCache` only changes the prefill hint, but a stale prefill is the address the user
      // would send a code to.
      if (area === 'local' && (changes.extToken || changes.claimPrevAccount
          || changes.accountCache)) renderClaimSwitch();
      // Same reasoning for the 426 version block: it is raised (and cleared) by a background
      // POST that can land while the popup is open. Both edges matter — appearing late is the
      // silent-death case, and lingering after recovery would tell a fixed install it is broken.
      if (area === 'local' && changes.upgradeBlocked) renderUpgradeWarning();
      // A token rotation IS the event this note exists for: a provider account-email change
      // gets the old token rejected and a new one minted against the NEW address. The panel can
      // sit open across that, so re-read the account — otherwise the footer keeps naming the
      // previous account (or nothing) for the rest of the session, which is exactly the wrong
      // answer at exactly the wrong moment.
      if (area === 'local' && changes.extToken) {
        state.syncEmail = extTokenEmail(changes.extToken.newValue);
        // A ChatGPT fitness table is the Tuner account's: another account's must not stay on screen
        // (deploy-1.59.2 B3). Reload it on ANY token change — its cache, else hidden; no token = none.
        // Not by comparing emails: the cache key is case-exact while state.syncEmail is not (R4-B2),
        // and an expired token reads as no email, so expired → removed looked like "no change" (R5-B1).
        // A same-account rotation just redraws the same cached table.
        if (fmView().startsWith('cg|')) loadFitnessMatrix();
        // Mark the value as live so the startup read below can't roll it back: that read and
        // this notification are independent async operations, and POPUP_OPENED triggers a
        // collection that can rotate the token while the initial storage.get is still in
        // flight — landing an older token after the newer one.
        _syncEmailLive = true;
        renderSyncAccountNote();
      }
    });
  }

  loadPopupAnnouncements();
  // Side panel persists across hide/show: if the initial fetch never populated
  // the list, re-try when the panel becomes visible again (matches the "reopen
  // makes the bell appear" behavior, without a manual close/reopen).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.popupNoticeList.length === 0) loadPopupAnnouncements();
  });
  loadOrgSelector();
  checkProviderPermissions().then(checkProviderErrors);
  checkCapDrops();
  initCompareEntry();
  loadFitnessMatrix();

  // Fitness table click opens dashboard (except link clicks)
  const fmSection = document.getElementById('fitness-section');
  if (fmSection) {
    fmSection.title = 'Dashboard';
    fmSection.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      chrome.tabs.create({ url: dashboardUrl(state.selectedOrgId) });
    });
  }

  // Announcement toggle button
  const noticeToggle = document.getElementById('notice-toggle-btn');
  const noticePanel = document.getElementById('ct-popup-notices');
  if (noticeToggle && noticePanel) {
    noticeToggle.addEventListener('click', () => {
      const visible = noticePanel.style.display !== 'none';
      noticePanel.style.display = visible ? 'none' : '';
    });
  }
  let _statusReady = false, _historyReady = false;
  // True once the collectedOrgs onChanged arm has applied a list. The first-paint storage read was
  // issued earlier and can deliver an OLDER list after that event; it must not overwrite it (#2304).
  let _orgsLive = false;

  // Status banner refresh (reflects rate-based prediction). Extracted because every
  // detail redraw site below needs the exact same guard + argument unpacking.
  function renderDetailBanner(hist) {
    const s = state.currentSnapshot;
    if (hist.length < 3 || !s) return;
    renderStatusBanner(s.five_hour?.utilization ?? null, s.seven_day?.utilization ?? null, hist, s.five_hour?.resets_at, s.seven_day?.resets_at, s.five_hour?.window_seconds, s.seven_day?.window_seconds);
  }

  // Redraw the detail view's chart + status banner from the current state. Three call sites
  // (language switch, background-collection update, manual collect) had grown byte-identical
  // copies of this block.
  //
  // Perf: both targets live inside #chart-section / #status-banner, which body.ct-view-overview
  // hides. A collection run writes lastStatus up to five times and appends usageHistory once per
  // org, and EVERY one of those writes lands here — so a user sitting on the overview paid a full
  // history scan plus a canvas redraw per write, for elements nobody can see. A hidden canvas
  // reports clientWidth 0, so `canvas.width = 0` reallocated the backing store and every one of
  // those draws was discarded anyway. Bailing out is safe because returning to the detail view
  // always goes through enterDetail() -> selectOrg(), which redraws both from scratch.
  function redrawDetail() {
    if (isDetailHidden()) return;
    const hist = _filteredHistory();
    if (hist.length >= 2) drawCharts(hist, state.currentPlan, state.currentSnapshot);
    renderDetailBanner(hist);
  }

  // The three detail charts allocate their canvas backing store from clientWidth at DRAW time
  // (ui/charts.js), so a width change after the draw stretches the old pixels instead of
  // re-rasterising. That never mattered while the body was a fixed 340px column: nothing could
  // change our width. It does now — popup.html lets the column grow with a dragged-out side
  // panel — and without this the charts stay blurry until some unrelated event redraws them.
  //
  // Trailing debounce, not rAF: a drag fires resize continuously and each redraw costs a full
  // history scan (the same cost that made collection feel sluggish, see queueStatusRender
  // below), so one redraw when the drag settles beats sixty on the way there.
  //
  // Routed through selectOrg() rather than redrawDetail() whenever an org is selected, because
  // redrawDetail() draws with state.currentPlan/currentSnapshot — and those track the PRIMARY
  // Claude org, not the org on screen (ui/org-selector.js builds a per-org snapshot instead, which
  // is what carries `provider` into the quota scale and the guide-line tiers). Its two existing
  // callers get away with it only because both are guarded by a
  // `selectedOrgId === snapshot.claude_org_uuid` check; an unguarded call here would repaint a
  // ChatGPT/Gemini org's charts on Claude's plan ladder. selectOrg() is storage-read plus render,
  // no network, so once per settled resize is cheap. Resizing on the overview needs nothing:
  // returning to the detail view goes through enterDetail() -> selectOrg() anyway.
  let _resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(_resizeTimer);
    _resizeTimer = setTimeout(() => {
      if (isDetailHidden()) return;
      if (state.selectedOrgId) selectOrg(state.selectedOrgId);
      else redrawDetail();
    }, RESIZE_REDRAW_MS);
  });

  // Re-render everything that depends on lastStatus, coalesced to one pass per frame.
  //
  // A single collection run writes lastStatus up to five times (bg/collect.js) and appends a
  // usageHistory point per org, and each write fired its own storage.get + updateUI + chart
  // redraw. With several orgs that is a burst of full re-renders on the main thread, which is
  // what made the popup feel sluggish WHILE COLLECTING (and only then). lastStatus is a whole
  // snapshot, so collapsing a burst to its newest value lands on the same final UI that running
  // every write in sequence would have — just without the discarded intermediate renders.
  let _pendingStatus = null;
  let _statusRenderQueued = false;
  function queueStatusRender(status) {
    _pendingStatus = status;
    if (_statusRenderQueued) return;
    _statusRenderQueued = true;
    requestAnimationFrame(() => {
      _statusRenderQueued = false;
      const s = _pendingStatus;
      _pendingStatus = null;
      if (!s) return;
      getLocalWithHistory({ collectedOrgs: [] }, (r) => {
        state.collectedOrgs = r.collectedOrgs || [];
        updateUI(s);
        state.currentPlan = s?.snapshot?.plan || null;
        state.currentSnapshot = s?.snapshot || null;
        // updateUI handles early return for non-Claude orgs; only draw charts for Claude primary
        if (!state.selectedOrgId || state.selectedOrgId === s?.snapshot?.claude_org_uuid) {
          redrawDetail();
        }
        // No renderOverview() here on purpose: the cards read state.collectedOrgs, whose own
        // onChanged branch above already re-renders them. Adding a second trigger would only
        // duplicate work.
      });
    });
  }

  // A history append writes no storage key any more (#1957), so the service worker says so. lastStatus
  // is written BEFORE the append, so the render above ran one point short — this redraws with it.
  // Coalesced per frame like queueStatusRender: a run appends one point per org. Routed like the
  // resize handler: selectOrg() for a selected org (it builds that org's snapshot), else redrawDetail().
  let _historyRenderQueued = false;
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== HISTORY_UPDATED || _historyRenderQueued) return;
    _historyRenderQueued = true;
    requestAnimationFrame(() => {
      _historyRenderQueued = false;
      readHistory().then((history) => {
        state.usageHistory = history;
        state.historyLoaded = true;
        redrawForHistory();
      });
    });
  });

  // Redraw what the usage history feeds (overview cards, or the open detail view's charts and
  // forecast) after state.usageHistory changed.
  function redrawForHistory() {
    if (isOverviewActive()) { if (!isDragging()) renderOverview(); return; }
    if (isDetailHidden()) return;
    if (state.selectedOrgId) selectOrg(state.selectedOrgId);
    else redrawDetail();
  }

  function tryDrawCharts() {
    if (!_statusReady || !_historyReady) return;
    const hist = _filteredHistory();
    const isUsageBasedEnt = (state.currentPlan || '').includes('Enterprise') && state.currentSnapshot?.five_hour?.utilization == null && state.currentSnapshot?.seven_day?.utilization == null;
    if (hist.length >= 2 || isUsageBasedEnt) {
      drawCharts(hist, state.currentPlan, state.currentSnapshot);
      if (isChartAutoRoll() && !isUsageBasedEnt) _startChartAutoRoll();
    }
    // Refresh banner after history load (reflects rate-based prediction)
    renderDetailBanner(hist);
  }

  // Load current status + history directly from chrome.storage
  // Restore pinned org from selectedOrgId (sync)
  chrome.storage.sync.get({ selectedOrgId: null, overviewOrder: [] }, (syncCfg) => {
    state.overviewOrder = syncCfg.overviewOrder || []; // user's saved overview card order
    // 🔴 The status does NOT wait for the usage history. The history lives in IndexedDB (#1957),
    // and opening it can take seconds on a slow disk; while this first paint waited for it, the
    // open-time collect's collectedOrgs write re-rendered the panel with NO status — the
    // first-run onboarding and "no data yet" showed for an existing user for 10-20s (#2304).
    // Status and gauges paint from storage now; the history-backed parts redraw when it lands.
    readHistory().then((history) => {
      state.usageHistory = history;
      state.historyLoaded = true;
      _historyReady = true;
      renderLoginNudgeSpark(); // the nudge's 7-day line, once the history and the selected org are both in
      // Before the status paint, the status callback below draws with the history already in
      // state — nothing to redraw yet. After it: the forecast inside updateUI (gated on
      // historyLoaded), then the history-fed view the same way a HISTORY_UPDATED redraw does it.
      // 🔴 Through selectOrg, not tryDrawCharts alone: a selectOrg that ran while the history was
      // still empty (the open-time collect's collectedOrgs write) HID #chart-section, and
      // drawCharts never un-hides it — the charts stayed gone until the next append.
      if (!_statusReady) return;
      if (state.lastUpdateUIStatus) updateUI(state.lastUpdateUIStatus);
      if (state.selectedOrgId) redrawForHistory();
      else tryDrawCharts();
    });
    chrome.storage.local.get({ lastStatus: null, collectedOrgs: [], claudeNoticeDismissed: false, onboardOrgName: null, lastView: 'overview', overviewHintDismissed: false, lastViewedOrgId: null, extToken: null, accountCache: null }, (result) => {
      state.providerEmail = result.accountCache?.email || null;
      // Which Tuner account this install actually syncs into (see bg/ext-token-claims.js).
      // Skipped once the onChanged listener has already reported a token: this read was issued
      // earlier, so applying it now would replace a newer token with an older one.
      if (!_syncEmailLive) state.syncEmail = extTokenEmail(result.extToken);
      state.onboardOrgName = result.onboardOrgName || null;
      state.claudeNoticeDismissed = result.claudeNoticeDismissed || false; // dismissal timestamp (bg/claude-notice.js); legacy `true` = expired
      state.lastView = result.lastView || 'overview';
      state.overviewHintDismissed = !!result.overviewHintDismissed;

      // Multi-org: restore pinned org or fall back to primary
      const cOrgs = _orgsLive ? state.collectedOrgs : (result.collectedOrgs || []);
      if (cOrgs.length >= 1) {
        state.collectedOrgs = cOrgs;
        // Restore the user's last-viewed org (persisted by selectOrg) so reopening the
        // popup keeps their selection — including a non-Claude provider — instead of
        // snapping back to the pinned/primary (Claude) org. This is the popup VIEW only;
        // the toolbar badge / background still follow the pinned org (storage.sync).
        // Falls back to pinned → primary when there's no valid last-viewed org (e.g. that
        // org is gone, or first run).
        const lastViewed = result.lastViewedOrgId && cOrgs.find(o => o.uuid === result.lastViewedOrgId);
        if (lastViewed) {
          state.selectedOrgId = lastViewed.uuid;
        } else if (syncCfg.selectedOrgId) {
          const pinned = cOrgs.find(o => o.uuid === syncCfg.selectedOrgId);
          state.selectedOrgId = pinned ? pinned.uuid : (cOrgs.find(o => o.isPrimary)?.uuid || cOrgs[0]?.uuid || null);
        } else {
          const primary = cOrgs.find(o => o.isPrimary) || cOrgs[0];
          if (primary) state.selectedOrgId = primary.uuid;
        }
      }
      renderLoginNudgeSpark();

      const status = result.lastStatus;
      updateUI(status);
      if (status) {
        state.currentPlan = status?.snapshot?.plan || null;
        state.currentSnapshot = status?.snapshot || null;
        loadFitnessMatrix();
      }
      // Render the selected provider org via selectOrg whenever a non-Claude org
      // is selected. This must run even when status is null/absent — independent
      // (email) users have no Claude lastStatus, so their gauge/charts would
      // otherwise never render.
      if (state.selectedOrgId && state.selectedOrgId !== status?.snapshot?.claude_org_uuid) {
        selectOrg(state.selectedOrgId, null);
      }
      // Initial primary-org render goes through _updateUICore (not selectOrg), so
      // point the static dashboard anchors at the org here too.
      refreshDashboardLinks(state.selectedOrgId);
      _statusReady = true;

      tryDrawCharts();
      initRunner();

      // Master-detail default view: multi-org/multi-provider users get the tab
      // switcher and land on their last-viewed screen (overview by default; detail
      // if that's where they left off). Single-account users see the detail view
      // directly with no tabs.
      const viewTabs = document.getElementById('view-tabs');
      if (state.collectedOrgs.length >= 2) {
        if (viewTabs) viewTabs.classList.remove('hidden');
        if (state.lastView === 'detail') {
          const orgId = (state.selectedOrgId && state.collectedOrgs.some(o => o.uuid === state.selectedOrgId))
            ? state.selectedOrgId
            : (state.collectedOrgs.find(o => o.isPrimary) || state.collectedOrgs[0]).uuid;
          enterDetail(orgId);
        } else {
          enterOverview();
        }
      } else if (viewTabs) {
        viewTabs.classList.add('hidden');
      }
    });
  });

  // GA: which header menu items (and the overview/detail tabs) people actually press. One
  // delegated listener keyed by data-ga covers links and buttons alike without touching each handler.
  document.querySelectorAll('.header, #view-tabs').forEach(el => el.addEventListener('click', (e) => {
    if (!e.isTrusted) return; // programmatic .click() (the onboarding collect button) is not a press
    const item = e.target.closest('[data-ga]')?.dataset.ga;
    if (item) sendGAEvent('header_click', { item });
  }));

  // Top tab switcher: 모아 보기 ↔ 자세히. The detail tab re-opens the last-viewed
  // org (or the primary) so it always has something to show.
  const tabOverview = document.getElementById('tab-overview');
  const tabDetail = document.getElementById('tab-detail');
  if (tabOverview) tabOverview.addEventListener('click', () => enterOverview());
  if (tabDetail) tabDetail.addEventListener('click', () => {
    const orgs = state.collectedOrgs || [];
    // Only honor selectedOrgId if it still exists — a live update may have removed
    // it, and entering a stale uuid would leave selectOrg() with no data to render.
    const valid = state.selectedOrgId && orgs.some(o => o.uuid === state.selectedOrgId);
    const orgId = valid ? state.selectedOrgId : (orgs.find(o => o.isPrimary) || orgs[0])?.uuid;
    if (orgId) enterDetail(orgId);
  });

  // Re-render popup immediately when language is changed in options
  chrome.storage.onChanged.addListener((changes, area) => {
    // Smart Limit Reset switched on, the offer pressed, or signed in/out: the button beside the reset passes follows.
    if (rpOfferChanged(changes, area)) refreshResetPassOffer();
    // Overview card order changed on another device (chrome.storage.sync): adopt it
    // and re-render the cards if the overview is currently visible.
    if (area === 'sync' && changes.overviewOrder) {
      state.overviewOrder = changes.overviewOrder.newValue || [];
      // Don't re-render mid-drag (would yank the card out from under the gesture);
      // dragend re-renders from the latest saved order anyway.
      if (isOverviewActive() && !isDragging()) renderOverview();
    }
    // #2997: the auto sign-in notice follows the account/token/notice wherever they change
    // (another popup's account switch, a sign-in landing while this view is open).
    if (area === 'local' && (changes[SILENT_NOTICE_KEY] || changes.independentAccount || changes.extToken || changes.serverSyncPaused)) {
      renderSilentLoginNotice({ live: true });
    }
    if (area === 'sync' && changes.lang) {
      setLang(changes.lang.newValue);
      renderSilentLoginNotice(); // imperative t() text, like the renders below
      // These set text imperatively via t() (not data-i18n), so re-render them on a live lang
      // switch (checkProviderPermissions rebuilds the banner via innerHTML='' — no double-bind).
      renderReauth();
      renderLoginCta();
      renderClaimSwitch();   // same reason — every string in it is imperative t() text
      relabelLoginNudge(); // same reason — the nudge card and its 7-day line label/note (the line itself is kept)
      checkProviderPermissions().then(checkProviderErrors);
      checkCapDrops();   // same reason — imperative t() text, repainted by the module
      // Same reason: the sync-account note is imperative t() text with no data-i18n attribute.
      // It can't wait for the updateUI() below either — that only runs when lastStatus exists,
      // and provider-only (ChatGPT/Gemini) installs render from collectedOrgs with a null
      // lastStatus, so their note would keep the previous language until some other event.
      renderSyncAccountNote();
      // Full UI re-render including dynamically generated text
      getLocalWithHistory({ lastStatus: null, collectedOrgs: [] }, (r) => {
        if (r.lastStatus) {
          // Keep the currently-viewed org if it still exists (preserve a non-primary
          // detail target across a language change); otherwise fall back to primary.
          // A concrete uuid is required — null would mix multi-org histories.
          const cOrgs = r.collectedOrgs || [];
          if (cOrgs.length >= 1) state.collectedOrgs = cOrgs;
          const stillValid = state.selectedOrgId && state.collectedOrgs.some(o => o.uuid === state.selectedOrgId);
          const primary = state.collectedOrgs.find(o => o.isPrimary) || state.collectedOrgs[0];
          state.selectedOrgId = stillValid ? state.selectedOrgId : (primary ? primary.uuid : null);
          refreshDashboardLinks(state.selectedOrgId);
          renderLoginNudgeSpark(); // the selection may have fallen back to the primary just above
          updateUI(r.lastStatus);
          state.currentPlan = r.lastStatus?.snapshot?.plan || null;
          state.currentSnapshot = r.lastStatus?.snapshot || null;
          redrawDetail();
        }
        // Gauge window labels carry no data-i18n (ui/util.js applyGaugeWindowLabels strips it, or
        // applyI18n would put the static slot label back), so nothing above re-translates them:
        // _updateUICore() returns before the gauge branches for a selected non-primary/provider
        // org, redrawDetail() only redraws charts + banner, and a provider-only install has no
        // lastStatus at all so it never enters that branch. Re-apply from the org list, which is
        // the same source selectOrg() labels from. Outside the lastStatus block on purpose.
        const langSelOrg = (r.collectedOrgs || state.collectedOrgs || [])
          .find(o => o.uuid === state.selectedOrgId);
        if (langSelOrg) applyGaugeWindowLabels(langSelOrg.w5s, langSelOrg.w7s);
        relabelElapsedMarkers(); // ▲ tooltips are imperative t() text too (ui/gauge-elapsed.js)
        // Same class of string as the gauge labels above: the per-bucket `title` notes are
        // imperative text built from CORE at render time, so a live language switch would otherwise
        // leave the previous language's tooltip on a row whose label already changed.
        //
        // 🪤 NOT "nothing above re-translates them" — an earlier version of this comment said that
        // and it is false on the primary path, where updateUI() reaches ui/render.js's own
        // renderAdditionalLimits() call and this line makes it the SECOND identical body swap
        // (measured). The call still has to be here: render.js only covers the primary org, so a
        // non-primary selection or a provider-only install (no lastStatus at all) never reaches it
        // and would keep the stale tooltip. Idempotent — the body is innerHTML-replaced and the
        // collapse header is static markup, so the redundant pass rebinds nothing.
        if (langSelOrg) renderAdditionalLimits(langSelOrg.additionalLimits);
        // Re-render org chips too (reflects plan name translations, etc.)
        if (state.collectedOrgs.length >= 2) showMultiOrgBadges(state.collectedOrgs);
        // Re-render overview cards (title + countdown strings are i18n).
        if (isOverviewActive()) renderOverview();
        loadFitnessMatrix();
      });
      // Notices and ads are LANGUAGE-TARGETED, not merely translated: a notice carries a
      // `lang` field and an ad campaign targets a lang, so switching language changes WHICH
      // items are eligible — re-rendering the ones already picked is not enough.
      // loadPopupAnnouncements re-reads getLang() (setLang above already updated it) and
      // re-runs both selections. The three sidebars already do this via fetchAds() on the
      // same event; the popup was the one that didn't, so its ad stayed in the previous
      // language until the popup was reopened.
      loadPopupAnnouncements();
    }
  });

  // Auto-refresh on background collection success (while side panel/popup is open)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // #4096: the upgrade made on claude.ai was seen (or the order ended) while this view is open — its buttons go.
    if (changes.pendingPlanOrder && _shownRaiseOrder != null && changes.pendingPlanOrder.newValue?.order_id !== _shownRaiseOrder) {
      _shownRaiseOrder = null;
      document.getElementById('plan-order-banner').classList.add('hidden');
    }

    // Sync theme when changed from options page
    if (changes['ct-theme']) {
      const pref = changes['ct-theme'].newValue || 'system';
      const resolved = pref === 'system'
        ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : pref;
      document.documentElement.setAttribute('data-theme', resolved);
      updateThemeBtn(pref);
    }

    // Team onboarding context updated from welcome page
    if (changes.onboardOrgName) {
      state.onboardOrgName = changes.onboardOrgName.newValue || null;
      updateUI(state.lastUpdateUIStatus);
    }

    // Cap-drop banner: repaint when either input changes (#1408, Codex FOLLOW-UP).
    // 🔴 It used to be computed at startup and on a language switch only, which was survivable
    // while it said the same thing every time — but it now depends on `collectedOrgs` (for the
    // org NAMES) and is dismissible per drop-SET. In a side panel left open, that meant a
    // dismissal of {A} silently swallowed {A,B} arriving afterwards, and a banner that fell back
    // to a bare provider label because names had not loaded yet could never correct itself.
    // 🪤 `collectedOrgs` is handled below too, for the org chips — deliberately a separate `if`
    // rather than a shared branch: these two consumers want different things from the same key,
    // and folding them would couple the banner's fate to the chip-rendering conditions.
    if (changes[CAP_DROP_KEY] || changes[CAP_DROP_ACK_KEY] || changes.collectedOrgs) {
      checkCapDrops();
    }
    // The chips grey out cap-dropped orgs (ui/org-selector.js markCapDroppedChips) — redraw them when
    // only the drop record moved; a collectedOrgs change redraws them below anyway.
    if (changes[CAP_DROP_KEY] && !changes.collectedOrgs && state.collectedOrgs.length >= 2) {
      showMultiOrgBadges(state.collectedOrgs);
    }

    // Immediately refresh org chips when collectedOrgs changes
    if (changes.collectedOrgs) {
      state.collectedOrgs = changes.collectedOrgs.newValue || [];
      _orgsLive = true;
      const viewTabs = document.getElementById('view-tabs');
      if (state.collectedOrgs.length >= 2) {
        showMultiOrgBadges(state.collectedOrgs);
        if (viewTabs) viewTabs.classList.remove('hidden');
        // If the overview is on screen, re-render its cards with the fresh data;
        // otherwise just refresh the open detail view (without switching).
        if (isOverviewActive()) {
          renderOverview();
        } else if (state.selectedOrgId) {
          selectOrg(state.selectedOrgId, null);
        }
        // Tabs may have just been unhidden (single→multi) without going through
        // enter{Overview,Detail}; mark the active tab to match the visible view.
        syncViewTabs();
      } else {
        // Orgs dropped to single — leave the overview, remove stale chip DOM, reset to primary
        if (viewTabs) viewTabs.classList.add('hidden');
        const existingChips = document.getElementById('org-chips');
        if (existingChips) existingChips.remove();
        const existingBadge = document.getElementById('org-badge');
        if (existingBadge) existingBadge.remove();
        const primary = state.collectedOrgs[0];
        if (primary) {
          enterDetail(primary.uuid);
        } else {
          // Zero orgs (e.g. account reset / sign-out): leave the overview so the
          // no-data / onboarding shell rendered by updateUI() below is visible —
          // without this the body stays in overview mode and freezes the screen.
          exitOverview();
          refreshDashboardLinks(null); // no org → plain dashboard
        }
      }
      // Re-render the status UI with the newly-arrived org data. Without this,
      // a provider-only (e.g. Gemini) collection that completes while the panel
      // is open never re-runs the provider-only / demote / onboarding / footer-
      // email decisions in _updateUICore — they were evaluated on the first
      // paint when state.collectedOrgs was still empty, leaving a stale "Claude
      // collection failed" banner + onboarding + missing footer email until the
      // panel is reopened. The lastStatus handler below returns early when only
      // collectedOrgs changed, so this is the sole re-render trigger then.
      // Not before the first status paint: lastUpdateUIStatus is still unset there, and rendering
      // it paints "no data" (+ the first-run block) over an install that has a status (#2304).
      // That paint reads collectedOrgs from state, which this handler has just updated.
      if (_statusReady) updateUI(state.lastUpdateUIStatus);
    }

    // Live-apply the extra-usage card visibility toggled from the Options page,
    // so the open side panel reflects it immediately (no reopen needed).
    if (changes.hiddenExtraUsage) {
      if (changes.hiddenExtraUsage.newValue) {
        // Hide instantly without a full re-render (non-disruptive).
        const sec = document.getElementById('extra-usage-section');
        if (sec) sec.style.display = 'none';
      } else if (state.collectedOrgs?.length >= 2 && state.selectedOrgId) {
        // Re-render the currently-viewed org so its card repopulates + shows.
        selectOrg(state.selectedOrgId, null);
      } else if (state.lastUpdateUIStatus) {
        updateUI(state.lastUpdateUIStatus);
      }
    }

    if (!changes.lastStatus) return;
    const status = changes.lastStatus.newValue;
    if (status) queueStatusRender(status);
  });

  // Manual collection button
  document.getElementById('collect-btn').addEventListener('click', () => {
    const btn = document.getElementById('collect-btn');
    btn.disabled = true;
    btn.classList.add('loading');
    btn.textContent = t('collecting');

    chrome.runtime.sendMessage({ type: 'MANUAL_COLLECT' }, (result) => {
      btn.disabled = false;
      btn.classList.remove('loading');
      btn.textContent = t('btn_collect');
      // Reset onboarding CTA
      const obBtn = document.getElementById('ob-collect-btn');
      if (obBtn) { obBtn.disabled = false; obBtn.textContent = t('ob_cta'); }

      if (chrome.runtime.lastError) {
        showError(t('cancel_fail'));
        return;
      }

      // Update UI with saved lastStatus — single callback to avoid race conditions
      getLocalWithHistory({ lastStatus: null, collectedOrgs: [] }, (r) => {
        state.collectedOrgs = r.collectedOrgs || [];
        const s = r.lastStatus;
        if (s) {
          updateUI(s);
          state.currentPlan = s?.snapshot?.plan || null;
          state.currentSnapshot = s?.snapshot || null;
        }

        // Refresh org chips
        if (result && result.success) {
          if (!state.orgList) loadOrgSelector();
          if (state.collectedOrgs.length >= 2) {
            showMultiOrgBadges(state.collectedOrgs);
          }
          chrome.storage.local.remove('fitnessCache', () => loadFitnessMatrix());
        }

        // Non-Claude org: selectOrg is called from collectedOrgs onChange; skip chart/banner
        if (!state.selectedOrgId || state.selectedOrgId === s?.snapshot?.claude_org_uuid) {
          redrawDetail();
        }
      });
    });
  });

  // Onboarding CTA button -> start collection
  document.getElementById('ob-collect-btn').addEventListener('click', () => {
    document.getElementById('collect-btn').click();
    const obBtn = document.getElementById('ob-collect-btn');
    obBtn.disabled = true;
    obBtn.textContent = t('ob_collecting');
  });

  // Side panel / popup mode switch
  const openTabBtn = document.getElementById('open-tab-btn');

  // Side panel pin hint (one-time)
  chrome.storage.local.get({ pinHintDismissed: false, preferSidePanel: true, lastStatus: null }, (ph) => {
    if (ph.preferSidePanel && !ph.pinHintDismissed) {
      const pinHint = document.getElementById('pin-hint');
      const pinText = document.getElementById('pin-hint-text');
      if (pinHint && pinText) {
        const pinSvg = '<svg width="14" height="14" viewBox="0 0 24 24" style="vertical-align:-3px"><path d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z" fill="none" stroke="#5b21b6" stroke-width="1.5"/></svg>';
        pinText.innerHTML = t('pin_hint_text_html').replace('{pin}', pinSvg);
        // Show badge with actual utilization
        const snap = ph.lastStatus?.snapshot;
        const badgeEl = document.getElementById('pin-hint-badge');
        if (badgeEl && snap) {
          const util = Math.round(Math.max(snap.five_hour?.utilization || 0, snap.seven_day?.utilization || 0));
          badgeEl.textContent = util + '%';
        }
        const beforeEl = document.getElementById('pin-hint-before');
        const afterEl = document.getElementById('pin-hint-after');
        if (beforeEl) beforeEl.textContent = t('pin_hint_before');
        if (afterEl) afterEl.textContent = t('pin_hint_after');
        pinHint.style.display = 'block';
        document.getElementById('pin-hint-close').addEventListener('click', () => {
          pinHint.style.display = 'none';
          chrome.storage.local.set({ pinHintDismissed: true });
        });
      }
    }
  });

  // Determine mode based on preferSidePanel
  chrome.storage.local.get({ preferSidePanel: true }, (r) => {
    if (r.preferSidePanel) {
      // Side panel mode: "Switch to popup" button
      openTabBtn.title = t('btn_back_popup') || 'Switch to popup';
      openTabBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M3 4a1 1 0 011-1h12a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V4zm10 0v12h3V4h-3zM4 4v12h7V4H4z" clip-rule="evenodd"/></svg>';
      openTabBtn.addEventListener('click', async () => {
        await chrome.storage.local.set({ preferSidePanel: false });
        chrome.runtime.sendMessage({ type: 'SET_SIDE_PANEL_MODE', enabled: false });
        // Show toast, fade out, then close
        const toast = document.createElement('div');
        toast.textContent = t('toast_popup_next') || 'Next time it will open as a popup';
        toast.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#312e81;color:white;padding:10px 20px;border-radius:8px;font-size:12px;font-weight:600;z-index:9999;transition:opacity 0.5s;white-space:nowrap;';
        document.body.appendChild(toast);
        setTimeout(() => { toast.style.opacity = '0'; }, 1200);
        setTimeout(() => { window.close(); }, 1800);
      });
    } else {
      // Popup mode: hide switch button if sidePanel API is unavailable (e.g. Arc)
      if (!(chrome.sidePanel && chrome.sidePanel.open)) {
        openTabBtn.style.display = 'none';
      } else {
        openTabBtn.addEventListener('click', async () => {
          try {
            const win = await chrome.windows.getCurrent();
            await chrome.sidePanel.open({ windowId: win.id });
            await chrome.storage.local.set({ preferSidePanel: true });
            chrome.runtime.sendMessage({ type: 'SET_SIDE_PANEL_MODE', enabled: true });
            window.close();
          } catch (e) {
            chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
          }
        });
      }
    }
  });

  // Open settings page
  document.getElementById('options-btn').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  // Chart tab switching
  document.querySelectorAll('.chart-tab').forEach(tab => {
    if (tab.id === 'chart-autoroll-btn') {
      // Play/Pause toggle button
      tab.addEventListener('click', (e) => {
        e.stopPropagation();
        _toggleChartAutoRoll();
      });
    } else if (tab.id === 'chart-yaxis-btn') {
      // Y-axis auto / 100% toggle button
      tab.addEventListener('click', (e) => {
        e.stopPropagation();
        _toggleChartYAxis();
      });
    } else {
      // 5h/7d tab manual click
      tab.addEventListener('click', (e) => {
        e.stopPropagation();
        _switchChartTab(tab.dataset.tab);
        // Reset timer if auto-rolling on manual click
        if (isChartAutoRoll() && isChartRolling()) {
          _stopChartAutoRoll();
          _startChartAutoRoll();
        }
      });
    }
  });
  // Chart card click opens dashboard (deep-linked to the viewed org)
  document.getElementById('chart-section').addEventListener('click', () => {
    chrome.tabs.create({ url: dashboardUrl(state.selectedOrgId) });
  });

  // Smart recommendation dismiss button
  document.getElementById('smart-rec-dismiss').addEventListener('click', () => {
    // Dismiss/mute are Claude-only (the button is hidden for other providers in ui/recommend.js).
    // Guard the handler too, like the execute button below: a synthetic click, or a delayed
    // DISMISS callback landing after the user switched to a ChatGPT org, must not stamp
    // "current_plan_ok" onto the now-visible ChatGPT rec.
    if ((state.recProvider || 'claude') !== 'claude') return;
    chrome.runtime.sendMessage({ type: 'DISMISS_RECOMMENDATION' }, (res) => {
      // Adopt the window the background just stored, so a re-render inside THIS popup open (an org
      // switch, a status push) does not redraw the card we are about to hide.
      if (res?.dismiss) state.recDismiss = res.dismiss;
      // ...and drop the in-memory copy too. ui/org-selector.js:368 restores the card from
      // `state.lastRecommendation` when the user returns to the primary org, BEFORE consulting
      // storage — so leaving it set makes the suppression depend entirely on the record above
      // having arrived. Same clear the plan-change path already does.
      state.lastRecommendation = null;
      document.getElementById('smart-rec-detail').classList.add('hidden');
      document.getElementById('smart-rec-mute').classList.add('hidden');
      document.getElementById('recommendation').textContent = t('current_plan_ok');
      document.getElementById('recommendation').style.color = 'var(--text-primary)';
      chrome.storage.local.get({ lastStatus: {} }, (r) => {
        const rt = r.lastStatus?.recommendation?.type;
        if (rt) showRecFeedback(rt);
      });
    });
  });

  // Smart recommendation permanent mute button
  document.getElementById('smart-rec-mute').addEventListener('click', () => {
    if ((state.recProvider || 'claude') !== 'claude') return; // Claude-only, same as dismiss above
    chrome.runtime.sendMessage({ type: 'MUTE_RECOMMENDATION' }, (res) => {
      if (res?.dismiss) state.recDismiss = res.dismiss;
      state.lastRecommendation = null;
      document.getElementById('smart-rec-detail').classList.add('hidden');
      document.getElementById('smart-rec-mute').classList.add('hidden');
      document.getElementById('recommendation').textContent = t('current_plan_ok');
      document.getElementById('recommendation').style.color = 'var(--text-primary)';
    });
  });

  // The plan confirmation modal is shared by every surface that can trigger a Claude plan change,
  // because it is the ONLY surface that states an upgrade bills the card on the spot (#820, and
  // inquiry #182 before it). Callers supply the numbers and the action; the copy, the colours and
  // the direction logic live here once so the two entry points cannot drift apart.
  // `_planConfirmAction` is the pending caller's action — the single #src-modal-confirm listener
  // dispatches to it, so adding a third caller means calling openPlanConfirmModal(), never wiring
  // a new confirm handler.
  let _planConfirmAction = null;
  let _shownRaiseOrder = null; // order id of the claude.ai upgrade order the banner shows (#4096)

  function openPlanConfirmModal({ fromPlan, toPlan, isUpgrade, fromCost, toCost, costDiff, byLink = false, account = null, onConfirm }) {
    document.getElementById('src-modal-title').textContent = t(isUpgrade ? 'confirm_upgrade_title' : 'confirm_downgrade_title');
    document.getElementById('src-modal-plan').textContent = t('confirm_plan_change', planDisplayName(fromPlan), planDisplayName(toPlan));

    const costEl = document.getElementById('src-modal-cost');
    if (fromCost != null && toCost != null) {
      costEl.textContent = isUpgrade
        ? t('opt_cost_up', fromCost, toCost, costDiff)
        : t('opt_cost_down', fromCost, toCost, costDiff);
    } else {
      costEl.textContent = '';
    }

    // #4096: byLink = the person pays on claude.ai themselves — this button only opens that screen, so it says neither
    // 「지금 결제됩니다」 nor an amount beyond the list price; the exact charge is on claude.ai.
    document.getElementById('src-modal-timing').textContent = byLink
      ? t('raise_link_timing', planDisplayName(toPlan)) + ' ' + (account ? t('raise_link_account', account) : t('raise_link_account_check'))
      : t(isUpgrade ? 'confirm_timing_immediate' : 'confirm_timing_renewal');
    // Direction-specific, because only ONE of these two moves money. The shared line said the
    // plan would change but never that a card would be charged, which is what inquiry #182 hit:
    // an upgrade bills on the spot and is hard to unwind, a downgrade waits for the renewal and
    // bills nothing now. Red for the charging one, amber for the other — the severity IS the
    // difference between them, so it cannot be a constant.
    // Dark mode takes the lighter red (#dc2626 on the dark card is ~4:1 — the one line that must
    // not be skimmed should not be the hardest to read), matching how popup.html pairs its reds.
    const warnEl = document.getElementById('src-modal-warning');
    warnEl.textContent = t(byLink ? 'raise_link_warning' : isUpgrade ? 'confirm_warning_upgrade' : 'confirm_warning');
    warnEl.style.color = isUpgrade && !byLink ? (_isDark() ? '#fca5a5' : '#dc2626') : '#d97706';

    const confirmBtn = document.getElementById('src-modal-confirm');
    confirmBtn.textContent = byLink ? t('raise_link_btn', planDisplayName(toPlan)) : t(isUpgrade ? 'confirm_upgrade_btn' : 'confirm_downgrade_btn');
    confirmBtn.style.background = isUpgrade ? '#059669' : '#d97706';
    confirmBtn.disabled = false;
    confirmBtn.classList.remove('loading');

    document.getElementById('src-modal-cancel').textContent = t('confirm_cancel');

    _planConfirmAction = onConfirm;
    document.getElementById('smart-rec-confirm-modal').style.display = 'flex';
  }

  // Every dismissal path funnels here. Clearing the action matters: leaving it set would let a
  // later stray confirm click execute the plan change the user just backed out of.
  function closePlanConfirmModal() {
    document.getElementById('smart-rec-confirm-modal').style.display = 'none';
    _planConfirmAction = null;
  }

  // Smart recommendation execute button — show confirmation modal
  document.getElementById('smart-rec-btn').addEventListener('click', () => {
    // Plan-change execution is Claude-only. The button is already hidden for other providers
    // (ui/recommend.js); this second check makes a stale/injected click a no-op rather than a
    // claude.ai plan change triggered by a ChatGPT recommendation.
    if ((state.recProvider || 'claude') !== 'claude') return;
    const shownOrgId = state.selectedOrgId;
    chrome.storage.local.get({ lastStatus: {}, [RAISE_VIA_KEY]: null }, (result) => {
      const recommendation = result.lastStatus?.recommendation;
      if (!recommendation?.type) return;
      const byLink = recommendation.type === 'upgrade' && !isDirectRaise(result[RAISE_VIA_KEY]);
      // The user switched org while this read was in flight: the card they clicked is gone.
      if (state.selectedOrgId !== shownOrgId) return;

      openPlanConfirmModal({
        fromPlan: recommendation.from_plan,
        toPlan: recommendation.to_plan,
        isUpgrade: recommendation.type === 'upgrade',
        fromCost: recommendation.from_cost,
        toCost: recommendation.to_cost,
        costDiff: recommendation.cost_diff,
        // The org on screen when the modal opened; _executeRecommendedPlanChange also refuses if
        // the screen has moved on since (#2064, Codex 3R·4R).
        byLink, account: byLink ? result.lastStatus?.snapshot?.claude_org_name : null,
        onConfirm: () => (byLink ? _openRaiseLink(null) : _executeRecommendedPlanChange(shownOrgId)),
      });
    });
  });

  // Confirmation modal — confirm button. Dispatches to whichever caller opened the modal; it must
  // stay a pure dispatcher so no execution path can bypass openPlanConfirmModal().
  document.getElementById('src-modal-confirm').addEventListener('click', () => {
    const action = _planConfirmAction;
    if (!action) return; // modal open with no pending action (stale/injected click) — do nothing
    const confirmBtn = document.getElementById('src-modal-confirm');
    confirmBtn.disabled = true;
    confirmBtn.classList.add('loading');
    confirmBtn.textContent = t('changing');
    action();
  });

  // #4096: open claude.ai's upgrade screen (background.js). An order keeps its banner until the new plan is seen.
  function _openRaiseLink(po) {
    chrome.runtime.sendMessage({ type: 'OPEN_RAISE_LINK', order_id: po ? po.order_id : null }, (res) => {
      const failed = chrome.runtime.lastError || !res?.success;
      closePlanConfirmModal();
      document.getElementById('src-modal-confirm').classList.remove('loading');
      if (po && res?.error === ERR_PLAN_ORDER_INACTIVE) {
        document.getElementById('plan-order-banner').classList.add('hidden');
        showError(t('plan_order_inactive'));
      } else if (failed) showError(res?.error || t('collect_fail'));
      else if (po) _showRaiseWaiting();
    });
  }

  /** The order banner after claude.ai was opened: nothing is done until the new plan is seen there. */
  function _showRaiseWaiting() {
    const reasonEl = document.getElementById('plan-order-reason');
    reasonEl.classList.remove('hidden');
    reasonEl.textContent = t('raise_link_waiting');
    document.getElementById('plan-order-accept').textContent = t('raise_link_again');
  }

  function _executeRecommendedPlanChange(shownOrgId) {
    const confirmBtn = document.getElementById('src-modal-confirm');

    const btn = document.getElementById('smart-rec-btn');
    btn.disabled = true;

    chrome.storage.local.get({ lastStatus: {} }, (result) => {
      const recommendation = result.lastStatus?.recommendation;
      if (!recommendation?.type || state.selectedOrgId !== shownOrgId) { closePlanConfirmModal(); btn.disabled = false; return; }

      // orgUuid = the org this card was rendered on; bg/plan.js refuses if it is not the target (#2064).
      chrome.runtime.sendMessage({ type: 'EXECUTE_PLAN_CHANGE', recommendation, orgUuid: shownOrgId || null }, (res) => {
        closePlanConfirmModal();
        confirmBtn.disabled = false;
        confirmBtn.classList.remove('loading');
        btn.disabled = false;
        if (res?.success) {
          // Hide entire recommendation section after successful plan change
          state.lastRecommendation = null;
          state.planChangedTo = recommendation.to_plan || recommendation.toPlan;
          document.getElementById('smart-rec-detail').classList.add('hidden');
          document.getElementById('smart-rec-btn').classList.add('hidden');
          document.getElementById('smart-rec-dismiss').classList.add('hidden');
          document.getElementById('smart-rec-mute').classList.add('hidden');
          document.getElementById('recommendation').textContent = t('change_done');
          document.getElementById('recommendation').style.color = '#059669';
          // Clear recommendation from storage so it won't reappear on popup reopen
          chrome.storage.local.get({ lastStatus: {} }, (s) => {
            const ls = s.lastStatus || {};
            delete ls.recommendation;
            chrome.storage.local.set({ lastStatus: ls });
          });
          showRecFeedback(recommendation.type);
        } else if (res?.error === ERR_PLAN_CHANGED_EXTERNALLY) {
          // The plan already moved on claude.ai, so this recommendation is answering a question
          // that no longer exists — and executePlanChange has just dismissed it server-side and
          // cleared it from storage. Take the card down with it. Without this the popup only
          // swaps the button label back and leaves a live "execute" control for a change that
          // already happened; _updateUICore renders a rec when there is one but has no branch
          // that hides one, so nothing else in this open would remove it.
          state.lastRecommendation = null;
          document.getElementById('recommendation-row')?.classList.add('hidden');
          document.getElementById('smart-rec-detail').classList.add('hidden');
          document.getElementById('smart-rec-btn').classList.add('hidden');
          document.getElementById('smart-rec-dismiss').classList.add('hidden');
          document.getElementById('smart-rec-mute').classList.add('hidden');
          showError(t('plan_already_changed') || res.error);
        } else if (res?.error === ERR_BILLDAY_MANAGED) {
          // #3868 B2-d: the button should not have been there — take it down and say who manages the plan.
          btn.classList.add('hidden');
          document.getElementById('smart-rec-billday')?.classList.remove('hidden');
          showError(t('rec_billday_managed'));
        } else {
          btn.textContent = t('opt_execute');
          showError(res?.error || t('collect_fail'));
        }
      });
    });
  }

  // Confirmation modal — cancel button
  document.getElementById('src-modal-cancel').addEventListener('click', () => {
    closePlanConfirmModal();
  });

  // Confirmation modal — backdrop click to close
  document.getElementById('smart-rec-confirm-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closePlanConfirmModal();
  });

  // Confirmation modal — ESC key to close
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = document.getElementById('smart-rec-confirm-modal');
      if (modal.style.display !== 'none') closePlanConfirmModal();
    }
  });

  // Render plan change order banner.
  //
  // Deliberately NOT gated on the primary org's provider. It used to be ("plan orders are
  // Claude-specific"), which was harmless only while the notification's Accept button executed the
  // order by itself. Now that Accept routes here (#820), that gate became a dead end: a user with a
  // ChatGPT/Gemini org pinned primary would get the notification, click Accept, land on a popup
  // that renders nothing, and have no way to accept or reject — the notification is already
  // cleared by then, and no result is ever reported to the server. (Codex.)
  //
  // The gate was also redundant. `pendingPlanOrder` is only ever set from a plan order the server
  // attached for THIS user (bg/collect.js), and orders are Claude-only, so its presence already
  // proves the user has a Claude org. The order itself is the signal — which provider happens to
  // be pinned primary in the popup is unrelated.
  renderPlanAutoCard(t);
  watchPlanAutoCards(t);
  renderDownAskCard(t);      // #4145: 「Claude 플랜을 낮출까요?」 — the one surface that accepts
  renderSeatCheckCards(t);   // #3089 B3: an admin asks whether this Claude seat is still used
  renderVatNoticeCards(t);   // #3418: the company business number an admin asked to add in billing settings
  chrome.storage.local.get({ pendingPlanOrder: null, completedPlanOrder: null }, (store) => {
    const po = store.pendingPlanOrder;
    _shownRaiseOrder = raisesByLink(po) ? po.order_id : null;
    const completed = store.completedPlanOrder;
    if (po) {
      const banner = document.getElementById('plan-order-banner');
      banner.classList.remove('hidden');
      banner.dataset.po = JSON.stringify(po);
      // An upgrade the org's auto optimization ASKS about (source auto_ask): no human requester to name.
      document.getElementById('plan-order-body').innerHTML = po.source === 'auto_ask'
        ? `<strong>${po.org_name}</strong> · <strong>${planDisplayName(po.from_plan)} → ${planDisplayName(po.to_plan)}</strong><br>${t(raisesByLink(po) ? 'plan_order_auto_ask_link' : 'plan_order_auto_ask')}`
        : `<strong>${po.org_name}</strong> ${t('plan_order_admin')}(${po.requested_by_name})<br>` +
          `<strong>${planDisplayName(po.from_plan)} → ${planDisplayName(po.to_plan)}</strong> ${t('plan_order_request')}`;
      if (po.reason) {
        const reasonEl = document.getElementById('plan-order-reason');
        reasonEl.classList.remove('hidden');
        reasonEl.textContent = '💬 ' + po.reason;
      }
      const fromCost = PLAN_MONTHLY_COST_USD[po.from_plan] || 0;
      const toCost = PLAN_MONTHLY_COST_USD[po.to_plan] || 0;
      const diff = toCost - fromCost;
      const diffStr = diff > 0 ? `+$${diff}` : `-$${Math.abs(diff)}`;
      document.getElementById('plan-order-cost').textContent = `$${fromCost}/${t('month_short')} → $${toCost}/${t('month_short')} (${diffStr})`;
      if (raisesByLink(po)) {
        document.getElementById('plan-order-accept').textContent = t('raise_link_btn', planDisplayName(po.to_plan));
        if (po.link_opened_at) _showRaiseWaiting();
      }
    } else if (completed && Date.now() - completed.completedAt < 3600000) {
      // Order completed within the last hour — success notice
      const isUp = PLAN_HIERARCHY.indexOf(completed.to_plan) > PLAN_HIERARCHY.indexOf(completed.from_plan);
      let dDesc = t('plan_downgrade_desc');
      if (!isUp && state.currentSnapshot?.subscription?.renewal_date) {
        const rd = new Date(state.currentSnapshot.subscription.renewal_date);
        dDesc = t('plan_downgrade_desc_date', `${rd.getMonth() + 1}/${rd.getDate()}`);
      }
      const el = document.getElementById('plan-order-completed');
      el.classList.remove('hidden');
      el.style.background = '#f0fdf4';
      el.style.borderColor = '#bbf7d0';
      document.getElementById('plan-order-completed-body').innerHTML =
        `<div style="font-size:13px;font-weight:600;margin-bottom:4px">✅ ${planDisplayName(completed.to_plan)}${isUp ? t('plan_changed_now') : t('plan_changed_scheduled')}</div>` +
        `<div style="font-size:11px;color:var(--text-secondary);margin-bottom:6px">${isUp ? t('plan_upgrade_desc') : dDesc}</div>` +
        `<a href="https://claude.ai/settings/billing" target="_blank" style="font-size:11px;color:var(--accent);text-decoration:none;font-weight:500">${t('plan_check_settings')} →</a>`;
    }
  });

  // Plan change order accept/reject buttons.
  // An admin-ordered upgrade calls the same upgrade_to_max as a recommendation-driven one and is
  // billed by Anthropic on the spot, so it goes through the same confirmation modal (#820). The
  // banner shows the cost, but showing a number is not the same as making the user acknowledge a
  // charge — the modal is the surface that says "you are being charged now".
  document.getElementById('plan-order-accept').addEventListener('click', () => {
    const _po = (() => { try { return JSON.parse(document.getElementById('plan-order-banner').dataset.po || '{}'); } catch { return {}; } })();
    if (!_po.to_plan || !_po.from_plan) return;
    const fromCost = PLAN_MONTHLY_COST_USD[_po.from_plan];
    const toCost = PLAN_MONTHLY_COST_USD[_po.to_plan];
    openPlanConfirmModal({
      fromPlan: _po.from_plan,
      toPlan: _po.to_plan,
      isUpgrade: PLAN_HIERARCHY.indexOf(_po.to_plan) > PLAN_HIERARCHY.indexOf(_po.from_plan),
      fromCost, toCost,
      // The i18n templates already carry the sign ('+${2}' / 'save ${2}'), so pass the magnitude.
      costDiff: (fromCost != null && toCost != null) ? Math.abs(toCost - fromCost) : null,
      byLink: raisesByLink(_po), account: _po.raise_org_name || null,
      onConfirm: raisesByLink(_po) ? () => _openRaiseLink(_po) : () => _acceptPlanOrder(_po),
    });
  });

  function _acceptPlanOrder(_po) {
    const btn = document.getElementById('plan-order-accept');
    btn.disabled = true;
    btn.textContent = t('changing') || '변경 중...';
    chrome.runtime.sendMessage({ type: 'RESPOND_PLAN_ORDER', action: 'accept', order_id: _po.order_id }, (res) => {
      closePlanConfirmModal();
      if (res?.success) {
        const isUpgrade = PLAN_HIERARCHY.indexOf(_po.to_plan) > PLAN_HIERARCHY.indexOf(_po.from_plan);
        const banner = document.getElementById('plan-order-banner');
        // Switch banner to success notice
        const _isDk = document.documentElement.dataset.theme === 'dark';
        banner.style.background = _isDk ? '#052e16' : '#f0fdf4';
        banner.style.borderColor = _isDk ? '#166534' : '#bbf7d0';
        const body = document.getElementById('plan-order-body');
        let downgradeDesc = t('plan_downgrade_desc');
        if (!isUpgrade && state.currentSnapshot?.subscription?.renewal_date) {
          const rd = new Date(state.currentSnapshot.subscription.renewal_date);
          downgradeDesc = t('plan_downgrade_desc_date', `${rd.getMonth() + 1}/${rd.getDate()}`);
        }
        body.innerHTML = `<div style="font-size:13px;font-weight:600;margin-bottom:4px">✅ ${planDisplayName(_po.to_plan)}${isUpgrade ? t('plan_changed_now') : t('plan_changed_scheduled')}</div>` +
          `<div style="font-size:11px;color:var(--text-secondary);margin-bottom:6px">${isUpgrade ? t('plan_upgrade_desc') : downgradeDesc}</div>` +
          `<a href="https://claude.ai/settings/billing" target="_blank" style="font-size:11px;color:var(--accent);text-decoration:none;font-weight:500">${t('plan_check_settings')} →</a>`;
        // Hide buttons
        document.getElementById('plan-order-accept').style.display = 'none';
        document.getElementById('plan-order-reject').style.display = 'none';
        const reasonEl = document.getElementById('plan-order-reason');
        if (reasonEl) reasonEl.style.display = 'none';
        const costEl = document.getElementById('plan-order-cost');
        if (costEl) costEl.style.display = 'none';
        // Close banner after 10 seconds
        setTimeout(() => banner.classList.add('hidden'), 10000);
      } else if (res?.error === 'Plan already changed externally') {
        // Plan was already changed — hide the stale banner
        document.getElementById('plan-order-banner').classList.add('hidden');
        showError(t('plan_already_changed') || 'Plan already changed');
      } else if (res?.error === ERR_PLAN_ORDER_INACTIVE) {
        // Withdrawn / expired / replaced: nothing was changed. The next collection shows what is open now.
        document.getElementById('plan-order-banner').classList.add('hidden');
        showError(t('plan_order_inactive'));
      } else {
        // ERR_PLAN_ORDER_RUNNING: the same order is still running from an earlier accept (deploy-1.59.11 R3-B1) —
        // nothing new was started; the button comes back below while the order is still in the slot (R4-B2).
        showError(res?.error === ERR_PLAN_ORDER_RUNNING ? t('plan_order_running') : (res?.error || t('collect_fail')));
        // Retry only while the order is still ours to answer: a claimed order that failed is over on the server
        // and has left the slot (bg/plan.js), so its button would only be refused (Codex up-ask R2-B4).
        chrome.storage.local.get('pendingPlanOrder', ({ pendingPlanOrder: cur }) => {
          if (cur && cur.order_id === _po.order_id) {
            btn.disabled = false;
            btn.textContent = t('plan_order_accept');
          } else {
            document.getElementById('plan-order-banner').classList.add('hidden');
          }
        });
      }
    });
  }
  // #2435: [거절] asks why (preset reason + optional note, no pause — the order is the admin's request).
  document.getElementById('plan-order-reject').addEventListener('click', async () => {
    // The order the banner SHOWS, not the slot as it is now (Codex up-ask R2-B3): a newer order may have replaced it.
    const po = (() => { try { return JSON.parse(document.getElementById('plan-order-banner').dataset.po || 'null'); } catch { return null; } })();
    const buttons = document.getElementById('plan-order-buttons');
    const box = document.getElementById('plan-order-reject-form');
    if (!buttons || !box) {
      // An older cached popup.html without the form slots: reject without a reason, as before.
      document.getElementById('plan-order-banner').classList.add('hidden');
      chrome.runtime.sendMessage({ type: 'RESPOND_PLAN_ORDER', action: 'reject', order_id: po?.order_id });
      return;
    }
    const isUp = !!po && PLAN_HIERARCHY.indexOf(po.to_plan) > PLAN_HIERARCHY.indexOf(po.from_plan);
    buttons.style.display = 'none';
    box.replaceChildren(buildRefuseForm(t, {
      reasons: manualRejectReasons(isUp),
      withPause: false,
      submitText: t('plan_order_reject'),
      onCancel: () => { box.replaceChildren(); buttons.style.display = 'flex'; },
      onSubmit: (v) => new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'RESPOND_PLAN_ORDER', action: 'reject', order_id: po?.order_id, reason: v.reason, note: v.note }, (res) => {
          if (!chrome.runtime.lastError && res?.error === ERR_PLAN_ORDER_INACTIVE) {
            // Replaced / withdrawn / expired: this form can never be accepted — close it (deploy-1.59.11 R1-B5).
            box.replaceChildren(); buttons.style.display = 'flex';
            document.getElementById('plan-order-banner').classList.add('hidden');
            showError(t('plan_order_inactive'));
            resolve(null);
            return;
          }
          if (chrome.runtime.lastError || !res?.success) { resolve(t('pa_refuse_failed')); return; }
          box.replaceChildren(); buttons.style.display = 'flex';
          document.getElementById('plan-order-banner').classList.add('hidden');
          resolve(null);
        });
      }),
    }));
  });

  // Cancel downgrade button
  document.getElementById('cancel-downgrade-btn').addEventListener('click', () => {
    const btn = document.getElementById('cancel-downgrade-btn');
    btn.disabled = true;
    btn.textContent = t('cancelling');

    chrome.runtime.sendMessage({ type: 'CANCEL_DOWNGRADE', orgUuid: state.selectedOrgId || null }, (res) => {
      if (chrome.runtime.lastError) {
        btn.disabled = false;
        btn.textContent = t('cancel_downgrade');
        showError(t('cancel_fail') + ': ' + chrome.runtime.lastError.message);
        return;
      }
      btn.disabled = false;
      if (res?.success) {
        document.getElementById('cancel-downgrade-wrap').style.display = 'none';
        document.getElementById('pending-row').classList.add('hidden');
        chrome.storage.local.remove('hiddenDowngradePlan');
        showSuccess(t('downgrade_cancelled'));
        chrome.runtime.sendMessage({ type: 'MANUAL_COLLECT' });
      } else {
        btn.textContent = t('cancel_downgrade');
        showError(res?.error || t('collect_fail'));
      }
    });
  });

  // Hide downgrade button (dismiss)
  document.getElementById('hide-downgrade-btn').addEventListener('click', (e) => {
    e.preventDefault();
    const pendingPlan = state.currentSnapshot?.subscription?.pending_plan;
    if (pendingPlan) {
      chrome.storage.local.set({ hiddenDowngradePlan: pendingPlan });
    }
    document.getElementById('cancel-downgrade-wrap').style.display = 'none';
  });

  // Privacy banner dismiss
  document.getElementById('privacy-dismiss').addEventListener('click', (e) => {
    e.preventDefault();
    // Per-provider flag (#1889): hiding ChatGPT's row must not hide Claude's, and vice versa.
    dismissPrivacyRow();
  });

  // Extra usage card hide (×) — restorable from Options
  const extraHideBtn = document.getElementById('extra-usage-hide');
  if (extraHideBtn) {
    extraHideBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      chrome.storage.local.set({ hiddenExtraUsage: true });
      const sec = document.getElementById('extra-usage-section');
      if (sec) sec.style.display = 'none';
      showSuccess(t('extra_usage_hidden_toast'));
    });
  }

  // Downgrade test button
  function setupDowngradeBtn(btnId, targetPlan) {
    document.getElementById(btnId).addEventListener('click', () => {
      const btn = document.getElementById(btnId);
      const statusEl = document.getElementById('plan-action-status');
      btn.disabled = true;
      statusEl.textContent = t('changing');
      statusEl.style.color = '#9a3412';

      chrome.runtime.sendMessage({ type: 'DOWNGRADE_TO', targetPlan, orgUuid: state.selectedOrgId || null }, (res) => {
        btn.disabled = false;
        if (chrome.runtime.lastError) {
          statusEl.textContent = t('cancel_fail');
          statusEl.style.color = '#dc2626';
          return;
        }
        if (res?.success) {
          statusEl.textContent = `${res.from} → ${res.to}`;
          statusEl.style.color = '#059669';
          setTimeout(() => {
            chrome.runtime.sendMessage({ type: 'GET_STATUS' }, updateUI);
          }, 2000);
        } else {
          // Same translation as every other error surface — a raw `err_http:400` here is a code
          // where a sentence belongs (Codex FOLLOW-UP, #1162).
          statusEl.textContent = _tErr(res?.error) || t('collect_fail');
          statusEl.style.color = '#dc2626';
        }
      });
    });
  }
  setupDowngradeBtn('downgrade-5x-btn', 'max_5x_monthly');
  setupDowngradeBtn('downgrade-pro-btn', 'pro_monthly');

  // Review nudge check
  checkReviewNudge();
});

// === Review Nudge (server-based) ===


// === Recommendation Feedback Toast ===

// === Recommendation rendering helper (shared by updateUI + selectOrg) ===

// === UI Update ===

// One-time nudge toward the web dashboard, shown right after a successful
// collection. Dashboard reach is the strongest retention signal for new users
// (esp. overseas: reachers churn ~4.9% vs ~19% for non-reachers), but the popup
// hides its onboarding block on success, leaving no prominent path. Show this
// up to a few times, then stop; any interaction (open or dismiss) ends it.

// Debounced wrapper: collapses rapid-fire updateUI calls (e.g. lastStatus + collectedOrgs changes)
function updateUI(status) {
  state.lastUpdateUIStatus = status;
  if (state.updateUITimer) clearTimeout(state.updateUITimer);
  state.updateUITimer = setTimeout(() => {
    state.updateUITimer = null;
    _updateUICore(state.lastUpdateUIStatus);
    // Single call site on purpose: _updateUICore has six early returns (independent /
    // provider-only / no-data / error paths), so calling this from inside it would need a call
    // per branch and the next branch added would silently strand a stale note on screen.
    // Derives the account itself and hides itself when there is nothing to say.
    renderSyncAccountNote();
  }, 50);
}


// === Gauge prediction markers ===
// === Common prediction function: projected utilization at reset ===

// These two overwrite the status line from outside the render (action confirmations, failures),
// so they must drop the tooltip the render may have attached — otherwise a "취소되었습니다" toast
// keeps a hover that says the install is local-only. (Codex, PR #948.)
/**
 * An `err_*` code → its localized sentence; anything else unchanged.
 *
 * 🔴 COLON-AWARE, and that is the whole reason this exists as a function. Codes that carry a
 * status (`err_auth_failed:401`, and since #1162 `err_server:503` / `err_http:400`) are ONE key
 * plus an argument — `t('err_server:503')` finds no such key and paints the bare code where a
 * sentence belongs. ui/render.js has always split them for the banner; the popup's action paths
 * did not, and #1162 widened the set of codes that reach them (Codex FOLLOW-UP).
 */
function _tErr(msg) {
  const raw = String(msg || '');
  if (!raw.startsWith('err_')) return msg;
  const colon = raw.indexOf(':');
  return colon > 0 ? t(raw.slice(0, colon), raw.slice(colon + 1)) : t(raw);
}

function showError(msg) {
  document.getElementById('status-indicator').className = 'status-dot red';
  // Translate if i18n key, otherwise display as-is
  const translated = _tErr(msg);
  const el = document.getElementById('status-text');
  el.textContent = translated;
  el.title = '';
}

function showSuccess(msg) {
  document.getElementById('status-indicator').className = 'status-dot green';
  const el = document.getElementById('status-text');
  el.textContent = msg;
  el.title = '';
}

// #2997: the click-free Google sign-in happened without a click, so the person is told which account
// it chose, with the account switch right there. Until they dismiss it (×), at most
// SILENT_NOTICE_TTL_MS after the sign-in.
// 🔴 It is a STATE rendered from storage, not an event consumed on display (Codex notice-R1): a
// consume-on-show version showed twice in popup + side panel, lost the notice when the sign-in
// landed mid-render, stayed up after an account switch elsewhere, and kept the old language. So:
// every render re-reads the CURRENT account and token, and storage changes / a language switch
// re-render it (listeners below in this file's init).
const SILENT_NOTICE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
let _silentNoticeExpiry = null;   // re-render at expiry: a side panel can stay open for days (notice-R2-B1)
async function renderSilentLoginNotice({ live = false } = {}) {
  const box = document.getElementById('silent-login-notice');
  if (!box) return;
  clearTimeout(_silentNoticeExpiry);
  _silentNoticeExpiry = null;
  const { [SILENT_NOTICE_KEY]: notice = null, extToken = null, independentAccount = null, serverSyncPaused = false } =
    await chrome.storage.local.get({ [SILENT_NOTICE_KEY]: null, extToken: null, independentAccount: null, serverSyncPaused: false });
  // Paused: "your usage is saved to the dashboard again" would contradict the paused panel right
  // under it (deploy-1.56.30 R1-B3). Hidden, not dropped — it is true again if they resume.
  if (serverSyncPaused === true) { box.classList.add('hidden'); return; }
  const fresh = notice && Number.isFinite(notice.at) && Date.now() - notice.at < SILENT_NOTICE_TTL_MS && notice.at <= Date.now() + 60_000;
  const same = !!independentAccount?.email && typeof notice?.email === 'string'
    && notice.email.toLowerCase() === String(independentAccount.email).toLowerCase();
  if (!notice || !fresh || !same || !extToken) {
    box.classList.add('hidden');
    // A notice that can no longer be true (expired, another account, signed out) is dropped. Safe
    // against the mid-render race: the notice is written AFTER the token and account
    // (bg/silent-relogin.js), so a present notice with no matching token means it is stale.
    if (notice) chrome.storage.local.remove(SILENT_NOTICE_KEY).catch(() => {});
    return;
  }
  document.getElementById('silent-login-notice-msg').textContent =
    t('silent_login_notice', notice.email)
    || `Signed in automatically with your Google account ${notice.email}. Your usage is saved to the dashboard again.`;
  // The existing account switch (footer #independent-signout: confirm → sign out → login card).
  // Hidden when that control is not offered on this install, rather than a link that does nothing.
  const sw = document.getElementById('silent-login-notice-switch');
  const footerSwitch = document.getElementById('independent-signout');
  // The footer switch is set up once, at popup init, from the account state of that moment. A
  // sign-in that lands while this view is open leaves it unbound, so the link would be hidden
  // (deploy-1.56.30 R1-B2). Re-initialise the view once — the reload binds it for the new state.
  // Only for a LIVE change: at init the footer was just set up for this very state, so an unbound
  // one there is by design (an email-only account has no switch) and must not cost a reload.
  if (live && footerSwitch && !footerSwitch.dataset.deauthBound && !sessionStorage.getItem('ctSilentNoticeReloaded')) {
    sessionStorage.setItem('ctSilentNoticeReloaded', '1');
    location.reload();
    return;
  }
  if (sw) {
    sw.textContent = t('account_switch_cta') || 'Switch account';
    sw.classList.toggle('hidden', !footerSwitch || footerSwitch.classList.contains('hidden'));
    sw.onclick = (e) => { e.preventDefault(); footerSwitch?.click(); };
  }
  // setTimeout caps at ~24.8 days; the TTL is 3, so the remaining time always fits.
  clearTimeout(_silentNoticeExpiry); // overlapping renders: keep only the latest timer (notice-R3 follow-up)
  _silentNoticeExpiry = setTimeout(renderSilentLoginNotice, Math.max(0, notice.at + SILENT_NOTICE_TTL_MS - Date.now()) + 1000);
  const close = document.getElementById('silent-login-notice-close');
  if (close) {
    close.title = t('silent_login_notice_close') || 'Dismiss';
    close.setAttribute('aria-label', close.title);
    close.onclick = () => { chrome.storage.local.remove(SILENT_NOTICE_KEY).catch(() => {}); box.classList.add('hidden'); };
  }
  box.classList.remove('hidden');
}
