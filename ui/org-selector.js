// Org selector + multi-org badges for the popup. Top of the UI dependency graph: a full view
// switch, so it imports charts/prediction/recommend. Imports are one-way (no ui/* module imports
// this); i18n `t` + CT_CONFIG are globals from classic scripts.
import { chatgptUsageUnread, escHtml, planDisplayName, gaugeColor, formatResetAbsolute, refreshDashboardLinks, setRenewalDisplay, recType, applyGaugeWindowLabels, usageWithheldForDisplay, extraUsageShown, usageWithheldText, appendUsageWithheldTip, showPrivacyRow, hidePrivacyRow, PRIVACY_DISMISS_KEYS } from './util.js';
import { renderGaugeReset } from './gauge-facts.js';
import { applyCollapseState, setCollapseSummary } from './collapsible.js';
import { drawCharts, _startChartAutoRoll, _stopChartAutoRoll, isChartAutoRoll, isChartRolling } from './charts.js';
import { state, _filteredHistory, primaryPlanFor } from './state.js';
import { setPredictHeadline, renderGaugePrediction, renderLimitReachedHeadline, renderStatusBanner, renderPeakBanner, _restoreGaugeHTML } from './prediction.js';
import { renderResetPassChip, modelPassGaugeLink } from './reset-pass-ui.js';
import { _shouldSuppressRec, _renderRecommendation, loadChatgptFitnessMatrix, showClaudeFitnessCache, hideFitnessMatrix } from './recommend.js';
import { _authedFetch } from './auth.js';
import { PROVIDER_LABELS, CAP_DROP_KEY } from '../bg/constants.js';
import { capDroppedIds, capDropIdentity } from '../bg/capdrop-view.js';
import { planOrderRank } from './plan-order.js';
import { TRAINING_CACHE_KEY_CHATGPT, chatgptTrainingStateFor } from '../bg/training-view.js';
import { renderLoginNudgeSpark } from './login-nudge.js';

// Human-readable label for a provider org, provider-qualified across all providers
// (e.g. "Claude Max 20x", "ChatGPT Pro 100", "Gemini Advanced"). Provider defaults to
// 'claude' when absent (Claude orgs may omit the field), matching the chip's `pv` default.
export function _providerOrgLabel(org) {
  if (!org) return '';
  const provider = org.provider || 'claude';
  // Display name (ChatGPT stored 'Pro 5x' → 'Pro 100'); this label is never parsed back into a plan.
  return [PROVIDER_LABELS[provider] || '', planDisplayName(org.plan, provider)].filter(Boolean).join(' ').trim();
}

export function loadOrgSelector() {
  chrome.runtime.sendMessage({ type: 'GET_ORGANIZATIONS' }, (res) => {
    if (chrome.runtime.lastError || !res?.success) return;
    const orgs = res.orgs;
    state.orgList = orgs;

    const container = document.getElementById('org-selector');
    if (!container) return;

    // Multi-org: show collected org badges if collectedOrgs exists
    // (includes both Claude orgs and ChatGPT accounts)
    chrome.storage.local.get({ collectedOrgs: null }, (local) => {
      state.collectedOrgs = local.collectedOrgs || [];
      if (local.collectedOrgs && local.collectedOrgs.length > 0) {
        showMultiOrgBadges(local.collectedOrgs);
        return;
      }

      // Single Claude org with no collectedOrgs — no selector needed
      if (orgs.length < 2) return;

      // Backward compatibility: handle existing selectedOrgId
      chrome.storage.sync.get({ selectedOrgId: null }, (config) => {
        if (config.selectedOrgId) {
          showOrgBadge(orgs, config.selectedOrgId);
        }
      });
    });
  });
}

function renderOrgSelector(container, orgs) {
  let html = '<div class="org-selector-title">' + t('org_selector_title') + '</div>';
  html += '<div class="org-selector-desc">' + t('org_selector_desc') + '</div>';

  for (const org of orgs) {
    html += '<div class="org-option" data-org-id="' + org.uuid + '">';
    html += '<div class="org-check"></div>';
    html += '<span class="org-name">' + escHtml(org.name) + '</span>';
    html += '<span class="org-plan">' + escHtml(planDisplayName(org.plan)) + '</span>';
    html += '</div>';
  }

  container.innerHTML = html;
  container.classList.remove('hidden');

  container.querySelectorAll('.org-option').forEach(el => {
    el.addEventListener('click', () => {
      const orgId = el.dataset.orgId;
      selectOrg(orgId, container);
    });
  });
}

/**
 * Paint the per-feature limit gauges (ChatGPT Codex weekly, Claude's scoped model e.g. "Fable").
 *
 * 🔴 EXPORTED because `selectOrg()` is not the only render path, and assuming it was is what
 * made #1181's fix a no-op for most Claude users. popup.js only calls selectOrg() when the
 * selected org DIFFERS from the Claude snapshot's org (popup.js ~L1728) — so a non-Claude org
 * always went through here, while the PRIMARY Claude org renders via render.js `_updateUICore`
 * instead. That is why this section could stay ChatGPT-only for so long without anyone noticing
 * the Claude half was unreachable: the one provider that skips this function is Claude.
 *
 * Fed by two collectors into one provider-neutral renderer: ChatGPT parses /wham/usage's
 * additional_rate_limits (bg/collect-chatgpt.js parseAdditionalLimits), and Claude projects its
 * `limits[]` weekly_scoped slots through bg/scoped-limits.js. Orgs with neither lack the field,
 * so this shows only where relevant.
 *
 * A falsy/empty list HIDES the section — required, not cosmetic: the element is shared by every
 * org, so leaving stale markup would show the previous org's limits under the current org's name.
 */
// Single-sourced with the sidebar through the classic core popup.html loads for exactly this
// reason (see its comment at the <script src="usage-shared.js"> tag). The slug fallback keeps
// today's behaviour if the core is somehow absent — a missing pretty name must never blank the
// row that carries the number.
function bucketDisplayName(name) {
  const core = globalThis.__ctUsageCore;
  return (core && core.bucketDisplayName) ? core.bucketDisplayName(name) : name;
}

