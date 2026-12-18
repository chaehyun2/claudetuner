// In-house promo cards in the ChatGPT sidebar's ad slot (#3861).
//
// Why here: of 1,202 installs holding a ChatGPT reset pass in the 7 days to 12-18 only 10 had
// auto-use on (0.8%) — the switch lives in the options page and nothing pointed at it. Every one of
// them uses chatgpt.com, so the sidebar's slot is the one surface they all see.
//
// 🔴 This is NOT an ad (same rule as bg/perm-nudge.js and bg/sidebar-login.js): ad targeting reads
// only placement/country/language, so pass holdings and plan recommendations must never become ad
// targeting signals. The SW decides eligibility locally; nothing leaves the browser except GA.
//
// Rotation (user decision 2026-12-18 「대상자만 순환」): only an install with at least one card
// eligible alternates the slot between ads and cards (chatgpt-sidebar.js owns the alternation, per
// tab). Everyone else gets no card and today's ad rounds unchanged.
//
// Cards:
//   rp_auto   — holds ≥1 live ChatGPT reset pass while 「ChatGPT 초기화 패스 자동으로 쓰기」 is off
//               → options.html#rp-auto-block. Gone for good once the switch is on.
//   plan_auto — the personal auto plan optimization preview says this install's ChatGPT plan would go
//               down while that consent is off — the popup banner's own rule (ui/pap-nudge.js
//               pickPapNudge) over the SW's own read of the same preview (#3866, user decision 12-19):
//               the popup need not be opened. Its own key (CG_PROMO_PLAN_KEY), written only here; the
//               popup's `papNudgeCache` is neither read nor written. The card shows only an answer whose
//               read began less than CG_PROMO_PLAN_SHOW_MS ago, and is re-read every
//               CG_PROMO_PLAN_RECHECK_MS while it would be offered — so a consent turned on straight on
//               the dashboard takes the card down within ~15 min plus one rotation round (the user's
//               accepted delay), and a read that keeps failing hides the card instead of keeping an
//               old "off".
//               → the dashboard settings card, as the popup banner's [켜기].
// × hides that card for CG_PROMO_DISMISS_MS. Signed-out or stalled installs see neither: auto-use
// needs a server lease and the plan switch is saved on the dashboard.
//
// GA (`surface` = chatgpt_sidebar, `card` = rp_auto | plan_auto):
//   promo_shown    — a card drawn by an ad round (≤ once a card a local day)
//   promo_click    — its button pressed (the target opened)
//   promo_dismiss  — × pressed
import { RP_AUTO_ENABLED, RP_AUTO_PROVIDERS, RP_AUTO_DEFAULTS } from './constants.js';
import { RP_AUTO_PREF_KEYS } from './reset-pass-auto-policy.js';
import { holdsAny, liveResetPasses } from './reset-pass-model.js';
import { extTokenEmailRaw } from './ext-token-claims.js';
import { isServerSyncStalled } from './server-reach.js';
import { localDay } from './grantable.js';
import { authedFetch, getConfig } from './storage.js';
import { planDisplayName } from '../ui/util.js';
import {
  pickPapNudge, papNudgeDismissedFor, PAP_NUDGE_HIDE_KEY, PAP_NUDGE_CACHE_MS, PAP_NUDGE_FROM_PLANS, PAP_NUDGE_URL,
} from '../ui/pap-nudge.js';

