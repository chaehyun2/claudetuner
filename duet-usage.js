// Claude Tuner — Claude Duet credit card + chip (#3533)
//
// On claude.ai/duet only: a card above the account row of Duet's left rail, and a chip at the start
// of the line under Duet's composer. Both show the Duet credit left today (the rolling 24-hour cap)
// and this week, and which budget Duet work is drawing from right now (credit / plan / extra usage).
//
// Data: chrome.storage.local `ct_duet_credit`, written by the collector (bg/duet-credit.js) from the
// usage response it already reads — this file makes no request of its own. The view rule (which
// budget is in use, the 10% warning, refills past a reset time) is CORE.duetCreditView, one copy.
//
// Duet's page is claude.ai's newer design system (`cds-*`); the classic panels (sidebar-usage.js,
// input-usage.js) find no mount there, so this is a separate, smaller panel. Its mounts are the
// rail's `data-part="rail-foot"` and a row of our own at the end of the composer column under
// `data-part="composer-line-and-card"` — data attributes, not utility classes, because the class
// lists are build output.
//
// Settings: `duetSidebarUsageEnabled` / `duetInputUsageEnabled` (sync, default on), independent of
// the classic Claude panels' switches.

(() => {
  'use strict';

  const CORE = globalThis.__ctUsageCore;
  // Without the shared core there is no view rule to draw from — stay out of the page entirely.
  if (!CORE || typeof CORE.duetCreditView !== 'function') return;

  const CARD_ID = 'ct-duet-card';
  const CHIP_CLASS = 'ct-du-chip';
  const TIP_ID = 'ct-duet-tip';
  const PREFIX = 'ct-du';
  const FOLD_SITE = 'duet';
  const SITE_URL = 'https://claudetuner.com';
  const SETTINGS_USAGE_URL = 'https://claude.ai/settings/usage';
  const NOTICE_BASE = CORE.NOTICE_BASE || 'https://notice.claudetuner.com/';
  const DUET_PATH_RE = /^\/duet(\/|$)/;
  const RAIL_FOOT_SEL = 'nav [data-part="rail-foot"]';
  // The composer's outer wrapper: > div.contents > flex column [input card, chin]. The chin (the
  // 「Claude Duet 서비스는 AI이며…」 line, holding ai-line) collapses to 0 rows in some states, so the
  // chip gets its own row between the input card and the chin instead of living inside the chin.
  const COMPOSER_SEL = '[data-part="composer-line-and-card"]';
  // One chip per composer: a channel and an open session pane each have their own input box.
  const CHIP_ROW_CLASS = 'ct-du-chiprow';
  const PROMO_SOON_MS = 7 * 24 * 60 * 60 * 1000; // the promotion end shows only in its last week
  const STORE_KEY = 'ct_duet_credit';
  const RERENDER_MS = 30 * 1000;           // reset times passing, "N분 전" ageing
  const NOTICE_REFRESH_MS = 30 * 60 * 1000; // same cadence as the classic sidebar
  const OPTIONS_HASH = 'page-usage';

  const I18N = {
    ko: {
      brand: 'Claude Tuner',
      mode_credit: 'Duet 크레딧으로 작동 중',
      mode_plan: '플랜 한도로 작동 중',
      mode_extra: '추가 사용으로 작동 중',
      mode_unknown: '지금 무엇으로 처리되는지 확인하지 못했어요',
      plan_body_day: '오늘 Duet 크레딧을 다 썼어요. {t}부터 다시 크레딧으로 처리돼요.',
      plan_body_week: '이번 주 Duet 크레딧을 다 썼어요. {t}부터 다시 크레딧으로 처리돼요.',
      plan_body_other: '지금은 Duet 크레딧을 쓸 수 없어요.',
      day_label: '오늘',
      week_label: '이번 주',
      day_sub: '24시간 한도 {limit} · {t}에 다시 채워짐',
      day_sub_nt: '24시간 한도 {limit}',
      week_sub: '주간 한도 {limit} · {t} 초기화',
      week_sub_nt: '주간 한도 {limit}',
      credit_left: '남은 Duet 크레딧',
      rel_min: '{n}분 뒤 리셋',
      rel_hour: '{n}시간 뒤 리셋',
      rel_day: '{n}일 뒤 리셋',
      plan_week: '플랜 주간 사용률',
      day_row: '오늘',
      week_row: '이번 주',
      left_of: '{v} / {limit}',
      promo_end: '프로모션 {d} 종료',
      chip_credit: '크레딧',
      chip_warn: '곧 플랜 전환',
      chip_warn_extra: '곧 추가 사용 전환',
      chip_plan: '플랜 한도',
      chip_extra: '추가 사용',
      chip_unknown: '확인 불가',
      chip_today: '오늘',
      chip_week: '이번 주',
      chip_plan_week: '플랜 주간',
      chip_used: '{v}% 사용',
      chip_credit_back: '크레딧',
      chip_back: '{t} 복귀',
      tip: 'Duet 작업은 크레딧을 먼저 쓰고, 오늘 한도({d})나 이번 주 한도({w})를 다 쓰면 플랜 한도로 넘어가요. 누르면 Claude 사용량 설정이 열려요.',
      tip_week_only: 'Duet 작업은 크레딧을 먼저 쓰고, 이번 주 한도({w})를 다 쓰면 플랜 한도로 넘어가요. 누르면 Claude 사용량 설정이 열려요.',
      tip_extra: 'Duet 작업은 크레딧을 먼저 쓰고, 오늘 한도({d})나 이번 주 한도({w})를 다 쓰면 — 플랜 한도도 다 써서 — 추가 사용량으로 넘어가요. 누르면 Claude 사용량 설정이 열려요.',
      tip_week_only_extra: 'Duet 작업은 크레딧을 먼저 쓰고, 이번 주 한도({w})를 다 쓰면 — 플랜 한도도 다 써서 — 추가 사용량으로 넘어가요. 누르면 Claude 사용량 설정이 열려요.',
      tip_brand: 'Claude Tuner가 계산한 값 · {ago}',
      ago_now: '방금 확인',
      ago_min: '{n}분 전 확인',
      ago_hour: '{n}시간 전 확인',
      settings: 'Claude Tuner 설정',
      notices: '공지사항',
      dashboard: 'Claude Tuner 대시보드',
      ring_day: '오늘 남은 크레딧 {v} / {limit}',
      ring_week: '이번 주 남은 크레딧 {v} / {limit}',
    },
    en: {
      brand: 'Claude Tuner',
      mode_credit: 'Running on Duet credit',
      mode_plan: 'Running on plan limits',
      mode_extra: 'Running on extra usage',
      mode_unknown: "Couldn't tell what Duet is using now",
      plan_body_day: "Today's Duet credit is used up. Back on credit: {t}.",
      plan_body_week: "This week's Duet credit is used up. Back on credit: {t}.",
      plan_body_other: 'Duet credit is not available right now.',
      day_label: 'Today',
      week_label: 'Week',
      day_sub: '24-hour cap {limit} · refills {t}',
      day_sub_nt: '24-hour cap {limit}',
      week_sub: 'Weekly cap {limit} · resets {t}',
      week_sub_nt: 'Weekly cap {limit}',
      credit_left: 'Duet credit left',
      rel_min: 'resets in {n}m',
      rel_hour: 'resets in {n}h',
      rel_day: 'resets in {n}d',
      plan_week: 'Plan weekly usage',
      day_row: 'Today',
      week_row: 'Week',
      left_of: '{v} / {limit}',
      promo_end: 'Promotion ends {d}',
      chip_credit: 'Credit',
      chip_warn: 'Plan soon',
      chip_warn_extra: 'Extra usage soon',
      chip_plan: 'Plan limits',
      chip_extra: 'Extra usage',
      chip_unknown: 'Unknown',
      chip_today: 'Today',
      chip_week: 'Week',
      chip_plan_week: 'Plan week',
      chip_used: '{v}% used',
      chip_credit_back: 'Credit',
      chip_back: 'back {t}',
      tip: "Duet work uses the credit first. Once today's cap ({d}) or this week's ({w}) is spent, it moves to your plan limits. Click to open Claude's usage settings.",
      tip_week_only: "Duet work uses the credit first. Once this week's cap ({w}) is spent, it moves to your plan limits. Click to open Claude's usage settings.",
      tip_extra: "Duet work uses the credit first. Once today's cap ({d}) or this week's ({w}) is spent, it moves to extra usage, since your plan limits are used up too. Click to open Claude's usage settings.",
      tip_week_only_extra: "Duet work uses the credit first. Once this week's cap ({w}) is spent, it moves to extra usage, since your plan limits are used up too. Click to open Claude's usage settings.",
      tip_brand: 'Calculated by Claude Tuner · {ago}',
      ago_now: 'checked just now',
      ago_min: 'checked {n} min ago',
      ago_hour: 'checked {n} h ago',
      settings: 'Claude Tuner settings',
      notices: 'Announcements',
      dashboard: 'Claude Tuner dashboard',
      ring_day: 'Credit left today {v} of {limit}',
      ring_week: 'Credit left this week {v} of {limit}',
    },
  };

  let _lang = 'en';
  let _sidebarOn = null; // null until the settings read lands
  let _inputOn = null;
  let _rec = null;
  let _notices = [];
  let _lastSeenId = null;

  const _guard = CORE.createInstanceGuard ? CORE.createInstanceGuard('__ctDuetGen', releaseInstance) : null;
  const isCurrent = () => (_guard ? _guard.isCurrent() : true);
  const ctSetInterval = (fn, ms) => (_guard ? _guard.setInterval(fn, ms) : setInterval(fn, ms));

  const esc = (v) => CORE.escapeHtml(v);
  function t(key, vars) {
    const table = I18N[_lang] || I18N.en;
    let s = table[key] ?? I18N.en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
    return s;
  }
  const money = (v) => CORE.formatDuetDollars(v);
  const when = (ms) => (ms == null ? '' : CORE.formatResetAbsolute(new Date(ms).toISOString(), _lang, { compact: true }));
  function promoDate(ms) {
    const d = new Date(ms);
    return _lang === 'ko' ? `${d.getMonth() + 1}월 ${d.getDate()}일`
      : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  // 「2시간 뒤 리셋」 / 「4.3일 뒤 리셋」 — the time left at a glance (the absolute time stays on hover).
  function untilReset(ms) {
    if (ms == null) return '';
    const min = Math.ceil((ms - Date.now()) / 60000);
    if (min <= 0) return '';
    if (min < 60) return t('rel_min', { n: min });
    if (min < 24 * 60) return t('rel_hour', { n: Math.round(min / 60) });
    return t('rel_day', { n: (Math.round(min / 144) / 10).toFixed(1) });
  }
  function ago(ms) {
    const min = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (min < 1) return t('ago_now');
    if (min < 60) return t('ago_min', { n: min });
    return t('ago_hour', { n: Math.floor(min / 60) });
  }

  const onDuetPage = () => DUET_PATH_RE.test(location.pathname);
  function isDark() {
    const html = document.documentElement;
    if (html.classList.contains('dark') || html.getAttribute('data-mode') === 'dark') return true;
    // Duet's root carries no dark marker of its own (data-theme="claude"), so read the page's
    // painted background; a transparent one says nothing and falls through to the OS scheme.
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(document.body).backgroundColor || '');
    if (m && (m[4] === undefined || Number(m[4]) > 0.5)) return (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000 < 128;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function currentView() {
    const orgId = CORE.getClaudeActiveOrgId ? CORE.getClaudeActiveOrgId() : null;
    return CORE.duetCreditView(_rec, { orgId });
  }

  // Tone of a remaining fraction: green, amber under the warning line, gray when spent.
  const tone = (frac) => (frac <= 0.0001 ? 'x' : frac < 0.1 ? 'a' : 'g');
  function ring(frac, cls, label) {
    const p = Math.round(Math.max(0, Math.min(1, frac)) * 100);
    // A sliver stays visible while anything is left (3% reads as empty otherwise).
    const shown = p === 0 && frac > 0 ? 4 : p === 0 ? 0 : Math.max(p, 4);
    return `<span class="${PREFIX}-ring ${PREFIX}-${cls}" style="--p:${shown}" role="img" aria-label="${esc(label)}"></span>`;
  }
  const dotClass = (v) => (v.mode === 'credit' ? (v.warn ? 'a' : 'g') : v.mode === 'unknown' ? 'x' : 'a');

  function logoHtml(utm) {
    let url = '';
    try { url = chrome.runtime.getURL('icons/icon16.png'); } catch { /* context dead */ }
    return `<a class="${PREFIX}-logo-link" href="${SITE_URL}/dashboard/?utm_source=${utm}" target="_blank" rel="noopener" title="${esc(t('dashboard'))}">`
      + (url ? `<img class="${PREFIX}-logo" src="${esc(url)}" alt="Claude Tuner">` : '') + '</a>';
  }

  // ── Sidebar card ──────────────────────────────────────────────────────────────────────────────
  const BELL_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>';
  const GEAR_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>';

  function buildCard() {
    const panel = document.createElement('div');
    panel.id = CARD_ID;
    panel.className = `${PREFIX}-card`;
    panel.innerHTML = `
      <div class="${PREFIX}-header">
        ${logoHtml('duet_sidebar')}
        <span class="${PREFIX}-title">${esc(t('brand'))}</span>
        <span class="${PREFIX}-actions">
          <button type="button" class="${PREFIX}-icon-btn ${PREFIX}-bell-btn" title="${esc(t('notices'))}" aria-label="${esc(t('notices'))}">${BELL_SVG}<span class="${PREFIX}-bell-badge" id="${PREFIX}-bell-badge" style="display:none"></span></button>
          <button type="button" class="${PREFIX}-icon-btn ${PREFIX}-settings-btn" title="${esc(t('settings'))}" aria-label="${esc(t('settings'))}">${GEAR_SVG}</button>
        </span>
      </div>
      <div class="${PREFIX}-content" id="${PREFIX}-content"></div>
      <div class="${PREFIX}-notice" id="${PREFIX}-notice" style="display:none"></div>`;
    panel.querySelector(`.${PREFIX}-bell-btn`).addEventListener('click', () => {
      window.open(NOTICE_BASE + _lang + '?utm_source=duet_sidebar', '_blank');
      if (_notices.length > 0) {
        _lastSeenId = _notices[0].id;
        try { chrome.storage.local.set({ ct_last_seen_notice_id: _lastSeenId }); } catch { /* context dead */ }
        updateBell();
      }
    });
    panel.querySelector(`.${PREFIX}-settings-btn`).addEventListener('click', openSettings);
    return panel;
  }
  function openSettings() {
    try { chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS', hash: OPTIONS_HASH }); } catch { /* context dead */ }
  }

  // Compact on purpose (the rail is narrow and the account row sits right under it): one line per
  // budget, the reset time on hover, the promotion end only in its last week.
  function cardBodyHtml(v) {
    const promoSoon = v.endsAt && v.endsAt - Date.now() < PROMO_SOON_MS;
    const promoTitle = v.endsAt ? t('promo_end', { d: promoDate(v.endsAt) }) : '';
    const parts = [`<div class="${PREFIX}-mode" title="${esc(promoTitle)}"><span class="${PREFIX}-dot ${PREFIX}-${dotClass(v)}"></span><span>${esc(t('mode_' + v.mode))}</span></div>`];
    const pct = (frac) => Math.round(Math.max(0, Math.min(1, frac)) * 100);
    const line = (label, value, limit, frac, cls, title, resetsAt) => `
      <div class="${PREFIX}-line" title="${esc(title)}"><span>${esc(label)}${untilReset(resetsAt) ? `<i class="${PREFIX}-rel"> · ${esc(untilReset(resetsAt))}</i>` : ''}</span><span><b>${esc(value)}</b>${limit ? `<i> / ${esc(limit)}</i>` : ''}</span></div>
      <div class="${PREFIX}-bar"><i class="${PREFIX}-${cls}" style="width:${pct(frac)}%"></i></div>`;
    const daySub = (d) => (d.resetsAt ? t('day_sub', { limit: money(d.limit), t: when(d.resetsAt) }) : t('day_sub_nt', { limit: money(d.limit) }));
    const weekSub = (w) => (w.resetsAt ? t('week_sub', { limit: money(w.limit), t: when(w.resetsAt) }) : t('week_sub_nt', { limit: money(w.limit) }));
    if (v.mode === 'plan' || v.mode === 'extra') {
      const weekOut = v.week.remaining < 0.005;
      const body = v.backAt ? t(weekOut ? 'plan_body_week' : 'plan_body_day', { t: when(v.backAt) }) : t('plan_body_other');
      parts.push(`<div class="${PREFIX}-note">${esc(body)}</div>`);
      if (v.planWeek != null) parts.push(line(t('plan_week'), `${Math.round(v.planWeek)}%`, '', v.planWeek / 100, 'a', '', v.planWeekResetsAt));
      const left = [];
      if (v.day) left.push(`${t('day_row')} ${t('left_of', { v: money(v.day.remaining), limit: money(v.day.limit) })}`);
      left.push(`${t('week_row')} ${t('left_of', { v: money(v.week.remaining), limit: money(v.week.limit) })}`);
      parts.push(`<div class="${PREFIX}-row" title="${esc(t('credit_left'))}">${esc(left.join(' · '))}</div>`);
    } else {
      if (v.day) parts.push(line(t('day_label'), money(v.day.remaining), money(v.day.limit), v.day.frac, tone(v.day.frac), daySub(v.day), v.day.resetsAt));
      parts.push(line(t('week_label'), money(v.week.remaining), money(v.week.limit), v.week.frac, tone(v.week.frac), weekSub(v.week), v.week.resetsAt));
    }
    if (promoSoon) parts.push(`<div class="${PREFIX}-row">${esc(promoTitle)}</div>`);
    return parts.join('');
  }

  function foldSummaryHtml(v) {
    const rings = [];
    if (v.mode === 'plan' || v.mode === 'extra') {
      if (v.planWeek != null) rings.push(`${ring(v.planWeek / 100, 'a', t('plan_week'))}${esc(Math.round(v.planWeek) + '%')}`);
    } else {
      if (v.day) rings.push(`${ring(v.day.frac, tone(v.day.frac), t('ring_day', { v: money(v.day.remaining), limit: money(v.day.limit) }))}${esc(money(v.day.remaining))}`);
      rings.push(`${ring(v.week.frac, tone(v.week.frac), t('ring_week', { v: money(v.week.remaining), limit: money(v.week.limit) }))}${esc(money(v.week.remaining))}`);
    }
    return `<span class="${PREFIX}-dot ${PREFIX}-${dotClass(v)}"></span>`
      + rings.map((r) => `<span class="${PREFIX}-sum-part">${r}</span>`).join('<span class="ct-fold-sep">·</span>');
  }

  function renderCard(v) {
    const foot = document.querySelector(RAIL_FOOT_SEL);
    let card = document.getElementById(CARD_ID);
    if (!v || !_sidebarOn || !onDuetPage() || !foot) { if (card) card.remove(); return; }
    if (!card || card.nextElementSibling !== foot) {
      if (card) card.remove();
      card = buildCard();
      foot.parentElement.insertBefore(card, foot);
    }
    card.classList.toggle(`${PREFIX}-dark`, isDark());
    const html = cardBodyHtml(v);
    const content = card.querySelector(`#${PREFIX}-content`);
    if (content.innerHTML !== html) content.innerHTML = html;
    if (CORE.renderSidebarFold) {
      CORE.renderSidebarFold(card, card.querySelector(`.${PREFIX}-header`), {
        site: FOLD_SITE, prefix: PREFIX, data: null, lang: _lang,
        unseen: CORE.getUnseenCount ? CORE.getUnseenCount(_notices, _lastSeenId) : 0,
        onToggle: render, summaryHtml: foldSummaryHtml(v),
      });
    }
    updateBell();
    renderNotice();
  }

  function updateBell() {
    if (CORE.renderBellBadge) CORE.renderBellBadge(document.getElementById(`${PREFIX}-bell-badge`), _notices, _lastSeenId);
  }
  function renderNotice() {
    if (!CORE.renderSidebarNotice) return;
    CORE.renderSidebarNotice(document.getElementById(`${PREFIX}-notice`), {
      getNotices: () => _notices, lang: _lang, prefix: PREFIX, textClass: '', closeClass: '',
      utm: 'duet_sidebar', isCurrent, rerender: renderNotice,
    });
  }
  async function fetchNotices() {
    if (!isCurrent() || !_sidebarOn || !CORE.fetchAnnouncements) return;
    try {
      const fresh = await CORE.fetchAnnouncements(_lang, chrome.runtime.getManifest().version);
      if (!isCurrent()) return;
      _notices = fresh;
      render();
    } catch { /* keep last-known notices */ }
  }

  // ── Composer chip ─────────────────────────────────────────────────────────────────────────────
  function chipHtml(v) {
    const label = v.mode === 'credit' ? (v.warn ? (v.next === 'extra' ? 'chip_warn_extra' : 'chip_warn') : 'chip_credit') : 'chip_' + v.mode;
    const item = (r, small, value) => `<span class="${PREFIX}-it">${r}<small>${esc(small)}</small>${esc(value)}</span>`;
    const items = [];
    if (v.mode === 'plan' || v.mode === 'extra') {
      if (v.planWeek != null) items.push(item(ring(v.planWeek / 100, 'a', t('plan_week')), t('chip_plan_week'), t('chip_used', { v: Math.round(v.planWeek) })));
      if (v.backAt) items.push(item(ring(0, 'x', t('chip_credit_back')), t('chip_credit_back'), t('chip_back', { t: when(v.backAt) })));
    } else {
      if (v.day) items.push(item(ring(v.day.frac, tone(v.day.frac), t('ring_day', { v: money(v.day.remaining), limit: money(v.day.limit) })), t('chip_today'), money(v.day.remaining)));
      items.push(item(ring(v.week.frac, tone(v.week.frac), t('ring_week', { v: money(v.week.remaining), limit: money(v.week.limit) })), t('chip_week'), money(v.week.remaining)));
    }
    const toneCls = chipTone(v);
    return `<span class="${PREFIX}-chip-mode ${PREFIX}-tone-${toneCls}">${esc(t(label))}</span>` + items.join('');
  }
  const chipTone = (v) => (v.mode === 'credit' && !v.warn ? 'ok' : v.mode === 'unknown' ? 'na' : 'warn');
  function tipText(v) {
    // Same next budget as the chip (#3618): plan spent + extra usage on → the credit falls through to extra usage.
    const sfx = v.next === 'extra' ? '_extra' : '';
    const body = v.day ? t('tip' + sfx, { d: money(v.day.limit), w: money(v.week.limit) }) : t('tip_week_only' + sfx, { w: money(v.week.limit) });
    return { body, brand: t('tip_brand', { ago: ago(v.observedAt) }) };
  }

  // The composer columns (input card + chin): each textarea's ancestor two levels under its
  // wrapper. A session opened from a channel adds a second composer next to the channel's.
  function composerColumns() {
    const cols = [];
    for (const wrap of document.querySelectorAll(COMPOSER_SEL)) {
      let e = wrap.querySelector('textarea, [contenteditable="true"]');
      while (e && e.parentElement && e.parentElement.parentElement !== wrap) e = e.parentElement;
      if (e && e.parentElement && e.parentElement.parentElement === wrap && !cols.includes(e)) cols.push(e);
    }
    return cols;
  }
  // A row is in place when it sits right under its column's input card and holds a chip.
  function chipRowOk(row, cols) {
    return cols.includes(row.parentElement) && row.previousElementSibling === row.parentElement.firstElementChild
      && !!row.querySelector(`:scope > .${CHIP_CLASS}`);
  }
  function chipsInPlace(cols) {
    const rows = [...document.querySelectorAll(`.${CHIP_ROW_CLASS}`)];
    return rows.length === cols.length && rows.every((r) => chipRowOk(r, cols));
  }
  function removeChip() {
    document.querySelectorAll(`.${CHIP_ROW_CLASS}, .${CHIP_CLASS}`).forEach((n) => n.remove());
    hideTip();
  }

  function renderChip(v) {
    const cols = composerColumns();
    if (!v || !_inputOn || !onDuetPage() || !cols.length) { removeChip(); return; }
    // Drop rows whose composer went away or that drifted out of place.
    for (const r of document.querySelectorAll(`.${CHIP_ROW_CLASS}`)) if (!chipRowOk(r, cols)) r.remove();
    for (const col of cols) {
      // Right under the input card (the column's first child), above the chin.
      const inputBox = col.firstElementChild;
      let row = inputBox.nextElementSibling;
      if (!row || !row.classList.contains(CHIP_ROW_CLASS)) {
        row = document.createElement('div');
        row.className = CHIP_ROW_CLASS;
        inputBox.after(row);
      }
      let chip = row.querySelector(`:scope > .${CHIP_CLASS}`);
      if (!chip) {
        // A wrapper, not one button: the logo is its own link (dashboard), and a link inside a
        // button is invalid markup that screen readers announce as one control.
        chip = document.createElement('span');
        chip.innerHTML = `<span class="${PREFIX}-brand">${logoHtml('duet_input')}<span>Tuner</span></span>`
          + `<button type="button" class="${PREFIX}-chip-main"></button>`;
        const main = chip.querySelector(`.${PREFIX}-chip-main`);
        main.addEventListener('click', () => window.open(SETTINGS_USAGE_URL, '_blank', 'noopener'));
        main.addEventListener('mouseenter', () => showTip(chip));
        main.addEventListener('focus', () => showTip(chip));
        main.addEventListener('mouseleave', hideTip);
        main.addEventListener('blur', hideTip);
        row.appendChild(chip);
      }
      chip.className = `${CHIP_CLASS} ${PREFIX}-chip-${chipTone(v)}` + (isDark() ? ` ${PREFIX}-dark` : '');
      const main = chip.querySelector(`.${PREFIX}-chip-main`);
      const html = chipHtml(v);
      if (main.innerHTML !== html) main.innerHTML = html;
      chip._ctTip = tipText(v);
      if (_tipChip === chip) showTip(chip);   // an open tooltip follows the chip it describes (R2-B2)
      main.setAttribute('aria-label', `${t('brand')}: ${t('mode_' + v.mode)}. ${chip._ctTip.body}`);
    }
  }

  // The chip the open tooltip points at: a session pane closing takes its chip with it.
  let _tipChip = null;
  function showTip(chip) {
    const tip0 = chip && chip._ctTip;
    if (!tip0) return;
    _tipChip = chip;
    let tip = document.getElementById(TIP_ID);
    if (!tip) {
      tip = document.createElement('div');
      tip.id = TIP_ID;
      tip.className = `${PREFIX}-tip`;
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);
    }
    tip.innerHTML = `${esc(tip0.body)}<div class="${PREFIX}-tip-brand">${logoHtml('duet_input')}<span>${esc(tip0.brand)}</span></div>`;
    const r = chip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.round(r.left))}px`;
    tip.style.top = '0px';
    tip.classList.add(`${PREFIX}-tip-on`);
    // Above the chip: the composer sits at the bottom of the viewport.
    tip.style.top = `${Math.max(8, Math.round(r.top - tip.offsetHeight - 8))}px`;
  }
  function hideTip() {
    _tipChip = null;
    const tip = document.getElementById(TIP_ID);
    if (tip) tip.classList.remove(`${PREFIX}-tip-on`);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────────────────────────
  let _hasView = false; // last render had something to draw — the mutation path re-mounts only then
  let _renderedPath = null; // SPA navigation is noticed as a path change on the next mutation
  function render() {
    if (!isCurrent() || _sidebarOn === null) return;
    const v = onDuetPage() ? currentView() : null;
    _hasView = !!v;
    _renderedPath = location.pathname;
    renderCard(v);
    renderChip(v);
  }

  let _schemeMq = null;
  function onSchemeChange() { if (isCurrent()) render(); }
  function releaseInstance() {
    document.getElementById(CARD_ID)?.remove();
    removeChip();
    document.getElementById(TIP_ID)?.remove();
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context dead */ }
    try { _schemeMq?.removeEventListener('change', onSchemeChange); } catch { /* old engine */ }
  }

  // The rail and composer re-render on navigation and on their own state; re-mount on a frame
  // after DOM changes, at most once per frame.
  let _pending = false;
  function schedule() {
    if (_pending) return;
    _pending = true;
    requestAnimationFrame(() => {
      _pending = false;
      if (!isCurrent()) { if (_guard) _guard.teardown(); return; }
      // Navigating onto /duet, or the rail / composer re-rendering away our nodes.
      const arrived = location.pathname !== _renderedPath;
      const needCard = _hasView && _sidebarOn && !document.getElementById(CARD_ID) && document.querySelector(RAIL_FOOT_SEL);
      // Missing, or no longer right under the input card (the composer re-rendered around it).
      // One per composer (channel + open session pane); a row left without its composer goes too.
      const needChip = _hasView && _inputOn && !chipsInPlace(composerColumns());
      if (_tipChip && !_tipChip.isConnected) hideTip();
      const offPage = !onDuetPage() && (document.getElementById(CARD_ID) || document.querySelector(`.${CHIP_ROW_CLASS}`));
      if (arrived || needCard || needChip || offPage) render();
    });
  }

  function onStorageChanged(changes, area) {
    if (!isCurrent()) return;
    if (CORE.syncSidebarFoldChange && CORE.syncSidebarFoldChange(changes, area)) render();
    if (area === 'local' && changes[STORE_KEY]) { _rec = changes[STORE_KEY].newValue || null; render(); }
    // Notices read in the classic claude.ai sidebar (same key) → the bell here follows.
    if (area === 'local' && changes.ct_last_seen_notice_id) { _lastSeenId = changes.ct_last_seen_notice_id.newValue ?? null; render(); }
    if (area !== 'sync') return;
    let hit = false;
    if (changes.duetSidebarUsageEnabled) { _sidebarOn = changes.duetSidebarUsageEnabled.newValue !== false; hit = true; if (_sidebarOn) fetchNotices(); }
    if (changes.duetInputUsageEnabled) { _inputOn = changes.duetInputUsageEnabled.newValue !== false; hit = true; }
    if (changes.lang) { const l = changes.lang.newValue; _lang = l === 'auto' || !l ? CORE.detectLang() : l; hit = true; }
    if (hit) render();
  }

  function init() {
    chrome.storage.local.get({ ct_last_seen_notice_id: null, [STORE_KEY]: null }, (local) => {
      if (!isCurrent()) return;
      _lastSeenId = local.ct_last_seen_notice_id;
      _rec = local[STORE_KEY];
      chrome.storage.sync.get({ lang: 'auto', duetSidebarUsageEnabled: true, duetInputUsageEnabled: true }, (cfg) => {
        if (!isCurrent()) return;
        _lang = cfg.lang === 'auto' ? CORE.detectLang() : cfg.lang;
        const enable = () => {
          if (!isCurrent()) return;
          // A settings change that landed during the reads already decided — keep it.
          if (_sidebarOn === null) _sidebarOn = cfg.duetSidebarUsageEnabled !== false;
          if (_inputOn === null) _inputOn = cfg.duetInputUsageEnabled !== false;
          render();
          fetchNotices();
        };
        // The fold state is read before the first mount so a folded card does not paint open first.
        if (CORE.loadSidebarFold) CORE.loadSidebarFold(enable); else enable();
      });
    });
    chrome.storage.onChanged.addListener(onStorageChanged);
    const obs = new MutationObserver(schedule);
    if (_guard) _guard.addObserver(obs);
    obs.observe(document.body, { childList: true, subtree: true });
    // Theme switches (claude.ai's own setting or the OS scheme) repaint at once, not on the next tick.
    const themeObs = new MutationObserver(render);
    if (_guard) _guard.addObserver(themeObs);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-mode', 'style'] });
    try { _schemeMq = window.matchMedia('(prefers-color-scheme: dark)'); _schemeMq.addEventListener('change', onSchemeChange); } catch { /* old engine */ }
    ctSetInterval(render, RERENDER_MS);
    ctSetInterval(fetchNotices, NOTICE_REFRESH_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