/**
 * The sourced explanation for a bucket, or '' when we have nothing to say about the slug.
 *
 * A native `title` is the right affordance HERE and not on the dashboard: this is a desktop
 * extension popup with no touch surface, so the pointer-only tooltip the dashboard had to replace
 * with a real <button> (#1209) reaches everyone who can see the row. Rows for unmapped slugs simply
 * carry no title — better than a tooltip that repeats the label.
 *
 * 🔴 `getLang()`, NOT `CORE.detectLang()`. The popup's language is a SETTING: i18n.js resolves
 * `chrome.storage.sync.lang` and only falls back to browser detection when it is 'auto'. Calling
 * the detector directly would hand Korean copy to someone on a Korean browser who explicitly chose
 * English — every other localised string in this file already goes through getLang().
 */
function bucketNoteFor(name) {
  const core = globalThis.__ctUsageCore;
  if (!core || !core.bucketNote) return '';
  return core.bucketNote(name, getLang()) || '';
}

/** `org` (optional) = the collectedOrgs entry the limits belong to — for the model-pass link (#2938). */
export function renderAdditionalLimits(additionalLimits, org = null) {
  const addlSection = document.getElementById('additional-limits-section');
  const addlBody = document.getElementById('additional-limits-body');
  if (!addlSection || !addlBody) return;
  const limits = Array.isArray(additionalLimits) ? additionalLimits : [];
  if (!limits.length) {
    // Hide the SECTION (header included) and clear only the BODY — wiping the section would
    // delete the collapse header, and it never comes back: nothing re-creates static markup.
    addlSection.style.display = 'none';
    addlBody.innerHTML = '';
    return;
  }
  const windowLabel = (sec) => {
    if (typeof sec !== 'number' || sec <= 0) return '';
    if (sec % 86400 === 0) return (sec / 86400) + 'd';
    if (sec % 3600 === 0) return (sec / 3600) + 'h';
    return Math.round(sec / 60) + 'm';
  };
  addlSection.style.display = '';
  applyCollapseState(addlSection, 'addl');
  // Stands in for the body while collapsed, so the number survives collapsing.
  // Display name, not the raw slug — `gpt-reserve` told the reader nothing (#1312). The percent is
  // untouched: this surface has always drawn whatever the provider sent, and still does.
  setCollapseSummary(addlSection, limits.map(l => `${bucketDisplayName(l.name)} ${Math.max(0, Math.min(Math.round(l.used), 100))}%`).join(' · '));
  addlBody.innerHTML = limits.map((lim) => {
    const pct = Math.max(0, Math.min(Math.round(lim.used), 100));
    const color = gaugeColor(lim.used);
    const win = windowLabel(lim.windowSeconds);
    const label = escHtml(bucketDisplayName(lim.name)) + (win ? ` <span style="color:var(--text-muted);font-weight:400">(${win})</span>` : '');
    const reset = lim.resetsAt
      ? `<div class="gauge-sub" style="margin-top:3px">↻ ${escHtml(formatResetAbsolute(lim.resetsAt))}</div>`
      : '';
    // Escaped: the note is ours, but `title` sits inside an innerHTML string and the next entry
    // added to the map must not be able to break out of the attribute.
    const note = bucketNoteFor(lim.name);
    const titleAttr = note ? ' title="' + escHtml(note) + '"' : '';
    // A model reset pass (Claude 「Fable 초기화」, #2938) that lifts this very limit now.
    const rp = modelPassGaugeLink(org, lim);
    const rpLink = rp
      ? '<div class="gauge-sub" style="margin-top:3px"><a class="rp-note-link rp-model-link" href="' + escHtml(rp.url)
        + '" target="_blank" rel="noopener noreferrer" title="' + escHtml(rp.title) + '" style="color:inherit;font-weight:700">'
        + escHtml(rp.text) + '</a></div>'
      : '';
    return '<div class="gauge-row"' + titleAttr + '>'
      + '<div class="gauge-header"><span class="gauge-label">' + label + '</span>'
      + '<span class="gauge-value" style="color:' + color + '">' + pct + '%</span></div>'
      + '<div class="gauge-bar"><div class="gauge-fill" style="width:' + pct + '%;background:' + color + '"></div></div>'
      + reset + rpLink + '</div>';
  }).join('');
}

