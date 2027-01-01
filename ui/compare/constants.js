// ui/compare/constants.js — every module-level constant of the compare page (compare.js), in one
// place so the mountComparePage() slices under ui/compare/ import what they use instead of closing
// over compare.js. Values, comments and order are exactly as they were in compare.js; compare.js
// re-exports the public ones (COMPARE_PORT_NAME, PRO_URL, KEEPALIVE_MS, …) so its consumers are
// unchanged. Its only imports are the vendored package's import-free facts files (site origins,
// output-image types, MIME table — #2054; error codes and cut vocabulary — #2067), so it stays free
// of anything with behavior.

import { SITE_ORIGINS } from '../../vendor-ai/sites.js';
import { CUT_REASONS, ERROR_CODES, RETRACTION_MAX_CHARS } from '../../vendor-ai/errors.js';
import { OUTPUT_IMAGE_MIMES } from '../../vendor-ai/output-image.js';
import { MIME_BY_EXTENSION } from '../../vendor-ai/mime.js';
import { GEMINI_FOLLOW_UP_REFUSED_CODE } from '../../vendor-ai/gemini-batch.js';

// 🔑 THE COMPARE WIRE CONSTANTS LIVE HERE AND ONLY HERE (#2065): the port name, providers, column
// cap, ID/share patterns and share limits below are imported by the service worker (bg/compare.js
// re-exports them) — the page and the SW used to carry twin copies that could drift apart, and a
// drifted port name or ID pattern fails silently (the port never connects / ids are dropped).

export const COMPARE_PORT_NAME = 'ctcmp-compare';
export const COMPARE_PROVIDERS = Object.freeze(['claude', 'gemini', 'chatgpt']);
// Column model (2026-09-20, .omc/handoffs/cmp-columns-contract.md): a column is a PROVIDER + a
// MODEL — `colId` = `${provider}:${modelId || 'auto'}` (`claude:auto`, `claude:claude-opus-5`),
// unique per session, at most MAX_COLUMNS on the page. Everything that used to be keyed by
// provider (state.columns, routing, provenance, history, the wire) is keyed by colId; what is a
// PROVIDER fact (login gate, permission, plan, gauges, status.providers) stays per provider and is
// joined through `col.provider`. A bare provider id is the LEGACY key — an old history entry, an
// event from an SW that only names the provider — and reads as that provider's `auto` column
// (the first column of the provider on the page).
export const MAX_COLUMNS = 6;
export const MODEL_AUTO_ID = 'auto';
export const colIdOf = (provider, model) => `${provider}:${model == null || model === '' ? MODEL_AUTO_ID : String(model)}`;
/** `{provider, model}` of a colId (model null = auto), or null when the provider is not one of ours. A bare provider id = its auto column. */
export function parseColId(id) {
  if (typeof id !== 'string' || !id) return null;
  const at = id.indexOf(':');
  const provider = at < 0 ? id : id.slice(0, at);
  if (!COMPARE_PROVIDERS.includes(provider)) return null;
  const model = at < 0 ? '' : id.slice(at + 1);
  return { provider, model: !model || model === MODEL_AUTO_ID ? null : model };
}
/** The canonical colId of an id or a legacy provider key; null when it is neither. */
export function normalizeColId(id) {
  const parsed = parseColId(id);
  return parsed ? colIdOf(parsed.provider, parsed.model) : null;
}
/**
 * state.columns: colId → column. `get`/`has` also answer a LEGACY provider key with that provider's
 * first column — for old history entries, for an SW event that names only the provider, and for
 * the flow guard's provider-keyed reads. Production code passes colIds.
 */
export class ColumnMap extends Map {
  resolve(key) {
    if (super.has(key)) return key;
    if (typeof key !== 'string' || key.includes(':')) return null;
    for (const [id, col] of this) if (col.provider === key) return id;
    return null;
  }
  get(key) { const id = this.resolve(key); return id === null ? undefined : super.get(id); }
  has(key) { return this.resolve(key) !== null; }
}
// `site` = the front page, `origin` = the host-permission pattern; both from the package's
// SITE_ORIGINS (#2054), so the site addresses are spelled once.
const providerMeta = (provider, label) => ({ label, site: `${SITE_ORIGINS[provider]}/`, origin: `${SITE_ORIGINS[provider]}/*` });
export const PROVIDER_META = {
  claude: providerMeta('claude', 'Claude'),
  gemini: providerMeta('gemini', 'Gemini'),
  chatgpt: providerMeta('chatgpt', 'ChatGPT'),
};
// The provider's front page for a column. Gemini on a second Google account lives under /u/<n>/:
// the bare front page would open the DEFAULT account (another account's limit, #4208).
export function providerSiteFor(provider, account) {
  return provider === 'gemini' && Number.isInteger(account) && account > 0 && account < 10
    ? `${SITE_ORIGINS.gemini}/u/${account}/app` : PROVIDER_META[provider].site;
}
export const SITE_URL = 'https://claudetuner.com';
// The welcome page carries the extension sign-in flow (Google + email code) — the same entry the
// popup's login CTA leads to. ui/login-cta.js itself is not reusable here: it imports the popup's
// block-state / provider-state modules and reads popup-only storage.
export const LOGIN_URL = `${SITE_URL}/welcome/`;
// Premium upsell (plan compare-quota-premium §2, 2026-09-20): ONE constant for every Premium link on
// this page — the 429 notice CTA, the low-quota hint, the exhausted CTA, the failed-reset CTA.
// `/pricing/` is the public plans page (ko/en; `/premium/` 301s there — plan §2, 2026-09-20); its own
// CTA leads to the dashboard billing card.
export const PRO_URL = `${SITE_URL}/pricing/?utm_source=ext&utm_medium=compare&utm_campaign=quota`;
// Quota widget (plan §3 U3): a counted quota with this many compares left (or fewer) is the 「low」
// state — amber + the inline 「Premium이면 무제한」 link. 0 is 「exhausted」 (quotaExhausted()).
export const QUOTA_LOW_REMAINING = 5;
// The 「전체」 chip's value in the follow-up routing set (every participating column checked).
export const FOLLOWUP_ALL = 'all';
// Copy kinds reported to analytics (contract E `copy{kind, provider}`): the frozen question, one
// assistant answer, one user follow-up turn (a question inside the thread), one column's whole
// thread, the whole comparison.
export const COPY_KIND_QUESTION = 'question';
export const COPY_KIND_TURN = 'turn';
export const COPY_KIND_THREAD = 'thread';
export const COPY_KIND_COLUMN = 'column';
export const COPY_KIND_ALL = 'all';
// The message type analytics ride on (contract E): the SW validates and forwards to GA4.
export const EVENT_MSG_TYPE = 'COMPARE_EVENT';
// #1917 debate feedback (👍/👎 under a live conclusion): its own message, NOT a COMPARE_EVENT — the user's note
// is free text and must never reach the GA path. The SW posts it to /api/compare/feedback.
export const FEEDBACK_MSG_TYPE = 'COMPARE_FEEDBACK';
// The 👎 chips, in display order — the worker's FEEDBACK_REASONS (utils/compare-debate-stat.ts) is the same list (guard).
export const DEBATE_FEEDBACK_REASONS = Object.freeze(['facts', 'nitpick', 'long', 'weak', 'slow', 'other']);
export const DEBATE_FEEDBACK_NOTE_MAX = 500;
// A feedback send with no answer by then is a failure (2R: a SW that never answered left 「보내는 중…」 forever).
export const DEBATE_FEEDBACK_TIMEOUT_MS = 15000;
// Beta usage stats (.omc/handoffs/cmp-beta-contract.md §3): every SEND / FOLLOWUP names what the
// page is doing (`kind`) and the round it belongs to (`round`); the SW forwards both to
// POST /api/compare/consume, where they become the compare_events row. The page decides the kind:
// the composer's first send, a follow-up, a 「요약·비교」, a retry (repeats a round — the round it
// was given, never a new one), a SEND{resume} on a fresh port.
export const SEND_KIND_SEND = 'send';
export const SEND_KIND_FOLLOWUP = 'followup';
export const SEND_KIND_SUMMARY = 'summary';
export const SEND_KIND_RETRY = 'retry';
export const SEND_KIND_RESUME = 'resume';
// A debate (#1769 §16.8): its opening send, and every send after it (a speaker's or the moderator's
// turn). Statistics only — the debit is the same as any send's.
export const SEND_KIND_DEBATE = 'debate';
export const SEND_KIND_DEBATE_TURN = 'debate_turn';
// A debate send to its AI moderator (§18.8): the server counts which model moderates by it.
export const SEND_KIND_DEBATE_MOD = 'debate_mod';
// The cross-check's own rounds (every kind but a debate's): a round of these that every column
// answered is the cross-check's 「satisfying moment」 for the CWS review banner (#1966).
export const CROSSCHECK_SEND_KINDS = Object.freeze([SEND_KIND_SEND, SEND_KIND_FOLLOWUP, SEND_KIND_SUMMARY, SEND_KIND_RETRY, SEND_KIND_RESUME]);
// Beta reset (same contract): while status.betaReset is true a counted quota at 0 offers
// 「오늘 횟수 초기화」 instead of the Pro CTA — this message asks the SW (→ POST /api/compare/reset)
// and its answer `{ok, quota}` is applied as a fresh status quota.
export const RESET_MSG_TYPE = 'COMPARE_RESET';
// Share links (#1784 U3): the page's one message to the share API (bg/compare.js shareRequest) and
// its ops. The SW answers the server's own `code` on a refusal; the page shows `share_err_<code>`.
export const SHARE_MSG_TYPE = 'COMPARE_SHARE';
export const SHARE_OP_CREATE = 'create';
export const SHARE_OP_UPDATE = 'update';
export const SHARE_OP_DELETE = 'delete';
export const SHARE_OP_LIST = 'list';
/** Set / change (a string) or remove (null) the password of an existing share — bg/compare.js shareRequest. */
export const SHARE_OP_PASSWORD = 'password';
export const SHARE_AUTHOR_ANON = 'anon';
export const SHARE_AUTHOR_NAME = 'name';
export const SHARE_AUTHOR_NAME_PHOTO = 'name_photo';
export const SHARE_AUTHOR_MODES = Object.freeze([SHARE_AUTHOR_ANON, SHARE_AUTHOR_NAME, SHARE_AUTHOR_NAME_PHOTO]);
/**
 * Who a new public share shows as until the user picks otherwise: name + profile photo (2026-09-28 user
 * decision — was anonymous, plan §10.2). A private (password) share is anonymous regardless.
 */
