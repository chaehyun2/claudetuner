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
// Frequency (2026-12-23 user decision, 1.59.29): the card SHARES the ad slot — it takes a round with
// probability SIDEBAR_LOGIN_CHANCE (1 in 3; the other rounds show the ads / the access card as usual), at
// most SIDEBAR_LOGIN_DAILY_ROUNDS rounds a local day, and after SIDEBAR_LOGIN_QUIET_DAYS days shown with no
// click it rests SIDEBAR_LOGIN_REST_MS. [Later]/× still hides it for SIDEBAR_LOGIN_LATER_MS. Until 1.59.28 it
// took EVERY round until answered — never a second area, but it pushed the ads out. Never for
// an install that declined sign-in (signed out on purpose, 「local only」, paused sync —
// declinedReason, the same test the silent re-login and the offer notification honour).
//
// 2026-12-23 (#4474): also for installs that are NOT blocked but hold no token — a new install that never
// signed in (`login_first`, ~3,300 a month still collecting claude.ai usage while every send is withheld;
// only ~1 in 5 ever saw the popup's sign-in card) and one that lost its token (`token_lost`). Same card,
// same rules; their copy says what signing in adds, and their GA is a separate event (`login_sidebar`,
// `reason`) so the blocked-install measurement (#3754, #3761) stays as it was.
//
// GA (`authblock_sidebar` for blocked installs, `login_sidebar` + `reason` for the other two; kind):
//   shown   — a round decided to show the card (≤ once a local day)
//   click   — [Continue] pressed
//   ok | cancelled | raced | failed — the sign-in's outcome
//   later   — [Later] / ×
// plus `authblock_recovered` kind=sidebar on the recovery edge (bg/notif-auth-blocked.js) — the stamp
// it reads is stored right before the token exchange (#4558).
import { declinedReason, SILENT_OPT_OUT_KEY } from './silent-relogin.js';
import { localDay } from './grantable.js';

export const SIDEBAR_LOGIN_MSG = 'sidebar_login';
export const SIDEBAR_LOGIN_STATE_KEY = 'sidebarLogin';           // storage.local { day, laterUntil }
// Read by authBlockRecoveryParams so `authblock_recovered` can say kind=sidebar.
export const SIDEBAR_LOGIN_SIGNED_KEY = 'authSidebarSigninAt';
export const SIDEBAR_LOGIN_LATER_MS = 24 * 60 * 60 * 1000;
// Sharing the ad slot (see Frequency above). 1 in 3 rounds ≈ one card per ~9 minutes at the default 3-minute
// rotation; 4 rounds ≈ 12 minutes on screen a day; 7 silent days then 14 days of rest (the access card's
// own rest after ×, bg/perm-nudge.js) — a reminder, never a fixture.
export const SIDEBAR_LOGIN_CHANCE = 1 / 3;
export const SIDEBAR_LOGIN_DAILY_ROUNDS = 4;
export const SIDEBAR_LOGIN_QUIET_DAYS = 7;
export const SIDEBAR_LOGIN_REST_MS = 14 * 24 * 60 * 60 * 1000;
export const SIDEBAR_LOGIN_GA_EVENT = 'authblock_sidebar';
export const SIDEBAR_LOGIN_NEW_GA_EVENT = 'login_sidebar';
export const SIDEBAR_KIND_BLOCKED = 'auth_blocked';
export const SIDEBAR_KIND_LOGIN_FIRST = 'login_first';
export const SIDEBAR_KIND_TOKEN_LOST = 'token_lost';

// The storage a decision reads — one list so `eligible` and its callers never disagree.
export const SIDEBAR_LOGIN_STATE_DEFAULTS = Object.freeze({
  authBlocked: false, extToken: null, account_deleted: false,
  [SILENT_OPT_OUT_KEY]: false, loginCtaCollapsed: false, serverSyncPaused: false,
});

/**
 * PURE. Which sign-in the card is for, or null. Blocked first (the server refused it), then the two
 * withheld states. 🔴 `withheld` is bg/storage.js serverSyncWithheldReason()'s answer — the ONE owner of
 * that gate (test/login-first-guard.mjs); this never re-derives it from the storage keys.
 */