export function selectOrg(orgId, container) {
  if (container) {
    container.querySelectorAll('.org-option').forEach(el => {
      el.classList.toggle('selected', el.dataset.orgId === orgId);
    });
  }

  state.selectedOrgId = orgId;
  // Persist the viewed org so reopening the popup restores this selection — including a
  // non-Claude provider. This is the popup VIEW only: it writes storage.LOCAL and never
  // touches the pinned org / toolbar badge (storage.sync.selectedOrgId, set only by the
  // 📌 pin handler). Every selectOrg() caller passes the currently-viewed org, so this
  // stays in sync; popup.js init reads it back and prefers it when seeding the selection.
  if (orgId) chrome.storage.local.set({ lastViewedOrgId: orgId });
  refreshDashboardLinks(orgId); // keep static dashboard anchors pointed at the viewed org
  renderLoginNudgeSpark(); // the login nudge's 7-day line follows the viewed org (#2420)

  // Look up selected org data from collectedOrgs (+ lastStatus for recommendation restore)
  chrome.storage.local.get({ collectedOrgs: [], lastStatus: null }, (local) => {
    // A later selectOrg() owns the view now. Without this, a removed org's late callback ran the
    // fallback below AFTER the user picked another org and switched the view to the primary
    // (1.55.6 batch review).
    if (state.selectedOrgId !== orgId) return;
    state.collectedOrgs = local.collectedOrgs || [];
    const orgData = state.collectedOrgs.find(o => o.uuid === orgId);
    if (!orgData) {
      // The viewed org left collectedOrgs (cap drop, org removed — #813). Returning here left the
      // gone org's stale charts on screen, and every later selectOrg(sameId) — e.g. a resize —
      // returned at the same spot. Fall back by popup.js's stillValid rule: primary, else first.
      const fallback = state.collectedOrgs.find(o => o.isPrimary) || state.collectedOrgs[0];
      if (fallback && fallback.uuid !== orgId) selectOrg(fallback.uuid, container);
      return;
    }
    // Clear the prediction headline up front; the 5h-gauge branch below re-shows
    // it. Usage-based Enterprise / no-5h orgs never call renderGaugePrediction,
    // so without this a headline from a previous org would linger.
    setPredictHeadline(null);
    renderResetPassChip(orgData); // #2092 P1-1 — every branch below, Enterprise and no-limit included
    const hist = _filteredHistory();
    const isPrimary = orgData.isPrimary;
    const providerKey = orgData.provider || 'claude';
    const isClaudeOrg = providerKey === 'claude';
    const isEnterprise = /Enterprise/i.test(orgData.plan);
    // No-limit plan, flagged by the collector: Gemini Workspace/Business/Enterprise seats (they
    // report 0% windows) and an unmetered ChatGPT account (Enterprise pilot: no windows at all).
    // Show "no usage limits", not "0%" — and not the Claude usage-based Enterprise layout below:
    // unlimited credits say nothing about how the seat is billed.
    const isNoLimitPlan = (providerKey === 'gemini' || providerKey === 'chatgpt') && !!orgData.noLimits;
    // A ChatGPT account listed but not read this cycle: its usage is unknown (deploy-1.56.2 R1-B3).
    const isUsageUnread = chatgptUsageUnread(orgData);
    const isUsageBased = isEnterprise && orgData.h5 == null && orgData.d7 == null && !isNoLimitPlan && !isUsageUnread;
    // No 5h window (e.g. ChatGPT after the 5h limit was removed): h5 is null but 7d
    // is still reported. Hide the 5h gauge row entirely instead of showing "N/A".
    // Data-driven (not provider-gated) so a ChatGPT plan that DOES expose a 5h window
    // keeps it, and any future provider that drops 5h is handled the same way.
    const no5h = orgData.h5 == null && orgData.d7 != null;

    // resets_at: prefer collectedOrgs, fallback to primary
    const resetsAt5h = orgData.resetsAt5h || (isPrimary ? state.currentSnapshot?.five_hour?.resets_at : null);
    const resetsAt7d = orgData.resetsAt7d || (isPrimary ? state.currentSnapshot?.seven_day?.resets_at : null);

    // === 1. Display plan ===
    const planEl = document.getElementById('plan');
    // Qualify non-Claude plans with the provider name (e.g. "Gemini Advanced")
    // so the provider is identifiable even when no org chips are shown.
    if (planEl) planEl.textContent = _providerOrgLabel(orgData) || planDisplayName(orgData.plan) || '';

    // === 2. Update gauges ===
    const gaugeSection = document.getElementById('gauge-section');
    gaugeSection.classList.remove('hidden');
    const renewalGroup = document.getElementById('renewal-group');

    if (isUsageBased) {
      // Usage-based Enterprise: spending cap gauge
      if (renewalGroup) renewalGroup.style.display = 'none';
      if (orgData.spendLimit) {
        const usedDollars = Math.round((orgData.spendUsed || 0) / 100);
        const limitDollars = Math.round(orgData.spendLimit / 100);
        const spendPct = Math.min(Math.round((orgData.spendUsed || 0) / orgData.spendLimit * 100), 100);
        const spendColor = gaugeColor(spendPct);
        gaugeSection.innerHTML =
          '<div class="gauge-row"><div class="gauge-header">' +
          '<span class="gauge-label">Enterprise Spending</span>' +
          '<span class="gauge-value" style="color:' + spendColor + '">' + spendPct + '%</span></div>' +
          '<div class="gauge-bar"><div class="gauge-fill" style="width:' + Math.min(spendPct, 100) + '%;background:' + spendColor + '"></div></div>' +
          '<div class="gauge-sub" style="color:var(--text-secondary);font-size:10px">$' + usedDollars + ' / $' + limitDollars + '</div></div>';
      } else {
        gaugeSection.innerHTML = '<div style="text-align:center;padding:6px 0">'
          + '<div style="font-size:13px;font-weight:600;color:var(--accent)">Enterprise</div>'
          + '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px">' + t('enterprise_unlimited') + '</div>'
          + '</div>';
      }
    } else if (isUsageUnread) {
      // Same centred layout as the no-limit branch, saying the numbers were not read — not "0%"/"N/A".
      if (renewalGroup) renewalGroup.style.display = 'none';
      gaugeSection.innerHTML = '<div style="text-align:center;padding:6px 0">'
        + '<div style="font-size:13px;font-weight:600;color:var(--accent)">' + escHtml(_providerOrgLabel(orgData) || orgData.plan || 'ChatGPT') + '</div>'
        + '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px">' + escHtml(t('org_usage_unread')) + '</div>'
        + '</div>';
    } else if (isNoLimitPlan) {
      // No 5h/7d limits — mirror the Enterprise-unlimited layout with the plan name.
      if (renewalGroup) renewalGroup.style.display = 'none';
      gaugeSection.innerHTML = '<div style="text-align:center;padding:6px 0">'
        + '<div style="font-size:13px;font-weight:600;color:var(--accent)">' + escHtml(_providerOrgLabel(orgData) || orgData.plan || 'Gemini') + '</div>'
        + '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px">' + t('gemini_no_limit') + '</div>'
        + '</div>';
    } else {
      // 5h/7d gauge (common for Pro/Max/Team/Enterprise seat-based).
      // Renewal date source differs by provider: Claude exposes it only on the
      // primary personal org's snapshot (state.currentSnapshot.subscription);
      // non-Claude orgs (e.g. ChatGPT) carry a per-org renewalDate from their own
      // collector. Enterprise (seat-billed) never shows a personal renewal date.
      const orgRenewal = isEnterprise
        ? null
        : (isClaudeOrg
            ? (isPrimary ? state.currentSnapshot?.subscription?.renewal_date : null)
            : orgData.renewalDate);
      setRenewalDisplay(orgRenewal);
      _restoreGaugeHTML(gaugeSection);
      // Label from THIS org's reported window lengths. Must be here and not only in
      // _updateUICore(): that runs for the primary org and returns early for a selected
      // non-primary/provider org, so without this the detail view a ChatGPT Free/Go user actually
      // looks at keeps the static "7일 사용률" — and, because _restoreGaugeHTML() is a no-op when
      // the gauge already exists, would carry the PREVIOUS org's label across a switch (#954).
      applyGaugeWindowLabels(orgData.w5s, orgData.w7s);
      // Hide the whole 5h gauge row for no-5h orgs (ChatGPT); show it otherwise so a
      // prior no-5h org's hide is reset when switching back to a Claude/5h org.
      const row5h = document.getElementById('gauge-row-5h');
      if (row5h) row5h.style.display = no5h ? 'none' : '';
      const util5h = orgData.h5;
      const util7d = orgData.d7;
      // Establish the base reset line FIRST. renderGaugePrediction() may overwrite
      // this same container with the wait block when a window is at risk, so the
      // reset must be laid down before prediction runs — not after. hasWindow (the
      // 3rd arg) = the window has a value: it drives the idle hint when there's a
      // window but no reset, clears a stale wait block, and shows nothing for a
      // valueless gauge.
      renderGaugeReset('5h', resetsAt5h, util5h !== null && util5h !== undefined);
      renderGaugeReset('7d', resetsAt7d, util7d !== null && util7d !== undefined);
      if (util5h !== null && util5h !== undefined) {
        document.getElementById('gauge-5h-value').textContent = `${Math.round(util5h)}%`;
        document.getElementById('gauge-5h-fill').style.width = `${Math.min(util5h, 100)}%`;
        document.getElementById('gauge-5h-fill').style.background = gaugeColor(util5h);
        document.getElementById('gauge-5h-value').style.color = gaugeColor(util5h);
        renderGaugePrediction('5h', hist, 'h5', util5h, resetsAt5h, orgData.w5s);
      } else {
        // Plan without a 5h window (e.g. ChatGPT Pro 5x 'prolite', which exposes
        // only a weekly limit). Show N/A and clear any stale fill/prediction the
        // DOM kept from a previously viewed org — _restoreGaugeHTML() is a no-op
        // when the gauge element already exists, so we must reset it explicitly.
        const g5Val = document.getElementById('gauge-5h-value');
        if (g5Val) { g5Val.textContent = 'N/A'; g5Val.style.color = '#9ca3af'; }
        const g5Fill = document.getElementById('gauge-5h-fill');
        if (g5Fill) g5Fill.style.width = '0';
        renderGaugePrediction('5h', hist, 'h5', null, resetsAt5h, orgData.w5s); // self-hides on null
      }
      // Same rule as the primary path in render.js: one sentence about the account, and only when
      // the org's own observation says the provider answered with nothing.
      const withheld = usageWithheldForDisplay(orgData, util5h, util7d, isClaudeOrg ? orgData.extraUsage : null);
      if (withheld) {
        const g5r = document.getElementById('gauge-5h-reset');
        if (g5r) { g5r.textContent = usageWithheldText(orgData); appendUsageWithheldTip(g5r, orgData); }
        const g7r0 = document.getElementById('gauge-7d-reset');
        if (g7r0) g7r0.textContent = '';
      }
      if (util7d !== null && util7d !== undefined) {
        document.getElementById('gauge-7d-value').textContent = `${Math.round(util7d)}%`;
        document.getElementById('gauge-7d-fill').style.width = `${Math.min(util7d, 100)}%`;
        document.getElementById('gauge-7d-fill').style.background = gaugeColor(util7d);
        document.getElementById('gauge-7d-value').style.color = gaugeColor(util7d);
        renderGaugePrediction('7d', hist, 'd7', util7d, resetsAt7d, orgData.w7s);
      } else {
        // Plan without 7d data. Mirror the 5h else above: blank the value/fill AND
        // call renderGaugePrediction with null util so a stale 7d prediction badge/
        // marker from a previously viewed org is hidden (_restoreGaugeHTML is a no-op
        // on existing DOM, so it must be cleared explicitly here).
        const g7dVal = document.getElementById('gauge-7d-value');
        if (g7dVal) {
          g7dVal.textContent = 'N/A';
          g7dVal.style.color = '#9ca3af';
        }
        const g7dFill = document.getElementById('gauge-7d-fill');
        if (g7dFill) g7dFill.style.width = '0';
        renderGaugePrediction('7d', hist, 'd7', null, resetsAt7d, orgData.w7s); // self-hides on null
      }
      // Maxed-window "limit reached \u2014 wait until {reset}" strip (same as the primary render path).
      renderLimitReachedHeadline(util5h, resetsAt5h, util7d, resetsAt7d, orgData.w5s, orgData.w7s, orgData);
    }

    // === 3. Extra usage section (Claude Enterprise only) ===
    const extraSection = document.getElementById('extra-usage-section');
    if (extraSection) {
      const eu = isClaudeOrg ? orgData.extraUsage : null;
      if (extraUsageShown(eu)) {
        // Respect the user's hidden preference (set via the popup's × button).
        chrome.storage.local.get({ hiddenExtraUsage: false }, (cfg) => {
          if (cfg.hiddenExtraUsage) { extraSection.style.display = 'none'; return; }
          extraSection.style.display = '';
          const usedCents = eu.used_credits || 0;
          const limitCents = eu.monthly_limit || 1;
          const util = Math.round((usedCents / limitCents) * 100);
          const used = (usedCents / 100).toFixed(2);
          const limit = (limitCents / 100).toFixed(0);
          const color = util >= 90 ? '#ef4444' : util >= 70 ? '#f59e0b' : '#22c55e';
          const summaryText = document.getElementById('extra-usage-summary-text');
          if (summaryText) summaryText.innerHTML = `${t('extra_usage_label')} <span id="extra-usage-help" style="cursor:pointer;color:#9ca3af;font-size:10px">(?)</span> <b style="color:${color}">$${used}/$${limit} (${util}%)</b>`;
          const fillEl = document.getElementById('extra-usage-fill');
          if (fillEl) { fillEl.style.width = `${Math.min(util, 100)}%`; fillEl.style.background = color; }
          const detailEl = document.getElementById('extra-usage-detail');
          if (detailEl) {
            const now = new Date();
            const nextMonth1st = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            const dayNames = getLang() === 'ko' ? ['일','월','화','수','목','금','토'] : ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
            detailEl.textContent = `$${used} / $${limit} · ${nextMonth1st.getMonth() + 1}/1(${dayNames[nextMonth1st.getDay()]}) ${getLang() === 'ko' ? '리셋' : 'reset'}`;
          }
        });
      } else {
        extraSection.style.display = 'none';
      }
    }

    // === 3b. Additional per-feature limits (ChatGPT Codex weekly, Claude's scoped model) ===
    renderAdditionalLimits(orgData.additionalLimits, orgData);

    // === 4. Subscription / Pending plan (Claude + ChatGPT) ===
    const pendingRow = document.getElementById('pending-row');
    const cancelDowngradeWrap = document.getElementById('cancel-downgrade-wrap');
    // The Claude snapshot's org — the one state.currentSnapshot, its pending plan and the Claude rec
    // slot describe. Not `isPrimary`: a pin click flips that locally before the next collect, and the
    // cancel button would then sit on an org bg/plan.js refuses to act for (#2064, Codex 3R).
    const claudeRecOrg = local.lastStatus?.snapshot?.claude_org_uuid;
    if (isClaudeOrg && orgId === claudeRecOrg) {
      // primary: restore subscription from state.currentSnapshot
      if (state.currentSnapshot?.subscription?.pending_plan) {
        if (pendingRow) {
          pendingRow.classList.remove('hidden');
          const planLabels = { pro_monthly: 'Pro', max_5x_monthly: planDisplayName('Max 5x'), max_20x_monthly: planDisplayName('Max 20x'), cancel: t('pending_cancel') };
          const pendingEl = document.getElementById('pending-plan');
          if (pendingEl) pendingEl.textContent = planLabels[state.currentSnapshot.subscription.pending_plan] || state.currentSnapshot.subscription.pending_plan;
          if (cancelDowngradeWrap && state.currentSnapshot.subscription.pending_plan !== 'cancel') {
            // Check if user dismissed this specific pending plan
            chrome.storage.local.get({ hiddenDowngradePlan: null }, (s) => {
              // Guard a stale async result: if the user switched orgs before this resolved,
              // don't touch the shared cancel-downgrade wrapper — it may now belong to a
              // ChatGPT org, which must never show the Claude-only cancel button.
              if (state.selectedOrgId !== orgId) return;
              if (s.hiddenDowngradePlan === state.currentSnapshot.subscription.pending_plan) {
                cancelDowngradeWrap.style.display = 'none';
              } else {
                cancelDowngradeWrap.style.display = 'flex';
              }
            });
          }
        }
      } else {
        if (pendingRow) pendingRow.classList.add('hidden');
        if (cancelDowngradeWrap) cancelDowngradeWrap.style.display = 'none';
      }
    } else if (providerKey === 'chatgpt' && orgData.pendingPlan) {
      // ChatGPT carries its scheduled plan change on the org object itself (from
      // accounts/check entitlement.scheduled_plan_change; the collector maps plan_type
      // to a display label like 'Plus'), so read it from orgData — mirrors the Claude
      // pending row above. Cancel-downgrade is a Claude-only API flow, so keep it hidden.
      if (pendingRow) {
        pendingRow.classList.remove('hidden');
        const pendingEl = document.getElementById('pending-plan');
        if (pendingEl) pendingEl.textContent = orgData.pendingPlan;
        // The pending row lives inside #info-section, which is `info-card hidden` by
        // default and only revealed by render.js for the Claude/provider PRIMARY snapshot.
        // A selected non-primary ChatGPT org never triggers that, so reveal the parent
        // card here too — otherwise the row shows but the whole section stays invisible.
        const infoSection = document.getElementById('info-section');
        if (infoSection) infoSection.classList.remove('hidden');
      }
      if (cancelDowngradeWrap) cancelDowngradeWrap.style.display = 'none';
    } else {
      // non-primary / non-Claude with no pending: no pending-plan info. The renewal date
      // is NOT touched here — it is fully managed by the gauge section above (§2), which
      // shows a non-Claude org's own renewalDate. Re-hiding it here would clobber that.
      if (pendingRow) pendingRow.classList.add('hidden');
      if (cancelDowngradeWrap) cancelDowngradeWrap.style.display = 'none';
    }

    // === 5. Recommendation — Claude and ChatGPT. Gemini has no rec engine (utilization is
    // near-zero for everyone, so "idle" is indistinguishable from "we cannot see it").
    const recRow = document.getElementById('recommendation-row');
    const recDetail = document.getElementById('smart-rec-detail');
    const isChatgptOrg = providerKey === 'chatgpt';
    // === EXT REC READ (per provider AND org): BEGIN (pinned by test/rec-delivery-guard.mjs) ===
    // Claude reads the legacy single slot; other providers read their own entry so a ChatGPT rec
    // can never render on the Claude org (see postSnapshot in bg/storage.js).
    //
    // The non-Claude lookup is keyed (provider, ORG) — orgId is the org being rendered right now.
    // Provider alone would serve whichever of the member's ChatGPT orgs POSTed most recently, which
    // is how org A's row ends up showing org B's downgrade. A miss renders NOTHING: the stored rec
    // describes a different org's 14-day window, and no card is always better than a card about
    // the wrong seat.
    // 🔴 The Claude slot is ONE rec, computed for the snapshot's org (`claudeRecOrg`, §4) — render
    // it on that org only. On an extra Claude org it offered "execute" for a plan change that lands
    // on the snapshot org (#2064, Codex 1R).
    const rec = isClaudeOrg
      ? (orgId === claudeRecOrg ? (state.lastRecommendation || local.lastStatus?.recommendation) : null)
      : ((local.lastStatus?.recommendations_by_provider || {})[providerKey] || {})[orgId || '-'];
    // === EXT REC READ (per provider AND org): END ===
    // insufficient_data means the signal is missing, not that the plan fits: show NO card. A 0%
    // 7d window is unreported for ~38% of active ChatGPT Plus users — treating it as idle would
    // advise a downgrade to hundreds of paying users (docs/SPEC-chatgpt-plan-rec.md).
    // Read the type via recType(): everything reaching the popup passes through the server's
    // formatForExtension() shim, which deletes `type` and re-emits it as `rec_type` for every
    // rec without a to_plan — i.e. for insufficient_data, always. A bare `rec.type` is undefined
    // here, `undefined !== 'insufficient_data'` is true, and the card renders to exactly the
    // users the spec says must see none.
    // === POPUP REC RENDER GATE: BEGIN (pinned by test/rec-reachability-guard.mjs) ===
    const recRenderable = !!rec && recType(rec) !== 'insufficient_data';
    let shownRecType = null; // the verdict the card below shows (null = no card) — the fitness note reads it
    // 🔴 The pending plan must come from the SAME provider as `rec`. `state.currentSnapshot` is the
    // CLAUDE snapshot; a ChatGPT org carries its own scheduled change on `orgData.pendingPlan` — the
    // very value §4 above renders as the "pending plan" row. Reading the Claude slot for a ChatGPT
    // rec meant a downgrade the user had ALREADY scheduled kept being recommended, in a card two
    // rows below the one announcing that same change (#986). Claude's own pending_plan is null for
    // most multi-provider users, so the suppression simply never fired.
    const pendingForRec = isClaudeOrg
      ? state.currentSnapshot?.subscription?.pending_plan
      : orgData.pendingPlan;
    if ((isClaudeOrg || isChatgptOrg) && recRenderable
        && !_shouldSuppressRec(rec, pendingForRec)) {
      if (isClaudeOrg) state.lastRecommendation = rec;
      if (recRow) recRow.classList.remove('hidden');
      // Pass THIS org's plan as the stale-plan basis. state.currentPlan tracks the primary Claude
      // snapshot only, so a ChatGPT rec compared against it looks stale and gets degraded to
      // "current plan ok". Claude orgs keep the previous basis (state.currentPlan).
      shownRecType = _renderRecommendation(rec, providerKey, isClaudeOrg ? undefined : orgData.plan) || null;
    } else {
      if (recRow) recRow.classList.add('hidden');
      if (recDetail) recDetail.classList.add('hidden');
    }
    // === POPUP REC RENDER GATE: END ===

    // === 6. Privacy — Claude grove / ChatGPT training setting (#1889) ===
    if (isClaudeOrg && state.currentSnapshot?.grove_enabled === true && state.currentSnapshot?.has_consumer_org !== false) {
      showPrivacyRow('claude');
    } else if (isChatgptOrg) {
      hidePrivacyRow();
      // Shown only on the org the setting was read for (the personal account) — a Business workspace is
      // not trained on, so the row there would be a false alarm.
      chrome.storage.local.get({ [TRAINING_CACHE_KEY_CHATGPT]: null }, (st) => {
        if (state.selectedOrgId !== orgId) return;
        const training = chatgptTrainingStateFor(st[TRAINING_CACHE_KEY_CHATGPT], orgId);
        if (training === 'on') showPrivacyRow('chatgpt');
        // Turned off — clear the dismiss so it re-appears if turned on again (same as Claude's grove).
        else if (training === 'off') chrome.storage.local.remove(PRIVACY_DISMISS_KEYS.chatgpt);
      });
    } else {
      hidePrivacyRow();
    }

    // === 7. Fitness matrix — Claude, and ChatGPT's own table (#3556); none for other providers ===
    if (isChatgptOrg) {
      state.cgShownRecType = { ...(state.cgShownRecType || {}), [orgId]: shownRecType };
      loadChatgptFitnessMatrix(orgId, orgData.plan, shownRecType);
    } else if (!isClaudeOrg || isEnterprise) {
      hideFitnessMatrix();
    } else {
      // Claude non-Enterprise: redraw the Claude table from its cache — the section may still hold
      // the ChatGPT org's table the user just left (#3556 R1).
      showClaudeFitnessCache();
    }

    // === 8. Update charts — clean snapshot ===
    const isChatGPT = (orgData.provider || 'claude') === 'chatgpt';
    const isGemini = (orgData.provider || 'claude') === 'gemini';
    const isExternalProvider = isChatGPT || isGemini;
    // 🔴 Only a Claude org may fall back to state.currentPlan — see primaryPlanFor() in ui/state.js.
    // This used to read `|| state.currentPlan`, which handed a ChatGPT org Claude's plan NAME; the
    // provider field just below then sent it into ChatGPT's ladder, where 'Pro' means 20x and the
    // org's real 80% drew as 4% (#1433 ②).
    const orgPlan = orgData.plan || primaryPlanFor(providerKey);
    const orgSnapshot = {
      plan: orgPlan,
      // drawCharts() reads snapshot.provider to pick the quota-multiplier scale and the guide-line
      // tiers (planToMultiplier / buildPlanLimitLines). Omitting it defaulted EVERY org to Claude.
      // Two consequences. The guide lines were always wrong for a non-Claude org — a ChatGPT org
      // drew Pro/Max 5x/Max 20x instead of Plus/Pro 5x/Pro 20x. And the multiplier fell through to
      // Claude's substring ladder, which agrees with the ChatGPT tiers only by coincidence: the
      // stored labels 'Pro 20x'/'Pro 5x' happen to match its includes('20')/includes('5x') arms,
      // but ChatGPT Free (0.2) and Go (0.4) both scored 1x, as did Gemini Free (0.25), AI Plus
      // (0.5) and a bare 'Ultra' (5). Cross-plan history normalization used those numbers.
      provider: orgData.provider || 'claude',
      // window_seconds = the provider's REPORTED window length, not the slot's nominal one. Null
      // when unreported (Claude/Gemini, or an older stored org) and every consumer must then keep
      // its static label. ChatGPT Free/Go report 2592000 here — see ui/util.js formatWindowLabel
      // and #954.
      five_hour: { utilization: orgData.h5, resets_at: resetsAt5h, window_seconds: orgData.w5s ?? null },
      seven_day: { utilization: orgData.d7, resets_at: resetsAt7d, window_seconds: orgData.w7s ?? null },
      extra_usage: orgData.extraUsage || (orgData.spendLimit ? { used_credits: orgData.spendUsed, monthly_limit: orgData.spendLimit } : null),
    };
    // No 5h/7d limits (Enterprise usage-based or no-limit Gemini): no tab rolling
    // needed, stop it. Restored on org switch.
    if (isUsageBased || isNoLimitPlan) {
      _stopChartAutoRoll();
    } else if (isChartAutoRoll() && !isChartRolling()) {
      _startChartAutoRoll();
    }
    const chartSection = document.getElementById('chart-section');
    if ((hist.length >= 2 || isUsageBased) && !isNoLimitPlan) {
      if (chartSection) chartSection.style.display = '';
      drawCharts(hist, orgPlan, orgSnapshot);
    } else {
      // Not enough data (or no-limit plan: all-null history → empty panes): hide
      // the chart to avoid showing stale data from another org.
      if (chartSection) chartSection.style.display = 'none';
    }

    // === 9. Status banner ===
    if (isUsageBased || isNoLimitPlan) {
      // No 5h/7d data (usage-based Enterprise or no-limit Gemini): hide banner
      const banner = document.getElementById('status-banner');
      if (banner) banner.classList.add('hidden');
    } else if (isExternalProvider && hist.length < 3) {
      // ChatGPT/Gemini with insufficient history: hide banner
      const banner = document.getElementById('status-banner');
      if (banner) banner.classList.add('hidden');
    } else {
      // UNCONDITIONAL for Claude orgs. This used to be gated on hist.length >= 3, which left the
      // PREVIOUS org's banner on screen when switching to an org with little history — a heavy
      // account could inherit the last one's green "여유 — 마음껏 사용하세요!". renderStatusBanner
      // handles thin history itself (windowTier falls back to the window average, then to the
      // static utilization rule) and hides itself when both UTILIZATIONS are null, so the caller
      // must not decide on its behalf that it has nothing to say. Note it does NOT hide when the
      // utilizations exist but both tiers come back null — it renders the static rule then.
      renderStatusBanner(orgData.h5 ?? null, orgData.d7 ?? null, hist, resetsAt5h, resetsAt7d, orgData.w5s, orgData.w7s);
    }

    // Peak hours banner (Claude only — not applicable to ChatGPT/Gemini)
    if (!isExternalProvider) {
      renderPeakBanner();
    } else {
      const peakEl = document.getElementById('offpeak-banner');
      if (peakEl) peakEl.classList.add('hidden');
    }
  });

  if (container) {
    setTimeout(() => container.classList.add('hidden'), 300);
  }

  // Update org chip active state
  document.querySelectorAll('.org-chip').forEach(chip => {
    chip.classList.toggle('selected', chip.dataset?.orgId === orgId);
  });
}

