// Sign-in card in the claude.ai sidebar's ad slot for installs blocked by the server (#3751).
//
// Why here: after the shared-key sunset (#2469) ~890 installs stayed blocked for a month while still
// installed — their gauges keep working (read from the site), so nothing looks broken, and every
// existing nudge (badge, notifications, browser-start tab, popup card, mail) lives OUTSIDE claude.ai.
// They do use claude.ai every day, so the sidebar is the one surface they all see. ~70% of them only
// need ONE interactive Google consent; after that the click-free re-login (#2997) takes over.
//
// 🔴 Not an ad (same rule as bg/perm-nudge.js): the SW decides it locally from the block state, it
// is shown to Premium (ad-free) users too, and nothing about the state leaves the browser except GA.
//
// Frequency: every ad round while blocked; [Later]/× hides it for SIDEBAR_LOGIN_LATER_MS. Never for
// an install that declined sign-in (signed out on purpose, 「local only」, paused sync —
// declinedReason, the same test the silent re-login and the offer notification honour).
//
// GA (`authblock_sidebar`, kind):
//   shown   — a round decided to show the card (≤ once a local day)
//   click   — [Continue] pressed
//   ok | cancelled | raced | failed — the sign-in's outcome
//   later   — [Later] / ×
// plus `authblock_recovered` kind=sidebar on the recovery edge (bg/notif-auth-blocked.js).
import { declinedReason, SILENT_OPT_OUT_KEY } from './silent-relogin.js';
import { localDay } from './grantable.js';

export const SIDEBAR_LOGIN_MSG = 'sidebar_login';
export const SIDEBAR_LOGIN_STATE_KEY = 'sidebarLogin';           // storage.local { day, laterUntil }
// Read by authBlockRecoveryParams so `authblock_recovered` can say kind=sidebar.
export const SIDEBAR_LOGIN_SIGNED_KEY = 'authSidebarSigninAt';
export const SIDEBAR_LOGIN_LATER_MS = 24 * 60 * 60 * 1000;
export const SIDEBAR_LOGIN_GA_EVENT = 'authblock_sidebar';

// The storage a decision reads — one list so `eligible` and its callers never disagree.
export const SIDEBAR_LOGIN_STATE_DEFAULTS = Object.freeze({
  authBlocked: false, extToken: null, account_deleted: false,
  [SILENT_OPT_OUT_KEY]: false, loginCtaCollapsed: false, serverSyncPaused: false,
});

/** PURE. Is this install one the card is for? */
export function sidebarLoginEligible(st) {
  if (!st || st.authBlocked !== true) return false;
  if (st.extToken) return false;
  if (st.account_deleted === true) return false;
  return !declinedReason(st);
}

/** PURE. Is the card snoozed by [Later]? A stamp further ahead than one snooze (clock moved back) is ignored. */
export function sidebarLoginSnoozed(state, now) {
  const until = Number(state && state.laterUntil);
  return Number.isFinite(until) && now < until && until - now <= SIDEBAR_LOGIN_LATER_MS;
}

/**
 * The SW side. `signIn(hint)` = googleSignIn(hint, 'sidebar') — resolves {success, email?, error?}.
 * `hint()` = the account this blocked install collects for, or null (then the plain chooser).
 * `afterSignIn()` = start a collection so the dashboard fills again at once.
 */
export function createSidebarLogin({ chrome, sendGAEvent, signIn, hint, afterSignIn = () => {}, now = () => Date.now() }) {
  // Several claude.ai tabs mount at once — serialize so one day's `shown` is counted once.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  // One sign-in at a time: a second tab's click while a window is already up would open another.
  let signing = null;

  const ga = (kind) => { Promise.resolve(sendGAEvent(SIDEBAR_LOGIN_GA_EVENT, { kind })).catch(() => {}); };
  const readAll = () => chrome.storage.local.get({ ...SIDEBAR_LOGIN_STATE_DEFAULTS, [SIDEBAR_LOGIN_STATE_KEY]: null });
  const cardState = (st) => (st[SIDEBAR_LOGIN_STATE_KEY] && typeof st[SIDEBAR_LOGIN_STATE_KEY] === 'object' ? st[SIDEBAR_LOGIN_STATE_KEY] : {});
  async function due() {
    const st = await readAll();
    const state = cardState(st);
    return { st, state, show: sidebarLoginEligible(st) && !sidebarLoginSnoozed(state, now()) };
  }
  // The address the button names. Not trusted from the card: re-resolved here on every op.
  const hintEmail = async () => { try { const h = await hint(); return typeof h === 'string' && h.includes('@') ? h : null; } catch { return null; } };

  const ops = {
    pick: () => serial(async () => {
      const { state, show } = await due();
      if (!show) return { ok: true, show: false };
      const today = localDay(new Date(now()));
      if (state.day !== today) {
        await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: { ...state, day: today } });
        ga('shown');
      }
      return { ok: true, show: true, email: await hintEmail() };
    }),
    // A re-render of a card already on screen: still wanted? (signed in elsewhere, [Later] in another tab)
    still: async () => {
      const { show } = await due();
      return { ok: true, show, email: show ? await hintEmail() : null };
    },
    // `message.email` = the address the clicked card NAMED (null = the plain 「Sign in with Google」).
    // 🔴 Sign in only as that address (Codex R1-B1): if the hint changed since the card was drawn
    // (another account collected, an alias link), the click must not sign in as someone the person
    // was not shown — answer with the current address so the card redraws, and sign nothing in.
    signin: async (message) => {
      // Compared BEFORE joining a sign-in in flight: a second tab naming another address gets the
      // current one back, not the first tab's result (Codex R2 follow-up).
      const email = await hintEmail();
      const named = message && typeof message.email === 'string' ? message.email : null;
      if ((named || '').toLowerCase() !== (email || '').toLowerCase()) return { ok: true, show: true, email, success: false, error: 'changed' };
      if (signing) return signing;
      signing = (async () => {
        const { show } = await due();
        if (!show) return { ok: true, show: false };
        ga('click');
        const res = await signIn(email);
        if (res && res.success) {
          // Stamp BEFORE the recovery edge reads it: the token write already happened inside signIn,
          // but storage.onChanged runs after this turn, so the stamp is in place when the edge reads.
          await chrome.storage.local.set({ [SIDEBAR_LOGIN_SIGNED_KEY]: now() });
          ga('ok');
          Promise.resolve().then(afterSignIn).catch(() => {});
          return { ok: true, show: false, success: true };
        }
        const err = res && res.error;
        ga(err === 'cancelled' || err === 'raced' ? err : 'failed');
        return { ok: true, show: err !== 'raced', success: false, error: err || 'failed' };
      })().finally(() => { signing = null; });
      return signing;
    },
    later: () => serial(async () => {
      const st = await readAll();
      await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: { ...cardState(st), laterUntil: now() + SIDEBAR_LOGIN_LATER_MS } });
      ga('later');
      return { ok: true, show: false };
    }),
  };

  /** onMessage handler body: a content script in one of our tabs only. Resolves to the response. */
  function handle(message, sender) {
    const op = message && Object.prototype.hasOwnProperty.call(ops, message.op) ? ops[message.op] : null;
    if (!op || !sender || sender.id !== chrome.runtime.id || !sender.tab) return Promise.resolve({ ok: false, show: false });
    return op(message, sender).catch(() => ({ ok: false, show: false }));
  }
  return { handle };
}
