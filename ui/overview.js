// Overview ("모아 보기") — the master screen of the popup's master-detail flow.
// Renders one compact card per collected org/provider, each surfacing the 5h and 7d
// windows with their projected-at-reset value and countdown. Clicking a card drills
// into the existing detail view via selectOrg().
//
// Design note: this module deliberately REUSES the detail view's visual language
// (gauge bars + gaugeColor) and the exact projected-at-reset math (calcPredictedAtReset)
// rather than re-implementing them. The detail renderer itself is left untouched — the
// overview only hides the detail sections via a body class, so removing that class
// restores each section to whatever its own logic last set (zero regression risk).
import { chatgptUsageUnread, escHtml, gaugeColor, _isDark, refreshDashboardLinks, planDisplayName, windowLabel, windowUnitLabel, formatResetAbsolute, formatCountdown } from './util.js';
import { state, OVERVIEW_CLASS, isDetailHidden } from './state.js';
import { popupForecastCache } from './prediction-core.js';
import { planOrderRank } from './plan-order.js';
import {
  calcPredictedAtReset, estimateCapHitTime, tierColor, isAlertTier, degradedApprox,
  isAtRiskOfCap, isNearLimit, isRisingNotice, isStableLook, viewerTzOffsetMin, capEtaHours,
} from './prediction.js';
import { buildWaitFactsHtml, buildResetFactsHtml, buildCappedFactsHtml } from './gauge-facts.js';
import { selectOrg, _providerOrgLabel } from './org-selector.js';
import { PROVIDER_LABELS } from '../bg/constants.js';
import { elapsedMarkerParts } from './gauge-elapsed.js';
import { WINDOW_SECONDS } from './usage-tiers.js';
import { overviewVerdict } from './overview-summary.js';
import { blockedSlotsOf, clearNowCall, holdsAny, liveResetPasses, pastWeeklyBlocks, resetPassSiteUrl } from '../bg/reset-pass-model.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';

// Drag-reorder state (module-level so the cross-device onChanged handler can tell a
// drag is in progress and skip a re-render that would yank the card mid-gesture).
let _dragSrc = null;   // the card element currently being dragged

export function isDragging() {
  return _dragSrc !== null;
}

// Brand logomarks (canonical simple-icons paths) so each card is identifiable at a
// glance. Brand colors: Claude orange, ChatGPT teal, Gemini blue.
const PROVIDER_LOGOS = {
  claude: '<svg viewBox="0 0 24 24" width="14" height="14" fill="#D97757"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.323.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.365-.462-.158-1.008.656-.722.881.06.225.061 2.213 1.71 1.296.957 1.74 1.282.247.157.099-.07.012-.05-.112-.187-.927-1.674-.987-1.703-.44-.705-.116-.424a2.04 2.04 0 0 1-.071-.504l.749-1.016.412-.135.997.135.42.364.62 1.413 1.004 2.233 1.557 3.038.456.9.243.832.091.255h.158v-.146l.128-1.71.237-2.099.231-2.701.08-.76.376-.91.747-.492.583.28.48.685-.067.444-.286 1.851-.559 2.902-.364 1.946h.213l.243-.243.987-1.31 1.655-2.07.73-.821.851-.906.547-.43h1.033l.76 1.13-.34 1.165-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.84-.315.834.388.09.395-.327.81-1.967.486-2.305.461-3.435.81-.043.03.05.06 1.547.146.66.037h1.62l3.017.224.79.523.473.638-.08.486-1.215.62-1.64-.389-3.83-.912-1.314-.328h-.182v.11l1.094 1.07 2.008 1.81 2.514 2.34.128.578-.323.455-.34-.049-2.2-1.654-.848-.746-1.918-1.616h-.128v.17l.443.648 2.336 3.51.121 1.077-.169.351-.606.212-.666-.121-1.37-1.922-1.414-2.166-1.14-1.94-.14.08-.674 7.253-.316.37-.728.28-.606-.461-.323-.747.323-1.48.39-1.927.315-1.533.286-1.9.171-.63-.012-.043-.14.018-1.434 1.967-2.18 2.945-1.725 1.845-.414.164-.717-.37.067-.662.401-.589 2.387-3.037 1.44-1.882 1.16-1.357 1.06-1.16-.006-.024-.085.018-.085-.007-2.337 1.967-2.18 2.945-.728 1.357-.414.164-.717-.37.067-.662.401-.589 2.387-3.037.99-1.293.93-1.083-.006-.024-.085.018-1.067-.012-2.166.225-.7.024-.738-.054-.673-.473-.394-.589-.32-1.062.45-.722Z"/></svg>',
  chatgpt: '<svg viewBox="0 0 24 24" width="14" height="14" fill="#10A37F"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7637-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.5245 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.1419.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
  gemini: '<svg viewBox="0 0 24 24" width="14" height="14" fill="#4285F4"><path d="M12 2C12 7.523 7.523 12 2 12c5.523 0 10 4.477 10 10 0-5.523 4.477-10 10-10-5.523 0-10-4.477-10-10z"/></svg>',
};

function _providerLogo(provider) {
  const svg = PROVIDER_LOGOS[provider] || PROVIDER_LOGOS.claude;
  return `<span class="ov-logo">${svg}</span>`;
}

// Per-org usage-history slices — mirrors state._filteredHistory() but for ALL orgs at
// once (we compute projections for every card, not just the selected one).
//
// Perf: state.usageHistory is one flat list of up to 30 days of points for every org.
// Slicing it with one .filter() per card was O(orgs x history) — a full scan per card on
// every render. Bucket the whole list in a SINGLE pass instead, and memoize the result so
// consecutive renders of unchanged data reuse the same slices instead of re-allocating
// tens of thousands of entries on every storage event.
let _bucketCache = { src: null, len: 0, sig: '', map: null };

