// ui/pap-nudge.js — popup banner pointing people the daily run would downgrade at the personal auto plan
// optimization switch (#3370, under #3281). The only other ways in are two settings cards.
//
// 🔴 It says only what the server preview says (worker plan-auto/preview.ts, the same answer the options card
// renders): a `down` preview for a service whose personal consent is off and that has no reservation, while the
// personal path is live and no live org owns the decision. Its twin on the personal dashboard is
// site/dashboard/dashboard-render.js `_papNudgePick` (same rule, guarded in test/plan-auto-guard.mjs [10y]).
import { state } from './state.js';
import { planDisplayName } from './util.js';
import { _authedFetch } from './auth.js';
import { isServerSyncStalled } from '../bg/server-reach.js';
import { extTokenEmailRaw } from '../bg/ext-token-claims.js';
import { DOWN_ASK_KEY, sameAccount, downAskRecord, downAskHoldsNudge } from '../bg/down-ask-model.js';

/** chrome.storage.local: the last GET /admin-order-setting answer, { email, at, data }. [켜기] overwrites it with
 *  { invalidatedAt } — the consent is then saved on the dashboard, which this cache cannot hear, so the next popup open
 *  reads the server again. A write, not a remove, so an open popup hears it even when there was no cache yet. */
export const PAP_NUDGE_CACHE_KEY = 'papNudgeCache';
/** chrome.storage.local: { [account email]: ms when × was pressed } — per account, so one account's × never hides
 *  another's banner. */
export const PAP_NUDGE_HIDE_KEY = 'papNudgeDismissedAt';
/** The dashboard settings card [켜기] opens (settings-prefs.js scrolls to it and highlights it). Account settings are
 *  changed on the dashboard only (#3369); the extension options page shows a read-only summary. */
export const PAP_NUDGE_HASH = '#plan-auto-personal-card';
export const PAP_NUDGE_URL = 'https://claudetuner.com/dashboard/settings/' + PAP_NUDGE_HASH;
const HOUR_MS = 60 * 60 * 1000;
export const PAP_NUDGE_CACHE_MS = 12 * HOUR_MS;
/** After [켜기] the consent is saved on the dashboard, which this cache cannot hear: for this long every open reads the
 *  server and nothing is cached, so a read made before the save can never pin the banner for 12 h (#3369 R1-B1). */
export const PAP_NUDGE_RECHECK_MS = 2 * HOUR_MS;
/** A side panel stays open for hours: a judgment older than this is made again on the next render, so a consent saved
 *  on the dashboard (or a sync that stopped) is heard without reopening it (deploy-1.57.0 R1-B2). */
export const PAP_NUDGE_REEVAL_MS = 5 * 60 * 1000;
const PAP_NUDGE_HIDE_MS = 30 * 24 * HOUR_MS;
/** Stored plan labels the auto ladders can move DOWN from — worker plan-auto/policy.ts AUTO_LADDER and
 *  CHATGPT_AUTO_LADDER without their bottom rung. Load control only: nobody else is ever fetched for. */
export const PAP_NUDGE_FROM_PLANS = Object.freeze({ claude: Object.freeze(['Max 5x', 'Max 20x']), chatgpt: Object.freeze(['Pro 5x', 'Pro 20x']) });
const PAP_SERVICE = Object.freeze({ claude: 'Claude', chatgpt: 'ChatGPT' });
const PAP_CONSENT_FIELD = Object.freeze({ claude: 'personal_rec', chatgpt: 'personal_chatgpt' });

/**
 * PURE: the preview entry to nudge about, or null. `d` = the consent GET answer; `localPlans` = { claude: [...],
 * chatgpt: [...] } stored plan labels this surface sees. A preview whose current plan is not one of them is stale
 * (the plan already changed) and is not repeated. Among several, the larger monthly saving wins.
 */