export function showMultiOrgBadges(collectedOrgs) {
  if (collectedOrgs.length < 2) return; // Only show when 2 or more orgs

  const userInfo = document.getElementById('user-info');
  if (!userInfo) return;

  // Remove existing display
  const existing = document.getElementById('org-chips');
  if (existing) existing.remove();
  const existingBadge = document.getElementById('org-badge');
  if (existingBadge) existingBadge.remove();

  const wrapper = document.createElement('div');
  wrapper.id = 'org-chips';
  wrapper.className = 'org-chips';

  // Hint row showing pin status
  const hintRow = document.createElement('div');
  hintRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:5px 10px;border-bottom:1px solid var(--border);font-size:10px;color:var(--text-secondary)';
  hintRow.textContent = t('org_pin_hint');
  wrapper.appendChild(hintRow);

  // Sort: Claude (Personal > Team > Enterprise) > ChatGPT > Gemini
  const planOrder = (org) => planOrderRank(org.provider || 'claude', org.plan);
  const sorted = [...collectedOrgs].sort((a, b) => planOrder(a) - planOrder(b));

  // Pin SVGs
  const pinSvgFilled = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M4.146.146A.5.5 0 0 1 4.5 0h7a.5.5 0 0 1 .5.5c0 .68-.342 1.174-.646 1.479-.126.125-.25.224-.354.298v4.431l.078.048c.203.127.476.314.751.555C12.36 7.775 13 8.527 13 9.5a.5.5 0 0 1-.5.5h-4v4.5a.5.5 0 0 1-1 0V10h-4A.5.5 0 0 1 3 9.5c0-.973.64-1.725 1.17-2.189A6 6 0 0 1 5 6.708V2.277a3 3 0 0 1-.354-.298C4.342 1.674 4 1.179 4 .5a.5.5 0 0 1 .146-.354"/></svg>';
  const pinSvgOutline = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M4.146.146A.5.5 0 0 1 4.5 0h7a.5.5 0 0 1 .5.5c0 .68-.342 1.174-.646 1.479-.126.125-.25.224-.354.298v4.431l.078.048c.203.127.476.314.751.555C12.36 7.775 13 8.527 13 9.5a.5.5 0 0 1-.5.5h-4v4.5a.5.5 0 0 1-1 0V10h-4A.5.5 0 0 1 3 9.5c0-.973.64-1.725 1.17-2.189A6 6 0 0 1 5 6.708V2.277a3 3 0 0 1-.354-.298C4.342 1.674 4 1.179 4 .5a.5.5 0 0 1 .146-.354m1.58 1.408l-.002-.001zm-.002-.001.002.001A.5.5 0 0 0 6 2v5a.5.5 0 0 1-.276.447h-.002l-.012.007-.054.03a5 5 0 0 0-.827.58c-.318.278-.585.596-.725.936h7.792c-.14-.34-.407-.658-.725-.936a5 5 0 0 0-.881-.61l-.012-.006h-.002A.5.5 0 0 1 10 7V2a.5.5 0 0 0 .295-.458 1.8 1.8 0 0 0 .351-.271q.088-.088.143-.173H5.211q.055.085.143.173c.12.12.27.227.35.271"/></svg>';

  for (const org of sorted) {
    const chip = document.createElement('div');
    const isSelected = org.uuid === state.selectedOrgId || (!state.selectedOrgId && org.isPrimary);
    chip.className = 'org-chip' + (org.isPrimary ? ' primary' : '') + (isSelected ? ' selected' : '');
    chip.title = org.name;
    chip.dataset.orgId = org.uuid;
    chip.dataset.capId = capDropIdentity(org);

    const isEnterprise = /Enterprise/i.test(org.plan);
    let usageText;
    if (isEnterprise && org.spendLimit != null) {
      const used = Math.round((org.spendUsed || 0) / 100);
      const limit = Math.round(org.spendLimit / 100);
      const pct = org.spendLimit > 0 ? Math.round((org.spendUsed || 0) / org.spendLimit * 100) : 0;
      usageText = `$${used}/$${limit} (${pct}%)`;
    } else if (org.noLimits && org.d7 == null) {
      // Two different "no number" states must not both read "-" (deploy-1.56.2 R1-B1).
      usageText = t('org_no_limit_short');
    } else if (chatgptUsageUnread(org)) {
      usageText = t('org_usage_unread_short');
    } else {
      usageText = org.d7 != null ? Math.round(org.d7) + '%' : '-';
    }

    const pv = org.provider || 'claude';
    // Provider-qualified plan label (e.g. "ChatGPT Pro 5x", "Claude Max 20x"). Reuse the
    // single _providerOrgLabel() source rather than a second inline provider→prefix map.
    const betaBadge = (pv === 'chatgpt' || pv === 'gemini') ? '<span class="org-chip-beta">Beta</span>' : '';
    chip.innerHTML =
      '<span class="org-chip-plan">' + escHtml(_providerOrgLabel(org)) + '</span>' +
      betaBadge +
      '<span class="org-chip-name">' + escHtml(org.name) + '</span>' +
      '<span class="org-chip-usage">' + usageText + '</span>';

    // Pin icon: always visible. Click to turn Auto OFF and pin to this org
    const pin = document.createElement('span');
    const isPinned = org.isPrimary;
    pin.className = 'org-chip-pin' + (isPinned ? ' active' : '');
    pin.innerHTML = isPinned ? pinSvgFilled : pinSvgOutline;
    pin.title = t('org_set_primary');
    pin.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isPinned) return;
      state.collectedOrgs.forEach(o => { o.isPrimary = (o.uuid === org.uuid); });
      chrome.storage.local.set({ collectedOrgs: state.collectedOrgs });
      chrome.storage.sync.set({ selectedOrgId: org.uuid });
      chrome.storage.sync.get({ serverUrl: '' }, (cfg) => {
        if (!cfg.serverUrl) return;
        chrome.storage.local.get({ lastStatus: null }, async (local) => {
          const email = local.lastStatus?.snapshot?.user_email;
          if (!email) return;
          _authedFetch(cfg, `${cfg.serverUrl}/api/snapshots/primary-org`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_email: email, primary_org_uuid: org.uuid }),
          }).catch(() => {});
        });
      });
      state.selectedOrgId = org.uuid;
      selectOrg(org.uuid, null);
      showMultiOrgBadges(state.collectedOrgs);
      chrome.runtime.sendMessage({ type: 'REFRESH_BADGE' }).catch(() => {});
      const toast = document.createElement('div');
      toast.textContent = t('org_primary_changed');
      toast.style.cssText = 'position:fixed;top:50px;left:50%;transform:translateX(-50%);background:#312e81;color:white;padding:8px 16px;border-radius:8px;font-size:11px;font-weight:600;z-index:9999;transition:opacity 0.5s;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.2);';
      document.body.appendChild(toast);
      setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 500); }, 1500);
    });
    chip.appendChild(pin);

    chip.addEventListener('click', () => {
      // Selecting a chip only changes the popup view — it does NOT change the
      // toolbar badge or the pinned org. The badge follows the pinned (📌) org;
      // use the pin to make an org primary.
      state.selectedOrgId = org.uuid;
      selectOrg(org.uuid, null);
    });
    wrapper.appendChild(chip);
  }

  // 3-org cap hint: when the user has more orgs than the server-side cap,
  // surface a link to the dashboard settings where the active 3 are chosen.
  // Cap enforcement is server-side; this is just a discoverability nudge.
  if (collectedOrgs.length > 3) {
    const capRow = document.createElement('a');
    capRow.href = 'https://claudetuner.com/dashboard/settings/';
    capRow.target = '_blank';
    capRow.rel = 'noopener';
    capRow.style.cssText = 'display:block;padding:6px 10px;border-top:1px solid var(--border);font-size:10px;color:var(--accent);text-decoration:none;text-align:center;background:var(--bg-hover)';
    capRow.textContent = t('org_cap_hint');
    wrapper.appendChild(capRow);
  }

  userInfo.parentNode.insertBefore(wrapper, userInfo);
  markCapDroppedChips(wrapper);
}

