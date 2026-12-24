// Google sign-in for the extension: launchWebAuthFlow → id_token → ext_token, plus the
// 「Continue as B」 offer card. acceptLoginOffer and trySilentRelogin stay in background.js
// because they start a collection (collectAndSend lives there).
// Moved verbatim from background.js (#3400) — no listener is registered here.
import { sendGAEvent } from './analytics.js';
import { decodeJwtPayload } from './ext-token-claims.js';
import { PROFILE_PHOTO_KEY, profilePhotoRecord } from './profile-photo.js';
import { declinedReason, buildSilentAuthUrl, SILENT_GA_EVENT } from './silent-relogin.js';
import { getConfig, setExtToken, setExtTokenIf } from './storage.js';
import { notifyLoginOfferOnce } from './notifications.js';

// Google OAuth **web** client id — the SAME one the dashboard uses (site/shared/auth.js) and the
// only audience the worker accepts (`aud !== GOOGLE_CLIENT_ID` → 401, utils/google-token.ts).
// launchWebAuthFlow lets an extension reuse a web client id, which is precisely why we use it
// instead of chrome.identity.getAuthToken — that one forces a Chrome-app client id and a second
// accepted audience on the server. Public value (it ships in dashboard JS), not a secret.
// 🔴 Requires `https://<extension-id>.chromiumapp.org/` in the client's authorized redirect URIs.
export const GOOGLE_CLIENT_ID = '1073913781930-7r6v6nim1unn7so8s6jueap2a28eprla.apps.googleusercontent.com';

/**
 * Google sign-in → ext_token('full'). ONE implementation for the popup button (GOOGLE_SIGNIN) and the
 * 「Continue as B」 notification (acceptLoginOffer, #3070 step 2). `hint` = the offered account;
 * `via` = where the click came from, for GA (`login_first` = the popup card, as 1.56.34 reported).
 * `beforeExchange` = awaited once Google has answered, right before the token exchange (see below).
 * @returns {Promise<{success: true, email: string, name: string} | {success: false, error: string}>}
 */
export async function googleSignIn(hint = null, via = 'login_first', { beforeExchange = null } = {}) {
  try {
    const redirectUri = chrome.identity.getRedirectURL();
    // `nonce` is required for response_type=id_token, and it only guards anything if somebody
    // CHECKS it on the way back — see the comparison after the redirect. Until 2026-07-27 this
    // line claimed to be "our replay guard" while nothing anywhere read the claim: not here,
    // and not on the server (`verifyGoogleIdToken` checks `aud` + `email_verified` only, and
    // never sees this value). A guard that exists only in a comment is worse than none — the
    // next reader stops looking.
    const nonce = crypto.randomUUID();
    // #3070 「Continue as B」: the login card names the Google account the hintless probe found
    // (bg/silent-relogin.js discoverOffer). The person clicked a button that NAMED B, so one
    // prompt=none round trip for exactly B — no window — and the account Google returns must
    // be B. Anything else (B's session gone, another account) falls through to the ordinary
    // chooser below, pre-selected on B, where the person picks with their own eyes.
    hint = typeof hint === 'string' && hint.includes('@') ? hint : null;
    let redirect = null;
    if (hint) {
      try {
        const r = await chrome.identity.launchWebAuthFlow({
          url: buildSilentAuthUrl({ clientId: GOOGLE_CLIENT_ID, redirectUri, nonce, hint }), interactive: false,
        });
        const tok = r ? new URLSearchParams(new URL(r).hash.slice(1)).get('id_token') : null;
        const claims = tok ? decodeJwtPayload(tok) : null;
        if (claims?.nonce === nonce && String(claims.email || '').toLowerCase() === hint.toLowerCase()) redirect = r;
      } catch { /* no session for B any more → the chooser */ }
    }
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
      + `?client_id=${encodeURIComponent(GOOGLE_CLIENT_ID)}`
      + '&response_type=id_token'
      + `&redirect_uri=${encodeURIComponent(redirectUri)}`
      + `&scope=${encodeURIComponent('openid email profile')}`
      + `&nonce=${encodeURIComponent(nonce)}`
      + '&prompt=select_account'
      + (hint ? `&login_hint=${encodeURIComponent(hint)}` : '');
    if (!redirect) redirect = await chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
    if (!redirect) return { success: false, error: 'cancelled' };
    // id_token comes back in the URL FRAGMENT (implicit flow), never the query string.
    const idToken = new URLSearchParams(new URL(redirect).hash.slice(1)).get('id_token');
    if (!idToken) return { success: false, error: 'no_id_token' };

    // Bind the token to THIS request: Google echoes our nonce into the id_token, so one
    // minted for a different request cannot be substituted into this redirect.
    // 🔴 Scope of the guarantee, stated so nobody over-trusts it again — this reads an
    // UNVERIFIED payload client-side, so it stops substitution in this flow, NOT forgery.
    // Authenticity stays the server's job (signature + `aud` in verifyGoogleIdToken).
    if (decodeJwtPayload(idToken)?.nonce !== nonce) {
      console.warn('[Claude Tuner] Google sign-in: id_token nonce mismatch — refusing');
      return { success: false, error: 'nonce_mismatch' };
    }

    // Both the notification and the sidebar card (#3751) answer after a delay in which the person may have
    // chosen 「local only」 or signed in another way — store only if they still want this sign-in.
    // 🔴 #4558: the exchange clears `authBlocked`, and the recovery edge (background.js) reads the
    // episode keys in that same tick — so a caller's marker for that edge has to be stored BEFORE the
    // exchange, never after this function returns (same order as the click-free re-login's marker).
    // A marker that fails to store must not fail the sign-in.
    if (beforeExchange) { try { await beforeExchange(); } catch { /* measurement only */ } }
    const res = await exchangeGoogleIdToken(idToken, { conditional: via === 'notification' || via === 'sidebar' });
    if (!res.ok) return { success: false, error: res.error };
    // #3070: did the offer turn into a sign-in, and as the offered account?
    if (hint) sendGAEvent(SILENT_GA_EVENT, { kind: res.email?.toLowerCase() === hint.toLowerCase() ? 'offer_accept' : 'offer_other', reason: via }).catch(() => {});
    return { success: true, email: res.email, name: res.name };
  } catch (e) {
    // launchWebAuthFlow rejects when the user closes the window — not an error worth surfacing
    // as a failure message beyond "cancelled". Chrome's text for a closed window is
    // "The user did not approve access." (identity_constants.h kUserRejected); until #4558 only
    // closed/cancel(l)ed matched, so every closed window was reported as a failure.
    const msg = String(e?.message || e);
    return { success: false, error: /closed|canceled|cancelled|did not approve/i.test(msg) ? 'cancelled' : msg };
  }
}