// Cheap identity of the org set as far as bucketing is concerned (uuid + the two fields
// that decide who owns legacy org-less rows).
function _orgsSignature(orgs) {
  let sig = '';
  for (const o of orgs) sig += `${o.uuid}${o.isPrimary ? 1 : 0}${o.provider || 'claude'}`;
  return sig;
}

// uuid -> that org's history points, in the original chronological order.
function _historyByOrg(orgs) {
  const src = state.usageHistory || [];
  const sig = _orgsSignature(orgs);
  const c = _bucketCache;
  // Cache key: array identity + length + the org signature. Identity alone covers the
  // normal path (every reload assigns a fresh array from chrome.storage); the length check
  // is a cheap extra guard so an in-place append could never serve stale buckets.
  if (c.map && c.src === src && c.len === src.length && c.sig === sig) return c.map;

  const map = new Map();
  for (const org of orgs) map.set(org.uuid, []);
  // Legacy rows carry no .org and belong to the Claude primary org — the same rule the
  // per-org filter applied. Collected as a list so a (malformed) multi-primary org set
  // still gives every primary the legacy rows, exactly like the old per-org filter did.
  const legacyBuckets = [];
  for (const org of orgs) {
    if (org.isPrimary && (org.provider || 'claude') === 'claude') legacyBuckets.push(map.get(org.uuid));
  }
  for (const p of src) {
    if (p.org) {
      const bucket = map.get(p.org);
      if (bucket) bucket.push(p);
    } else {
      for (const bucket of legacyBuckets) bucket.push(p);
    }
  }
  _bucketCache = { src, len: src.length, sig, map };
  return map;
}

// Sort: Claude (Personal > Team > Enterprise) > ChatGPT > Gemini — matches org chips. The rule is
// shared with the mobile widget (ui/plan-order.js).
function _planOrder(org) {
  return planOrderRank(org.provider || 'claude', org.plan);
}

// The inline "▸ X%" prediction badge — mirrors renderGaugePrediction()'s detail-gauge
// badge exactly (gray/amber/red by projected level, green "▸ —" when stable).
function _predictBadge(cur, pred, approx) {
  // No measured forecast: show the coarse window-average badge when there IS one to show, and
  // nothing when there is not. `approx` is decided ONCE by the caller (degradedApprox) and shared
  // with the forecast line below, so the badge and the line cannot disagree — the card used to
  // stay blank beside its own "⚠️ 리셋 시 120%" line (#1090). `~` marks it as an approximation.
  if (!pred) {
    if (cur >= 100 || approx == null) return '';
    return `<span class="gauge-predict-inline" style="display:inline;color:${tierColor(approx)}">▸ ~${Math.round(Math.min(approx, 100))}%</span>`;
  }
  // Already at the cap: a "predicted 100%" badge next to a 100% value is noise.
  if (cur >= 100) return '';
  const { rate, predicted } = pred;
  // Shared verdict (ui/prediction.js) — withholds the green badge while the near-limit line is up.
  if (isStableLook(predicted, rate, cur)) {
    const bg = _isDark() ? '#22c55e30' : '#22c55e18';
    return `<span class="gauge-predict-inline" style="display:inline;color:#22c55e;background:${bg}">▸ —</span>`;
  }
  const txt = `${Math.round(Math.min(predicted, 100))}%`; // clamp, not a tier — see tierColor()
  return `<span class="gauge-predict-inline" style="display:inline;color:${tierColor(predicted)}">▸ ${txt}</span>`;
}

