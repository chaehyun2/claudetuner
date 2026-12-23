// 「Smart use」 (turn on Smart Limit Reset) beside the reset passes: the claude.ai / chatgpt.com sidebars and the popup's detail view.
//
// Shown only to someone who can use it now: holds a pass of that service, the service's auto-use switch
// is off, signed in with the server reachable (a spend needs a server lease). The switch itself stays in
// the options page — a used pass cannot be undone, so it is turned on where the rules are written.
// The SW decides for the sidebars, which only draw `rpOffer` / `rpOn` (bg/sidebar-usage.js); the popup reads readRpAuto itself
// (ui/reset-pass-ui.js). Both send the press here. One press
// rests the button for RP_OFFER_HIDE_MS whether or not the switch was turned on: the line has no room for ×.
//
// GA: bg/cg-promo.js's promo_click with card = rp_offer, surface = <service>_sidebar | <service>_popup (the button) |
// <service>_popup_advice (the link under 「use it or lose it」). 「✓ Smart use on」 adds _on: not a turn-on press.
import { RP_AUTO_ENABLED, RP_AUTO_PROVIDERS, RP_AUTO_DEFAULTS } from './constants.js';
import { effectiveAutoPrefs, RP_AUTO_LOCAL_DEFAULTS, RP_AUTO_PREF_KEYS } from './reset-pass-auto-policy.js';
import { holdsAny, liveResetPasses } from './reset-pass-model.js';
import { loginProvenTokenEmail } from './skill-update-server.js';
import { isServerSyncStalled } from './server-reach.js';

export const RP_OFFER_MSG = 'rp_offer';
// storage.local, ms. One key per service: presses in two tabs at once cannot overwrite each other.
export const rpOfferHideKey = (provider) => `rpOfferHiddenUntil_${provider}`;
export const RP_OFFER_HIDE_MS = 24 * 60 * 60 * 1000; // one day: someone who looked but left it off is asked again
const RP_AUTO_OPTIONS_URL = 'options.html#rp-auto-block';
const offerable = (provider) => RP_AUTO_ENABLED === true && RP_AUTO_PROVIDERS.includes(provider);

/**
 * PURE. Does this org hold a pass auto-use could spend? Kinds known too: a ChatGPT summary without its
 * detail may count shadow credits auto-use never spends (decideAutoUse answers null there).
 */
export function holdsAutoUsablePass(resetPasses, now) {
  const live = liveResetPasses(resetPasses, now);
  return holdsAny(live) && live.kinds_known === true;
}

/** PURE. May the offer be drawn for this service's panel? `hidden` = rpOfferHideKey's value. */
export function rpOfferEligible({ provider, resetPasses, sync, hidden, signedIn, stalled, now }) {
  if (!offerable(provider) || !signedIn || stalled) return false;
  if (!sync || sync[RP_AUTO_PREF_KEYS[provider]] === true) return false;
  const until = Number(hidden);
  // A stamp further ahead than one hide (clock moved back) is ignored.
  if (Number.isFinite(until) && now < until && until - now <= RP_OFFER_HIDE_MS) return false;
  return holdsAutoUsablePass(resetPasses, now);
}

const NOTHING = Object.freeze({ offer: false, on: false });
/**
 * For the passes of one org, over storage: `offer` = rpOfferEligible; `on` = auto-use is switched on for this service and
 * can run here (same conditions, minus the hide). Never throws: an unreadable state is neither.
 */
export async function readRpAuto(provider, resetPasses) {
  if (!offerable(provider) || !holdsAutoUsablePass(resetPasses, Date.now())) return NOTHING;
  try {
    const hideKey = rpOfferHideKey(provider);
    const [local, sync, stalled, email] = await Promise.all([
      chrome.storage.local.get({ account_deleted: false, [hideKey]: null, ...RP_AUTO_LOCAL_DEFAULTS }),
      chrome.storage.sync.get(RP_AUTO_DEFAULTS),
      isServerSyncStalled(),
      loginProvenTokenEmail(), // what the server lease of a spend asks for (bg/reset-pass-auto.js)
    ]);
    const prefs = effectiveAutoPrefs({ sync, local, email: email?.toLowerCase() });
    const signedIn = !!email && local.account_deleted !== true;
    return {
      offer: rpOfferEligible({ provider, resetPasses, sync: prefs, hidden: local[hideKey], signedIn, stalled, now: Date.now() }),
      on: prefs[RP_AUTO_PREF_KEYS[provider]] === true && signedIn && !stalled,
    };
  } catch { return NOTHING; }
}

// Sync paused, login blocked, account deleted (bg/server-reach.js, bg/block-state.js); the switches set from the phone app.
const RP_OFFER_STATE_KEYS = ['serverSyncPaused', 'authBlocked', 'account_deleted', ...Object.keys(RP_AUTO_LOCAL_DEFAULTS)];
/** PURE. Does this storage change alter whether the offer is drawn? (→ the open panels re-ask) */
export function rpOfferChanged(changes, area) {
  return (area === 'sync' && Object.values(RP_AUTO_PREF_KEYS).some((k) => changes[k]))
    || (area === 'local' && (RP_AUTO_PROVIDERS.some((p) => changes[rpOfferHideKey(p)])
      || RP_OFFER_STATE_KEYS.some((k) => changes[k])
      // Signed in or out; a routine token refresh changes nothing here.
      || (!!changes.extToken && !changes.extToken.newValue !== !changes.extToken.oldValue)));
}

/** The press ({ provider, spot? }, from a content script on one of our tabs or from our popup): opens the settings, then rests the button. */
export function createRpOffer({ chrome, sendGAEvent, now = () => Date.now() }) {
  async function handle(message, sender) {
    const provider = message && message.provider;
    if (!sender || sender.id !== chrome.runtime.id || !offerable(provider)) return { ok: false };
    // The popup / side panel has no tab of its own (popup.html opened as a tab does).
    const popup = typeof sender.url === 'string' && sender.url.split(/[?#]/)[0] === chrome.runtime.getURL('popup.html');
    if (!popup && !sender.tab) return { ok: false };
    const on = message.spot === 'on';
    const where = `${popup ? 'popup' : 'sidebar'}${on ? '_on' : popup && message.spot === 'advice' ? '_advice' : ''}`;
    await chrome.tabs.create({ url: chrome.runtime.getURL(RP_AUTO_OPTIONS_URL) });
    Promise.resolve(sendGAEvent('promo_click', { card: 'rp_offer', surface: `${provider}_${where}` })).catch(() => {});
    if (!on) await chrome.storage.local.set({ [rpOfferHideKey(provider)]: now() + RP_OFFER_HIDE_MS });
    return { ok: true };
  }
  return { handle: (m, s) => handle(m, s).catch(() => ({ ok: false })) };
}