export const CG_PROMO_MSG = 'cg_promo';
export const CG_PROMO_SURFACE = 'chatgpt_sidebar';
export const CG_PROMO_STATE_KEY = 'cgPromo';   // storage.local { dismissedUntil: {card: ms}, shownDay: {card: 'YYYY-MM-DD'} }
export const CG_PROMO_DISMISS_MS = 14 * 24 * 60 * 60 * 1000;
export const CG_PROMO_CARDS = Object.freeze({ RP_AUTO: 'rp_auto', PLAN_AUTO: 'plan_auto' });
const RP_AUTO_KEY = RP_AUTO_PREF_KEYS.chatgpt;
// The SW's own plan preview read (#3866). storage.local, written only by this module:
//   CG_PROMO_PLAN_KEY       { email, startedAt, data } — the last answer; `startedAt` = when its GET began
//   CG_PROMO_PLAN_FETCH_KEY { at, fails }             — the last attempt (survives SW restarts)
// Load: only installs on a ChatGPT plan the preview could lower — once CG_PROMO_PLAN_REFRESH_MS, or every
// CG_PROMO_PLAN_RECHECK_MS while the card would be offered. Attempts are at least CG_PROMO_PLAN_RECHECK_MS apart,
// doubling with each failure in a row up to CG_PROMO_PLAN_REFRESH_MS.
export const CG_PROMO_PLAN_KEY = 'cgPromoPlanPreview';
export const CG_PROMO_PLAN_FETCH_KEY = 'cgPromoPlanFetch';
export const CG_PROMO_PLAN_RECHECK_MS = 10 * 60 * 1000;
export const CG_PROMO_PLAN_SHOW_MS = 15 * 60 * 1000;
export const CG_PROMO_PLAN_REFRESH_MS = PAP_NUDGE_CACHE_MS;
const PLAN_PREVIEW_PATH = '/api/snapshots/admin-order-setting';

// The storage a decision reads — one list so `cgPromoCards` and the sidebar's change listener agree.
export const CG_PROMO_LOCAL_DEFAULTS = Object.freeze({
  extToken: null, collectedOrgs: [], [CG_PROMO_STATE_KEY]: null, [CG_PROMO_PLAN_KEY]: null, [PAP_NUDGE_HIDE_KEY]: {},
});

const stateOfLocal = (local) => (local[CG_PROMO_STATE_KEY] && typeof local[CG_PROMO_STATE_KEY] === 'object' ? local[CG_PROMO_STATE_KEY] : {});
const chatgptOrgs = (local) => (Array.isArray(local.collectedOrgs) ? local.collectedOrgs : []).filter((o) => o && o.provider === 'chatgpt');

/** PURE. The SW's stored preview answer for `email`: { startedAt, data } or null (another account's, or started in
 *  the future — clock moved back — is no answer). */
export function cgPromoPlanAnswer(local, email, now) {
  const c = local && local[CG_PROMO_PLAN_KEY];
  const ok = !!(c && c.data && typeof c.data === 'object' && typeof c.startedAt === 'number' && c.startedAt <= now
    && String(c.email || '').toLowerCase() === String(email || '').toLowerCase());
  return ok ? { startedAt: c.startedAt, data: c.data } : null;
}

/** PURE. The plan card `answer` would offer, whatever its age: { to, saving } or null. */
function planOffer(local, email, answer, now) {
  if (!answer) return null;
  const state = stateOfLocal(local);
  if (cgPromoDismissed(state, CG_PROMO_CARDS.PLAN_AUTO, now) || papNudgeDismissedFor(local[PAP_NUDGE_HIDE_KEY], email, now)) return null;
  const orgs = chatgptOrgs(local);
  // ChatGPT only: the Claude ladder is left empty so a Claude preview never lands on chatgpt.com.
  const plans = [...new Set(orgs.map((o) => o.plan).filter((p) => PAP_NUDGE_FROM_PLANS.chatgpt.includes(p)))];
  const p = plans.length ? pickPapNudge(answer.data, { claude: [], chatgpt: plans }) : null;
  if (!p) return null;
  return { to: planDisplayName(p.target_plan, 'chatgpt'), saving: typeof p.saving_usd === 'number' && p.saving_usd > 0 ? p.saving_usd : null };
}

/** PURE. A × stamp still hiding its card; a stamp further ahead than one hide (clock moved back) is ignored. */
export function cgPromoDismissed(state, card, now) {
  const until = Number(state && state.dismissedUntil && state.dismissedUntil[card]);
  return Number.isFinite(until) && now < until && until - now <= CG_PROMO_DISMISS_MS;
}

/**
 * PURE. The cards this install may be shown now, in display order: [{ id, to?, saving? }].
 * `local` = CG_PROMO_LOCAL_DEFAULTS read from storage.local, `sync` = the auto-use prefs,
 * `stalled` = isServerSyncStalled(), `features` = { rpAuto } (RP_AUTO_ENABLED && chatgpt has a consumer).
 */