// One window column (5h or 7d) rendered with the SAME gauge classes as the detail view:
// header (label + value% + ▸ badge), bar (current fill + striped projected extension),
// sub (countdown + absolute reset). Returns '' when the window is unavailable for this
// org/plan (Free/Team 7d, unused Gemini window).
// `label` is the RESOLVED window label, not an i18n key: the 7d slot can hold a 30-day window
// (ChatGPT Free/Go, #954), so the caller decides via windowLabel() and this only renders it.
function _gaugeRow(label, key, current, pred, resetAt, capHitMs, spanSeconds) {
  if (current === null || current === undefined) return '';
  const cur = Math.round(current);
  // ONE decision for this row: null when there is no measured forecast AND no coarse one worth
  // speaking. Badge and forecast line both read it (#1090). `spanSeconds` is this org's reported
  // window length — the card already labels the row from it, so it must also PROJECT from it or
  // the label and the number describe different windows (#978).
  const approx = pred ? null : degradedApprox(current, key, resetAt, spanSeconds);
  const valColor = gaugeColor(cur);
  let predFill = '';
  // Same gate as the badge above and as the detail gauge's fill: whatever counts as "stable"
  // draws no projection, so the bar and the badge can never disagree about whether one exists.
  if (pred && !isStableLook(pred.predicted, pred.rate, cur)) {
    const pColor = tierColor(pred.predicted);
    const target = Math.min(pred.predicted, 100);
    predFill = `<div class="gauge-predict-fill" style="display:block;left:${Math.min(cur, 100)}%;width:${Math.max(target - cur, 0)}%;color:${pColor}"></div>`;
  }
  // Fact block — the SAME builders the detail tab uses, so the two tabs stay in sync.
  // Already capped → capped block (hit time + total wait); at risk (projected to hit
  // before reset) → wait-span block; otherwise the reset line / idle hint. current is
  // non-null here (early return above), so hasWindow is always true.
  const atRisk = !!pred && isAtRiskOfCap(pred.predicted, pred.rate, current);
  let facts;
  if (current >= 100) {
    facts = buildCappedFactsHtml(resetAt, capHitMs != null ? capHitMs : null, true);
  } else if (atRisk) {
    const hoursTo100 = capEtaHours(pred, current);
    facts = buildWaitFactsHtml(resetAt, hoursTo100, pred.hoursToReset, true);
  } else {
    facts = buildResetFactsHtml(resetAt, true);
  }
  // Forecast line — the same graded ladder as the detail gauge (the wait block above already
  // conveys the over-cap case, so this covers PRESSING and WARMING only).
  let nearLimitLine = '';
  if (pred && isNearLimit(pred.predicted, pred.rate, current)) {
    nearLimitLine = `<div class="gauge-sub" style="color:${tierColor(pred.predicted)};font-weight:600">⚠️ ${escHtml(t('predict_near_limit', Math.floor(pred.predicted)))}</div>`;
  } else if (pred && isRisingNotice(pred.predicted, pred.rate, current)) {
    nearLimitLine = `<div class="gauge-sub" style="color:${tierColor(pred.predicted)}">📈 ${escHtml(t('predict_at_reset', Math.round(pred.predicted)))}</div>`;
  } else if (approx != null) {
    // No measured forecast yet — the same coarse projection the banner and the detail gauge use,
    // so a card is not the one surface staying silent. Level only, clamped for display, colour for
    // severity. The decision of WHETHER to speak is degradedApprox's, made once above and shared
    // with the badge (see _predictBadge) — see ui/usage-tiers.js for why the floor is WARMING.
    const icon = isAlertTier(approx) ? '⚠️' : '📈';
    nearLimitLine = `<div class="gauge-sub" style="color:${tierColor(approx)}">${icon} ${escHtml(t('predict_at_reset', Math.round(Math.min(approx, 100))))}</div>`;
  }
  // ▲ = how much of the window's time has passed (ui/gauge-elapsed.js), against the bar's usage.
  const elapsed = elapsedMarkerParts(key, resetAt, spanSeconds, escHtml);
  return '<div class="gauge-row">'
    + '<div class="gauge-header">'
    + `<span class="gauge-label">${escHtml(label)}</span>`
    + `<span class="gauge-value" style="color:${valColor}">${cur}%</span>`
    + _predictBadge(cur, pred, approx)
    + '</div>'
    + `<div class="gauge-bar${elapsed.barClass}"${elapsed.barTitle}>`
    + `<div class="gauge-fill" style="width:${Math.min(cur, 100)}%;background:${valColor}"></div>`
    + predFill
    + elapsed.markerHtml
    + '</div>'
    + facts
    + nearLimitLine
    + '</div>';
}

// The spend cap a usage-based Enterprise card shows: the collected spendLimit, or the one extraUsage
// carries when that is all a cycle kept (sync paused, an adaptive skip — deploy-1.59.5 R1-B2/R2-B2).
// The card and the summary line both read it, so they cannot disagree. null = no cap known.
function _spendCap(org) {
  if (org.spendLimit > 0) return { used: org.spendUsed || 0, limit: org.spendLimit };
  const xu = org.extraUsage;
  if (xu && xu.monthly_limit > 0) return { used: xu.used_credits || 0, limit: xu.monthly_limit };
  return null;
}

// Usage-based Enterprise: a single spend-cap gauge row (no 5h/7d).
function _spendRow(org) {
  const cap = _spendCap(org);
  const used = Math.round(cap.used / 100);
  const limit = Math.round(cap.limit / 100);
  const pct = Math.round(cap.used / cap.limit * 100);
  const color = gaugeColor(pct);
  return '<div class="gauge-row">'
    + '<div class="gauge-header"><span class="gauge-label">Enterprise</span>'
    + `<span class="gauge-value" style="color:${color}">${pct}%</span></div>`
    + `<div class="gauge-bar"><div class="gauge-fill" style="width:${Math.min(pct, 100)}%;background:${color}"></div></div>`
    + `<div class="gauge-sub">$${used} / $${limit}</div></div>`;
}

// Model-scoped limits (Claude "Fable", ChatGPT Codex) only escalate onto the overview card
// once they are worth acting on. The overview is a one-card-per-account master screen with a
// 340px viewport, so a permanent third gauge would spend everyone's vertical budget on a limit
// that is idle for almost everyone: measured 2026-09-06, of 2,517 accounts reporting a scoped
// Claude limit only 128 (5%) were at >=50% and 50 (2%) at >=80%.
//
// The detail view carries the always-on gauge (ui/org-selector.js `additional-limits-section`),
// so nothing is hidden — this line is the ESCALATION, not the display. Threshold matches
// gaugeColor's amber step so the card turns amber exactly when the detail gauge does.
const SCOPED_ESCALATE_PCT = 50;