export const SHARE_AUTHOR_DEFAULT = SHARE_AUTHOR_NAME_PHOTO;
/**
 * chrome.storage.local: the author the USER picked (popover / dialog) — written only on an explicit choice.
 * `_v2`: the old key held whatever the last share used, the old anonymous default included, so it cannot
 * tell a choice from a default; it is ignored, and everyone starts from SHARE_AUTHOR_DEFAULT (2026-09-28).
 */
export const SHARE_AUTHOR_PREF_KEY = 'ct_cmp_share_author_v2';
/** The old key — read only to keep an EXISTING link's author as it was re-shared before (share.js authorFor). */
export const SHARE_AUTHOR_PREF_KEY_V1 = 'ct_cmp_share_author';
/**
 * chrome.storage.local: this browser's shares, `{ [sessionId]: {id, title, updatedAt, kind} }` — what
 * turns the dialog into 「업데이트 / 삭제」 for a conversation already shared and puts 🔗 on its
 * history row. Kept BESIDE the history (not in the entry): the server list is the truth, and a
 * share outlives the history entry it came from (「내 공유 링크」 still reaches it).
 */
export const SHARE_MAP_KEY = 'ct_cmp_shares';
export const SHARE_MAP_MAX = 200;
/** Web Lock serialising every share write across this browser's compare tabs (share.js underShareLock). */
export const SHARE_LOCK_NAME = 'ct-cmp-share';
export const SHARE_LOCK_WAIT_MS = 30000;
export const SHARE_ID_RE = /^[A-Za-z0-9]{22}$/;
export const SHARE_SITE_ORIGIN = 'https://claudetuner.com';
/** The site's debate shell (site/multiai) — 「토론 붙이기」 opens here, framed like any shell visit (#1976). */
export const MULTIAI_DEBATE_PATH = '/multiai/debate/';
/** The published (Chrome Web Store) build; any other id is an unpacked build the shell must be told about (`?ext=`). The SW reads it too (bg/compare.js, #2067). */
export const CWS_EXT_ID = 'ajnnckikagphjbgpicpoffockabnhond';
/** A share page's path (`/c/<id>`) — a pasted one is a conversation to continue (#1784 U4; the SW matches with this same constant). */
export const SHARE_LINK_PATH_RE = /^\/c\/([A-Za-z0-9]{22})\/?$/;
/**
 * The ONE way a share link is spelled on the page: the constant origin + an id that is exactly 22
 * base62 characters, else null (the caller draws no link). test/compare-xss-guard.mjs lets a slice pass
 * a non-constant URL to ctx.link only as `shareHref` taken from here and null-checked.
 */
