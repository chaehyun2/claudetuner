// Claude Tuner — Sidebar Usage Panel
// Injects a compact usage display into Claude.ai's left sidebar.
// Uses Claude.ai's Tailwind CSS classes for automatic dark/light mode.

(() => {
  'use strict';

  const CT_PANEL_ID = 'ct-sidebar-usage';
  const SITE_URL = 'https://claudetuner.com';
  const MOUNT_INTERVAL_MS = 1000;
  const COUNTDOWN_INTERVAL_MS = 1000;
  const NOTICE_BASE = 'https://notice.claudetuner.com/';
  const CORE = globalThis.__ctUsageCore;

  // Zombie-instance guard (shared implementation — see usage-shared.js). Each
  // (re)injection claims a new generation token; the superseded instance tears
  // itself down instead of leaving its intervals firing (duplicate ad
  // fetch/rotation and doubled impression counts). CORE is a soft dependency
  // everywhere else in this file (the usage panel still works without it, just
  // without notices/ads), so keep it soft here too rather than blanking the panel.

  // 🔴 GUARDED, LIKE EVERY OTHER CORE LOOKUP IN THIS FILE. A content script can end up running
  // against a STALE core — an update that replaced this file but left an older usage-shared.js in
  // the isolated world (see fetchNotices() and buildResetCellInner below for the same shape). An
  // unguarded `CORE.extraGaugeDrawn(...)` would throw INSIDE the render and blank the whole panel,
  // which is far worse than the missing-notice bug this predicate was extracted to fix.
  //
  // 🪤 The fallback is `false`, not a hand-written copy of the rule. Restating it here would put a
  // fourth copy back into circulation — the exact thing that produced #1405 ② and #1410 ②. A stale
  // core therefore drops the spend bar (one degraded feature among several it already loses) rather
  // than risking a copy that drifts. Codex flagged the unguarded call as a deploy blocker.
  const extraGaugeDrawn = (d) => !!(CORE && CORE.extraGaugeDrawn && CORE.extraGaugeDrawn(d));

  // 🔴 SAME GUARD, AND THIS ONE WAS LIVE. `CORE.windowLabel` was added on 2026-09-10 (#1394) and
  // called UNGUARDED twice in render() — the main gauge path, the first thing the panel draws. A
  // content script running against a core that predates #1394 threw `CORE.windowLabel is not a
  // function` inside render and produced a BLANK PANEL, which is exactly the outcome the comment
  // above says is "far worse than the missing-notice bug". It shipped in v1.29.71 and reproduces
  // in test/panel-render-execution-guard.mjs section [5].
  //
  // 🪤 The fallback is the caller's own `fallbackText` — the SAME value already passed as
  // windowLabel's third argument — so there is no second copy of the span rule here. A stale core
  // shows `Session` / `Weekly` instead of a span-derived label, which is what windowLabel itself
  // returns when the provider reports no span.
  // 🔴 THE AD PATH IS CHECKED AS A SET (#1422) — the five ad methods plus this placement — and that
  // check now lives with the ad code in usage-shared.js (fetchSidebarAds / renderSidebarAds, #2065),
  // shared by all three sidebars. A core too old to have those helpers serves no ads this round.

  const windowLabel = (seconds, fallbackText) => ((CORE && CORE.windowLabel)
    ? CORE.windowLabel(seconds, _lang, fallbackText)
    : fallbackText);

  const _guard = CORE && CORE.createInstanceGuard
    ? CORE.createInstanceGuard('__ctSbSidebarGen', releaseInstance)
    : null;
  const isCurrent = () => (_guard ? _guard.isCurrent() : isContextValid());
  const ctSetInterval = (fn, ms) => (_guard ? _guard.setInterval(fn, ms) : setInterval(fn, ms));
  function teardown() { if (_guard) _guard.teardown(); }

  // ── State ──
  let _enabled = null;    // null until storage read; controlled by options
  let _mounted = false;
  let _data = null;       // { plan, h5, d7, r5, r7, eu, el, euEnabled, pred5h, pred7d }
  let _lang = 'en';
  let _countdownTimer = null;
  let _notices = [];      // active announcements from server
  let _lastSeenId = null; // last seen notice ID (persisted)
  let _ads = [];          // selected in-house ad banners for this placement
  let _offerClosed = null; // endMs of the "usage counts half" offer closed with its x, so a later offer shows again
  let _offerDrawn = '';    // what was drawn, so the refresh after the offer ends redraws even with equal numbers
  let _offerRead = false;  // storage answered: before that the line is not drawn, so a closed one never flashes
  let _nudge = null;      // providers named by the ChatGPT/Gemini access card holding the ad slot (#3570)
  let _nudgePickPending = false; // a pre-mount round skipped the card's pick: the mount asks it once (#3601)
  let _login = null;      // { email } of the sign-in card for a blocked install holding the ad slot (#3751)

  // ── i18n (minimal, sidebar only) ──
  const I18N = {
    ko: {
      session: '세션 (5h)',
      weekly: '주간',
      extra: '추가 사용량',
      peak: 'PEAK',
      no_data: '데이터 수집 중...',
      no_usage: 'Claude가 이 계정의 사용량을 제공하지 않습니다',
      // WORD-FOR-WORD the popup's usage_withheld_free_tip (i18n.js) — test/usage-withheld-notice-guard.mjs compares them.
      no_usage_free_tip: '2026년 8월 22일부터 Claude가 무료 플랜 계정에 사용량 수치를 제공하지 않습니다. Claude 설정 화면에서도 표시되지 않으며, 사용 한도는 그대로 적용됩니다. Claude가 다시 제공하면 자동으로 표시됩니다.',
      // 🪤 `no_usage`와 다른 말이다. 저건 「Claude가 안 준다」는 주장이고, 이건 「우리가 못 그렸다」다.
      // stale 코어에서 지출 막대를 접으면 Claude는 데이터를 준 것이므로 no_usage는 거짓이 된다
      // (문의 #198이 바로 그 형태였다). 새로고침은 콘텐트 스크립트를 다시 주입해 stale 코어를 고친다.
      cant_show: '사용량을 표시하지 못했습니다. 페이지를 새로고침해 주세요',
      soon: '곧 리셋',
      pred_tip: '리셋 시 예상 사용률',
      dashboard: '대시보드 열기',
      settings: '설정',
      tip_5h: '최근 5시간 사용량.\n리셋 후 초기화됩니다.',
      tip_7d: '7일 주간 사용량.\n리셋 주기가 더 깁니다.',
      tip_pred: '현재 속도 기준,\n리셋 시점 예상 사용률.',
      tip_extra: '기본 한도 초과 시\n추가 과금되는 사용량.',
      tip_peak: '피크 시간대 (평일 12-18 UTC).\n5h 한도가 빠르게 소진됩니다.',
      tip_plan: '현재 활성 플랜.',
      tip_brand: 'Claude Tuner',
      notices: '공지사항',
      nudge_tag: 'Claude Tuner 안내',
      nudge_text: '{0} 사용량도 Claude와 함께 보세요. 사이트 접근 권한을 허용하면 팝업과 대시보드에 같이 나와요.',
      nudge_allow: '권한 허용',
      nudge_not_using: '안 써요',
      nudge_close: '닫기',
      nudge_and: '·',
      login_text: '사용 기록이 서버에 저장되지 않고 있어요. 한 번만 로그인하면 대시보드에 다시 쌓여요.',
      login_text_new: '지금 사용량은 이 브라우저에서만 보여요. 로그인하면 그때부터 기록이 대시보드에 쌓이고 다른 기기에서도 볼 수 있어요.',
      login_as: '{0}(으)로 계속하기',
      login_google: 'Google로 로그인',
      login_later: '나중에',
      login_busy: '로그인 중…',
    },
    en: {
      session: 'Session (5h)',
      weekly: 'Weekly',
      extra: 'Extra Usage',
      peak: 'PEAK',
      no_data: 'Collecting data...',
      no_usage: "Claude isn't providing usage for this account",
      no_usage_free_tip: "Since August 2026, Claude no longer provides usage figures for Free plan accounts — they don't appear in Claude's own settings either. Usage limits still apply. They'll reappear here automatically if Claude restores them.",
      cant_show: "Couldn't display usage. Try refreshing the page",
      soon: 'Resetting soon',
      pred_tip: 'Estimated usage at reset',
      dashboard: 'Open dashboard',
      settings: 'Settings',
      tip_5h: 'Usage in the last 5-hour window.\nResets periodically.',
      tip_7d: 'Usage in the 7-day window.\nLonger reset cycle.',
      tip_pred: 'Estimated usage at reset\nbased on current pace.',
      tip_extra: 'Additional usage billed beyond\nyour plan\'s included limit.',
      tip_peak: 'Peak hours (weekdays 12-18 UTC).\n5h limit drains faster.',
      tip_plan: 'Your current active plan.',
      tip_brand: 'Claude Tuner',
      notices: 'Notices',
      nudge_tag: 'From Claude Tuner',
      nudge_text: 'Track your {0} usage here too. Allow site access and it shows up in the popup and dashboard alongside Claude.',
      nudge_allow: 'Allow access',
      nudge_not_using: "I don't use it",
      nudge_close: 'Close',
      nudge_and: ' and ',
      login_text: "Your usage isn't being saved to your account. Sign in once and your dashboard fills up again.",
      login_text_new: 'Right now your usage shows only in this browser. Sign in and, from then on, its history builds up on your dashboard and you can see it on your other devices.',
      login_as: 'Continue as {0}',
      login_google: 'Sign in with Google',
      login_later: 'Later',
      login_busy: 'Signing in…',
    },
  };

  function t(key) {
    return (I18N[_lang] || I18N.en)[key] || (I18N.en)[key] || key;
  }

  // ── Utility ──
  // Gauge colour and escaping come from usage-shared.js (#2065), guarded like every core lookup in
  // this file; the fallbacks degrade (no colour, characters dropped) instead of restating the rules.
  const gaugeColor = (util) => (CORE && CORE.gaugeColor ? CORE.gaugeColor(util) : '');
  const escapeHtml = (s) => (CORE && CORE.escapeHtml ? CORE.escapeHtml(s) : String(s).replace(/[&<>"]/g, ''));

  // Countdown / absolute-reset formatting is single-sourced in usage-shared.js
  // (CORE.formatCountdown / CORE.formatResetAbsolute) — the same helpers the
  // ChatGPT and Gemini sidebars use. Claude no longer keeps private copies.

  function isPeakNow() {
    // Disabled: Anthropic removed peak hour limit reduction (2026-05-07)
    return false;
    // const now = new Date();
    // const day = now.getUTCDay();
    // const hour = now.getUTCHours();
    // return day >= 1 && day <= 5 && hour >= 12 && hour < 18;
  }

  // ── Tooltip ──
  let _tooltipEl = null;

  function ensureTooltip() {
    if (_tooltipEl && document.body.contains(_tooltipEl)) return _tooltipEl;
    _tooltipEl = document.createElement('div');
    _tooltipEl.className = 'ct-sb-tooltip bg-bg-300 text-text-100';
    _tooltipEl.id = 'ct-sb-tooltip';
    document.body.appendChild(_tooltipEl);
    return _tooltipEl;
  }

  function showTooltip(target, tipKeyOrText, raw) {
    const tip = ensureTooltip();
    const text = raw ? tipKeyOrText : t(tipKeyOrText);
    tip.innerHTML = text + `<span class="ct-sb-tip-brand">${t('tip_brand')}</span>`;
    // Position below the target element
    const rect = target.getBoundingClientRect();
    tip.style.left = `${rect.left}px`;
    tip.style.top = `${rect.bottom + 6}px`;
    tip.classList.add('visible');
  }

  function hideTooltip() {
    if (_tooltipEl) _tooltipEl.classList.remove('visible');
  }

  function attachTip(el, tipKey, stopProp, raw) {
    el.addEventListener('mouseenter', (e) => {
      if (stopProp) e.stopPropagation();
      showTooltip(el, typeof tipKey === 'function' ? tipKey() : tipKey, raw);
    });
    el.addEventListener('mouseleave', hideTooltip);
  }

  // ── Announcements ──
  async function fetchNotices() {
    // Defensive: notices depend on the shared core. If it's missing (e.g. a stale
    // cached sidebar-usage.js after an update where usage-shared.js wasn't
    // injected), skip notices entirely — the rest of the sidebar still works.
    if (!isCurrent() || !CORE || !CORE.fetchAnnouncements) return;
    try {
      // Shared fetch/filter (drops promos, applies min_version + lang). Throws on
      // transient error → keep last-known notices.
      const fresh = await CORE.fetchAnnouncements(_lang, chrome.runtime.getManifest().version);
      if (!isCurrent()) return; // superseded mid-flight — don't mutate shared DOM
      _notices = fresh;
      updateBellBadge();
      renderInlineNotice();
    } catch (e) { /* silent — keep last-known notices */ }
  }

  // Bell badge, notice strip and ad banner: one copy in usage-shared.js shared by the three
  // sidebars (#2065) — this file passes only its prefix, theme classes, utm_source and placement.
  // Guarded like every core lookup: a core without them shows no badge / notice / ad this round.
  function updateBellBadge() {
    if (!CORE || !CORE.renderBellBadge) return;
    CORE.renderBellBadge(document.getElementById('ct-sb-bell-badge'), _notices, _lastSeenId);
    syncFold(); // the folded header's new-notice dot reads the same unseen count
  }

  // Header fold toggle (shared with the ChatGPT/Gemini sidebars, CORE.renderSidebarFold).
  function syncFold() {
    if (!CORE || !CORE.renderSidebarFold) return;
    const panel = document.getElementById(CT_PANEL_ID);
    if (!panel) return;
    CORE.renderSidebarFold(panel, panel.querySelector('.ct-sb-header'), {
      site: 'claude', prefix: 'ct-sb', data: _data, lang: _lang,
      unseen: CORE.getUnseenCount ? CORE.getUnseenCount(_notices, _lastSeenId) : 0, onToggle: syncFold,
    });
  }

  function renderInlineNotice() {
    if (!CORE || !CORE.renderSidebarNotice) return;
    CORE.renderSidebarNotice(document.getElementById('ct-sb-notice'), {
      getNotices: () => _notices, lang: _lang, prefix: 'ct-sb', textClass: 'text-text-300', closeClass: 'text-text-500',
      utm: 'sidebar', isCurrent, rerender: renderInlineNotice,
    });
  }

  // ── In-house ad banner (design §2.2/§3.2/§4) ──
  // The round — readiness set, Premium gate (fail-open), selection for this placement — is
  // CORE.fetchSidebarAds; null = leave the slot as it is, [] = Premium (slot cleared).
  const AD_PLACEMENT = 'CLAUDE_SIDEBAR';
  // Each round owns the slot only while it is the latest: a slow answer from an earlier round
  // (e.g. ads picked before the account went Premium) must not refill _ads under a later one.
  let _adRound = 0;
  async function fetchAds() {
    if (!isCurrent()) return; // superseded instance — don't fetch or rotate
    // Panel switched off = no round: the rotation timer keeps ticking, and a `pick` would spend the
    // access card's one showing of the day, with its GA impression, on a card nobody sees (#3574/#3584).
    if (_enabled !== true) return;
    const round = ++_adRound;
    // The sign-in card for a blocked install (#3751) comes first — ahead of the access card and the
    // Premium gate. Asked before the mount too: unlike the access card, a pick spends nothing but a
    // once-a-day GA count, and the mount draws what it decided (syncBanners).
    // Only a tab the person can see spends a card round (Codex rotate R1-B2): hidden tabs keep rotating, and
    // their picks would use up the day's rounds and the silent-days count on cards nobody saw. No pick = no
    // answer, so a card already up stays (below) and a hidden tab without one goes on to the ads.
    const login = document.visibilityState === 'visible' ? await askSidebarLogin('pick') : null;
    if (!isCurrent()) return;
    // A "show" is taken even from an overtaken round (Codex R1-B5): the card outranks everything
    // a later round could put in the slot, and an earlier round's access-card answer bumping
    // _adRound must not throw it away. Re-asked at once: state that changed while this pick was in
    // flight (sync paused, signed in) fired no listener, as no card was up yet (R1-B4).
    if (login && login.ok === true && login.show) {
      // A sign-in click is being answered on the card that is up: leave it alone — redrawing would drop its
      // busy state mid-sign-in (Codex rotate R1-B1). That answer decides the card.
      const busy = document.querySelector('#ct-sb-ad .ct-sb-login');
      if (busy && busy.dataset.busy) return;
      _login = { email: typeof login.email === 'string' ? login.email : null, kind: login.kind || null };
      // _nudge is kept underneath (render prefers _login): the access card's one showing of the day is
      // already spent, so clearing it here would lose it for the day once this card goes (Codex R2-B1).
      _ads = [];
      renderInlineAd();
      resyncLogin();
      return;
    }
    if (round !== _adRound) return; // a later round owns the slot now
    // No answer keeps a card already up (a failed ask is not a "no"); a definite "no" frees the slot.
    if (_login && !(login && login.ok === true)) return;
    // 1.59.29: a "no" is also how the card hands a round back to the ads (it shares the slot) — take it
    // off now, so a failed ad fetch below cannot leave a card with no state behind it.
    if (_login) {
      const card = document.querySelector('#ct-sb-ad .ct-sb-login');
      if (card && !card.dataset.busy) { card.remove(); const slot = document.getElementById('ct-sb-ad'); if (slot && !slot.firstChild) slot.style.display = 'none'; }
      else if (card) return; // a sign-in click is being answered — that answer decides the card
    }
    _login = null;
    // The ChatGPT/Gemini access card takes this round's slot when the SW says so (#3570) — asked
    // BEFORE the Premium gate: it is our own notice, not an ad, so ad-free users see it too. Not
    // asked before the panel has mounted (the first round runs ahead of the mount): that round
    // still fetches its ads, which the mount draws (syncBanners).
    const mounted = !!document.getElementById('ct-sb-ad');
    const nudge = mounted ? await askPermNudge('pick') : null;
    if (!isCurrent()) return;
    // A card already decided (e.g. answered while the panel was off) waits for the mount, which
    // re-asks and draws it (syncBanners → resyncPermNudge) — a pre-mount round must not drop it (R2-B1).
    if (!mounted && _nudge) return;
    _nudgePickPending = !mounted; // the mount asks the card once in this round's place (#3601)
    // A "show" is drawn even from an overtaken round: the SW has already counted it as today's one
    // showing, so dropping it would spend the day with no card. It then owns the slot over any
    // later round still in flight.
    if (nudge && nudge.show && Array.isArray(nudge.providers) && nudge.providers.length) {
      const overtaken = round !== _adRound;
      _adRound++;
      _nudge = nudge.providers;
      _ads = []; // this round has no ads; never re-draw the last round's (Codex R1-B1)
      renderInlineAd();
      // An overtaken round's answer may predate an answer given since (popup "I don't use it"
      // while it was in flight) — re-ask once right away instead of waiting for the next refresh (#3585).
      if (overtaken) resyncPermNudge();
      return;
    }
    if (round !== _adRound) return; // a later round owns the slot now
    _nudge = null;
    if (!CORE || typeof CORE.fetchSidebarAds !== 'function') return; // core without the shared ad round — skip it
    const next = await CORE.fetchSidebarAds({ placementKey: AD_PLACEMENT, lang: _lang, isCurrent });
    if (!isCurrent()) return; // superseded mid-flight — don't mutate shared DOM
    if (round !== _adRound) return; // a later round owns the slot now
    if (next === null) return;
    _ads = next;
    renderInlineAd();
  }

  function renderInlineAd() {
    if (_login) { renderLoginCard(document.getElementById('ct-sb-ad')); return; }
    if (_nudge) { renderPermNudge(document.getElementById('ct-sb-ad')); return; }
    if (!CORE || !CORE.renderSidebarAds) return;
    CORE.renderSidebarAds(document.getElementById('ct-sb-ad'), _ads,
      { placementKey: AD_PLACEMENT, lang: _lang, guard: _guard, utm: 'claude_sidebar' });
  }

  // ── Sign-in card for a blocked install (#3751) ──
  // The SW (bg/sidebar-login.js) owns every decision — who is blocked, the [Later] snooze, the hint
  // address, GA — and runs the Google sign-in itself. This only draws the card and relays the buttons.
  const SIDEBAR_LOGIN_MSG = 'sidebar_login';
  // Storage keys whose change may end the card (signed in, local-only chosen, [Later] in another tab).
  const SIDEBAR_LOGIN_KEYS = ['extToken', 'authBlocked', 'account_deleted', 'loginCtaCollapsed', 'serverSyncPaused', 'authSilentOptOut', 'sidebarLogin', 'serverSyncGrandfathered', 'everHadProvenToken']; // the last two feed the SW's withheld reason (#4474)
  function askSidebarLogin(op, email) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: SIDEBAR_LOGIN_MSG, op, email }, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp || null);
        });
      } catch { resolve(null); }
    });
  }
  // The card is gone: free the slot and let a fresh round refill it (ads, or the access card).
  function dropLogin() {
    _login = null;
    const slot = document.getElementById('ct-sb-ad');
    const card = slot && slot.querySelector('.ct-sb-login');
    if (card) card.remove();
    if (slot && !slot.firstChild) slot.style.display = 'none';
    // An access card that was waiting underneath comes back (re-asked, it may be answered by now).
    if (_nudge) { renderInlineAd(); resyncPermNudge(); return; }
    fetchAds();
  }
  let _loginChecking = false;
  let _loginRecheck = false;
  function resyncLogin() {
    if (!_login) return;
    if (_loginChecking) { _loginRecheck = true; return; }
    _loginChecking = true;
    _loginRecheck = false;
    askSidebarLogin('still').then((resp) => {
      _loginChecking = false;
      if (!isCurrent() || !_login) return;
      const drawn = document.querySelector('#ct-sb-ad .ct-sb-login');
      // A click is being answered: that answer decides the card.
      if (drawn && drawn.dataset.busy) { if (_loginRecheck) resyncLogin(); return; }
      if (resp && resp.ok === true && !resp.show) { dropLogin(); return; }
      if (_loginRecheck) { resyncLogin(); return; }
      // A definite answer's address wins even when it is null (hint withdrawn — Codex R1-B6); only no
      // answer keeps the one drawn.
      const email = resp && resp.ok === true ? (typeof resp.email === 'string' ? resp.email : null) : _login.email;
      const kind = resp && resp.ok === true ? (resp.kind || null) : _login.kind;
      // Same card as drawn: keep the element, so a focused button keeps focus.
      if (drawn && email === _login.email && kind === _login.kind) return;
      _login = { email, kind };
      renderLoginCard(document.getElementById('ct-sb-ad'));
    });
  }
  async function answerLogin(op, cardEl, buttons, primary) {
    if (cardEl.dataset.busy) return;
    cardEl.dataset.busy = '1';
    buttons.forEach((b) => { b.disabled = true; });
    const label = primary.textContent;
    if (op === 'signin') primary.textContent = t('login_busy');
    const resp = await askSidebarLogin(op, _login ? _login.email : null);
    delete cardEl.dataset.busy;
    buttons.forEach((b) => { b.disabled = false; });
    primary.textContent = label;
    if (!isCurrent()) return;
    // Signed in, snoozed, or no longer blocked: the card goes. A cancelled or failed sign-in keeps it.
    if (resp && resp.ok === true && !resp.show) { dropLogin(); return; }
    // Kept: re-ask, because what happened elsewhere while this click was open was not applied to a
    // busy card ([Later] in another tab, a popup sign-in — Codex R1-B3), and the address may have
    // changed (R1-B1: the SW refused to sign in as the old one).
    resyncLogin();
  }
  function renderLoginCard(slot) {
    if (!slot || !_login) return;
    slot.textContent = '';
    slot.style.display = '';
    const cardEl = document.createElement('div');
    cardEl.className = 'ct-sb-login';
    cardEl.style.cssText = 'position:relative;box-sizing:border-box;width:100%;margin:6px 0;padding:8px 10px;'
      + 'border:1px solid rgba(128,128,128,0.28);border-radius:10px;font-size:12px;line-height:1.45;';
    const tag = document.createElement('div');
    tag.className = 'text-text-500';
    tag.style.cssText = 'font-size:10px;font-weight:600;margin-bottom:3px;padding-right:18px;';
    tag.textContent = t('nudge_tag');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'text-text-500';
    close.setAttribute('aria-label', t('login_later'));
    close.title = t('login_later');
    close.textContent = '×';
    close.style.cssText = 'position:absolute;top:2px;right:4px;width:24px;height:24px;border:none;background:none;'
      + 'cursor:pointer;font-size:14px;line-height:24px;padding:0;color:inherit;';
    const text = document.createElement('div');
    text.className = 'text-text-300';
    // A never-signed-in install (#4474) is told what signing in ADDS; the others that something stopped.
    text.textContent = t(_login.kind === 'login_first' ? 'login_text_new' : 'login_text');
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap;';
    const go = document.createElement('button');
    go.type = 'button';
    go.textContent = _login.email ? t('login_as').replace('{0}', _login.email) : t('login_google');
    go.style.cssText = 'border:none;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;'
      + 'background:#7C3AED;color:#fff;cursor:pointer;max-width:100%;overflow-wrap:anywhere;text-align:left;';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'text-text-500';
    later.textContent = t('login_later');
    later.style.cssText = 'border:none;background:none;padding:4px 6px;font-size:12px;cursor:pointer;color:inherit;';
    const buttons = [close, go, later];
    // 🔴 Only a click the person made (Codex R1-B2): claude.ai's own scripts can dispatch a click on
    // this button, and the sign-in may need no window at all (prompt=none for the named account).
    const onReal = (op) => (ev) => { if (ev && ev.isTrusted === true) answerLogin(op, cardEl, buttons, go); };
    go.addEventListener('click', onReal('signin'));
    later.addEventListener('click', onReal('later'));
    close.addEventListener('click', onReal('later'));
    row.appendChild(go);
    row.appendChild(later);
    cardEl.appendChild(tag);
    cardEl.appendChild(close);
    cardEl.appendChild(text);
    cardEl.appendChild(row);
    slot.appendChild(cardEl);
  }

  // ── ChatGPT/Gemini access card (#3570) ──
  // The SW (bg/perm-nudge.js) owns every decision — eligibility from the permission state, the
  // quarter-of-rounds / once-a-day / 14-day frequency, the "I don't use it" mark, and GA. This only
  // draws the card and relays the three buttons. No answer (old SW, context gone) = no card.
  const PERM_NUDGE_MSG = 'perm_nudge';
  function askPermNudge(op, providers) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: PERM_NUDGE_MSG, op, providers }, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp || null);
        });
      } catch { resolve(null); }
    });
  }
  const NUDGE_LABELS = { chatgpt: 'ChatGPT', gemini: 'Gemini' };
  // Each drawn card owns the providers it showed and acts on those alone (Codex R1-B2): its buttons
  // work even after the next ad round has moved on (R2-B1), and the answer removes THAT card only,
  // never whatever the slot holds by then (R2-B2). A failed answer leaves the card up — the choice
  // was not stored, so hiding it would only bring it back later (R1-B4). The slot's previous ads
  // were already dropped when the card took the round (fetchAds, R1-B1).
  async function answerPermNudge(op, providers, nudgeEl, buttons) {
    if (nudgeEl.dataset.busy) return;
    nudgeEl.dataset.busy = '1';
    buttons.forEach((b) => { b.disabled = true; });
    const resp = await askPermNudge(op, providers);
    delete nudgeEl.dataset.busy;
    buttons.forEach((b) => { b.disabled = false; });
    if (!isCurrent()) return;
    // Not stored — but the card may be stale (access granted in another view makes "open" answer
    // ok:false): re-ask so a card the SW no longer wants goes away instead of a dead button.
    if (!resp || resp.ok !== true) { resyncPermNudge(); return; }
    removePermNudge(nudgeEl, providers);
  }
  function removePermNudge(nudgeEl, providers) {
    if (_nudge === providers) _nudge = null;
    const slot = nudgeEl.parentElement;
    nudgeEl.remove();
    if (slot && !slot.firstChild) slot.style.display = 'none';
  }
  // A re-render (usage refresh, re-mount) re-asks before drawing the card again: it may have been
  // answered elsewhere since (popup "I don't use it", × in another tab, access granted — R1-B3).
  // Only a definite "no" removes it; no answer keeps the card as it was (R2-B3).
  // A re-render while an ask is in flight is not dropped: its answer may predate whatever made the
  // re-render (an answer given elsewhere), so one more ask follows (#3578).
  let _nudgeChecking = false;
  let _nudgeRecheck = false;
  function resyncPermNudge() {
    // The sign-in card (#3751) outranks this one: never draw over it. dropLogin re-asks once it goes (R3-B1).
    if (!_nudge || _login) return;
    if (_nudgeChecking) { _nudgeRecheck = true; return; }
    _nudgeChecking = true;
    _nudgeRecheck = false;
    const asked = _nudge;
    askPermNudge('still', asked).then((resp) => {
      _nudgeChecking = false;
      if (!isCurrent()) return;
      if (_login) return; // the sign-in card took the slot while this was in flight (R3-B1)
      // The card was replaced while this was in flight: a re-ask queued meanwhile is for the NEW
      // card (e.g. its re-mount) — run it rather than drop it with this stale answer (R3-B1).
      if (_nudge !== asked) { if (_nudgeRecheck) resyncPermNudge(); return; }
      // A definite "no" is applied even with a re-ask pending: a later failed ask must not undo it (R2-B3).
      // The card held the slot in place of ads (_ads = []): refill it now rather than leave it empty
      // until the next rotation — e.g. the panel re-enabled with the card already answered (deploy-1.59.3 R1-B2).
      if (resp && resp.ok === true && !resp.show) { _nudge = null; renderInlineAd(); if (!_ads || !_ads.length) fetchAds(); return; }
      // A click on the drawn card is being answered: leave that card and _nudge alone, or the
      // answer would remove a card that was already swapped out and the new one would stay.
      const drawn = document.querySelector('#ct-sb-ad .ct-sb-nudge');
      if (drawn && drawn.dataset.busy) { if (_nudgeRecheck) resyncPermNudge(); return; }
      const fresh = resp && resp.ok === true && Array.isArray(resp.providers) && resp.providers.length ? resp.providers : null;
      // A narrower definite answer (one service granted meanwhile) is applied BEFORE a queued re-ask:
      // that re-ask may fail, and must not leave the already-granted service on the card (deploy-1.59.3 R1-B3).
      const changed = !!fresh && fresh.join() !== asked.join();
      if (changed) { _nudge = fresh; renderPermNudge(document.getElementById('ct-sb-ad')); }
      if (_nudgeRecheck) { resyncPermNudge(); return; }
      // Same card as drawn (or no answer): keep the drawn element, so a focused button keeps focus.
      if (changed || drawn) return;
      renderPermNudge(document.getElementById('ct-sb-ad'));
    });
  }
  function renderPermNudge(slot) {
    if (!slot || !_nudge) return;
    const providers = _nudge;
    const names = providers.map((p) => NUDGE_LABELS[p] || p).join(t('nudge_and'));
    slot.textContent = '';
    slot.style.display = '';
    const nudgeEl = document.createElement('div');
    nudgeEl.className = 'ct-sb-nudge';
    nudgeEl.style.cssText = 'position:relative;box-sizing:border-box;width:100%;margin:6px 0;padding:8px 10px;'
      + 'border:1px solid rgba(128,128,128,0.28);border-radius:10px;font-size:12px;line-height:1.45;';
    const tag = document.createElement('div');
    tag.className = 'text-text-500';
    tag.style.cssText = 'font-size:10px;font-weight:600;margin-bottom:3px;padding-right:18px;';
    tag.textContent = t('nudge_tag');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'text-text-500';
    close.setAttribute('aria-label', t('nudge_close'));
    close.title = t('nudge_close');
    close.textContent = '×';
    close.style.cssText = 'position:absolute;top:2px;right:4px;width:24px;height:24px;border:none;background:none;'
      + 'cursor:pointer;font-size:14px;line-height:24px;padding:0;color:inherit;';
    close.addEventListener('click', () => answerPermNudge('dismiss', providers, nudgeEl, buttons));
    const text = document.createElement('div');
    text.className = 'text-text-300';
    text.textContent = t('nudge_text').replace('{0}', names);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap;';
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.textContent = t('nudge_allow');
    allow.style.cssText = 'border:none;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;'
      + 'background:#7C3AED;color:#fff;cursor:pointer;';
    allow.addEventListener('click', () => answerPermNudge('open', providers, nudgeEl, buttons));
    const notUsing = document.createElement('button');
    notUsing.type = 'button';
    notUsing.className = 'text-text-500';
    notUsing.textContent = t('nudge_not_using');
    notUsing.style.cssText = 'border:none;background:none;padding:4px 6px;font-size:12px;cursor:pointer;color:inherit;';
    notUsing.addEventListener('click', () => answerPermNudge('not_using', providers, nudgeEl, buttons));
    const buttons = [close, allow, notUsing];
    row.appendChild(allow);
    row.appendChild(notUsing);
    nudgeEl.appendChild(tag);
    nudgeEl.appendChild(close);
    nudgeEl.appendChild(text);
    nudgeEl.appendChild(row);
    slot.appendChild(nudgeEl);
  }

  // claude.ai's active org: usage-shared.js's one parser (#2054). Guarded like every core lookup —
  // a stale core without it reads as "org not known yet" (null), never a hand-written copy.
  function getActiveOrgId() {
    return CORE && CORE.getClaudeActiveOrgId ? CORE.getClaudeActiveOrgId() : null;
  }

  // ── Sidebar anchor detection (following competitor pattern) ──
  // claude.ai now ships two surfaces that both use the `dframe-*` sidebar but lay it out differently
  // (verified on the live DOM 2026-12-07, #3185):
  //  • Code (claude.ai/code): `.dframe-sidebar-body` is a DIV and `.dframe-nav-scroll` is a NESTED
  //    descendant whose direct child `.dframe-recents-by-mode` holds pinned/recents.
  //  • classic Claude (/new, /chat): ONE <nav> carries `.dframe-sidebar-body`, `.dframe-nav-scroll`
  //    AND `.dframe-recents-by-mode` at once; the pinned/recents list is a direct child `[data-lists]`.
  // The old code did `.dframe-sidebar-body`.querySelector('.dframe-nav-scroll') — a DESCENDANT lookup
  // that returns null on classic (the class is on the element itself), so the whole dframe branch fell
  // through and the panel never mounted on the classic chat surface. Query the scroll element directly
  // (self on classic, nested on Code) and then pick the list block to sit above.
  function findSidebarAnchor() {
    const navScroll = document.querySelector('.dframe-nav-scroll');
    if (navScroll) {
      // Usage sits above the folders tree (claude-folders.js mounts right after us); when the panel is
      // turned on after the tree is already there, go in front of it (Codex R1).
      const folders = navScroll.querySelector(':scope > #ct-folders-panel');
      // The pinned/recents block to mount above: Code exposes it as a direct `.dframe-recents-by-mode`
      // child, classic marks it `[data-lists]`. Either way we land under the nav rows, scrolling with
      // the list, where the panel sat on the old web layout.
      const listBlock = navScroll.querySelector(':scope > .dframe-recents-by-mode')
        || navScroll.querySelector(':scope > [data-lists]');
      if (listBlock) {
        return { parent: navScroll, ref: folders || listBlock, type: 'dframe' };
      }
      // Scroll box without a recognizable list block: sit at the top, scrolling with the list.
      return { parent: navScroll, ref: folders || navScroll.firstChild || null, type: 'dframe' };
    }

    // Older desktop layout: `.dframe-sidebar-body` without an inner `.dframe-nav-scroll`.
    const dframeSidebar = document.querySelector('.dframe-sidebar-body');
    if (dframeSidebar && dframeSidebar.parentElement) {
      return { parent: dframeSidebar.parentElement, ref: dframeSidebar, type: 'desktop' };
    }

    // Web — find the nav sidebar
    const sidebarNav = document.querySelector('nav.flex');
    if (!sidebarNav) return null;

    const containerWrapper = sidebarNav.querySelector('.flex.flex-grow.flex-col.overflow-y-auto');
    const containers = containerWrapper?.querySelectorAll('.flex-1.relative');
    if (!containers || containers.length === 0) return null;

    const lastContainer = containers[containers.length - 1];
    let mainContainer = lastContainer.querySelector('.px-2.mt-4')
      || lastContainer.querySelector('.px-2.pt-2');
    if (!mainContainer) return null;

    // Insert before starred section or first child
    const starredSection = mainContainer.querySelector('div.flex.flex-col.mb-4');
    const ref = starredSection || mainContainer.firstChild || null;

    return { parent: mainContainer, ref, type: 'web' };
  }

  // ── Build HTML ──
  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = CT_PANEL_ID;
    panel.className = 'ct-sidebar-usage';

    // Header
    const header = document.createElement('div');
    header.className = 'ct-sb-header';
    const logoUrl = chrome.runtime.getURL('icons/icon16.png');
    header.innerHTML = `
      <a href="${SITE_URL}/dashboard/?utm_source=sidebar" target="_blank" rel="noopener" class="ct-sb-logo-link" title="Claude Tuner Dashboard">
        <img src="${logoUrl}" class="ct-sb-logo" alt="CT">
      </a>
      <span class="ct-sb-title text-text-500">Usage</span>
    `;
    panel.appendChild(header);

    // Content container
    const content = document.createElement('div');
    content.className = 'ct-sb-content';
    content.id = 'ct-sb-content';
    panel.appendChild(content);

    // Inline notice container (below content)
    const notice = document.createElement('div');
    notice.className = 'ct-sb-notice';
    notice.id = 'ct-sb-notice';
    notice.style.display = 'none';
    panel.appendChild(notice);

    // In-house ad banner container (below notice). Separate container so ads and
    // dismissible notices don't interfere; ads are non-dismissible (design §6).
    const ad = document.createElement('div');
    ad.className = 'ct-sb-ad';
    ad.id = 'ct-sb-ad';
    ad.style.display = 'none';
    panel.appendChild(ad);

    return panel;
  }

  function buildLimitRow(id, label, util, resetAt, predUtil) {
    const row = document.createElement('div');
    row.className = 'ct-sb-limit';
    row.dataset.limitId = id;

    const color = gaugeColor(util);
    const pctText = `${Math.round(util)}%`;

    // Label row
    const labelRow = document.createElement('div');
    labelRow.className = 'ct-sb-label-row text-text-300';

    let predHtml = '';
    if (predUtil != null && predUtil - util >= 3) {
      const predColor = gaugeColor(predUtil);
      const predText = predUtil >= 100 ? '100%+' : `${Math.round(predUtil)}%`;
      predHtml = `<span class="ct-sb-arrow">→</span><span class="ct-sb-pred" style="color:${predColor}" title="${t('pred_tip')}">${predText}</span>`;
    }

    // Reset cell — single-sourced across all three sidebars (CORE.buildResetCellInner):
    // countdown + compact absolute two lines, or an idle hint when the window has no reset.
    // CORE is a soft dependency in this file (see the `CORE &&` guards at init), and this
    // row used to be CORE-free — so guard the whole chain: an absent core / a stale core
    // without the builder degrades (plain countdown, else nothing) rather than throwing.
    const resetInner = (CORE && CORE.buildResetCellInner)
      ? CORE.buildResetCellInner(resetAt, _lang)
      : (resetAt && CORE && CORE.formatCountdown
          ? `<span class="ct-reset-count">${CORE.formatCountdown(resetAt, _lang)}</span>`
          : '');

    labelRow.innerHTML = `
      <span class="ct-sb-label-left">
        <span class="ct-sb-name">${label}</span>
        <span class="ct-sb-pct" style="color:${color}">${pctText}</span>${predHtml}
      </span>
      <span class="ct-sb-reset" data-reset="${resetAt || ''}">${resetInner}</span>
    `;
    row.appendChild(labelRow);

    // Progress bar
    const bar = document.createElement('div');
    bar.className = 'ct-sb-bar';

    const clampedUtil = Math.min(util, 100);
    const barColor = id === '5h' ? '#06b6d4' : id === '7d' ? '#7c3aed' : '#f59e0b';

    let barHtml = `<div class="ct-sb-bar-track bg-bg-500"><div class="ct-sb-bar-fill" style="width:${clampedUtil}%;background:${barColor}"></div></div>`;

    // Prediction fill + marker
    if (predUtil != null && predUtil - util >= 3) {
      const clampedPred = Math.min(predUtil, 100);
      const predColor = gaugeColor(predUtil);
      barHtml += `<div class="ct-sb-bar-pred-fill" style="left:${clampedUtil}%;width:${clampedPred - clampedUtil}%;color:${barColor}"></div>`;
      barHtml += `<div class="ct-sb-bar-marker" style="left:${clampedPred}%;background:${predColor}"></div>`;
    }

    bar.innerHTML = barHtml;
    row.appendChild(bar);

    // Tooltip on the whole row
    const tipKey = id === '5h' ? 'tip_5h' : 'tip_7d';
    attachTip(row, tipKey);

    // Prediction tooltip (on the pred span if exists)
    const predSpan = row.querySelector('.ct-sb-pred');
    if (predSpan) attachTip(predSpan, 'tip_pred', true);

    // Reset time tooltip (dynamic — recalculated on hover; verbose form with timezone)
    const resetSpan = row.querySelector('.ct-sb-reset');
    if (resetAt && resetSpan) {
      // Guarded like every other lookup here: a stale core loses the verbose reset tooltip, it
      // does not throw on hover. `''` (not a hand-written date format) for the reason the
      // extraGaugeDrawn fallback is `false` — a restated rule is a copy that drifts.
      attachTip(resetSpan, () => (CORE && CORE.formatResetAbsolute)
        ? CORE.formatResetAbsolute(resetAt, _lang) : '', true, true);
    }

    return row;
  }

  function buildExtraUsageRow(usedCents, limitCents) {
    const row = document.createElement('div');
    row.className = 'ct-sb-limit';
    row.dataset.limitId = 'extra';

    const util = Math.min(Math.round((usedCents / (limitCents || 1)) * 100), 100);
    const color = gaugeColor(util);
    const usedStr = `$${(usedCents / 100).toFixed(2)}`;
    const limitStr = `$${(limitCents / 100).toFixed(0)}`;

    const labelRow = document.createElement('div');
    labelRow.className = 'ct-sb-label-row text-text-300';
    labelRow.innerHTML = `
      <span class="ct-sb-label-left">
        <span class="ct-sb-name">${t('extra')}</span>
        <span class="ct-sb-pct" style="color:${color}">${usedStr}</span>
        <span class="ct-sb-arrow">/</span>
        <span class="ct-sb-pred" style="opacity:0.5">${limitStr}</span>
      </span>
    `;
    row.appendChild(labelRow);

    const bar = document.createElement('div');
    bar.className = 'ct-sb-bar';
    bar.innerHTML = `<div class="ct-sb-bar-track bg-bg-500"><div class="ct-sb-bar-fill" style="width:${util}%;background:#f59e0b"></div></div>`;
    row.appendChild(bar);

    attachTip(row, 'tip_extra');

    return row;
  }

  // The notice and ad containers are children of the PANEL, not of #ct-sb-content, so a
  // body re-render never wipes them — but a re-MOUNT does: buildPanel() mints fresh empty
  // ones. Both banners therefore have to be re-hydrated after any (re)build, and on EVERY
  // exit of renderPanelBody(), including its early return for the no-data state.
  function syncBanners() {
    if (_notices.length > 0) renderInlineNotice();
    if (_login) resyncLogin();
    else if (_nudge) resyncPermNudge();
    else {
      if (_ads.length > 0) renderInlineAd();
      if (_nudgePickPending) pickNudgeOnMount();
    }
  }

  // #3601: the first round runs ahead of the mount and skips the access-card pick, so without this a
  // visit shorter than one rotation never gets the card. The mount asks it once in that round's place —
  // the access card only: no sign-in pick (its rounds are counted) and no ad round (rotation unchanged).
  async function pickNudgeOnMount() {
    // The mark is spent only once the slot is in the document: mount() renders BEFORE it inserts the panel,
    // so the first call finds no slot and must leave the mark for the call right after the insert (Codex R1-B1).
    if (!isCurrent() || _enabled !== true || !document.getElementById('ct-sb-ad')) return;
    _nudgePickPending = false;
    const nudge = await askPermNudge('pick');
    if (!isCurrent() || _nudge) return;
    if (!(nudge && nudge.show && Array.isArray(nudge.providers) && nudge.providers.length)) return;
    _adRound++; // the SW counted this showing: it owns the slot over a round still in flight, like a round's own "show"
    _nudge = nudge.providers;
    _ads = [];
    renderInlineAd();
  }

  // Capability-guarded like every core lookup: a stale core without the builder draws no chip.
  let _rpDrawn = ''; // the reset-pass line HTML the panel last drew
  function resetPassChipHtml(d) {
    return d && CORE && typeof CORE.buildResetPassLineHtml === 'function'
      ? CORE.buildResetPassLineHtml(d.rp, _lang, Date.now(), 'claude', d.rpUrl, 'text-text-300', d.rpNow === true,
        !!CORE.resetPassOfferShown && CORE.resetPassOfferShown(d)) : '';
  }

  function renderContent() {
    renderPanelBody();
    syncBanners();
    syncFold();
  }

  // The "usage counts half" line; '' once closed, ended, or for an org whose numbers are not the ones on screen.
  function offerLineHtml(data) {
    return _offerRead && !data.offerOff && CORE && CORE.usageOfferLineHtml && _offerClosed !== CORE.USAGE_OFFER.endMs
      ? CORE.usageOfferLineHtml(data, _lang) : '';
  }

  function renderPanelBody() {
    const content = document.getElementById('ct-sb-content');
    if (!content) return;

    if (!_data) {
      content.innerHTML = `<div class="ct-sb-message text-text-500">${t('no_data')}</div>`;
      return;
    }

    // 🔴 SAY WHY IT IS EMPTY. Both gauges are conditional, so when the provider withholds every
    // window this function appended NOTHING — not even the `no_data` line above, which only fires
    // when `_data` itself is missing. A panel that renders blank is read as broken, and that is
    // exactly what inquiry #198 was: Anthropic stopped serving Free-plan windows on 2026-08-21
    // 17:00 UTC and the widget said nothing at all about it.
    if (_data.noUsage) {
      // ⓘ = the dated Free-plan explanation; `noUsageFree` is decided by the SW (bg/sidebar-usage.js).
      const tip = _data.noUsageFree ? escapeHtml(t('no_usage_free_tip')) : '';
      content.innerHTML = `<div class="ct-sb-message text-text-500">${escapeHtml(t('no_usage'))}${tip ? ` <span class="ct-sb-tip" title="${tip}" aria-label="${tip}" tabindex="0">ⓘ</span>` : ''}</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    // 🔴 COUNTED, BECAUSE "THE PANEL SAID NOTHING" IS ITS OWN FAILURE. Every row below is
    // conditional, and the payload's `noUsage` flag — which is what the branch above keys on — is
    // computed by the SERVICE WORKER (bg/sidebar-usage.js), which has no CORE and therefore always
    // believes the spend bar is drawable. When a stale core makes `extraGaugeDrawn` return false
    // and the windows are withheld, the builder says "there is something to show", this function
    // shows none of it, and nothing explains the gap: the user gets a plan name and two buttons.
    // Shipped that way in v1.29.74 (#1415). The builder cannot know what the renderer lost, so the
    // renderer keeps its own count.
    let usageRows = 0;

    const offerHtml = _offerDrawn = offerLineHtml(_data);
    if (offerHtml) {
      const offer = document.createElement('div');
      offer.className = 'ct-sb-offer';
      offer.innerHTML = offerHtml;
      offer.querySelector('.ct-usage-offer-x').addEventListener('click', () => {
        _offerClosed = CORE.USAGE_OFFER.endMs;
        offer.remove();
        try { chrome.storage.local.set({ ct_offer_closed: _offerClosed }); } catch { /* context dead */ }
      });
      frag.appendChild(offer);
    }

    // 5h gauge
    if (_data.h5 != null) {
      // Span-aware, same rule as every other surface. Claude reports no span, so this resolves to
      // t('session') today — wired anyway so the rule is uniform and a future Claude span is not a
      // second change in a third place.
      frag.appendChild(buildLimitRow('5h', windowLabel(_data.w5s, t('session')), _data.h5, _data.r5, _data.pred5h));
      usageRows++;
    }

    // 7d gauge
    if (_data.d7 != null) {
      frag.appendChild(buildLimitRow('7d', windowLabel(_data.w7s, t('weekly')), _data.d7, _data.r7, _data.pred7d));
      usageRows++;
    }

    // Extra usage
    if (extraGaugeDrawn(_data)) {
      frag.appendChild(buildExtraUsageRow(_data.eu, _data.el));
      usageRows++;
    }

    // Reset pass holdings (#2092 P1-1) — the shared builder decides visibility (「모름」/0 → '').
    // Not a usage row: it says nothing about usage, so it does not count toward `usageRows`.
    const rpHtml = resetPassChipHtml(_data);
    // Compared against on the next answer: re-rendering the OLD data at the new time would match the
    // new data and skip the redraw when only the clock crossed the 3-day line (Codex 1R).
    _rpDrawn = rpHtml;
    if (rpHtml) {
      const rpRow = document.createElement('div');
      rpRow.className = 'ct-sb-rp';
      rpRow.innerHTML = rpHtml;
      if (CORE.resetPassOfferShown && CORE.resetPassOfferShown(_data)) CORE.addResetPassOffer(rpRow, _lang, 'claude', _data.rpOn === true);
      frag.appendChild(rpRow);
    }

    // 🔴 THE INVARIANT, AND IT IS NARROW ON PURPOSE: when OUR OWN capability is what went missing,
    // say so. Not "the usage area is empty" — "we could not draw what we were given".
    //
    // 🪤 THE FIRST CUT FIRED ON `!usageRows` ALONE AND THAT WAS THE #967 DEFECT AGAIN. Reaching
    // zero rows with a COMPLETE core is ordinary: no windows and no spend, spend disabled, a zero
    // limit. Worse, `bg/collect.js`'s skipped-poll cache path restores empty windows WITHOUT
    // `noUsage` (it defaults to false), so a genuinely withheld account lands here — and telling
    // that user to refresh the page recommends the one thing that cannot undo provider withholding.
    // Codex reproduced it through the real builder. A message that is right for one branch and
    // wrong for three is not an improvement.
    //
    // 🔑 `CORE && CORE.extraGaugeDrawn` IS A CAPABILITY CHECK, NOT A COPY OF THE RULE. It asks
    // "could the core answer at all", which is exactly the difference between "the answer was no"
    // and "there was no answer" — and it restates nothing, so it cannot drift the way a
    // hand-written predicate would.
    //
    // 🪤 NOT `t('no_usage')` either, in any branch. That sentence claims a CAUSE — "Claude isn't
    // providing usage for this account" — and here Claude did provide it. That false-claim shape is
    // what inquiry #198 was.
    //
    // The complete-core zero-row case is deliberately left exactly as it was (silent). It is the
    // pre-existing gap in #1415 ①: the payload carries one panel's answer, so the renderer cannot
    // tell "withheld" from "not collected yet" and any sentence picked here would be a guess.
    const coreAnsweredSpend = !!(CORE && CORE.extraGaugeDrawn);
    if (!usageRows && !coreAnsweredSpend) {
      const gap = document.createElement('div');
      gap.className = 'ct-sb-message text-text-500';
      gap.textContent = t('cant_show');
      frag.appendChild(gap);
    }

    // Footer: plan + peak + action buttons
    const footer = document.createElement('div');
    footer.className = 'ct-sb-footer text-text-500';

    const footerLeft = document.createElement('span');
    footerLeft.className = 'ct-sb-footer-left';
    if (_data.plan) {
      const planSpan = document.createElement('span');
      planSpan.className = 'ct-sb-plan';
      planSpan.textContent = CORE && CORE.planDisplayName ? CORE.planDisplayName(_data.plan, 'claude') : _data.plan;
      attachTip(planSpan, 'tip_plan');
      footerLeft.appendChild(planSpan);
    }
    if (isPeakNow()) {
      const peakSpan = document.createElement('span');
      peakSpan.className = 'ct-sb-peak';
      peakSpan.textContent = `🔥 ${t('peak')}`;
      attachTip(peakSpan, 'tip_peak');
      footerLeft.appendChild(peakSpan);
    }
    footer.appendChild(footerLeft);

    // Action buttons (bell, dashboard, settings)
    const actions = document.createElement('span');
    actions.className = 'ct-sb-actions';
    actions.innerHTML = `
      <button class="ct-sb-bell-btn" title="${t('notices')}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-500">
          <path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/>
          <path d="M13.73 21a2 2 0 01-3.46 0"/>
        </svg>
        <span class="ct-sb-bell-badge" id="ct-sb-bell-badge" style="display:none"></span>
      </button>
      <a class="ct-sb-link" href="${SITE_URL}/dashboard/" target="_blank" rel="noopener" title="${t('dashboard')}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-500">
          <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
          <polyline points="15 3 21 3 21 9"/>
          <line x1="10" y1="14" x2="21" y2="3"/>
        </svg>
      </a>
      <button class="ct-sb-settings-btn" title="${t('settings')}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-text-500">
          <circle cx="12" cy="12" r="3"/>
          <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
        </svg>
      </button>
    `;

    // Bell click → open notice page + save last seen ID
    actions.querySelector('.ct-sb-bell-btn').addEventListener('click', () => {
      window.open(NOTICE_BASE + _lang + '?utm_source=sidebar', '_blank');
      if (_notices.length > 0) {
        _lastSeenId = _notices[0].id;
        chrome.storage.local.set({ ct_last_seen_notice_id: _lastSeenId });
        updateBellBadge();
      }
    });

    // Settings button opens extension options page
    actions.querySelector('.ct-sb-settings-btn').addEventListener('click', () => {
      try { chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS', hash: 'page-usage' }); } catch { /* context dead */ }
    });

    footer.appendChild(actions);
    frag.appendChild(footer);

    content.innerHTML = '';
    content.appendChild(frag);
    updateBellBadge();
  }

  // ── Countdown update (every second) ──
  // Rewrite only the countdown sub-span, not the whole reset cell — the cell also
  // holds the static absolute-time line, which a full textContent overwrite would wipe.
  function updateCountdowns() {
    const resets = document.querySelectorAll(`#${CT_PANEL_ID} .ct-sb-reset[data-reset]`);
    resets.forEach(el => {
      const resetAt = el.dataset.reset;
      if (!resetAt) return;
      const countEl = el.querySelector('.ct-reset-count');
      // Leave the last-rendered text in place rather than blanking it: the cell already shows a
      // countdown from the render, and a stale core losing the per-second refresh is strictly
      // better than a throw on a 1s interval.
      if (countEl && CORE && CORE.formatCountdown) countEl.textContent = CORE.formatCountdown(resetAt, _lang);
    });
    // The folded header's 5h countdown (CORE.sidebarFoldSummaryHtml).
    if (CORE && CORE.tickStripCountdowns) CORE.tickStripCountdowns(document.getElementById(CT_PANEL_ID), _lang);
  }

  // ── Mount / unmount ──
  function mount() {
    if (document.getElementById(CT_PANEL_ID)) {
      _mounted = true;
      return;
    }

    const anchor = findSidebarAnchor();
    if (!anchor) {
      _mounted = false;
      return;
    }

    const panel = buildPanel();
    renderContent();

    if (anchor.ref) {
      anchor.parent.insertBefore(panel, anchor.ref);
    } else {
      anchor.parent.prepend(panel);
    }

    _mounted = true;
    // renderContent() above ran with the panel still detached: ask the skipped access-card pick now (#3601).
    if (_nudgePickPending && !_login && !_nudge) pickNudgeOnMount();
  }

  function unmount() {
    const el = document.getElementById(CT_PANEL_ID);
    if (el) el.remove();
    _mounted = false;
  }

  function ensureMounted() {
    if (!_enabled) {
      unmount();
      return;
    }
    // Stale instance (extension reloaded) — don't touch DOM, let new instance handle it
    if (!isContextValid()) return;

    if (!document.getElementById(CT_PANEL_ID)) {
      _mounted = false;
    }
    if (!_mounted) {
      mount();
      if (_mounted) renderContent();
    }
  }

  // ── Data communication with background ──
  let _reqSeq = 0; // sequence number to discard stale responses from concurrent calls
  function requestUsageData() {
    // isCurrent(), not just isContextValid(): a superseded instance must not keep
    // querying the background or render into the live instance's panel.
    if (!isCurrent()) return; // skip silently, panel stays with last data
    const seq = ++_reqSeq;
    try {
      chrome.runtime.sendMessage({ type: 'GET_SIDEBAR_USAGE', orgId: getActiveOrgId() }, (res) => {
        if (seq !== _reqSeq || !isCurrent()) return; // stale response or superseded instance — discard
        if (chrome.runtime.lastError) return;
        if (!res) {
          // An org not collected yet keeps the last numbers on screen, but not the last org's offer.
          if (_data && (_data.rpOffer || _data.rpOn)) { _data = { ..._data, rpOffer: false, rpOn: false }; renderContent(); }
          if (_data && !_data.offerOff) { _data = { ..._data, offerOff: true }; renderContent(); }
          return;
        }
        // The access card can go stale without any usage change (access granted elsewhere), so it is
        // re-asked on every refresh, not only on a redraw. Concurrent asks are collapsed in resync.
        if (_nudge) resyncPermNudge();
        // Skip re-render if data hasn't changed (prevents flicker from non-Claude merges)
        // Spans included for the same reason as the label above: this panel reads them now, and a
        // skip decided without them would freeze a stale label. Latent for Claude (no writer sets
        // a span yet) — included so the rule does not depend on that staying true.
        if (_data && _data.h5 === res.h5 && _data.d7 === res.d7 && _data.r5 === res.r5 &&
            _data.r7 === res.r7 && _data.pred5h === res.pred5h && _data.pred7d === res.pred7d &&
            _data.w5s === res.w5s && _data.w7s === res.w7s &&
            _data.noUsage === res.noUsage && _data.noUsageFree === res.noUsageFree &&
            _data.eu === res.eu && _data.plan === res.plan && _offerDrawn === offerLineHtml(res) &&
            _data.rpOffer === res.rpOffer && _data.rpOn === res.rpOn && _rpDrawn === resetPassChipHtml(res)) return;
        _data = res;
        renderContent();
      });
    } catch { /* context dead, skip silently */ }
  }

  // Listen for refresh signal from background (re-fetch with current orgId).
  // Named so releaseInstance() can remove it — an anonymous listener would survive
  // re-injection and keep waking a superseded instance.
  function onRuntimeMessage(message) {
    if (message.type === 'SIDEBAR_USAGE_REFRESH') {
      requestUsageData();
    }
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  // ── Org change detection ──
  let _lastOrgId = getActiveOrgId();

  function checkOrgChange() {
    const current = getActiveOrgId();
    if (current && current !== _lastOrgId) {
      _lastOrgId = current;
      requestUsageData();
    }
  }

  // ── Context guard ──
  function isContextValid() {
    try { return !!chrome.runtime?.id; } catch { return false; }
  }

  // Release everything this instance owns beyond its timers/observers (those are
  // cleared by the guard, which calls this exactly once): DOM, tooltip, listeners —
  // otherwise re-injection accumulates them.
  function releaseInstance() {
    _enabled = false;
    unmount();
    hideTooltip();
    _countdownTimer = null;
    _observer = null;
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context dead */ }
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch { /* context dead */ }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  // ── Main loop ──
  let _lastMountCheck = 0;

  function tick() {
    if (!isCurrent()) { teardown(); return; } // superseded → stop the rAF loop
    try {
      const now = Date.now();
      if (now - _lastMountCheck >= MOUNT_INTERVAL_MS) {
        _lastMountCheck = now;
        ensureMounted();
        checkOrgChange();
      }
    } catch { /* never kill the loop */ }
    requestAnimationFrame(tick);
  }

  // ── MutationObserver: re-mount immediately when sidebar DOM changes ──
  let _observer = null;

  function startObserver() {
    if (_observer) return;
    _observer = new MutationObserver(() => {
      if (!isCurrent()) { teardown(); return; } // superseded → stop observing
      if (!_enabled) return;
      if (!document.getElementById(CT_PANEL_ID)) {
        _mounted = false;
        mount();
        if (_mounted) renderContent();
      }
    });
    if (_guard) _guard.addObserver(_observer);
    _observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── Init ──
  function detectLang() {
    const browserLang = (navigator.language || 'en').slice(0, 2).toLowerCase();
    return browserLang === 'ko' ? 'ko' : 'en';
  }

  function init() {
    // Load language + enabled setting + last seen notice ID
    chrome.storage.local.get({ ct_last_seen_notice_id: null, ct_offer_closed: null }, (local) => {
      _lastSeenId = local.ct_last_seen_notice_id;
      _offerClosed = local.ct_offer_closed;
      _offerRead = true;
      if (_data) renderContent();
    });
    chrome.storage.sync.get({ lang: 'auto', sidebarUsageEnabled: true }, (cfg) => {
      _lang = cfg.lang === 'auto' ? detectLang() : cfg.lang;
      // _enabled gates the first mount, so it is set only after the fold state is cached —
      // otherwise a folded panel paints expanded first and then snaps shut.
      const enable = () => {
        if (!isCurrent()) return;
        syncFold(); // a panel mounted while the read was pending (setting toggled on) gets the stored state (R2-B1)
        // A settings change during the fold read already decided (Codex R1-B2) — don't revive the panel.
        if (_enabled === null) _enabled = cfg.sidebarUsageEnabled !== false;
        if (_enabled) {
          requestUsageData();
          fetchNotices();
          fetchAds();
        }
      };
      if (CORE && CORE.loadSidebarFold) CORE.loadSidebarFold(enable); else enable();
    });

    // React to setting changes in real-time
    chrome.storage.onChanged.addListener(onStorageChanged);

    requestAnimationFrame(tick);
    startObserver();

    // Countdown timer
    _countdownTimer = ctSetInterval(updateCountdowns, COUNTDOWN_INTERVAL_MS);

    // Refresh data periodically (every 60s)
    ctSetInterval(requestUsageData, 60000);

    // Refresh notices periodically (every 30min)
    ctSetInterval(fetchNotices, 30 * 60 * 1000);

    // Re-run the 1-slot ad selection periodically so it rotates across advertisers and
    // recovers if the first pick was empty (e.g. _ct_country not cached yet). The period
    // is SERVER-TUNABLE (CORE.startAdRotation → getAdRefreshMs) — changing it needs no
    // CWS release. Decoupled from the 30-min notice refresh.
    // 🔴 GUARDED LIKE THE REST, AND IT IS NOT IN mount() — this is the tail of init(), which the
    // IIFE calls at script load.
    //
    // 🪤 WHAT AN UNGUARDED THROW HERE ACTUALLY COSTS, measured rather than assumed. An earlier
    // version of this comment said it "kills the whole content script — no panel, no countdown, no
    // reaction to settings changes, for the life of the page". That is WRONG, and Codex reproduced
    // the counterexample: every listener registered BEFORE this line survives the throw. The
    // storage listener, the MutationObserver, the rAF tick and all three intervals are already
    // attached, and they keep working — settings changes are still handled and the panel still
    // renders. What is lost is the ad rotation, and the tail of init() after it (there is none).
    //
    // It is still guarded, for the reason every other lookup in this file is: `fetchAds` already
    // returns early without a core (see selectAds above), so the rotation this schedules would have
    // had nothing to do — the benefit of leaving it bare was zero, and a throw out of init() is a
    // bad place to spend even a small cost. The claim is narrow on purpose; the guard is not.
    if (CORE && CORE.startAdRotation) CORE.startAdRotation(ctSetInterval, fetchAds);
  }

  function onStorageChanged(changes, area) {
    if (!isCurrent()) return;
    // Premium (1.32.0, AC3): the SW rewrote the entitlement cache (its own fetch or the compare
    // status write-through) → re-run the gated fetchAds now, not at the next rotation tick: a
    // Premium answer clears the slot, a free one brings the ads back. storage.onChanged is the
    // one signal a content script gets; the key lives in `local`.
    // Folded/expanded in another tab → follow it here.
    if (CORE && CORE.syncSidebarFoldChange && CORE.syncSidebarFoldChange(changes, area)) syncFold();
    // Notices read in another claude.ai panel (the Duet card shares the key) → drop the badge here too.
    if (area === 'local' && changes.ct_offer_closed) { _offerClosed = changes.ct_offer_closed.newValue ?? null; renderContent(); }
    if (area === 'local' && changes.ct_last_seen_notice_id) { _lastSeenId = changes.ct_last_seen_notice_id.newValue ?? null; updateBellBadge(); }
    if (area === 'local' && _login && SIDEBAR_LOGIN_KEYS.some((k) => changes[k])) resyncLogin();
    if (area === 'local' && changes.ct_entitlement) { if (_enabled) fetchAds(); return; } // a disabled panel has no slot to refresh (Codex U3 2R #7)
    if (area !== 'sync') return;
    if (changes.sidebarUsageEnabled) {
      _enabled = changes.sidebarUsageEnabled.newValue !== false;
      // Off: drop the last round's ads too — on re-enable only a fresh round (Premium gate
      // included) may fill the slot, never ads picked before the switch (R2-B2) — a round still in
      // flight is retired too, or its late answer would refill _ads behind the switch.
      if (!_enabled) { _adRound++; _ads = []; unmount(); }
      else { requestUsageData(); fetchAds(); } // rounds stop while off (#3574) — start one on re-enable
    }
    if (changes.lang) {
      const v = changes.lang.newValue;
      _lang = v === 'auto' ? detectLang() : v;
      renderContent();
      fetchNotices();
      fetchAds(); // re-run targeting so ads re-filter by the new language (fetch is cached)
    }
  }

  // Report tab visibility changes to background for activity-aware polling
  function onVisibilityChange() {
    if (!isCurrent()) return;
    try {
      chrome.runtime.sendMessage({
        type: document.visibilityState === 'visible' ? 'TAB_VISIBLE' : 'TAB_HIDDEN',
      }).catch(() => {});
    } catch { /* context invalidated */ }
    // Best-effort tail flush of ad counters when the tab hides (design §5.4).
    if (document.visibilityState === 'hidden' && CORE && CORE.sendAdFlushHint) CORE.sendAdFlushHint();
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
  // Flush ad counters on pagehide too (SPA teardown / navigation away).
  window.addEventListener('pagehide', () => { if (CORE && CORE.sendAdFlushHint) CORE.sendAdFlushHint(); });

  // Wait for DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