// Provider-neutral by construction: `additionalLimits` is the same field ChatGPT's Codex bucket
// already populates, so a Codex bucket near its cap escalates identically. Branching on provider
// here would be an artificial distinction — the reader cares that A limit is nearly spent.
//
// 🪤 This escalates ANY per-feature bucket, including non-model ones like ChatGPT's 'gpt-reserve'
// (OpenAI's Luna Reserve — a separate fallback allowance, NOT the "banked-reset pool" an earlier
// version of this comment called it; see bg/collect-chatgpt.js pickScopedModel) — and that is
// deliberate, NOT an oversight of the exclusion list in
// site/shared/chart-utils.js (`NON_MODEL_SLOT_NAMES`). That list exists because the CHART would
// draw such a bucket as a series under a MODEL label, asserting something false about it. Here no
// model label is asserted: the bucket's own name is printed verbatim, which is what the detail
// gauge below already does for the same bucket. Being at 95% of a real limit is worth surfacing
// whatever kind of limit it is, so copying that list across the site/extension runtime boundary
// would buy a maintenance burden and a drift risk to suppress correct information.
function _scopedEscalationRow(org) {
  const limits = Array.isArray(org.additionalLimits) ? org.additionalLimits : [];
  // A nameless bucket is dropped rather than drawn blank: the escalation's whole job is to say
  // WHICH limit is nearly spent, and "  95%" under the gauges answers a different question.
  const hot = limits.filter(l => l && typeof l.name === 'string' && l.name.trim()
    && typeof l.used === 'number' && l.used >= SCOPED_ESCALATE_PCT);
  if (!hot.length) return '';
  // Worst first, and only the worst is shown: a second line would defeat the space budget this
  // whole design exists to respect.
  hot.sort((a, b) => b.used - a.used);
  const worst = hot[0];
  const pct = Math.min(Math.round(worst.used), 100);
  const color = gaugeColor(pct);
  const label = t('ov_scoped_high', worst.name, pct);
  return `<div class="ov-scoped" style="color:${color}" title="${escHtml(label)}">`
    + `${escHtml(worst.name)} ${pct}%</div>`;
}

// Reset-pass badge (#2092 P1-5). The overview adds one short badge — 「RESET N」 — details in the
// tooltip, click = the provider's own usage settings (the user spends a pass there; we never do).
// 「모름」 (known:false) and 0 held draw nothing, so most cards are unchanged.
const RP_EXPIRING_MS = 3 * 24 * 60 * 60 * 1000;
const RP_KINDS = ['full', 'five_hour', 'weekly'];

// Expiry as a calendar date only (10/23). A "N days left" string would change between renders, and
// renderOverview() rebuilds the DOM whenever the HTML changes — the tooltip would vanish under
// the cursor on every collection.
// The badge reads 「RESET N」 — the 🎟 emoji it replaces rendered as an unreadable pink smudge at
// 11px (user, 2026-10-05). The ↻ is added only in the 「clear it now」 state, drawn in currentColor.
const RP_RESET_SVG = '<svg class="ov-rp-i" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor"'
  + ' stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M13.5 8a5.5 5.5 0 1 1-1.8-4.1"/><path d="M13.5 2.5v3.2h-3.2"/></svg>';

