// bg/prompts.js — the prompt picker's server proxy (#2038 in-page, docs/plans/prompt-inpage.md).
// The picker runs as a content script on claude.ai / chatgpt.com / gemini.google.com and cannot call
// the API itself (no host permission for api.claudetuner.com); it sends one message type here.
//
//   { type: 'ct_prompts', op, id?, body?, site?, lang? }  →  { ok, status, code?, data? }   (lang: store only, ko|en)
//   { type: 'ct_prompts', op: 'intro_claim' | 'intro_release', site }  →  { ok }   (the chip's once-per-site spotlight)
//
// 🔴 The ops are an ALLOW-LIST mapped to fixed method + path here — the content script never names a
// URL or method, so a page that manages to message us still reaches only these prompt routes.
// The server side is worker/src/routes/prompts.ts behind /api/ext (login-proven ext_token only).
import { getConfig, authedFetch, getAuthHeaders, isLoginProvenToken } from './storage.js';
import { extTokenEmailRaw } from './ext-token-claims.js';
import { PROVIDER_LABELS, SITE_TAB_PATTERNS } from './constants.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';
import { sendGAEvent } from './analytics.js';

export const PROMPTS_MSG = 'ct_prompts';
/** Where 「전체 보기」 and the login fallback go. */
export const PROMPTS_PAGE_URL = 'https://claudetuner.com/dashboard/prompts/';
/** Team skills (#2771 entry points): the page's skills view, and its 「스킬 등록」 form. `?from=` = where it was opened (GA). */
export const SKILLS_PAGE_URL = PROMPTS_PAGE_URL + '#skills';
const SKILLS_OPEN_URLS = {   // fixed addresses only — the message picks one by name, never sends a URL
  banner: PROMPTS_PAGE_URL + '?from=ext_banner#skills',
  picker: PROMPTS_PAGE_URL + '?from=ext_picker#skills',
  picker_empty: PROMPTS_PAGE_URL + '?from=ext_picker_empty#skills',   // #3048 the empty 「팀 스킬」 tab → the template cards
  banner_share: PROMPTS_PAGE_URL + '?from=ext_banner_share#skills/new',
};
/** chrome.storage.session { email, at, orgs } — which orgs of the signed-in account have team skills. */
const SKILL_ORGS_CACHE_KEY = 'skillOrgsCache';
const SKILL_ORGS_TTL_MS = 30 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SITES = ['claude', 'chatgpt', 'gemini'];
/** Spotlight keys beyond the per-site chip intro: the claude.ai 「팀 스킬」 first nudge (#2905) — once per browser. */
const INTRO_KEYS = [...SITES, 'claude_skills'];
const TEAM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 추천 languages the server filters on (`GET …/prompt-store?lang=`); anything else = no filter. */
const STORE_LANGS = ['ko', 'en'];
/** chrome.storage.local, one key per site: the chip's first-visit spotlight was shown there. */
const INTRO_KEY_PREFIX = 'promptChipIntro_';
/** Spotlight claims are serialized here: check-and-mark per site with nothing in between (no compare-and-set in storage). */
let introChain = Promise.resolve();
export function introOp(message) {
  const site = INTRO_KEYS.includes(message.site) ? message.site : null;
  if (!site) return Promise.resolve({ ok: false });
  const key = INTRO_KEY_PREFIX + site;
  const run = introChain.then(async () => {
    if (message.op === 'intro_release') { await chrome.storage.local.remove(key); return { ok: true }; }
    const o = await chrome.storage.local.get(key);
    if (o[key]) return { ok: false };
    await chrome.storage.local.set({ [key]: Date.now() });
    return { ok: true };
  });
  introChain = run.catch(() => {});
  return run;
}

/**
 * The picker's per-browser prefs (2026-12-08, #3266): the sort chosen per tab, and when each prompt was last used
 * HERE (the server records only the day a 추천 row was taken, and nothing at all for 내 프롬프트).
 * 🔴 **One writer, serialized — exactly like introOp above, and for the same reason.** Every page we run in holds
 * its own copy in memory, so a read-modify-write in the page loses whatever another page wrote in between: storage
 * has no compare-and-set (Codex R1-B1, twice). The page only asks.
 * Which sort each TAB offers stays in the picker (a UI rule); these are flat allowlists so nothing else can land here.
 */