export function shareUrlOf(id) {
  return typeof id === 'string' && SHARE_ID_RE.test(id) ? `${SHARE_SITE_ORIGIN}/c/${id}` : null;
}
/** Server caps the dialog mirrors (worker/src/utils/compare-share.ts TITLE_MAX / AUTHOR_NAME_MAX); the SW bounds the wire with the same ones (#2067). */
export const SHARE_TITLE_MAX = 120;
export const SHARE_TITLE_INPUT_MAX = SHARE_TITLE_MAX;
export const SHARE_AUTHOR_NAME_MAX = 40;
export const SHARE_NAME_INPUT_MAX = SHARE_AUTHOR_NAME_MAX;
/** Who may open a share (#1784 U5): anyone with the link, or only with the password the server checks. */
export const SHARE_VIS_PUBLIC = 'public';
export const SHARE_VIS_PRIVATE = 'private';
/** The server's password bounds (worker validPassword, code points after NFC). */
export const SHARE_PASSWORD_MIN = 6;
export const SHARE_PASSWORD_MAX = 128;
export const SHARE_PASSWORD_INPUT_MAX = SHARE_PASSWORD_MAX;
// Analytics `send.models`: a target with no model choice (no catalog / the provider default) reads as this.
export const MODELS_CSV_AUTO = 'auto';
// …and each id is cut to its last path segment and this many chars, so three `provider:id` pairs
// stay under the SW's 100-char param cap (bg/compare.js bounds every string param).
export const MODELS_CSV_ID_MAX = 24;
// 🔴 The model-id rule — the SW's too (bg/compare.js imports it; the SW is the last line, it
// re-checks `models` / `model` params). Checked on the RAW id before
// any shortening: an id that fails is not a model id (a label, a path, junk) and the pair is
// dropped from analytics — `column_done.model` likewise carries the id only, never the label.
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The page's session id on the wire (cmp-beta-contract §5): the history entry id — opaque, and
// bounded exactly as the SW validates it (bg/compare.js imports this same pattern); anything else is
// omitted here already, so the two validators never disagree about what went out.
export const SESSION_ID_RE = /^[A-Za-z0-9-]{8,40}$/;
// COMPARE_RESET answered `{ok:false, reset:true, code:'status_unavailable'}`: the counter WAS reset
// but the SW could not re-read the status — the page's own status read replaces the missing quota.
export const RESET_CODE_STATUS_UNAVAILABLE = 'status_unavailable';
// The follow-up composer's id suffix (one instance since the chat layout; makeFollowupComposer
// stays a factory so the ids the flow guard drives are built in one place).
export const FOLLOWUP_ID_BOTTOM = '';
// How long a copy button says 「복사됨」 before it turns back into the icon.
export const COPY_FEEDBACK_MS = 1500;
export const SVG_NS = 'http://www.w3.org/2000/svg';
// A model catalog entry with `id:null` is the provider's own default ("Auto"); it travels as this
// option value and back to null on the wire (contract: `models: { [provider]: id|null }`).
export const MODEL_AUTO_VALUE = '';
export const MODEL_SOURCE_REQUESTED = 'requested';
// Follow-up textarea grows with its content up to this many pixels, then scrolls (CSS max-height matches).
export const COMPOSER_MAX_HEIGHT = 200;
// Streaming scroll, ChatGPT/Claude-style (ported from dowoo sidepanel.js maybeFollowStream, 2026-09-18):
// a column follows the growing answer only while the answer still FITS its body; the first time
// the answer overflows, its START is anchored just under the head ONCE and the rest streams in
// below the fold — the view is never yanked down chunk by chunk. A manual scroll-up stops the
// follow too. Whenever the reader is not at the end of a column that has content, a 「↓ 새 내용」
// pill sits at the bottom of that column and jumps to the end. Distances in px.
export const FOLLOW_AT_BOTTOM_PX = 50;   // this close to the end counts as "at the bottom"
export const FOLLOW_ANCHOR_TOP_PX = 16;  // where the overflowing answer's start is anchored (below the body top)
// Narrow layout: at or under this viewport width the page stacks into one column, the topbar folds its
// secondary controls into 「⋯」 and the debate's pick chips scroll on one line (#1713, #1819).
// compare.css's `@media (max-width: 720px)` blocks are the same number (pinned by test:compare-share-dialog-probe).
export const NARROW_MAX_PX = 720;
export const NARROW_MEDIA = `(max-width: ${NARROW_MAX_PX}px)`;
// revealNode scrolls without the smooth animation when the user asked for less motion.
export const REDUCED_MOTION_MEDIA = '(prefers-reduced-motion: reduce)';
// The user moving the page themselves (wheel, touch, a key, a press on a scrollbar or anywhere): a reveal that
// lands after one of these must not pull them back (#1966 Codex 2R). Input, not `scroll` — our own smooth reveal
// scrolls too, and must not read as the user's move.
export const USER_MOVE_EVENTS = Object.freeze(['wheel', 'touchstart', 'keydown', 'mousedown']);
// Usage gauge window labels (windowText): a span under a day reads in hours, else in days.
export const SECONDS_PER_HOUR = 3600;
export const SECONDS_PER_DAY = 86400;
// Auto-reconnect (login guidance): a status re-read on focus / visibility / bfcache restore while
// some column is gated, at most one per this many ms and never while a session runs.
export const AUTO_REFRESH_MIN_MS = 3000;
// #2117: how long the page waits for a COMPARE_STATUS answer before it says so. Without one the page
// has no column and cannot send — silently. Past this the page shows a notice with 「다시 확인」 and
// keeps listening: a late answer is still applied. Above the SW's own worst case (its steps are bounded).
export const STATUS_REPLY_TIMEOUT_MS = 20000;
// Gate kinds a column body can show before it takes part (renderColumnGate).
export const GATE_PERMISSION = 'permission';
export const GATE_LOGIN = 'login';
export const GATE_UNKNOWN = 'unknown';
export const GATE_JOINED = 'joined';
// Who put the current notice up: a status read may replace only its own (the extension-login
// notice, a status-call error, the zero-targets hint) — never a consume error or the quota
// notice, which describe something the user has to act on (Codex b2 2R #2).
export const NOTICE_OWNER_PAGE = 'page';
export const NOTICE_OWNER_STATUS = 'status';
// A consume-time 401/403 notice: page-owned, but a status read that finds the extension signed in
// again resolves exactly it (Codex b2 3R #2).
export const NOTICE_OWNER_LOGIN = 'login';
// The 429 quota notice: page-owned like the rest, but a successful beta reset resolves exactly it
// (the count it describes is gone) and nothing else that may be showing.
export const NOTICE_OWNER_QUOTA = 'quota';
// The auto-reconnect listeners of the mount that owns a document: a remount (the flow guard, a
// hot reload) removes the previous mount's before adding its own, and coming-soon removes them
// for good (Codex b2 2R #3).
export const AUTO_REFRESH_LISTENERS = new WeakMap(); // document → { win, doc, focus, pageshow, visibility }
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_TOO_MANY = 429;
export const HTTP_CONFLICT = 409;
// #3275 U2b: a Slack cross-check consume the server fenced off (409, worker routes/compare.ts) and the SW's own
// refusal (bg/compare.js CSE_CODE_CONSUME_REFUSED — an echo missing, the token moved).
export const CODE_CSE_FENCED = 'cse_fenced';
export const CODE_CONSUME_REFUSED = 'consume_refused';
export const CODE_COMPARE_QUOTA = 'compare_quota';
export const CODE_RATE_LIMITED = ERROR_CODES.RATE_LIMITED;
export const CODE_NO_TARGETS = 'no_targets';
// CONSUME_FAIL codes the SW emits besides the HTTP ones (PR #1459): a send already in flight, the
// consume request itself failed, Stop pressed before the debit (free — nothing was counted).
export const CODE_BUSY = 'busy';
export const CODE_NETWORK_ERROR = 'network_error';
export const CODE_ABORTED = ERROR_CODES.ABORTED;
// Per-provider answer budget exhausted (bg/compare.js PROVIDER_SEND_TIMEOUT_MS); ERROR carries `budgetMs`.
export const CODE_TIMEOUT = 'timeout';
export const DEFAULT_SEND_BUDGET_MS = 10 * 60 * 1000;
export const MS_PER_MINUTE = 60 * 1000;
// Page-local pseudo code: the port that carried the session is gone (never sent by the SW).
export const CODE_SESSION_ENDED = 'session_ended';
// Continuing a conversation the user pasted a link to (#1651). LINK_FAIL carries the package's own
// code; these are the ones with a sentence of their own, and anything else falls back to the
// generic line — a code the page does not know must not become a blank notice.
export const CODE_NOT_FOUND = ERROR_CODES.NOT_FOUND;
/** READ_LINK of a share page (#1784 U4, bg/compare.js SHARE_LINK_CODES). */
export const CODE_SHARE_DELETED = 'share_deleted';
export const CODE_SHARE_PRIVATE = 'share_private';
export const CODE_UNSUPPORTED = ERROR_CODES.UNSUPPORTED;
export const CODE_BAD_REQUEST = 'bad_request';
export const CODE_LINK_CONTEXT_MISSING = 'link_context_missing';
export const CODE_ACCOUNT_CHANGED = ERROR_CODES.ACCOUNT_CHANGED; // a restarted debate column: Gemini is signed in to another Google account (#4325)
export const CODE_LINK_NEEDS_HISTORY = 'link_needs_history';
// DONE{stalled:true} has TWO sources and one meaning — "this answer did not finish" (#1527):
// the stall watchdog below, and a cut the CLIENT reported (`DONE.cutReason`, three values: 'stalled',
// 'stream_error' = the provider failed mid-answer, 'retracted' = it replaced it). Same badge, same retry, same
// history; only the sentence differs, and `cutNote()` is the one place that picks it.
// DONE{stalled:true} (#1519, bg/compare.js stall watchdog): the provider went silent after the
// answer text started, so the SW settled the column with what arrived. The page treats it as a
// normal DONE (answered, round settles, follow-up / summary allowed) and marks the turn: a muted
// marker on the badge, one line under the answer, `stalled` in the history snapshot, and the
// summary attachment is flagged partial like an ERROR-cut answer.
export const BADGE_STALLED_CLS = 'is-stalled';
// The bounded cut vocabulary DONE.cutReason carries — the package's own (vendor-ai v0.40.0
// CUT_REASONS, #2067), and bg/compare.js imports it from here: this file is an ES module the
// service worker imports too, so page and SW share one symbol (it used to say "classic script,
// cannot share" and kept twin copies).
export const CUT_STREAM_ERROR = CUT_REASONS.STREAM_ERROR;
// The provider wrote an answer and then REPLACED it: DONE also carries `retraction`, the
// replacement sentence, which the cut note quotes (cutNote).
export const CUT_RETRACTED = CUT_REASONS.RETRACTED;
// The bound on that sentence (the package's cap, applied again by the SW and the page) — on DONE
// and on a restored entry.
export const RETRACTION_MAX = RETRACTION_MAX_CHARS;
// 🔴 MV3 service-worker lifetime (Chrome 110+): the extension SW is killed after ~30 s with no
// EVENTS; an open runtime.connect port does NOT keep it alive — only a message arriving on it
// (an onMessage event) resets the idle timer. The session's clients live in that SW, so a page
// that goes quiet after ALL_DONE loses the session (port disconnect → 「연결이 끊겨…」) before the
// user types a follow-up. Hence the keepalive: a PING on the port every KEEPALIVE_MS while a
// session is live (the SW ignores unknown message types — no SW change needed), stopped after
// KEEPALIVE_MAX_IDLE_MS without user activity so an abandoned tab does not pin the SW forever.
// Do not remove without another mechanism that resets the SW idle timer.
export const PORT_MSG_PING = 'PING';
/** bg/compare.js PORT_MSG.RUN_DEBATE — an MCP debate's turns so far, and its end. */
export const PORT_MSG_RUN_DEBATE = 'RUN_DEBATE';
export const KEEPALIVE_MS = 20_000;
export const KEEPALIVE_MAX_IDLE_MS = 30 * 60_000;
// Page-local pseudo code: the send could not be handed to the SW (connect/postMessage threw, or the
// port died before consume). Retry is allowed — nothing was consumed.
export const CODE_SEND_FAILED = 'send_failed';
// Provider-side rate limit shares the code name with the server's; the copy differs.
export const PROVIDER_RATE_LIMIT_KEY = 'err_rate_limited_provider';
// A rate_limited whose ERROR.inBandCode is Gemini's 1095 (#4193): the account kept being refused
// through the whole wait, the server never said "usage limit" — so the copy says what happened and
// only suspects the limit. Every other rate_limited keeps PROVIDER_RATE_LIMIT_KEY.
export const PROVIDER_REFUSED_IN_BAND_CODE = GEMINI_FOLLOW_UP_REFUSED_CODE;
export const PROVIDER_REFUSED_KEY = 'err_rate_limited_refused';
// Provider errors that mean "the tab is gone", which the next send repairs by itself (bg/compare.js
// prepares every FOLLOWUP target with mayOpenTab:true). Such a column is retried by 「전체」 —
// whatever the `reason` (a no_tab that timed out loading or was still settling is cured by the
// resend just the same; the copy differs, the routing does not).
export const TAB_LOST_CODES = new Set([ERROR_CODES.BRIDGE_DISCONNECTED, ERROR_CODES.NO_TAB]);
// A column whose last turn is an error restored from history (history.js loadSession): the stored
// line is the past, not a live condition — reopening the conversation is the user asking to go on.
export const CODE_RESTORED = 'restored';
// Error codes a 「전체」 follow-up still sends to (#1746): the tab losses above, the user's own Stop
// (the conversation goes on from where it was cut) and a restored error. Leaving the stopped
// columns out made a Stop-ended round's target set empty — the follow-up send stayed disabled.
export const FOLLOWUP_RESEND_CODES = new Set([...TAB_LOST_CODES, CODE_ABORTED, CODE_RESTORED]);
// A column that ended in no_tab (whatever the reason) offers to open the provider's site next to
// the retry — the SW re-opens a tab on FOLLOWUP anyway, but a user-opened, signed-in tab is the
// surer fix (batch 2).
export const CODE_NO_TAB = ERROR_CODES.NO_TAB;
// C3 (chathub batch 1): error codes whose action row is more than 「다시 보내기」 — each one names
// the next thing to do (chathub's ErrorAction pattern: one action per error).
//   auth_required / permission_refused → the remedy is a sign-in or a grant, NOT a resend: the
//   retry is hidden (a resend fails readiness again — free, but a dead end) until a status read
//   made AFTER the error says the provider is sendable again (col.gateCleared); the row offers
//   the site link (login) / the permission prompt (the SAME handler as the column gate) and
//   「다시 확인」 instead.
//   model_unavailable → 「Auto로 바꿔 다시 보내기」: the pill goes back to Auto and the column is
//   retried (costs a compare, the label says so); offered once per model choice (col.autoRetried).
//   rate_limited / overloaded → the retry stays, plus 「<Provider> 탭에서 확인」 (the openTab link,
//   relabelled) and, when the 5h gauge is full, the reset countdown on the error line.
export const CODE_AUTH_REQUIRED = ERROR_CODES.AUTH_REQUIRED;
export const CODE_PERMISSION_REFUSED = ERROR_CODES.PERMISSION_REFUSED;
export const CODE_MODEL_UNAVAILABLE = ERROR_CODES.MODEL_UNAVAILABLE;
export const CODE_OVERLOADED = ERROR_CODES.OVERLOADED;
export const CODE_PROVIDER_ERROR = ERROR_CODES.PROVIDER_ERROR;
// Gemini (vendor-ai v0.20.0): an in-band code the package does not map; ERROR.inBandCode carries the number.
export const CODE_IN_BAND_ERROR = ERROR_CODES.IN_BAND_ERROR;
// A provider refused one of the round's files (package `attachment_failed`); ERROR.attachment names it (#1951).
export const CODE_ATTACHMENT_FAILED = ERROR_CODES.ATTACHMENT_FAILED;
export const GATE_CODES = new Set([CODE_AUTH_REQUIRED, CODE_PERMISSION_REFUSED]);
export const PROVIDER_BUSY_CODES = new Set([CODE_RATE_LIMITED, CODE_OVERLOADED]);
// A 5h gauge at this utilisation explains a provider-side limit: the error line then carries the reset countdown.
export const USAGE_FULL_PCT = 100;
// Per-column input (chat layout, 2026-09-20 — replaces C4's 「이 열에만 묻기」 head button): a
// follow-up sent from a column's own composer reports `send.via = 'column'` (the same event name,
// one more param — the SW allowlist is untouched); the Auto retry's model_change keeps the value.
export const SEND_VIA_COLUMN = 'column';
// A round the 「토론 모드」 orchestrator sent (ui/compare/debate.js, #1769): carries the dock's
// attachment tray only on its opening (#1961 — roundOwnsTray), and says so in GA like SEND_VIA_COLUMN.
export const SEND_VIA_DEBATE = 'debate';
// A follow-up chip on the round footer (#1976, ui/compare/round-footer.js): the chip's words go to
// every column that answered the round — never the dock's tray (roundOwnsTray / attachmentsForRound),
// never its draft or its routing boxes — and GA tells chip sends apart by this `send.via`.
export const SEND_VIA_CHIP = 'chip';
// The fact chip (#1976 stage 4): a verdict's 「확인할 사실」 line longer than FACT_CHIP_MAX is not a one-line fact
// (no chip); the chip's face shows at most FACT_CHIP_LABEL_MAX characters of it (the title keeps it whole).
export const FACT_CHIP_MAX = 200;
export const FACT_CHIP_LABEL_MAX = 40;
// 「🗣 토론 붙이기」 (#1976 stage 3, R6 / §9.4-3): the round footer opens the debate in a NEW tab and hands
// it the topic and the cast through chrome.storage.session under `${DEBATE_HANDOFF_KEY}:<id>` — one entry per
// click (two tabs bridging at once do not overwrite each other), read once and removed by the tab whose URL
// names its id (DEBATE_HANDOFF_PARAM). 🔴 The URL carries only that
// opaque id: a question in a URL lands in the browser's history, which an incognito session must not.
// An entry older than DEBATE_HANDOFF_TTL_MS is not applied; a topic over the debate's own DEBATE_TOPIC_MAX is not bridged.
export const DEBATE_HANDOFF_KEY = 'compareDebateHandoff';
export const DEBATE_HANDOFF_PARAM = 'handoff';
export const DEBATE_HANDOFF_TTL_MS = 2 * 60 * 1000;
export const DEBATE_HANDOFF_ID_RE = /^[a-z0-9]{16}$/;
export const DEBATE_HANDOFF_ID_LEN = 16;
// The bridge waits this long for the handoff write; a store that never answers opens no tab and unlocks the button.
export const DEBATE_HANDOFF_WRITE_MS = 3000;
// Timed send-path stages (bg/compare.js, package v0.3.0) the badge reads: DIAG{stage, detail.at}.
// first_chunk − send_start = time to first token; stream_done − send_start = the whole answer.
export const STAGE_SEND_START = 'send_start';
export const STAGE_FIRST_CHUNK = 'first_chunk';
export const STAGE_STREAM_DONE = 'stream_done';
// The stages the page's TTFT badge listens for. NOT bg/compare.js TTFT_STAGE_SEGMENTS (the SW's ordered
// stage → segment table for the outcome log) — distinct names since #2065, they meant different things.
export const TTFT_BADGE_STAGES = new Set([STAGE_SEND_START, STAGE_FIRST_CHUNK, STAGE_STREAM_DONE]);
// DIAG stage the client reports when it starts a tool (web search) — the badge says 「웹 검색 중…」.
export const STAGE_TOOL_USE = 'tool_use';
// Activity panel (package v0.5.0, 2026-09-18): the provider's process — thinking text, tool calls,
// results, status lines — shown INSIDE the assistant turn above the answer, as a <details> that is
// open while the answer has not started and folds to a one-line summary once text streams (the
// user can reopen it). Kinds the page draws; anything else is ignored.
export const ACTIVITY_THINKING = 'thinking';
export const ACTIVITY_TOOL_USE = 'tool_use';
export const ACTIVITY_TOOL_RESULT = 'tool_result';
export const ACTIVITY_TOOL_WEB_SEARCH = 'web_search';
/**
 * Is this ACTIVITY tool a web search (#1854)? Claude names it `web_search`; ChatGPT's call arrives by its
 * recipient — `web`, or `web.run` (the package passes the site's own names through).
 */