// Same formatter as the popup chip and the sidebars (usage-shared.js rpShortDate): M/D, with 'YY/ in
// front when the expiry is in another year. Fallback (core not loaded) keeps the old M/D.
function _rpDate(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const fmt = globalThis.__ctUsageCore && globalThis.__ctUsageCore.rpShortDate;
  if (typeof fmt === 'function') return fmt(ms, Date.now());
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function _resetPassIcon(org, sameProviderCount, hist) {
  // Expired passes taken out (liveResetPasses) — the same view the popup and the sidebar use.
  const rp = liveResetPasses(org.resetPasses, Date.now());
  const provider = org.provider || 'claude';
  if (!holdsAny(rp) || !resetPassSiteUrl(provider, SITE_ORIGINS)) return '';
  // Same 「clear it now」 rule as the headline and the sidebar (batch review 1.55.2).
  const nowMs = Date.now();
  const now = clearNowCall(rp, blockedSlotsOf(org), Date.parse(org.resetsAt5h || ''), Date.parse(org.resetsAt7d || ''),
    pastWeeklyBlocks(hist || [], nowMs), nowMs);
  const exp = rp.next_expires_at ? Date.parse(rp.next_expires_at) : NaN;
  const expiring = Number.isFinite(exp) && exp - Date.now() <= RP_EXPIRING_MS;
  const lines = [t('rp_ov_title', rp.available)];
  if (rp.kinds_known) {
    const kinds = RP_KINDS.filter(k => rp.by_kind?.[k] > 0).map(k => t(`rp_ov_kind_${k}`, rp.by_kind[k]));
    if (kinds.length) lines.push(kinds.join(' · '));
  }
  const date = rp.next_expires_at ? _rpDate(rp.next_expires_at) : '';
  if (date) lines.push(t('rp_ov_expires', date));
  if (provider === 'chatgpt') lines.push(t('rp_ov_chatgpt_scope'));
  if (now) lines.push(t('rp_ov_can_clear'));
  // The deep link opens whichever org/workspace is ACTIVE on the site — only worth saying when
  // the user has more than one card for this service.
  if (sameProviderCount >= 2) lines.push(t(`rp_ov_switch_${provider}`, org.name || ''));
  lines.push(t('rp_ov_open_site'));
  const label = escHtml(lines.join('\n'));
  const cls = now ? ' ov-rp-now' : (expiring ? ' ov-rp-warn' : '');
  return `<button type="button" class="ov-rp${cls}" data-provider="${escHtml(provider)}" title="${label}" aria-label="${label}">`
    + `${now ? RP_RESET_SVG : ''}<span class="ov-rp-l">${escHtml(t('rp_ov_badge'))}</span><span class="ov-rp-n">${rp.available}</span></button>`;
}

// What a card shows, decided ONCE per render and shared by the card and the summary line above the
// cards (ui/overview-summary.js) — so the line can never read a different forecast than the card.
// `windows` carry the same calcPredictedAtReset results the gauges draw.
function _cardModel(org, hist) {
  const provider = org.provider || 'claude';
  const isEnterprise = /Enterprise/i.test(org.plan);
  // No-limit plan (Gemini Workspace seats, unmetered ChatGPT Enterprise pilot) — see selectOrg.
  const isNoLimitPlan = (provider === 'gemini' || provider === 'chatgpt') && !!org.noLimits;
  const isUsageUnread = chatgptUsageUnread(org);
  const isUsageBased = isEnterprise && org.h5 == null && org.d7 == null && !isNoLimitPlan && !isUsageUnread;
  // Usage-based Enterprise: spend cap instead of 5h/7d. Branch on isUsageBased FIRST — without a
  // spendLimit there are no 5h/7d values either, so falling through to the h5/d7 branch would
  // render a card with no rows at all.
  if (isUsageBased) return { mode: _spendCap(org) ? 'spend' : 'unlimited', windows: [] };
  // Listed, not read (deploy-1.56.2 R1-B2): say so instead of a card with no rows.
  if (isUsageUnread) return { mode: 'unread', windows: [] };
  // Gemini plan with no 5h/7d limits: single "no usage limits" row.
  if (isNoLimitPlan) return { mode: 'nolimit', windows: [] };
  // Per-org memo scope (#1268): the overview renders every org in one pass, so the key must name
  // the org. The `ov:` prefix keeps these entries apart from the detail view's (scoped by the bare
  // selectedOrgId) — the two feed different history slices into a lossy fingerprint.
  const memo = { cache: popupForecastCache, scope: `ov:${org.uuid}` };
  const p5 = calcPredictedAtReset(hist, 'h5', org.h5 ?? null, org.resetsAt5h, memo);
  const p7 = calcPredictedAtReset(hist, 'd7', org.d7 ?? null, org.resetsAt7d,
    { ...memo, windowSeconds: org.w7s, tzOffsetMin: viewerTzOffsetMin(), provider });
  return {
    mode: 'gauges',
    windows: [
      { key: 'h5', label: windowLabel(org.w5s, 'usage_5h'), unit: windowUnitLabel(org.w5s || WINDOW_SECONDS.h5),
        cur: org.h5, pred: p5, resetAt: org.resetsAt5h, span: org.w5s },
      { key: 'd7', label: windowLabel(org.w7s, 'usage_7d'), unit: windowUnitLabel(org.w7s || WINDOW_SECONDS.d7),
        cur: org.d7, pred: p7, resetAt: org.resetsAt7d, span: org.w7s },
    ],
  };
}

// `hist` is this org's pre-bucketed history slice (see _historyByOrg). `sameProviderCount` is how
// many cards this service has (the reset-pass tooltip's account-switch note needs it).
function _renderCard(org, hist, model, sameProviderCount = 1) {
  const provider = org.provider || 'claude';
  // The brand logo identifies the provider, so the plan name no longer needs a
  // "GPT "/"Gemini " text prefix.
  const beta = (provider === 'chatgpt' || provider === 'gemini') ? '<span class="org-chip-beta">Beta</span>' : '';
  const pin = org.isPrimary ? '<span class="ov-pin" title="primary">📌</span>' : '';

  let rows = '';
  if (model.mode === 'spend') {
    rows = _spendRow(org);
  } else if (model.mode === 'unlimited') {
    // No spend cap configured: Enterprise unlimited fallback (mirrors selectOrg).
    rows = `<div class="gauge-row"><span class="ov-unlimited">${escHtml(t('enterprise_unlimited'))}</span></div>`;
  } else if (model.mode === 'unread') {
    rows = `<div class="gauge-row"><span class="ov-unlimited">${escHtml(t('org_usage_unread'))}</span></div>`;
  } else if (model.mode === 'nolimit') {
    rows = `<div class="gauge-row"><span class="ov-unlimited">${escHtml(t('gemini_no_limit'))}</span></div>`;
  } else {
    for (const w of model.windows) {
      rows += _gaugeRow(w.label, w.key, w.cur, w.pred, w.resetAt, estimateCapHitTime(hist, w.key), w.span);
    }
  }

  return `<div class="ov-card${org.isPrimary ? ' primary' : ''}" data-org-id="${escHtml(org.uuid)}">`
    + '<div class="ov-head">'
    + `<span class="ov-grip" draggable="true" title="${escHtml(t('ov_reorder'))}" aria-label="${escHtml(t('ov_reorder'))}">⠿</span>`
    + _providerLogo(provider)
    + `<span class="ov-plan">${escHtml(planDisplayName(org.plan, provider))}</span>${beta}`
    + `<span class="ov-name">${escHtml(org.name || '')}</span>${pin}`
    + _resetPassIcon(org, sameProviderCount, hist)
    + '<span class="ov-chevron" aria-hidden="true">›</span>'
    + '</div>'
    + `<div class="ov-gauges">${rows}</div>`
    + _scopedEscalationRow(org)
    + '</div>';
}

// === Summary line (모아 보기 맨 위 한 줄) ===================================================
// "Claude Max" for a service's only card (the same label the org chips use); "Claude Acme" when it
// has several (the plan alone would not say which account).
function _accountName(org, sameProviderCount) {
  if (sameProviderCount >= 2 && org.name) return `${PROVIDER_LABELS[org.provider || 'claude'] || ''} ${org.name}`.trim();
  return _providerOrgLabel(org);
}

// One account as overviewVerdict() reads it. `hitMs` is set exactly when the card draws the
// at-risk wait block (the same isAtRiskOfCap gate and capEtaHours, on the same forecast), and
// `nearPct` exactly when it draws the near-limit line.
function _summaryAccount(org, model, sameProviderCount, nowMs) {
  const who = _accountName(org, sameProviderCount);
  const provider = org.provider || 'claude';
  // A provider whose collection is failing to READ (signed out, no permission — the popup's error
  // banner) keeps its last numbers on the card; they say nothing about now (deploy-1.59.5 R1-B4).
  if (state.summaryUnreadProviders && state.summaryUnreadProviders.has(provider)) return { who, known: false, windows: [] };
  if (model.mode === 'spend') {
    // The card's own cap (_spendCap — extraUsage too, deploy-1.59.5 R1-B2). Unrounded: 99.6% is not
    // "limit reached", even though the card prints 100% (R1-B3).
    const cap = _spendCap(org);
    const pct = cap.used / cap.limit * 100;
    return { who, known: true, windows: [{ label: 'Enterprise', cur: pct, resetMs: null, hitMs: null }] };
  }
  if (model.mode !== 'gauges') return { who, known: model.mode !== 'unread', windows: [] };
  const windows = [];
  for (const w of model.windows) {
    if (w.cur === null || w.cur === undefined) continue;
    // Gemini rounds its percent for the card (99.6 → 100) while quota remains: the summary reads the
    // unrounded one, so 「한도 도달」 means reached (deploy-1.59.5 R1-B3).
    const raw = provider === 'gemini' ? org[w.key === 'h5' ? 'pct5hRaw' : 'pct7dRaw'] : null;
    const cur = Number.isFinite(raw) && Math.round(raw * 100) === w.cur ? raw * 100 : w.cur;
    const resetMs = w.resetAt ? Date.parse(w.resetAt) : null;
    let hitMs = null;
    let nearPct = null;
    if (w.cur < 100 && w.pred && isAtRiskOfCap(w.pred.predicted, w.pred.rate, w.cur)) {
      // The card's wait block exists only when the hit lands before the reset ON THE FORECAST'S
      // OWN CLOCK (buildWaitFactsHtml: hoursToReset - hoursTo100 > 0). Decide with the same two
      // numbers, not against a resetMs re-read at another instant (R1-B2).
      const hoursTo100 = capEtaHours(w.pred, w.cur);
      if (hoursTo100 < w.pred.hoursToReset) hitMs = nowMs + hoursTo100 * 3600000;
    } else if (w.cur < 100 && w.pred && isNearLimit(w.pred.predicted, w.pred.rate, w.cur)) {
      // The same gate as the card's "⚠️ near limit at reset" line (_gaugeRow).
      nearPct = Math.floor(w.pred.predicted);
    }
    windows.push({ label: w.unit, cur, resetMs: Number.isFinite(resetMs) ? resetMs : null, hitMs, nearPct });
  }
  // No window reported a value (e.g. a Claude Free account with no usage read): its state is
  // unknown, not "usable" (R1-B1).
  return { who, known: windows.length > 0, windows };
}

function _summaryHtml(v, nowMs) {
  if (!v) return '';
  const abs = (ms) => formatResetAbsolute(ms);
  const inDur = (ms) => formatCountdown(ms);
  let tone = '';
  let main;
  let sub = '';
  if (v.kind === 'blocked') {
    tone = ' ov-sum-blocked';
    main = v.untilMs != null
      ? t('ov_sum_blocked', v.who, v.label, abs(v.untilMs))
      : t('ov_sum_blocked_nountil', v.who, v.label);
    if (v.othersFree) sub = t('ov_sum_others_free');
    else if (v.untilMs != null) sub = t('ov_sum_wait', inDur(v.untilMs));
  } else if (v.kind === 'risk') {
    tone = ' ov-sum-risk';
    main = t('ov_sum_risk', v.who, v.label, abs(v.hitMs));
    if (v.resetMs != null) sub = t('ov_sum_reset', abs(v.resetMs), inDur(v.resetMs));
  } else if (v.kind === 'tight') {
    tone = ' ov-sum-risk';
    main = t('ov_sum_tight', v.who, v.label, v.pct);
    if (v.resetMs != null) sub = t('ov_sum_reset', abs(v.resetMs), inDur(v.resetMs));
  } else {
    main = t('ov_sum_ok');
    if (v.next) sub = t('ov_sum_next', `${v.next.who} ${v.next.label}`, abs(v.next.resetMs), inDur(v.next.resetMs));
  }
  return `<div class="ov-sum${tone}" role="status">`
    + `<div class="ov-sum-main">${escHtml(main)}</div>`
    + (sub ? `<div class="ov-sum-sub">${escHtml(sub)}</div>` : '')
    + '</div>';
}

// Order cards by the user's saved drag order (state.overviewOrder, a list of uuids);
// orgs not in the saved order (newly added) fall back to the default _planOrder and
// sort after the explicitly-ordered ones.
function _orderedOrgs(orgs) {
  const saved = state.overviewOrder || [];
  const rank = uuid => {
    const i = saved.indexOf(uuid);
    return i === -1 ? Infinity : i;
  };
  return [...orgs].sort((a, b) => {
    const ra = rank(a.uuid), rb = rank(b.uuid);
    if (ra !== rb) return ra - rb;
    return _planOrder(a) - _planOrder(b);
  });
}

// Persist the current visual card order (DOM) to chrome.storage.sync (cross-device).
function _persistOrder(sec) {
  const ids = [...sec.querySelectorAll('.ov-card')].map(c => c.dataset.orgId);
  state.overviewOrder = ids;
  chrome.storage.sync.set({ overviewOrder: ids });
}

// Find the card the dragged element should be inserted before, based on cursor position.
//
// Rows first, then columns. A wide side panel lays the cards out as a multi-column grid
// (popup.html), where every card in a row answers a Y-only test identically — so the old
// cursor-Y version could not tell the left card from the right one and reordering collapsed.
// Folding both axes into one distance does not work either: the two offsets are unrelated
// lengths, so a card a row down can score "closer" than the card right beside the cursor.
//
// Grid rows align to the pixel, so an equal `top` recovers the rows exactly, and the X test is
// skipped entirely in a single column — a cursor sitting right of a lone card's centre must not
// skip past it, so that case has to stay byte-for-byte the behaviour it had before.
//
// "Single column" is read off the CONTAINER, not off how many candidates a row happens to hold.
// The dragged card is excluded from the candidates while it still occupies its grid cell, so a
// two-column row containing it offers only one candidate — counting that would misread the row as
// single-column and hand back the wrong insertion point (drag B out of `A B / C D`, aim right of
// B, and B would land before A). getComputedStyle reports `none` for the flex fallback and one
// track per column for the grid, which answers the question without consulting the cards at all.
// Exported for test/overview-drag-hittest.mjs, which drives it against a real rendered grid —
// this is geometry, so a source-text guard cannot check it.
export function _dragAfterElement(sec, x, y) {
  const tracks = getComputedStyle(sec).gridTemplateColumns;
  const multiCol = tracks !== 'none' && tracks.split(/\s+/).filter(Boolean).length > 1;
  const cards = [...sec.querySelectorAll('.ov-card:not(.ov-dragging)')]
    .map((el) => ({ el, box: el.getBoundingClientRect() }));
  const rows = [];
  for (const c of cards) {
    const row = rows.find((r) => Math.abs(r.top - c.box.top) < 1);
    if (row) { row.cards.push(c); row.bottom = Math.max(row.bottom, c.box.bottom); }
    else rows.push({ top: c.box.top, bottom: c.box.bottom, cards: [c] });
  }
  // One column: unchanged. The first card whose vertical midpoint the cursor has not passed wins,
  // so the bottom half of a card means "after it" — the only sensible reading when a card spans
  // the full width.
  if (!multiCol) {
    for (const row of rows) {
      if (y < (row.top + row.bottom) / 2) return row.cards[0].el;
    }
    return null;
  }
  // Grid: the row whose vertical BAND holds the cursor owns the drop, and X orders within it.
  // Carrying the midpoint rule over would make the bottom half of every row mean "next row",
  // leaving only a row's top half able to express a position inside that row.
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (y >= row.bottom) continue;
    // Above this row (i.e. in the gap under the previous one) -> its head.
    if (y < row.top) return row.cards[0].el;
    for (const c of row.cards) {
      if (x < c.box.left + c.box.width / 2) return c.el;
    }
    // Past every card in this row -> the head of the next one (or the end of the list).
    return rows[i + 1] ? rows[i + 1].cards[0].el : null;
  }
  return null;
}