export function cgPromoCards({ local, sync, stalled, features, now }) {
  const email = extTokenEmailRaw(local && local.extToken);
  if (!email || stalled) return [];
  const state = stateOfLocal(local);
  const orgs = chatgptOrgs(local);
  const out = [];
  // Reuses the pass model's own 「holds a countable pass」 over the live view (expired passes out).
  if (features && features.rpAuto && sync[RP_AUTO_KEY] !== true && !cgPromoDismissed(state, CG_PROMO_CARDS.RP_AUTO, now)
    // Kinds known too: a ChatGPT summary without its detail may count shadow credits auto-use never
    // spends (decideAutoUse answers null there), so it is no reason to offer the switch.
    && orgs.some((o) => { const live = liveResetPasses(o.resetPasses, now); return holdsAny(live) && live.kinds_known === true; })) {
    out.push({ id: CG_PROMO_CARDS.RP_AUTO });
  }
  // Only a recent read: the consent may have been turned on on the dashboard since (#3866).
  const answer = cgPromoPlanAnswer(local, email, now);
  const offer = answer && now - answer.startedAt < CG_PROMO_PLAN_SHOW_MS ? planOffer(local, email, answer, now) : null;
  if (offer) out.push({ id: CG_PROMO_CARDS.PLAN_AUTO, ...offer });
  return out;
}

/**
 * PURE. Should the SW read the plan preview now? → the account email to read it for, or null.
 * `lastTry` = CG_PROMO_PLAN_FETCH_KEY's value.
 */
export function cgPromoPlanFetchFor({ local, stalled, lastTry, now }) {
  const email = extTokenEmailRaw(local && local.extToken);
  if (!email || stalled) return null;
  const orgs = chatgptOrgs(local);
  if (!orgs.some((o) => PAP_NUDGE_FROM_PLANS.chatgpt.includes(o.plan))) return null; // nothing the preview could lower
  const last = Number(lastTry && lastTry.at);
  const fails = Math.min(Math.max(Number(lastTry && lastTry.fails) || 0, 0), 10);
  const gap = Math.min(CG_PROMO_PLAN_RECHECK_MS * 2 ** fails, CG_PROMO_PLAN_REFRESH_MS);
  if (Number.isFinite(last) && last <= now && now - last < gap) return null; // a stamp in the future is no attempt
  const answer = cgPromoPlanAnswer(local, email, now);
  const age = answer ? now - answer.startedAt : Infinity;
  if (age >= CG_PROMO_PLAN_REFRESH_MS) return email;
  if (age >= CG_PROMO_PLAN_RECHECK_MS && planOffer(local, email, answer, now)) return email;
  return null;
}

