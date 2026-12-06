// ui/skills-banner.js — claude.ai's own Skills page (since 2026-12-03 the 「플러그인」 page, /plugins — #3115; before, Customize →
// Skills) gets one slim 「팀 스킬」 band (#2771 entry
// points): 「팀 스킬 둘러보기 ↗」 · 「내 스킬 팀에 공유 ↗」 · ✕. The place people think about skills is where the team's are.
//
// Shown only when the signed-in account's org has team skills (background `skill_orgs`, cached there), and closable for
// good (chrome.storage.local). Links only: it never reads or changes anything of the claude.ai account. The band lives in a
// shadow root (the site's CSS cannot reach it) and is put back when the SPA re-renders the page.
(() => {
  const HOST_ID = 'ct-skills-banner-host';
  const MSG = 'ct_prompts';                          // bg/prompts.js PROMPTS_MSG
  const PATH_RE = /^\/customize\/skills(\/|$)/;      // the OLD Skills page (탐색 · 내 항목 · a skill's page) — kept in case it returns
  // 2026-12-03 (#3115): claude.ai folded Skills into one 「플러그인」 page — /customize/skills now redirects to /plugins, whose
  // filters are 전체 (no query) · 커넥터 (?filter=connectors-only) · Skills (?filter=skills-only). The band shows on that
  // page itself (not a plugin's own page under /plugins/…), except the connectors-only view, which lists no skills.
  const PLUGINS_PATH_RE = /^\/plugins\/?$/;
  const FILTER_PARAM = 'filter';
  const CONNECTORS_ONLY = 'connectors-only';
  /** How far above the page title the sticky page header may sit (h1 → header → … → sticky block, 3 levels on 2026-12-03). */
  const STICKY_SEARCH_DEPTH = 6;
  const HIDDEN_KEY = 'skillsBannerHidden';           // chrome.storage.local: closed with ✕
  const CHECK_MS = 1500;                             // SPA navigation / re-render check
  const REASK_TICKS = 20;                            // on the Skills page, ask the background again every ~30s (cached there)
  const ANCHOR_TEXT = 'Skills';                      // the page's visually hidden <h2> (same text in every UI language, 2026-11-02)
  const STR = {
    ko: { title: '팀 스킬', one: '{org} 팀원들이 나눈 스킬을 둘러보거나, 내가 만든 스킬을 팀에 공유하세요.', many: '팀원들이 나눈 스킬을 둘러보거나, 내가 만든 스킬을 팀에 공유하세요.', browse: '팀 스킬 둘러보기 ↗', share: '내 스킬 팀에 공유 ↗', close: '닫기 (다시 안 보기)' },
    en: { title: 'Team skills', one: 'Browse the skills your {org} teammates share, or share one you made.', many: 'Browse the skills your teammates share, or share one you made.', browse: 'Browse team skills ↗', share: 'Share my skill ↗', close: 'Close (do not show again)' },
  };
  const lang = /^ko/i.test(document.documentElement.lang || navigator.language || '') ? 'ko' : 'en';
  const t = (k) => STR[lang][k];

  // A re-injection (extension update, or a panel revive into a tab where this still runs) stops the previous instance in this
  // world — its timer and listener too, not only its band (Codex R1-B5) — and removes any band left in the page.
  const INSTANCE_KEY = '__ctSkillsBanner';
  try { if (globalThis[INSTANCE_KEY]) globalThis[INSTANCE_KEY].stop(); } catch { /* a dead instance */ }
  document.querySelectorAll('#' + HOST_ID).forEach((h) => h.remove());

  let orgs = null;        // null = not asked yet · [] = nothing to show
  let asking = false;
  let hidden = null;      // null = not read yet
  let timer = 0;
  let ticksSinceAsk = 0;
  let stopped = false;     // stop() ran (a newer instance took over): a late answer must not draw (R3 follow-up)
  let shownSent = false;   // GA banner_shown: once per visit to the Skills page
  let shownKey = '';       // the orgs the band on screen was built for — another answer rebuilds it (Codex R1-B2)
  const orgsKey = (list) => JSON.stringify((list || []).map((o) => [o.id, o.name]));

  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  const send = (msg) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage({ type: MSG, ...msg }, (r) => { void chrome.runtime.lastError; resolve(r || null); }); } catch { resolve(null); }
  });
  const track = (src) => { send({ op: 'track', event: 'skills_entry', params: { site: 'claude', src } }); };

  const onPluginsPage = () => PLUGINS_PATH_RE.test(location.pathname)
    && new URLSearchParams(location.search).get(FILTER_PARAM) !== CONNECTORS_ONLY;
  const onSkillsPage = () => PATH_RE.test(location.pathname) || onPluginsPage();

  /**
   * The element the band goes right after, and whether it spans the page (needs its own width) — null while not rendered.
   * Old page: its hidden 「Skills」 heading, inside the content column. Plugins page: the page header block. That block is
   * sticky (it stays on screen while the list scrolls), so the band goes AFTER the sticky block, not into it — a band inside
   * would follow every scroll. The title is found by tag, not text: 「플러그인」/「Plugins」 changes with the UI language.
   */
  function placement() {
    if (PATH_RE.test(location.pathname)) {
      const h = [...document.querySelectorAll('main h2')].find((x) => x.textContent.trim() === ANCHOR_TEXT) || null;
      return h ? { ref: h, wide: false } : null;
    }
    const header = document.querySelector('main h1')?.closest('header');
    if (!header) return null;
    let ref = header;
    for (let el = header, i = 0; el && el !== document.body && i < STICKY_SEARCH_DEPTH; el = el.parentElement, i++) {
      if (getComputedStyle(el).position === 'sticky') { ref = el; break; }
    }
    return { ref, wide: ref !== header };
  }

  function build(wide) {
    const host = document.createElement('div');
    host.id = HOST_ID;
    if (wide) host.dataset.wide = '1';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    // `wide`: the band sits between full-width blocks of the plugins page — keep it in the page's content width
    // (the site's column: max-w-5xl = 64rem, px-4 → md:px-8, 2026-12-03). On a wrapper INSIDE the shadow root: a `:host`
    // rule loses to the site's own CSS on the host element (measured: the band ran edge to edge).
    style.textContent = `
      .w { max-width: 64rem; margin: 0 auto; padding: 0 1rem; box-sizing: border-box; }
      @media (min-width: 768px) { .w { padding: 0 2rem; } }
      .b { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 12px 0 4px; padding: 10px 12px;
           border: 1px solid rgba(13,148,136,.35); border-radius: 12px; background: rgba(13,148,136,.10); color: inherit;
           font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; }
      .ico { flex: none; color: #14b8a6; }
      .txt { flex: 1 1 260px; min-width: 0; }
      .ttl { font-weight: 700; margin-right: 6px; }
      button { font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; border-radius: 8px; padding: 5px 10px;
               border: 1px solid rgba(13,148,136,.55); background: transparent; color: inherit; white-space: nowrap; }
      button:hover { background: rgba(13,148,136,.18); }
      button.x { border-color: transparent; padding: 4px 8px; opacity: .7; }
      button.x:hover { opacity: 1; }`;
    const box = document.createElement('div');
    box.className = 'b';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', t('title'));
    box.innerHTML = '<svg class="ico" width="18" height="18" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8.9 3.8 5.4 8.6h2.5l-.8 3.6 3.5-4.8H8.1z" fill="currentColor"/></svg>';
    const txt = document.createElement('div');
    txt.className = 'txt';
    const ttl = document.createElement('span');
    ttl.className = 'ttl';
    ttl.textContent = t('title');
    txt.appendChild(ttl);
    // The org name is server text: textContent only.
    txt.appendChild(document.createTextNode(orgs.length === 1 ? t('one').replace('{org}', orgs[0].name) : t('many')));
    // Only a real click: the page's own script can reach an open shadow root and must not open tabs through us (Codex R1-B1).
    const mk = (cls, text, onClick) => {
      const b = document.createElement('button'); b.type = 'button'; if (cls) b.className = cls; b.textContent = text;
      b.addEventListener('click', (e) => { if (e.isTrusted) onClick(); });
      return b;
    };
    const browse = mk('', t('browse'), () => { track('banner_browse'); send({ op: 'open_skills', from: 'banner' }); });
    const share = mk('', t('share'), () => { track('banner_share'); send({ op: 'open_skills_share' }); });
    const close = mk('x', '✕', () => {
      hidden = true;
      track('banner_close');
      try { chrome.storage.local.set({ [HIDDEN_KEY]: Date.now() }); } catch { /* context dead */ }
      host.remove();
    });
    close.setAttribute('aria-label', t('close'));
    close.title = t('close');
    box.append(txt, browse, share, close);
    let outer = box;
    if (wide) { outer = document.createElement('div'); outer.className = 'w'; outer.appendChild(box); }
    root.append(style, outer);
    return host;
  }

  function tick() {
    if (!alive()) { clearInterval(timer); document.querySelectorAll('#' + HOST_ID).forEach((h) => h.remove()); return; }
    const here = onSkillsPage();
    const host = document.getElementById(HOST_ID);
    // Leaving the page forgets the answer: the next visit asks again (an account switch / logout is followed — Codex R1-B2).
    if (!here) { orgs = null; shownSent = false; if (host) host.remove(); return; }
    if (hidden !== false) { if (host) host.remove(); return; }
    if (!asking && (orgs === null || ++ticksSinceAsk >= REASK_TICKS)) {
      asking = true;
      ticksSinceAsk = 0;
      send({ op: 'skill_orgs' }).then((r) => { if (stopped) return; orgs = r && r.ok !== false && Array.isArray(r.orgs) ? r.orgs : []; asking = false; tick(); });
    }
    if (orgs === null) return;
    if (!orgs.length) { if (host) host.remove(); return; }
    const spot = placement();
    if (!spot || !spot.ref.parentElement) return;   // not rendered yet (or the page changed shape): try again next tick
    const key = orgsKey(orgs);
    if (host && host.isConnected && host.previousElementSibling === spot.ref && shownKey === key) return;
    if (host) host.remove();
    spot.ref.after(build(spot.wide));
    shownKey = key;
    if (!shownSent) { shownSent = true; track('banner_shown'); }
  }

  try {
    chrome.storage.local.get(HIDDEN_KEY, (o) => { void chrome.runtime.lastError; hidden = !!(o && o[HIDDEN_KEY]); tick(); });
  } catch { hidden = true; }
  // ✕ in another tab hides it here too.
  const onStorage = (changes, area) => {
    if (area === 'local' && changes[HIDDEN_KEY] && changes[HIDDEN_KEY].newValue) { hidden = true; tick(); }
  };
  try { chrome.storage.onChanged.addListener(onStorage); } catch { /* context dead */ }
  timer = setInterval(tick, CHECK_MS);
  globalThis[INSTANCE_KEY] = {
    stop() {
      stopped = true;
      clearInterval(timer);
      try { chrome.storage.onChanged.removeListener(onStorage); } catch { /* context dead */ }
      document.querySelectorAll('#' + HOST_ID).forEach((h) => h.remove());
    },
  };
})();