// Every card handler lives on the container instead of on the N cards, so a re-render
// never rebinds anything. Assignment (not addEventListener) keeps it idempotent — the
// same trick the dragover/drop handlers already used.
function _bindDelegation(sec) {
  sec.onclick = e => {
    // One-time hint's ✕ (previously its own listener with stopPropagation).
    if (e.target.closest('#ov-hint-x')) {
      state.overviewHintDismissed = true;
      chrome.storage.local.set({ overviewHintDismissed: true });
      const h = sec.querySelector('#ov-hint');
      if (h) h.remove();
      return;
    }
    // The grip is a drag handle only — clicking it must NOT drill into the detail view
    // (this replaces the grip's stopPropagation listener).
    if (e.target.closest('.ov-grip')) return;
    // The reset-pass icon opens the provider's usage settings in a new tab — and does NOT drill
    // into the detail view. Only the fixed URLs are reachable; an unknown provider opens nothing.
    const rp = e.target.closest('.ov-rp');
    if (rp) {
      const url = resetPassSiteUrl(rp.dataset.provider, SITE_ORIGINS);
      if (url) chrome.tabs.create({ url });
      return;
    }
    const card = e.target.closest('.ov-card');
    if (card) enterDetail(card.dataset.orgId);
  };

  // Only grips are draggable=true, so dragstart/dragend can only originate there.
  sec.ondragstart = e => {
    const grip = e.target.closest('.ov-grip');
    if (!grip) return;
    const card = grip.closest('.ov-card');
    if (!card) return;
    _dragSrc = card;
    card.classList.add('ov-dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', card.dataset.orgId); } catch (_) { /* some browsers require a payload */ }
    if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(card, 16, 16);
  };
  sec.ondragend = () => {
    if (!_dragSrc) return;
    _dragSrc.classList.remove('ov-dragging');
    _dragSrc = null;
    // Order is committed in the drop handler. If the drag was cancelled (Esc) or
    // released outside the container, no drop fired — re-rendering from the last saved order
    // reverts the live dragover shuffle. After a real drop it is still needed: renderOverview()
    // skips while a drag is in flight, so data collected during the drag would otherwise wait for
    // the next storage event (a same-order drop writes nothing). Identical markup in the saved
    // order is a no-op (_lastHtml / _domInSync).
    renderOverview();
  };

  // Container-level dragover/drop reorder the dragged card live.
  sec.ondragover = e => {
    if (!_dragSrc) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const after = _dragAfterElement(sec, e.clientX, e.clientY);
    if (after == null) sec.appendChild(_dragSrc);
    else if (after !== _dragSrc) sec.insertBefore(_dragSrc, after);
  };
  // Persist only on a real drop inside the container (not on every dragend), so a
  // cancelled/outside drag never commits a half-shuffled order.
  sec.ondrop = e => {
    if (!_dragSrc) return;
    e.preventDefault();
    _persistOrder(sec);
  };
}

