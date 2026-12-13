// ChatGPT/Gemini access nudge in the claude.ai sidebar's ad slot (#3570).
//
// Why here: about 55% of installs never grant the optional ChatGPT/Gemini host permission, and most
// of them never open the popup, so the popup banner never reaches them. Claude access is required,
// so the claude.ai sidebar is the one surface they all see.
//
// 🔴 This is NOT an ad. Ad targeting deliberately reads only placement/country/language (privacy
// notice §9, usage-shared.js adCampaignMatches), so the permission state must never become an ad
// targeting signal. The nudge is our own notice: the SW decides it locally from the permission
// state and nothing about that state leaves the browser except the GA funnel below. It is shown to
// Premium (ad-free) users too — user decision 2026-12-13: ad-free means no third-party ads.
//
// Frequency (user decision 2026-12-13): a quarter of the sidebar's ad rounds, at most one round a
// day, 14 days of silence after ×, and never again after "I don't use it" (the popup banner's own
// mark, bg/grantable.js notUsingPatch — one answer silences both surfaces).
//
// GA funnel (same events as the popup banner, told apart by `surface`):
//   perm_banner_shown  {provider, surface}            — the round that shows the card (≤ once a day)
//   perm_banner_action {action: open, provider, surface} — [Allow] pressed, grant page opened
//   perm_banner_action {action: grant | grant_denied, provider, surface} — sent by grant.html
//   perm_banner_action {action: not_using | dismiss, provider, surface}
import { GRANTABLE, notUsingPatch, providerWanted, PROVIDER_PREF_DEFAULTS, localDay } from './grantable.js';

export const PERM_NUDGE_MSG = 'perm_nudge';
export const PERM_NUDGE_SURFACE = 'claude_sidebar';
export const PERM_NUDGE_STATE_KEY = 'permNudge';            // storage.local { day, dismissedUntil }
export const PERM_NUDGE_CHANCE = 0.25;
export const PERM_NUDGE_DISMISS_MS = 14 * 24 * 60 * 60 * 1000;
// grant.html reports its outcome only for surfaces it knows (`src` comes from a URL anyone can type).
export const PERM_NUDGE_SOURCES = Object.freeze([PERM_NUDGE_SURFACE]);

/** Should this ad round show the card? `roll` is a fresh Math.random() per round. */
export function permNudgeDue({ missing, state, today, now, roll }) {
  if (!Array.isArray(missing) || missing.length === 0) return false;
  if (state && Number.isFinite(state.dismissedUntil) && now < state.dismissedUntil) return false;
  if (state && state.day === today) return false;
  return roll < PERM_NUDGE_CHANCE;
}

/** GA `provider` value: the providers the card names, joined (chatgpt | gemini | chatgpt_gemini). */
export function permNudgeGaProvider(providers) {
  return providers.join('_');
}

/**
 * The SW side. `openGrantTab(providers, openerTab, src)` opens grant.html for those providers.
 * Every op re-reads the permission state: the card's provider list is never trusted.
 */
export function createPermNudge({ chrome, sendGAEvent, openGrantTab, now = () => Date.now(), random = Math.random }) {
  // Several claude.ai tabs mount at once — serialize so one day's round is decided once.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  async function missingProviders() {
    const prefs = await chrome.storage.sync.get(PROVIDER_PREF_DEFAULTS);
    const out = [];
    for (const key of Object.keys(GRANTABLE)) {
      if (!providerWanted(prefs, key, false)) continue;
      if (!(await chrome.permissions.contains({ origins: [GRANTABLE[key].origin] }))) out.push(key);
    }
    return out;
  }
  async function readState() {
    const { [PERM_NUDGE_STATE_KEY]: s } = await chrome.storage.local.get(PERM_NUDGE_STATE_KEY);
    return s && typeof s === 'object' ? s : {};
  }
  // The providers an op may act on: the ones the card on screen named (Codex R1-B2 — never a
  // provider the user was not shown), and only those still missing now.
  async function scoped(message) {
    const missing = await missingProviders();
    const shown = Array.isArray(message && message.providers) ? message.providers : null;
    return shown ? missing.filter((p) => shown.includes(p)) : missing;
  }
  const ga = (name, params) => { Promise.resolve(sendGAEvent(name, { ...params, surface: PERM_NUDGE_SURFACE })).catch(() => {}); };

  const ops = {
    pick: () => serial(async () => {
      const missing = await missingProviders();
      const state = await readState();
      const t = now();
      const today = localDay(new Date(t));
      if (!permNudgeDue({ missing, state, today, now: t, roll: random() })) return { show: false };
      await chrome.storage.local.set({ [PERM_NUDGE_STATE_KEY]: { ...state, day: today } });
      ga('perm_banner_shown', { provider: permNudgeGaProvider(missing) });
      return { show: true, providers: missing };
    }),
    // A re-render of a card already on screen: still worth showing? (Codex R1-B3 — answered
    // "I don't use it" in the popup, granted, or × in another tab since.)
    still: async (msg) => {
      const missing = await scoped(msg);
      const state = await readState();
      const dismissed = Number.isFinite(state.dismissedUntil) && now() < state.dismissedUntil;
      return { ok: true, show: missing.length > 0 && !dismissed, providers: missing };
    },
    open: async (msg, sender) => {
      const missing = await scoped(msg);
      if (!missing.length) return { ok: false };
      await openGrantTab(missing, sender && sender.tab, PERM_NUDGE_SURFACE);
      ga('perm_banner_action', { action: 'open', provider: permNudgeGaProvider(missing) });
      return { ok: true };
    },
    not_using: async (msg) => {
      const missing = await scoped(msg);
      if (!missing.length) return { ok: true };
      await chrome.storage.sync.set(notUsingPatch(missing));
      ga('perm_banner_action', { action: 'not_using', provider: permNudgeGaProvider(missing) });
      return { ok: true };
    },
    dismiss: (msg) => serial(async () => {
      const missing = await scoped(msg);
      const state = await readState();
      await chrome.storage.local.set({ [PERM_NUDGE_STATE_KEY]: { ...state, dismissedUntil: now() + PERM_NUDGE_DISMISS_MS } });
      if (missing.length) ga('perm_banner_action', { action: 'dismiss', provider: permNudgeGaProvider(missing) });
      return { ok: true };
    }),
  };

  /** onMessage handler body: a content script on one of our tabs only. Resolves to the response. */
  function handle(message, sender) {
    const op = message && ops[message.op];
    if (!op || !sender || sender.id !== chrome.runtime.id || !sender.tab) return Promise.resolve({ ok: false, show: false });
    return op(message, sender).catch(() => ({ ok: false, show: false }));
  }
  return { handle, missingProviders };
}

// grant.html's outcome report (#3575): each action at most ONCE per page. Denying and then allowing
// on a second press reads as one denial and one grant, not two denials; a request that THREW is
// `grant_error`, not the user's "no"; access already there when the page opens (granted elsewhere
// after the card's [Allow]) is `already_granted`, so the funnel's success is not lost.
export function createGrantOutcomeReporter(send) {
  const sent = new Set();
  return (action) => {
    if (sent.has(action)) return;
    sent.add(action);
    send(action);
  };
}