const SORT_PREF_KEY = 'promptPickerSort';
const USES_KEY = 'promptPickerUses';
const USES_MAX = 300;
const PREF_TABS = ['mine', 'store', 'team'];
const PREF_SORTS = ['used', 'saved', 'title', 'popular', 'new'];
let prefsChain = Promise.resolve();
export function prefsOp(message) {
  const run = prefsChain.then(async () => {
    const got = await chrome.storage.local.get([SORT_PREF_KEY, USES_KEY]);
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {});
    const sort = obj(got[SORT_PREF_KEY]);
    const uses = obj(got[USES_KEY]);
    if (message.op === 'prefs_sort') {
      if (!PREF_TABS.includes(message.tab) || !PREF_SORTS.includes(message.sort)) return { ok: false, sort, uses };
      sort[message.tab] = message.sort;
      await chrome.storage.local.set({ [SORT_PREF_KEY]: sort });
    } else if (message.op === 'prefs_use') {
      if (!ID_RE.test(String(message.id || ''))) return { ok: false, sort, uses };
      uses[message.id] = Date.now();
      const ids = Object.keys(uses);   // pruned oldest-first, on the copy we just read
      if (ids.length > USES_MAX) {
        ids.sort((a, b) => uses[a] - uses[b]).slice(0, ids.length - USES_MAX).forEach((k) => { delete uses[k]; });
      }
      await chrome.storage.local.set({ [USES_KEY]: uses });
    }
    return { ok: true, sort, uses };
  });
  prefsChain = run.catch(() => {});
  return run;
}

/**
 * 「새로 올라온 것」 알림 (#3305): the newest 추천 prompt / 팀 스킬 this browser has already been told about, and when
 * the last bubble was shown (any source). 🔴 **One writer, serialized — the same rule as introOp and prefsOp above**:
 * two tabs asking at once must not both get a yes, and storage has no compare-and-set (#3266 R1-B1).
 * The 추천 list's dates are cached HERE, not in the page: the bubble has to know what is new before the picker is
 * ever opened, and asking from every page we run in would be one more request per tab.
 */
const NEWS_SEEN_KEY = 'promptNewsSeen';     // { store, skills } — created_at (ms) of the newest item already announced
const NEWS_AT_KEY = 'promptNewsAt';         // when the last bubble was claimed, whichever source it was for
const NEWS_STORE_KEY = 'promptNewsStore';   // { at, lang, created: [ms] } — the 추천 dates, re-asked at most every TTL
/**
 * { source, max, at, token } — a claim in flight. 🔴 **Nothing is spent until the bubble is really on screen**
 * (R1-B1): a claim only takes this lease, `news_shown` writes the mark and the cooldown, and a tab that dies in
 * between leaves a lease that expires on its own. A rollback kept in memory could not survive a worker restart.
 * 🔴 The `token` says WHOSE lease it is (R2-B2): a late release or show from a tab whose lease already expired
 * must not clear — or spend — the lease another tab holds now.
 */
const NEWS_LEASE_KEY = 'promptNewsLease';
const NEWS_LEASE_MS = 60 * 1000;
const NEWS_SOURCES = ['store', 'skills'];
const NEWS_MIN = 3;                         // fewer new items than this is not worth interrupting anyone for
const NEWS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
const NEWS_STORE_TTL_MS = 12 * 60 * 60 * 1000;
/** No mark yet (a new browser): only items from this window count, so a first visit never says 「160 new」. */
const NEWS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * { store, skills } — the oldest item each source still counts, FIXED the first time that source is read and moved
 * only by `news_shown`. 🔴 It cannot be 「now minus the window」 computed afresh each time (R1-B1): the two sources
 * share one cooldown, so a batch that loses to the other one waits, and a sliding floor would let it age out of the
 * window and vanish unannounced. Anchored, the loser is simply announced on the next turn with everything since.
 */
const NEWS_FLOOR_KEY = 'promptNewsFloor';
let newsChain = Promise.resolve();

const newsTs = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