/** Show the offer notification if one is due; GA counts the ones that reached the screen. */
export function maybeNotifyLoginOffer() {
  notifyLoginOfferOnce().then((r) => {
    if (r === 'shown') sendGAEvent(SILENT_GA_EVENT, { kind: 'offer_notified', reason: 'login_first' }).catch(() => {});
  }).catch(() => {});
}

/**
 * Google id_token → ext_token('full') and the local state a sign-in leaves behind. ONE writer for
 * the popup button (GOOGLE_SIGNIN) and the click-free re-login (bg/silent-relogin.js, #2997), so
 * the two can never disagree about what "signed in" means.
 * `silent`: nobody clicked. It goes to /ext-google-silent (never creates or resurrects an account —
 * and a worker without that route 404s, writing nothing: Codex R1-B3), and it stores only if the
 * install is STILL blocked and tokenless at write time (setExtTokenIf, the single-writer chain), so
 * a late reply can never overwrite a manual sign-in that finished meanwhile (Codex R1-B1).
 * @returns {Promise<{ok: true, email: string, name: string} | {ok: false, error: string}>}
 */
export async function exchangeGoogleIdToken(idToken, { silent = false, conditional = silent } = {}) {
  const config = await getConfig();
  const resp = await fetch(`${config.serverUrl}/api/auth/${silent ? 'ext-google-silent' : 'ext-google'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ google_token: idToken }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ext_token) return { ok: false, error: data.error || (resp.status === 404 ? 'not_found' : 'signin_failed') };

  // Everything a sign-in leaves behind, written in ONE turn of the token chain with the token.
  const persistAccount = async () => {
    await chrome.storage.local.set({
      independentAccount: { email: data.email, name: data.name || '' },
    });
    // The debate room's own avatar (bg/profile-photo.js): the photo Google put in this same
    // id_token, bound to the account the server just confirmed. The server verified the token
    // (resp.ok above); this only peeks at a display claim.
    const photo = profilePhotoRecord(data.email, decodeJwtPayload(idToken));
    if (photo) await chrome.storage.local.set({ [PROFILE_PHOTO_KEY]: photo });
    else await chrome.storage.local.remove(PROFILE_PHOTO_KEY);
    await chrome.storage.local.remove(['showLoginPrompt', 'needsFullLogin', 'authBlocked', 'account_deleted']);
  };
  // `conditional` (#3070 step 2, Codex R4-B1): store only if the person has not said no meanwhile —
  // the notification click goes to /ext-google (a click may sign up) but its answer can land after a
  // 「local only」 chosen in the popup. Same single-writer check as the silent path.
  if (conditional) {
    const stored = await setExtTokenIf(data.ext_token,
      (st) => !st.extToken && st.account_deleted !== true && !declinedReason(st), persistAccount);
    return stored ? { ok: true, email: data.email, name: data.name || '' } : { ok: false, error: 'raced' };
  }
  // 🔴 setExtToken, NOT a raw set: it is the choke point that records
  // `everHadProvenToken` (and ends a token-withheld retry episode). Writing `extToken`
  // directly here meant a LOGIN-proven token left no trace, so a later token loss fell
  // back to the shared key silently — for exactly the population this is meant to protect
  // (Codex DEPLOY-BLOCKER).
  await setExtToken(data.ext_token);
  await persistAccount();
  return { ok: true, email: data.email, name: data.name || '' };
}