// HTML of the last committed render, used to skip an identical DOM teardown.
let _lastHtml = null;

// True when the cards on screen are exactly `orgs`, in order. A cancelled drag leaves the
// DOM shuffled while the markup is byte-identical, so the skip below MUST check this —
// otherwise the revert re-render would be skipped and the shuffle would stick.
function _domInSync(sec, orgs) {
  const cards = sec.querySelectorAll('.ov-card');
  if (cards.length !== orgs.length) return false;
  for (let i = 0; i < orgs.length; i++) {
    if (cards[i].dataset.orgId !== orgs[i].uuid) return false;
  }
  return true;
}

// (Re)render the overview card list from state.collectedOrgs into #overview-section.
export function renderOverview() {
  const sec = document.getElementById('overview-section');
  if (!sec) return;
  // Never rebuild under a drag: the dragged card would be replaced mid-gesture. dragend re-renders
  // (or the drop's storage write does), so nothing is lost by skipping here (R1-B5).
  if (_dragSrc) return;
  const orgs = _orderedOrgs(state.collectedOrgs || []);
  const byOrg = _historyByOrg(orgs);
  // One-time hint teaching that a card click drills into the detail view (so users
  // migrating from the old single-view don't think the detail screen disappeared).
  const hint = state.overviewHintDismissed
    ? ''
    : `<div class="ov-hint" id="ov-hint"><span>💡 ${escHtml(t('ov_click_hint'))}</span>`
      + `<button class="ov-hint-x" id="ov-hint-x" aria-label="dismiss">✕</button></div>`;
  const perProvider = new Map();
  for (const o of orgs) perProvider.set(o.provider || 'claude', (perProvider.get(o.provider || 'claude') || 0) + 1);
  const nowMs = Date.now();
  const cards = orgs.map((o) => {
    const hist = byOrg.get(o.uuid) || [];
    const count = perProvider.get(o.provider || 'claude');
    const model = _cardModel(o, hist);
    return { html: _renderCard(o, hist, model, count), acct: _summaryAccount(o, model, count, nowMs) };
  });
  const summary = _summaryHtml(overviewVerdict(cards.map((c) => c.acct), nowMs), nowMs);
  const html = summary + hint + cards.map((c) => c.html).join('');

  // renderOverview() re-runs on every storage change (background collection, cross-device
  // order sync, ...). When the markup is unchanged, skip the innerHTML teardown entirely —
  // that also preserves :hover/scroll state instead of rebuilding identical nodes.
  if (html !== _lastHtml || !_domInSync(sec, orgs)) {
    sec.innerHTML = html;
    _lastHtml = html;
  }

  _bindDelegation(sec);
}