/** The 추천 dates: the cached copy while it is young enough and in the same language, else one fetch. */
async function storeNews(cached, lang, floorMs, now) {
  const want = STORE_LANGS.includes(lang) ? lang : 'en';
  let facts = cached && typeof cached === 'object' && cached.lang === want && Array.isArray(cached.created)
    && Number(cached.at) > now - NEWS_STORE_TTL_MS ? cached : null;
  if (!facts) {
    const r = await callOp({ op: 'store', lang: want });
    if (!r.ok || !Array.isArray(r.data?.prompts)) return null;   // signed out, offline, an error: no bubble this time
    const created = r.data.prompts.map((p) => newsTs(p && p.created_at)).filter((t) => t > 0);
    facts = { at: now, lang: want, created };
    await chrome.storage.local.set({ [NEWS_STORE_KEY]: facts });
  }
  return { lang: want, max: facts.created.reduce((a, b) => (b > a ? b : a), 0), n: facts.created.filter((t) => t > floorMs).length };
}

export function newsOp(message) {
  const run = newsChain.then(async () => {
    const got = await chrome.storage.local.get([NEWS_SEEN_KEY, NEWS_AT_KEY, NEWS_STORE_KEY, NEWS_LEASE_KEY, NEWS_FLOOR_KEY]);
    const raw = got[NEWS_SEEN_KEY];
    const seen = {};
    for (const s of NEWS_SOURCES) seen[s] = Number(raw && raw[s]) || 0;
    const at = Number(got[NEWS_AT_KEY]) || 0;
    const now = Date.now();
    const cooldownOk = now - at >= NEWS_COOLDOWN_MS;
    if (message.op === 'news') {
      // The anchor per source: the mark once something has been announced, else the floor stored on the first read
      // (written here, once, so that nothing counted now can slip out of the window while it waits — R1-B1).
      const stored = got[NEWS_FLOOR_KEY];
      const floor = {}, added = {};
      for (const s of NEWS_SOURCES) {
        const anchor = Number(stored && stored[s]) || 0;
        if (!anchor) added[s] = now - NEWS_WINDOW_MS;
        floor[s] = seen[s] || anchor || added[s];
      }
      if (Object.keys(added).length) {
        await chrome.storage.local.set({ [NEWS_FLOOR_KEY]: { ...(stored && typeof stored === 'object' ? stored : {}), ...added } });
      }
      // `floor` goes to the page because the 팀 스킬 count is taken there (the list lives in the picker) and must
      // use the same anchor this writer keeps.
      return { ok: true, seen, min: NEWS_MIN, cooldownOk, floor, leaseMs: NEWS_LEASE_MS,
        store: await storeNews(got[NEWS_STORE_KEY], message.lang, floor.store, now) };
    }
    const source = NEWS_SOURCES.includes(message.source) ? message.source : null;
    if (!source) return { ok: false };
    const lease = got[NEWS_LEASE_KEY];
    const held = lease && typeof lease === 'object' && Number(lease.at) > now - NEWS_LEASE_MS ? lease : null;
    // Ours only: same source AND same token. Without the token a tab whose lease timed out would speak for the
    // tab that holds one now (R2-B2).
    const mine = held && held.source === source && held.token && held.token === message.token ? held : null;
    const max = Number(message.max) || 0;
    if (message.op === 'news_release') {
      // Nothing was spent, so there is nothing to roll back: the lease simply goes, and only if it is ours.
      if (mine) await chrome.storage.local.remove(NEWS_LEASE_KEY);
      return { ok: true };
    }
    if (message.op === 'news_shown') {
      // The bubble IS on screen: now the batch is spent — but only on the lease we were granted, and never
      // backwards (a newer mark from another tab stands).
      if (!mine) return { ok: false };
      if (max > seen[source]) await chrome.storage.local.set({ [NEWS_SEEN_KEY]: { ...seen, [source]: max }, [NEWS_AT_KEY]: now });
      await chrome.storage.local.remove(NEWS_LEASE_KEY);
      return { ok: true };
    }
    if (message.op !== 'news_claim') return { ok: false };
    const n = Number(message.n) || 0;
    // Everything the bubble needs to be true is decided here, in one place: enough new items, something newer
    // than the mark, the cooldown past, and no other tab already on its way to showing one.
    if (!max || n < NEWS_MIN || max <= seen[source] || !cooldownOk || held) return { ok: false };
    const token = `${now}-${Math.random().toString(36).slice(2, 10)}`;
    await chrome.storage.local.set({ [NEWS_LEASE_KEY]: { source, max, at: now, token } });
    return { ok: true, token, leaseMs: NEWS_LEASE_MS };
  });
  newsChain = run.catch(() => {});
  return run;
}