// Grey out the chips of orgs the server is not storing (not chosen among the dashboard's active orgs
// — the same drops the cap banner counts) and say so in place of a usage number that is not being
// kept. Async on purpose: the chips render first, the drop record only restyles them; popup.js calls
// showMultiOrgBadges again when CAP_DROP_KEY changes, so a fixed selection un-greys on the next POST.
function markCapDroppedChips(wrapper) {
  try {
    chrome.storage.local.get({ [CAP_DROP_KEY]: null }, (r) => {
      const dropped = capDroppedIds(r && r[CAP_DROP_KEY]);
      if (!dropped.size) return;
      wrapper.querySelectorAll('.org-chip').forEach((chip) => {
        if (!dropped.has(chip.dataset.capId)) return;
        chip.classList.add('cap-dropped');
        chip.title = t('org_not_collected_tip');
        const usage = chip.querySelector('.org-chip-usage');
        if (usage) usage.textContent = t('org_not_collected');
      });
    });
  } catch { /* context gone — the chips just stay as drawn */ }
}

function showOrgBadge(orgs, selectedId) {
  const org = orgs.find(o => o.uuid === selectedId);
  if (!org) return;

  const userInfo = document.getElementById('user-info');
  if (!userInfo) return;

  const existing = document.getElementById('org-badge');
  if (existing) existing.remove();

  const badge = document.createElement('span');
  badge.id = 'org-badge';
  badge.className = 'org-badge';
  badge.title = t('org_select');
  badge.textContent = org.name + ' (' + planDisplayName(org.plan) + ')';
  badge.addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('options.html#collect-settings') }));
  userInfo.parentNode.insertBefore(badge, userInfo);
}
