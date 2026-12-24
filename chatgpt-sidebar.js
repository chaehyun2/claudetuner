// Claude Tuner — ChatGPT Sidebar Usage Panel
// Injects a compact usage display into ChatGPT's left sidebar, above the
// pinned/recent sections. Self-contained styling (chatgpt-usage.css) with ChatGPT
// dark-mode (html.dark, or html[data-theme="dark"] since 2026-09-26) support. Shares pure helpers via __ctUsageCore.

(() => {
  'use strict';

  const CORE = globalThis.__ctUsageCore;
  if (!CORE) return; // usage-shared.js must load first

  // Zombie-instance guard (shared implementation — see usage-shared.js). Each
  // (re)injection claims a new generation token; the superseded instance tears
  // itself down (clearing its intervals) instead of keeping the ad rotation alive.
  const _guard = CORE.createInstanceGuard('__ctCgSidebarGen', releaseInstance);
  const isCurrent = () => _guard.isCurrent();
  const ctSetInterval = (fn, ms) => _guard.setInterval(fn, ms);
  function teardown() { _guard.teardown(); }

  const PANEL_ID = 'ct-cg-sidebar';
  const SITE_URL = 'https://claudetuner.com';
  const MOUNT_INTERVAL_MS = 1000;
  const COUNTDOWN_INTERVAL_MS = 1000;
  const REFRESH_INTERVAL_MS = 60000;
  const PROVIDER = 'chatgpt';

  const NOTICE_REFRESH_MS = 30 * 60 * 1000;
  // Ads rotate/retry on their own short cadence (not the 30-min notice refresh) so the
  // 1-slot selection changes and recovers quickly if the first pick was empty.

  // ── State ──
  let _enabled = null;
  let _mounted = false;
  let _data = null; // { plan, h5, d7, r5, r7, pred5h, pred7d, lang }
  // Collapse state for the extras section. Defaults to EXPANDED so the rows #1312 just made
  // visible do not disappear behind a control the user never touched; once they choose, the choice
  // is what persists. Mirrored into storage rather than read on every render because renderContent
  // runs on a timer and storage.local.get is async — a read there would flash the wrong state.
  let _extrasCollapsed = false;
  // 🔴 The storage read in init() is async, and the user can hit the toggle before it lands. Without
  // this the late callback overwrites their choice with the stored value and the panel disagrees
  // with what is on disk (measured by Codex, ordering the callbacks by hand). Whoever settles the
  // state FIRST wins; the loser must not re-apply.
  let _extrasStateSettled = false;
  let _lang = 'en';
  let _notices = [];      // active announcements (shared source as claude.ai)
  let _lastSeenId = null; // last seen notice id (persisted)
  let _ads = [];          // selected in-house ad banners for this placement
  let _promo = null;      // { id, to?, saving? } of the promo card holding the ad slot this round (#3861)
  let _promoShown = false; // this round's card has been reported to the SW as drawn (#3869)

  // ── i18n (minimal) ──
  // The "what this percentage excludes" note is NOT declared here. It lives on CORE
  // (usage-shared.js `cgUsageNote`) because the composer strip injected into the same page renders
  // the same number and must say the same thing — see that comment for why one copy matters.
  const NOTE = CORE.cgUsageNote ? CORE.cgUsageNote('ko') : '';
  const NOTE_EN = CORE.cgUsageNote ? CORE.cgUsageNote('en') : '';

  const I18N = {
    ko: {
      title: '사용량', session: '세션 (5h)', weekly: '주간', no_data: '데이터 수집 중...', no_limit: '사용량 제한 없음',
      dashboard: '대시보드 열기', settings: '설정', notices: '공지사항',
      tip_5h: '최근 5시간 사용량.\n리셋 후 초기화됩니다.\n\n' + NOTE,
      tip_7d: '7일 주간 사용량.\n리셋 주기가 더 깁니다.\n\n' + NOTE,
      tip_pred: '현재 속도 기준,\n리셋 시점 예상 사용률.', tip_brand: 'Claude Tuner',
      // 🔴 Names ALL THREE kinds. Gate rows sit under this heading, and buildGateRow's comment
      // spends six lines insisting a gated model is not a usage meter — a heading reading only
      // 「기능별 한도」 would re-assert exactly that, in the part of the UI the user actually reads.
      // #1312 added the third kind: a separate ALLOWANCE (Luna Reserve), which is not a per-feature
      // limit either, so the heading widened again instead of absorbing it under 「한도」.
      addl_title: '추가 사용량·모델 상태',
      tip_addl: 'ChatGPT가 이 기능에만 따로 매기는 한도입니다.\n위 계정 사용량과 별개로 셉니다.',
      // 🔴 Says what Reserve IS, not what it lets you do. No wording may imply "you can keep
      // working past your limit": we have never observed an account in this population actually
      // blocked (reached_type was 'none' on all 1,207, AE cg_obs 2026-09-08). See #1312.
      reserve_note: '예비 사용량',
      tip_reserve: '정상 한도와 별개로 주어지는 예비 사용량입니다.\nGPT-5.6 Luna로만 쓸 수 있고, 자체 한도가 있습니다.',
      gated: '지금 사용 불가',
      tip_gated: 'ChatGPT가 이 모델을 지금 막아둔 상태입니다.\n사용량 퍼센트가 아니라 가용 여부입니다.',
      gated_until: '{0}까지',
      addl_toggle: '추가 사용량 접기/펼치기',
      // Promo cards in the ad slot (#3861). The plan card's title/desc follow the popup banner (i18n.js pap_nudge_*).
      promo_tag: 'Claude Tuner 팁', promo_close: '닫기',
      promo_rp_title: '스마트 한도 초기화를 켜 보세요',
      promo_rp_text: '초기화 패스가 있어요. 켜 두면 Codex·Work 한도에 막혔을 때 Claude Tuner가 바로 써 드려요.',
      promo_rp_cta: '설정 열기',
      promo_plan_title: '자동 최적화를 켜 보세요 · 매달 ${0} 절약', promo_plan_title_nosave: '자동 최적화를 켜 보세요',
      promo_plan_text: '최근 사용량이면 ChatGPT {0} 플랜으로 충분해 보여요. 켜 두면 다음 결제일에 자동으로 낮춰 드리고, 그 전엔 언제든 취소할 수 있어요',
      promo_plan_cta: '켜러 가기',
    },
    en: {
      title: 'Usage', session: 'Session (5h)', weekly: 'Weekly', no_data: 'Collecting data...', no_limit: 'No usage limits',
      dashboard: 'Open dashboard', settings: 'Settings', notices: 'Notices',
      tip_5h: 'Usage in the last 5-hour window.\nResets periodically.\n\n' + NOTE_EN,
      tip_7d: 'Usage in the 7-day window.\nLonger reset cycle.\n\n' + NOTE_EN,
      tip_pred: 'Estimated usage at reset\nbased on current pace.', tip_brand: 'Claude Tuner',
      addl_title: 'Additional usage & model status',
      tip_addl: 'A limit ChatGPT meters for this feature alone.\nCounted separately from the account usage above.',
      reserve_note: 'reserve allowance',
      tip_reserve: 'A reserve allowance granted separately from your regular limits.\nUsable with GPT-5.6 Luna only, with its own limit.',
      gated: 'Unavailable now',
      tip_gated: 'ChatGPT has blocked this model for now.\nThis is availability, not a usage percentage.',
      gated_until: 'until {0}',
      addl_toggle: 'Collapse/expand additional usage',
      promo_tag: 'Claude Tuner tip', promo_close: 'Close',
      promo_rp_title: 'Turn on Smart Limit Reset',
      promo_rp_text: 'You have a reset pass. Turn this on and Claude Tuner uses it as soon as you hit a Codex & Work limit.',
      promo_rp_cta: 'Open settings',
      promo_plan_title: 'Turn on auto-optimization · save ${0}/month', promo_plan_title_nosave: 'Turn on auto-optimization',
      promo_plan_text: 'Your recent usage looks like it fits the ChatGPT {0} plan. We\'ll switch at your next renewal — cancel anytime before then.',
      promo_plan_cta: 'Set it up',
    },
  };
  function t(key) { return (I18N[_lang] || I18N.en)[key] || I18N.en[key] || key; }

  // ── Styled hover tooltip (mirrors claude.ai's sidebar): a single fixed element
  // appended to <body>, repositioned under whatever row/span is hovered, with a
  // brand footer. Replaces native title= so it renders instantly and on-brand. ──
  let _tooltipEl = null;
  function ensureTooltip() {
    if (_tooltipEl && document.body.contains(_tooltipEl)) return _tooltipEl;
    _tooltipEl = document.createElement('div');
    _tooltipEl.className = 'ct-cg-tooltip';
    _tooltipEl.id = 'ct-cg-tooltip';
    document.body.appendChild(_tooltipEl);
    return _tooltipEl;
  }
  function showTooltip(target, textOrKey, raw) {
    const tip = ensureTooltip();
    const text = raw ? textOrKey : t(textOrKey);
    tip.textContent = text;
    tip.appendChild(Object.assign(document.createElement('span'), {
      className: 'ct-cg-tip-brand', textContent: t('tip_brand'),
    }));
    const rect = target.getBoundingClientRect();
    // 🔴 Clamp to the viewport. The tooltip is position:fixed and used to be placed at
    // `rect.bottom + 6` unconditionally, so a row near the bottom of the window pushed its body
    // off-screen — measured: viewport 600px, row bottom 590px, tooltip top 596px with 8px of
    // padding alone. That was survivable while these tips were one short line; the per-bucket
    // notes (#1213) are three, and the LAST line is the one that matters most for Codex Spark.
    // Flip above the row when there is not enough room below, then clamp both axes.
    tip.style.left = '0px';
    tip.style.top = '0px';
    const tipRect = tip.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const GAP = 6;
    const fitsBelow = rect.bottom + GAP + tipRect.height <= vh;
    const top = fitsBelow ? rect.bottom + GAP : Math.max(GAP, rect.top - GAP - tipRect.height);
    const left = Math.max(GAP, Math.min(rect.left, vw - tipRect.width - GAP));
    tip.style.left = `${left}px`;
    tip.style.top = `${Math.min(top, Math.max(GAP, vh - tipRect.height - GAP))}px`;
    tip.classList.add('visible');
  }
  function hideTooltip() { if (_tooltipEl) _tooltipEl.classList.remove('visible'); }
  function removeTooltip() { if (_tooltipEl) { _tooltipEl.remove(); _tooltipEl = null; } }
  function attachTip(el, tipKey, stopProp, raw) {
    if (!el) return;
    el.addEventListener('mouseenter', (e) => {
      if (stopProp) e.stopPropagation();
      showTooltip(el, typeof tipKey === 'function' ? tipKey() : tipKey, raw);
    });
    el.addEventListener('mouseleave', hideTooltip);
  }

  // ── Sidebar anchor: above the pinned/recent sections ──
  // Current ChatGPT UI (live-measured 2026-09-26, Chat/Work tabs + icon rail):
  //   nav[aria-label] > header + div[data-app-action-sidebar-scroll]
  //     > div.contents > div.contents > [Pinned wrapper, Projects wrapper, Recents drop-target]
  // Each wrapper holds a section[data-app-action-sidebar-section]. A second narrow
  // nav (class group/sidebar-rail) is the collapsed icon rail — never mount there.
  // The account button, #stage-sidebar-tiny-bar and sidebar-expando-section are
  // gone in that build; the legacy finder below stays as a fallback for older builds.
  const SIDEBAR_SCROLL_SEL = '[data-app-action-sidebar-scroll]';
  const SIDEBAR_SECTION_SEL = 'section[data-app-action-sidebar-section]';
  const SIDEBAR_RAIL_CLASS = 'sidebar-rail';

  // A bare layout wrapper (div.contents, no data-* markers). Section wrappers such as
  // the Recents drop-target carry data-* attributes, so with only ONE section present
  // we stop above it instead of descending into it and mounting inside Recents.
  function isPlainContentsWrapper(el) {
    if (Array.from(el.attributes || []).some(a => a.name.startsWith('data-'))) return false;
    if (el.classList && el.classList.contains('contents')) return true;
    try { return getComputedStyle(el).display === 'contents'; } catch { return false; }
  }

  const SCROLL_PLACEMENT = 'scroll';
  const SCROLL_PANEL_CLASS = 'ct-cg-panel--scroll';

  function findScrollSidebarAnchor() {
    for (const scroll of document.querySelectorAll(SIDEBAR_SCROLL_SEL)) {
      const nav = scroll.closest('nav');
      if (!nav || String(nav.className || '').includes(SIDEBAR_RAIL_CLASS)) continue;
      // Descend the single-child display:contents wrapper chain to the element whose
      // children are the section wrappers — our panel becomes their sibling.
      let content = scroll;
      while (content.children.length === 1 && isPlainContentsWrapper(content.children[0])) {
        content = content.children[0];
      }
      // placement 'scroll' tells mount() this is the new sidebar, whose scroll-top padding the
      // panel's negative top margin cancels (.ct-cg-panel--scroll) — the legacy anchors must not get it.
      const section = content.querySelector(SIDEBAR_SECTION_SEL);
      if (!section) return { parent: content, ref: null, placement: SCROLL_PLACEMENT }; // no sections yet: append
      let ref = section;
      while (ref.parentElement && ref.parentElement !== content) ref = ref.parentElement;
      if (ref.parentElement === content) return { parent: content, ref, placement: SCROLL_PLACEMENT };
    }
    return null;
  }

  // Legacy (pre-2026-09-26) placement: inside the scrollable nav, right after the
  // top-level menu items (Library/Projects/Apps/More) and before the pinned/recent
  // sections. Falls back to the account/profile footer if that nav isn't found.
  function findLegacySidebarAnchor() {
    // There can be two profile buttons (collapsed tiny-bar + expanded sidebar).
    // Pick the one that is NOT inside the collapsed rail; use it to locate the
    // expanded sidebar column (the wrapper with a direct <nav> child).
    const btns = Array.from(document.querySelectorAll('[data-testid="accounts-profile-button"]'));
    const acct = btns.find(b => !b.closest('#stage-sidebar-tiny-bar'));
    if (!acct) return null;

    let column = null, footer = acct;
    while (footer.parentElement && footer.parentElement !== document.body) {
      if (footer.parentElement.querySelector(':scope > nav')) { column = footer.parentElement; break; }
      footer = footer.parentElement;
    }
    if (!column) return null;

    const nav = column.querySelector(':scope > nav');
    if (nav) {
      // Right after the "More" group = before the first pinned/recent expando section.
      const expando = Array.from(nav.children)
        .find(c => (c.className || '').includes('sidebar-expando-section'));
      if (expando) return { parent: nav, ref: expando };

      // No pinned/recent sections: place after the last top-level menu link.
      const items = nav.querySelectorAll(':scope > a[data-testid]');
      if (items.length) {
        const last = items[items.length - 1];
        // The "More" group (if present) is the link's next sibling.
        const more = last.nextElementSibling;
        return { parent: nav, ref: more ? more.nextElementSibling : null };
      }
    }

    // Fallback: above the account/profile footer.
    return { parent: column, ref: footer };
  }

  function findSidebarAnchor() {
    return findScrollSidebarAnchor() || findLegacySidebarAnchor();
  }

  // Single canonical ChatGPT sidebar-anchor finder — also consumed by the folders
  // panel (chatgpt-folders.js CHATGPT_ADAPTER) so this DOM logic lives in ONE place
  // (no copy). This file is injected before chatgpt-folders.js, so the reference is
  // set in time. Pure DOM read (no closure state), safe to share across instances.
  globalThis.__ctCgFindSidebarAnchor = findSidebarAnchor;

  // ── Build ──
  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'ct-cg-panel';

    // Header: logo + title on one row, laid out by OUR stylesheet (chatgpt-usage.css .ct-cg-head).
    // It used to borrow ChatGPT's `__menu-item` class for that layout; the 2026-09-26 UI computes
    // that class as display:block · padding 0, so the logo sat alone on a centred line and the
    // title hit the edge (#1715). A site class can change under us at any redesign — none is used.
    const logoUrl = chrome.runtime.getURL('icons/icon16.png');
    const header = document.createElement('div');
    header.className = 'ct-cg-head';
    header.innerHTML = `
      <span class="ct-cg-icon"><img src="${logoUrl}" class="ct-cg-logo" alt=""></span>
      <span class="ct-cg-title">${CORE.escapeHtml(t('title'))}</span>
    `;
    panel.appendChild(header);

    const content = document.createElement('div');
    content.className = 'ct-cg-content';
    content.id = 'ct-cg-content';
    panel.appendChild(content);

    // Inline announcement banner (below content), same source as claude.ai.
    const notice = document.createElement('div');
    notice.className = 'ct-cg-notice';
    notice.id = 'ct-cg-notice';
    notice.style.display = 'none';
    panel.appendChild(notice);

    // In-house ad banner container (below notice); non-dismissible (design §6).
    const ad = document.createElement('div');
    ad.className = 'ct-cg-ad';
    ad.id = 'ct-cg-ad';
    ad.style.display = 'none';
    panel.appendChild(ad);

    return panel;
  }

  function buildLimitRow(id, label, util, resetAt, predUtil) {
    const row = document.createElement('div');
    row.className = 'ct-cg-limit';
    row.dataset.limitId = id;

    const color = CORE.gaugeColor(util);
    const pctText = `${Math.round(util)}%`;
    const showPred = predUtil != null && predUtil - util >= CORE.PRED_MIN_DELTA;

    let predHtml = '';
    if (showPred) {
      const predColor = CORE.gaugeColor(predUtil);
      const predText = predUtil >= 100 ? '100%+' : `${Math.round(predUtil)}%`;
      predHtml = `<span class="ct-cg-arrow text-token-text-tertiary">→</span><span class="ct-cg-pred" style="color:${predColor}">${predText}</span>`;
    }

    // Reset cell — single-sourced across all three sidebars (CORE.buildResetCellInner):
    // countdown + compact absolute two lines, or an idle hint when the window has no reset.
    // Capability-guarded: a stale __ctUsageCore without the builder falls back to the
    // plain countdown line instead of throwing.
    const resetInner = CORE.buildResetCellInner
      ? CORE.buildResetCellInner(resetAt, _lang)
      : (resetAt ? `<span class="ct-reset-count">${CORE.formatCountdown(resetAt, _lang)}</span>` : '');

    const labelRow = document.createElement('div');
    labelRow.className = 'ct-cg-label-row';
    labelRow.innerHTML = `
      <span class="ct-cg-label-left">
        <span class="ct-cg-name text-token-text-secondary">${CORE.escapeHtml(label)}</span>
        <span class="ct-cg-pct" style="color:${color}">${pctText}</span>${predHtml}
      </span>
      <span class="ct-cg-reset text-token-text-tertiary" data-reset="${resetAt || ''}">${resetInner}</span>
    `;
    row.appendChild(labelRow);

    const clampedUtil = Math.min(util, 100);
    const barColor = id === '5h' ? '#06b6d4' : '#7c3aed';
    let barHtml = `<div class="ct-cg-bar-track"><div class="ct-cg-bar-fill" style="width:${clampedUtil}%;background:${barColor}"></div></div>`;
    if (showPred) {
      const clampedPred = Math.min(predUtil, 100);
      const predColor = CORE.gaugeColor(predUtil);
      barHtml += `<div class="ct-cg-bar-pred-fill" style="left:${clampedUtil}%;width:${clampedPred - clampedUtil}%;color:${predColor}"></div>`;
      barHtml += `<div class="ct-cg-bar-marker" style="left:${clampedPred}%;background:${predColor}"></div>`;
    }
    const bar = document.createElement('div');
    bar.className = 'ct-cg-bar';
    bar.innerHTML = barHtml;
    row.appendChild(bar);

    // Styled tooltips (mirror claude.ai): row → what the limit means, pred span →
    // how the estimate is derived, reset span → absolute reset time (recalculated
    // on each hover so it never goes stale between the 1s countdown ticks).
    attachTip(row, id === '5h' ? 'tip_5h' : 'tip_7d');
    attachTip(row.querySelector('.ct-cg-pred'), 'tip_pred', true);
    if (resetAt) attachTip(row.querySelector('.ct-cg-reset'), () => CORE.formatResetAbsolute(resetAt, _lang), true, true);

    return row;
  }

  // Compact window label for a per-feature bucket ("5h" / "7d"). Same rule as the popup's
  // ui/org-selector.js windowLabel — the provider MOVED the Codex bucket from 604800 to 18000 on
  // 2026-08-20 (#926), so the length is data and must be shown, never assumed from the slot name.
  function windowLabel(sec) {
    if (typeof sec !== 'number' || sec <= 0) return '';
    if (sec % 86400 === 0) return (sec / 86400) + 'd';
    if (sec % 3600 === 0) return (sec / 3600) + 'h';
    return Math.round(sec / 60) + 'm';
  }

  // One bucket from `additional_rate_limits[]` — that array is the container for every allowance
  // computed independently of the account's own windows, so it mixes per-feature model limits
  // (Codex Spark) with separate allowances (gpt-reserve / Luna Reserve). BOTH render here (#1312).
  //
  // 🔴 The kind decides the WORDS, not whether the row exists. `tip_addl` says "a limit ChatGPT
  // meters for this feature" — true of Spark, false of Reserve — so the tooltip is routed by
  // `isNonModelBucket`, and Reserve carries a gloss beside its name. That routing is why the shared
  // exclusion list still has a consumer here after #1312 stopped using it to FILTER: it classifies
  // now. Dropping the routing would put Reserve under a sentence calling it a per-feature limit,
  // which is the false claim the filter originally existed to prevent.
  // Deliberately NOT buildLimitRow(): these carry no prediction (we keep no history per bucket) and
  // must not be mistaken for the account windows, so they render smaller and under their own label.
  function buildBucketRow(lim) {
    const row = document.createElement('div');
    row.className = 'ct-cg-limit ct-cg-limit-sub';
    const pct = Math.max(0, Math.min(Math.round(lim.used), 100));
    const color = CORE.gaugeColor(lim.used);
    const win = windowLabel(lim.windowSeconds);
    const isReserve = !!(CORE.isNonModelBucket && CORE.isNonModelBucket(lim && lim.name));
    // A proper noun alone ("Luna Reserve") is opaque to a reader who has never met the feature, so
    // the gloss is the localised half while the name itself is not (see BUCKET_DISPLAY_NAMES).
    const shown = (CORE.bucketDisplayName ? CORE.bucketDisplayName(lim.name) : lim.name)
      + (isReserve ? ` · ${t('reserve_note')}` : '');
    const labelRow = document.createElement('div');
    labelRow.className = 'ct-cg-label-row';
    labelRow.innerHTML = `
      <span class="ct-cg-label-left">
        <span class="ct-cg-name text-token-text-tertiary">${CORE.escapeHtml(shown)}${win ? ` (${CORE.escapeHtml(win)})` : ''}</span>
        <span class="ct-cg-pct" style="color:${color}">${pct}%</span>
      </span>
    `;
    row.appendChild(labelRow);
    const bar = document.createElement('div');
    bar.className = 'ct-cg-bar';
    bar.innerHTML = `<div class="ct-cg-bar-track"><div class="ct-cg-bar-fill" style="width:${pct}%;background:${color}"></div></div>`;
    row.appendChild(bar);
    // Prefer the bucket's own sourced explanation; fall back to the generic per-feature-limit
    // line only for slugs CORE has nothing to say about. `raw` because the text is already
    // localised by CORE — the sidebar's own I18N table is not the source for these.
    const note = CORE.bucketNote ? CORE.bucketNote(lim.name, _lang) : null;
    if (note) attachTip(row, note, false, true);
    else attachTip(row, isReserve ? 'tip_reserve' : 'tip_addl');
    return row;
  }

  // A model the provider is currently gating (`model_usage[slug].available === false`).
  //
  // 🔴 NO BAR, and that is the design, not an omission. `model_usage` carries availability and a
  // return time — there is no percentage in the payload (verified live 2026-09-07). Drawing a gauge
  // here would invent a number OpenAI never sent, which is the exact failure #1209 had to correct.
  // Rendered only when a model is actually gated: "Astra: available" on every healthy account is
  // noise, and noise next to a limit reads as a limit.
  // 🪤 The amber is inlined, not a var(--ct-cg-warn, …). That token is defined nowhere in the
  // extension, so the fallback always won — the line READ as theme-aware while bypassing the
  // dark-theme token block every other colour in this panel goes through, and would have survived review
  // on its appearance. One-off use does not earn a token.
  //
  // 🔴 THE RETURN TIME IS ITS OWN LINE, under the name — not a `.ct-cg-reset` cell beside it. That
  // cell is `flex-shrink: 0` (right for the two-line countdown the account windows put there) and
  // the verbose absolute form is ~200px, so in a 230px sidebar the LEFT group was squeezed to a
  // few pixels: "gpt-6-astra" broke into three lines, 「지금 사용 불가」 fell one character per
  // line, and the date printed over both (user report, 2026-09-22). Compact form on the line
  // (「내일 15:30까지」 / "until Tue 3:30 PM"), verbose form in the tooltip.
  //
  // 🪤 `gated_until` is a template, not a prefix. 「까지」 is a POSTposition — the old
  // `${t('gated_until')} ${until}` printed 「까지 9/22(화) … 리셋」, and the English read
  // "until Resets Sep 22 …" because the verbose form already carries its own verb.
  // One display seam for a gated model's name (#1213 ①): the slug rotates on OpenAI's schedule, so
  // it goes through the same mapper as the bucket rows — an unmapped slug falls through to itself.
  function gateDisplayName(gate) {
    return CORE.bucketDisplayName ? CORE.bucketDisplayName(gate.model) : gate.model;
  }

  function buildGateRow(gate) {
    const row = document.createElement('div');
    row.className = 'ct-cg-limit ct-cg-limit-sub ct-cg-gate';
    const labelRow = document.createElement('div');
    labelRow.className = 'ct-cg-label-row';
    labelRow.innerHTML = `
      <span class="ct-cg-label-left">
        <span class="ct-cg-name text-token-text-tertiary">${CORE.escapeHtml(gateDisplayName(gate))}</span>
        <span class="ct-cg-pct" style="color:#f59e0b">${CORE.escapeHtml(t('gated'))}</span>
      </span>
    `;
    row.appendChild(labelRow);
    if (gate.availableAt) {
      const compact = CORE.formatResetAbsolute(gate.availableAt, _lang, { compact: true });
      const line = document.createElement('div');
      line.className = 'ct-cg-gate-until text-token-text-tertiary';
      line.textContent = t('gated_until').replace('{0}', compact);
      line.title = CORE.formatResetAbsolute(gate.availableAt, _lang);
      row.appendChild(line);
    }
    attachTip(row, 'tip_gated');
    return row;
  }

  // The notice and ad containers are children of the PANEL, not of #ct-cg-content, so a
  // body re-render never wipes them — but a re-MOUNT does: buildPanel() mints fresh empty
  // ones. Both banners therefore have to be re-hydrated after any (re)build, and on EVERY
  // exit of renderPanelBody(), including its early return for the no-data state.
  function syncBanners() {
    if (_notices.length > 0) renderInlineNotice();
    if (_promo || _ads.length > 0) renderInlineAd();
    if (_promo) refreshPromoCards(); // the card may have been answered elsewhere since (switch on, × in another tab)
  }

  // Capability-guarded like every core lookup: a stale core without the builder draws no chip.
  let _rpDrawn = ''; // the reset-pass line HTML the panel last drew
  function resetPassChipHtml(d) {
    return d && typeof CORE.buildResetPassLineHtml === 'function'
      ? CORE.buildResetPassLineHtml(d.rp, _lang, Date.now(), 'chatgpt', d.rpUrl, 'text-token-text-secondary', d.rpNow === true,
        !!CORE.resetPassOfferShown && CORE.resetPassOfferShown(d)) : '';
  }

  function renderContent() {
    renderPanelBody();
    syncBanners();
    syncFold();
  }

  function renderPanelBody() {
    const content = document.getElementById('ct-cg-content');
    if (!content) return;

    // Unmetered account (Enterprise pilot): no window will ever arrive — see chatgpt-input.js.
    if (_data && _data.noLimits && _data.h5 == null && _data.d7 == null) {
      const msg = t('no_limit') + (_data.plan ? ` · ${CORE.planDisplayName(_data.plan, 'chatgpt')}` : '');
      content.innerHTML = `<div class="ct-cg-message text-token-text-tertiary">${CORE.escapeHtml(msg)}</div>`;
      return;
    }
    if (!_data || (_data.h5 == null && _data.d7 == null)) {
      // "수집 중" only when nothing is known to be wrong — see chatgpt-input.js (#1592).
      const text = _data && _data.err ? (CORE.noDataReason ? CORE.noDataReason(_data.err, _lang, 'ChatGPT') : t('no_data')) : t('no_data');
      content.innerHTML = `<div class="ct-cg-message text-token-text-tertiary">${CORE.escapeHtml(text)}</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    // 🔴 Span, not slot — see usage-shared.js windowLabel. ChatGPT Free/Go report a 30-day window
    // that lands in the 7d slot, so a static t('weekly') prints "주간" beside a 29-day countdown.
    // 🪤 THIS SURFACE WAS MISSED IN THE FIRST CUT of #1394, which fixed the composer strip and the
    // CLAUDE sidebar and left the ChatGPT sidebar — the same "one more surface" that let #954 sit
    // half-applied for two weeks. The guard now reads this file for exactly that reason.
    if (_data.h5 != null) frag.appendChild(buildLimitRow('5h', CORE.windowLabel(_data.w5s, _lang, t('session')), _data.h5, _data.r5, _data.pred5h));
    if (_data.d7 != null) frag.appendChild(buildLimitRow('7d', CORE.windowLabel(_data.w7s, _lang, t('weekly')), _data.d7, _data.r7, _data.pred7d));

    // Reset pass holdings (#2092 P1-1) — one native-looking line from the shared builder, which
    // decides visibility (「모름」/0 → ''); the 「Codex·Work 한도만」 scope is in its tooltip.
    const rpHtml = resetPassChipHtml(_data);
    // Compared against on the next answer: re-rendering the OLD data at the new time would match the
    // new data and skip the redraw when only the clock crossed the 3-day line (Codex 1R).
    _rpDrawn = rpHtml;
    if (rpHtml) {
      const rpRow = document.createElement('div');
      rpRow.className = 'ct-cg-rp';
      rpRow.innerHTML = rpHtml;
      if (CORE.resetPassOfferShown && CORE.resetPassOfferShown(_data)) CORE.addResetPassOffer(rpRow, _lang, 'chatgpt', _data.rpOn === true);
      frag.appendChild(rpRow);
    }

    // Per-feature buckets and gated models, under one shared heading so they read as a different
    // KIND of number from the two account windows above — which is the whole point: a user at 100%
    // on the weekly window who can still chat needs to see that the other meters are separate.
    // 🔴 NOTHING IS FILTERED OUT HERE ANY MORE (#1312). This used to drop non-model buckets so
    // 'gpt-reserve' could not appear under a heading calling it a per-feature LIMIT. The heading no
    // longer says that ('추가 사용량·모델 상태'), buildBucketRow routes Reserve to its own wording,
    // and the slug now renders as "Luna Reserve" — so the reason to hide it is gone, and hiding it
    // cost something real: the POPUP has always drawn this bucket (ui/org-selector.js renders
    // parseAdditionalLimits() unfiltered), so the two extension surfaces disagreed about whether a
    // number the provider sent exists at all.
    //
    // 🪤 Re-adding a filter here is not the way to fix a future wording problem. If a bucket's
    // meaning does not fit the heading, widen the heading or route the wording — dropping the row
    // makes the surfaces disagree again, silently. (The DASHBOARD still excludes it, and that is a
    // different judgement about a different surface: test/feature-limit-card-guard.mjs.)
    const addl = Array.isArray(_data.addl) ? _data.addl : [];
    const extras = [
      ...addl,
      ...(Array.isArray(_data.gates) ? _data.gates : []),
    ];
    if (extras.length) {
      // A real <button>, not a clickable <div>: this is the only control in the panel body, and a
      // div with an onclick is unreachable by keyboard and announces nothing. `type="button"` is
      // load-bearing — the panel can land inside a host <form> and the UA default is "submit",
      // which would navigate chatgpt.com away on the first click.
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'ct-cg-subhead text-token-text-tertiary';
      head.title = t('addl_toggle');
      head.setAttribute('aria-label', t('addl_toggle'));
      const body = document.createElement('div');
      body.className = 'ct-cg-extras';
      body.id = 'ct-cg-extras-body';
      head.setAttribute('aria-controls', body.id);
      head.innerHTML = `
        <span class="ct-cg-subhead-title">${CORE.escapeHtml(t('addl_title'))}</span>
        <span class="ct-cg-subhead-sum" id="ct-cg-extras-sum"></span>
        <svg class="ct-cg-subhead-chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      `;
      for (const lim of addl) body.appendChild(buildBucketRow(lim));
      for (const g of (_data.gates || [])) body.appendChild(buildGateRow(g));
      // Built here, not inside applyExtrasCollapsed, because it is a property of THIS data — the
      // toggle must not have to recompute it, and a stale summary outliving a refresh would show
      // numbers the expanded rows disagree with.
      head.dataset.ctSummary = [
        ...addl.map((b) => `${CORE.bucketDisplayName ? CORE.bucketDisplayName(b.name) : b.name} ${Math.max(0, Math.min(Math.round(b.used), 100))}%`),
        ...(_data.gates || []).map((g) => `${gateDisplayName(g)} · ${t('gated')}`),
      ].join(' · ');
      head.addEventListener('click', toggleExtras);
      frag.appendChild(head);
      frag.appendChild(body);
    }

    const footer = document.createElement('div');
    footer.className = 'ct-cg-footer text-token-text-tertiary';
    const planText = _data.plan ? `<span class="ct-cg-plan text-token-text-secondary">${CORE.escapeHtml(CORE.planDisplayName(_data.plan, 'chatgpt'))}</span>` : '<span></span>';
    footer.innerHTML = `
      ${planText}
      <span class="ct-cg-actions">
        <button class="ct-cg-bell-btn" title="${CORE.escapeHtml(t('notices'))}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
          <span class="ct-cg-bell-badge" id="ct-cg-bell-badge" style="display:none"></span>
        </button>
        <a class="ct-cg-link" href="${SITE_URL}/dashboard/?utm_source=chatgpt_sidebar" target="_blank" rel="noopener" title="${CORE.escapeHtml(t('dashboard'))}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
        </a>
        <button class="ct-cg-settings-btn" title="${CORE.escapeHtml(t('settings'))}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
        </button>
      </span>
    `;
    footer.querySelector('.ct-cg-bell-btn').addEventListener('click', () => {
      try { window.open(CORE.NOTICE_BASE + _lang + '?utm_source=chatgpt_sidebar', '_blank'); } catch { /* */ }
      if (_notices.length > 0) {
        _lastSeenId = _notices[0].id;
        try { chrome.storage.local.set({ ct_last_seen_notice_id: _lastSeenId }); } catch { /* */ }
        updateBellBadge();
      }
    });
    footer.querySelector('.ct-cg-settings-btn').addEventListener('click', () => {
      try { chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS', hash: 'page-usage' }); } catch { /* context dead */ }
    });
    frag.appendChild(footer);

    hideTooltip(); // the old rows (tooltip owners) are about to be replaced
    // The toggle is destroyed and rebuilt on every background poll. A keyboard user focused on it
    // would silently lose focus to <body> mid-interaction, so the next Enter/Space goes nowhere.
    const refocusToggle = !!(document.activeElement
      && document.activeElement.classList
      && document.activeElement.classList.contains('ct-cg-subhead')
      && content.contains(document.activeElement));
    content.innerHTML = '';
    content.appendChild(frag);
    // The section is rebuilt from scratch on every refresh, so the remembered state has to be
    // re-applied every time — otherwise a background poll silently re-expands what the user closed.
    applyExtrasCollapsed();
    if (refocusToggle) {
      const again = content.querySelector('.ct-cg-subhead');
      if (again) again.focus();
    }
    updateBellBadge();
  }

  // Apply `_extrasCollapsed` to whatever is on screen right now. Safe to call when the section is
  // absent (no buckets, no gates) — every lookup is null-guarded.
  function applyExtrasCollapsed() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const btn = panel.querySelector('.ct-cg-subhead');
    const body = panel.querySelector('.ct-cg-extras');
    if (!btn || !body) return;
    // `hidden` is the state; CSS only says what "not hidden" looks like. Driving `style.display`
    // instead would fight the stylesheet and leave nothing for assistive tech to read.
    body.hidden = _extrasCollapsed;
    btn.setAttribute('aria-expanded', _extrasCollapsed ? 'false' : 'true');
    const sum = btn.querySelector('.ct-cg-subhead-sum');
    // The summary exists only to carry the numbers THROUGH the collapse, so it is empty while the
    // rows themselves are visible — otherwise every value is on screen twice.
    if (sum) sum.textContent = _extrasCollapsed ? (btn.dataset.ctSummary || '') : '';
    // 🔴 `aria-label` on the button OVERRIDES its child text, so the summary a sighted user can
    // read while collapsed is invisible to a screen reader unless it is referenced explicitly.
    // Described-by, not labelled-by: the button's NAME is still the toggle action; the numbers are
    // supporting detail. Removed when expanded, where the rows themselves carry the values.
    if (sum && _extrasCollapsed && sum.textContent) btn.setAttribute('aria-describedby', sum.id);
    else btn.removeAttribute('aria-describedby');
  }

  function toggleExtras() {
    _extrasCollapsed = !_extrasCollapsed;
    applyExtrasCollapsed();
    try { chrome.storage.local.set({ ct_cg_extras_collapsed: _extrasCollapsed }); } catch { /* context dead */ }
    hideTooltip(); // rows just moved under/out of the cursor
  }

  // ── Announcements (shared source/logic with claude.ai) ──
  async function fetchNotices() {
    if (!isCurrent() || !CORE || !CORE.fetchAnnouncements) return;
    try {
      const fresh = await CORE.fetchAnnouncements(_lang, chrome.runtime.getManifest().version);
      if (!isCurrent()) return; // superseded mid-flight — don't mutate shared DOM
      _notices = fresh;
      updateBellBadge();
      renderInlineNotice();
    } catch { /* silent — keep last-known notices */ }
  }

  // ── Bell badge, notice strip, in-house ad banner (design §2.2/§3.2/§4) ──
  // One copy in usage-shared.js shared by the three sidebars (#2065) — this file passes only its
  // prefix, theme classes, utm_source and placement. The ad round (readiness set, Premium gate —
  // fail-open —, selection) is CORE.fetchSidebarAds: null = leave the slot as it is, [] = Premium
  // (slot cleared). Guarded like every core lookup: a core without them skips the round.
  const AD_PLACEMENT = 'CHATGPT_SIDEBAR';
  // `advance` = a rotation round (the timer, the first mount round): only these move the promo
  // alternation on. Every other caller (entitlement change, language change, a card leaving) re-runs
  // what the slot is headed for now (`_slotWant`), so overlapping calls never skip an ad turn.
  async function fetchAds(advance) {
    if (!isCurrent() || !CORE || typeof CORE.fetchSidebarAds !== 'function') return;
    // #3861 promo cards. One token decides who may write the slot: every call takes a new round, and
    // after each await a round that is no longer the latest writes nothing (Codex R3 redesign). That
    // rule applies only to an install that has had a card to offer on this page (`_promoGuard`); any
    // other install keeps today's ad rounds exactly — overlapping answers each land (R1-B2), and
    // nothing new is awaited in front of them (R1-B1).
    const round = ++_slotRound;
    const stale = () => !isCurrent() || (_promoGuard && round !== _slotRound);
    if (_enabled === true && advance === true) _slotWant = nextPromoTurn() ? 'card' : 'ad';
    // Only a rotation round asks for a card. A refresh (entitlement, language) of a card turn redraws
    // the card if one is up; one that comes while the turn is still asking makes this an ad round, so
    // the Premium gate runs now, not after the ask (R4-B1).
    if (_enabled === true && _slotWant === 'card' && advance !== true) {
      if (_promo) { renderInlineAd(); return; }
      _slotWant = 'ad';
      _promoTurn = false; // the card turn did not happen: the next rotation round is a card turn again (R5-B2)
    }
    if (_enabled === true && _slotWant === 'card') {
      const card = await freshPromoCard();
      if (stale() || _enabled !== true) return;
      if (card) {
        _promo = card;
        _promoShown = false; // reported by renderPromoCard when it is actually drawn
        _promoNext++;
        _ads = []; // this round has no ads; never re-draw the last round's
        renderInlineAd();
        return;
      }
      _slotWant = 'ad'; // no card after all (used up, switched on, x, no answer): an ad round now
    } else if (_enabled === true && advance === true) {
      refreshPromoCards();
    }
    // The card from the last round stays up (and its x / switch keep working) until the ad lands (R1-B5).
    const next = await CORE.fetchSidebarAds({ placementKey: AD_PLACEMENT, lang: _lang, isCurrent });
    if (!isCurrent()) return; // superseded mid-flight — don't mutate shared DOM
    if (stale()) return; // a later round owns the slot
    if (next === null) return; // leave the slot as it is (a card stays up) — as before
    _promo = null;
    _ads = next;
    renderInlineAd();
  }

  function renderInlineAd() {
    if (_promo) { renderPromoCard(document.getElementById('ct-cg-ad')); return; }
    if (!CORE || !CORE.renderSidebarAds) return;
    CORE.renderSidebarAds(document.getElementById('ct-cg-ad'), _ads,
      { placementKey: AD_PLACEMENT, lang: _lang, guard: _guard, utm: 'chatgpt_sidebar' });
  }

  // ── Promo cards in the ad slot (#3861) ──
  // The SW (bg/cg-promo.js) owns every decision — eligibility (pass holdings, the auto-use switch, the
  // popup's plan-optimization answer), the 14-day ×, the targets the buttons open, and GA. This tab
  // owns only the alternation: an install with an eligible card gets ad round, card round, ad round…
  // (user decision 2026-12-18 「대상자만 순환」). The first round of a page is always an ad (the list is
  // not known yet). Without an eligible card nothing here changes the ad rounds.
  const CG_PROMO_MSG = 'cg_promo';
  const PROMO_CARDS = { RP_AUTO: 'rp_auto', PLAN_AUTO: 'plan_auto' };
  const PROMO_ASK_TIMEOUT_MS = 1500; // a card turn waits at most this for the SW, then shows an ad
  let _promoCards = [];       // last-known eligible cards: decides only whether a card turn is possible
  let _promoTurn = false;     // flipped by each rotation round that has a card to offer
  let _promoNext = 0;         // which eligible card the next card round shows
  let _slotRound = 0;         // the latest fetchAds call; only it may write the slot (when guarded)
  let _slotWant = 'ad';       // what the slot is headed for: 'card' (a card turn) or 'ad'
  let _promoGuard = false;    // this page has had a card to offer, so the latest round wins from here on
  function askPromo(op, card, timeoutMs) {
    return new Promise((resolve) => {
      if (timeoutMs) setTimeout(() => resolve(null), timeoutMs);
      try {
        chrome.runtime.sendMessage({ type: CG_PROMO_MSG, op, card }, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp || null);
        });
      } catch { resolve(null); }
    });
  }
  const promoCardsOf = (resp) => (resp && resp.ok === true && Array.isArray(resp.cards)
    ? resp.cards.filter((c) => c && Object.values(PROMO_CARDS).includes(c.id)) : []);
  /** Is this rotation round a card turn? Only when the last-known list has a card. */
  function nextPromoTurn() {
    if (!_promoCards.length) return false;
    _promoGuard = true;
    _promoTurn = !_promoTurn;
    return _promoTurn;
  }
  /** The card to draw this card turn, from a fresh SW answer — or null (none listed now, or no answer). */
  async function freshPromoCard() {
    const seq = ++_promoSeq; // supersedes any background refresh still out
    const resp = await askPromo('eligible', undefined, PROMO_ASK_TIMEOUT_MS);
    // A later ask (a storage change while this one was out) owns the answer: this turn shows an ad (R3-B2/B3).
    if (seq !== _promoSeq || !resp || resp.ok !== true) return null;
    _promoCards = promoCardsOf(resp);
    // The turn moves on (_promoNext++) only when the caller actually draws it (R5-B2).
    return _promoCards.length ? _promoCards[_promoNext % _promoCards.length] : null;
  }
  // Re-ask the SW in the background: after an ad turn, on a re-render with a card up, and on every
  // storage change the decision reads — whether or not a card is up (R1-B3). The latest ask wins; no
  // answer keeps what is known. A card on screen that is no longer listed goes, and ads refill.
  let _promoSeq = 0;
  function refreshPromoCards() {
    const seq = ++_promoSeq;
    askPromo('eligible').then((resp) => {
      if (!isCurrent() || seq !== _promoSeq) return;
      if (!resp || resp.ok !== true) return;
      _promoCards = promoCardsOf(resp);
      if (_promoCards.length) _promoGuard = true;
      if (!_promo) return;
      const fresh = _promoCards.find((c) => c.id === _promo.id);
      if (!fresh) { dropPromo(); return; }
      // Same card, new numbers (the plan preview changed): redraw only when its text would change.
      if (JSON.stringify(fresh) !== JSON.stringify(_promo)) { _promo = fresh; renderInlineAd(); }
    });
  }
  function dropPromo() {
    _promo = null;
    renderInlineAd();   // _ads is [] for a card round → clears the slot
    // Refill with an ad now (a new round: an ad turn already in flight is superseded, R3-B1), unless
    // the panel is off.
    _slotWant = 'ad';
    if (_enabled === true) fetchAds();
  }
  function promoUsd(n) { return Number.isInteger(n) ? String(n) : n.toFixed(2); }
  function renderPromoCard(slot) {
    if (!slot || !_promo) return;
    const card = _promo;
    const isRp = card.id === PROMO_CARDS.RP_AUTO;
    slot.textContent = '';
    slot.style.display = '';
    const el = document.createElement('div');
    el.className = 'ct-cg-promo';
    el.dataset.card = card.id;
    el.style.cssText = 'position:relative;box-sizing:border-box;width:100%;margin:6px 0;padding:8px 10px;'
      + 'border:1px solid rgba(128,128,128,0.28);border-radius:10px;font-size:12px;line-height:1.45;';
    const tag = document.createElement('div');
    tag.className = 'text-token-text-tertiary';
    tag.style.cssText = 'font-size:10px;font-weight:600;margin-bottom:3px;padding-right:18px;';
    tag.textContent = t('promo_tag');
    const close = document.createElement('button');
    close.type = 'button'; // the panel can land inside a host <form> (see the extras toggle)
    close.className = 'ct-cg-promo-close text-token-text-tertiary';
    close.setAttribute('aria-label', t('promo_close'));
    close.title = t('promo_close');
    close.textContent = '×';
    close.style.cssText = 'position:absolute;top:2px;right:4px;width:24px;height:24px;border:none;background:none;'
      + 'cursor:pointer;font-size:14px;line-height:24px;padding:0;color:inherit;';
    const title = document.createElement('div');
    title.className = 'text-token-text-primary';
    title.style.cssText = 'font-weight:600;padding-right:18px;';
    title.textContent = isRp ? t('promo_rp_title')
      : (typeof card.saving === 'number' && card.saving > 0 ? t('promo_plan_title').replace('{0}', promoUsd(card.saving)) : t('promo_plan_title_nosave'));
    const text = document.createElement('div');
    text.className = 'text-token-text-secondary';
    text.textContent = isRp ? t('promo_rp_text') : t('promo_plan_text').replace('{0}', card.to || '');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'ct-cg-promo-go';
    go.textContent = isRp ? t('promo_rp_cta') : t('promo_plan_cta');
    go.style.cssText = 'margin-top:6px;border:none;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;'
      + 'background:#7C3AED;color:#fff;cursor:pointer;';
    const buttons = [close, go];
    const answer = async (op) => {
      if (el.dataset.busy) return;
      el.dataset.busy = '1';
      buttons.forEach((b) => { b.disabled = true; });
      const resp = await askPromo(op, card.id);
      delete el.dataset.busy;
      buttons.forEach((b) => { b.disabled = false; });
      if (!isCurrent()) return;
      // Not done (the card is stale — the switch went on elsewhere): re-ask, so a card the SW no longer
      // wants goes away instead of leaving a dead button.
      if (!resp || resp.ok !== true) { refreshPromoCards(); return; }
      // × hides this card; the button leaves it up — turning the feature on removes it (storage listener).
      if (op === 'dismiss' && _promo === card) dropPromo();
    };
    close.addEventListener('click', (e) => { e.stopPropagation(); answer('dismiss'); });
    go.addEventListener('click', (e) => { e.stopPropagation(); answer('open'); });
    el.appendChild(tag);
    el.appendChild(close);
    el.appendChild(title);
    el.appendChild(text);
    el.appendChild(go);
    slot.appendChild(el);
    // GA counts a card actually drawn, once a round — also when the slot mounts after the decision (#3869).
    if (!_promoShown) { _promoShown = true; askPromo('shown', card.id); }
  }
  // What the SW reads for a decision (bg/cg-promo.js CG_PROMO_LOCAL_DEFAULTS + the auto-use pref).
  // (collectedOrgs is left out: it changes on every collection, so it re-asks only while a card is in
  // play, see onStorageChanged.)
  // serverSyncPaused / authBlocked: isServerSyncStalled() drops every card while either holds (R4-B4).
  const PROMO_LOCAL_KEYS = ['extToken', 'cgPromo', 'cgPromoPlanPreview', 'papNudgeDismissedAt', 'serverSyncPaused', 'authBlocked', 'rpAutoWords', 'rpAutoOffs'];
  const PROMO_SYNC_KEYS = ['rpAutoChatgpt'];

  function updateBellBadge() {
    if (!CORE || !CORE.renderBellBadge) return;
    CORE.renderBellBadge(document.getElementById('ct-cg-bell-badge'), _notices, _lastSeenId);
    syncFold(); // the folded header's new-notice dot reads the same unseen count
  }

  // Header fold toggle (shared with the other sidebars, CORE.renderSidebarFold).
  function syncFold() {
    if (!CORE || !CORE.renderSidebarFold) return;
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    CORE.renderSidebarFold(panel, panel.querySelector('.ct-cg-head'), {
      site: 'chatgpt', prefix: 'ct-cg', data: _data, lang: _lang,
      unseen: CORE.getUnseenCount ? CORE.getUnseenCount(_notices, _lastSeenId) : 0, onToggle: syncFold,
    });
  }

  function renderInlineNotice() {
    if (!CORE || !CORE.renderSidebarNotice) return;
    CORE.renderSidebarNotice(document.getElementById('ct-cg-notice'), {
      getNotices: () => _notices, lang: _lang, prefix: 'ct-cg', textClass: 'text-token-text-secondary', closeClass: 'text-token-text-tertiary',
      utm: 'chatgpt_sidebar', isCurrent, rerender: renderInlineNotice,
    });
  }

  function updateCountdowns() {
    // Update only the countdown sub-span; the static absolute-time line must survive.
    document.querySelectorAll(`#${PANEL_ID} .ct-cg-reset[data-reset]`).forEach(el => {
      const r = el.dataset.reset;
      if (!r) return;
      const countEl = el.querySelector('.ct-reset-count');
      if (countEl) countEl.textContent = CORE.formatCountdown(r, _lang);
    });
    // The folded header's 5h countdown (CORE.sidebarFoldSummaryHtml).
    if (CORE.tickStripCountdowns) CORE.tickStripCountdowns(document.getElementById(PANEL_ID), _lang);
  }

  // ── Mount / unmount ──
  function mount() {
    if (document.getElementById(PANEL_ID)) { _mounted = true; return; }
    const anchor = findSidebarAnchor();
    if (!anchor) { _mounted = false; return; }
    const panel = buildPanel();
    panel.classList.toggle(SCROLL_PANEL_CLASS, anchor.placement === SCROLL_PLACEMENT);
    renderContent();
    anchor.parent.insertBefore(panel, anchor.ref);
    _mounted = true;
  }

  function unmount() {
    const el = document.getElementById(PANEL_ID);
    if (el) el.remove();
    hideTooltip(); // rows that owned the tooltip are gone — don't leave it hanging
    _mounted = false;
  }

  function ensureMounted() {
    if (!_enabled) { unmount(); return; }
    if (!isCurrent()) return;
    if (!document.getElementById(PANEL_ID)) _mounted = false;
    if (!_mounted) { mount(); if (_mounted) renderContent(); }
  }

  // Release everything this instance owns beyond its timers/observers (those are
  // cleared by the guard, which calls this exactly once): DOM, tooltip, and the
  // runtime/storage listeners — else re-injection accumulates them. Reached both
  // when a newer injection supersedes us and when the ChatGPT host permission is
  // revoked (teardown() is called directly there).
  function releaseInstance() {
    _enabled = false;
    unmount();
    removeTooltip();
    _observer = null;
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch { /* context dead */ }
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context dead */ }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  // ── Data ──
  let _reqSeq = 0;
  function requestUsageData() {
    if (!isCurrent()) return;
    const seq = ++_reqSeq;
    try {
      chrome.runtime.sendMessage({ type: 'GET_SIDEBAR_USAGE', provider: PROVIDER, orgId: null }, (res) => {
        if (!isCurrent()) return; // a newer instance superseded this one mid-flight
        if (seq !== _reqSeq) return;
        if (chrome.runtime.lastError) return;
        if (res && res.revoked) { teardown(); return; } // ChatGPT permission gone
        if (!res) { // explicit empty (no ChatGPT data) — clear stale display
          if (_data !== null) { _data = null; renderContent(); }
          return;
        }
        // 🔴 The new fields have to take part in this comparison. It exists to skip a re-render
        // when nothing changed, so a field it does not look at can change and never reach the DOM
        // — a bucket appearing or a model gate lifting would sit invisible until an unrelated
        // percentage happened to move. Compared as JSON because they are small arrays of plain
        // objects; both sides come from the same builder, so key order is stable.
        const sameExtras = JSON.stringify([_data && _data.addl, _data && _data.gates])
          === JSON.stringify([res.addl, res.gates]);
        // The spans decide the labels now, so a span-only change must not be skipped as "no change".
        if (_data && _data.h5 === res.h5 && _data.d7 === res.d7 && _data.r5 === res.r5 &&
            _data.r7 === res.r7 && _data.pred5h === res.pred5h && _data.pred7d === res.pred7d &&
            _data.w5s === res.w5s && _data.w7s === res.w7s &&
            _data.plan === res.plan && sameExtras && _data.noLimits === res.noLimits && _data.err === res.err &&
            _data.rpOffer === res.rpOffer && _data.rpOn === res.rpOn && _rpDrawn === resetPassChipHtml(res)) return;
        _data = res;
        // Note: _lang is driven by the user's extension language setting
        // (chrome.storage.sync `lang`, navigator fallback), not res.lang — the
        // latter is a Claude-snapshot field that defaults to 'en' for ChatGPT.
        renderContent();
      });
    } catch { /* context dead */ }
  }

  function onRuntimeMessage(message) {
    if (!isCurrent()) return;
    if (message.type === 'SIDEBAR_USAGE_REFRESH') requestUsageData();
  }

  function onStorageChanged(changes, area) {
    if (!isCurrent()) return;
    // Folded/expanded in another tab → follow it here.
    if (CORE.syncSidebarFoldChange && CORE.syncSidebarFoldChange(changes, area)) syncFold();
    // The extras collapse lives in `local` (it is per-device UI state, not a synced preference), so
    // it needs its own arm — the `sync` early-return below drops every local event. Without this a
    // second chatgpt.com tab keeps the old state indefinitely: the section is rebuilt on every poll
    // from a module variable that nothing updates.
    if (area === 'local') {
      // Premium (1.32.0, AC3): the SW rewrote the entitlement cache (its own fetch or the compare
      // status write-through) → re-run the gated fetchAds now, not at the next rotation tick: a
      // Premium answer clears the slot, a free one brings the ads back.
      if (changes.ct_entitlement && _enabled) fetchAds(); // a disabled panel has no slot to refresh (Codex U3 2R #7)
      // Pass holdings (collectedOrgs) only matter while a card is up or a card turn is asking (R3-B3).
      if (_enabled === true && (PROMO_LOCAL_KEYS.some((k) => changes[k])
        || (changes.collectedOrgs && (_promo || _slotWant === 'card')))) refreshPromoCards();
      if (changes.ct_cg_extras_collapsed) {
        _extrasCollapsed = changes.ct_cg_extras_collapsed.newValue === true;
        _extrasStateSettled = true;
        applyExtrasCollapsed();
        hideTooltip();
      }
      return;
    }
    if (area !== 'sync') return;
    if (_enabled === true && PROMO_SYNC_KEYS.some((k) => changes[k])) refreshPromoCards(); // auto-use switched on → the card goes
    if (changes.chatgptSidebarUsageEnabled) {
      _enabled = changes.chatgptSidebarUsageEnabled.newValue !== false;
      // Off or on, a card ask still out belongs to the panel as it was: it answers no card (R4-B3). The
      // slot round is left alone, so an ad (or Premium's clear) already on its way still lands (R5-B1);
      // a card is not kept across off, so no stale card returns with the panel (R5-B3).
      _promoSeq++;
      if (!_enabled) _promo = null;
      if (!_enabled) unmount(); else requestUsageData();
    }
    if (changes.lang) {
      _lang = changes.lang.newValue === 'auto' ? CORE.detectLang() : changes.lang.newValue;
      renderContent();
      fetchNotices();
      fetchAds(); // re-run targeting so ads re-filter by the new language (fetch is cached)
    }
  }

  // ── Loop + observer ──
  let _lastMountCheck = 0;
  function tick() {
    if (!isCurrent()) { teardown(); return; } // superseded → stop the RAF loop
    try {
      const now = Date.now();
      if (now - _lastMountCheck >= MOUNT_INTERVAL_MS) {
        _lastMountCheck = now;
        ensureMounted();
      }
    } catch { /* never kill the loop */ }
    requestAnimationFrame(tick);
  }

  let _observer = null;
  function startObserver() {
    if (_observer) return;
    _observer = new MutationObserver(() => {
      if (!isCurrent()) { teardown(); return; }
      if (!_enabled) return;
      if (!document.getElementById(PANEL_ID)) { _mounted = false; mount(); if (_mounted) renderContent(); }
    });
    _guard.addObserver(_observer);
    _observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── Init ──
  function init() {
    chrome.storage.local.get({ ct_last_seen_notice_id: null, ct_cg_extras_collapsed: false }, (local) => {
      _lastSeenId = local.ct_last_seen_notice_id;
      // 🔴 A superseded instance must not touch the panel a NEW one just mounted: this callback
      // outlives teardown, and without the check it re-applies a dead instance's state.
      if (!isCurrent()) return;
      if (_extrasStateSettled) return;   // the user already chose while this read was in flight
      _extrasStateSettled = true;
      _extrasCollapsed = local.ct_cg_extras_collapsed === true;
      // The panel may already be drawn — init's storage read is async and renderContent does not
      // wait for it. Re-apply in place instead of re-rendering: a full re-render here would drop
      // the tooltip owners mid-hover for a state that changed nothing else.
      applyExtrasCollapsed();
      if (_extrasCollapsed) hideTooltip();   // rows just went under a hover that may be open
    });
    chrome.storage.sync.get({ lang: 'auto', chatgptSidebarUsageEnabled: true }, (cfg) => {
      _lang = cfg.lang === 'auto' ? CORE.detectLang() : cfg.lang;
      // _enabled gates the first mount, so it is set only after the fold state is cached —
      // otherwise a folded panel paints expanded first and then snaps shut.
      const enable = () => {
        if (!isCurrent()) return;
        syncFold(); // a panel mounted while the read was pending (setting toggled on) gets the stored state (R2-B1)
        // A settings change during the fold read already decided (Codex R1-B2) — don't revive the panel.
        if (_enabled === null) _enabled = cfg.chatgptSidebarUsageEnabled !== false;
        if (_enabled) { requestUsageData(); fetchNotices(); fetchAds(true); }
      };
      if (CORE.loadSidebarFold) CORE.loadSidebarFold(enable); else enable();
    });

    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);

    requestAnimationFrame(tick);
    startObserver();
    ctSetInterval(updateCountdowns, COUNTDOWN_INTERVAL_MS);
    ctSetInterval(requestUsageData, REFRESH_INTERVAL_MS);
    ctSetInterval(fetchNotices, NOTICE_REFRESH_MS);
    // Rotation period is server-tunable (CORE.getAdRefreshMs) — no CWS release to change it.
    CORE.startAdRotation(ctSetInterval, () => fetchAds(true)); // a rotation round advances the promo turn
  }

  function onVisibilityChange() {
    if (!isCurrent()) return;
    try {
      chrome.runtime.sendMessage({
        type: document.visibilityState === 'visible' ? 'TAB_VISIBLE' : 'TAB_HIDDEN',
      }).catch(() => {});
    } catch { /* context invalidated */ }
    // Best-effort tail flush of ad counters when the tab hides (design §5.4).
    if (document.visibilityState === 'hidden' && CORE.sendAdFlushHint) CORE.sendAdFlushHint();
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', () => { if (CORE.sendAdFlushHint) CORE.sendAdFlushHint(); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
