// ui/compare/perm-funnel.js — 「질문 먼저」 site-access screen (v2) and its funnel measurement.
//
// WHY (GA ext, 4 weeks to 2026-12-22): of 396 people who met a ChatGPT / Gemini access gate only
// ~132 ever answered Chrome's prompt (120 allowed, 12 said no) — the rest never pressed anything.
// The page showed up to four buttons that all did the same thing (strip 「모두 연결」, a gate per
// column, each with a meaningless 「다시 확인」), titled 「권한 필요」 like an error, before the person
// had even typed — while 「보내기」 already asks for access by itself (#1838). And someone who said
// no at 「보내기」 was stopped right after by the single-provider hold (#2418 U4) and asked again.
//
// v2 (the #2418 A/B `on` arm only; `off` keeps today's page as the control):
//   · the first move is the question: the strip and the gates say 「보내기를 누르면 처음 한 번 Chrome이
//     묻는다」, what allowing does and what Chrome's dialog will call it; one quiet 「지금 허용하기」;
//   · a refusal is an answer: the send goes to the AIs that are ready, no hold, and every gate says
//     how to come back (「다시 허용하기」);
//   · signed out of Claude Tuner: no access button at all — the sign-in notice is the only next step.
//
// Measurement (BOTH arms, so v2 is compared with the control and with the v1 strip before it), all
// per visit and carrying `visit_id` + `arm`, `kind` = the screen version:
//   perm_seen  — the visit showed a site-access gate (once)
//   perm_ask   — Chrome's prompt was started (`action` = strip | gate | send | row)
//   permission_result — per provider, now with `reason` granted | denied | unavailable
//   perm_send  — the visit's first ACCEPTED send after perm_seen (`reason` = the last answer, or undecided)
//   perm_leave — the page was hidden for the first time with perm_seen and no send yet
// Only event names and the already-registered GA dimensions (arm, kind, action, reason) — no new
// custom dimension is needed to read the funnel (docs/plans/compare-activation-onboarding.md §12).

export const PERM_UI_V2 = 'v2';
export const PERM_UI_BASE = 'base';
// What a v2 permission gate says, by the page's state (permGateMode).
export const PERM_GATE_BASE = 'base';         // control arm: today's gate
export const PERM_GATE_ASK_AT_SEND = 'send';  // cross-check before the first send: 「보내기」 asks
export const PERM_GATE_REFUSED = 'refused';   // …and the person already said no on this visit
export const PERM_GATE_ALLOW = 'allow';       // debate tab: 「보내기」 does not ask there — the gate's button is the way
export const PERM_GATE_ALLOW_NEXT = 'next';   // mid-session: allowing joins from the next 「새 대화」
export const PERM_GATE_SIGNIN = 'signin';     // Claude Tuner signed out: nothing to allow yet
export const PERM_REASON_GRANTED = 'granted';
export const PERM_REASON_DENIED = 'denied';
export const PERM_REASON_UNAVAILABLE = 'unavailable';
export const PERM_REASON_UNDECIDED = 'undecided';

/** The v2 gate mode for a permission gate — a pure function of the page state. */
export function permGateMode({ v2, loggedIn, crosscheck, sessionStarted, refused }) {
  if (!v2) return PERM_GATE_BASE;
  if (loggedIn !== true) return PERM_GATE_SIGNIN;
  if (sessionStarted) return PERM_GATE_ALLOW_NEXT;
  if (!crosscheck) return PERM_GATE_ALLOW;
  return refused ? PERM_GATE_REFUSED : PERM_GATE_ASK_AT_SEND;
}
/** A prompt's outcome as one word: `unavailable` (the iframe would not show it) wins over a plain no. */
export function permReason(granted, unavailable) {
  if (granted) return PERM_REASON_GRANTED;
  return unavailable ? PERM_REASON_UNAVAILABLE : PERM_REASON_DENIED;
}

/** Installs the funnel slice onto `ctx` — after installReadinessStrip (it owns `visitId`). */
export function installPermFunnel(ctx) {
  const { state, track, doc } = ctx;
  let seen = false;
  let sent = false;
  let left = false;
  const v2 = () => state.onboardArm === 'on';
  const base = () => ({ visit_id: ctx.visitId, arm: state.onboardArm || 'pending', kind: v2() ? PERM_UI_V2 : PERM_UI_BASE });

  /**
   * A site-access gate is on screen (column-gate.js renderColumnGate) — counted once per visit. Never on a
   * Slack `?cse=` page: it sends by itself, and its automatic send would read as a person's (#4446).
   * Without a seen gate the visit reports no perm_send / perm_leave either.
   */
  function notePermSeen() {
    if (seen || state.cseMode) return;
    seen = true;
    const n = ctx.permissionPendingProviders ? ctx.permissionPendingProviders().length : 0;
    track('perm_seen', { ...base(), providers_n: Math.max(n, 1) });
  }
  /** Chrome's prompt is starting — `action` is the path that asked. */
  function notePermAsk(action) {
    track('perm_ask', { ...base(), action: action || 'gate' });
  }
  /** The prompt answered: remember the last answer of this visit (the v2 gates and the hold read it). */
  function notePermAnswer(granted, unavailable) {
    state.permOutcome = permReason(granted, unavailable);
    return state.permOutcome;
  }
  /** The visit's first ACCEPTED send (port.js CONSUME_OK) — after a gate was seen, report how the visit got here. */
  function notePermSend() {
    if (sent) return;
    sent = true;
    if (seen) track('perm_send', { ...base(), reason: state.permOutcome || PERM_REASON_UNDECIDED });
  }
  /** The page hid for the first time (tab switched / closed) with a gate seen and nothing sent yet. */
  function onHidden() {
    if (left || sent || !seen || !doc || doc.visibilityState !== 'hidden') return;
    left = true;
    track('perm_leave', { ...base(), reason: state.permOutcome || PERM_REASON_UNDECIDED });
  }
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onHidden);
  /** v2: the person said no on this visit (the gates switch to 「다시 허용하기」, the single-provider hold steps aside). */
  const permRefused = () => v2() && state.permOutcome === PERM_REASON_DENIED; // `unavailable` moved to the extension tab — not a no

  Object.assign(ctx, { notePermSeen, notePermAsk, notePermAnswer, notePermSend, permRefused, permV2: v2 });
}