// Reflect the active view in the top tab bar (모아 보기 | 자세히).
function _syncTabs(view) {
  const ov = document.getElementById('tab-overview');
  const dt = document.getElementById('tab-detail');
  if (ov) ov.classList.toggle('active', view === 'overview');
  if (dt) dt.classList.toggle('active', view === 'detail');
}

// Mark the tab matching the currently-visible view active. Used after live updates
// that unhide the tabs without going through enter{Overview,Detail} (e.g. a
// single→multi org transition while already in the detail view).
export function syncViewTabs() {
  _syncTabs(isOverviewActive() ? 'overview' : 'detail');
}

// Remember which view the user last looked at, so reopening the popup restores it
// (multi-account only — single-account users always land on detail).
function _saveLastView(view) {
  state.lastView = view;
  chrome.storage.local.set({ lastView: view });
}

// Perf instrumentation for the 자세히 → 모아 보기 transition. Marks/measures only (no
// logging, no visual effect); read them with
// performance.getEntriesByName('ct-overview-enter') from the popup devtools console.
const PERF_START = 'ct-overview-enter-start';
const PERF_HIDDEN = 'ct-overview-detail-hidden';
const PERF_TOTAL = 'ct-overview-enter';
const PERF_HIDE = 'ct-overview-hide-detail';
const PERF_RENDER = 'ct-overview-render';

// Show the master (overview) screen: hide detail sections, render cards.
export function enterOverview() {
  performance.mark(PERF_START);
  document.body.classList.add(OVERVIEW_CLASS);
  const sec = document.getElementById('overview-section');
  if (sec) sec.classList.remove('hidden');
  performance.mark(PERF_HIDDEN);
  renderOverview();
  performance.measure(PERF_HIDE, PERF_START, PERF_HIDDEN);
  performance.measure(PERF_RENDER, PERF_HIDDEN);
  performance.measure(PERF_TOTAL, PERF_START);
  performance.clearMarks(PERF_START);
  performance.clearMarks(PERF_HIDDEN);
  _syncTabs('overview');
  _saveLastView('overview');
  refreshDashboardLinks(null); // overview = all orgs → header link goes to plain dashboard
  window.scrollTo(0, 0);
}

// Drill into a specific org's detail view. Reuses the existing selectOrg() renderer.
export function enterDetail(orgId) {
  document.body.classList.remove(OVERVIEW_CLASS);
  const sec = document.getElementById('overview-section');
  if (sec) sec.classList.add('hidden');
  state.selectedOrgId = orgId;
  selectOrg(orgId, null);
  document.querySelectorAll('.org-chip').forEach(c => c.classList.toggle('selected', c.dataset?.orgId === orgId));
  _syncTabs('detail');
  _saveLastView('detail');
  window.scrollTo(0, 0);
}

// Leave the overview screen without drilling into a specific org. Used when the
// account count drops below 2 (overview is no longer applicable) — without this,
// a multi→zero-org transition would leave the body class set and strand the user
// on a frozen overview with no way back.
export function exitOverview() {
  document.body.classList.remove(OVERVIEW_CLASS);
  const sec = document.getElementById('overview-section');
  if (sec) sec.classList.add('hidden');
}

// True when the overview (master) screen is currently shown. Same predicate as
// state.isDetailHidden() — kept as the name the popup's view logic reads by.
export function isOverviewActive() {
  return isDetailHidden();
}