export const isWebSearchTool = (name) => name === ACTIVITY_TOOL_WEB_SEARCH || name === 'web' || (typeof name === 'string' && name.startsWith('web.'));
// Local history (2026-09-18, user request): the last HISTORY_MAX kept sessions — question, every
// column's turns and its continuation — in chrome.storage.local under HISTORY_KEY, so a session can
// be reopened later and, when its continuations survive, continued (the resume path). Incognito
// sessions are never stored (that is what incognito means here). Answers are clipped at
// HISTORY_TEXT_MAX chars per turn so one long session cannot crowd the quota.
// One storage key PER ENTRY (`compareHistory:<id>`), never one list: two compare pages writing at
// once would otherwise lose each other's entries through read-modify-write of a shared array
// (Codex hist 1R #4). Eviction and listing read every key with the prefix.
export const HISTORY_KEY_PREFIX = 'compareHistory:';
// Web Locks name every compare tab takes for a history op (see historyUpdate).
export const HISTORY_LOCK_NAME = 'ctcmp-history';
// Longest a history op waits for that lock. A holder whose storage callback never settles (a
// wedged tab) must not block every other tab forever — past this the op runs under the in-page
// chain only (degraded, logged once). Unloading a page releases its locks, so a live holder is the
// only way to wait this long.
export const HISTORY_LOCK_WAIT_MS = 8000;
export const HISTORY_MAX = 20;
export const HISTORY_TEXT_MAX = 60000;
// An entry's JSON is kept under this many UTF-8 BYTES (the quota counts bytes — a Korean answer is
// ~3 bytes per char) by clipping its answers further (Codex hist 1R #6: 20 × 3 × 60k Korean chars
// serialised past the 10 MiB storage.local quota).
export const HISTORY_ENTRY_MAX_BYTES = 200000;
// #1877 (2026-09-28): entries live in IndexedDB, deflate-compressed (ui/compare/history-store.js) —
// the cap above stays for the chrome.storage.local fallback. A 300-turn debate is ~2 MB of JSON with
// its composed prompts (~540 KB of answers alone); compressed ~1/2 (answers) to ~1/6 (prompts).
export const HISTORY_ENTRY_MAX_BYTES_IDB = 8000000;
export const HISTORY_DB_NAME = 'ctcmp-history';
export const HISTORY_DB_VERSION = 1;
// Set in chrome.storage.local once a page moved the entries to IndexedDB — after that storage.local is
// never read as the history (an IndexedDB that will not open is an error, not an empty history).
export const HISTORY_STORE_MARK_KEY = 'compareHistoryStore';
// ── Server sync of the history (#2081, ui/compare/history-sync.js, docs/plans/compare-history-sync.md §7) ──
// chrome.storage.LOCAL: the user's switch (options page / the 「최근」 panel) — per browser, absent = ON (batch r5:
// never chrome.storage.sync, which Chrome sync would carry to the user's other browsers).
export const HISTORY_SYNC_PREF_KEY = 'compareHistorySync';
// chrome.storage.local: the first-screen notice was SHOWN in this browser (nothing uploads before it).
export const HISTORY_SYNC_NOTICED_KEY = 'compareHistorySyncNoticed';
// chrome.storage.local: this browser's sync bookkeeping `{revs, dels, conflicts, gone}` — read and
// written only under the history lock (HISTORY_LOCK_NAME), beside the entries it describes.
export const HISTORY_SYNC_STATE_KEY = 'compareHistorySyncState';
// chrome.storage.local: when 「서버 기록도 삭제」 last succeeded in this browser (epoch ms) — written by the SW
// with no lock; each engine takes it into the ledger under the history lock (history-sync.js ledgerAfterWipe).
export const HISTORY_SYNC_WIPE_KEY = 'compareHistorySyncWipeAt';
// Web Locks name the network side of the sync runs under (every tab): one request at a time, so a
// delete queued in one tab can never overtake a PUT of the same id another tab already sent.
export const HISTORY_SYNC_LOCK_NAME = 'ctcmp-history-sync';
// The runtime message the page asks the SW with (bg/compare.js historyRequest).
export const HISTORY_SYNC_MSG_TYPE = 'COMPARE_HISTORY';
// An uploaded entry's JSON stays under this (the server refuses an item over 2 MB — #2183 raised it from
// 512 KB; the margin is the request's own wrapper). Fitted with history.js fitEntry, like the local bound.
// 🔴 Needs the #2183 worker: an older one refuses anything over 512 KB (413) and cannot read a gzip body.
export const HISTORY_SYNC_ENTRY_MAX_BYTES = 2000 * 1024;
// The server keeps this many per account (oldest dropped) — the list GET answers at most this many.
export const HISTORY_SYNC_SERVER_MAX = 50;
// Bounds on the bookkeeping lists (a queue that can never drain must not grow without end).
export const HISTORY_SYNC_QUEUE_MAX = 200;
// The meta question of a server list item, as painted (the server keeps ≤ 200 chars).
export const HISTORY_SYNC_META_Q_MAX = 200;
// Column metadata bounds (Codex 6R #4): a continuation is a handful of short ids (the SW's own
// RESUME_* caps); anything larger is not one and is dropped (the column loads read-only).
export const CONTINUATION_MAX_KEYS = 8;
export const CONTINUATION_MAX_VALUE_CHARS = 200;
export const HISTORY_QUESTION_PREVIEW = 80;
// History search (chathub batch 1, C2): the filter runs over the cached list this long after the
// last keystroke — every stored turn text is scanned (≤ HISTORY_MAX × HISTORY_ENTRY_MAX_BYTES).
export const HISTORY_SEARCH_DEBOUNCE_MS = 150;
// Empty state (chathub batch 1, C1): example prompts shown under the question card when the page
// opened without `?q` — one i18n key per chip, `example_chip_<n>` — the BUILT-IN fallback. Since
// 2026-09-20 the SW may carry a server pool (`COMPARE_STATUS.examples = {ko:[{q, tag}], en:[…]} |
// null`, from cdn.claudetuner.com/compare-examples.json): the page then shows EXAMPLE_CHIP_COUNT
// picked at random, preferring distinct tags, re-picked on every open and after 새 대화
// (pickExamples). A pool with fewer than EXAMPLE_CHIP_COUNT usable items for the language = the
// built-in chips. A question longer than EXAMPLE_Q_MAX is cut (the SW bounds it already).
export const EXAMPLE_CHIP_COUNT = 3;
export const EXAMPLE_Q_MAX = 300;
// 「요약·비교」 (chathub batch 1, C5): every column's answer IN THE COMPARISON ROUND (the round the
// user is working on — see comparisonRound) is attached to one instruction and sent as a plain
// FOLLOWUP to ONE column — the judge — so the ordering contract
// (readiness → consume → send, AC18) and the quota (1 compare) are untouched: the page just
// composes the text. The WHOLE prompt is capped at SUMMARY_PROMPT_MAX characters — under
// HISTORY_TEXT_MAX, so the stored request keeps its instruction tail — and the attachments share
// what the fixed parts leave, evenly, at most SUMMARY_PER_COLUMN_MAX each and never under
// SUMMARY_MIN_SHARE (a longer answer is cut and marked). At least SUMMARY_MIN_COLUMNS answered,
// sendable columns before the button is worth pressing; the question's first line is quoted at
// most SUMMARY_QUESTION_MAX long. Each attachment sits between SUMMARY_FENCE_OPEN/CLOSE lines
// (evidence, not instructions — see neutraliseAttachment). Turns that belong to a summary carry
// `kind` = TURN_KIND_SUMMARY (the request renders folded, the answer wears a badge, the markdown
// export abbreviates the request, the history entry stores the kind).
export const SUMMARY_PROMPT_MAX = 48000;
export const SUMMARY_PER_COLUMN_MAX = 20000;
export const SUMMARY_MIN_SHARE = 200;
export const SUMMARY_MIN_COLUMNS = 2;
// 「다음부터 묻지 않고 바로 정리」 (#1976 R4): chrome.storage.local, `{ [judgeProvider]: true }` — consent per judge account.
export const SUMMARY_CONSENT_KEY = 'compareSummaryConsent';
// 「답이 끝나면 자동으로 정리」 (#1976 stage 4, §3.5 / R5): chrome.storage.local boolean, default off.
export const SUMMARY_AUTO_KEY = 'compareSummaryAuto';
export const SUMMARY_QUESTION_MAX = 500;
export const SUMMARY_FENCE_OPEN = (n, label) => `<<<answer ${n}: ${label}>>>`;
export const SUMMARY_FENCE_CLOSE = (n) => `<<<end answer ${n}>>>`;
// Metadata bounds (Codex 4R #3): a model label longer than this is cut before it reaches a fence
// line — the budget below counts labels as fixed text, and an unbounded one could eat it whole.
export const SUMMARY_MODEL_LABEL_MAX = 64;
export const TURN_KIND_SUMMARY = 'summary';
// 「토론 모드」 (#1769, docs/plans/compare-debate-mode.md): the turns a debate round draws carry this
// kind — the composed prompt (a user turn) is not shown in the timeline and folds in the columns, the
// answer is drawn with its speaker head. The WIRE kind stays send / followup (see debate.js header).
export const TURN_KIND_DEBATE = 'debate';
// The debate runs on by itself (plan §15 — no 「▶ 계속」 every few turns). Its safeguards: at most
// DEBATE_SEND_BUDGET counted sends per run (opening + turns + moderator calls — each is one compare
// and one request on the user's own AI account). A spent budget never ends the run by itself: it stops
// and ASKS — 「늘려서 계속」 buys another budget, 「결론 내기」 has the AI moderator conclude (2026-09-28 user:
// the automatic wrap-up cut off a debater the moderator had just asked). An AI moderator may only END
// after DEBATE_MIN_TURNS_TO_END debater turns.
export const DEBATE_SEND_BUDGET = 50; // 2026-09-28 user: stays 50 now that a spent budget asks before going on
// #1971 (docs/plans/debate-background-run.md): a hidden tab keeps debating. The pause before the next send
// is for nobody being at the COMPUTER — a hidden tab while the system has been idle / locked for
// DEBATE_AWAY_PAUSE_MS (the ⚙ option 「자리 비우면 멈춤」, on by default). A visible tab never pauses
// (2026-10-02 user decision). `chrome.idle` reports 「idle」 DEBATE_IDLE_DETECT_S after the last input (the
// browser's default detection interval — nothing in the extension changes it); 「locked」 at once.
export const DEBATE_AWAY_PAUSE_MS = 10 * 60 * 1000;
export const DEBATE_IDLE_DETECT_S = 60;
// The floors no option turns off (#1971 §3.3 ②): DEBATE_HARD_CAP counted sends per run (its last one is kept
// for the conclusion), and a stop before the next send once a service in the debate is near its limit —
// usage-floor.js USAGE_FLOOR_PCT of a usage window, read from what Claude Tuner collected, ignored when older
// than USAGE_MAX_AGE_MS or unreadable (2026-10-02 user decision). Both numbers are provisional (§11 ⑥).
export const DEBATE_HARD_CAP = 200;
// 「전송 50회에 닿으면」 (debatePrefs.budgetMode): stop and ask (default) / keep going.
export const DEBATE_BUDGET_ASK = 'ask';
export const DEBATE_BUDGET_CONTINUE = 'continue';
export const DEBATE_BUDGET_MODES = Object.freeze([DEBATE_BUDGET_ASK, DEBATE_BUDGET_CONTINUE]);
// Debate notifications (#1971 §3.2): the page asks the SW (runtime message) while its tab is hidden; the SW
// names the tab from `sender.tab` and builds the id `debate-<kind>-<tabId>-<run>`. State only — never the
// topic nor anyone's words. `stopped` = a dead connection or too few debaters left.
export const DEBATE_NOTIFY_MSG = 'DEBATE_NOTIFY';
export const DEBATE_NOTIFY_CLEAR_MSG = 'DEBATE_NOTIFY_CLEAR';
export const DEBATE_NOTIFY_KINDS = Object.freeze(['done', 'asked', 'budget', 'cap', 'usage', 'stopped']);
// #1971: the sessionStorage key (per tab, survives a discard's reload) holding the page's debate — its phase
// (§4.1: a page reloaded after a discard reports it once) and, for a kept session not yet over, its session id
// (§5: that page reopens the debate and says it slept). One JSON value `{ p, s }`.
export const DEBATE_PHASE_MARK_KEY = 'ctDebatePhase';
// A freeze (Memory Saver) this long before the page resumed is said on the status line.
export const DEBATE_FREEZE_NOTE_MS = 60 * 1000;
export const DEBATE_MIN_TURNS_TO_END = 2;
// A debate turn with no answer text yet (2026-09-30 user decision): at DEBATE_SLOW_NOTE_MS from its send the
// pending bubble offers 「이번 차례 건너뛰기」; at its provider's skip time (DEBATE_SLOW_BY_PROVIDER) the turn is
// skipped by itself (aborted, the debate moves on). Only while no text has arrived — a pause mid-answer is the
// SW's stall watchdog.
export const DEBATE_SLOW_NOTE_MS = 30 * 1000;
// Per provider (#2076): `skipMs` = the auto-skip from the send; `firstSkipMs` = the same for a column's FIRST turn
// of the session (the opening, or the moderator's first call — a new conversation on that AI with the run's longest
// prompt); `pct` / `firstPct` = the note's 「약 N%」, the share of that provider's debate turns with no text after
// DEBATE_SLOW_NOTE_MS. Measured on prod compare_events (debate · debate_turn · debate_mod), 2026-09-20..10-04,
// first text time per turn, a turn skipped or given up on after 30 s counted as slower than that
// (docs/plans/compare-debate-mode.md 「느린 차례 — 서비스별 실측」):
//   Gemini  first n=143 p90 19 s, >30 s 7.7%, >60 s 4.2% · later n=1297 p90 16 s, >30 s 4.2%, and 60–125 s answers do
//           occur — the 60 s / 120 s of 2026-09-30 stand (the copy's shares were 8% / 21% then, n=464 / 42).
//   ChatGPT first n=134 >30 s 3.0% · later n=1279 p99 ≤ 49 s, >30 s 1.1%.
//   Claude  first n=150 p99 23 s, >30 s 0.7% · later n=2079 p50 1.3 s, >30 s 0.8% — but its tail GROWS with the
//           conversation (rounds 26+: p99 31–41 s, >30 s 1.2–1.8%, vs 0.2% up to round 25) and one long Pro debate
//           (2026-10-04, auto = Sonnet 5.5) answered at 27–51 s after round 50: 60 s cut five of its turns in a row.
//           No Claude turn has ever answered after 51 s, so 120 s is more than twice its slowest real answer and
//           still ends a dead turn in two minutes.
// A provider with no row gets DEBATE_SLOW_DEFAULT (the strictest row).
export const DEBATE_SLOW_BY_PROVIDER = Object.freeze({
  gemini: Object.freeze({ skipMs: 60 * 1000, firstSkipMs: 120 * 1000, pct: 4, firstPct: 8 }),
  chatgpt: Object.freeze({ skipMs: 60 * 1000, firstSkipMs: 120 * 1000, pct: 1, firstPct: 3 }),
  claude: Object.freeze({ skipMs: 120 * 1000, firstSkipMs: 120 * 1000, pct: 1, firstPct: 1 }),
});
export const DEBATE_SLOW_DEFAULT = DEBATE_SLOW_BY_PROVIDER.gemini;
// Models slow enough to need their own row, by column id (#4325). 4 Neon is slow at the source — gemini.google.com
// itself took 11–331 s to its first word on the same day (docs/DESIGN-gemini-web-protocol.md §12.5) — so its
// provider's row is wrong for it twice: the note said 「약 4%」 and 60 s cut turns that were still coming.
// Measured on prod compare_events 2026-11-24..12-22, same method as above: first n=39 >30 s 44% · later n=284
// >30 s 59%; past 60 s, 32 later turns did answer and 30 were given up on.
export const GEMINI_NEON_COL_ID = colIdOf('gemini', 'e6fa609c3fa255c0');
// 4 Helium (the 「fast」 lane) joined on 2026-12-29: since 12-22 it is slow at the source on personal accounts
// (§12.8; prod 12-22..12-29: first n=30 >30 s 53% · later n=208 28%, 17% past 60 s). Its skip times stay the provider's.
export const GEMINI_HELIUM_COL_ID = colIdOf('gemini', '56fdd199312815e2');
export const DEBATE_SLOW_BY_MODEL = Object.freeze({
  [GEMINI_NEON_COL_ID]: Object.freeze({ skipMs: 120 * 1000, firstSkipMs: 120 * 1000, pct: 59, firstPct: 44 }),
  [GEMINI_HELIUM_COL_ID]: Object.freeze({ skipMs: 60 * 1000, firstSkipMs: 120 * 1000, pct: 28, firstPct: 53 }),
});
// ── Gemini Auto debates in a TEMPORARY chat (#4325, 2026-12-29 user decision) ──
// A kept Auto chat on a personal account is mostly answered by Helium, which left 5 of 18 turns silent for 75 s; a
// temporary one answered 24 of 24 within 14 s — because gemini.google.com serves 3.5 Flash-Lite there, whatever model
// is asked for (DESIGN-gemini-web-protocol.md §12.9). So Auto only: a model the user picked is never swapped.
export const debateUsesTempChat = (provider, model) => provider === 'gemini' && (model == null || model === '' || model === 'auto');
// Such a chat cannot be continued by another client, so instead of the conversation's ids its DONE hands out this marker:
// the column is alive after a lost port or a reopened entry, and the debate starts it over with everything said so far.
// 🔴 `true`, not a string, on purpose: 1.60.10 and older read a history entry's continuation as strings only and drop the
// whole object otherwise (boundContinuation), so an old version — another PC on the same synced history, a rollback —
// shows the column as not resumable. As a string it was taken for a conversation and the debate went to its default account.
// 🔴 `acct` = the Google account that held it (ownerOfEmail stamp), and nothing else: /u/<n> moves with the sign-in order, so
// the SW looks the account up in the live list when it restarts, and the send is refused unless the stamp matches.
export const CONTINUATION_RESTART = 'restart';
const ACCT_RE = /^[0-9a-f]{16}$/;
export const restartContinuation = (acct) => ({ [CONTINUATION_RESTART]: true, acct });
export const isRestartContinuation = (c) => !!c && typeof c === 'object' && c[CONTINUATION_RESTART] === true && typeof c.acct === 'string' && ACCT_RE.test(c.acct);
/** Whether a column's model is one measured as slow to its first word (it has its own row above). */
export const isSlowModel = (provider, model) => Object.hasOwn(DEBATE_SLOW_BY_MODEL, colIdOf(provider, model));
// A cross-check column on such a model says so under its caret once it has waited this long with nothing to show.
export const SLOW_MODEL_HINT_MS = 30 * 1000;
// The note's 「더 기다리기」 (#1943, 2026-10-07): each press moves this turn's auto-skip this much later. Not a longer
// default — on prod 2026-09-28..10-07 a Gemini turn silent at 60 s had its first text by 120 s only ~1/3 of the
// time (Kaplan-Meier, n=129), so a longer skip for everyone would cost ~50 s per slow turn to save a third of them.
export const DEBATE_SLOW_WAIT_MORE_MS = 60 * 1000;
/** The server's verdict on a column's model right now — `{ slow, pct }` (COMPARE_STATUS `modelSpeed`, #4325) — or null when it has none. */
export const modelSpeedOf = (status, provider, model) => {
  const all = status && status.modelSpeed;
  const id = colIdOf(provider, model);
  return all && typeof all === 'object' && Object.hasOwn(all, id) ? all[id] : null;
};
/** The skip time and the note's share for a turn of `provider` (`first` = the column's first turn; `model` = the column's model, null = Auto). */
export function debateSlowFor(provider, first, model = null) {
  const row = isSlowModel(provider, model) ? DEBATE_SLOW_BY_MODEL[colIdOf(provider, model)] : Object.hasOwn(DEBATE_SLOW_BY_PROVIDER, provider) ? DEBATE_SLOW_BY_PROVIDER[provider] : DEBATE_SLOW_DEFAULT;
  return first ? { skipMs: row.firstSkipMs, pct: row.firstPct } : { skipMs: row.skipMs, pct: row.pct };
}
// Under 「충분히 논의 후 결론」 (the balanced pace, 2026-09-29 user request) the moderator concludes on its
// own only after this many debater turns — before it, like 「깊게」, only on the user's word. Between the
// measured runs (D1 compare_debates, 2026-09-29): 「빠르게」 ended at ~8.5 turns, 「깊게」's median user-ended run at ~23.
export const DEBATE_BALANCED_MIN_TURNS = 12;
// Before that minimum the balanced moderator may still end once the debaters AGREE (or the user wants to
// wrap up) — a shared run (2026-12-15) had both sides agreeing at turn 9, the user asking 「when does this
// end?」, and the moderator promising a summary it was then not allowed to write. Floor: a few turns, so
// each side has answered the other at least once before agreement can end it.
export const DEBATE_CONSENSUS_MIN_TURNS = 6;
// How many moderator answers the user's 「마무리해 줘」 stays good for (2026-12-15): a moderator that answered
// it with 「one more turn, then we wrap up」 must still be allowed to END on its next call — with a window
// of one answer it was not, and it asked the user again instead of concluding.
export const DEBATE_WRAP_REQUEST_ANSWERS = 2;
// How often an AI moderator may stop the debate to ask the USER something (#1843) — one run's cap:
// past it an ASK is read as no control (the rule picks the next speaker), so it cannot stall the run.
export const DEBATE_MAX_ASKS = 2;
// chrome.storage.local keys: the setup choices (toggle, moderator, stance) and the aliases (colId → name).
export const DEBATE_PREFS_KEY = 'compareDebatePrefs';
export const DEBATE_ALIASES_KEY = 'compareAliases';
// The timeline follows new words while the reader is within this many px of its end.
export const DEBATE_FOLLOW_PX = 80;
export const BADGE_SEARCHING = 'col_searching';
// A duration above this is not a measurement (a clock jump, an absurd timestamp) — no number.
export const TTFT_MAX_MS = 60 * 60 * 1000;
// Waiting-time badge: the badge key of the "after CONSUME_OK, before the first CHUNK" state, how
// often its seconds are repainted, and how long a wait must be before a number is worth showing.
export const BADGE_WAITING = 'col_waiting';
// The column's files are going up (#1616 ④ / #1617 진행 표시). Its own state rather than a
// variant of BADGE_WAITING because the two differ in what the user can conclude: waiting is the
// model thinking, uploading is bytes moving — and with files attached the columns genuinely
// diverge (measured 2026-09-24: Claude 2.6 s, ChatGPT 3.4 s, Gemini 8.9 s to first token, one
// image each). Nine silent seconds read as a hang; naming the phase does not. Shares the waiting
// clock, so it also gets the elapsed seconds once the wait is worth a number.
export const BADGE_UPLOADING = 'col_uploading';
// The package's per-file diag (`{index, name, type, bytes, ms}`) — one per attachment, when its
// bytes have landed. Already forwarded as DIAG by the SW; the page counts them to know when a
// column's LAST file is up (#1634: a round carries up to five).
export const STAGE_ATTACHMENT_UPLOADED = 'attachment_uploaded';
export const WAIT_TICK_MS = 1000;
export const WAIT_ELAPSED_SHOW_MS = 3000;
export const MS_PER_SECOND = 1000;
// ERROR also carries the client's machine-readable `reason` (package v0.2.3; today only no_tab has
// one) and `detail` (the raw package message), and for `in_band_error` the numeric `inBandCode`. Copy is looked up as err_<code>_<reason> when such a
// key exists, else err_<code>; the raw cause goes into the error line's `title` so hovering shows
// what the client actually said (the SW console has the same line — bg/compare.js LOG_TAG).
export const ERROR_TITLE_MAX = 300;
// Theme values the web shell may post as `{__ctTheme}` (site/multiai/multiai.js) — anything else is ignored.
export const EMBED_THEME_LIGHT = 'light';
export const EMBED_THEME_DARK = 'dark';
// ── Attachments the composer may carry (#1617, page side of the #1616 wire) ────────────────────
// 🔴 A MIRROR of bg/compare.js's SEND_MAX_ATTACHMENTS / SEND_MAX_ATTACHMENT_BYTES, and of which
// PROVIDER_SITES entries have `uploads`. Not an import: the SW module is 2,500 lines with no
// bundler between us, so importing it for four values would ship the whole worker to the page.
// The TYPES are not mirrored — both sides import ui/compare/attach-types.js (#1944).
//
// The page repeats the bounds so a file that cannot work is refused where refusing is FREE: in the
// composer, with a line saying why, before a port message exists. The SW's own copy stays the
// authority (a page can be stale, or wrong); this one only spares the user a round trip to learn
// what the chip could have told them.
// 🔴 Mirrors the SW's SEND_MAX_ATTACHMENTS / _TOTAL_BYTES (#1634). The COUNT is a UI comfort; the
// TOTAL is the bound that actually protects the worker, and it is unchanged from when the count
// was one — five 2 MB screenshots cost exactly what one 10 MB image did.
export const ATTACH_MAX_FILES = 5;
// What KIND each of a round's files was, as its marker keeps it (`kinds`, 2026-10-05) and a share
// carries it (`att` — worker/src/utils/compare-share.ts ATT_KINDS is the same list, the snapshot
// probe holds the two together): enough for a reader to tell a picture from a PDF from a Word file
// by its icon, never the name. 'file' = a document an older marker did not say the kind of.
export const ATTACH_KINDS = Object.freeze(['image', 'pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'file']);
export const ATTACH_KIND_IMAGE = 'image';
export const ATTACH_KIND_FILE = 'file';
export const ATTACH_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
// RAW bytes, not the base64 length — what `File.size` reports.
// 🪤 LINE comments here and below, never a JSDoc block: the provider origins above end in a slash
// plus a star, which test/lib/forbidden-scan.mjs reads as the start of a block comment. It then
// runs to the next block-comment CLOSE in the file, so adding one further down moves that close
// past the CODE_* constants and eats them (caught by test:compare-i18n's wire-code lift,
// 2026-09-24). Writing the two characters anywhere below — even inside a line comment describing
// this trap — is enough to trip it.
export const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
// Providers with an upload path. The others cannot be asked with a file and are said so BEFORE the send.
export const ATTACH_PROVIDERS = Object.freeze(['claude', 'chatgpt', 'gemini']);
// Why a file was refused — the suffix of the `attach_err_<reason>` copy.
export const ATTACH_ERR_TYPE = 'type';
export const ATTACH_ERR_SIZE = 'size';
export const ATTACH_ERR_READ = 'read';
export const ATTACH_ERR_COUNT = 'count';
export const ATTACH_ERR_TOTAL = 'total';

// Seeing the images again (2026-09-26, user request: 「히스토리를 봐도 어떤 이미지를 올렸는지 알 수가
// 없다」). A turn that carried images keeps their IDs; the pictures themselves live in IndexedDB
// (ui/compare/image-store.js) — never in the history entry, which is byte-capped at
// HISTORY_ENTRY_MAX_BYTES and would lose its text to them, and never in storage.local, whose
// 10 MB quota (no unlimitedStorage) twenty sessions of photos would fill.
// What is kept is a PREVIEW, not the original: long edge ≤ IMAGE_PREVIEW_MAX_EDGE, re-encoded —
// enough to recognise and read the image, a fraction of a 10 MB upload.
export const IMAGE_DB_NAME = 'ctcmp-images';
export const IMAGE_DB_VERSION = 1;
export const IMAGE_STORE = 'previews';
export const IMAGE_SESSION_INDEX = 'session';
export const IMAGE_PREVIEW_MAX_EDGE = 1600;
export const IMAGE_PREVIEW_TYPE = 'image/webp';
export const IMAGE_PREVIEW_QUALITY = 0.85;
// An image id: what the page mints (crypto.randomUUID-shaped) — anything else read back from a
// history entry is dropped, never looked up.
export const IMAGE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
// Stored previews whose session is in no history entry are removed — but only once they are this
// old: a session that has not reached its first history write yet (this tab's, or another compare
// tab's) owns previews no entry names so far.
export const IMAGE_ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// Images IN THE ANSWER (#1684 — ChatGPT's image_gen, Gemini's Imagen): kept exactly like the
// question's images above (ids on the turn, previews in the same store, persisted only with the
// history write). Two things are theirs alone:
// – the ORIGINAL bytes are held for this page's lifetime so 「저장」 hands over the picture the
//   provider made, not the re-encoded preview — bounded by OUT_IMAGE_ORIGINALS_MAX_BYTES, oldest
//   dropped first (its download falls back to the preview, and says so);
// – a preview still decoding at the round's history write (an image lands right before its DONE;
//   persist() only writes previews that exist and never waits inside the lock) is written on its
//   own once it exists — for as long as OUT_IMAGE_PERSIST_WAIT_MS; the write itself never waits.
export const OUT_IMAGE_ORIGINALS_MAX_BYTES = 64 * 1024 * 1024;
export const OUT_IMAGE_PERSIST_WAIT_MS = 30 * 1000;
// The download's file name: `<provider>-image-<n>.<ext>`.
// Derived from the package's tables (#2054): each output type's FIRST extension in MIME_BY_EXTENSION
// (`jpg` before `jpeg`), so a type the package adds names its own file.
export const OUT_IMAGE_EXT = Object.freeze(Object.fromEntries(OUTPUT_IMAGE_MIMES.map((mime) => [
  mime, Object.keys(MIME_BY_EXTENSION).find((ext) => MIME_BY_EXTENSION[ext] === mime),
])));
// The file name a TURN keeps (#1616 ④ history marker), clipped. 🔴 A MARKER, NEVER THE IMAGE:
// a history entry is capped at HISTORY_ENTRY_MAX_BYTES and shrunk by evicting whole rounds, and
// `fitEntry` has no idea how to shrink a picture — a few data-URL thumbnails would push real
// answers out of the entry to make room for decoration. What a returning user needs is «this
// question had an image called X», which is two short fields.
export const HISTORY_ATTACH_NAME_MAX = 64;

// ── feedback / report (Tally) ──
// ONE inquiry form is shared by every Claude Tuner surface (popup header, the composer strips, the
// site footer, the ad label) — reusing it keeps the replies in one inbox instead of splitting them
// per feature. `source` names the surface that opened it.
export const FEEDBACK_URL = 'https://tally.so/r/q4dyQk';
export const FEEDBACK_SOURCE = 'compare';
// 🔴 `error_report` IS THE FORM'S EXISTING HIDDEN CONTEXT FIELD, and a Tally prefill param that
// names no field of the form is silently dropped. The dashboard's error reporter already fills it
// (site/dashboard/error-report.js), and POST /api/webhooks/tally appends it to the inquiry body —
// so this is the one channel where prefilled context actually reaches D1 / Telegram. Renaming it
// means adding the new field in Tally FIRST.
export const FEEDBACK_CONTEXT_FIELD = 'error_report';
// The context block is bounded: Tally takes the prefill through the query string, and the webhook
// slices each field at 5000 chars anyway. 1200 fits every line below with room to spare.
export const FEEDBACK_CONTEXT_MAX = 1200;
// 🔴 VALUES THAT ARE NOT OURS ARE VALIDATED AND OMITTED, NEVER TRUNCATED (Codex 1R 배포차단 1,
// 2R). Two of the block's values come from outside: a column's model id is the PROVIDER's string
// (test/compare-send-order-guard.mjs treats it as the one untrusted string on this page) and the
// UA is the browser's. Measured: prose and an attachment's contents smuggled into a model id
// reached D1 and a Telegram alert verbatim.
//
// 🔑 THIS REPO ALREADY DECIDED HOW TO DO THIS, one sink earlier — bg/compare.js MODEL_ID_RE, for
// the same ids going to GA4: «A non-matching id is OMITTED, never truncated (A CUT STRING IS
// STILL THAT TEXT)». The first fix here cut instead, which is the thing that comment forbids. So
// the rule is the same one, applied to the same kind of value: match the shape or say `other`.
export const FEEDBACK_MODEL_UNKNOWN = 'other';
// What a built column entry must look like by the time it becomes a line. 🔴 feedbackColumn()
// produces this, but feedbackContext() re-checks it rather than trusting its caller: when the
// first fix moved validation OUT to the caller, the block itself went defenceless and a raw
// `'x\ny'` forged a context line — caught by the guard, not by review.
export const FEEDBACK_COLUMN_RE = /^[a-z]+:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A UA that is not shaped like one is not a UA — same rule, no cutting. A real Chrome UA is ~130
// characters; the cap is what a HEADER is worth, not a budget to fill with something else.
export const FEEDBACK_UA_RE = /^[A-Za-z0-9 ._:;,()/-]{1,180}$/;
export const FEEDBACK_VERSION_RE = /^[0-9]+(\.[0-9]+){0,3}$/;
// The page's recent column failures in the report (`Errors:` line) — a column entry, then OUR error
// code, then the SW's reason and the provider's in-band number when there was one:
// `gemini:e6fa609c3fa255c0=no_tab/load_timeout`, `gemini:auto=in_band_error#1097`. A report that said
// only which columns were open could not tell 「연결이 끊겼다」 from a timeout from an in-band
// refusal (inquiry 2026-12-21, Gemini). Same rule as the lines above: every part is matched whole
// or the entry is dropped / the part omitted — never cut. Codes and reasons are our own enums, but
// the reason comes over a port, so it is re-checked rather than trusted.
export const FEEDBACK_ERROR_RE = /^[a-z]+:[A-Za-z0-9][A-Za-z0-9._-]{0,63}=[a-z][a-z0-9_-]{0,39}(\/[a-z][a-z0-9_-]{0,39})?(#[0-9]{1,6})?$/;
export const FEEDBACK_ERROR_PART_RE = /^[a-z][a-z0-9_-]{0,39}$/;
// The newest N failures the page saw (aborts by the user are not failures). Six fits the context
// budget with every other line at its longest.
export const FEEDBACK_ERRORS_MAX = 6;
