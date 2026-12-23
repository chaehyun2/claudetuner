// Claude Tuner — Input Area Usage Strip
// Compact 1-line usage display below Claude.ai's chat input area.
// Mount strategy adapted from Claude-Usage-Tracker (sshnox/Claude-Usage-Tracker):
//   Shadow DOM + insertBefore sibling + MutationObserver remount.

(() => {
  'use strict';

  const HOST_ID = 'ct-input-usage-host';

  // 🔴 THIS FILE HAD NO CORE BINDING AT ALL until the spend-gauge predicate moved into the shared
  // core. Unlike its sibling sidebar-usage.js, the input strip never needed one — so adding a bare
  // `CORE.x(...)` call threw `ReferenceError: CORE is not defined` on EVERY ordinary render, not
  // just the extra-usage path, and blanked the strip. Both textual guards stayed green on it
  // (Codex, #1410). test/panel-render-execution-guard.mjs now runs this renderer for real.
  const CORE = globalThis.__ctUsageCore;

  // 🔴 GUARDED, LIKE EVERY CORE LOOKUP IN sidebar-usage.js. A content script can end up running
  // against a stale or absent core — an update that replaced this file while an older
  // usage-shared.js sits in the isolated world. An unguarded call would throw INSIDE the render,
  // which is far worse than the missing-notice bug the predicate was extracted to fix.
  //
  // 🪤 The fallback is `false`, not a hand-written copy of the rule. Restating it would put a fourth
  // copy back into circulation — exactly what produced #1405 ② and #1410 ②. A stale core therefore
  // drops the spend bar (one degraded feature among the several it already loses) rather than
  // risking a copy that drifts.
  const extraGaugeDrawn = (d) => !!(CORE && CORE.extraGaugeDrawn && CORE.extraGaugeDrawn(d));

  // ── State ──
  let _enabled = null;    // null until storage read
  let _data = null;
  let _lang = 'en';

  // ── i18n ──
  const I18N = {
    ko: {
      usage_5h: '5시간 사용률',
      pred_label: '리셋 시 예상',
      extra_label: '추가 사용',
      peak: '🔥 PEAK',
      peak_title: '🔥 피크 시간대',
      peak_body_pre: '평일 ',
      peak_body_post: ' · 5h 한도가 더 빠르게 소진됩니다',
      peak_body_2: '7d 한도에는 영향 없음 · 주말은 오프피크',
      settings: '설정',
      soon: '곧 리셋',
      no_data: '데이터 수집 중...',
      no_usage: 'Claude가 이 계정의 사용량을 제공하지 않습니다',
      // WORD-FOR-WORD the popup's usage_withheld_free_tip (i18n.js) — test/usage-withheld-notice-guard.mjs compares them.
      no_usage_free_tip: '2026년 8월 22일부터 Claude가 무료 플랜 계정에 사용량 수치를 제공하지 않습니다. Claude 설정 화면에서도 표시되지 않으며, 사용 한도는 그대로 적용됩니다. Claude가 다시 제공하면 자동으로 표시됩니다.',
      brand: 'Claude Tuner',
      cmp_ask_others: 'ChatGPT·Gemini에도 물어보기',
      cmp_ask_others_tip: '같은 질문을 다른 AI에게도 보내 답을 교차 검증해요 (AI 크로스체크)',
      cmp_msg_tip: '이 질문을 ChatGPT·Gemini에도 보내 답을 교차 검증해요 (AI 크로스체크)',
    },
    en: {
      usage_5h: '5h usage',
      pred_label: 'est. at reset',
      extra_label: 'Extra',
      peak: '🔥 PEAK',
      peak_title: '🔥 Peak Hours',
      peak_body_pre: 'Weekdays ',
      peak_body_post: ' · The 5h limit drains faster',
      peak_body_2: '7d limit not affected · Weekends are off-peak',
      settings: 'Settings',
      soon: 'soon',
      no_data: 'Collecting data...',
      no_usage: "Claude isn't providing usage for this account",
      no_usage_free_tip: "Since August 2026, Claude no longer provides usage figures for Free plan accounts — they don't appear in Claude's own settings either. Usage limits still apply. They'll reappear here automatically if Claude restores them.",
      brand: 'Claude Tuner',
      cmp_ask_others: 'Ask ChatGPT & Gemini too',
      cmp_ask_others_tip: 'Send the same question to other AIs and cross-check the answers (AI Cross-Check)',
      cmp_msg_tip: 'Send this question to ChatGPT & Gemini too and cross-check the answers (AI Cross-Check)',
    },
  };

  function t(key) {
    return (I18N[_lang] || I18N.en)[key] || (I18N.en)[key] || key;
  }

  // ── Utility ──
  // The gauges, their colours, countdowns and reset times come from usage-shared.js
  // (buildStripGaugesHtml, #2065 single-sourcing) — the same markup the ChatGPT/Gemini strips draw.
  // Guarded like every core lookup here; the fallback DEGRADES (characters dropped) rather than
  // restating the rule — a restated copy is what drifted in the first place.
  const escapeHtml = (s) => (CORE && CORE.escapeHtml ? CORE.escapeHtml(s) : String(s).replace(/[&<>"]/g, ''));

  function isPeakNow() {
    // Disabled: Anthropic removed peak hour limit reduction (2026-05-07)
    return false;
    // const now = new Date();
    // const day = now.getUTCDay();
    // const hour = now.getUTCHours();
    // return day >= 1 && day <= 5 && hour >= 12 && hour < 18;
  }

  function getPeakLocalRange() {
    const locale = _lang === 'ko' ? 'ko-KR' : 'en-US';
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12));
    const end   = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 18));
    const fmt = d => d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', hour12: true });
    return fmt(start) + '\u2013' + fmt(end);
  }

  // claude.ai's active org: usage-shared.js's one parser (#2054). Guarded like every core lookup —
  // a stale core without it reads as "org not known yet" (null), never a hand-written copy.
  function getActiveOrgId() {
    return CORE && CORE.getClaudeActiveOrgId ? CORE.getClaudeActiveOrgId() : null;
  }

  function isDarkTheme() {
    const html = document.documentElement;
    if (html.classList.contains('dark')) return true;
    if (html.getAttribute('data-theme') === 'dark') return true;
    if (html.getAttribute('data-mode') === 'dark') return true;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  // ── Shadow DOM CSS ──
  const STRIP_CSS = `
:host, .ct-strip { all: initial; }

.ct-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0;
  box-sizing: border-box;
  width: 100%;
  margin: -4px 0 0;
  padding: 0 2px;
  font-size: 11px;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", sans-serif;
  line-height: 1.4;
  user-select: none;
  overflow: visible;
  color: var(--text);
  background: transparent;
  border: none;
  border-radius: 0;
  -webkit-font-smoothing: antialiased;

  --surface: rgba(0, 0, 0, 0.025);
  --border: rgba(0, 0, 0, 0.08);
  --track: #d4d4d4;
  --text: #4a4a49;
  --muted: #7a7a79;
  /* The shared gauges (CORE.STRIP_GAUGE_CSS) read these. */
  --ct-g-muted: var(--muted);
  --ct-g-track: var(--track);
  --ct-g-sep: var(--border);
}

@media (prefers-color-scheme: dark) {
  .ct-strip {
    --surface: rgba(255, 255, 255, 0.035);
    --border: rgba(255, 255, 255, 0.09);
    --track: #404040;
    --text: #b0b0ae;
    --muted: #8a8a88;
  }
}
.ct-strip.theme-dark {
  --surface: rgba(255, 255, 255, 0.035);
  --border: rgba(255, 255, 255, 0.09);
  --track: rgba(255, 255, 255, 0.10);
  --text: #b0b0ae;
  --muted: #8a8a88;
}

* { box-sizing: border-box; }

.ct-logo-link {
  display: flex; align-items: center; flex-shrink: 0;
  margin-right: 6px; text-decoration: none;
}
.ct-logo {
  width: 14px; height: 14px; border-radius: 3px;
  opacity: 0.45; transition: opacity 0.15s;
}
.ct-logo-link:hover .ct-logo { opacity: 0.8; }

.ct-seg {
  display: flex; align-items: center; gap: 4px;
  flex-shrink: 0; font-size: 11px; min-width: 0;
}
.ct-seg-label { white-space: nowrap; color: var(--muted); }
.ct-seg-value { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ct-tip { cursor: help; opacity: 0.7; }

.ct-dot {
  margin: 0 8px; opacity: 0.3; font-size: 8px;
  flex-shrink: 1; min-width: 4px; overflow: hidden;
}

.ct-bar {
  width: 100px; min-width: 40px; height: 4px; border-radius: 2px;
  position: relative; margin-left: 8px; flex-shrink: 1;
  overflow: visible; background: var(--track);
}
.ct-bar-fill {
  height: 100%; border-radius: 2px; transition: width 0.4s ease; min-width: 0;
}
.ct-bar-pred {
  position: absolute; top: 0; height: 100%; opacity: 0.25;
  background-image: repeating-linear-gradient(-45deg, transparent, transparent 2px, currentColor 2px, currentColor 4px);
  transition: left 0.4s ease, width 0.4s ease;
}
.ct-bar-marker {
  position: absolute; top: -2px; width: 2px; height: 8px;
  border-radius: 1px; transition: left 0.4s ease;
}

.ct-grp { display: flex; align-items: center; flex-shrink: 0; }
.ct-extra-bar {
  width: 40px; min-width: 20px; height: 4px; border-radius: 2px;
  position: relative; margin-left: 6px; flex-shrink: 1; background: var(--track);
}
.ct-extra-bar-fill { height: 100%; border-radius: 2px; transition: width 0.4s ease; }

.ct-right {
  display: flex; align-items: center; gap: 8px; margin-left: auto; flex-shrink: 0;
}
.ct-settings {
  display: flex; align-items: center; justify-content: center;
  width: 16px; height: 16px; border: none; background: none;
  cursor: pointer; opacity: 0.3; transition: opacity 0.15s;
  padding: 0; color: var(--muted);
}
.ct-settings:hover { opacity: 0.7; }
.ct-settings svg { width: 12px; height: 12px; }

.ct-peak {
  color: #ef4444; font-weight: 700; font-size: 10px;
  letter-spacing: 0.03em; cursor: default;
}

.ct-cmp-btn {
  display: inline-flex; align-items: center; height: 18px; padding: 0 7px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--surface);
  color: var(--muted); font: inherit; font-size: 10px; font-weight: 600; line-height: 1;
  cursor: pointer; white-space: nowrap; transition: opacity 0.15s, color 0.15s;
}
.ct-cmp-btn:hover:not(:disabled) { color: var(--text); }
.ct-cmp-btn:disabled { opacity: 0.4; cursor: not-allowed; }
/* The prompt picker chip (#2038): the same pill as .ct-cmp-btn beside it — line bookmark + 「프롬프트」. */
.ct-prompt-btn {
  display: inline-flex; align-items: center; gap: 3px; height: 18px; padding: 0 7px; margin-right: 4px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--surface);
  color: var(--muted); font: inherit; font-size: 10px; font-weight: 600; line-height: 1;
  cursor: pointer; white-space: nowrap; transition: color 0.15s;
}
.ct-prompt-btn:hover { color: var(--text); }
.ct-prompt-btn svg { width: 11px; height: 11px; flex-shrink: 0; }
  `;

  // ── Composer detection ──
  const COMPOSER_EDITOR_SELECTOR = 'div[contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"]';
  // Find the inner content area (flex-col with gap) inside the visual input box.
  // This is where the editor and toolbar live — inserting here places the strip
  // right below the toolbar row, inside the visual box.
  function findComposerWrapper() {
    // The first RENDERED editor, not merely the first in the DOM: on the Code surface a hidden
    // composer can precede the live one, and mounting into it left the strip 0×0 and invisible
    // (#3185). A hidden-only page answers null and the 800ms ensureMounted tick retries later.
    const editor = Array.from(document.querySelectorAll(COMPOSER_EDITOR_SELECTOR))
      .find((el) => !el.getClientRects || el.getClientRects().length > 0);
    if (!editor) return null;

    // Find the inner content area (flex-col with gap-*)
    const contentArea = editor.closest('[class*="gap-"]');
    if (contentArea) return contentArea;

    // Fallback: find visual input box
    const bgBox = editor.closest('[class*="bg-bg-"]');
    if (bgBox) {
      const inner = bgBox.querySelector(':scope > [class*="flex-col"]');
      if (inner) return inner;
      return bgBox;
    }

    // Last resort: traverse up before FIELDSET/FORM
    let target = editor;
    let el = editor;
    for (let i = 0; i < 10 && el && el.parentElement; i++) {
      el = el.parentElement;
      if (el.tagName === 'FORM' || el.tagName === 'FIELDSET') return target;
      target = el;
    }
    return target;
  }

  // The shadow root's stylesheet: this strip's own, then the shared 5h · 7d gauge styles
  // (usage-shared.js — one stylesheet for the three sites' strips). A stale core without them leaves
  // the gauges unstyled, never broken.
  function stripStyleText() {
    return STRIP_CSS + ((CORE && CORE.STRIP_GAUGE_CSS) || '');
  }
  // 🔴 A host left by the PREVIOUS build is reused as-is: an update re-injects this file into open
  // tabs (#2672) and mountWidget keeps the existing #ct-input-usage-host — with the old build's
  // stylesheet, which has none of the gauge classes. Every gauge then rendered with no bar and no
  // spacing, 「5시간41%→51%↻57m7일31%…」 (reported with a screenshot, 2026-10-28; reproduced by
  // updating an unpacked build under an open claude.ai tab). So the text is re-asserted per render.
  function syncStripStyle(shadow) {
    const style = shadow && shadow.querySelector('style');
    if (!style) return;
    const want = stripStyleText();
    if (style.textContent !== want) style.textContent = want;
  }

  // ── Shadow DOM build (matches CUT pattern exactly) ──
  function buildShadowRoot() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial; display: block; width: 100%; contain: layout style;';

    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = stripStyleText();
    shadow.appendChild(style);

    const root = document.createElement('div');
    root.className = 'ct-strip' + (isDarkTheme() ? ' theme-dark' : '');
    shadow.appendChild(root);

    return { host, shadow, root };
  }

  function $shadow() {
    const host = document.getElementById(HOST_ID);
    return host ? host.shadowRoot : null;
  }

  // ── Theme sync ──
  function syncTheme() {
    const shadow = $shadow();
    if (!shadow) return;
    const strip = shadow.querySelector('.ct-strip');
    if (!strip) return;
    if (isDarkTheme()) strip.classList.add('theme-dark');
    else strip.classList.remove('theme-dark');
  }

  // ── Mount ──
  function mountWidget() {
    if (document.getElementById(HOST_ID)) return true;

    const wrapper = findComposerWrapper();
    if (!wrapper || !wrapper.parentElement) return false;

    const { host } = buildShadowRoot();
    wrapper.appendChild(host);

    // Render with cached _data only — do NOT refetch on (re)mount.
    // The composer is the highest-churn React subtree on claude.ai, so it
    // remounts constantly; coupling a data request to each remount surfaced
    // every transient org-resolution state and caused the strip to flicker
    // between orgs. Data is fetched on init / timer / refresh signal / org
    // change / visibility instead (see requestUsageData callers).
    renderStrip();
    return true;
  }

  // ── ensureMounted ──
  // Never stop retrying — React may remove our host at any time during
  // reconciliation, and the MutationObserver alone isn't reliable enough
  // on initial page load when React is still hydrating.
  // claude.ai's Code surface (claude.ai/code/*): the strip shows usage ONLY there — gauges, the
  // prediction and the reset countdown that Code's own usage ring lacks (it shows the current % and
  // the reset time on hover). The prompt chip and the cross-check button are kept off: they do not
  // fit a coding-agent composer (2026-12-09 user decision, reverting #3185's full hide). The
  // per-message cross-check rows (syncMessageButtons) are unaffected.
  function isCodeSurface() {
    return /^\/code(\/|$)/.test(location.pathname);
  }

  let _lastCodeSurface = null;
  function ensureMounted() {
    if (!_enabled) return;

    const existing = document.getElementById(HOST_ID);
    // SPA navigation between chat and code can keep our host alive; re-render once on the switch so
    // the chip and the cross-check button follow the surface now, not at the next 30s tick.
    const code = isCodeSurface();
    const switched = _lastCodeSurface !== null && code !== _lastCodeSurface;
    _lastCodeSurface = code;
    if (existing && document.body.contains(existing)) {
      // Only the newest instance re-renders or moves a live host: a superseded one (re-injection
      // after an update) rebuilds the strip markup but may not re-attach the chip/button (_cmpGen
      // gate), so its render would wipe them on the chat surface (Codex R1-B1).
      const current = _cmpGen === globalThis.__ctCmpInputGen;
      // Chat → code SPA navigation keeps the chat composer in the DOM but hidden, with our host still
      // inside it: 0×0 while the visible code composer has none (#3185, reproduced 2026-12-09). Move
      // to the rendered composer. findComposerWrapper only answers a RENDERED one, so a page with no
      // visible composer leaves the host where it is — no remount churn on the 800ms tick.
      if (current && existing.getClientRects().length === 0) {
        const wrapper = findComposerWrapper();
        if (wrapper && !wrapper.contains(existing)) { existing.remove(); mountWidget(); return; }
      }
      if (switched && current) renderStrip();
      return;
    }
    if (existing) existing.remove();

    mountWidget();
  }

  // ── Context-guarded intervals / observers ──
  // After a dev extension reload, the previous IIFE instance stays in the
  // page (window persists across content-script re-injection). Its intervals
  // and MutationObservers keep firing and re-paint the shared shadow host
  // with its frozen _data (chrome.runtime is dead so requestUsageData() bails
  // and never refreshes it), producing the rolling "3% / 2% / 1%" /
  // missing-logo flicker. Tear everything down the moment we observe the
  // runtime is gone — the new instance owns the page from there.
  const _intervals = [];
  const _observers = [];
  let _torndown = false;
  function teardownIfDead() {
    if (_torndown) return true;
    try { if (chrome.runtime?.id) return false; } catch { /* fall through */ }
    _torndown = true;
    _intervals.forEach(clearInterval);
    _observers.forEach(o => { try { o.disconnect(); } catch { /* noop */ } });
    stopCompareFit();
    return true;
  }
  function ctSetInterval(fn, ms) {
    const id = setInterval(() => {
      if (teardownIfDead()) return;
      fn();
    }, ms);
    _intervals.push(id);
    return id;
  }

  // ── MutationObserver (debounced) ──
  // The composer subtree mutates on every keystroke/focus/render, firing this
  // observer in bursts. ensureMounted() only needs to run once per burst, so
  // coalesce calls into a single rAF tick to avoid wasteful work. The 800ms
  // interval below still guarantees remount even if a mutation is missed.
  let _remountScheduled = false;
  const observer = new MutationObserver(() => {
    if (teardownIfDead()) return;
    if (_remountScheduled) return;
    _remountScheduled = true;
    requestAnimationFrame(() => { _remountScheduled = false; ensureMounted(); syncMessageButtons(); });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  _observers.push(observer);

  // Theme observer
  const themeObserver = new MutationObserver(() => { if (!teardownIfDead()) syncTheme(); });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-mode'] });
  _observers.push(themeObserver);
  // #1718: with no host theme attribute, isDarkTheme() falls back to the OS scheme — re-sync the
  // strip when that flips while the tab is open (the attribute observer above never fires for it).
  if (window.matchMedia) {
    const schemeMq = window.matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => { if (!teardownIfDead()) syncTheme(); };
    schemeMq.addEventListener('change', onScheme);
    _observers.push({ disconnect: () => schemeMq.removeEventListener('change', onScheme) });
  }

  // Gear glyph (Feather "settings") for the strip's `.ct-settings` button (HTML string in
  // renderStripInner). Canonical copy = ui/cmp-msg-rows.js GEAR_ICON_PATH (the per-question row's
  // gear draws it from there); the literal below is the #1421 fallback for a load without that
  // shared script, and test/compare-button-guard.mjs asserts the two literals are identical.
  const GEAR_ICON_PATH = (globalThis.__ctCmpMsgRows && globalThis.__ctCmpMsgRows.GEAR_ICON_PATH) || 'M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z';

  // The button may not cost the strip a line (CORE.fitCompareButton): measured on every mount and
  // again whenever the strip's width changes. Guarded for a tab whose usage-shared.js predates
  // these helpers (dynamic re-injection, #1421) — then the button simply behaves as before.
  let _fitStop = null;
  let _fitTarget = null;
  function ensureCompareFit(strip) {
    if (!CORE || !CORE.fitCompareButton) return;
    // A superseded instance's observer keeps firing until it is disconnected; answering null
    // makes its fit a no-op instead of a second hand on the newest instance's button (Codex R1).
    const find = () => (_cmpGen === globalThis.__ctCmpInputGen ? strip.querySelector('.' + CMP_BTN_CLASS) : null);
    CORE.fitCompareButton(strip, find());
    if (_fitTarget === strip) return;
    if (_fitStop) _fitStop();
    _fitTarget = strip;
    _fitStop = CORE.observeCompareFit(strip, find);
  }
  function stopCompareFit() {
    if (_fitStop) _fitStop();
    _fitStop = null;
    _fitTarget = null;
    if (_labelFitStop) _labelFitStop();
    _labelFitStop = null;
    _labelFitTarget = null;
  }
  // The prompt chip's 「프롬프트」 label is the FIRST thing a narrow strip drops (the bookmark stays),
  // measured with the same rule as the compare button (CORE.fitCompareButton never lets an element add a
  // line). Its observer is created before the compare button's, so on a resize the label is judged first
  // and the compare button only goes when the icon-only chip still does not fit (Codex R7).
  let _labelFitStop = null;
  let _labelFitTarget = null;
  /** The optional strip parts (CORE.stripFitParts order: the gauges' optional pieces around the
   *  compare button and the 「프롬프트」 label), each kept only if it adds no line — CORE.fitStripParts. */
  function refitStripButtons(strip) {
    if (!CORE || !CORE.fitCompareButton || _cmpGen !== globalThis.__ctCmpInputGen) return;
    const buttons = [strip.querySelector('.' + CMP_BTN_CLASS), strip.querySelector('.ct-prompt-btn-label')];
    const parts = CORE.stripFitParts ? CORE.stripFitParts(strip, buttons) : buttons;
    if (CORE.fitStripParts) { CORE.fitStripParts(strip, parts); return; }
    // A usage-shared.js older than fitStripParts (#1421): fit the compare button alone, as before.
    const cmp = strip.querySelector('.' + CMP_BTN_CLASS);
    if (cmp) CORE.fitCompareButton(strip, cmp);
  }
  function ensurePromptLabelFit(strip) {
    if (!CORE || !CORE.fitCompareButton) return;
    refitStripButtons(strip);
    if (_labelFitTarget === strip || typeof ResizeObserver !== 'function') return;
    if (_labelFitStop) _labelFitStop();
    _labelFitTarget = strip;
    const ro = new ResizeObserver(() => { try { refitStripButtons(strip); } catch { /* detached */ } });
    ro.observe(strip);
    _labelFitStop = () => ro.disconnect();
  }
  // ── Compare button (#1452, plan docs/plans/multi-ai-compare.md §3.5) ──
  // 「AI 크로스체크」 / "AI Cross-Check" (formerly 「다른 AI에게도 물어보기」 / "Ask other AIs too", renamed 2026-09-17) sits in the strip's right-hand group. Gate = the CDN dark-launch flag
  // (asked ONCE per page load through the service worker: `COMPARE_FLAG` → {on}) AND the
  // `compareEnabled` option (chrome.storage.sync, default on). Click reads the composer's plain text
  // and asks the SW to open compare.html — the SW owns the tab, and any optional-host permission
  // prompt happens on that page under a user gesture (AC16: no `permissions.request` here).
  //
  // 🔴 No usage-shared core dependency in this block (#1421): plain DOM + chrome.runtime only, so the button
  // survives a stale/absent usage-shared.js exactly like the rest of this strip.
  const CMP_PROVIDER = 'claude';
  const CMP_BTN_CLASS = 'ct-cmp-btn';
  // Generation token for the document-level input listener: this strip has no instance guard of
  // its own (teardownIfDead only fires once the runtime is gone), so a re-injection into a LIVE
  // page would stack a second listener. The older one sees the bumped token and unhooks itself
  // (Codex #12).
  const _cmpGen = (globalThis.__ctCmpInputGen = (globalThis.__ctCmpInputGen || 0) + 1);
  let _cmpFlag = null;        // null = not asked yet; true/false = SW answer (cached per page load)
  let _cmpFlagPending = false;
  let _cmpEnabled = true;     // compareEnabled option
  // compareMsgButtonEnabled option (default on): gates ONLY the per-question rows under the
  // bubbles (syncMessageButtons), never the strip button — off leaves the composer button alone.
  let _cmpMsgEnabled = true;

  const cmpAllowed = () => _cmpFlag === true && _cmpEnabled;

  function ensureCompareFlag() {
    if (_cmpFlag !== null || _cmpFlagPending || !_cmpEnabled) return;
    _cmpFlagPending = true;
    try {
      chrome.runtime.sendMessage({ type: 'COMPARE_FLAG' }, (res) => {
        _cmpFlagPending = false;
        // A runtime error (no handler in an older SW) or a non-`on` answer both mean "no button".
        // `cta`, not `on`: the page may be live (flags.json.compare) while the button stays hidden
        // (flags.json.compare_cta — 2026-09-18 launch order: site entry first).
        _cmpFlag = !chrome.runtime.lastError && !!(res && res.cta === true);
        // Re-render on BOTH answers: a previous instance may have left its button in the shared
        // strip, and only a render with the fresh answer removes it (Codex #13).
        renderStrip();
      });
    } catch { _cmpFlagPending = false; _cmpFlag = false; }
  }

  /** Plain text of the claude.ai composer (ProseMirror contenteditable); '' when empty/absent. */
  function readComposerText() {
    const editor = document.querySelector(COMPOSER_EDITOR_SELECTOR);
    if (!editor) return '';
    return String(editor.innerText || editor.textContent || '').trim();
  }

  function mountCompareButton(strip) {
    // A superseded instance keeps rendering from its own timers while the runtime is alive; it must
    // neither add nor remove the button — the newest instance owns it (Codex 2R #26).
    if (_cmpGen !== globalThis.__ctCmpInputGen) return;
    const existing = strip.querySelector('.' + CMP_BTN_CLASS);
    if (!cmpAllowed() || isCodeSurface()) { if (existing) existing.remove(); return; }
    if (existing) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = CMP_BTN_CLASS;
    btn.textContent = t('cmp_ask_others');
    btn.title = t('cmp_ask_others_tip');
    // Always enabled (2026-09-21, user decision): an empty composer opens the compare page with an
    // empty question box instead of greying the button out — the page is a valid entry point on its own.
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const q = readComposerText();
      try { chrome.runtime.sendMessage({ type: 'OPEN_COMPARE', src: CMP_PROVIDER, q, placement: 'composer' }); } catch { /* context dead */ }
    });
    (strip.querySelector('.ct-right') || strip).appendChild(btn);
    ensureCompareFit(strip);
  }


  // Per-question rows (2026-09-21, user request): the same label under every user message
  // bubble, carrying THAT question (placement:'message'), plus a gear that opens the options page
  // at the cross-check card. The row/gear/ownership/relabel logic is the SHARED classic script
  // ui/cmp-msg-rows.js (also used by chatgpt-input.js); this block only says what is claude-
  // specific: the bubble, where its row goes, how a row finds its bubble again.
  //
  // 🔴 SOFT dependency (#1421): ui/cmp-msg-rows.js is listed before this file in the manifest, but
  // a stale dynamic injection (background.js re-inject on update) can run this file without it.
  // Then `__ctCmpMsgRows` is undefined and the rows are silently off — never a throw, and the strip
  // (with its own compare button) is untouched.
  const CMP_MSG_SELECTOR = '[data-testid="user-message"]';
  // The bubble sits INSIDE claude.ai's message card (live tree verified 2026-09-21):
  //   div.rounded-card > div > div.cds-user-message-body > div[data-testid="user-message"] > p
  // A row placed right after the bubble lands inside the card, i.e. inside the speech bubble the
  // user sees; it has to go after the CARD to render under it. When that class is gone (it is a
  // Tailwind token) the bubble itself is the anchor: the button still works, it merely renders
  // inside the bubble again.
  const CMP_MSG_CARD_SELECTOR = '.rounded-card';

  /** Plain text of one user bubble; '' when empty. The bubble holds only the `p` (attachments,
   *  "edited" marks and the action row live outside it — verified 2026-09-21); our own row is a
   *  sibling of the card, never inside the bubble. */
  function readMessageText(bubble) {
    return String(bubble.innerText || bubble.textContent || '').trim();
  }

  /** The element our row is inserted after: the bubble's card, or the bubble when there is none. */
  function anchorOfBubble(bubble) {
    return bubble.closest(CMP_MSG_CARD_SELECTOR) || bubble;
  }

  /** The bubble behind an anchor (a row's previous sibling): the anchor itself when it is the
   *  bubble, the bubble inside it when it is the card; null when it is neither. */
  function bubbleOfAnchor(el) {
    if (!el) return null;
    return el.matches(CMP_MSG_SELECTOR) ? el : el.querySelector(CMP_MSG_SELECTOR);
  }

  // Prompt picker (#2038 in-page, docs/plans/prompt-inpage.md): a bookmark chip in the strip + a bookmark-save on each sent
  // message. ui/prompt-picker.js is a SOFT dependency like the rows above (#1421) — absent, both
  // simply do not appear.
  const PROMPT_BTN_CLASS = 'ct-prompt-btn';
  const _picker = globalThis.__ctPromptPicker ? globalThis.__ctPromptPicker.create({
    document, chrome, site: CMP_PROVIDER,
    getEditor: () => document.querySelector(COMPOSER_EDITOR_SELECTOR),
    // The whole input box (editor + toolbar + our strip): the popover opens above it, never over the text.
    anchor: () => findComposerWrapper() || document.getElementById(HOST_ID),
    lang: () => _lang,
    isDark: isDarkTheme,
    // The options page's 「입력창 프롬프트 버튼」 changed: chip and message bookmarks follow (renderStrip re-syncs rows).
    onEnabledChange: () => { if (_cmpGen === globalThis.__ctCmpInputGen) renderStrip(); },
  }) : null;

  function mountPromptButton(strip) {
    if (_cmpGen !== globalThis.__ctCmpInputGen) return;
    const chip = strip.querySelector('.' + PROMPT_BTN_CLASS);
    if (isCodeSurface() || (_picker && !_picker.enabled())) { if (chip) chip.remove(); return; }   // renderStrip re-fits after this
    if (!_picker || chip) return;
    const right = strip.querySelector('.ct-right') || strip;
    right.insertBefore(_picker.button(PROMPT_BTN_CLASS), right.firstChild);
    ensurePromptLabelFit(strip);
  }

  const _msgRows = globalThis.__ctCmpMsgRows ? globalThis.__ctCmpMsgRows.create({
    document, chrome, provider: CMP_PROVIDER,
    bubbleSelector: CMP_MSG_SELECTOR,
    decorate: _picker ? (row, ownerOf) => { row.appendChild(_picker.starButton('ct-cmp-msg-star', ownerOf)); } : null,
    decorateAllowed: () => !_picker || _picker.enabled(),
    anchorOf: (bubble) => { const card = anchorOfBubble(bubble); return card.parentNode ? { parent: card.parentNode, before: card.nextSibling } : null; },
    rowOwnerOf: (row) => bubbleOfAnchor(row.previousElementSibling),
    readText: readMessageText,
    t,
    gen: () => _cmpGen,
    isCurrent: () => _cmpGen === globalThis.__ctCmpInputGen,
    // compareMsgButtonEnabled gates ONLY these rows (the strip button stays on cmpAllowed alone).
    allowed: () => cmpAllowed() && _cmpMsgEnabled,
    gearIconPath: GEAR_ICON_PATH,
  }) : null;

  // Driven by the page-wide MutationObserver tick (new messages arrive as DOM mutations) and by
  // renderStrip (flag / option / language changes), never by a timer of its own.
  function syncMessageButtons() {
    if (_msgRows) _msgRows.sync();
  }

  // ── Render ──
  // Every branch of renderStripInner replaces the strip's markup, so the compare button is
  // (re)attached here, after it, rather than inside each branch.
  function renderStrip() {
    syncStripStyle($shadow());
    renderStripInner();
    const shadow = $shadow();
    const strip = shadow && shadow.querySelector('.ct-strip');
    // ensurePromptLabelFit refits now AND keeps a resize observer on the strip — needed even with no
    // chip or button, because the gauge parts are fitted by the same pass.
    if (strip) { mountPromptButton(strip); mountCompareButton(strip); ensurePromptLabelFit(strip); if (CORE && CORE.wirePhoneIcon) CORE.wirePhoneIcon(strip, 'claude', renderStrip); }
    syncMessageButtons();
  }

  function renderStripInner() {
    const shadow = $shadow();
    if (!shadow) return;
    const strip = shadow.querySelector('.ct-strip');
    if (!strip) return;

    // 🔴 "수집 중" IS A CLAIM, and it is false when the provider has answered and withheld. The two
    // cases looked identical here (both arrive as h5 == null), so a Free-plan user was told their
    // usage was being collected, forever (inquiry #198).
    // The empty `.ct-right` in the two text-only branches is where mountCompareButton puts the
    // button (it targets `.ct-right`, falling back to the strip). Without it the button landed
    // directly after the sentence with no gap — "…제공하지 않습니다ChatGPT·Gemini에도 물어보기" —
    // while every other state has it in the right-hand group, at the far edge.
    if (_data && _data.noUsage) {
      let iconUrl2 = '';
      try { iconUrl2 = chrome.runtime.getURL('icons/icon16.png'); } catch { /* ignore */ }
      // ⓘ = the dated Free-plan explanation; `noUsageFree` is decided by the SW (bg/sidebar-usage.js).
      // CORE.escapeHtml escapes quotes too, so the tip is safe inside the attributes below.
      const tip = _data.noUsageFree ? escapeHtml(t('no_usage_free_tip')) : '';
      strip.innerHTML = `
        ${iconUrl2 ? `<a href="https://claudetuner.com/dashboard/?utm_source=input" target="_blank" class="ct-logo-link"><img src="${iconUrl2}" class="ct-logo" alt="CT"></a>` : ''}
        <div class="ct-seg">
          <span class="ct-seg-value">${escapeHtml(t('no_usage'))}</span>${tip ? `<span class="ct-tip" title="${tip}" aria-label="${tip}" tabindex="0">ⓘ</span>` : ''}
        </div>
        <div class="ct-right"></div>
      `;
      return;
    }

    if (!_data || (_data.h5 == null && _data.d7 == null)) {
      let iconUrl = '';
      try { iconUrl = chrome.runtime.getURL('icons/icon16.png'); } catch { /* ignore */ }
      strip.innerHTML = `
        ${iconUrl ? `<a href="https://claudetuner.com/dashboard/?utm_source=input" target="_blank" class="ct-logo-link"><img src="${iconUrl}" class="ct-logo" alt="CT"></a>` : ''}
        <div class="ct-seg">
          <span class="ct-seg-label">${escapeHtml(t('brand'))}</span>
          <span class="ct-seg-value">${escapeHtml(t('no_data'))}</span>
        </div>
        <div class="ct-right"></div>
      `;
      return;
    }

    let iconUrl = '';
    try { iconUrl = chrome.runtime.getURL('icons/icon16.png'); } catch { /* ignore */ }

    let html = '';
    if (iconUrl) html += `<a href="https://claudetuner.com/dashboard/?utm_source=input" target="_blank" class="ct-logo-link"><img src="${iconUrl}" class="ct-logo" alt="CT"></a>`;

    // The 5h · 7d gauges — one markup for all three sites' strips (usage-shared.js
    // buildStripGaugesHtml). A stale core without it falls back to the bare percentages.
    if (CORE && CORE.buildStripGaugesHtml) html += CORE.buildStripGaugesHtml(_data, _lang);
    else html += `<div class="ct-seg"><span class="ct-seg-value">${[_data.h5, _data.d7].filter((v) => v != null).map((v) => Math.round(v) + '%').join(' · ')}</span></div>`;

    if (extraGaugeDrawn(_data)) {
      const uc = _data.eu || 0, lc = _data.el || 0;
      const ep = lc > 0 ? Math.min((uc / lc) * 100, 100) : 0;
      const ec = ep >= 80 ? '#ef4444' : '#f59e0b';
      // #1716: label + bar are one flex item, so a narrow strip wraps them together instead of
      // dropping the bar alone onto the next line, away from its label.
      html += `<span class="ct-dot">\u00b7</span><div class="ct-grp"><div class="ct-seg"><span class="ct-seg-label">${escapeHtml(t('extra_label'))}</span><span class="ct-seg-value" style="${ep >= 80 ? 'color:#ef4444' : 'opacity:0.7'}">$${(uc / 100).toFixed(2)}/$${(lc / 100).toFixed(0)}</span></div>`;
      html += `<div class="ct-extra-bar"><div class="ct-extra-bar-fill" style="width:${ep}%;background:${ec}"></div></div></div>`;
    }

    html += `<div class="ct-right">`;
    if (isPeakNow()) {
      const range = getPeakLocalRange();
      const peakTip = t('peak_body_pre') + range + t('peak_body_post') + '\n' + t('peak_body_2');
      html += `<span class="ct-peak" title="${escapeHtml(peakTip)}">${t('peak')}</span>`;
    }
    html += `<button class="ct-settings" title="${escapeHtml(t('settings'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="${GEAR_ICON_PATH}"/></svg></button>`;
    if (CORE && CORE.buildPhoneIconHtml) html += CORE.buildPhoneIconHtml('claude', _lang); // #4506
    html += `</div>`;

    strip.innerHTML = html;

    const settingsBtn = strip.querySelector('.ct-settings');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        try { chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS', hash: 'page-usage' }); } catch { /* noop */ }
      });
    }
  }

  // ── Data communication ──
  let _dataRetryTimer = null;
  let _reqSeq = 0; // sequence number to discard stale responses from concurrent calls
  let _lastGoodOrgId = null; // last non-null active org id, reused when cookie read is transiently empty

  function requestUsageData() {
    try {
      if (!chrome.runtime?.id) return;
    } catch { return; } // extension context truly dead — nothing to do

    const onFail = () => {
      // Only retry when no data at all (initial load)
      if (_data || _dataRetryTimer) return;
      let retries = 0;
      _dataRetryTimer = setInterval(() => {
        if (++retries > 10 || _data) { clearInterval(_dataRetryTimer); _dataRetryTimer = null; return; }
        requestUsageData();
      }, 2000);
    };

    // Reuse the last known-good org id when the cookie is transiently empty
    // (SPA navigation / early load). Sending orgId:null makes the background
    // fall back to the primary org, which can differ from the active one and
    // shows the wrong org's numbers. If we have never seen a good id, keep
    // whatever data is on screen — but schedule a bounded retry so a session
    // where the cookie is briefly unreadable at init still eventually loads.
    const orgId = getActiveOrgId() || _lastGoodOrgId;
    if (!orgId) { onFail(); return; }
    _lastGoodOrgId = orgId;
    // Keep org-change detection in sync so an init fetch doesn't trigger a
    // redundant re-fetch on the next checkOrgChange() tick.
    _lastOrgId = orgId;
    const seq = ++_reqSeq;
    try {
      chrome.runtime.sendMessage({ type: 'GET_SIDEBAR_USAGE', orgId }, (res) => {
        if (seq !== _reqSeq) return; // stale response from an older concurrent call — discard
        if (chrome.runtime.lastError) { onFail(); return; }
        if (!res) { onFail(); return; } // keep previous _data if available
        // Skip re-render if data hasn't changed (prevents flicker from non-Claude merges)
        // `noUsage` decides WHICH message this strip draws, so a change in it alone must not be
        // filtered out as "no change" — the same reason the spans are compared (#1394).
        if (_data && _data.h5 === res.h5 && _data.d7 === res.d7 && _data.r5 === res.r5 &&
            _data.r7 === res.r7 && _data.pred5h === res.pred5h && _data.pred7d === res.pred7d &&
            _data.w5s === res.w5s && _data.w7s === res.w7s && _data.hit5h === res.hit5h && _data.hit7d === res.hit7d &&
            _data.noUsage === res.noUsage && _data.noUsageFree === res.noUsageFree &&
            _data.eu === res.eu && _data.plan === res.plan) return;
        _data = res;
        renderStrip();
        if (_dataRetryTimer) { clearInterval(_dataRetryTimer); _dataRetryTimer = null; }
      });
    } catch { /* context dead */ }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'SIDEBAR_USAGE_REFRESH') requestUsageData();
  });

  // ── Org change detection ──
  let _lastOrgId = getActiveOrgId();
  function checkOrgChange() {
    const cur = getActiveOrgId();
    if (cur && cur !== _lastOrgId) { _lastOrgId = cur; requestUsageData(); }
  }

  // ── URL change detection (Claude.ai SPA) ──
  let lastUrl = location.href;
  ctSetInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      ensureMounted();
    }
  }, 1000);

  // ── Init ──
  function detectLang() {
    return (navigator.language || 'en').slice(0, 2).toLowerCase() === 'ko' ? 'ko' : 'en';
  }

  // Permanent mount check — React may remove our host at any time
  ctSetInterval(ensureMounted, 800);

  try {
    chrome.storage.sync.get({ lang: 'auto', inputUsageEnabled: true, compareEnabled: true, compareMsgButtonEnabled: true }, (cfg) => {
      _lang = cfg.lang === 'auto' ? detectLang() : cfg.lang;
      _enabled = cfg.inputUsageEnabled !== false;
      _cmpEnabled = cfg.compareEnabled !== false;
      _cmpMsgEnabled = cfg.compareMsgButtonEnabled !== false;
      if (_enabled) { ensureMounted(); requestUsageData(); }
      // The flag is asked regardless of the usage strip: the per-question rows (syncMessageButtons)
      // do not live in the strip, so a user who switched the strip off still gets them when the
      // cross-check options are on (1.32.1 batch review: rows were missing on fresh loads with
      // inputUsageEnabled:false and could not be brought back by toggling the row option).
      ensureCompareFlag();
    });
  } catch {
    // Storage read failed (extension context dead) — stay disabled
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      if (changes.inputUsageEnabled) {
        _enabled = changes.inputUsageEnabled.newValue !== false;
        // The rows are independent of the strip: they stay when it goes and need no re-ask when
        // it comes back (the flag is per page load, see the initial read above).
        if (!_enabled) { const el = document.getElementById(HOST_ID); if (el) el.remove(); stopCompareFit(); }
        else { ensureMounted(); requestUsageData(); }
      }
      if (changes.compareEnabled) {
        _cmpEnabled = changes.compareEnabled.newValue !== false;
        ensureCompareFlag();
        renderStrip();
      }
      if (changes.compareMsgButtonEnabled) {
        // Only the per-question rows follow this one; the strip is untouched (syncMessageButtons
        // removes or rebuilds the rows on its own).
        _cmpMsgEnabled = changes.compareMsgButtonEnabled.newValue !== false;
        syncMessageButtons();
      }
      if (changes.lang) {
        _lang = changes.lang.newValue === 'auto' ? detectLang() : changes.lang.newValue;
        renderStrip();
      }
    });
  } catch { /* context dead */ }

  // Periodic refresh (countdown timer + data)
  ctSetInterval(() => { try { renderStrip(); checkOrgChange(); } catch { /* noop */ } }, 30000);
  ctSetInterval(requestUsageData, 60000);

  // Visibility change → refresh
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestUsageData();
  });

  // ensureMounted() is called from the storage callback above —
  // do not call it here to avoid mounting before settings are read.
})();