export function sidebarLoginKind(st, withheld = null) {
  if (!st || st.extToken) return null;
  if (st.account_deleted === true || declinedReason(st)) return null;
  if (st.authBlocked === true) return SIDEBAR_KIND_BLOCKED;
  if (withheld === SIDEBAR_KIND_LOGIN_FIRST || withheld === SIDEBAR_KIND_TOKEN_LOST) return withheld;
  return null;
}
/** PURE. Is this install one the card is for? */
export function sidebarLoginEligible(st, withheld = null) {
  return sidebarLoginKind(st, withheld) !== null;
}

/** PURE. Is the card snoozed by [Later]? A stamp further ahead than one snooze (clock moved back) is ignored. */
export function sidebarLoginSnoozed(state, now) {
  const until = Number(state && state.laterUntil);
  if (Number.isFinite(until) && now < until && until - now <= SIDEBAR_LOGIN_LATER_MS) return true;
  // The rest after SIDEBAR_LOGIN_QUIET_DAYS silent days — same clock-moved-back bound.
  const rest = Number(state && state.restUntil);
  return Number.isFinite(rest) && now < rest && rest - now <= SIDEBAR_LOGIN_REST_MS;
}
/**
 * PURE. Does THIS ad round go to the card? `state` = the stored { day, rounds, shownDays }, `roll` a fresh
 * Math.random(). Returns the state to store when it does, null when the round stays the ads'.
 */
export function sidebarLoginRound(state, today, roll) {
  const st = state && typeof state === 'object' ? state : {};
  const sameDay = st.day === today;
  const rounds = sameDay ? (Number(st.rounds) || 0) : 0;
  if (rounds >= SIDEBAR_LOGIN_DAILY_ROUNDS || !(roll < SIDEBAR_LOGIN_CHANCE)) return null;
  return { ...st, day: today, rounds: rounds + 1, shownDays: (Number(st.shownDays) || 0) + (sameDay ? 0 : 1) };
}

/**
 * The SW side. `signIn(hint, kind)` = googleSignIn(hint, …) — resolves {success, email?, error?}.
 * `hint(kind)` = the account this install should sign in as for that kind, or null (then the plain chooser).
 * `afterSignIn()` = start a collection so the dashboard fills again at once.
 */