/** GA events the picker may ask us to send, with the only params each may carry. */
const TRACK_EVENTS = {
  prompt_picker_open: ['site', 'src'],
  prompt_insert: ['site', 'kind', 'result'],
  prompt_save: ['site', 'src', 'result'],
  prompt_delete: ['site'],
  prompt_intro: ['site', 'action'],
  prompt_team_share: ['site', 'result'],
  skills_entry: ['site', 'src'],   // 「팀 스킬」 entries: src = banner_shown · banner_browse · banner_share · banner_close · picker · picker_empty
  skill_add_picker: ['site', 'result'],   // #2905 the picker's 「스킬」 row: added · already · pick_org · exists · <reason>
  skills_nudge: ['site', 'action'],       // #2905 the one-time 「팀 스킬」 bubble: shown · clicked · closed · timeout · typed · opened
  prompt_news: ['site', 'source', 'action'],   // #3305 「새로 올라온 것」 bubble: source = store · skills
};

/** op → [method, path, needsId, sendsBody]. */
const OPS = {
  list: ['GET', '/api/ext/prompts', false, false],
  create: ['POST', '/api/ext/prompts', false, true],
  remove: ['DELETE', '/api/ext/prompts/:id', true, false],
  store: ['GET', '/api/ext/prompt-store', false, false],
  like: ['PUT', '/api/ext/prompt-store/:id/like', true, false],
  unlike: ['DELETE', '/api/ext/prompt-store/:id/like', true, false],
  use: ['POST', '/api/ext/prompt-store/:id/use', true, false],
  save: ['POST', '/api/ext/prompt-store/:id/save', true, false],
  // Team prompts (#2601): the orgs' shared prompts — list, share one of mine into an org, count a use.
  team: ['GET', '/api/ext/team-prompts', false, false],
  team_share: ['POST', '/api/ext/team-prompts', false, true],
  team_use: ['POST', '/api/ext/team-prompts/:id/use', true, false],
  team_save: ['POST', '/api/ext/team-prompts/:id/save', true, false],   // 「내 프롬프트에 저장」 on a 팀 row
};

/** Only the fields a create may carry, as strings — the server validates lengths again. */
function createBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const source = SITES.includes(b.source) ? b.source : 'other';
  return { title: String(b.title || ''), body: String(b.body || ''), source };
}

/** A team share = a create's fields + the org (an integer — the server checks membership). */
function teamShareBody(body) {
  const orgId = Number(body && body.org_id);
  return { ...createBody(body), org_id: Number.isSafeInteger(orgId) && orgId > 0 ? orgId : 0 };
}

/** Personal prompts get `sourceLabel` (where they were saved) — the picker shows it, and the names live in one place. */
function labelSources(data) {
  const label = (p) => (p && typeof p === 'object' && Object.hasOwn(PROVIDER_LABELS, p.source) ? { ...p, sourceLabel: PROVIDER_LABELS[p.source] } : p);
  if (Array.isArray(data?.prompts)) return { ...data, prompts: data.prompts.map(label) };
  if (data?.prompt) return { ...data, prompt: label(data.prompt) };
  return data;
}