/** GET the personal plan preview the popup banner reads; null on any failure. */
async function fetchPlanPreview(email) {
  try {
    const config = await getConfig();
    if (!config.serverUrl) return null;
    const res = await authedFetch(config, `${config.serverUrl.replace(/\/+$/, '')}${PLAN_PREVIEW_PATH}?user_email=${encodeURIComponent(email)}`,
      {}, { requireTokenEmail: email });
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

/** The SW side. `stalled` = isServerSyncStalled, `fetchPreview` = the server read (both injectable for tests). */
export function createCgPromo({ chrome, sendGAEvent, now = () => Date.now(), stalled = isServerSyncStalled, fetchPreview = fetchPlanPreview }) {
  // Several chatgpt.com tabs answer at once — serialize state writes so a day's `shown` is counted once.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const ga = (name, card) => { Promise.resolve(sendGAEvent(name, { card, surface: CG_PROMO_SURFACE })).catch(() => {}); };
  const features = { rpAuto: RP_AUTO_ENABLED === true && RP_AUTO_PROVIDERS.includes('chatgpt') };

  async function cards() {
    const [local, sync, st] = await Promise.all([
      chrome.storage.local.get(CG_PROMO_LOCAL_DEFAULTS),
      chrome.storage.sync.get(RP_AUTO_DEFAULTS),
      Promise.resolve(stalled()).catch(() => true),
    ]);
    return { local, stalled: st === true, list: cgPromoCards({ local, sync, stalled: st === true, features, now: now() }) };
  }
  // Keep the plan preview fresh without the popup (#3866). Never awaited by `eligible` (the sidebar waits on that
  // answer): a new answer lands in storage and the sidebar re-asks on that change. Decide-and-stamp and the answer's
  // write run on the same serial chain, so two tabs at once read once and an older read never overwrites a newer one.
  function refreshPlanPreview({ local, stalled: st }) {
    return (async () => {
      const go = await serial(async () => {
        const cur = await chrome.storage.local.get({ [CG_PROMO_PLAN_FETCH_KEY]: null, [CG_PROMO_PLAN_KEY]: null });
        const t = now();
        const email = cgPromoPlanFetchFor({ local: { ...local, [CG_PROMO_PLAN_KEY]: cur[CG_PROMO_PLAN_KEY] }, stalled: st, lastTry: cur[CG_PROMO_PLAN_FETCH_KEY], now: t });
        if (!email) return null;
        const fails = Number(cur[CG_PROMO_PLAN_FETCH_KEY] && cur[CG_PROMO_PLAN_FETCH_KEY].fails) || 0;
        await chrome.storage.local.set({ [CG_PROMO_PLAN_FETCH_KEY]: { at: t, fails: fails + 1 } });
        return { email, startedAt: t };
      });
      if (!go) return;
      const data = await fetchPreview(go.email);
      if (!data) return;
      await serial(async () => {
        const cur = await chrome.storage.local.get({ [CG_PROMO_PLAN_KEY]: null });
        const have = cgPromoPlanAnswer(cur, go.email, now());
        if (have && have.startedAt > go.startedAt) return; // a later read already landed
        await chrome.storage.local.set({
          [CG_PROMO_PLAN_KEY]: { email: go.email, startedAt: go.startedAt, data },
          [CG_PROMO_PLAN_FETCH_KEY]: { at: go.startedAt, fails: 0 },
        });
      });
    })().catch(() => {});
  }
  const stateOf = stateOfLocal;
  const cardId = (message) => (message && Object.values(CG_PROMO_CARDS).includes(message.card) ? message.card : null);

  const ops = {
    // The eligible cards (also the re-render check of a card already on screen).
    eligible: async () => {
      const c = await cards();
      void refreshPlanPreview(c);
      return { ok: true, cards: c.list };
    },
    // A round drew `card`: GA once a card a local day.
    shown: (message) => serial(async () => {
      const card = cardId(message);
      if (!card) return { ok: false };
      const st = stateOf(await chrome.storage.local.get({ [CG_PROMO_STATE_KEY]: null }));
      const today = localDay(new Date(now()));
      if (st.shownDay && st.shownDay[card] === today) return { ok: true };
      await chrome.storage.local.set({ [CG_PROMO_STATE_KEY]: { ...st, shownDay: { ...(st.shownDay || {}), [card]: today } } });
      ga('promo_shown', card);
      return { ok: true };
    }),
    // The card's button. Re-checked here: the card on screen is never trusted.
    open: async (message) => {
      const card = cardId(message);
      const { list } = await cards();
      if (!card || !list.some((c) => c.id === card)) return { ok: false };
      if (card === CG_PROMO_CARDS.RP_AUTO) {
        await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#rp-auto-block') });
      } else {
        // Nothing is dropped: the card's own answer goes stale within CG_PROMO_PLAN_SHOW_MS and is re-read, and the
        // popup's cache stays the popup's (#3866 — one writer per key).
        await chrome.tabs.create({ url: PAP_NUDGE_URL });
      }
      ga('promo_click', card);
      return { ok: true };
    },
    dismiss: (message) => serial(async () => {
      const card = cardId(message);
      if (!card) return { ok: false };
      const st = stateOf(await chrome.storage.local.get({ [CG_PROMO_STATE_KEY]: null }));
      await chrome.storage.local.set({ [CG_PROMO_STATE_KEY]: { ...st, dismissedUntil: { ...(st.dismissedUntil || {}), [card]: now() + CG_PROMO_DISMISS_MS } } });
      ga('promo_dismiss', card);
      return { ok: true };
    }),
  };

  /** onMessage handler body: a content script on one of our tabs only. Resolves to the response. */
  function handle(message, sender) {
    const op = message && Object.prototype.hasOwnProperty.call(ops, message.op) ? ops[message.op] : null;
    if (!op || !sender || sender.id !== chrome.runtime.id || !sender.tab) return Promise.resolve({ ok: false });
    return op(message, sender).catch(() => ({ ok: false }));
  }
  return { handle };
}