export function pickPapNudge(d, localPlans) {
  if (!d || d.split !== true || d.personal_mode !== 'live' || d.org_status === 'live' || typeof d.org_status !== 'string') return null;
  const reserved = (Array.isArray(d.personal_reservations) ? d.personal_reservations : []).map((r) => r && r.provider);
  let best = null;
  let bestSaving = -1;
  for (const p of Array.isArray(d.personal_preview) ? d.personal_preview : []) {
    if (!p || p.state !== 'down' || !PAP_CONSENT_FIELD[p.provider] || !p.current_plan || !p.target_plan) continue;
    // An unknown consent (older server) is not "off".
    if (d[PAP_CONSENT_FIELD[p.provider]] !== false || reserved.includes(p.provider)) continue;
    if (!((localPlans && localPlans[p.provider]) || []).includes(p.current_plan)) continue;
    const saving = typeof p.saving_usd === 'number' && p.saving_usd > 0 ? p.saving_usd : 0;
    if (saving > bestSaving) { best = p; bestSaving = saving; }
  }
  return best;
}

/** × hides for PAP_NUDGE_HIDE_MS from when it was pressed — a dismissal stamped in the future (clock set back since)
 *  does not count, so a wrong clock can never stretch it past 30 days. */
export function papNudgeDismissed(at, now) {
  return typeof at === 'number' && at <= now && now - at < PAP_NUDGE_HIDE_MS;
}
/** PURE: did this account press × (any stored case of its address)? Keys written before #3376 came from the Claude
 *  snapshot email, whose case can differ from the ext_token claim — a × must survive that switch. */
export function papNudgeDismissedFor(map, email, now) {
  const want = String(email || '').toLowerCase();
  return Object.entries(map || {}).some(([k, at]) => k.toLowerCase() === want && papNudgeDismissed(at, now));
}

/** Stored plan labels on the ladders that this install collects, per provider. */
function localLadderPlans() {
  const out = { claude: [], chatgpt: [] };
  const add = (provider, plan) => {
    if (PAP_NUDGE_FROM_PLANS[provider]?.includes(plan) && !out[provider].includes(plan)) out[provider].push(plan);
  };
  for (const o of state.collectedOrgs || []) add(o.provider || 'claude', o.plan);
  add('claude', state.currentPlan);
  return out;
}

const _usd = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const _track = (name, params) => { if (typeof sendGAEvent === 'function') sendGAEvent(name, { source: 'popup', ...params }); };