export function createSidebarLogin({ chrome, sendGAEvent, signIn, hint, withheld = async () => null, afterSignIn = () => {}, now = () => Date.now(), random = Math.random }) {
  // Several claude.ai tabs mount at once — serialize so one day's `shown` is counted once.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  // One sign-in at a time: a second tab's click while a window is already up would open another.
  let signing = null;
  let signingEmail = null;   // the address that sign-in is for (null = the plain chooser)

  const ga = (kind, who) => {
    const [name, params] = who === SIDEBAR_KIND_BLOCKED ? [SIDEBAR_LOGIN_GA_EVENT, { kind }] : [SIDEBAR_LOGIN_NEW_GA_EVENT, { kind, reason: who }];
    Promise.resolve(sendGAEvent(name, params)).catch(() => {});
  };
  const readAll = () => chrome.storage.local.get({ ...SIDEBAR_LOGIN_STATE_DEFAULTS, [SIDEBAR_LOGIN_STATE_KEY]: null });
  const cardState = (st) => (st[SIDEBAR_LOGIN_STATE_KEY] && typeof st[SIDEBAR_LOGIN_STATE_KEY] === 'object' ? st[SIDEBAR_LOGIN_STATE_KEY] : {});
  async function due() {
    const st = await readAll();
    const state = cardState(st);
    let w = null;
    try { w = await withheld(); } catch { /* unknown → only the blocked card, as before */ }
    const who = sidebarLoginKind(st, w);
    return { st, state, who, show: who !== null && !sidebarLoginSnoozed(state, now()) };
  }
  // The address the button names. Not trusted from the card: re-resolved here on every op.
  const hintEmail = async (who) => { try { const h = await hint(who); return typeof h === 'string' && h.includes('@') ? h : null; } catch { return null; } };

  const ops = {
    pick: () => serial(async () => {
      const { state, show, who } = await due();
      if (!show) return { ok: true, show: false };
      const today = localDay(new Date(now()));
      // Shown on enough days with no click: rest, and let the ads have the slot (a new day only).
      if (state.day !== today && (Number(state.shownDays) || 0) >= SIDEBAR_LOGIN_QUIET_DAYS) {
        await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: { ...state, shownDays: 0, restUntil: now() + SIDEBAR_LOGIN_REST_MS } });
        return { ok: true, show: false };
      }
      // This round is the ads' unless the roll gives it to the card (Frequency above).
      const next = sidebarLoginRound(state, today, random());
      if (!next) return { ok: true, show: false };
      await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: next });
      if (state.day !== today) ga('shown', who);
      return { ok: true, show: true, kind: who, email: await hintEmail(who) };
    }),
    // A re-render of a card already on screen: still wanted? (signed in elsewhere, [Later] in another tab)
    still: async () => {
      const { show, who } = await due();
      return { ok: true, show, kind: show ? who : null, email: show ? await hintEmail(who) : null };
    },
    // `message.email` = the address the clicked card NAMED (null = the plain 「Sign in with Google」).
    // 🔴 Sign in only as that address (Codex R1-B1): if the hint changed since the card was drawn
    // (another account collected, an alias link), the click must not sign in as someone the person
    // was not shown — answer with the current address so the card redraws, and sign nothing in.
    signin: async (message) => {
      // Compared BEFORE joining a sign-in in flight: a second tab naming another address gets the
      // current one back, not the first tab's result (Codex R2 follow-up).
      const { who: whoNow } = await due();
      const email = await hintEmail(whoNow);
      const named = message && typeof message.email === 'string' ? message.email : null;
      if ((named || '').toLowerCase() !== (email || '').toLowerCase()) return { ok: true, show: true, kind: whoNow, email, success: false, error: 'changed' };
      // A sign-in in flight is joined only by a card naming the SAME address (#3752): the hint can change while A's
      // window is up, and a second tab's card naming B must not be handed A's result as its own.
      if (signing) {
        if ((signingEmail || '').toLowerCase() !== (named || '').toLowerCase()) return { ok: true, show: true, kind: whoNow, email, success: false, error: 'changed' };
        return signing;
      }
      signingEmail = email;
      signing = (async () => {
        const { show, who } = await due();
        if (!show) return { ok: true, show: false };
        ga('click', who);
        // 🔴 #4558: the stamp goes in BEFORE the token exchange, through signIn's `beforeExchange`.
        // The exchange clears `authBlocked` inside signIn, and the recovery edge reads the stamp in
        // that tick — a stamp written after signIn returned was always too late (28 sidebar sign-ins,
        // 0 `kind=sidebar` recoveries, 2026-12-17~23). Withdrawn below if the sign-in did not happen,
        // so a later sign-in elsewhere is not credited to the card.
        // Blocked installs only — the stamp names the recovery `kind=sidebar` (#3754 measurement).
        let stamped = false;
        const beforeExchange = who === SIDEBAR_KIND_BLOCKED
          ? async () => { await chrome.storage.local.set({ [SIDEBAR_LOGIN_SIGNED_KEY]: now() }); stamped = true; }
          : null;
        const res = await signIn(email, who, { beforeExchange });
        const success = !!(res && res.success);
        if (stamped && !success) await chrome.storage.local.remove(SIDEBAR_LOGIN_SIGNED_KEY).catch(() => {});
        // A click is an answer: the silent-days count that leads to the rest starts over.
        await serial(async () => { const st = await readAll(); await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: { ...cardState(st), shownDays: 0 } }); }).catch(() => {});
        if (success) {
          ga('ok', who);
          Promise.resolve().then(afterSignIn).catch(() => {});
          return { ok: true, show: false, success: true };
        }
        const err = res && res.error;
        ga(err === 'cancelled' || err === 'raced' ? err : 'failed', who);
        return { ok: true, show: err !== 'raced', success: false, error: err || 'failed' };
      })().finally(() => { signing = null; signingEmail = null; });
      return signing;
    },
    later: () => serial(async () => {
      const st = await readAll();
      await chrome.storage.local.set({ [SIDEBAR_LOGIN_STATE_KEY]: { ...cardState(st), laterUntil: now() + SIDEBAR_LOGIN_LATER_MS } });
      let w = null;
      try { w = await withheld(); } catch { /* unknown */ }
      ga('later', sidebarLoginKind(st, w));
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