async function callOp(message) {
  const spec = OPS[message.op];
  if (!spec) return { ok: false, status: 0, code: 'bad_op' };
  const [method, pathTpl, needsId, sendsBody] = spec;
  if (needsId && !ID_RE.test(String(message.id || ''))) return { ok: false, status: 0, code: 'bad_id' };
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return { ok: false, status: 0, code: 'no_config' };
  let path = needsId ? pathTpl.replace(':id', encodeURIComponent(message.id)) : pathTpl;
  if (message.op === 'store' && STORE_LANGS.includes(message.lang)) path += `?lang=${message.lang}`;
  const options = { method };
  if (sendsBody) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(message.op === 'team_share' ? teamShareBody(message.body) : createBody(message.body));
  }
  const resp = await authedFetch(config, `${config.serverUrl}${path}`, options);
  if (!resp) return { ok: false, status: 0, code: 'no_token' };
  const data = resp.status === 204 ? null : await resp.json().catch(() => null);
  if (!resp.ok) return { ok: false, status: resp.status, code: data?.code || data?.error || null, data };
  return { ok: true, status: resp.status, data: labelSources(data) };
}

/**
 * { ok, orgs:[{id,name}] } — the orgs where the signed-in account has team skills ([] when none, signed out, or unknown).
 * The popup, the claude.ai picker and the claude.ai skills-page banner show a 「팀 스킬」 entry only when it leads somewhere.
 * Cached per account (the email in the token actually sent) for SKILL_ORGS_TTL_MS; the server re-checks every page anyway.
 */
export async function skillOrgsCached() {
  const config = await getConfig().catch(() => null);
  if (!config?.serverUrl) return { ok: false, orgs: [] };
  const auth = await getAuthHeaders(config).catch(() => ({}));
  const tok = auth.Authorization?.startsWith('Bearer ') ? auth.Authorization.slice(7) : null;
  // Only a login-proven token: an api_key-born token of the same email must not reuse a login's cache (Codex R1-B4).
  const email = tok && isLoginProvenToken(tok) ? extTokenEmailRaw(tok) : null;
  if (!email) return { ok: true, orgs: [] };   // not signed in with a login token: nothing to show
  const store = chrome.storage?.session || null;
  const cached = store ? (await store.get(SKILL_ORGS_CACHE_KEY).catch(() => ({})))[SKILL_ORGS_CACHE_KEY] : null;
  if (cached && cached.email === email && Date.now() - cached.at < SKILL_ORGS_TTL_MS && Array.isArray(cached.orgs)) return { ok: true, orgs: cached.orgs };
  const resp = await authedFetch(config, `${config.serverUrl}/api/ext/skill-orgs`, {}, { requireTokenEmail: email });
  if (!resp || !resp.ok) return { ok: false, orgs: [] };
  const data = await resp.json().catch(() => null);
  const orgs = (data && Array.isArray(data.orgs) ? data.orgs : [])
    .filter((o) => o && Number.isInteger(o.id) && typeof o.name === 'string').map((o) => ({ id: o.id, name: o.name }));
  // The account changed while this was in flight: the answer is the previous account's — neither shown nor kept (Codex R1-B3).
  const nowAuth = await getAuthHeaders(config).catch(() => ({}));
  const nowTok = nowAuth.Authorization?.startsWith('Bearer ') ? nowAuth.Authorization.slice(7) : null;
  if (!nowTok || !isLoginProvenToken(nowTok) || extTokenEmailRaw(nowTok) !== email) return { ok: false, orgs: [] };
  if (store) await store.set({ [SKILL_ORGS_CACHE_KEY]: { email, at: Date.now(), orgs } }).catch(() => {});
  return { ok: true, orgs };
}

/** Opens what lets the user sign in: the side panel when the browser allows it here, else the page. */
async function openLogin(sender) {
  try {
    if (chrome.sidePanel?.open && sender?.tab?.windowId != null) {
      await chrome.sidePanel.open({ windowId: sender.tab.windowId });
      return { ok: true };
    }
  } catch { /* needs a user gesture the message did not carry — fall through */ }
  await chrome.tabs.create({ url: PROMPTS_PAGE_URL });
  return { ok: true };
}

function track(message) {
  const allowed = TRACK_EVENTS[message.event];
  if (!allowed) return;
  const params = {};
  for (const k of allowed) if (typeof message.params?.[k] === 'string') params[k] = message.params[k].slice(0, 40);
  sendGAEvent(message.event, params).catch(() => {});
}