async function _fetchSetting(email) {
  try {
    const cfg = await chrome.storage.sync.get({ serverUrl: CT_CONFIG.DEFAULT_SERVER_URL });
    if (!cfg.serverUrl) return null;
    const res = await _authedFetch(cfg, `${cfg.serverUrl.replace(/\/+$/, '')}/api/snapshots/admin-order-setting?user_email=${encodeURIComponent(email)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

/** true = shown, false = not this open, null = ask again on the next render (nothing to judge yet). */
async function _evaluate(gen) {
  const el = document.getElementById('pap-nudge');
  if (!el) return false;
  // Same rule as the dashboard nudge: never next to a "your data is not arriving" state.
  if (await isServerSyncStalled()) return null;
  const now = Date.now();
  const st = await chrome.storage.local.get({ extToken: null, [PAP_NUDGE_HIDE_KEY]: {}, [PAP_NUDGE_CACHE_KEY]: null });
  // #3376: the identity is the signed-in Tuner account (the ext_token claim, the exact value the server's
  // requireIdentity compares — raw case, it is SENT), not the Claude snapshot's user_email: a ChatGPT-only install
  // has no Claude snapshot, yet the personal path runs for its ChatGPT plan too. [켜기] opens the dashboard card,
  // which renders for any signed-in account.
  const email = extTokenEmailRaw(st.extToken);
  if (!email) return false;
  if (papNudgeDismissedFor(st[PAP_NUDGE_HIDE_KEY], email, now)) return false;
  if (!(state.collectedOrgs || []).length && !state.currentPlan) return null;   // orgs not loaded yet
  const localPlans = localLadderPlans();
  if (!localPlans.claude.length && !localPlans.chatgpt.length) return false;
  const cache = st[PAP_NUDGE_CACHE_KEY];
  const asked = downAskRecord((await chrome.storage.local.get({ [DOWN_ASK_KEY]: null }))[DOWN_ASK_KEY], email);
  // #4145: an answer to the downgrade question may have turned the consent on — a read from before it is void.
  let data = cache && cache.email === email && !cache.invalidatedAt && !(asked && cache.at <= asked.since) && cache.at <= now && now - cache.at < PAP_NUDGE_CACHE_MS ? cache.data : null;
  const dataAt = data ? cache.at : now;
  if (!data) {
    data = await _fetchSetting(email);
    // Withdrawn while the GET was out (a consent save dropped the cache): this answer may predate the save — neither
    // cache it nor draw from it.
    if (!data || gen !== _gen) return false;
    if (!sameAccount(extTokenEmailRaw((await chrome.storage.local.get({ extToken: null })).extToken), email)) return false;   // another account signed in meanwhile
    const clicked = cache && typeof cache.invalidatedAt === 'number' && cache.invalidatedAt <= now && now - cache.invalidatedAt < PAP_NUDGE_RECHECK_MS;
    // In the window the mark stays, so the next judgment reads again; the card (#4145) still hears this answer.
    chrome.storage.local.set({ [PAP_NUDGE_CACHE_KEY]: { email, at: now, data, ...(clicked ? { invalidatedAt: cache.invalidatedAt } : {}) } });
  }
  // The plans as they are NOW — the collect may have changed one while the GET was out.
  // #4145: the downgrade question asks the same thing with its own card (and its own 「no」) — never both.
  const held = downAskHoldsNudge(downAskRecord((await chrome.storage.local.get({ [DOWN_ASK_KEY]: null }))[DOWN_ASK_KEY], email), data, dataAt, localLadderPlans().claude, now);
  if (held === 'all') return false;
  if (held === 'claude') data = { ...data, personal_preview: (Array.isArray(data.personal_preview) ? data.personal_preview : []).filter((x) => x?.provider !== 'claude') };
  const p = pickPapNudge(data, localLadderPlans());
  if (!p || gen !== _gen) return false;   // withdrawn while this was deciding
  const svc = PAP_SERVICE[p.provider];
  const to = planDisplayName(p.target_plan, p.provider);
  const title = document.getElementById('pap-nudge-title');
  if (title) title.textContent = typeof p.saving_usd === 'number' && p.saving_usd > 0
    ? t('pap_nudge_title', _usd(p.saving_usd)) : t('pap_nudge_title_nosave');
  const desc = document.getElementById('pap-nudge-desc');
  if (desc) desc.textContent = t('pap_nudge_desc', svc, to);
  document.getElementById('dash-nudge')?.classList.add('hidden');   // never both (recommend.js also checks before showing)
  el.classList.remove('hidden');
  _shown = { provider: p.provider, plan: p.current_plan };
  // Once per service per page: a re-judgment that draws the same banner again is not a new impression.
  if (!_trackedShown.has(p.provider)) { _trackedShown.add(p.provider); _track('pap_nudge_shown', { provider: p.provider }); }
  // onclick, not addEventListener: a withdrawn banner can be judged and drawn again in the same open.
  const on = document.getElementById('pap-nudge-on');
  if (on) on.onclick = () => {
    _track('pap_nudge_click', { provider: p.provider });
    chrome.storage.local.set({ [PAP_NUDGE_CACHE_KEY]: { invalidatedAt: Date.now() } });
    chrome.tabs.create({ url: PAP_NUDGE_URL });
  };
  const close = document.getElementById('pap-nudge-close');
  if (close) close.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.classList.add('hidden');
    _shown = null;
    // deploy-1.57.0 R2-B1: a re-judgment already in flight read storage before this × — void it so it cannot draw again.
    _gen++;
    chrome.storage.local.get({ [PAP_NUDGE_HIDE_KEY]: {} }).then((r) => chrome.storage.local.set({
      [PAP_NUDGE_HIDE_KEY]: { ...(r[PAP_NUDGE_HIDE_KEY] || {}), [email.toLowerCase()]: Date.now() } }));
    _track('pap_nudge_dismiss', { provider: p.provider });
  };
  return true;
}

let _evaluation = null;
let _evaluatedAt = 0;   // when _evaluation settled (0 = not settled)
const _trackedShown = new Set();   // providers whose pap_nudge_shown this page already sent
let _gen = 0;
let _shown = null;   // { provider, plan } of the banner on screen
let _watching = false;
/** Take the banner down and judge again on the next render (the side panel stays open for hours). */
function _withdraw() {
  document.getElementById('pap-nudge')?.classList.add('hidden');
  _shown = null;
  _evaluation = null;
  _evaluatedAt = 0;
  _gen++;
}
/**
 * Once per popup open; every caller in the same open gets the same answer, so the dashboard nudge chained after it
 * (ui/render.js) can never show while this one is still deciding. Resolves true when the banner is on screen.
 */
export function maybeShowPapNudge() {
  if (!_watching) {
    _watching = true;
    // options.js invalidates the cache on a personal-consent save: any answer from before it (on screen, or a GET
    // still out) is stale.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && PAP_NUDGE_CACHE_KEY in changes && !changes[PAP_NUDGE_CACHE_KEY].newValue?.data) _withdraw();
      // The side panel stays open over a sign-in: nothing of the previous account's stays or lands.
      if (area === 'local' && changes.extToken && !sameAccount(extTokenEmailRaw(changes.extToken.oldValue), extTokenEmailRaw(changes.extToken.newValue))) { _withdraw(); maybeShowPapNudge(); }
      // #4145: a question came or went — its card takes the banner's place, or no longer does.
      const asks = (m) => Object.values(m || {}).map((r) => r?.ask?.ask_id).filter(Boolean).join();
      if (area === 'local' && changes[DOWN_ASK_KEY] && asks(changes[DOWN_ASK_KEY].oldValue) !== asks(changes[DOWN_ASK_KEY].newValue)) { _withdraw(); maybeShowPapNudge(); }
    });
  }
  // The plan changed under a banner on screen (a manual downgrade): what it says is no longer true.
  if (_shown && !localLadderPlans()[_shown.provider].includes(_shown.plan)) _withdraw();
  // An old judgment in a long-open side panel is made again (R1-B2): a dashboard consent save or a 2 h recheck window
  // after [켜기] is then heard. In the window the cache is skipped, so the new judgment reads the server.
  // Soft: the banner stays up while the new judgment runs (no flicker); a "no" takes it down below.
  if (_evaluatedAt && Date.now() - _evaluatedAt >= PAP_NUDGE_REEVAL_MS) { _evaluation = null; _evaluatedAt = 0; _gen++; }
  // Sync stopped under a banner on screen (e.g. an upgrade-required 426): same rule as at judgment time — take it down.
  if (_shown) isServerSyncStalled().then((stalled) => { if (stalled && _shown) _withdraw(); }).catch(() => {});
  if (!_evaluation) {
    const mine = _evaluate(_gen).then((shown) => {
      if (shown === null && _evaluation === mine) _evaluation = null;
      else if (_evaluation === mine) _evaluatedAt = Date.now();
      // A re-judgment that says no takes down the banner still on screen from the last one.
      if (shown !== true && _evaluation === mine && _shown) { document.getElementById('pap-nudge')?.classList.add('hidden'); _shown = null; }
      return shown === true;
    }, () => { if (_evaluation === mine) _evaluation = null; return false; });
    _evaluation = mine;
  }
  return _evaluation;
}