// ── 「Claude / ChatGPT / Gemini」 on our prompt pages → typed into that site's composer (#2584) ─────────
//
//   page → us (onMessageExternal):  { type: 'PROMPT_INSERT_CAPS' }  →  { ok, services: { claude, chatgpt, gemini } }
//                                   { type: 'OPEN_PROMPT_IN', service, text }  →  { ok, reason? }
//   us → the new tab:               { type: PROMPT_INSERT_MSG, text, url }  →  { ok, retry? }   (ui/prompt-picker.js)
//
// The page always copies first, so every failure here still leaves the text one paste away. Nothing is
// ever sent — the user reads it in the composer and presses send. 🔴 The URL is ours (never the page's),
// only the tab we just opened receives the text, and only while it is still on that URL (not a conversation
// the user went to meanwhile — checked here and again in the tab; back on it within the window, e.g. after
// signing in, it is delivered then). 🔴 Production origin only: every PR preview
// can run its own script, and none of them may type into the user's chat (Codex R1-B1).
export const PROMPT_INSERT_MSG = 'ct_prompts_insert';
/** Each site's new chat — the same pages as the site's own buttons (site/shared/prompt-use.js PROMPT_SERVICES). */
const PROMPT_SERVICE_URLS = {
  claude: `${SITE_ORIGINS.claude}/new`,
  chatgpt: `${SITE_ORIGINS.chatgpt}/`,
  gemini: `${SITE_ORIGINS.gemini}/app`,
};
const PROMPT_PAGE_ORIGIN = 'https://claudetuner.com';
const PROMPT_TEXT_MAX = 20000;                 // the prompt body cap (worker/src/routes/prompts.ts, LIMITS.body)
const PROMPT_OPEN_GAP_MS = 1000;               // one open per click — a page looping the message opens no tab storm
const PROMPT_DELIVER_EVERY_MS = 500;           // the composer appears after the site's own scripts
const PROMPT_DELIVER_FOR_MS = 20000;
let lastPromptOpenAt = 0;

/** The services whose composer our content script can reach: Claude always; ChatGPT / Gemini with their optional permission. */
async function promptInsertCaps() {
  const has = (p) => chrome.permissions.contains({ origins: [SITE_TAB_PATTERNS[p]] }).catch(() => false);
  const [chatgpt, gemini] = await Promise.all([has('chatgpt'), has('gemini')]);
  return { ok: true, services: { claude: true, chatgpt, gemini } };
}

/** The same page we opened (origin + path) — a tab the user moved on to another conversation is not ours to type into. */
function samePage(a, b) {
  try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return false; }
}

/** Keeps offering the text to the tab until its picker takes it (or says it cannot), or time runs out. */
function deliverPrompt(tabId, url, text) {
  const until = Date.now() + PROMPT_DELIVER_FOR_MS;
  const attempt = async () => {
    if (Date.now() > until) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;                                              // closed
    // Elsewhere (a sign-in page, another conversation): wait — typed in only once it is on that page again (R1-B3, R2-B1).
    if (!samePage(tab.url || '', url) && !samePage(tab.pendingUrl || '', url)) { setTimeout(attempt, PROMPT_DELIVER_EVERY_MS); return; }
    chrome.tabs.sendMessage(tabId, { type: PROMPT_INSERT_MSG, text, url }).then(
      (r) => { if (!r || r.retry) setTimeout(attempt, PROMPT_DELIVER_EVERY_MS); },
      () => setTimeout(attempt, PROMPT_DELIVER_EVERY_MS),          // no receiver yet (still loading)
    );
  };
  attempt();
}

async function openPromptIn(message, sender) {
  const url = PROMPT_SERVICE_URLS[message.service];
  const text = typeof message.text === 'string' ? message.text : '';
  if (!url || !text.trim() || text.length > PROMPT_TEXT_MAX) return { ok: false, reason: 'invalid' };
  const caps = await promptInsertCaps();
  if (!caps.services[message.service]) return { ok: false, reason: 'no_permission' };
  const now = Date.now();
  if (now - lastPromptOpenAt < PROMPT_OPEN_GAP_MS) return { ok: false, reason: 'busy' };
  lastPromptOpenAt = now;
  // Answered BEFORE the tab exists: the page waits only so long, and must never open its own tab as well (Codex R1-B2).
  const from = sender && sender.tab;
  chrome.tabs.create({
    url,
    ...(from && from.id != null ? { openerTabId: from.id, index: from.index + 1, windowId: from.windowId } : {}),
  }).then((tab) => deliverPrompt(tab.id, url, text), () => {});
  sendGAEvent('prompt_insert_web', { service: message.service }).catch(() => {});
  return { ok: true };
}

/** onMessageExternal: true when the message was ours (the answer comes through sendResponse). */
export function handlePromptExternal(message, sender, sendResponse) {
  if (!message || (message.type !== 'PROMPT_INSERT_CAPS' && message.type !== 'OPEN_PROMPT_IN')) return false;
  if (!sender || sender.origin !== PROMPT_PAGE_ORIGIN) { sendResponse({ ok: false, reason: 'origin' }); return false; }
  const run = message.type === 'PROMPT_INSERT_CAPS' ? promptInsertCaps() : openPromptIn(message, sender);
  run.then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
  return true;
}

/**
 * The picker's 「스킬」 chip (#2905): the list + which of them this account already tracks, and 「추가」 through the
 * updater's add — the one path that writes a team skill into claude.ai (bg/skill-update.js ②⑥, its own checks).
 * The content script sends ids only; the account key comes back from the list and the add re-checks it with the server.
 */
async function skillOp(message, updater) {
  if (!updater) return { ok: false, reason: 'unavailable' };
  if (message.op === 'team_skills') {
    const r = await updater.listForPicker();
    return r;
  }
  const teamId = message.team_id, orgId = message.org_id;
  if (typeof teamId !== 'string' || !ID_RE.test(teamId) || typeof message.me !== 'string' || message.me.length > 64
    || (orgId !== undefined && (typeof orgId !== 'string' || !TEAM_UUID_RE.test(orgId)))) return { ok: false, reason: 'invalid' };
  return updater.add({ acct_key: message.me, team_id: teamId, ...(orgId ? { org_id: orgId } : {}) });
}

export function registerPromptsHandler(deps = {}) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== PROMPTS_MSG) return false;
    // Only our own content scripts and pages (never another extension or a web page).
    if (sender?.id !== chrome.runtime.id) return false;
    if (message.op === 'track') { track(message); return false; }
    if (message.op === 'open_page') { chrome.tabs.create({ url: PROMPTS_PAGE_URL }).catch(() => {}); return false; }
    if (message.op === 'open_skills' || message.op === 'open_skills_share') {
      const key = message.op === 'open_skills_share' ? 'banner_share'
        : message.from === 'picker' || message.from === 'picker_empty' ? message.from : 'banner';
      // #3048 batch R1-B1: the empty tab names its team — the team dashboard opens THAT team's skills, not the last one
      // viewed (an integer id only; anything else falls back to the fixed address).
      const org = key === 'picker_empty' && Number.isInteger(message.org) && message.org > 0 ? message.org : 0;
      const url = org ? `${PROMPT_PAGE_ORIGIN}/dashboard/team/?org=${org}&tab=skills&from=ext_picker_empty` : SKILLS_OPEN_URLS[key];
      chrome.tabs.create({ url }).catch(() => {});
      return false;
    }
    if (message.op === 'skill_orgs') { skillOrgsCached().then(sendResponse, () => sendResponse({ ok: false, orgs: [] })); return true; }
    if (message.op === 'team_skills' || message.op === 'skill_add') {
      skillOp(message, deps.skillUpdater).then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
      return true;
    }
    if (message.op === 'intro_claim' || message.op === 'intro_release') {
      introOp(message).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (message.op === 'news' || message.op === 'news_claim' || message.op === 'news_shown' || message.op === 'news_release') {
      newsOp(message).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (message.op === 'prefs' || message.op === 'prefs_sort' || message.op === 'prefs_use') {
      prefsOp(message).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (message.op === 'open_login') { openLogin(sender).then(sendResponse, () => sendResponse({ ok: false })); return true; }
    callOp(message).then(sendResponse, () => sendResponse({ ok: false, status: -1, code: 'network' }));
    return true;
  });
}
