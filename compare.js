// compare.html — send one question to every AI the user is signed in to and stream the answers
// side by side (issue #1452, plan docs/plans/multi-ai-compare.md).
//
// This file is the PAGE half of the contract in .omc/handoffs/phase3-contract.md. The service
// worker half (bg/compare.js) owns tabs, the vendored web-session clients and the quota calls; this
// page only talks to it:
//   chrome.runtime.sendMessage({type:'COMPARE_STATUS'})            → who is logged in / permitted, quota,
//                                                                     models catalog + selectedModels (v1.31 addendum)
//   chrome.runtime.connect({name:'ctcmp-compare'})                  → SEND / FOLLOWUP (+ `models` map, `kind`, `round`) / ABORT out,
//                                                                     CONSUME_OK|CONSUME_FAIL / CHUNK / MODEL / DONE(.model) / ERROR(.reason/.detail) / DIAG / ALL_DONE / MODELS in
//   chrome.runtime.sendMessage({type:'COMPARE_RESET'})             → beta only (status.betaReset): clear today's count → {ok, quota}
//   chrome.permissions.request({origins:[…]})                        → from a click handler only (AC16)
//
// Framed by the claudetuner.com web shell (site/multiai/, #1453): ui/embed-ready.js runs first and
// resolves the allowed host into `window.__ctEmbedHost`; this page then (a) applies `{__ctTheme}`
// messages from THAT origin and parent only, (b) falls back to a real extension tab when the
// permission prompt cannot be shown from inside the frame. Not framed → `__ctEmbedHost` is null and
// none of it runs.
//
// 🔴 Model text is rendered ONLY through ui/md-render.js (markdown-it tokens → createElement/textContent). There is no
// innerHTML anywhere in this file — test/compare-xss-guard.mjs greps for it.
//
// 🔴 Zero sendable columns → the send button is disabled AND `connect` is never called (AC17): the
// consume call lives behind the port, so "never open the port" is what makes "no consume" true.
// test/compare-page-flow-guard.mjs asserts both halves.
//
// Structure: `mountComparePage(deps)` takes every platform object it touches (chrome, document,
// location, raf, clock, navigator) so the flow guard can drive it with fakes; the bootstrap at the
// bottom wires the real ones. The mount is split into SLICES under ui/compare/ (constants.js,
// helpers.js, history.js, …) that share one `ctx` object — see the ctx block below and the header
// of ui/compare/history.js for the contract; the public names stay exported from this file.
//
// Page shape (2026-09-20 chat layout, user decision — chathub-style): topbar (중지 · 새 대화) →
// notices → columns → ONE composer, the dock (empty state = intro + example chips, then the
// composer card) at the viewport bottom. Before the first CONSUME_OK the dock holds the QUESTION
// composer (#cmp-question, 원본 제외 · 시크릿 대화 toggles); from the first CONSUME_OK it holds the
// FOLLOW-UP composer (#cmp-followup-input, the routing checkboxes) — two sections in one dock,
// one shown at a time (updateControls).
// Hero layout (2026-09-21, user decision A — over "collapse the columns only"): BEFORE the first
// accepted send the dock sits at the TOP, right under the notices, and the columns are a thin
// strip of heads under it (`#compare-root.is-hero`, compare.css ── hero ──) — three tall empty
// columns over a composer at the bottom hid where to type. commitPrompt (the first CONSUME_OK,
// a loaded session) moves the dock below the columns and drops the class; releasePrompt (새 대화)
// puts it back. `?q=` entry is still pre-session → hero with the prefilled composer.
// The question itself is drawn INSIDE every column that received it, as a right-aligned bubble
// at the top of the thread (renderQuestionBubbles) — display only: it is never a stored turn
// (provenance / history / retry read state.question and the first-round rule exactly as before).
// 새 대화 closes the port — the SW contract makes that the session's end — and rebuilds the
// pre-send state.
//
// UX batch 3 (2026-09-17, .omc/handoffs/ux3-contract.md): the column head's provider name links
// to the site (B) and shows the account plan from COMPARE_STATUS.providers[p].plan (A); follow-up
// routing is a checkbox set + 「전체」 (C, `state.followupTargets`); the history toggle is
// 「시크릿 대화」 (D — checked ⇔ SEND saveHistory:false; `html[data-incognito="1"]` tints the page)
// and a kept session survives a lost port: DONE.continuation is remembered per column and the
// next follow-up opens a NEW port whose first message is SEND{resume} (D3, see canResume());
// usage analytics go out as COMPARE_EVENT (E, track()); a composer laid out at zero width never
// commits a height (H); every copy is visible (I).

import { makeT, resolveLang } from './ui/compare-i18n.js';
import { createImageStore, idbBackend, imageIdsOf } from './ui/compare/image-store.js';
import { debateUsesTempChat, isRestartContinuation, COMPARE_PROVIDERS, MAX_COLUMNS, colIdOf, parseColId, normalizeColId, ColumnMap, PROVIDER_META, LOGIN_URL, PRO_URL, QUOTA_LOW_REMAINING, FOLLOWUP_ALL, COPY_KIND_QUESTION, COPY_KIND_COLUMN, COPY_KIND_ALL, EVENT_MSG_TYPE, SEND_KIND_SEND, SEND_KIND_FOLLOWUP, SEND_KIND_SUMMARY, SEND_KIND_RETRY, SEND_KIND_RESUME, SEND_KIND_DEBATE, SEND_KIND_DEBATE_TURN, SEND_KIND_DEBATE_MOD, RESET_MSG_TYPE, RESET_CODE_STATUS_UNAVAILABLE, FOLLOWUP_ID_BOTTOM, SVG_NS, MODEL_SOURCE_REQUESTED, FOLLOW_AT_BOTTOM_PX, AUTO_REFRESH_MIN_MS, STATUS_REPLY_TIMEOUT_MS, GATE_JOINED, NOTICE_OWNER_PAGE, NOTICE_OWNER_STATUS, NOTICE_OWNER_LOGIN, NOTICE_OWNER_QUOTA, AUTO_REFRESH_LISTENERS, HTTP_UNAUTHORIZED, HTTP_FORBIDDEN, HTTP_NOT_FOUND, CODE_NETWORK_ERROR, BADGE_STALLED_CLS, CODE_AUTH_REQUIRED, GATE_CODES, HISTORY_TEXT_MAX, HISTORY_SEARCH_DEBOUNCE_MS, EXAMPLE_CHIP_COUNT, EXAMPLE_Q_MAX, TURN_KIND_SUMMARY, TURN_KIND_DEBATE, BADGE_WAITING, BADGE_UPLOADING, WAIT_TICK_MS, WAIT_ELAPSED_SHOW_MS, SLOW_MODEL_HINT_MS, isSlowModel, MS_PER_SECOND } from './ui/compare/constants.js';
import { ATTACH_MAX_BYTES, ATTACH_MAX_FILES, ATTACH_MAX_TOTAL_BYTES, ATTACH_ERR_READ, ATTACH_ERR_TYPE, ATTACH_ERR_COUNT } from './ui/compare/constants.js';
import { ATTACH_ACCEPT, ATTACH_FORMATS_LABEL, attachTypeOf, isImageType } from './ui/compare/attach-types.js';
import { FEEDBACK_URL, FEEDBACK_SOURCE, FEEDBACK_ERRORS_MAX, CODE_ABORTED } from './ui/compare/constants.js';
import { PROFILE_PHOTO_KEY, profilePhotoFor } from './bg/profile-photo.js';
import { MODE_DEBATE, MODE_CROSSCHECK, pickDebateDefault, repickSeat, seatToAdd } from './ui/compare/debate-core.js';
// storage.sync key of each tab's column layout (see syncStorage below).
const LAYOUT_KEYS = Object.freeze({ [MODE_CROSSCHECK]: 'compareColumns', [MODE_DEBATE]: 'debateColumns' });
// The debate layout's moderator seat (plan §18.8/§18.9 ①): a colId written WITH `debateColumns`, so a
// stored layout keeps the column that moderates even when the plans read later would pick another.
const DEBATE_SEAT_KEY = 'debateSeat';
// TRUE once the user removed the moderator seat's column: no seat is added back to the stored layout (addDebateSeat).
const DEBATE_SEAT_OFF_KEY = 'debateSeatOff';
import { readAttachment, pickAttachableAll, reserveAttachments, unsupportedProviders, targetsTakingFiles, providerTakesFiles, formatBytes } from './ui/compare/attachments.js';
import { findLink, textWithoutLink, mayOfferLink, linkChipText, linkErrorText } from './ui/compare/link.js';
import { sendMessage, localHHMM, autoGrow, bindComposer, embedHostOf, listenEmbedTheme, sendableTargets, feedbackContext, feedbackColumn, feedbackError, feedbackUrl, lockedInCatalog, lockedSuffix, sentBySubstitute, exampleCode, answerTiming } from './ui/compare/helpers.js';
import { NARROW_MEDIA, REDUCED_MOTION_MEDIA } from './ui/compare/constants.js';
import { installHistory } from './ui/compare/history.js';
import { installHistorySync } from './ui/compare/history-sync.js';
import { installSummary } from './ui/compare/summary.js';
import { installColumnGate, computeReadiness, readinessVisible } from './ui/compare/column-gate.js';
import { installModelPicker } from './ui/compare/model-picker.js';
import { installModelLatest, readFollow, MODEL_FOLLOW_KEY } from './ui/compare/model-latest.js';
import { installModelSlow, readSlowKeep, SLOW_KEEP_KEY } from './ui/compare/model-slow.js';
import { installExport } from './ui/compare/export.js';
import { installColumnThread } from './ui/compare/column-thread.js';
import { installActivity } from './ui/compare/activity.js';
import { installPort } from './ui/compare/port.js';
import { installOutputImages } from './ui/compare/output-images.js';
import { installDebate } from './ui/compare/debate.js';
import { installShare } from './ui/compare/share.js';
import { installOpenInProvider, OPEN_FROM_HEAD } from './ui/compare/open-in-provider.js';
import { installReviewNudge, REVIEW_SOURCE_COMPARE, REVIEW_SOURCE_DEBATE } from './ui/compare/review-nudge.js';
import { installPermFunnel } from './ui/compare/perm-funnel.js';
import { installReadinessStrip, ONBOARD_ARM_ON } from './ui/compare/readiness-strip.js';
import { installRoundFooter, threadless, resendable } from './ui/compare/round-footer.js';
import { installSummaryCard } from './ui/compare/summary-card.js';
import { installSuggest } from './ui/compare/suggest.js';
import { installIncognitoPop } from './ui/compare/incognito-pop.js';
import { installConsent } from './ui/compare/consent.js';
import { SAVE_PROVIDERS, SAVE_MODE_KEPT, SAVE_MODE_INCOGNITO, SAVE_MODE_MIXED, normalizeSaveBy, uniformSaveBy, isSaveBy, foldSaveBy, keptFor, legacySaveHistory } from './ui/compare/save-mode.js';
// The public surface stays on compare.js (test/compare-page-flow-guard.mjs imports it from here).
export { COMPARE_PORT_NAME, COMPARE_PROVIDERS, MAX_COLUMNS, MODEL_AUTO_ID, colIdOf, parseColId, normalizeColId, PROVIDER_META, LOGIN_URL, PRO_URL, PORT_MSG_PING, KEEPALIVE_MS, KEEPALIVE_MAX_IDLE_MS } from './ui/compare/constants.js';
export { listenEmbedTheme, sendableTargets, localHHMM } from './ui/compare/helpers.js';

export function mountComparePage(deps) {
  const { chrome, document: doc, location, lang = 'en', window: win = null } = deps;
  const raf = deps.raf || ((fn) => setTimeout(fn, 0));
  // Wall clock + interval + timeout, injectable so the flow guard can drive the waiting-time badge
  // and the copy-button feedback without real time passing.
  const clock = {
    now: () => Date.now(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    ...(deps.clock || {}),
  };
  // The clipboard lives on navigator; injectable (the flow guard has no real one), else the
  // page's, else absent — copy then falls back to execCommand, and past that does nothing.
  const nav = deps.navigator || (win && win.navigator) || null;
  // Diagnostics only (the port-loss line): injectable so the flow guard can read it.
  const con = deps.console || (typeof globalThis !== 'undefined' ? globalThis.console : null) || null;
  // The page layout (an array of colIds) lives in chrome.storage.sync like the model choices, ONE PER
  // TAB (plan §17.6): `compareColumns` for the cross-check, `debateColumns` for the debate's cast —
  // a six-column cross-check must not become a six-AI debate. Injectable for the flow guard. Read
  // once at mount, applied at the first status (ensureDefaultColumns) and whenever the page returns
  // to a pre-session state in a tab (applyLayout), written on every layout change (saveLayout).
  const syncStorage = deps.syncStorage || (chrome && chrome.storage && chrome.storage.sync) || null;
  // The signed-in account, for prefilling the feedback form (see syncFeedbackLink). chrome.storage
  // .local is where the popup and the composer strips keep it; injectable for the flow guard. Read
  // once at mount — this page never signs anyone in, so it cannot change under us.
  const accountStorage = deps.accountStorage || (chrome && chrome.storage && chrome.storage.local) || null;
  // Randomness (the example pick) — injectable so the flow guard can pin a shuffle.
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const t = makeT(lang);
  const root = doc.getElementById('compare-root');
  if (!root) return null;
  const HERO_CLASS = 'is-hero'; // on the root before the first accepted send (hero layout, see the header)
  const FOCUS_CLASS = 'is-focus'; // on the root while one column is shown wide (focus mode, see setColumnFocus)
  doc.title = t('page_title');
  doc.documentElement.setAttribute('lang', lang);

  // ── embedded in the claudetuner.com web shell ──
  // The host origin comes from ui/embed-ready.js (one allowlist, resolved before any module ran);
  // the theme listener is installed at module evaluation (listenEmbedTheme), not here.
  const embedHost = embedHostOf(win);
  /** Open THIS page (same query) as a top-level extension tab — the fallback when the frame cannot show a prompt. */
  function openInExtensionTab() {
    // Same query, with `lang` set to the language THIS page speaks: the tab is not framed, so the
    // bootstrap would otherwise resolve the extension setting and switch language mid-flow.
    const query = new URLSearchParams(location.search || '');
    query.set('lang', lang);
    try { chrome.tabs.create({ url: chrome.runtime.getURL(`compare.html?${query.toString()}`) }); } catch { /* tabs API unavailable */ }
  }

  const params = new URLSearchParams(location.search || '');
  const src = COMPARE_PROVIDERS.includes(params.get('src')) ? params.get('src') : null;
  const q = (params.get('q') || '').trim();
  // #3275 U2b: opened by the Slack cross-check runner (bg/cse-jobs.js). The parameter is a one-time nonce the SW
  // checks on connect; the page itself trusts nothing in it — the question comes over the admitted port.
  const cseMode = params.has('cse');
  // Opened by the MCP relay runner (bg/relay-runs.js): its URL also names the mode. A run no one watches uses the
  // default columns of that mode, never the stored layout — a saved single-service page would ask one AI only.
  const relayMode = cseMode && params.has('mode');

  const state = {
    status: null,
    excludeSrc: false,
    // #1985: 「시크릿 대화」 per SERVICE — a SaveBy `{claude, gemini, chatgpt}` (`true` = kept, the wire's
    // polarity; ui/compare/save-mode.js). `saveBy` = what the NEXT SEND carries (`saveHistoryBy`): from
    // status.saveHistoryBy until the user touches the switch / the per-service popover.
    saveBy: uniformSaveBy(false),
    saveTouched: cseMode, // the user changed it on this page (a status re-read no longer overrides ANY provider); a Slack run is always off
    // #3275 U2b: a Slack cross-check page — one SEND the SW asks for (CSE_JOB), nothing kept, no share.
    cseMode,
    relayMode,
    runDebate: false, // an MCP debate is on: its own follow-ups may go out (canFollowUp)
    cseJobSeen: false,
    // The map the first SEND of the current session carried, frozen — every provider's value for
    // this session (null before). 🔴 Read through keptFor(state.sessionSaveBy, provider) /
    // foldSaveBy(state.sessionSaveBy); the old one-boolean session field is gone on purpose (a name
    // that survived with a new meaning would be read with the old one by #1971/#1976/#1978 code).
    sessionSaveBy: null,
    // A bridged debate tab (#1976 R6) starts with the cross-check's map for its OWN session only:
    // its first SEND carries `saveHistoryOnce` until the user touches the switch.
    saveByOnce: false,
    port: null,
    // The image the NEXT round carries (#1617): `{name, type, bytes, data}` with `data` base64, as
    // the wire wants it — read once, when it is attached, so the send itself has nothing to await.
    // One per round (ATTACH_MAX_FILES); dropped when the round is accepted (CONSUME_OK), kept when
    // it is refused, exactly like the text draft beside it.
    // The round's files (#1634), ONE ORDERED LIST in the order the user chose them:
    // `[{id, name, reading}]` while a read runs, filled in place with `{type, bytes, data,
    // preview}` when it lands. `data` is base64, as the wire wants it — read once, when attached,
    // so the send itself has nothing to await. Dropped when the round is accepted (CONSUME_OK),
    // kept when it is refused, exactly like the text draft beside them.
    attachItems: [],
    attachSeq: 0,         // slot ids — a read fills the slot it reserved (see attachFile)
    questionImg: null,    // `{name, bytes}` marker of the file the FIRST round carried (its question is the bubble, not a turn) — restored from history
    roundOwnsTray: false, // the round on the wire came from the DOCK composer — only such a round retires its tray (files AND notice) at CONSUME_OK
    attachError: null,    // `{key, arg}` of the refusal line under the composer, or null — cleared by the next attach attempt
    // Continuing a pasted conversation (#1651). `linkOffer` is a link SEEN but not accepted yet;
    // `link` is one the worker has READ (a receipt: provider, title, turns — never the words);
    // `linkReading` is the gap between the two. Only one at a time, and only before the first round.
    linkOffer: null,      // `{provider, url}` — the chip asking "continue this?"
    linkReading: false,
    linkReadingKind: null, // `vendor` | `share` while a link is being read (#1784 U4) — the incognito toggle leaves a share alone
    linkReadingProvider: null, // the vendor link's provider while it is being read (#1985: only ITS incognito cancels it)
    link: null,           // `{provider, title, turns, truncated}` once LINK_OK arrives
    linkError: null,      // `{key, arg}` of the refusal line, or null
    linkHistoryForced: false, // the 「시크릿 대화」 toggle was turned off FOR the link, and we said so
    linkPrevSave: null,   // `{saveBy, touched, provider}` as they were before that — the link provider's value is restored when the link goes
    sending: false,       // a SEND/FOLLOWUP is in flight (until ALL_DONE or CONSUME_FAIL)
    sessionStarted: false, // SEND has been accepted at least once (follow-ups allowed)
    readiness: null,      // #2418 recomputeReadiness(): {ready, permissionGated, loginGated, unknown} by distinct provider, null without a status
    readinessShown: false, // #2418 the readiness strip's visibility — a pure function of the state above, never latched
    onboardArm: null,     // #2418 U5 the A/B arm (readiness-strip.js readOnboardArm): 'on' | 'off' | 'none', null until read
    nudging: false,       // #2418 U4 a single-provider first send is held in the strip: {provider, key} | false
    sessionEnded: false,  // the port that carried this session is gone — the SW disposed its clients (a kept session may still resume, canResume())
    resuming: false,      // a SEND{resume} is on a fresh port and awaits its CONSUME_OK (D3)
    resumed: false,       // the session rode a SEND{resume} at least once: a column without a continuation is dead for good (batch-3 Codex #1)
    disabled: false,      // coming-soon rendered: every send path is inert (AC24), even via kept refs
    columns: new ColumnMap(), // colId → column record (see ColumnMap: a legacy provider key reads as the provider's first column)
    columnIds: [],        // the page's columns in DOM order (colIds)
    storedLayouts: { [MODE_CROSSCHECK]: null, [MODE_DEBATE]: null }, // per tab, from storage.sync (validated colIds); null = none / not read yet
    storedSeat: null, // the stored debate layout's moderator seat (DEBATE_SEAT_KEY), a colId or null
    seatOff: false, // DEBATE_SEAT_OFF_KEY — the user removed the seat column; addDebateSeat adds none
    debateAdded: null, // the seat column added to a stored seatless layout for this conversation (addDebateSeat; resetSession clears it)
    debateSeat: null, // the seat of the debate layout ON THE PAGE (layoutIds) — ui/compare/debate.js reads it
    debateDefault: null, // the default debate layout `{ ids, seat }` picked for this conversation (layoutIds; resetSession clears it)
    layoutFromEntry: false, // a history entry shaped the columns (ids, models) — the next pre-session page rebuilds them (applyLayout)
    modelSelectSeq: 0,    // per-page monotonic suffix for a later column's model select id (never reused)
    pickerFor: null,      // colId whose picker popover is open (null = closed)
    pickerKind: null,     // which list the open popover holds: 'model' (the [Auto ▾] face) | 'service' (the ▾ after the name); null = closed
    focusedCol: null,     // colId shown at full width (focus mode, setColumnFocus); null = the grid. Page-local, never stored
    followupTargets: new Set(), // colIds the next follow-up goes to (C); every participant checked = 「전체」 (AC21 skip rule)
    pendingFollowupCol: null, // colId whose column composer sent the follow-up in flight (null = the dock) — a CONSUME_FAIL hands the draft back to that column's input
    question: '',         // the first-round text as sent (snapshot at click; the card freezes to it on CONSUME_OK)
    pendingFollowup: '',  // follow-up text in flight, restored to the input on CONSUME_FAIL
    roundKind: null,      // the in-flight / last round's send kind (beginSend) — ALL_DONE offers the review banner after a cross-check one
    roundTargets: [],     // colIds the in-flight / last round was sent to (col.round is the rollback snapshot and dies at CONSUME_OK)
    rounds: 0,            // rounds accepted (CONSUME_OK) in this session — analytics `send.round`
    exampleClick: null,   // the last example chip clicked ({q, code, kind}) — analytics only: its `code` rides each first-send / debate_start ATTEMPT made unedited from that tab, until one is accepted (commitPrompt) or 새 대화 (releasePrompt)
    sessionId: null,      // local history entry of this session (assigned at the first CONSUME_OK or when a stored session is loaded)
    persistedId: null,    // the sessionId an entry was last written / loaded for — sessionId === persistedId ⇔ this session is in the history
    frozenDebate: false,  // a loaded debate entry shown as columns (debate not offered): read-only, not shareable (history.js loadSession)
    remoteViewId: null,   // #2081 §7.8: another device's conversation shown read-only (its server id) — forked on its first write
    forkOf: null,         // #2081 §7.8: { id: this session's id, from: the server id it continues } — kept as the entry's `forkedFrom`
    mixedIds: new Map(),  // #2081 pre-CWS batch r2: session id → the Set of mixedEpochs it was marked in — that conversation holds more than one account's words, its entries are `mixed` (never uploaded)
    mixedEpoch: 0,        // moves on every open of a stored entry (history.js loadSession): a mark binds the conversation as it was on screen
    splitOf: null,        // #2081 batch r8: { from: the id of another account's (or a signed-out) entry this one continues, ids: { [owner or '']: that account's split id } } — `splitFrom`
    historyRemote: [],    // the server's items this browser does not have (#2081, history-sync.js) — painted beside historyCache
    historyCache: [],     // the last history list read for the panel — the search filters this, never storage (C2)
    // The signed-in account, read once at mount (readFeedbackAccount) and used for nothing but
    // prefilling the feedback form and drawing the debate room's own avatar (`mePhoto` = the
    // Google photo bound to that email, bg/profile-photo.js). 🔴 Never put on the wire, never in
    // analytics, never in a prompt or a history entry.
    feedbackName: '',
    feedbackEmail: '',
    // The newest column failures this page saw, as feedbackError() entries — codes only, never text.
    feedbackErrors: [],
    mePhoto: null,
    roundStartedAt: null, // clock.now() at the last beginSend — analytics `round_done.ms`
    checking: false,      // a COMPARE_STATUS read is in flight (gates show 「확인 중…」)
    permissionAsking: false, // 「보내기」's site-permission prompt is open (#1838) — the send waits on it
    permOutcome: null,    // perm-funnel.js: the last answer to Chrome's site-access prompt on this visit — granted | denied | unavailable
    notice: null,         // { kind, owner } of the notice on screen (see NOTICE_OWNER_*), null when none
    idleEnded: false,     // the keepalive stopped for lack of activity (the session then dies by itself: idle copy)
    summaryPending: null, // colId of the judge whose 「요약·비교」 FOLLOWUP awaits its CONSUME_OK / CONSUME_FAIL (C5)
    judgeChoice: null,    // colId the user picked as judge in the popover this session (null = judgeDefault())
    summaryAutorun: false, // #1976 stage 4: 「답이 끝나면 자동으로 정리」 (chrome.storage.local, default off)
    autoSummaryTried: new Set(), // #1976 R5: comparison rounds this session already tried to auto-summarize (once each)
    autoSkipNote: null,   // #1976 stage 4: the round footer's 「자동 정리를 건너뛰었어요」 line (null = none)
    acceptedRound: null,  // #1976 R5: the round of the last send that got its CONSUME_OK (null from beginSend until then)
    roundVia: null,       // the in-flight / last round's send `via` (beginSend) — the auto summary skips a chip round
    summaryConsent: {},   // #1976 R4: { [judgeProvider]: true } — 「다음부터 묻지 않고 바로 정리」, chrome.storage.local (summary.js loadSummaryConsent)
    roundSeq: 0,          // monotonic id of the last round beginSend put on the wire — every turn it draws carries it (C5 provenance)
    roundInFlight: null,  // the round of the send awaiting its CONSUME_OK (a retry names the round it repeats)
    statusStalled: false, // #2117: the status answer is past STATUS_REPLY_TIMEOUT_MS (the notice is up; focus retries)
    quotaGen: 0,          // bumped at a beta reset's request AND its completion (cmp-beta-contract §5, Codex 2R): a round that began under an older gen carries a pre-reset quota snapshot in its CONSUME_OK/FAIL — settled, but its count is not applied (refreshQuota instead)
    roundGen: 0,          // quotaGen as it was when the in-flight round went out
    activeRound: null,    // the round of the last ACCEPTED non-summary send — the comparison the user is working on (a retry of round 1 makes round 1 active again; a summary never moves it)
    footerRound: null,    // #1976: the round the round footer belongs to, judged at each settle (round-footer.js settleRoundFooter); null = no line
    footerShownRound: null, // the round whose footer was last reported shown (GA once per round)
    firstRound: null,     // the round of the accepted first SEND — its request is the question card, not a user turn (persisted; a later round without a user turn has NO request)
  };

  /**
   * Usage analytics (contract E): one fire-and-forget message per event; the SW validates the
   * name against its allowlist, bounds the params and forwards to GA4. Never throws, never awaited,
   * and 🔴 never carries the question / answer text or an email — only shapes and counts.
   */
  function track(name, params) {
    try {
      const r = chrome.runtime.sendMessage({ type: EVENT_MSG_TYPE, name, params: params && typeof params === 'object' ? params : {} }, () => { void chrome.runtime.lastError; });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* the runtime is gone (update / reload) — analytics are not worth an error */ }
  }

  // ── small DOM helpers (createElement/textContent only) ──
  const el = (tag, className, text) => {
    const e = doc.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  };
  const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
  const link = (href, text, className) => {
    const a = el('a', className, text);
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    return a;
  };
  /**
   * The 📎 marker a turn carries when its round had an image (#1616 ④): the file's name and size,
   * never the image. Drawn inside the user bubble, so it travels with the turn through every
   * repaint, the rollback and a reload.
   */
  function attachMark(img) {
    // #2081: a file that stayed on the browser it was sent from (an entry opened from the server copy).
    if (img && img.omitted === true) return el('span', 'cmp-turn-attach cmp-turn-attach-omitted', t('hist_sync_attach_omitted'));
    const w = el('span', 'cmp-turn-attach');
    // The images themselves (2026-09-26, user request: the name alone did not say which picture it
    // was). One thumbnail per id, filled in when the image store answers; a click opens the viewer.
    // A marker from before the ids (or an image the store no longer has) keeps the name line below.
    const ids = imageIdsOf(img.ids, ATTACH_MAX_FILES);
    if (ids.length) {
      const strip = el('span', 'cmp-turn-thumbs');
      ids.forEach((id, i) => {
        const b = el('button', 'cmp-turn-thumb');
        b.type = 'button';
        b.title = t('attach_view');
        b.setAttribute('aria-label', t('attach_view_n', i + 1));
        const pic = el('img', 'cmp-turn-thumb-img');
        pic.setAttribute('alt', '');
        pic.hidden = true;
        b.appendChild(pic);
        b.addEventListener('click', () => openImageViewer(ids, i, b));
        strip.appendChild(b);
        imageStore.url(id).then((u) => {
          if (u) { pic.src = u; pic.hidden = false; return; }
          b.classList.add('is-gone');
          b.title = t('attach_gone');
        });
      });
      w.appendChild(strip);
    }
    const glyph = el('span', 'cmp-turn-attach-glyph');
    glyph.appendChild(ctx.attachIcon(13));
    w.appendChild(glyph);
    // Hovering the marker says the files stay here when the conversation is shared (owner request
    // 2026-10-05) — the link shows each file's kind, never the file. A thumbnail keeps its own title.
    w.setAttribute('title', t('attach_not_shared'));
    const name = el('span', 'cmp-turn-attach-name', img.name);
    w.appendChild(name);
    const size = formatBytes(img.bytes);
    if (size) w.appendChild(el('span', 'cmp-turn-attach-size', size));
    // …and how many more rode with it (#1634). The whole list would push a byte-capped history
    // entry around for decoration; the count is what tells a returning user there were others.
    if (Number.isFinite(img.more) && img.more > 0) w.appendChild(el('span', 'cmp-turn-attach-more', t('attach_more', img.more)));
    return w;
  }
  // ── the image viewer (2026-09-26): one overlay for the page, built on first use ──
  let viewer = null;
  function buildViewer() {
    const node = el('div', 'cmp-viewer');
    node.hidden = true;
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-modal', 'true');
    node.setAttribute('aria-label', t('attach_view'));
    const frame = el('div', 'cmp-viewer-frame');
    const pic = el('img', 'cmp-viewer-img');
    pic.setAttribute('alt', '');
    const gone = el('p', 'cmp-viewer-gone', t('attach_gone'));
    const btn = (cls, glyph, label, fn) => {
      const b = el('button', cls, glyph);
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    const prev = btn('cmp-viewer-prev', '‹', t('attach_prev'), () => stepViewer(-1));
    const next = btn('cmp-viewer-next', '›', t('attach_next'), () => stepViewer(1));
    const close = btn('cmp-viewer-close', '×', t('attach_viewer_close'), closeViewer);
    const count = el('span', 'cmp-viewer-count');
    frame.appendChild(pic);
    frame.appendChild(gone);
    node.appendChild(frame);
    node.appendChild(prev);
    node.appendChild(next);
    node.appendChild(close);
    node.appendChild(count);
    // The backdrop closes it; the picture does not.
    node.addEventListener('click', (e) => { if (e.target === node) closeViewer(); });
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeViewer(); }
      else if (e.key === 'ArrowLeft') stepViewer(-1);
      else if (e.key === 'ArrowRight') stepViewer(1);
    });
    root.appendChild(node);
    return { node, pic, gone, prev, next, close, count, ids: [], index: 0, opener: null, seq: 0 };
  }
  function openImageViewer(ids, index, opener) {
    if (!viewer) viewer = buildViewer();
    viewer.ids = ids;
    viewer.opener = opener;
    viewer.node.hidden = false;
    showViewerImage(index);
    viewer.close.focus();
  }
  function stepViewer(delta) {
    if (!viewer || viewer.node.hidden) return;
    const to = viewer.index + delta;
    if (to >= 0 && to < viewer.ids.length) showViewerImage(to);
  }
  function showViewerImage(index) {
    viewer.index = index;
    const n = viewer.ids.length;
    viewer.count.textContent = n > 1 ? `${index + 1} / ${n}` : '';
    viewer.prev.hidden = viewer.next.hidden = n < 2;
    viewer.prev.disabled = index === 0;
    viewer.next.disabled = index === n - 1;
    viewer.pic.hidden = true;
    viewer.gone.hidden = true;
    // A slow read for an image the user already stepped past must not replace the current one.
    const seq = ++viewer.seq;
    imageStore.url(viewer.ids[index]).then((u) => {
      if (seq !== viewer.seq) return;
      if (u) { viewer.pic.src = u; viewer.pic.hidden = false; } else viewer.gone.hidden = false;
    });
  }
  function closeViewer() {
    if (!viewer || viewer.node.hidden) return;
    viewer.node.hidden = true;
    viewer.seq += 1;
    const opener = viewer.opener;
    viewer.opener = null;
    if (opener && typeof opener.focus === 'function') opener.focus();
  }

  /** Provider mark: a brand-coloured dot (CSS keys off data-mark; data-provider stays the column's selector) — no logos. */
  const dot = (provider) => {
    const d = el('span', 'cmp-dot');
    d.setAttribute('data-mark', provider);
    d.setAttribute('aria-hidden', 'true');
    return d;
  };

  // ── ctx: the shared closure of the mountComparePage() slices (ui/compare/*.js) ──
  // One object every slice module installs onto: the stable platform refs below, the DOM refs
  // attached as they are created (`ctx.qInput = qInput` — a slice reads them lazily, at call
  // time), and every nested function of this file a slice may call (`ctx.updateControls()`).
  // Function declarations hoist, so they can be registered here; a `const x = () =>` arrow is in
  // its TDZ until defined and is registered right after its definition (`ctx.x = x;`). A `let`
  // shared with a slice goes through a ctx field (ctx.pendingLoad) or a setter (bumpStatusEpoch).
  // The contract is written up in ui/compare/history.js (the template slice).
  // The previews of the images this page sends (2026-09-26): shown on the turns, kept with the
  // history. Injectable — the guard passes one over fakes (mini-dom has no IndexedDB or canvas).
  const imageStore = deps.imageStore || createImageStore({ backend: typeof indexedDB !== 'undefined' ? idbBackend(indexedDB) : null });
  const ctx = { chrome, doc, win, location, lang, t, state, clock, nav, con, syncStorage, localStorageArea: accountStorage, random, raf, root, params, src, q, embedHost, track, el, clear, link, dot, deps, imageStore };
  Object.assign(ctx, {
    // stays in compare.js
    openInExtensionTab, openImageViewer, closeViewer, examplePool, pickExamples, renderExampleChips, renderExamplesIntro, commitPrompt, releasePrompt,
    renderQuestionBubbles, makeFollowupComposer, syncSaveHistory, showNotice, showLoginRequired, renderComingSoon, renderQuota, renderQuotaLine,
    syncQuotaNotice, quotaExhaustedTitle, betaReset, renderResetOffer, requestReset, columnFor, setBadge, waitingSeconds,
    paintBadge, lastAssistantTurn, setServedModel, waitingColumns, countdownColumns, syncWaitTimer, tickWaiting,
    errorLineText, retireCountdown, sendKindFor, ensureDefaultColumns, ensureLayout, columnChoices, addColumnByUser, removeColumnByUser,
    chooseColumn, saveLayout, syncWrite, layoutMode: () => layoutMode(), readLayout, removeColumn, renderColumns, setColumnFocus, toggleColumnFocus, syncFocusButton, anyGate, syncZeroTargetsNotice, followupPlan,
    renderFollowupTargets, followupTargetText, updateControls, resetSession, refreshQuota, refreshStatus, setChecking, readStatus,
    autoRefresh, removeAutoRefreshListeners, sendInitial, sendFollowup, mirrorDraft, bumpStatusEpoch,
    currentStatusReadSeq, threadless, modeChanged, debateTab,
  });
  // Install the slices (they only register functions on ctx; nothing runs here), then take the
  // names this file calls bare. Every slice function is also reachable as ctx.name(...).
  installHistory(ctx);
  installHistorySync(ctx);
  installConsent(ctx);
  installSummary(ctx);
  installRoundFooter(ctx);
  installSummaryCard(ctx);
  installSuggest(ctx); // #2026: suggested-question chips on the round footer
  installColumnGate(ctx);
  installModelLatest(ctx);
  installModelSlow(ctx);
  installModelPicker(ctx);
  installExport(ctx);
  installOutputImages(ctx);
  installColumnThread(ctx);
  installActivity(ctx);
  installPort(ctx);
  installDebate(ctx);
  installShare(ctx);
  installOpenInProvider(ctx);
  installReviewNudge(ctx);
  installReadinessStrip(ctx); // #2418: the 「연결하기」 strip above the composer
  installPermFunnel(ctx); // 「질문 먼저」 site-access screen (v2) + its funnel events — after the strip (visitId)
  const { historyStorage, historyUpdate, newSessionId, snapshotSession, fitEntry, persistSession, syncHistoryButton, paintHistoryList, openHistoryPanel, closeHistoryPanel, clearHistory, loadSession } = ctx;
  const { focusQuietly, clearCopyFeedback, attachCopy, copyButton, allColumns, firstColumnOf, firstAccountColumnOf, colLabel, modelLabelOf, compareMarkdown, columnMarkdown, syncCopyAll } = ctx;
  const { closePicker, togglePicker, toggleServicePicker, syncServiceButton, applyModelPick, renderPickerLabel, setColumnModel, renderModelSelect, syncModelHint, applyModels, hasAutoOption, modelsFor, columnsFor, modelsCsv, gaCol, servedModelId } = ctx;
  const { gateKindFor, checkAgainButton, providerLoginLink, requestProviderPermission, renderColumnGate, renderPlan, countdown, usageResetAt, syncGateStatus } = ctx;
  const { renderSummaryPrompt, syncSummaryButton, paintSummaryPop, openSummaryPop, closeSummaryPop, startSummary } = ctx;
  const { scrollMetrics, scrollColumnToEnd, syncJumpButton, renderColumnActions, retryColumnOnAuto, columnAskable, setColumnAsk, toggleColumnAsk, sendColumnFollowup, countedQuota, quotaExhausted, cutNote, retryColumn, resetColumn, closePort, noteActivity, beginSend, currentTargets } = ctx;

  // ── skeleton ──
  clear(root);
  const topbar = el('header', 'cmp-topbar');
  // The heading names the page's mode; while the flag offers the debate the TABS take its place on
  // screen (plan §17.2) and the h1 stays for assistive tech only (syncModeHeading).
  const heading = el('h1', 'cmp-title', t('heading'));
  topbar.appendChild(heading);
  const modeWrap = el('div', 'cmp-mode-wrap');
  modeWrap.appendChild(ctx.debateModeTabs);
  modeWrap.appendChild(ctx.debateGear); // ⚙ 토론 설정, beside the tab it configures (plan §18.2)
  modeWrap.appendChild(ctx.debateModeConfirm);
  topbar.appendChild(modeWrap);
  // Beta pill (cmp-beta-contract §3): a small label next to the heading, for as long as the feature is in beta.
  const betaPill = el('span', 'cmp-beta-pill', t('beta_badge'));
  betaPill.id = 'cmp-beta';
  topbar.appendChild(betaPill);
  // 「의견 보내기」 — the beta's way back to us, right beside the pill that says it is a beta (the
  // action group on the right is already six controls wide, and this is not an action on the
  // comparison). The shared Tally inquiry form, opened in a new tab with the account and a
  // diagnostic block prefilled, so a report arrives with its own context attached.
  const feedbackLink = link(FEEDBACK_URL, null, 'cmp-src-chip cmp-feedback');
  feedbackLink.id = 'cmp-feedback';
  feedbackLink.title = t('feedback_title');
  feedbackLink.setAttribute('aria-label', t('feedback_title'));
  const feedbackGlyph = el('span', 'cmp-feedback-glyph', '\u{1F4AC}');
  feedbackGlyph.setAttribute('aria-hidden', 'true');
  feedbackLink.appendChild(feedbackGlyph);
  feedbackLink.appendChild(el('span', null, t('feedback')));
  topbar.appendChild(feedbackLink);
  let srcChip = null;
  if (src) {
    const chip = srcChip = el('span', 'cmp-src-chip');
    chip.appendChild(dot(src));
    chip.appendChild(el('span', null, t('question_from', PROVIDER_META[src].label)));
    topbar.appendChild(chip);
  }
  // Mid-session the action row is gone, so the session's history mode shows here: 「기록 남김」 /
  // 🕶 「시크릿 대화」, from what the first SEND carried (the toggle cannot change it any more).
  const modeChip = el('span', 'cmp-src-chip cmp-mode-chip');
  modeChip.id = 'cmp-mode';
  modeChip.hidden = true;
  const modeGlyph = el('span', 'cmp-incognito-glyph', '🕶');
  modeGlyph.setAttribute('aria-hidden', 'true');
  const modeText = el('span');
  modeChip.appendChild(modeGlyph);
  modeChip.appendChild(modeText);
  topbar.appendChild(modeChip);
  const topbarSide = el('div', 'cmp-topbar-side');
  // Quota widget (plan compare-quota-premium §3 U3, 2026-09-20): count + progress bar + reset time,
  // rebuilt by renderQuotaLine() on every quota change. Faces: normal / low (`is-low`, ≤
  // QUOTA_LOW_REMAINING left) / exhausted (`is-exhausted`, 0 left) / Premium (`is-pro`, a badge, no
  // bar) / uncounted (plain 「무제한」 while the gates are dark) / unknown.
  const quotaLine = el('div', 'cmp-quota');
  quotaLine.id = 'cmp-quota';
  quotaLine.setAttribute('aria-live', 'polite');
  topbarSide.appendChild(quotaLine);
  // Copy all (batch 2): one markdown document of the whole comparison — see compareMarkdown().
  // Enabled once at least one column holds an answer.
  // Recent sessions (local history): a button with the count, opening the panel built below.
  const historyBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-history');
  historyBtn.id = 'cmp-history';
  historyBtn.type = 'button';
  historyBtn.hidden = true; // shown once storage answered at all (empty list included — the user must be able to find the panel; 2026-09-18 live feedback)
  historyBtn.setAttribute('aria-haspopup', 'dialog');
  historyBtn.setAttribute('aria-expanded', 'false');
  topbarSide.appendChild(historyBtn);
  // 「요약·비교」 (C5): hidden unless the SW's status says `summaryOn` (flags.json `compare_summary`,
  // absent = dark); enabled by summaryAllowed() — the popover below asks before the compare is spent.
  const summaryBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-summary', t('summary_btn'));
  summaryBtn.id = 'cmp-summary';
  summaryBtn.type = 'button';
  summaryBtn.hidden = true;
  summaryBtn.disabled = true;
  summaryBtn.title = t('summary_btn_title');
  summaryBtn.setAttribute('aria-haspopup', 'dialog');
  summaryBtn.setAttribute('aria-expanded', 'false');
  topbarSide.appendChild(summaryBtn);
  // 「공유하기」 (#1784 U3): hidden unless the SW's status says `shareOn` (flags.json `compare_share`);
  // enabled for a conversation with an answer (share.js shareable). One click makes the link.
  // Made prominent (2026-09-27 user request — 「사용자들이 좀 더 적극적으로 활용했으면」): a filled
  // button, first in the bar's action group, and never folded into 「⋯」.
  const shareBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-share');
  // Its own class (#1849): `cmp-share-label` is the share dialog's grey form label, and sharing it
  // painted this label grey on the filled button.
  shareBtn.appendChild(el('span', 'cmp-share-btn-label', t('share_btn')));
  shareBtn.setAttribute('aria-label', t('share_btn')); // the name stays when narrow widths show the glyph only
  shareBtn.id = 'cmp-share-btn';
  shareBtn.type = 'button';
  shareBtn.hidden = true;
  shareBtn.disabled = true;
  shareBtn.setAttribute('aria-haspopup', 'dialog');
  // The share glyph; the link glyph once this conversation has a link (share.js toggles .is-shared) — CSS.
  shareBtn.prepend(ctx.linkIcon());
  shareBtn.prepend(ctx.shareIcon());
  quotaLine.after(shareBtn);
  const copyAllBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-copy-all', t('copy_all'));
  copyAllBtn.id = 'cmp-copy-all';
  copyAllBtn.type = 'button';
  copyAllBtn.disabled = true;
  topbarSide.appendChild(copyAllBtn);
  // Reopen (#1749 ①): the columns ✕ closed in this conversation come back — shown only while there
  // are some (updateControls), with their count; otherwise a closed column was gone until 새 대화.
  const reopenBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-reopen');
  reopenBtn.id = 'cmp-reopen-closed';
  reopenBtn.type = 'button';
  reopenBtn.hidden = true;
  reopenBtn.title = t('reopen_closed_title');
  topbarSide.appendChild(reopenBtn);
  const stopBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-stop', t('stop'));
  stopBtn.id = 'cmp-stop';
  stopBtn.type = 'button';
  stopBtn.disabled = true;
  topbarSide.appendChild(stopBtn);
  // New chat: ends this session (port closed → the SW disposes the temporary conversations) and
  // hands the page back to its pre-send shape. Disabled until a session exists to leave.
  const newChatBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-new', t('new_chat'));
  newChatBtn.id = 'cmp-new-chat';
  newChatBtn.type = 'button';
  newChatBtn.disabled = true;
  topbarSide.appendChild(newChatBtn);
  topbar.appendChild(topbarSide);
  // 「⋯」 (#1819): at narrow widths the secondary controls — 전체 복사 · the session's history
  // mode · the source chip · 의견 보내기 — fold into one disclosure menu, so the bar keeps two lines
  // (at 420px it was four). The nodes themselves move (a comment marks each one's home), so every
  // hidden / disabled / label update elsewhere keeps working on them unchanged.
  const moreWrap = el('div', 'cmp-more');
  moreWrap.hidden = true;
  const moreBtn = el('button', 'cmp-btn cmp-btn-sm cmp-more-btn', '⋯');
  moreBtn.id = 'cmp-more';
  moreBtn.type = 'button';
  moreBtn.title = t('more_actions');
  moreBtn.setAttribute('aria-label', t('more_actions'));
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.setAttribute('aria-controls', 'cmp-more-panel');
  const morePanel = el('div', 'cmp-more-panel');
  morePanel.id = 'cmp-more-panel';
  morePanel.hidden = true;
  morePanel.setAttribute('role', 'group');
  morePanel.setAttribute('aria-label', t('more_actions'));
  moreWrap.appendChild(moreBtn);
  moreWrap.appendChild(morePanel);
  topbar.insertBefore(moreWrap, topbarSide);
  const foldable = [copyAllBtn, modeChip, srcChip, feedbackLink].filter(Boolean).map((node) => {
    const home = doc.createComment('');
    node.before(home);
    return { node, home };
  });
  let topbarFolded = false;
  function setMoreOpen(open) {
    morePanel.hidden = !open;
    moreBtn.setAttribute('aria-expanded', String(open));
  }
  function setTopbarFolded(fold) {
    if (fold === topbarFolded) return;
    topbarFolded = fold;
    setMoreOpen(false);
    for (const { node, home } of foldable) { if (fold) morePanel.appendChild(node); else home.after(node); }
    // 공유하기 never folds: at narrow widths it moves up to the title line, beside 「⋯」 — the one
    // line with room to spare, and the first place the eye lands (2026-09-27).
    if (fold) moreWrap.before(shareBtn); else quotaLine.after(shareBtn);
    moreWrap.hidden = !fold;
    topbar.classList.toggle('is-folded', fold);
  }
  moreBtn.addEventListener('click', () => {
    const open = morePanel.hidden;
    setMoreOpen(open);
    if (!open) return;
    const first = Array.from(morePanel.children).find((n) => !n.hidden && !n.disabled && (n.tagName === 'BUTTON' || n.tagName === 'A'));
    if (first) first.focus();
  });
  // An action taken from the menu closes it — except 전체 복사, whose 「복사됨」 is the only sign it worked.
  morePanel.addEventListener('click', (e) => {
    const hit = e.target && e.target.closest ? e.target.closest('button, a') : null;
    if (hit && hit !== copyAllBtn) setMoreOpen(false);
  });
  doc.addEventListener('pointerdown', (e) => { if (!morePanel.hidden && !(e.target && moreWrap.contains(e.target))) setMoreOpen(false); });
  moreWrap.addEventListener('focusout', (e) => { if (!morePanel.hidden && e.relatedTarget && !moreWrap.contains(e.relatedTarget)) setMoreOpen(false); });
  doc.addEventListener('keydown', (e) => {
    if (!e || e.key !== 'Escape' || morePanel.hidden) return;
    e.preventDefault();
    setMoreOpen(false);
    focusQuietly(moreBtn);
  });
  root.appendChild(topbar);
  Object.assign(ctx, { topbar, betaPill, feedbackLink, modeChip, modeGlyph, modeText, topbarSide, quotaLine, historyBtn, summaryBtn, shareBtn, copyAllBtn, reopenBtn, stopBtn, newChatBtn, moreBtn });

  // ── copy to clipboard: ui/compare/export.js (installExport, installed above) ──
  attachCopy(copyAllBtn, () => compareMarkdown(), (copied) => { copyAllBtn.textContent = t(copied ? 'copied' : 'copy_all'); }, COPY_KIND_ALL, null);
  // The dialog hands focus back to 공유하기 when it closes, and the one-click popover hangs from it
  // (`anchor`) — it stays in the bar at every width now.
  const shareHome = () => shareBtn;
  const shareOpener = { focus: () => focusQuietly(shareHome()), anchor: shareHome };
  shareBtn.addEventListener('click', () => ctx.openShareDialog(null, shareOpener));

  // ── feedback / report: the prefilled inquiry link (topbar) ──
  // The href is rebuilt the moment the user REACHES for the link — pointerdown covers mouse and
  // touch, focus covers the keyboard, and both run before the navigation reads `href`. Hanging
  // this off the page's sync functions instead would tie the freshness of a report to whichever
  // of them happened to fire last; reading the state once, late, cannot drift.
  function extVersion() {
    try {
      const m = chrome && chrome.runtime && typeof chrome.runtime.getManifest === 'function' ? chrome.runtime.getManifest() : null;
      return m && typeof m.version === 'string' ? m.version : '';
    } catch { return ''; } // the runtime is gone (update / reload) — a version is not worth an error
  }
  /** The quota as one phrase, from the SAME predicate the widget and the send gate read (countedQuota). */
  function feedbackQuotaText() {
    const quota = state.status && state.status.quota;
    if (!quota) return 'unknown';
    if (quota.pro) return 'premium';
    const counted = countedQuota(quota);
    if (counted) return `${counted.remaining} of ${counted.limit} left`;
    // Neither number with a reset time = the server is not counting (the billing gates are dark),
    // which is what the widget draws as 「무제한」 — NOT Premium (renderQuotaLine, Codex #23).
    if (quota.limit == null && quota.remaining == null && quota.resetsAt) return 'uncounted';
    return 'unknown';
  }
  /**
   * The page's columns as `provider:model` — the provider checked against the page's own list and
   * the model against the id shape (feedbackColumn); a model that is not one reads `other`. The
   * model is as CHOSEN (`auto` = the provider picks), not as served.
   */
  function feedbackColumns() {
    return state.columnIds
      .map((colId) => { const col = state.columns.get(colId); return col ? feedbackColumn(parseColId(colId).provider, col.model) : ''; })
      .filter(Boolean);
  }
  function syncFeedbackLink() {
    const context = feedbackContext({
      version: extVersion(),
      framed: !!embedHost,
      lang,
      columns: feedbackColumns(),
      quota: feedbackQuotaText(),
      rounds: state.rounds,
      errors: state.feedbackErrors,
      src: src || '',
      ua: nav && typeof nav.userAgent === 'string' ? nav.userAgent : '',
    });
    feedbackLink.setAttribute('href', feedbackUrl(FEEDBACK_URL, {
      source: FEEDBACK_SOURCE,
      name: state.feedbackName,
      email: state.feedbackEmail,
      context,
    }));
  }
  /** The account the popup / the composer strips cached — at mount and on every change. Absent = no prefill, not an error. */
  let accountReadSeq = 0;
  let feedbackIdent = null;   // { claude, tuner } of the last read — both identities, see readFeedbackAccount
  function readFeedbackAccount() {
    if (!accountStorage || typeof accountStorage.get !== 'function') return;
    // Only the LATEST read may apply (Codex 2R blocker): the mount's read of account A can land
    // after the change listener's read of B, and would put A's photo back.
    const seq = ++accountReadSeq;
    const done = (r) => {
      if (seq !== accountReadSeq) return;
      const a = (r && r.accountCache) || {};
      const ia = (r && r.independentAccount) || {};
      const pick = (key) => (typeof a[key] === 'string' && a[key] ? a[key] : (typeof ia[key] === 'string' ? ia[key] : ''));
      state.feedbackName = pick('name');
      state.feedbackEmail = pick('email');
      // Another account (or a sign-out) on an open page: the previous account's failures are not this one's report
      // (#4342). Either identity counts — the Claude cache can stay while the Tuner account switches, and the address
      // shown above prefers the cache, so comparing that alone misses the switch (Codex R1-B1). An identity that only
      // APPEARS (first read, the cache filled later) is the same person: nothing is dropped.
      const ident = { claude: typeof a.email === 'string' ? a.email : '', tuner: typeof ia.email === 'string' ? ia.email : '' };
      const was = feedbackIdent;
      feedbackIdent = ident;
      if (was && ((was.claude && was.claude !== ident.claude) || (was.tuner && was.tuner !== ident.tuner))) state.feedbackErrors = [];
      state.mePhoto = profilePhotoFor(r && r[PROFILE_PHOTO_KEY], state.feedbackEmail, ia.email);
      syncFeedbackLink();
      if (typeof ctx.debateMeChanged === 'function') ctx.debateMeChanged();
    };
    try {
      const r = accountStorage.get(ACCOUNT_KEYS, (res) => { void (chrome && chrome.runtime && chrome.runtime.lastError); done(res); });
      if (r && typeof r.then === 'function') r.then(done, () => done(null));
    } catch { done(null); }
  }
  // A sign-out / account switch in the popup while this page is open (Codex blocker): read again,
  // so the debate avatars (drawn and future) stop showing the previous account.
  const ACCOUNT_KEYS = ['accountCache', 'independentAccount', PROFILE_PHOTO_KEY];
  const storageEvents = chrome && chrome.storage && chrome.storage.onChanged;
  if (storageEvents && typeof storageEvents.addListener === 'function') {
    storageEvents.addListener((changes, area) => {
      if (area === 'local' && ACCOUNT_KEYS.some((k) => k in changes)) readFeedbackAccount();
    });
  }
  feedbackLink.addEventListener('pointerdown', syncFeedbackLink);
  feedbackLink.addEventListener('focus', syncFeedbackLink);
  // 🔴 …and on the activation itself (Codex 1R 후속 3). pointerdown/focus cover the mouse, touch
  // and keyboard paths, but an ALREADY-FOCUSED link activated by an assistive technology fires
  // neither — measured sending `Rounds: 0 / Quota: 3 of 3 left` for a page that had run a round
  // and spent a compare. A handler runs BEFORE the navigation reads `href`, so this is the last
  // point at which the truth can still be attached; sparse context is tolerable, wrong is not.
  feedbackLink.addEventListener('click', () => {
    syncFeedbackLink();
    track('feedback_open', { framed: !!embedHost, rounds: state.rounds });
  });
  syncFeedbackLink();
  /** Records one column failure for the report (port.js ERROR) — a user's stop is not one. */
  function noteFeedbackError(col, code, reason, inBandCode) {
    if (!col || code === CODE_ABORTED) return;
    const entry = feedbackError(feedbackColumn(parseColId(col.id).provider, col.model), code, reason, inBandCode);
    if (!entry) return;
    state.feedbackErrors = [...state.feedbackErrors, entry].slice(-FEEDBACK_ERRORS_MAX);
    syncFeedbackLink();
  }
  Object.assign(ctx, { syncFeedbackLink, feedbackColumns, feedbackQuotaText, noteFeedbackError });

  const noticeBox = el('div', 'cmp-notices');
  noticeBox.id = 'cmp-notices';
  noticeBox.setAttribute('aria-live', 'polite');
  root.appendChild(noticeBox);
  // Beta reset offer (cmp-beta-contract §3): its own slot under the notices, so it is never
  // subject to the notice ownership rules — shown by renderResetOffer() exactly while the status
  // says betaReset AND the counted quota is at 0 (renderQuota repaints it on every quota change).
  const resetOffer = el('div', 'cmp-reset-offer');
  resetOffer.id = 'cmp-reset-offer';
  resetOffer.hidden = true;
  const resetBtn = el('button', 'cmp-btn cmp-btn-primary cmp-reset-btn');
  resetBtn.id = 'cmp-quota-reset';
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', () => { requestReset(); });
  resetOffer.appendChild(resetBtn);
  const resetErr = el('p', 'cmp-reset-err');
  resetErr.setAttribute('role', 'alert');
  resetErr.hidden = true;
  resetOffer.appendChild(resetErr);
  // The Pro CTA joins the offer once a reset has failed (Codex page 1R #3) — the same link the
  // 429 notice carries outside the beta, built by proCta() below.
  const resetProCta = link(PRO_URL, t('premium_cta'), 'cmp-btn cmp-btn-link cmp-pro-cta cmp-reset-pro');
  resetProCta.hidden = true;
  resetOffer.appendChild(resetProCta);
  root.appendChild(resetOffer);
  Object.assign(ctx, { noticeBox, resetOffer, resetBtn, resetErr, resetProCta });

  // Question composer (chat layout): the dock's FIRST face. Until the first send is accepted
  // (CONSUME_OK) the dock IS this section — `?q` only pre-fills it, the user may rewrite it — and
  // the send button reads the textarea. From CONSUME_OK the section leaves the dock (the
  // follow-up composer takes its place) and the question is drawn as a bubble in every column
  // that got it; a CONSUME_FAIL hands the composer back with the text untouched.
  const qCard = el('section', 'cmp-card cmp-composer cmp-prompt');
  qCard.id = 'cmp-prompt';
  qCard.setAttribute('aria-label', t('question_label'));
  // Copies the question as sent (state.question): lives in the SOURCE column's bubble once the
  // session committed (renderQuestionBubbles) — never offered for a draft the composer still
  // holds. Between sessions it is parked here, hidden (one element, one id, always in the DOM).
  const qCopyBtn = copyButton(() => state.question, { kind: COPY_KIND_QUESTION });
  qCopyBtn.id = 'cmp-question-copy';
  qCopyBtn.hidden = true;
  qCard.appendChild(qCopyBtn);
  const qInput = el('textarea', 'cmp-textarea cmp-prompt-input');
  qInput.id = 'cmp-question';
  qInput.placeholder = t('question_placeholder');
  qInput.setAttribute('aria-label', t('question_placeholder'));
  qInput.setAttribute('rows', '1');
  qInput.value = q;
  // Same flex row as the follow-up composer, so both textareas share one sizing rule; the send
  // button sits at the row's end like the follow-up's.
  const qRow = el('div', 'cmp-composer-row');
  qRow.appendChild(qInput);
  qCard.appendChild(qRow);
  const controls = el('div', 'cmp-composer-meta cmp-prompt-actions');
  const excludeLabel = el('label', 'cmp-check');
  const excludeInput = el('input');
  excludeInput.type = 'checkbox';
  excludeInput.id = 'cmp-exclude-src';
  excludeLabel.appendChild(excludeInput);
  excludeLabel.appendChild(el('span', null, t('exclude_src')));
  if (src) excludeLabel.title = t('exclude_src_tip', PROVIDER_META[src].label);
  excludeLabel.hidden = !src;
  controls.appendChild(excludeLabel);
  // 「시크릿 대화」 (UX batch 3, item 6 — the default flipped): checked = the SW creates the provider
  // conversations temporary / hidden (SEND saveHistory:false); unchecked (default) = kept in each
  // site's history, which is also what makes a lost session resumable. #1985: it is the ALL-services
  // switch over `state.saveBy` — checked = every provider incognito, indeterminate = mixed (the
  // per-service popover beside it). Fixed for the session at the first SEND.
  const incognitoLabel = el('label', 'cmp-check cmp-check-incognito');
  const incognitoInput = el('input');
  incognitoInput.type = 'checkbox';
  incognitoInput.id = 'cmp-incognito';
  incognitoLabel.appendChild(incognitoInput);
  const incognitoGlyph = el('span', 'cmp-incognito-glyph', '🕶');
  incognitoGlyph.setAttribute('aria-hidden', 'true');
  incognitoLabel.appendChild(incognitoGlyph);
  incognitoLabel.appendChild(el('span', null, t('incognito')));
  incognitoLabel.title = t('incognito_tip');
  controls.appendChild(incognitoLabel);
  // #1985: the ▾ beside it opens the per-service choice (ui/compare/incognito-pop.js).
  controls.appendChild(installIncognitoPop(ctx));
  controls.appendChild(el('span', 'cmp-spacer'));
  const qHint = el('span', 'cmp-composer-hint', t('composer_hint'));
  controls.appendChild(qHint);
  const sendBtn = el('button', 'cmp-btn cmp-btn-primary', t('send'));
  sendBtn.id = 'cmp-send';
  sendBtn.type = 'button';
  sendBtn.disabled = true;
  qRow.appendChild(sendBtn);
  qCard.appendChild(controls);
  // 「토론」 tab (#1769, plan §17): its setup block (moderator, stances, tone, the cast and its
  // aliases) under the row — always open on that tab — ui/compare/debate.js.
  qCard.appendChild(ctx.debateSetup);
  // ── attachment tray (#1617) ────────────────────────────────────────────────────────────────
  // ONE tray for the page, in the dock directly above whichever composer face is showing (the
  // question card before the session, the follow-up card after) — the dock is a column, and only
  // one face is ever visible, so the chip always sits on top of the box being typed in without
  // anything having to move it. One tray also means one attachment: the round carries it whether
  // it was attached before the first question or before a follow-up.
  //
  // Three rows, each hidden until it has something to say: the CHIP (thumbnail, name, size, ×),
  // the NOTE (which columns this round will leave out, because their site has no upload path) and
  // the ERROR (why a file was refused).
  const attachBox = el('div', 'cmp-attach');
  attachBox.id = 'cmp-attach';
  attachBox.hidden = true;
  // One row of chips — the tray holds up to ATTACH_MAX_FILES of them plus whatever is still being
  // read. Built per render (makeChip) so a chip can never outlive the file it stood for.
  const attachChips = el('div', 'cmp-attach-chips');
  attachChips.id = 'cmp-attach-chips';
  attachChips.hidden = true;
  attachBox.appendChild(attachChips);
  // Why the send is off with files and no words (#1749 ②): a round needs a question — the images
  // alone are not sent (no default prompt is made up for them).
  const attachNeedText = el('p', 'cmp-attach-note', t('attach_need_text'));
  attachNeedText.id = 'cmp-attach-need-text';
  attachNeedText.hidden = true;
  attachBox.appendChild(attachNeedText);
  const attachNote = el('p', 'cmp-attach-note');
  attachNote.id = 'cmp-attach-note';
  attachNote.hidden = true;
  attachBox.appendChild(attachNote);
  const attachErr = el('p', 'cmp-attach-err');
  attachErr.id = 'cmp-attach-err';
  attachErr.hidden = true;
  attachErr.setAttribute('role', 'alert');
  attachBox.appendChild(attachErr);
  // The picker behind every 📎. `accept` is a hint to the OS dialog, never the check — a user can
  // always pick "all files", so attachmentError() decides either way.
  // The link row (#1651): the offer, the receipt and its refusal share one box, because they are
  // one conversation with the user and only one of them is ever true at a time.
  const linkBox = el('div', 'cmp-link');
  linkBox.id = 'cmp-link';
  linkBox.hidden = true;
  const linkLine = el('p', 'cmp-link-line');
  linkLine.id = 'cmp-link-line';
  linkBox.appendChild(linkLine);
  const linkNote = el('p', 'cmp-link-note');
  linkNote.id = 'cmp-link-note';
  linkNote.hidden = true;
  linkBox.appendChild(linkNote);
  attachBox.appendChild(linkBox);
  const attachInput = el('input');
  attachInput.type = 'file';
  attachInput.id = 'cmp-attach-input';
  attachInput.accept = ATTACH_ACCEPT;
  attachInput.multiple = true; // #1634 — the OS dialog offers several at once
  attachInput.hidden = true;
  attachBox.appendChild(attachInput);
  /**
   * The attach (paperclip) button of a composer row — the only way in that a keyboard reaches (drag needs a mouse, paste
   * needs a clipboard image). `id` in full rather than a suffix: FOLLOWUP_ID_BOTTOM is the empty
   * string, so a shared stem would give the two rows the SAME id.
   */
  function makeAttachBtn(id) {
    const b = el('button', 'cmp-btn cmp-attach-btn');
    b.appendChild(ctx.attachIcon());
    b.id = id;
    b.type = 'button';
    b.title = `${t('attach')} — ${t('attach_limit', ATTACH_FORMATS_LABEL, formatBytes(ATTACH_MAX_TOTAL_BYTES), ATTACH_MAX_FILES)}`;
    b.setAttribute('aria-label', t('attach'));
    b.addEventListener('click', () => { if (!attachLocked()) attachInput.click(); });
    return b;
  }
  const qAttachBtn = makeAttachBtn('cmp-attach-btn');
  qRow.insertBefore(qAttachBtn, sendBtn);
  Object.assign(ctx, { attachBox, attachChips, attachNote, attachErr, attachInput, qAttachBtn, linkBox, linkLine, linkNote });

  /**
   * No attaching, replacing or removing while the round that carries it is on the wire — the bytes
   * are already in the SW's hands. Quota does NOT lock it: drafting stays possible when the counter
   * is at zero, exactly as the text does (updateControls).
   */
  function attachLocked() {
    // The debate tab before its session takes files like the cross-check (#1961 — plan §17.4): they
    // ride the opening only. Once a debate exists (started, or reopened from the history) nothing
    // more is taken — none of its later rounds would carry it.
    return state.sending || state.disabled || ctx.debateActive();
  }
  /** The debate tab before its session: the opening is being set up (the link offer and 원본 제외 are not this room's; the tray is — #1961). */
  function debateTab() {
    return !state.sessionStarted && ctx.debateChosen();
  }
  /**
   * ONE ORDERED LIST, and the order is the order the user CHOSE (#1634 1R #3).
   *
   * 🔴 The first plural version kept two lists — pending reads and finished files — and pushed to
   * the second as each read landed. That made the wire order the COMPLETION order: drop
   * [first.png, second.png], let the second finish first, and 「compare these two photos」 gets them
   * the wrong way round. It also meant two places to ask "what is in the tray".
   *
   * So one list, in selection order, and a read fills its slot IN PLACE. `reading` is a field, not
   * a separate collection: the item's presence answers「is this read still wanted」(removing it
   * cancels the read) and its position answers「which photo is this」.
   */
  function attachBusy() {
    return state.attachItems.some((i) => i.reading);
  }
  /** The files that are ready to ride a round, in the order they were chosen. */
  function readyAttachments() {
    return state.attachItems.filter((i) => !i.reading);
  }
  /**
   * The columns this round would go to right now — the question composer's before the session, the
   * follow-up's after; on the debate tab the opening's debaters (#1961 — the moderator gets no file).
   */
  function roundTargetsNow() {
    if (state.sessionStarted) return followupPlan().targets;
    return debateTab() ? ctx.debateOpeningTargets() : currentTargets();
  }
  /**
   * The tray's file types, without repeats (#1944) — every item's, a read still running included
   * (its type is known from the moment it was chosen), so the "left out" line is right at once.
   */
  function trayTypes() {
    return [...new Set(state.attachItems.map((a) => a.type).filter(Boolean))];
  }
  /** The targets a round with files can actually reach (the rest are refused by the SW, undebited). */
  function attachableTargets(targets) {
    return state.attachItems.length ? targetsTakingFiles(targets, (id) => state.columns.get(id), trayTypes()) : targets;
  }
  /** Whether this provider takes every file in the tray — port.js asks it per column at CONSUME_OK. */
  function providerTakesTray(provider) {
    return providerTakesFiles(provider, trayTypes());
  }
  /** The refusal line's argument: the accepted formats for a type refusal, the size cap otherwise. */
  function attachErrorArg(error) {
    return error === ATTACH_ERR_TYPE ? ATTACH_FORMATS_LABEL : formatBytes(ATTACH_MAX_BYTES);
  }
  function setAttachError(key, arg) {
    state.attachError = key ? { key, arg } : null;
    // 🔴 updateControls(), not renderAttachment(): a refusal usually ENDS a read, and the send is
    // gated on reads in flight. Drawing only would leave the composer dead after a failed read.
    updateControls();
  }
  /** Raw bytes the round is holding — what the SW's TOTAL cap is about (#1634). */
  function attachedBytes() {
    return readyAttachments().reduce((n, a) => n + a.bytes, 0);
  }
  /**
   * `URL.createObjectURL` hands out a reference the document holds until it is revoked, so
   * dropping twenty images in a row would pin all twenty — the thumbnail is the only reason the
   * URL exists, and it dies with the image it showed.
   */
  function revokePreview(att) {
    if (att && att.preview && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(att.preview); } catch { /* already gone */ }
    }
  }
  /**
   * Forget everything. Through updateControls(), because whether there are files decides whether
   * the round can go out.
   *
   * 🔴 EMPTYING THE LIST IS WHAT CANCELS THE READS IN FLIGHT. There is no separate generation
   * counter: a read is still wanted exactly while its item is on the list, so one list answers
   * both「what is the composer waiting for」and「is this result still ours」. Two mechanisms for
   * one question is how the singular version grew three defects (1.33.0 verify).
   */
  function clearAttachment() {
    for (const a of state.attachItems) revokePreview(a);
    state.attachItems = [];
    attachInput.value = '';
    updateControls();
  }
  /** Drop ONE chip (its ×) — cancelling its read if it has not landed. The others are untouched. */
  function removeAttachment(id) {
    const at = state.attachItems.findIndex((a) => a.id === id);
    if (at < 0) return;
    revokePreview(state.attachItems[at]);
    state.attachItems.splice(at, 1);
    // The picker remembers the last selection, so choosing the SAME file again would fire no
    // `change` and the user would think the click did nothing (1R follow-up).
    attachInput.value = '';
    updateControls();
  }
  /**
   * The round was accepted: its files went with it (CONSUME_OK), so the next one starts empty. A
   * refused round keeps them.
   *
   * 🔴 AND ITS REFUSAL LINE ENDS HERE (2R blocker). Making a successful read stop clearing the
   * batch's refusal was right — one file landing says nothing about the five that were dropped —
   * but it left the line with no end at all: 「한 번에 최대 5장」 stayed on screen after the round
   * had gone out, over an empty tray, with nothing left to explain. The notice is ABOUT the round
   * that just left; when that round is accepted, its subject is gone.
   */
  function consumeAttachment() {
    if (!state.attachItems.length && !state.attachError) return;
    state.attachError = null;
    clearAttachment();
  }
  /**
   * Read one file takeFiles() has already found attachable, into the slot it reserved. The bytes
   * are read HERE, not at send: a 10 MB image takes a moment to encode, and the moment belongs to
   * the click that chose it rather than to the send.
   */
  async function attachFile(ok, id) {
    const slot = () => state.attachItems.find((a) => a.id === id);
    let next;
    try {
      next = await readAttachment(ok);
    } catch {
      if (!slot()) return;                    // cancelled (× / 새 대화 / CONSUME_OK) — its result is nobody's
      removeAttachment(id);
      setAttachError(`attach_err_${ATTACH_ERR_READ}`, null);
      return;
    }
    if (!slot()) return;
    // 「What was it REALLY」 (#1647): room was reserved by `File.size` before the read
    // (reserveAttachments); this checks the bytes that actually came back, for a file whose
    // content turned out larger than its size said. Not a second 「is there room」.
    if (attachedBytes() + next.bytes > ATTACH_MAX_TOTAL_BYTES) {
      removeAttachment(id);
      setAttachError('attach_err_total', formatBytes(ATTACH_MAX_TOTAL_BYTES));
      return;
    }
    const item = slot();
    // `imageId` (2026-09-26): the image's id from the moment it is ATTACHED, and its preview is
    // started now — so it is ready long before the round's history write, the only moment it can
    // reach the disk (image-store `ready`).
    // A document has neither (#1944): no picture to keep, and its chip is an icon, not a thumbnail.
    const image = isImageType(next.type);
    const imageId = image ? ctx.newSessionId() : null;
    if (image) imageStore.add(imageId, ok);
    Object.assign(item, next, { reading: false, preview: '', imageId });   // fills ITS slot — the order is the user's
    if (image && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try { item.preview = URL.createObjectURL(ok); } catch { item.preview = ''; }
    }
    // 🔴 The batch's refusal is NOT cleared here (1R #1). One file landing says nothing about the
    // five that were dropped for being over the count, and wiping that line let a round go out
    // short of images with no explanation. Only a NEW attempt (takeFiles) or a × clears it.
    updateControls();
    noteActivity();
  }
  /**
   * The files of a drop / a paste / the picker. Nothing here consumes a transfer that carried no
   * file: a pasted sentence must still reach the textarea (pickAttachableAll answers an empty
   * `usable` and no error for it), and only a transfer that HELD files can report "not an image".
   * @returns {boolean} true when the transfer was taken as an attachment attempt (the caller then
   *   stops the event), false when it was not about files at all.
   */
  function takeFiles(files) {
    const { usable, error } = pickAttachableAll(files);
    if (!usable.length && !error) return false;
    state.attachError = null;   // a NEW attempt: the previous refusal is answered by this one
    if (error && !usable.length) { setAttachError(`attach_err_${error}`, attachErrorArg(error)); return true; }
    // Slots are reserved NOW, in the order the user chose, and each read fills its own — and only
    // for files the count AND the total have room for, by `File.size`, before a byte is read (#1647).
    const { take, error: roomError } = reserveAttachments(state.attachItems, usable, ATTACH_MAX_FILES, ATTACH_MAX_TOTAL_BYTES);
    for (const f of take) {
      const id = ++state.attachSeq;
      state.attachItems.push({ id, name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : 'file', type: attachTypeOf(f), size: f.size, reading: true });
      attachFile(f, id);
    }
    updateControls();
    if (roomError) setAttachError(`attach_err_${roomError}`, roomError === ATTACH_ERR_COUNT ? ATTACH_MAX_FILES : formatBytes(ATTACH_MAX_TOTAL_BYTES));
    else if (error) setAttachError(`attach_err_${error}`, attachErrorArg(error));
    return true;
  }
  /**
   * The chips (one per file, plus one per read still running), the "left out" note and the
   * refusal line. Rebuilt from state each time — cheap at five, and there is then no way for a
   * chip to outlive the file it stood for.
   */
  function renderAttachment() {
    clear(attachChips);
    for (const a of state.attachItems) attachChips.appendChild(makeChip(a, a.reading));
    const any = state.attachItems.length > 0;
    // The debate tab shows the tray like the cross-check (#1961): its opening carries it. Once a
    // debate exists (running, or opened from the history) the tray is KEPT and hidden: none of its
    // rounds takes a file, and what the user left there waits for the next conversation
    // (resetSession keeps it — a file the user put in the tray never goes away unseen).
    const trayShown = !ctx.debateActive();
    attachChips.hidden = !any || !trayShown;
    // Which columns this round would leave behind — computed from the targets as they stand, so
    // unticking a column in the follow-up boxes makes the line go away by itself.
    const left = any ? unsupportedProviders(roundTargetsNow(), (id) => state.columns.get(id), trayTypes()) : [];
    const none = any && roundTargetsNow().length > 0 && attachableTargets(roundTargetsNow()).length === 0;
    attachNote.hidden = !left.length || !trayShown;
    attachNote.classList.toggle('is-blocking', none); // outside the branch: a note that stops being blocking must lose the class even as it hides
    if (left.length) {
      attachNote.textContent = none
        ? t('attach_unsupported_none')
        : t('attach_unsupported', left.map((p) => PROVIDER_META[p].label).join(' · '));
    }
    syncAttachNeedText();
    attachErr.hidden = !state.attachError || !trayShown;
    if (state.attachError) attachErr.textContent = state.attachError.arg == null ? t(state.attachError.key) : t(state.attachError.key, state.attachError.arg);
    renderLink();
    attachBox.hidden = attachChips.hidden && attachNote.hidden && attachErr.hidden && linkBox.hidden;
    for (const b of [qAttachBtn, ...composers.map((c) => c.attachBtn)]) {
      if (!b) continue;
      // Full is not the same as locked: the 📎 goes dim at five so the limit is visible before a
      // sixth file is chosen, rather than after.
      b.disabled = attachLocked() || state.attachItems.length >= ATTACH_MAX_FILES;
      b.classList.toggle('is-on', any);
    }
  }
  /** The 「질문을 입력해 주세요」 line: files in the tray, nothing typed in the composer face that is showing. */
  function syncAttachNeedText() {
    const draft = state.sessionStarted ? String(followup.input.value || '').trim() : currentQuestion();
    attachNeedText.hidden = !state.attachItems.length || draft.length > 0 || ctx.debateActive();
  }
  /**
   * The link row (#1651): at most one of offer / reading / receipt / refusal, because at most one
   * of them is ever true.
   *
   * 🔴 The consent line is part of the RECEIPT, not a separate dialog — it sits under the chip
   * from the moment the conversation is read until the round goes out, so the sentence "this
   * conversation is passed to the other AIs as well" is on screen while the user decides to send.
   * A modal they clicked through three screens ago is not consent at the moment it matters.
   */
  function renderLink() {
    clear(linkLine);
    linkNote.hidden = true;
    linkBox.classList.toggle('is-error', !!state.linkError);
    if (state.linkError) {
      linkLine.textContent = state.linkError.arg == null ? t(state.linkError.key) : t(state.linkError.key, state.linkError.arg);
      linkLine.appendChild(makeLinkX('link_remove', () => { state.linkError = null; renderAttachment(); }));
      linkBox.hidden = false;
      return;
    }
    if (state.linkReading) {
      linkLine.textContent = t('link_reading');
      // 🔴 A read must be cancellable (Codex 3/3 1R blocker 5): a lost port used to leave 「불러오는
      // 중…」 on screen with no × and no way back — and the send is disabled while it shows.
      linkLine.appendChild(makeLinkX('link_remove', clearLink));
      linkBox.hidden = false;
      return;
    }
    if (state.link) {
      const { key, args } = linkChipText(state.link);
      linkLine.textContent = t(key, ...args);
      linkLine.appendChild(makeLinkX('link_remove', clearLink));
      // 🔴 The consent sentence, and — when we changed a setting for them — what we changed.
      const consent = t(state.link.kind === 'share' ? 'link_consent_share' : 'link_consent');
      linkNote.textContent = state.linkHistoryForced ? `${consent} ${t('link_history_on', providerLabel(state.link.provider))}` : consent;
      linkNote.hidden = false;
      linkBox.hidden = false;
      return;
    }
    if (state.linkOffer) {
      linkLine.textContent = state.linkOffer.kind === 'share' ? t('link_found_share') : t('link_found', PROVIDER_META[state.linkOffer.provider].label);
      const use = el('button', 'cmp-btn cmp-link-use', t('link_use'));
      use.type = 'button';
      use.addEventListener('click', acceptLink);
      linkLine.appendChild(use);
      linkLine.appendChild(makeLinkX('link_remove', () => { state.linkOffer = null; renderAttachment(); }));
      linkBox.hidden = false;
      return;
    }
    linkBox.hidden = true;
  }

  function makeLinkX(titleKey, onClick) {
    const x = el('button', 'cmp-link-x', '×');
    x.type = 'button';
    x.title = t(titleKey);
    x.setAttribute('aria-label', t(titleKey));
    x.addEventListener('click', onClick);
    return x;
  }

  /** Everything the link left behind, gone. Used by the ×, by a new conversation and by CONSUME_OK. */
  function clearLink() {
    // 🔴 THE SETTING GOES BACK WITH THE LINK (Codex 3/3 1R blocker 1). The toggle was turned off
    // FOR this link; if the link is cancelled, fails or is spent, leaving it off would hand the
    // user a session that keeps their chats when they had chosen the opposite — a privacy setting
    // they never changed, changed on their behalf and not changed back.
    // #1985: only the LINK's provider goes back — a service the user changed while the link was held
    // keeps their newer choice (Codex stage 3 1R blocker: restoring the whole map undid it).
    if (state.linkHistoryForced && state.linkPrevSave) {
      const p = state.linkPrevSave.provider;
      state.saveBy = normalizeSaveBy({ ...state.saveBy, [p]: keptFor(state.linkPrevSave.saveBy, p) }, false);
      state.saveTouched = state.linkPrevSave.touched;
      syncSaveHistory();
    }
    state.linkPrevSave = null;
    state.linkOffer = null;
    state.link = null;
    state.linkReading = false;
    state.linkReadingKind = null;
    state.linkReadingProvider = null;
    state.linkError = null;
    state.linkHistoryForced = false;
    renderAttachment();
  }

  /**
   * The user accepted the offer: the link leaves the composer (it is an instruction to the page,
   * not part of the question) and the worker is asked to read it.
   *
   * 🔴 CONTINUING NEEDS THE CHAT KEPT. The worker refuses a link round on an incognito session —
   * appending to a conversation in the user's history is the opposite of what that toggle says, and
   * letting it through would start a NEW conversation while the chip claims the old one is being
   * continued. So the toggle is turned off here, and the chip SAYS SO (link_history_on): a setting
   * changed silently is a setting the user will be surprised by later.
   */
  function acceptLink() {
    if (!state.linkOffer || state.linkReading) return;
    // 🔴 THE OFFSETS ARE RE-FOUND, NEVER REUSED (Codex 3/3 1R blocker 2). The offer was made when
    // the text was something else; typing in front of the link moves it, and cutting at the old
    // `start/end` deleted the question and left a piece of the URL. The offer says WHICH link the
    // user agreed to — where it is now is a question only the current text can answer.
    const offer = findLink(qInput.value);
    if (!offer || offer.url !== state.linkOffer.url) { state.linkOffer = offer; renderAttachment(); return; }
    qInput.value = textWithoutLink(qInput.value, offer);
    state.linkOffer = null;
    state.linkError = null;
    state.linkReading = true;
    state.linkReadingKind = offer.kind; // what is being read (the incognito toggle asks, #1784 U4)
    state.linkReadingProvider = offer.kind === 'share' ? null : offer.provider;
    // A share page is nobody's conversation in the user's history — nothing is appended to it, so
    // 「시크릿 대화」 stays as the user set it (the SW skips LINK_NEEDS_HISTORY for a share, #1784 U4).
    // #1985: only the LINK's provider must be kept (the other columns get the transcript); the
    // other providers keep what the user chose, and the whole map comes back with clearLink.
    if (offer.kind !== 'share' && !keptFor(state.saveBy, offer.provider)) {
      state.linkPrevSave = { saveBy: state.saveBy, touched: state.saveTouched, provider: offer.provider };
      state.saveBy = normalizeSaveBy({ ...state.saveBy, [offer.provider]: true }, false);
      state.saveTouched = true;
      state.linkHistoryForced = true;
      syncSaveHistory();
    }
    renderAttachment();
    updateControls();
    ctx.sendReadLink(offer.url);
  }

  /** A link in the composer's text → the offer chip, while a first round is still ahead. */
  function offerLinkFrom(text) {
    if (!mayOfferLink(state) || debateTab()) return; // a debate cannot continue a conversation link
    const found = findLink(text);
    if (!found) { if (state.linkOffer) { state.linkOffer = null; renderAttachment(); } return; }
    if (state.linkOffer && state.linkOffer.url === found.url) return;
    state.linkOffer = found;
    renderAttachment();
  }
  Object.assign(ctx, { clearLink, renderLink });

  /** One chip: thumbnail, name, size (or 「읽는 중…」), ×. */
  /** 「PDF」 — a document chip's format badge, from its name's extension (upper-cased). */
  function docLabel(att) {
    const dot = att.name.lastIndexOf('.');
    return dot >= 0 && dot < att.name.length - 1 ? att.name.slice(dot + 1).toUpperCase() : '📄';
  }
  function makeChip(att, reading) {
    const chip = el('div', 'cmp-attach-chip');
    chip.classList.toggle('is-reading', reading);
    const thumb = el('img', 'cmp-attach-thumb');
    thumb.setAttribute('alt', '');
    thumb.hidden = reading || !att.preview;
    if (!reading && att.preview) thumb.src = att.preview;
    chip.appendChild(thumb);
    // A document (#1944): its format where an image shows its picture — known from the pick, so a
    // chip still reading already says what it is.
    if (att.type && !isImageType(att.type)) chip.appendChild(el('span', 'cmp-attach-doc', docLabel(att)));
    const name = el('span', 'cmp-attach-name', att.name);
    name.title = att.name;
    chip.appendChild(name);
    chip.appendChild(el('span', 'cmp-attach-size', reading ? t('attach_reading') : formatBytes(att.bytes)));
    const x = el('button', 'cmp-attach-x', '×');
    x.type = 'button';
    x.title = t('attach_remove');
    x.setAttribute('aria-label', t('attach_remove'));
    x.disabled = attachLocked();
    x.addEventListener('click', () => {
      if (attachLocked()) return;
      state.attachError = null; // the × means "not this one" — the refusal line goes with it
      removeAttachment(att.id);
    });
    chip.appendChild(x);
    return chip;
  }
  /**
   * Did `round` go out with images? Read from the MARKERS the turns already keep (and, for the
   * first round, the question bubble's) — no extra bookkeeping, and it survives a reload for free.
   */
  function roundHadImage(col, round) {
    if (Number.isFinite(round) && round === state.firstRound) return !!state.questionImg;
    return col.turns.some((tn) => tn.role === 'user' && tn.round === round && tn.img);
  }
  /** The column says why its retry is held back, in its own action hint — no notice, no spend. */
  function showRetryNeedsImage(col) {
    if (!col.actionHint) return;
    col.actionHint.textContent = t('retry_needs_image');
    col.actionHint.hidden = false;
  }
  Object.assign(ctx, { clearAttachment, consumeAttachment, attachableTargets, renderAttachment, takeFiles, attachLocked, attachMark, roundHadImage, showRetryNeedsImage, removeAttachment, providerTakesFiles: providerTakesTray });

  // Empty state (chathub batch 1, C1): a page opened without `?q` — the web shell's plain entry —
  // showed one placeholder line and nothing else. Directly above the composer, inside the dock
  // (2026-09-21 user decision — it used to sit centred above the columns), centred: one line saying
  // what the page does (with the free limit once the status knows it — never a hardcoded number)
  // and EXAMPLE_CHIP_COUNT example prompts that fill the composer. Gone from the first accepted
  // send (commitPrompt; a loaded session commits the same way) and back with an empty composer
  // after 「새 대화」 (releasePrompt — Codex 8R #2). Appended to the dock below (its first child).
  const examples = el('div', 'cmp-examples');
  examples.id = 'cmp-examples';
  examples.hidden = q.length > 0;
  const examplesIntro = el('p', 'cmp-examples-intro', t('examples_intro'));
  examples.appendChild(examplesIntro);
  const exampleChips = el('div', 'cmp-examples-chips');
  examples.appendChild(exampleChips);
  Object.assign(ctx, { qCard, qCopyBtn, qInput, qRow, controls, excludeLabel, excludeInput, incognitoLabel, incognitoInput, incognitoGlyph, qHint, sendBtn, examples, examplesIntro, exampleChips });
  /**
   * The language's server pool as usable items, or null when there is none / too few: each item
   * a plain object with a non-empty string `q` (cut to EXAMPLE_Q_MAX) and a string `tag` ('' when
   * absent). Never text from anywhere but `q` — rendered through textContent only. `debating` =
   * the debate tab's topic pool (`examples.debate`), else the cross-check's questions.
   */
  function examplePool(debating = false) {
    const ex = state.status && state.status.examples;
    const pools = ex && typeof ex === 'object' ? (debating ? ex.debate : ex) : null;
    const list = pools && typeof pools === 'object' && Array.isArray(pools[lang]) ? pools[lang] : null;
    if (!list) return null;
    const items = [];
    for (const it of list) {
      if (!it || typeof it !== 'object' || typeof it.q !== 'string') continue;
      const q = it.q.trim().slice(0, EXAMPLE_Q_MAX);
      if (!q) continue;
      items.push({ q, tag: typeof it.tag === 'string' ? it.tag : '' });
    }
    return items.length >= EXAMPLE_CHIP_COUNT ? items : null;
  }
  /**
   * EXAMPLE_CHIP_COUNT items from the pool: a Fisher–Yates shuffle (the injected `random`), then
   * a greedy pass that takes the first item of each still-unseen tag, filled from the rest in
   * shuffled order — as many distinct tags as the pool allows, a different trio each time.
   * `avoid` = the questions on screen now (「다른 질문」): every pick comes from the others first,
   * and one of those only fills in when the pool has fewer than EXAMPLE_CHIP_COUNT others.
   */
  function pickExamples(pool, avoid = []) {
    const shuffled = (list) => {
      const arr = list.slice();
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };
    const fresh = shuffled(pool.filter((it) => !avoid.includes(it.q)));
    const picked = [];
    const seen = new Set();
    for (const it of fresh) { if (picked.length >= EXAMPLE_CHIP_COUNT) break; if (!seen.has(it.tag)) { seen.add(it.tag); picked.push(it); } }
    for (const it of fresh) { if (picked.length >= EXAMPLE_CHIP_COUNT) break; if (!picked.includes(it)) picked.push(it); }
    for (const it of shuffled(pool.filter((x) => avoid.includes(x.q)))) { if (picked.length >= EXAMPLE_CHIP_COUNT) break; picked.push(it); }
    return picked;
  }
  // The built-in chips (no usable server pool) — the cross-check's questions and the debate tab's topics.
  const EXAMPLE_CHIP_KEYS = ['example_chip_1', 'example_chip_2', 'example_chip_3'];
  const DEBATE_EXAMPLE_KEYS = ['debate_example_1', 'debate_example_2', 'debate_example_3'];
  /**
   * (Re)draws the chips: the server pick when the status carries a usable pool for this tab and
   * language, else the built-in three. `avoid` (the 「다른 질문」 button) = the questions to leave
   * out this time — the set on screen.
   */
  function renderExampleChips(avoid = []) {
    // Keyboard focus inside the chips survives ANY redraw (the button, a status re-read — Codex 2R #1):
    // back on 「다른 질문」 when it was there, else on the first chip.
    const active = doc.activeElement;
    const focusWas = active && exampleChips.contains(active) ? (active.id === 'cmp-example-more' ? 'more' : 'chip') : null;
    clear(exampleChips);
    // The debate tab offers topics, not questions: its own pool (examples.debate), else its built-in three.
    const debating = debateTab();
    const pool = examplePool(debating);
    const items = pool ? pickExamples(pool, avoid) : (debating ? DEBATE_EXAMPLE_KEYS : EXAMPLE_CHIP_KEYS).slice(0, EXAMPLE_CHIP_COUNT).map((key) => ({ q: t(key), tag: '' }));
    for (const it of items) {
      const chip = el('button', 'cmp-chip cmp-example-chip');
      chip.type = 'button';
      chip.title = it.q; // the whole question (the label may clamp to two lines)
      if (it.tag) chip.setAttribute('data-tag', it.tag);
      chip.appendChild(el('span', 'cmp-example-chip-text', it.q));
      chip.addEventListener('click', () => {
        // Which examples get picked (and, via send / debate_start `code`, sent): our text's hash only.
        const code = exampleCode(it.q);
        const kind = debating ? 'debate' : 'compare';
        state.exampleClick = { q: it.q, code, kind };
        track('example_click', { kind, code, src: pool ? 'pool' : 'builtin', tag: it.tag || '' });
        qInput.value = it.q;
        autoGrow(qInput);
        updateControls();
        focusQuietly(qInput);
      });
      exampleChips.appendChild(chip);
    }
    // 「↻ 다른 질문」: a new set from the pool — only when there is one to show (more than one set's worth).
    if (pool && pool.length > EXAMPLE_CHIP_COUNT) {
      const more = el('button', 'cmp-chip cmp-example-more');
      more.type = 'button';
      more.id = 'cmp-example-more';
      more.title = t(debating ? 'examples_more_debate' : 'examples_more');
      more.appendChild(el('span', 'cmp-example-more-glyph', '↻'));
      more.appendChild(el('span', 'cmp-example-more-text', t(debating ? 'examples_more_debate' : 'examples_more')));
      more.addEventListener('click', () => {
        track('example_more', { kind: debating ? 'debate' : 'compare' });
        renderExampleChips(items.map((it) => it.q));
      });
      exampleChips.appendChild(more);
    }
    if (focusWas) {
      const target = (focusWas === 'more' && doc.getElementById('cmp-example-more')) || exampleChips.querySelector('.cmp-example-chip');
      if (target) focusQuietly(target);
    }
  }
  renderExampleChips(); // built-in until the status answers (readStatus re-draws from the pool)
  /**
   * The intro line names the free daily limit when the status carries one; Pro / uncounted → no
   * number. During the beta (status.betaReset — the count can be cleared at will) it must not
   * promise 「무료 하루 N회」: the beta line instead.
   */
  function renderExamplesIntro() {
    if (debateTab()) { examplesIntro.textContent = t('debate_intro'); return; }
    if (betaReset()) { examplesIntro.textContent = t('examples_intro_beta'); return; }
    const quota = state.status && state.status.quota;
    const limit = quota && !quota.pro && quota.limit != null ? Number(quota.limit) : null;
    examplesIntro.textContent = limit != null && Number.isFinite(limit) ? t('examples_intro_limit', limit) : t('examples_intro');
  }
  /** The question as it would be sent right now ('' = send disabled). */
  const currentQuestion = () => String(qInput.value || '').trim();
  ctx.currentQuestion = currentQuestion;
  /**
   * First CONSUME_OK (and a history load): the session is committed — the question composer
   * leaves the dock (the follow-up composer shows through updateControls), the empty state goes,
   * and the question is what the columns show (renderQuestionBubbles, once the columns hold their
   * turns). `is-committed` on the dock is the CSS hook for the follow-up face. The layout switch
   * (hero → chat, see the header): the dock leaves the top for its place between the columns and
   * the footer, and the root drops `is-hero` (the columns grow back to the shell).
   */
  function commitPrompt(text) {
    state.question = text;
    state.exampleClick = null; // accepted (or a loaded session): a later send is not that chip's
    qInput.hidden = true;
    qHint.hidden = true;
    dock.classList.add('is-committed');
    examples.hidden = true;
    root.classList.remove(HERO_CLASS);
    root.insertBefore(dock, footer); // after the columns; the footer stays last
  }
  /** New chat: an empty question composer again (the inverse of commitPrompt); the bubbles went with the columns (resetColumn). */
  function releasePrompt() {
    qInput.value = '';
    state.exampleClick = null;
    qInput.hidden = false;
    qHint.hidden = false;
    qCopyBtn.hidden = true;
    qCard.appendChild(qCopyBtn); // back to its parking place (the bubble that held it went with the column)
    dock.classList.remove('is-committed');
    root.classList.add(HERO_CLASS);
    root.insertBefore(dock, columnsBox); // hero again: the composer above the collapsed columns
    autoGrow(qInput);
    examples.hidden = false; // an empty composer again: the intro + chips come back (8R #2)
    renderExampleChips(); // …re-picked: a new trio for the new conversation
  }
  /**
   * The question as a right-aligned bubble at the top of every column that received it — the
   * columns whose thread STARTS with an answer (the first-round request is the question, never a
   * user turn: the same rule roundQuestion / retryPair apply). 🔴 Display only: no turn is pushed,
   * nothing is stored — the history entry keeps `question` + the columns' turns exactly as before,
   * and a reload draws the bubble from `entry.question` through the same function. The 「질문 복사」
   * button rides in the SOURCE column's bubble (one button, one id) — no source, no button.
   */
  function renderQuestionBubbles() {
    for (const col of state.columns.values()) {
      if (col.qBubble) { col.qBubble.remove(); col.qBubble = null; }
      if (!col.participated || !col.turns.length || col.turns[0].role !== 'assistant') continue;
      // Its own classes (not cmp-turn / cmp-turn-user): everything that counts turns in the DOM
      // — the guards, the markdown export's readers — must keep seeing exactly the stored turns.
      const block = el('div', 'cmp-q-block');
      const qNode = el('div', 'cmp-turn-q', state.question);
      // The first round has no user TURN — its question is this bubble — so its marker lives here.
      if (state.questionImg) qNode.appendChild(attachMark(state.questionImg));
      block.appendChild(qNode);
      if (col.provider === src) { qCopyBtn.hidden = false; block.appendChild(qCopyBtn); }
      // 「공유」 from the first question (#1784 U3c): its round is the entry's firstRound.
      if (Number.isFinite(state.firstRound)) { const first = state.firstRound; block.appendChild(ctx.shareTurnButton(() => ({ round: first }))); }
      col.qBubble = block;
      col.body.insertBefore(block, col.body.firstChild);
    }
  }

  /**
   * Follow-up composer: textarea (auto-grow, Enter = send, Shift+Enter = newline) + a segmented
   * routing control built from native CHECKBOXES (item 2: any subset of the columns; focus / a11y
   * come from the browser) plus a 「전체」 select-all chip.
   * A FACTORY because the page mounts it twice over one model — under the frozen question (the
   * thread continuation, where the eye already is) and at the bottom (sticky, always in view):
   *   - the draft is mirrored between the textareas on every input;
   *   - the checkboxes of each instance carry their own `name`, and a change in either updates
   *     `state.followupTargets`, after which updateControls() repaints both;
   *   - sendFollowup() reads the instance that fired; every instance is cleared on send and every
   *     instance gets the draft back on CONSUME_FAIL;
   *   - enabled / disabled / hidden are applied to all instances alike.
   * `idSuffix` keeps the ids stable (the flow guard drives them by id).
   * `compact`: the textarea row only — the routing boxes stay in the DOM (the same group logic)
   * but their row is hidden. The caption next to the send button lists the shared targets either
   * way (updateControls; the C4 preset highlights it).
   * Since the chat layout there is ONE instance (the dock); the factory and the mirror logic are
   * kept as they were — `composers` simply has one member.
   */
  const composers = [];
  ctx.composers = composers;
  function makeFollowupComposer(idSuffix, className, compact = false) {
    const section = el('section', className);
    section.id = `cmp-followup${idSuffix}`;
    section.hidden = true;
    const row = el('div', 'cmp-composer-row');
    const input = el('textarea', 'cmp-textarea');
    input.id = `cmp-followup-input${idSuffix}`;
    input.placeholder = t('followup_placeholder');
    input.setAttribute('aria-label', t('followup_placeholder'));
    input.setAttribute('rows', '1');
    row.appendChild(input);
    const caption = el('span', 'cmp-composer-target');
    caption.id = `cmp-followup-caption${idSuffix}`;
    caption.title = t('followup_target_label');
    row.appendChild(caption);
    // The same 📎 as the question row: a follow-up carries a file the same way a first question
    // does (the SW takes `attachments` on FOLLOWUP too), and the tray it fills is the shared one.
    const attachBtn = makeAttachBtn(`cmp-followup-attach${idSuffix}`);
    row.appendChild(attachBtn);
    const btn = el('button', 'cmp-btn cmp-btn-primary', t('followup_send'));
    btn.id = `cmp-followup-send${idSuffix}`;
    btn.type = 'button';
    row.appendChild(btn);
    section.appendChild(row);
    const meta = el('div', 'cmp-composer-meta');
    meta.hidden = compact;
    const targetLabel = el('span', 'cmp-composer-label', t('followup_target_label'));
    targetLabel.id = `cmp-followup-target-label${idSuffix}`;
    meta.appendChild(targetLabel);
    const select = el('div', 'cmp-seg');
    select.id = `cmp-followup-target${idSuffix}`;
    select.setAttribute('role', 'group');
    select.setAttribute('aria-labelledby', targetLabel.id);
    meta.appendChild(select);
    meta.appendChild(el('span', 'cmp-composer-hint', t('composer_hint')));
    section.appendChild(meta);
    const composer = { section, input, btn, select, caption, attachBtn, meta, radioName: select.id };
    composers.push(composer);
    return composer;
  }
  const columnsBox = el('div', 'cmp-columns');
  columnsBox.id = 'cmp-columns';
  root.appendChild(columnsBox);
  // A debate session draws into ONE timeline in the columns' place (`is-debate` on the root hides the grid).
  root.appendChild(ctx.debateTimeline);
  ctx.buildSummaryCards(); // #1976 stage 2: 「요약·비교」 results as full-width cards, right after the columns
  // 「＋ 열 추가」 (cmp-columns §1): the last cell of the grid before the session; gone at MAX_COLUMNS.
  const addColBtn = el('button', 'cmp-card cmp-add-col', t('col_add'));
  addColBtn.id = 'cmp-add-col';
  addColBtn.type = 'button';
  addColBtn.hidden = true;
  addColBtn.addEventListener('click', addColumnByUser);
  columnsBox.appendChild(addColBtn);
  // The column picker popover (one for the page, positioned under the column whose button opened
  // it): an ARIA listbox holding either the SERVICE list (the ▾ after the name: Claude / Gemini /
  // ChatGPT, pre-session) or the MODEL list (the [Auto ▾] face: Auto + the column's own provider's
  // catalog) — `state.pickerKind` says which; an option the page already shows is disabled.
  // Enter / Space / click choose, Esc closes, arrows move.
  const picker = el('div', 'cmp-col-picker-pop');
  const PICKING_CLASS = 'cmp-col-picking'; // on the column while its picker is open (the card's overflow is released)
  picker.id = 'cmp-col-picker';
  picker.hidden = true;
  picker.setAttribute('role', 'listbox');
  picker.setAttribute('aria-label', t('col_picker_title'));
  picker.tabIndex = -1;
  columnsBox.appendChild(picker); // parked in the grid (hidden); moved under the opening column while open
  Object.assign(ctx, { columnsBox, addColBtn, picker, PICKING_CLASS });
  // A click anywhere outside the open list (and its column's button) closes it — as the history panel.
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('click', (e) => {
      if (!ctx.pickerCol || !e || !e.target) return;
      const btn = ctx.pickerOpener; // the button that opened the list (service ▾ or the model face)
      const inside = (node) => { for (let n = node; n; n = n.parentNode) if (n === picker || n === btn) return true; return false; };
      if (!inside(e.target)) closePicker();
    });
  }
  picker.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); const opener = ctx.pickerOpener; closePicker(); if (opener) focusQuietly(opener); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const opts = [...picker.querySelectorAll('.cmp-col-picker-opt')].filter((o) => !o.disabled);
    if (!opts.length) return;
    const at = opts.indexOf(doc.activeElement);
    const next = e.key === 'ArrowDown' ? opts[(at + 1) % opts.length] : opts[(at - 1 + opts.length) % opts.length];
    focusQuietly(next);
  });

  // The dock (compare.css .cmp-dock): from the first accepted send, docked to the viewport bottom
  // so nothing can push the composer below the fold; BEFORE it (hero layout, see the header) it
  // sits above the columns — built there (`root.insertBefore(dock, columnsBox)` + `is-hero` on
  // the root) and moved by commitPrompt / releasePrompt, the only two layout switches. Two faces,
  // one shown at a time (updateControls): the question composer (qCard, before the session) and
  // the follow-up composer (its routing boxes visible — the meta row — plus the caption).
  const followup = makeFollowupComposer(FOLLOWUP_ID_BOTTOM, 'cmp-card cmp-composer cmp-composer-compact');
  const dock = el('div', 'cmp-dock');
  dock.id = 'cmp-dock';
  dock.appendChild(ctx.readinessBox); // #2418: what is ready / needs access — first, above the intro (readiness-strip.js)
  dock.appendChild(examples); // the empty-state intro + chips ride the dock, right above the composer
  dock.appendChild(attachBox); // between the chips and BOTH composer faces — only one shows, so it is always directly above the active one
  dock.appendChild(qCard);
  dock.appendChild(ctx.debateBar); // debate session only: pick chips · status · 멈춤/계속
  dock.appendChild(followup.section);
  root.insertBefore(dock, columnsBox);
  root.classList.add(HERO_CLASS);
  Object.assign(ctx, { followup, dock });
  ctx.buildRoundFooter(); // #1976: the next-step line, right above the follow-up composer

  const footer = el('footer', 'cmp-footer');
  footer.id = 'cmp-footer';
  // One line (two spans, a separator between): the notices are a footnote, not a paragraph —
  // every line here is taken from the columns.
  const footLine = el('p');
  // The residue line follows the toggle (syncSaveHistory): temporary-chat wording, or "kept in history".
  const footResidue = el('span', 'cmp-footer-residue', t('notice_residue'));
  footLine.appendChild(footResidue);
  // The charge line is the cross-check's rule; the debate's (one debate = one) waits for the limits
  // to be enforced again (plan §16.8), so the debate room does not show it (§18.4 ⑤).
  const footChargeSep = el('span', 'cmp-footer-sep', '·');
  const footCharge = el('span', null, t('notice_no_refund'));
  footLine.appendChild(footChargeSep);
  footLine.appendChild(footCharge);
  footer.appendChild(footLine);
  // Right end: a standing CWS review link, both tabs (review-nudge.js footerReviewLink).
  footer.appendChild(ctx.footerReviewLink(() => (ctx.debateMode() === MODE_DEBATE ? REVIEW_SOURCE_DEBATE : REVIEW_SOURCE_COMPARE)));
  root.appendChild(footer);
  Object.assign(ctx, { footer, footLine, footResidue });
  /**
   * The toggle, the footer line, the mid-session chip and the page tint, from the current choice /
   * the session's. Incognito ON (contract D2) = `html[data-incognito="1"]` (compare.css gives the
   * prompt card and the composers a distinct surface), the 🕶 chip mid-session, the temporary /
   * hidden wording in the footer; OFF = today's "kept in history" wording, no attribute.
   */
  const providerLabel = (p) => (PROVIDER_META[p] ? PROVIDER_META[p].label : p);
  /** The stored preference (status) → the switch: the SW's map, else an old SW's boolean for every provider. */
  function seedSaveBy() {
    if (!state.status) return;
    state.saveBy = isSaveBy(state.status.saveHistoryBy) ? normalizeSaveBy(state.status.saveHistoryBy, false) : uniformSaveBy(state.status.saveHistory === true);
  }
  function syncSaveHistory() {
    const nextMode = foldSaveBy(state.saveBy);
    incognitoInput.checked = nextMode === SAVE_MODE_INCOGNITO;
    incognitoInput.indeterminate = nextMode === SAVE_MODE_MIXED;
    // Once a session exists the footer describes THAT session (what its SEND carried), not the
    // toggle — the two can only differ through a programmatic flip, but the promise must be the
    // session's (Codex wire 1R #1).
    const effective = state.sessionStarted && state.sessionSaveBy ? state.sessionSaveBy : state.saveBy;
    const mode = foldSaveBy(effective);
    // The debate room has its own kept-in-history line (reopen from 「최근」); the incognito line is both rooms'.
    const debateRoom = ctx.debateMode() === MODE_DEBATE;
    footResidue.textContent = mode === SAVE_MODE_INCOGNITO ? t('notice_residue')
      : mode === SAVE_MODE_MIXED ? mixedResidue(effective, debateRoom)
        : t(debateRoom ? 'debate_notice_residue_saved' : 'notice_residue_saved');
    // #4325: a Gemini Auto column debates in a temporary chat, so 「kept in Gemini's history」 is not true of it — said in
    // the footer and on the mode chip alike. An older debate still in its kept chat (real ids) is the exception.
    const gemTemp = debateRoom && keptFor(effective, 'gemini') && [...state.columns.values()].some((c) => !c.node.hidden && debateUsesTempChat(c.provider, c.model) && (!c.continuation || isRestartContinuation(c.continuation)));
    const fastTaken = !debateRoom && [...state.columns.values()].some((c) => c.turns.some((turn) => turn.fastTaken));
    const tempNote = gemTemp ? ` ${t('debate_notice_gemini_temp')}` : fastTaken ? ` ${t('fast_answer_residue')}` : '';
    footResidue.textContent += tempNote;
    footChargeSep.hidden = debateRoom;
    footCharge.hidden = debateRoom;
    // The page tint is ALL incognito only; a mixed map tints the incognito columns instead (renderColumns).
    if (mode !== SAVE_MODE_INCOGNITO) doc.documentElement.removeAttribute('data-incognito');
    else doc.documentElement.setAttribute('data-incognito', '1');
    const sessionMode = state.sessionSaveBy ? foldSaveBy(state.sessionSaveBy) : null;
    modeChip.hidden = !state.sessionStarted || !sessionMode;
    modeChip.classList.toggle('is-incognito', !modeChip.hidden && sessionMode !== SAVE_MODE_KEPT);
    modeGlyph.hidden = modeChip.hidden || sessionMode === SAVE_MODE_KEPT;
    if (!modeChip.hidden) modeText.textContent = t(sessionMode === SAVE_MODE_KEPT ? 'mode_saved' : sessionMode === SAVE_MODE_MIXED ? 'mode_mixed' : 'mode_incognito');
    // A state, not a button (#1818 ⑤): the tooltip says what it means.
    if (!modeChip.hidden) {
      modeChip.title = (sessionMode === SAVE_MODE_MIXED ? mixedTip(state.sessionSaveBy) : t(sessionMode === SAVE_MODE_KEPT ? 'mode_saved_tip' : 'mode_incognito_tip')) + tempNote;
    }
    syncColumnIncognito();
    if (ctx.syncIncognitoPop) ctx.syncIncognitoPop();
  }
  /** The providers of `saveBy` that are incognito (`kept` false) / kept, as labels in page order. */
  function providerNames(saveBy, kept) {
    return SAVE_PROVIDERS.filter((p) => keptFor(saveBy, p) === kept).map(providerLabel).join(t('provider_list_sep'));
  }
  function mixedResidue(saveBy, debateRoom) {
    return t(debateRoom ? 'debate_notice_residue_mixed' : 'notice_residue_mixed', providerNames(saveBy, false), providerNames(saveBy, true));
  }
  function mixedTip(saveBy) {
    return t('mode_mixed_tip', providerNames(saveBy, false), providerNames(saveBy, true));
  }
  /**
   * A mixed session marks its incognito columns (card class + a read-only 🕶 badge in the head);
   * all-incognito / all-kept sessions mark none (the chip and the page tint say it).
   */
  function syncColumnIncognito() {
    const sb = state.sessionStarted && state.sessionSaveBy ? state.sessionSaveBy : null;
    const mixed = !!sb && foldSaveBy(sb) === SAVE_MODE_MIXED;
    for (const col of state.columns.values()) {
      const on = mixed && !keptFor(sb, col.provider);
      col.node.classList.toggle('is-incognito', on);
      if (col.incogBadge) col.incogBadge.hidden = !on;
    }
  }

  // ── notices ──
  /** One notice at a time: first line = title, the rest = description, optional CTA on the right. */
  function showNotice(kind, lines, cta, owner = NOTICE_OWNER_PAGE) {
    clear(noticeBox);
    state.notice = { kind, owner };
    const box = el('div', `cmp-notice is-${kind}`);
    box.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const text = el('div', 'cmp-notice-text');
    lines.filter(Boolean).forEach((line, i) => text.appendChild(el('p', i === 0 ? 'cmp-notice-title' : 'cmp-notice-desc', line)));
    box.appendChild(text);
    if (cta) box.appendChild(cta);
    noticeBox.appendChild(box);
  }
  const clearNotice = () => { clear(noticeBox); state.notice = null; };
  ctx.clearNotice = clearNotice;
  /** A status read may touch the notice slot only when it is empty or holds one of its own. */
  const statusOwnsNotice = () => !state.notice || state.notice.owner === NOTICE_OWNER_STATUS;
  ctx.statusOwnsNotice = statusOwnsNotice;
  const loginCta = () => link(LOGIN_URL, t('login_cta'), 'cmp-btn cmp-btn-primary cmp-btn-link cmp-login-cta');
  ctx.loginCta = loginCta;
  const proCta = () => link(PRO_URL, t('premium_cta'), 'cmp-btn cmp-btn-primary cmp-btn-link cmp-pro-cta');
  ctx.proCta = proCta;
  // The extension being signed out is the one status fact that outranks whatever else is showing
  // (nothing can be sent until it is fixed, and this notice carries the only CTA for it).
  function showLoginRequired() { showNotice('warn', [t('login_required'), t('login_required_desc')], loginCta(), NOTICE_OWNER_STATUS); }

  /** AC24: flag off (or server 404) → the page is ONLY the coming-soon node. */
  function renderComingSoon() {
    state.disabled = true;
    state.sending = false;
    recomputeReadiness(); // #2418: `disabled` changed without an updateControls() pass (Codex U1 1R)
    closePort(); // stops the keepalive too
    clearCopyFeedback();
    removeAutoRefreshListeners(true); // terminal: nothing on this page will ever read the status again
    // The columns are about to be detached, not settled: a column still waiting for its first
    // chunk would keep the page's waiting ticker painting a node nobody sees (Codex ext 1R #1).
    // Retire every live column through the same path a settled one takes, so the ticker's own
    // bookkeeping ends it.
    for (const col of state.columns.values()) {
      if (col.status === 'streaming') col.status = 'idle';
      setBadge(col, null, '');
    }
    clear(root);
    const box = el('div', 'cmp-card cmp-coming-soon');
    box.id = 'cmp-coming-soon';
    box.appendChild(el('h1', null, t('coming_soon')));
    box.appendChild(el('p', null, t('coming_soon_desc')));
    root.appendChild(box);
  }

  // ── quota widget ──
  function renderQuota(quota, quotaError) {
    renderQuotaLine(quota, quotaError);
    renderResetOffer();
    syncQuotaNotice();
  }
  /**
   * The topbar widget, rebuilt from the quota object (plan §3 U3). `quota.pro` wins over any
   * numbers it carries (a Premium answer is uncounted even when the server echoed stale digits —
   * the wire says remaining:null there, but the page must not depend on it); limit:null without
   * pro = the server is not counting (billing gate off): plain 「무제한」, not Premium (Codex #23).
   * A counted quota draws the count (remaining/limit), the bar (width = used/limit — fills as
   * compares are spent, like the usage gauges) and the local reset time; ≤ QUOTA_LOW_REMAINING
   * left adds the amber state and the inline Premium link, 0 the red state (the composer is
   * gated through quotaExhausted(), the notice through syncQuotaNotice()).
   */
  function renderQuotaLine(quota, quotaError) {
    clear(quotaLine);
    quotaLine.classList.remove('is-exhausted', 'is-low', 'is-pro');
    if (quota && quota.pro) {
      quotaLine.classList.add('is-pro');
      quotaLine.appendChild(el('span', 'cmp-quota-badge', t('premium_badge')));
      return;
    }
    if (quota && quota.limit == null && quota.remaining == null && quota.resetsAt) { quotaLine.textContent = t('quota_no_limit'); return; }
    // Both numbers finite (the same test quotaExhausted() applies): a malformed pair must not draw a
    // red 0/N that the composer gate would not agree with — it is the unknown line instead.
    const counted = countedQuota(quota);
    if (counted) {
      const { limit, remaining } = counted;
      const used = limit - remaining;
      const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
      const reset = localHHMM(quota.resetsAt);
      quotaLine.appendChild(el('span', 'cmp-quota-count', t('quota_count', remaining, limit)));
      const bar = el('span', 'cmp-quota-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', t('quota_bar_label'));
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', String(limit));
      bar.setAttribute('aria-valuenow', String(used));
      const fill = el('span', 'cmp-quota-fill');
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      quotaLine.appendChild(bar);
      if (reset) quotaLine.appendChild(el('span', 'cmp-quota-reset', t('quota_reset_at', reset)));
      if (remaining <= 0) {
        quotaLine.classList.add('is-exhausted');
      } else if (remaining <= QUOTA_LOW_REMAINING) {
        quotaLine.classList.add('is-low');
        quotaLine.appendChild(link(PRO_URL, t('quota_low_hint'), 'cmp-quota-hint'));
      }
      return;
    }
    quotaLine.textContent = quotaError ? '' : t('quota_unknown');
  }
  /**
   * The exhausted notice (「하루 N회를 다 썼어요 · 리셋 hh:mm」 + the Premium CTA) follows the quota, not
   * the event that revealed it: a status read that says 0 shows it exactly like a 429 does, and a
   * read that says compares are left takes it away (the 429 path's own showNotice still replaces
   * whatever is in the slot — this only fills an empty / status-owned slot and never clobbers a
   * login or consume-error notice). During the beta the reset offer is the action instead: a
   * status read at 0 adds no notice (the 429 path's CTA-less one, when there is one, stays).
   */
  function syncQuotaNotice() {
    const mine = !!state.notice && state.notice.owner === NOTICE_OWNER_QUOTA;
    if (!(state.status && state.status.quota)) return; // a failed read proves nothing about the count: leave the slot as it is
    if (!quotaExhausted()) { if (mine) clearNotice(); return; }
    if (mine || betaReset() || !statusOwnsNotice()) return;
    showNotice('warn', [quotaExhaustedTitle()], proCta(), NOTICE_OWNER_QUOTA);
  }
  /** 「하루 {limit}회를 다 썼어요 · 리셋 {hh:mm}」 from the current quota (the 429 path passes its own resetsAt first). */
  function quotaExhaustedTitle(resetsAt = null) {
    const q = state.status && state.status.quota;
    const limit = q && Number.isFinite(Number(q.limit)) ? Number(q.limit) : '';
    return t('quota_exhausted', limit, localHHMM(resetsAt || (q && q.resetsAt)));
  }

  // ── beta reset (cmp-beta-contract §3) ──
  /** The server said the beta reset is on (GET /api/compare/status `betaReset`); absent = off. */
  function betaReset() { return !!(state.status && state.status.betaReset === true); }
  let resetInflight = false; // one COMPARE_RESET at a time (the button is disabled meanwhile)
  let resetFailed = false;   // a reset failed at least once this page: the offer also carries the Pro CTA (Codex page 1R #3)
  /**
   * The offer shows exactly while betaReset AND a counted quota is at 0; the label names the
   * limit. After a failed reset the Pro CTA sits beside it, so there is always another way out.
   */
  function renderResetOffer() {
    const on = betaReset() && quotaExhausted();
    resetOffer.hidden = !on;
    if (!on) { resetErr.hidden = true; return; }
    const limit = Number(state.status.quota.limit);
    resetBtn.textContent = t('quota_reset_cta', Number.isFinite(limit) ? limit : '');
    resetBtn.disabled = resetInflight;
    resetProCta.hidden = !resetFailed;
  }
  /**
   * Click → COMPARE_RESET → the SW clears today's count on the server. 🔴 The reply's own quota
   * is NEVER applied (Codex page 1R #1: a reply held while a send consumed to 19 would paint 20
   * and wipe a newer 429 notice) — whatever the reply says, the page bumps the epoch (any
   * status answer from before the reset would say 0) and re-reads /status through refreshStatus,
   * the only truth; the 429 notice is cleared only when that fresh read shows compares left. A
   * reply of `{ok:false, reset:true}` (counter cleared, the SW's own re-read failed) takes the
   * same path. Any other failure: the error line + the Pro CTA join the offer, and the status is
   * re-read all the same (the server may have reset before the reply was lost). The button is
   * usable while a round streams — the reset is server-side and independent of the port.
   */
  async function requestReset() {
    if (resetInflight || state.disabled || !betaReset() || !quotaExhausted()) return;
    noteActivity();
    // Bump ONE (at the request, before anything is awaited — Codex 2R): a round already awaiting
    // its consume must read as stale from this instant, or its 429, landing while the fresh status
    // read below is still in flight, would paint 0 and advance the epoch under that read (the
    // fresh 20 then discarded as stale — display 0, server 20).
    state.quotaGen++;
    resetInflight = true;
    resetErr.hidden = true;
    renderResetOffer();
    const res = await sendMessage(chrome, { type: RESET_MSG_TYPE });
    resetInflight = false;
    if (state.disabled || !state.status) return;
    const done = !!res && (res.ok === true || res.reset === true);
    if (done) {
      resetFailed = false;
      track('quota_reset', res.ok === true ? {} : { code: typeof res.code === 'string' ? res.code : RESET_CODE_STATUS_UNAVAILABLE });
    } else {
      resetFailed = true;
      resetErr.textContent = t('quota_reset_failed');
      resetErr.hidden = false;
    }
    renderResetOffer();
    statusEpoch++; // whatever was read before this reply is older than the server's count now
    await refreshStatus();
    // Bump TWO, once the fresh count landed (§5 + Codex layout 1R #2): a round that went out WHILE
    // the reset was pending carries the gen of bump one and would apply its snapshot after this
    // point — stale too, from here. Both bumps are needed (2R): one covers rounds started before
    // the click, the other rounds started during the pending window; a stale-gen 429/CONSUME_OK
    // never touches statusEpoch, so a fresh read still in flight lands.
    state.quotaGen++;
    // The fresh read painted the count (renderQuota → the offer, renderExamplesIntro, the
    // controls). The 429 notice described a count that is gone only if the read SAYS so —
    // compares left; a failed read proves nothing and leaves it.
    const q = state.status && state.status.quota;
    if (done && state.notice && state.notice.owner === NOTICE_OWNER_QUOTA && q && Number(q.remaining) > 0) clearNotice();
  }

  // ── columns ──
  function columnFor(colIdRaw) {
    const colId = normalizeColId(colIdRaw);
    if (!colId) return null;
    let col = state.columns.get(colId);
    if (col && col.id === colId) return col;
    const { provider, model } = parseColId(colId);
    if (state.columnIds.length >= MAX_COLUMNS) return null;
    const meta = PROVIDER_META[provider];
    const node = el('section', 'cmp-card cmp-col');
    node.setAttribute('data-provider', provider);
    node.setAttribute('data-col', colId);
    node.setAttribute('aria-label', meta.label);
    // Head = identity group (dot · name → site · model pill · plan) + tools group (badge · 대화 복사),
    // each a flex row of 30px controls so the head stays one line at a 340px column (item 12).
    const head = el('div', 'cmp-col-head');
    // The debate tab's participant card (plan §17.5): avatar + alias (+ 🎙) on the head's first row,
    // filled by ui/compare/debate.js renderSetup; empty and hidden everywhere else.
    const debateSlot = el('div', 'cmp-col-cast');
    debateSlot.hidden = true;
    head.appendChild(debateSlot);
    const identity = el('div', 'cmp-col-id');
    identity.appendChild(dot(provider));
    // Item 1 (contract B): the provider name opens the site in a new tab; the arrow glyph says so.
    const name = link(meta.site, meta.label, 'cmp-col-name');
    name.setAttribute('aria-label', t('open_provider_site', meta.label));
    name.title = t('open_provider_site', meta.label);
    const arrow = el('span', 'cmp-ext-arrow', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    name.appendChild(arrow);
    // syncOpenButtons (#1978) points the name at the column's conversation once there is one: a
    // click there is the new event; provider_link_click stays the front-page click.
    name.addEventListener('click', () => {
      if (name.getAttribute('href') === meta.site) track('provider_link_click', { provider });
      else track('open_in_provider', { provider, from: OPEN_FROM_HEAD });
    });
    identity.appendChild(name);
    // Service picker (2026-09-21 user decision — split by place: the service is changed at the
    // service's name, the model at the model's face): a small 「▾」 right after the name opens the
    // list of the three services; choosing another REPLACES this column in place by `p:auto` — or,
    // when that is taken, by `p:<first free model>` (only the pair is unique; the service itself
    // is always selectable, chooseColumn). Pre-session only — hidden once the session started,
    // like ✕ (a thread belongs to its conversation).
    const serviceBtn = el('button', 'cmp-btn cmp-btn-sm cmp-col-service');
    serviceBtn.type = 'button';
    serviceBtn.hidden = true;
    serviceBtn.setAttribute('aria-haspopup', 'listbox');
    serviceBtn.setAttribute('aria-expanded', 'false');
    serviceBtn.title = t('col_service_title');
    serviceBtn.setAttribute('aria-label', t('col_service_title'));
    // An SVG chevron, not the 「▾」 glyph the model face uses: alone in its 24px box the glyph drew
    // as a 6px dot at any font size and read as nothing to click (2026-09-26 UI pass).
    const serviceChevron = doc.createElementNS(SVG_NS, 'svg');
    serviceChevron.setAttribute('viewBox', '0 0 12 12');
    serviceChevron.setAttribute('aria-hidden', 'true');
    serviceChevron.setAttribute('class', 'cmp-col-service-icon');
    const serviceChevronPath = doc.createElementNS(SVG_NS, 'path');
    serviceChevronPath.setAttribute('d', 'M3 4.5l3 3 3-3');
    serviceChevron.appendChild(serviceChevronPath);
    serviceBtn.appendChild(serviceChevron);
    serviceBtn.addEventListener('click', () => toggleServicePicker(col.id));
    identity.appendChild(serviceBtn);
    // #1985: a mixed session marks this column's service as incognito (read-only; syncColumnIncognito).
    const incogBadge = el('span', 'cmp-incognito-glyph cmp-col-incog', '🕶');
    incogBadge.hidden = true;
    incogBadge.title = t('col_incognito_tip');
    incogBadge.setAttribute('aria-label', t('col_incognito_tip'));
    identity.appendChild(incogBadge);
    // Model picker (cmp-columns §1): the head's model face 「Auto ▾」 opens THIS provider's list
    // (Auto first, then the catalog models) — before the session a pick re-keys the column
    // (provider:model), in session the id stays and only the model the next send carries moves
    // (the hidden model select behind it keeps the state). Never another vendor: that is the
    // service picker's job (above).
    const pickerBtn = el('button', 'cmp-btn cmp-btn-sm cmp-col-picker');
    pickerBtn.type = 'button';
    pickerBtn.hidden = true;
    pickerBtn.setAttribute('aria-haspopup', 'listbox');
    pickerBtn.setAttribute('aria-expanded', 'false');
    pickerBtn.title = t('col_picker_title');
    pickerBtn.setAttribute('aria-label', t('col_picker_title'));
    pickerBtn.appendChild(el('span', 'cmp-col-picker-caret', '▾'));
    pickerBtn.addEventListener('click', () => togglePicker(col.id));
    identity.appendChild(pickerBtn);
    // Model pill (addendum): filled from status.models[provider]; hidden when the catalog is absent.
    const modelWrap = el('span', 'cmp-model');
    modelWrap.hidden = true;
    const modelSelect = el('select', 'cmp-model-select');
    // The first column of a provider keeps the historical id; later ones get a per-page monotonic
    // suffix (a count would repeat after a remove + add — duplicate DOM ids, Codex integration #4).
    modelSelect.id = firstColumnOf(provider) ? `cmp-model-${provider}-${++state.modelSelectSeq}` : `cmp-model-${provider}`;
    modelSelect.setAttribute('aria-label', t('col_model_label', meta.label));
    modelSelect.addEventListener('change', () => { if (col) applyModelPick(col); });
    modelWrap.appendChild(modelSelect);
    identity.appendChild(modelWrap);
    // Item 3 (contract A): the account's plan next to the model, display-ready from the SW
    // (status.providers[p].plan — what Claude Tuner already collected); hidden when null.
    const plan = el('span', 'cmp-col-plan');
    plan.hidden = true;
    identity.appendChild(plan);
    head.appendChild(identity);
    const tools = el('div', 'cmp-col-tools');
    const badge = el('span', 'cmp-col-badge');
    badge.setAttribute('aria-live', 'polite');
    tools.appendChild(badge);
    // ✕ (cmp-columns §1): before the session it drops the column (and the stored layout with it);
    // in a session it CLOSES the column for this conversation (closeColumn — hidden, out of the
    // follow-up routing, its thread kept in the saved entry; 새 대화 brings it back). Never the last
    // visible one.
    const removeBtn = el('button', 'cmp-btn cmp-btn-sm cmp-col-remove', '✕');
    removeBtn.type = 'button';
    removeBtn.hidden = true;
    removeBtn.title = t('col_remove');
    removeBtn.setAttribute('aria-label', t('col_remove'));
    removeBtn.addEventListener('click', () => {
      if (removeBtn.hidden || removeBtn.disabled) return;
      if (state.sessionStarted) closeColumn(col.id); else removeColumnByUser(col.id);
    });
    // At the END of the identity row (compare.css margin-left: auto): the head's top-right corner
    // whenever the tools wrap below — in a session they do, and in the tools row it took a line of
    // its own (2026-09-26 UI pass).
    identity.appendChild(removeBtn);
    // ⤢ (focus mode, 2026-09-21 user decision A): widens THIS column in place — every other column
    // collapses to a 48px rail (compare.css ── focus ──). Hidden before the session (the hero has
    // nothing to widen) and on narrow screens (CSS); reads ⤡ 「원래 크기로」 while this column is the
    // focused one (syncFocusButton).
    const focusBtn = el('button', 'cmp-btn cmp-btn-sm cmp-col-focus');
    focusBtn.type = 'button';
    focusBtn.hidden = true;
    // No stopPropagation: the column-node listener is a no-op after the toggle (focus is this column
    // or none), and the document-level outside-click closers (history panel, summary popover, picker)
    // must see this click like any other (substitute review 후속 1).
    focusBtn.addEventListener('click', () => { if (!focusBtn.hidden) toggleColumnFocus(col.id); });
    tools.appendChild(focusBtn);
    // Item 5 (contract I): 「대화 복사」 — this column's question + every turn as markdown (the same
    // builder as 「전체 복사」 over one column). Shown once the column holds an answer (syncCopyAll).
    const copyColBtn = copyButton(() => columnMarkdown(col), { kind: COPY_KIND_COLUMN, provider, label: t('copy_column'), aria: t('copy_column_aria', meta.label) });
    copyColBtn.classList.add('cmp-copy-col');
    copyColBtn.hidden = true;
    tools.appendChild(copyColBtn);
    // 「이 열에만 묻기」 in the head (user request, 2026-09-20): the second entry point to the column's
    // own composer — the same mechanism the hover tab opens (toggleColumnAsk), never a dock preset.
    // Shown by the same rule as the tab (columnAskable), inert while a round is in flight.
    const askColBtn = el('button', 'cmp-btn cmp-btn-sm cmp-ask-col', t('ask_column'));
    askColBtn.type = 'button';
    askColBtn.hidden = true;
    askColBtn.title = t('ask_column_tip', meta.label);
    askColBtn.setAttribute('aria-label', t('ask_column_aria', meta.label));
    askColBtn.addEventListener('click', () => { if (!askColBtn.hidden && !askColBtn.disabled) toggleColumnAsk(col.id, true); });
    tools.appendChild(askColBtn);
    head.appendChild(tools);
    // Catalog hint (#1452 refresh): under the pill while the SW is still to ask the site for this
    // provider's list (status.modelsPending) and a send is in flight — the first send opens the tab
    // the list needs, and MODELS then replaces the static picker. Hidden otherwise.
    const modelHint = el('span', 'cmp-model-hint', t('model_list_loading'));
    modelHint.hidden = true;
    head.appendChild(modelHint);
    node.appendChild(head);
    // #4752: 「a newer version is out」 / 「moved to it」 (ui/compare/model-latest.js renderLatest).
    const latestBox = el('div', 'cmp-col-latest');
    latestBox.hidden = true;
    node.appendChild(latestBox);
    const slowBox = el('div', 'cmp-col-latest'); // #4325: 「slow right now」 (ui/compare/model-slow.js renderSlow)
    slowBox.hidden = true;
    node.appendChild(slowBox);
    // A rail (focus mode: some OTHER column is focused) takes the focus on click — anywhere on it,
    // the rail shows nothing but the dot, the name and the badge. Inert outside focus mode.
    node.addEventListener('click', () => { if (state.focusedCol && state.focusedCol !== col.id && !col.closed) setColumnFocus(col.id); });
    // Usage mini gauges (2026-09-18, user request): the account's 5h / 7d utilisation for this
    // provider, from status.providers[p].usage — the same numbers the popup's overview cards
    // draw, in a one-line strip under the head. Hidden when nothing was collected; a no-limits
    // plan (Gemini Workspace/Business) says so instead of drawing bars.
    const usageRow = el('div', 'cmp-col-usage');
    usageRow.hidden = true;
    node.appendChild(usageRow);
    // Shared-account chip (cmp-columns §0): a column that is NOT the first of its ACCOUNT shows
    // 「↖ Claude 열과 같은 계정」 in the gate / plan / gauge slot (those render on the first column
    // only — one account, one login, one quota); the click scrolls that first column into view.
    // Account = provider, except Claude columns in different claude.ai orgs (#2054 ③ firstAccountColumnOf);
    // a gated provider's chip (one account again) points at the provider's first column, the gate. Read at the
    // click (sharedTarget — the rule that shows the chip), so a column closed since still hands over to the next.
    const shared = el('button', 'cmp-col-shared');
    shared.type = 'button';
    shared.hidden = true;
    shared.addEventListener('click', () => { const first = sharedTarget(col); if (first && first !== col && typeof first.node.scrollIntoView === 'function') { try { first.node.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* no layout engine */ } } });
    node.appendChild(shared);
    const body = el('div', 'cmp-col-body');
    node.appendChild(body);
    // 「↓ 새 내용」 (streaming scroll): outside the scroller, pinned to the column's bottom edge.
    const jumpBtn = el('button', 'cmp-btn cmp-btn-sm cmp-jump', t('jump_to_latest'));
    jumpBtn.type = 'button';
    jumpBtn.hidden = true;
    jumpBtn.setAttribute('aria-label', t('jump_to_latest_aria', meta.label));
    node.appendChild(jumpBtn);
    // Per-column action row (batch 2): 「이 열만 다시 보내기」 (+ 「<Provider> 탭 열기」 on no_tab),
    // shown under the last turn while the column sits in an error the user may retry.
    const actions = el('div', 'cmp-col-actions');
    actions.hidden = true;
    const retryBtn = el('button', 'cmp-btn cmp-btn-sm cmp-retry-col', t('retry_column'));
    retryBtn.type = 'button';
    actions.appendChild(retryBtn);
    const fastBtn = el('button', 'cmp-btn cmp-btn-sm cmp-action-fast', t('action_retry_fast')); // #4800
    fastBtn.type = 'button';
    fastBtn.hidden = true;
    actions.appendChild(fastBtn);
    const openTab = link(meta.site, t('open_provider_tab', meta.label), 'cmp-btn cmp-btn-sm cmp-btn-link cmp-open-tab');
    openTab.hidden = true;
    actions.appendChild(openTab);
    // C3: the code-specific actions (see CODE_AUTH_REQUIRED above). Built once, shown by
    // renderColumnActions per error code; every one hidden while the column is not in that error.
    // Sign-in: the same site link the column gate offers.
    const loginLink = providerLoginLink(provider, 'cmp-btn cmp-btn-sm cmp-btn-link cmp-action-login');
    loginLink.hidden = true;
    actions.appendChild(loginLink);
    // Permission: the gate's handler — ONE chrome.permissions.request in this feature (AC16).
    const permBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-primary cmp-action-perm', t('action_allow_access'));
    permBtn.type = 'button';
    permBtn.setAttribute('data-origin', meta.origin);
    permBtn.hidden = true;
    actions.appendChild(permBtn);
    // 「다시 확인」: a status re-read (for a gate code, that is what clears the retry).
    const checkBtn = checkAgainButton();
    checkBtn.classList.add('cmp-action-check');
    checkBtn.hidden = true;
    actions.appendChild(checkBtn);
    // Auto retry: the pill back to the provider's default, then the same FOLLOWUP as the retry.
    const autoBtn = el('button', 'cmp-btn cmp-btn-sm cmp-action-auto', t('action_retry_auto'));
    autoBtn.type = 'button';
    autoBtn.hidden = true;
    actions.appendChild(autoBtn);
    // #1463 ②: the readiness reason, ABOVE the buttons that fix it. It lives on the action row and
    // not on a turn, because the turn is exactly what the CONSUME_FAIL rollback pops — see
    // `col.readiness`.
    // 🪤 NOT `cmp-col-error`: that class belongs to the line inside a TURN, and three existing
    // checks locate that line with `querySelector('.cmp-col-error')`. Sharing it made this
    // node — hidden, in the action row — answer those queries instead.
    const readinessLine = el('p', 'cmp-col-readiness');
    readinessLine.hidden = true;
    actions.appendChild(readinessLine);
    // Where the "prompt moved to an extension tab" hint goes for the action-row permission button.
    const actionHint = el('p', 'cmp-col-state-hint cmp-action-hint');
    actionHint.setAttribute('aria-live', 'polite');
    actions.appendChild(actionHint);
    retryBtn.addEventListener('click', () => retryColumn(col.id));
    fastBtn.addEventListener('click', () => retryColumn(col.id, true));
    permBtn.addEventListener('click', () => requestProviderPermission(provider, permBtn, actionHint, 'row'));
    autoBtn.addEventListener('click', () => retryColumnOnAuto(col.id));
    jumpBtn.addEventListener('click', () => {
      col.userScrolledUp = false;
      col.followTail = true;
      scrollColumnToEnd(col);
      track('jump_to_latest', { provider });
    });
    // A manual scroll away from the end stops the follow (and shows the pill); coming back resumes it.
    body.addEventListener('scroll', () => {
      const m = scrollMetrics(body);
      if (!m) return;
      col.userScrolledUp = m.fromEnd > FOLLOW_AT_BOTTOM_PX;
      if (col.userScrolledUp) col.followTail = false;
      syncJumpButton(col);
    });
    // `continuation`: the provider conversation ids DONE carried (package v0.4.0) for a KEPT
    // session — what a SEND{resume} on a fresh port hands back after a lost port (D3). Null for an
    // incognito session (never stored even if sent) and until the first DONE.
    // `gateCleared` (C3): a status read AFTER a gate-code error found the provider sendable again —
    // the retry comes back. `autoRetried`: 「Auto로 바꿔 다시 보내기」 was used for the current model
    // choice (a second model_unavailable does not offer it again; a new choice resets it).
    // Per-column input (chat layout; replaces C4's head button): a chevron tab centred on the
    // column's bottom edge (CSS shows it on hover / while open / on touch + narrow screens) opens a
    // one-line composer under the body — a follow-up to THIS column only, without touching the
    // dock's routing set. Shown while the column can take a follow-up (columnAskable).
    const ask = el('div', 'cmp-col-ask');
    ask.hidden = true;
    const askTab = el('button', 'cmp-col-ask-tab');
    askTab.type = 'button';
    askTab.title = t('ask_column_tip', meta.label);
    askTab.setAttribute('aria-label', t('ask_column_aria', meta.label));
    askTab.setAttribute('aria-expanded', 'false');
    const chevron = doc.createElementNS(SVG_NS, 'svg');
    chevron.setAttribute('viewBox', '0 0 12 12');
    chevron.setAttribute('aria-hidden', 'true');
    const chevronPath = doc.createElementNS(SVG_NS, 'path');
    chevronPath.setAttribute('d', 'M2 8l4-4 4 4');
    chevron.appendChild(chevronPath);
    askTab.appendChild(chevron);
    askTab.addEventListener('click', () => toggleColumnAsk(col.id));
    ask.appendChild(askTab);
    const askBox = el('div', 'cmp-col-ask-box');
    askBox.hidden = true;
    const askInput = el('textarea', 'cmp-textarea cmp-col-ask-input');
    askInput.setAttribute('rows', '1');
    askInput.placeholder = t('ask_column_placeholder');
    askInput.setAttribute('aria-label', t('ask_column_aria', meta.label));
    askInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); toggleColumnAsk(col.id, false); } });
    askInput.addEventListener('keydown', noteActivity);
    bindComposer(askInput, () => sendColumnFollowup(col.id), null, win); // Enter sends, Shift+Enter breaks the line, IME-safe
    askBox.appendChild(askInput);
    ask.appendChild(askBox);
    node.appendChild(ask);
    col = { id: colId, provider, model, modelKnown: false, modelTouched: false, node, nameLink: name, badge, incogBadge, body, debateSlot, serviceBtn, pickerBtn, removeBtn, focusBtn, shared, modelWrap, modelSelect, plan, modelHint, latestBox, slowBox, copyColBtn, askColBtn, ask, askTab, askInput, askBox, askOpen: false, actions, retryBtn, fastBtn, openTab, loginLink, permBtn, checkBtn, autoBtn, actionHint, readinessLine, readiness: null, turns: [], renderScheduled: false, status: 'idle', errorCode: null, errorTitle: '', participated: false, round: null, badgeKey: null, badgeCls: '', servedModel: null, waitingSince: null, uploadsTotal: 0, uploadsDone: 0, uploadsSeen: null, stages: {}, gate: null, continuation: null, usageRow, jumpBtn, followAnchored: false, followTail: false, userScrolledUp: false, gateCleared: false, gateErrorSeq: 0, autoRetried: false, closed: false };
    state.columns.set(colId, col);
    state.columnIds.push(colId);
    columnsBox.insertBefore(node, addColBtn); // the ＋ card stays last
    renderPickerLabel(col);
    return col;
  }

  /**
   * Badge = status text, or the served model once the SW reported it (MODEL / DONE.model) while the
   * column is waiting / answering / done — the model label replaces 「응답 대기 중…」 (addendum). Error
   * and stopped states keep their own words; the model, if known, stays in the tooltip.
   */
  const MODEL_BADGE_KEYS = new Set(['col_waiting', 'col_streaming', 'col_done']);
  ctx.MODEL_BADGE_KEYS = MODEL_BADGE_KEYS;
  // Both states are "nothing has arrived yet, here is how long" — uploading (bytes moving) and
  // waiting (the model thinking). They share one clock, and the switch between them at the last
  // `attachment_uploaded` deliberately RESTARTS it: the seconds after the upload are the model's,
  // and carrying the upload's seconds into them would overstate how long the answer has taken.
  const TIMED_BADGES = new Set([BADGE_WAITING, BADGE_UPLOADING]);
  ctx.TIMED_BADGES = TIMED_BADGES;
  function setBadge(col, key, cls) {
    const was = col.badgeKey;
    col.badgeKey = key || null;
    col.badgeCls = cls || '';
    // Entering a timed state starts its clock; leaving it (first CHUNK, DONE, ERROR, ALL_DONE,
    // a CONSUME_FAIL rollback) drops it. Re-entering (a follow-up round) starts a fresh one.
    if (TIMED_BADGES.has(col.badgeKey)) { if (col.badgeKey !== was) col.waitingSince = clock.now(); } else col.waitingSince = null;
    paintBadge(col);
    syncWaitTimer();
  }
  /** Whole seconds the column has been waiting for its first chunk, or null before WAIT_ELAPSED_SHOW_MS (and outside the state). */
  function waitingSeconds(col) {
    if (!TIMED_BADGES.has(col.badgeKey) || col.waitingSince == null) return null;
    const ms = clock.now() - col.waitingSince;
    return ms >= WAIT_ELAPSED_SHOW_MS ? Math.floor(ms / MS_PER_SECOND) : null;
  }
  /**
   * Seconds (one decimal, as strings) from the column's timed stages: `first` = first_chunk −
   * send_start, `total` = stream_done − send_start (null when that stage is missing). Null when
   * the pair for `first` is missing or out of order — a number is never NaN, never negative.
   */
  function ttftSeconds(col) {
    const ms = answerTiming(col.stages);
    const fmt = (v) => (v / MS_PER_SECOND).toFixed(1);
    return ms ? { first: fmt(ms.first), total: ms.total != null ? fmt(ms.total) : null } : null;
  }
  /** A column with a fast-answer offer and nothing to show yet, whatever its badge says. */
  function offerSilent(col) {
    const turn = col.turns[col.turns.length - 1];
    return !!turn && turn.fastOffer === true && col.status === 'streaming' && !turn.text && !ctx.outImageCount(turn);
  }
  /** The offer's line: what is happening, and — while it can still be taken — the button (#4325). */
  function fastAnswerHint(col) {
    const box = el('div', 'cmp-slow-model-hint cmp-fast-answer');
    const line = el('p', null, t('fast_answer_offer'));
    line.setAttribute('role', 'status');
    const btn = el('button', 'cmp-btn cmp-btn-sm', t('fast_answer_btn'));
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (btn.disabled || !state.port) return;
      btn.disabled = true;
      try { state.port.postMessage({ type: 'FAST', col: col.id }); } catch { return; } // the port is gone: its loss settles the column
      track('fast_answer', { provider: col.provider, model: col.model || 'auto', waited_ms: clock.now() - (col.turns[col.turns.length - 1].silentSince ?? clock.now()) });
      line.textContent = t('fast_answer_asked');
      btn.remove();
    });
    box.append(line, btn);
    return box;
  }
  /**
   * Under the caret of a cross-check answer: the model is one that is slow to its first word (4 Neon, #4325),
   * once it has waited SLOW_MODEL_HINT_MS in silence. No stream event marks that silence, so the ticker's own
   * repaint drives it — and every exit from the waiting state repaints the badge, which takes it away.
   * Not a debate turn (its own note offers a skip) nor a summary (its card has its own hint).
   */
  function syncSlowModelHint(col) {
    const turn = col.turns[col.turns.length - 1];
    // An offered column counts its own silence: a web search takes the badge out of the waiting state for good, and the
    // time its files took to upload is not the model's.
    if (turn && turn.fastOffer && col.badgeKey === BADGE_UPLOADING) turn.silentSince = clock.now();
    const since = turn && turn.fastOffer ? (offerSilent(col) ? turn.silentSince : null) : (col.badgeKey === BADGE_WAITING ? col.waitingSince : null);
    const on = col.status === 'streaming' && since != null && clock.now() - since >= SLOW_MODEL_HINT_MS
      && !!turn && (isSlowModel(col.provider, col.model) || turn.fastOffer === true) && turn.role === 'assistant' && !turn.kind && !!turn.root;
    if (on === !!col.slowModelHint) return;
    if (on) {
      col.slowModelHint = turn.fastOffer ? fastAnswerHint(col) : el('p', 'cmp-slow-model-hint', t('slow_model_hint'));
      turn.node.after(col.slowModelHint);
      // A column already full of earlier answers would leave the hint below the fold (#4350): follow it,
      // unless the reader scrolled up or the column is anchored.
      if (!col.followAnchored && !col.userScrolledUp) scrollColumnToEnd(col);
    }
    else { col.slowModelHint.remove(); col.slowModelHint = null; }
  }
  function paintBadge(col) {
    syncSlowModelHint(col);
    const m = col.servedModel;
    const modelText = m ? String(m.label || m.id || '') : '';
    const showModel = !!modelText && MODEL_BADGE_KEYS.has(col.badgeKey);
    // 「응답 대기 중 · 12초」 once the wait is long enough to be worth a number; when the served model
    // already replaced the words (Claude reports it at send time), the seconds ride after it.
    const secs = waitingSeconds(col);
    let text = showModel ? modelText : (col.badgeKey ? t(col.badgeKey) : '');
    // 🔴 The uploading line keeps its OWN words even when the served model is known (Claude
    // reports the model at send time, before the upload finishes): 「Opus 5 · 3초」 during an
    // upload would say the model is thinking when it has not been asked yet. With several files
    // it also says WHICH one, so a long wait reads as progress rather than a stall.
    if (col.badgeKey === BADGE_UPLOADING) {
      const total = col.uploadsTotal || 1;
      const nth = Math.min((col.uploadsDone || 0) + 1, total);
      if (total > 1) text = secs == null ? t('col_uploading_n', nth, total) : t('col_uploading_n_elapsed', nth, total, secs);
      else text = secs == null ? t('col_uploading') : t('col_uploading_elapsed', secs);
    } else if (secs != null) text = showModel ? `${modelText} · ${t('elapsed_seconds', secs)}` : t('col_waiting_elapsed', secs);
    // Once DONE, the time to first token rides after the model / 완료 (batch 2): 「Opus 5 · 4.2초」;
    // the tooltip carries the breakdown. Only when the stages were reported — never a NaN.
    const ttft = col.status === 'done' && col.badgeKey === 'col_done' ? ttftSeconds(col) : null;
    if (ttft) text = `${text} · ${t('ttft_badge', ttft.first)}`;
    // A stalled answer (#1519): the same badge, plus a muted marker — read from the turn itself,
    // so a rollback / reload / next round paints it right without a separate column flag.
    const lastAnswer = lastAssistantTurn(col);
    const stalled = col.status === 'done' && col.badgeKey === 'col_done' && lastAnswer?.stalled === true;
    col.badge.textContent = text;
    if (stalled) col.badge.appendChild(el('span', 'cmp-badge-stalled', ` · ${t('col_stalled_mark')}`)); // its own span: muted by CSS, the rest of the badge unchanged
    col.badge.className = 'cmp-col-badge' + (col.badgeCls ? ` ${col.badgeCls}` : '') + (stalled ? ` ${BADGE_STALLED_CLS}` : '');
    const titleParts = [];
    if (ttft && ttft.total != null) titleParts.push(t('ttft_title', ttft.first, ttft.total));
    if (stalled) titleParts.push(cutNote(lastAnswer));
    if (showModel) {
      col.badge.setAttribute('data-model-source', m.source === MODEL_SOURCE_REQUESTED ? MODEL_SOURCE_REQUESTED : 'reported');
      titleParts.push(m.source === MODEL_SOURCE_REQUESTED ? t('model_requested_hint') : t('model_reported_hint'));
    } else {
      col.badge.removeAttribute('data-model-source');
      // An errored column's badge carries the raw cause too (same text as the error line).
      if (col.status === 'error' && col.errorTitle) titleParts.push(col.errorTitle);
    }
    if (titleParts.length) col.badge.title = titleParts.join(' · ');
    else col.badge.removeAttribute('title');
  }
  /** The column's last assistant turn (the one the badge describes), or null. */
  function lastAssistantTurn(col) {
    for (let i = col.turns.length - 1; i >= 0; i--) if (col.turns[i].role === 'assistant') return col.turns[i];
    return null;
  }
  function setServedModel(col, model) {
    if (!model || typeof model !== 'object') return;
    const id = model.id == null ? null : String(model.id);
    const label = model.label == null ? '' : String(model.label);
    if (!id && !label) return;
    col.servedModel = { id, label, source: model.source === MODEL_SOURCE_REQUESTED ? MODEL_SOURCE_REQUESTED : 'reported' };
    // The answer being produced keeps ITS model (C5 provenance): a later round on another model
    // must not relabel it when it is attached to a comparison (Codex 3R #1).
    const live = col.turns[col.turns.length - 1];
    if (live && live.role === 'assistant') live.model = { id, label };
    paintBadge(col);
    // The answer may reveal the thread's mode (a linked Work conversation asked with a Chat model):
    // the column's model follows it before the next follow-up (1.35.0 batch review).
    ctx.reconcileMode(col);
  }

  // ── waiting-time ticker ──
  // ONE interval for the page, never one per column: each second it repaints the badge of every
  // column still waiting for its first chunk (CONSUME_OK seen, no CHUNK yet). Started when a column
  // enters that state, cleared as soon as none is in it — every exit goes through setBadge, and
  // finishSend() (ALL_DONE / CONSUME_FAIL / port gone) clears it once more so a round that ends
  // cannot leave a timer running. Only the badge text changes, so reduced-motion is unaffected.
  // The same interval keeps the 5h reset countdown on an error line current (C3, Codex batch-1
  // #4): the line is re-derived from the stored reset INSTANT (turn.resetAt) on every tick and
  // only rewritten when the text changed; once the instant is past the countdown is dropped.
  let waitTimer = null;
  function waitingColumns() {
    return [...state.columns.values()].filter((c) => (TIMED_BADGES.has(c.badgeKey) && c.status === 'streaming') || offerSilent(c));
  }
  /** Columns whose last turn shows a live reset countdown (error state, a future reset instant, still on the page). */
  function countdownColumns() {
    return [...state.columns.values()].filter((c) => c.status === 'error' && c.node.isConnected !== false && resetTurn(c) !== null);
  }
  const resetTurn = (col) => { const turn = col.turns[col.turns.length - 1]; return turn && turn.role === 'assistant' && turn.resetAt && turn.errorLine ? turn : null; };
  ctx.resetTurn = resetTurn;
  function syncWaitTimer() {
    const any = waitingColumns().length > 0 || countdownColumns().length > 0;
    if (any && waitTimer == null) waitTimer = clock.setInterval(tickWaiting, WAIT_TICK_MS);
    else if (!any && waitTimer != null) { clock.clearInterval(waitTimer); waitTimer = null; }
  }
  function tickWaiting() {
    const cols = waitingColumns();
    for (const col of cols) paintBadge(col);
    const counting = countdownColumns();
    for (const col of counting) {
      const turn = resetTurn(col);
      if (!countdown(turn.resetAt)) turn.resetAt = null; // past: the countdown leaves the line for good
      const text = errorLineText(turn);
      if (turn.errorLine.textContent !== text) turn.errorLine.textContent = text;
    }
    if (!cols.length && !counting.length) syncWaitTimer();
  }
  /** The error line as shown: the stored copy plus, while a reset instant lies ahead, 「· 5시간 사용량이 가득 찼어요 — 2h 29m 뒤 리셋」. */
  function errorLineText(turn) {
    const left = turn.resetAt ? countdown(turn.resetAt) : '';
    return left ? `${turn.errorText} · ${t('err_usage_resets_in', left)}` : turn.errorText;
  }
  /**
   * A turn that has stopped being the column's last one FOR GOOD — the round that pushed the turns
   * after it was accepted (CONSUME_OK) — retires the countdown it carried: the line goes back to
   * the plain error copy. Only the last turn is ticked (countdownColumns), so a historical line
   * must not keep a frozen "2h 0m" (Codex batch-1 2R #4). Not at push time: a round rolled back
   * by CONSUME_FAIL makes the turn the last one again, and its countdown must still be ticking
   * (3R #7) — the ticker simply skips it while the column is not in `error`.
   */
  function retireCountdown(turn) {
    if (!turn || !turn.resetAt) return;
    turn.resetAt = null;
    if (turn.errorLine) turn.errorLine.textContent = errorLineText(turn);
  }

  /** The wire `kind` of a send (see beginSend): retry > summary > resume > send / followup. */
  function sendKindFor(type, turnKind, retry, resume, targets = []) {
    // A debate's sends say so first — its first 「계속」 after a history load is a resume in shape. A
    // send whose only target is the AI moderator's column is the moderator's (§18.9 ④ — a debater's
    // turn never goes to that column): its kind lets the server count which model moderates.
    if (turnKind === TURN_KIND_DEBATE) {
      if (type === 'SEND') return SEND_KIND_DEBATE;
      const modCol = ctx.debateModCol();
      return modCol && targets.length === 1 && targets[0] === modCol ? SEND_KIND_DEBATE_MOD : SEND_KIND_DEBATE_TURN;
    }
    if (retry) return SEND_KIND_RETRY;
    if (turnKind === TURN_KIND_SUMMARY) return SEND_KIND_SUMMARY;
    if (resume) return SEND_KIND_RESUME;
    return type === 'SEND' ? SEND_KIND_SEND : SEND_KIND_FOLLOWUP;
  }

  /** The page's columns exist once the first status arrived: one `auto` column per provider, catalog order (the default layout). */
  function ensureDefaultColumns() {
    if (state.columns.size) return;
    for (const id of layoutIds()) columnFor(id);
  }
  /** The tab whose layout the pre-session page shows (the flag off = the cross-check). */
  const layoutMode = () => (ctx.debateChosen() ? MODE_DEBATE : MODE_CROSSCHECK);
  /**
   * The columns a fresh page shows in the current tab: its stored layout (providers the store does
   * not name are simply absent — the user removed them), else the default trio.
   */
  function layoutIds(mode = layoutMode()) {
    const stored = state.relayMode ? null : state.storedLayouts[mode];
    if (mode === MODE_DEBATE) {
      // A stored debate layout keeps its stored seat (never re-picked — §18.9 ①); none stored =
      // the default four, the seat picked from the plans now (a catalog without the model → three, §18.9 ⑥).
      if (stored && stored.length) {
        const own = state.storedSeat && stored.includes(state.storedSeat) ? state.storedSeat : null;
        if (!own && !state.debateAdded) state.debateAdded = seatToAddNow(stored);
        const added = own ? null : state.debateAdded; // a seat added for this conversation (addDebateSeat), not stored
        state.debateSeat = own || added;
        return added ? [...stored, added] : stored;
      }
      // Picked once per conversation (Codex U2 1R): a tab round trip must not re-pick it from a
      // catalog that arrived since — only 새 대화 (resetSession) picks again, and before the session a
      // service that becomes ready since (repickDebateSeat, #2087).
      if (!state.debateDefault) {
        const st = state.status || {};
        state.debateDefault = pickDebateDefault({ providers: st.providers, catalogs: st.models, now: clock.now() });
      }
      if (!state.debateDefault.seat) {
        const add = seatToAddNow(state.debateDefault.ids);
        if (add) state.debateDefault = { ...state.debateDefault, ids: [...state.debateDefault.ids, add], seat: add };
      }
      state.debateSeat = state.debateDefault.seat;
      return state.debateDefault.ids;
    }
    return stored && stored.length ? stored : COMPARE_PROVIDERS.map((p) => colIdOf(p, null));
  }
  /**
   * #2087: a status read that finds a service ready which was not when the default layout was picked
   * (a new user signs in to Claude / grants its site after the first status) re-picks the seat when that
   * service is the better moderator (repickSeat — readiness only, each service once). The page follows
   * only before the session, with nothing on the wire, while the debate layout is still the untouched
   * default: no stored layout (§18.9 ① — an edited / bridged layout keeps its seat), no moderator the
   * user chose (modChosen), no history entry's columns. Otherwise only `ready` is merged — a choice made
   * later never brings back a re-pick held off now. True when the columns were rebuilt (the caller renders).
   */
  function repickDebateSeat() {
    const prev = state.debateDefault;
    if (!prev || state.sending || state.sessionStarted) return false;
    const st = state.status || {};
    const next = repickSeat(prev, { providers: st.providers, catalogs: st.models, now: clock.now() });
    if (next === prev) return false;
    const stored = state.storedLayouts[MODE_DEBATE];
    const shown = layoutMode() === MODE_DEBATE;
    const untouched = !(stored && stored.length) && !(state.debatePrefs && state.debatePrefs.modChosen)
      && (!shown || (!state.layoutFromEntry && state.columnIds.join('\n') === prev.ids.join('\n')));
    if (!next.repicked || !untouched) { state.debateDefault = { ...prev, ready: next.ready }; return false; }
    state.debateDefault = next;
    return shown && applyLayout();
  }
  /**
   * A debate layout without a moderator seat (a stored layout saved before the seat existed, or the default
   * trio picked before the catalogs arrived) has one of its own AIs moderate — two debate (2026-12-03: ~29%
   * of the week's AI-moderated debates). Before the session, while the moderator is still the default one,
   * a seat column is ADDED instead (seatToAdd) so every AI on the page debates. The stored layout is not
   * written (the added seat is this conversation's, picked again by the next — resetSession) until the user
   * edits it; the user's removing the seat column (seatOff) ends it for good. No existing column changes its
   * role, so this may follow a late catalog (unlike the seat re-pick, §18.9 ⑥). True when the columns were
   * rebuilt (the caller renders).
   */
  function addDebateSeat() {
    if (layoutMode() !== MODE_DEBATE || state.layoutFromEntry || !seatAddable()) return false;
    return applyLayout(); // layoutIds adds the seat (seatToAddNow); same columns → nothing rebuilt
  }
  /** A seat may still be added: before the session, the user never removed one, the moderator is the default. */
  function seatAddable() {
    return !state.sending && !state.sessionStarted && !state.seatOff && !(state.debatePrefs && state.debatePrefs.modChosen);
  }
  /** The seat column to add to the seatless debate layout `ids` now (seatToAdd over the status), or null. */
  function seatToAddNow(ids) {
    if (!seatAddable()) return null;
    const st = state.status || {};
    return seatToAdd(ids, { providers: st.providers, catalogs: st.models, now: clock.now() });
  }
  /**
   * Back to the current tab's own layout (plan §17.6/§17.11 ③④): a tab switch before the session,
   * and every 새 대화 — so the columns a history entry brought (ensureLayout) never outlive its
   * session, and a layout write can only ever be the user's own edit of their own layout. Nothing
   * is rebuilt when the page already shows it (a column's gate / seed survive). Never while a send
   * is on the wire or a session is on screen (a live port's columns must not go — §17.11 ①).
   * True when the columns were rebuilt (the caller renders).
   */
  function applyLayout() {
    if (state.sending || state.sessionStarted || !state.status || !state.columns.size) return false;
    const want = layoutIds();
    // Same ids are not enough after a history entry (Codex U2 1R ①): its columns carry the entry's
    // models as the user's own (modelTouched), and the next render would re-key them and SAVE them
    // as the tab's layout. Fresh columns carry nothing of it.
    if (!state.layoutFromEntry && want.join('\n') === state.columnIds.join('\n') && !ctx.followPending()) return false;
    state.layoutFromEntry = false;
    closePicker(); // it sits inside a column about to go
    for (const id of [...state.columnIds]) removeColumn(id);
    for (const id of want) columnFor(id);
    return true;
  }
  /**
   * The page shows at least these columns (a loaded history entry's) — created when missing, next
   * to their service's column (else at the end); the page's order is kept; never more than MAX_COLUMNS in total (the page's own
   * non-participating columns go first when there is no room).
   */
  function ensureLayout(ids) {
    const wanted = ids.map(normalizeColId).filter(Boolean).filter((id, i, arr) => arr.indexOf(id) === i);
    const missing = wanted.filter((id) => !state.columns.has(id) || state.columns.get(id).id !== id);
    // Room for the missing ones: drop the page's non-participating columns from the end.
    while (missing.length && state.columnIds.length + missing.length > MAX_COLUMNS) {
      const victim = [...state.columnIds].reverse().find((id) => !wanted.includes(id) && !state.columns.get(id).participated);
      if (!victim) break;
      removeColumn(victim);
    }
    // The page keeps ITS order (2026-09-26 user feedback: loading a session reshuffled Claude /
    // ChatGPT / Gemini — the entry's key order is not the user's layout); a column the page did not
    // have goes right after the page's last column of the same service (a stored Opus column next
    // to Claude), else at the end.
    for (const id of missing) {
      if (!columnFor(id)) continue;
      const { provider } = parseColId(id);
      const rest = state.columnIds.filter((x) => x !== id);
      const at = rest.map((x) => parseColId(x).provider).lastIndexOf(provider);
      if (at >= 0) { rest.splice(at + 1, 0, id); state.columnIds = rest; }
    }
    for (const id of state.columnIds) columnsBox.insertBefore(state.columns.get(id).node, addColBtn); // DOM order = state order, the ＋ card last
    renderColumns();
  }
  /**
   * Every (provider, model) the page could show, vendor-grouped: Auto first, then the provider's
   * catalog (status.models[p]); `present` = a colId the page already has (the picker disables it).
   */
  /**
   * Every (provider, model) the picker offers, with `present` = the page already has that request.
   * A catalog without an Auto entry (ChatGPT) resolves `auto` to its DEFAULT model, so `p:auto` and
   * `p:<default>` are the SAME request: each counts as present when the other's column exists.
   */
  /** TRUE when the plan cannot run (provider, model) — lockedInCatalog over the current status's catalog (#1831). */
  function choiceLocked(provider, model) {
    if (model == null) return false;
    const list = state.status && state.status.models && Array.isArray(state.status.models[provider]) ? state.status.models[provider] : [];
    const entry = list.find((m) => m && typeof m === 'object' && m.id != null && String(m.id) === String(model)) || null;
    return lockedInCatalog(list, entry);
  }
  function columnChoices() {
    const st = state.status || {};
    const out = [];
    const has = (id) => state.columns.has(id) && state.columns.get(id).id === id;
    for (const p of COMPARE_PROVIDERS) {
      const list = st.models && Array.isArray(st.models[p]) ? st.models[p].filter((m) => m && typeof m === 'object') : [];
      const fallback = list.find((m) => m.default) || list[0];
      const autoAlias = fallback && fallback.id != null ? String(fallback.id) : null; // the model `auto` sends when the catalog has no Auto
      const models = [null, ...list.map((m) => (m.id == null ? null : String(m.id))).filter((id) => id !== null)];
      for (const model of models) {
        const id = colIdOf(p, model);
        const twin = autoAlias == null ? null : model == null ? colIdOf(p, autoAlias) : model === autoAlias ? colIdOf(p, null) : null;
        // `locked`: the plan cannot run it (#1831) — listed with 「· Pro 이상」, never picked or auto-added.
        const locked = choiceLocked(p, model);
        const entry = locked ? list.find((m) => m.id != null && String(m.id) === model) : null;
        out.push({ id, provider: p, model, label: model == null ? t('col_picker_auto') : modelLabelOf(p, model) + (entry ? lockedSuffix(entry, t) : ''), present: has(id) || (twin != null && has(twin)) || sentBySubstitute(state.columns.values(), p, model), locked });
      }
    }
    return out;
  }
  /**
   * 「＋ 열 추가」: a service the page does not show yet comes first (its `auto`), and only when every
   * service already has a column, the first (provider, model) not on the page — at the end
   * (columnFor holds the MAX_COLUMNS cap). The new column is scrolled into view: on a second grid
   * row it would otherwise sit below the fold with its ▾ list (2026-09-26 user feedback).
   */
  function addColumnByUser() {
    if (state.sessionStarted) return;
    const choices = columnChoices().filter((c) => !c.present && !c.locked);
    const shown = new Set(state.columnIds.map((id) => parseColId(id).provider));
    const choice = choices.find((c) => !shown.has(c.provider)) || choices[0];
    if (!choice) return;
    const col = columnFor(choice.id);
    if (!col) return; // past the cap
    renderColumns();
    updateControls();
    saveLayout();
    revealNode(col.node);
    track('column_add', { col: gaCol(col), n: state.columnIds.length });
  }
  /**
   * Scrolls a node into view when it is not (nearest edge, no jump when it already is); no-op without a layout engine.
   * 🔴 For what the USER just made appear (a column added, the feedback form a 👍/👎 opened, the review banner after
   * a 👍) — never for what appears on its own (an answer, the review banner after a round): that would yank the page
   * from under someone reading. scrollIntoView moves every scroll container between the node and the page (the
   * debate timeline, a column body, the document at ≤720px) — only as far as needed. Smooth unless reduced motion.
   */
  function revealNode(node) {
    if (!node || typeof node.scrollIntoView !== 'function') return;
    let reduce = false;
    try { reduce = !!(win && typeof win.matchMedia === 'function' && win.matchMedia(REDUCED_MOTION_MEDIA).matches); } catch { /* no matchMedia (tests) */ }
    try { node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' }); } catch { /* no layout engine */ }
  }
  ctx.revealNode = revealNode;
  /**
   * The head's ✕: before the session it removes the column (never the last one); in a session it
   * closes it (closeColumn) while another column stays visible, and is inert while a round is in
   * flight (state.sending, until ALL_DONE — the round's targets were fixed at the send).
   */
  function syncRemoveButton(col) {
    const label = t(state.sessionStarted ? 'col_close' : 'col_remove');
    col.removeBtn.title = label;
    col.removeBtn.setAttribute('aria-label', label);
    if (!state.sessionStarted) { col.removeBtn.hidden = state.columnIds.length <= 1; col.removeBtn.disabled = false; return; }
    col.removeBtn.hidden = col.node.hidden || allColumns().filter((c) => !c.node.hidden).length <= 1;
    col.removeBtn.disabled = state.sending;
  }
  /**
   * In-session ✕ (2026-09-26 user request — a loaded or running session could not drop a service):
   * the column is hidden for THIS conversation — every consumer that reads `node.hidden` (the live
   * set, the routing boxes, the round sweep) leaves it — while its thread stays in the saved entry
   * (snapshotSession stores participated columns, hidden or not). 새 대화 and a history load reopen
   * it (resetColumn). Nothing is sent or stored by the close itself.
   */
  function closeColumn(colId) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId || !state.sessionStarted || state.sending || col.node.hidden) return;
    if (allColumns().filter((c) => !c.node.hidden).length <= 1) return;
    if (state.pickerFor === colId) closePicker();
    if (state.focusedCol === colId) setColumnFocus(null);
    // A draft in the column's own box must not vanish with the column (Codex cmp-ui 1R): it joins
    // the dock's text — appended when the dock already holds some, since the stranded read-only
    // box updateControls keeps for a gone column would sit inside the hidden node.
    const draft = String(col.askInput.value || '').trim();
    if (draft) {
      const dockText = String(followup.input.value || '').trim();
      followup.input.value = dockText ? `${followup.input.value.replace(/\s+$/, '')}\n\n${col.askInput.value}` : col.askInput.value;
      autoGrow(followup.input);
      col.askInput.value = '';
      setColumnAsk(col, false);
    }
    col.closed = true;
    // Whether the routing set held it, so a reopen gives back exactly the user's choice (Codex cmp-fix 1R).
    col.closedTargeted = state.followupTargets.has(colId);
    col.node.hidden = true;
    state.followupTargets.delete(colId);
    updateControls();
    track('column_close', { col: gaCol(col), participated: col.participated ? 1 : 0 });
  }
  /** Columns ✕ closed in this conversation that were asked in it — the ones worth bringing back (a never-asked one would be an empty card). */
  const reopenableColumns = () => allColumns().filter((c) => c.closed && c.participated);
  /**
   * 「닫은 열 다시 열기」 (#1749 ①): every reopenable column is shown again, and back in the routing
   * set only if it was ticked when it was closed (closedTargeted) — a column the user had unticked
   * stays unticked. Judging by the set as it stands now read the remaining columns as 「전체」 and
   * re-ticked it (Codex cmp-fix 1R).
   */
  function reopenClosedColumns() {
    if (!state.sessionStarted || state.sending) return;
    const back = reopenableColumns();
    if (!back.length) return;
    for (const col of back) col.closed = false;
    renderColumns();
    for (const col of back) if (col.closedTargeted) state.followupTargets.add(col.id);
    updateControls();
    track('column_reopen', { n: back.length });
  }
  /** ✕: before the session, never the last column. */
  function removeColumnByUser(colId) {
    if (state.sessionStarted || state.columnIds.length <= 1) return;
    const col = state.columns.get(colId);
    if (!col || col.id !== colId) return;
    removeColumn(colId);
    if (state.pickerFor === colId) closePicker();
    renderColumns();
    updateControls();
    saveLayout();
    track('column_remove', { col: gaCol(col), n: state.columnIds.length });
  }
  /**
   * A picker's choice for a column (before the session): the same provider (the model picker) → a
   * model change (setColumnModel re-keys); another provider (the service picker: `p:auto`, or the
   * first free model of `p` when auto is taken) → the column is REPLACED at its place by a fresh
   * one (nothing of it is worth keeping before a send). A choice the page already has is refused.
   */
  function chooseColumn(colId, choice) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId || state.sessionStarted) return false;
    const next = colIdOf(choice.provider, choice.model);
    if (next !== col.id && state.columns.has(next) && state.columns.get(next).id === next) return false;
    // A model the plan cannot run is never chosen (#1831 1R #1) — whichever list or key led here.
    if (choiceLocked(choice.provider, choice.model)) return false;
    if (choice.provider === col.provider) {
      col.modelTouched = true;
      ctx.setFollow(col.id, choice.follow === true);
      if (choice.follow !== true) ctx.keepVersion(choice.model); // picked from a list that shows the newer ones: no notice about them (#4752)
      setColumnModel(col, choice.model);
      renderModelSelect(col);
    } else {
      const at = state.columnIds.indexOf(colId);
      closePicker(); // the popover sits inside the column about to go
      removeColumn(colId);
      const fresh = columnFor(next);
      if (!fresh) return false;
      state.columnIds = state.columnIds.filter((id) => id !== next);
      state.columnIds.splice(at, 0, next);
      const after = state.columnIds[at + 1] ? state.columns.get(state.columnIds[at + 1]).node : addColBtn;
      columnsBox.insertBefore(fresh.node, after);
      fresh.modelTouched = choice.model != null;
    }
    renderColumns();
    updateControls();
    saveLayout();
    track('column_change', { col: gaCol(state.columns.get(next)), n: state.columnIds.length });
    return true;
  }
  /**
   * Persists the layout (colIds in order) as the CURRENT TAB's — best effort, never awaited. Only a
   * pre-session edit calls it (add / remove / service or model pick, and the seed re-key of a
   * touched column), and the pre-session page always shows the tab's own layout (applyLayout).
   */
  function saveLayout() {
    if (state.relayMode) return; // an MCP run's columns are the defaults, not a choice
    if (state.sessionStarted) return; // a session's columns are the session's, never a tab's layout
    const mode = layoutMode();
    state.storedLayouts[mode] = state.columnIds.slice();
    const write = { [LAYOUT_KEYS[mode]]: state.columnIds.slice() };
    if (mode === MODE_DEBATE) {
      // The seat goes with its layout, in the same write; a removed seat column ends the default moderator
      // and no seat is added back (addDebateSeat). An added seat still on the page is stored like any seat.
      if (state.debateSeat && !state.columnIds.includes(state.debateSeat)) { state.debateSeat = null; state.seatOff = true; }
      else if (state.debateSeat) state.seatOff = false;
      state.debateAdded = null;
      state.storedSeat = state.debateSeat;
      write[DEBATE_SEAT_KEY] = state.debateSeat;
      write[DEBATE_SEAT_OFF_KEY] = state.seatOff;
    }
    syncWrite({ ...write, ...ctx.followForSave() });
  }
  /** One best-effort chrome.storage.sync write, never awaited. */
  function syncWrite(write) {
    if (!syncStorage || typeof syncStorage.set !== 'function') return;
    try { const r = syncStorage.set(write, () => { void (chrome && chrome.runtime && chrome.runtime.lastError); }); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* storage gone */ }
  }
  /** Reads both tabs' stored layouts once (before the first status); malformed → ignored. */
  function readLayout() {
    if (!syncStorage || typeof syncStorage.get !== 'function') return Promise.resolve();
    const valid = (v) => { const ids = Array.isArray(v) ? v.map(normalizeColId).filter(Boolean).filter((id, i, a) => a.indexOf(id) === i).slice(0, MAX_COLUMNS) : []; return ids.length ? ids : null; };
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        void (chrome && chrome.runtime && chrome.runtime.lastError);
        for (const [mode, key] of Object.entries(LAYOUT_KEYS)) state.storedLayouts[mode] = valid(v && v[key]);
        state.storedSeat = v && typeof v[DEBATE_SEAT_KEY] === 'string' ? normalizeColId(v[DEBATE_SEAT_KEY]) : null;
        state.seatOff = !!(v && v[DEBATE_SEAT_OFF_KEY] === true);
        state.follow = readFollow(v && v[MODEL_FOLLOW_KEY]);
        state.slowKeep = readSlowKeep(v && v[SLOW_KEEP_KEY]);
        resolve();
      };
      try { const r = syncStorage.get([...Object.values(LAYOUT_KEYS), DEBATE_SEAT_KEY, DEBATE_SEAT_OFF_KEY, MODEL_FOLLOW_KEY, SLOW_KEEP_KEY], done); if (r && typeof r.then === 'function') r.then(done, () => done(null)); } catch { done(null); }
    });
  }
  /** Drops a column from the page (its node, its record, its routing box). */
  function removeColumn(colId) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId) return;
    if (state.focusedCol === colId) setColumnFocus(null); // a wide column that goes takes the focus mode with it
    state.columns.delete(colId);
    state.columnIds = state.columnIds.filter((id) => id !== colId);
    state.followupTargets.delete(colId);
    if (col.node.parentNode) col.node.parentNode.removeChild(col.node);
  }
  /** The gate a column shows before it takes part (gateKindFor over its provider's status), null once it participated. */
  function columnGateKind(col) {
    if (col.participated) return null;
    const providers = state.status && state.status.providers;
    return gateKindFor((providers && providers[col.provider]) || { permitted: false, loggedIn: null });
  }
  /**
   * The column a 「같은 계정」 chip points at, or null = no chip: the first column of the same account
   * (firstAccountColumnOf, #2054 ③), or — while the provider is gated — the provider's first column, where
   * the gate is. One rule for showing the chip (renderColumns) and for its click.
   */
  function sharedTarget(col) {
    const first = columnGateKind(col) ? firstColumnOf(col.provider) : firstAccountColumnOf(col);
    return first && first !== col ? first : null;
  }
  function renderColumns() {
    const st = state.status;
    if (!st || !st.providers) return;
    ensureDefaultColumns();
    // Visibility first, for every column: firstColumnOf (below) picks the first VISIBLE column of a
    // service, so a later column's state must be settled before an earlier one asks.
    for (const col of allColumns()) col.node.hidden = (state.excludeSrc && col.provider === src) || col.closed;
    for (const col of allColumns()) {
      const p = col.provider;
      if (col.node.hidden) continue;
      renderModelSelect(col);
      renderPickerLabel(col);
      ctx.renderLatest(col);
      col.pickerBtn.hidden = state.sessionStarted && !col.modelKnown;
      syncRemoveButton(col);
      syncServiceButton(col);
      syncFocusButton(col);
      // Account-level state on the FIRST column of the account only (cmp-columns §0): plan pill, gauges.
      // A sibling shows the shared-account chip in that slot instead. Two Claude columns sending to
      // different claude.ai orgs are two accounts (#2054 ③): each shows its own org's pill and gauges.
      // The gate (permission / sign-in) is the provider's — on its first column only, as before; while the
      // provider is gated nothing is sent to any org, so its columns are one account again (the chip points at the gate).
      const kind = columnGateKind(col); // once a session has started the column shows the conversation; the gate only applies before
      const providerFirst = firstColumnOf(p);
      const gateSibling = providerFirst && providerFirst !== col;
      const sibling = !!sharedTarget(col);
      if (sibling) { col.plan.hidden = true; col.usageRow.hidden = true; clear(col.usageRow); }
      else renderPlan(col);
      col.shared.hidden = !sibling; // for the whole session — the plan / gauges stay first-column-only (Codex integration #5)
      if (sibling) col.shared.textContent = t('col_shared', PROVIDER_META[p].label);
      if (col.participated) continue;
      if (kind && gateSibling) { clear(col.body); col.gate = null; setBadge(col, null); } // the gate itself sits on the provider's first column; the chip says where
      else if (kind) renderColumnGate(col, kind);
      else if (state.sessionStarted) renderColumnGate(col, GATE_JOINED); // signed in too late to join (SW: FOLLOWUP targets only participants)
      else { clear(col.body); col.gate = null; setBadge(col, null); }
    }
    for (const col of allColumns()) if (!col.node.hidden) ctx.renderSlow(col); // after every column's model is settled: it asks what the others send
    addColBtn.hidden = state.sessionStarted || state.columnIds.length >= MAX_COLUMNS;
  }
  /**
   * Focus mode (열 포커스, 2026-09-21 user decision A — in place, no DOM moves): `state.focusedCol`
   * names the column shown at full width; every other column is a 48px rail (compare.css ── focus ──:
   * `is-focus` on the root, `is-focused` on the column). Page-local, never stored; entered only once
   * the session started (the hero has nothing to widen — `is-hero` and `is-focus` never meet) and
   * left by ⤡ / Escape / a rail click (moves it) / 새 대화 / the focused column's removal.
   * `colId` null (or unknown) = back to the grid.
   */
  function setColumnFocus(colId) {
    const target = colId ? state.columns.get(colId) : null;
    const next = state.sessionStarted && target && target.id === colId ? colId : null;
    if (next === state.focusedCol) return;
    const prev = state.focusedCol;
    state.focusedCol = next;
    root.classList.toggle(FOCUS_CLASS, !!next);
    for (const col of state.columns.values()) { col.node.classList.toggle('is-focused', col.id === next); syncFocusButton(col); }
    // Columns that were rails (display:none bodies) lost their scroll offsets while hidden; once the
    // layout is back, put each one where the reader left it — following columns to their end, a
    // scrolled-up / anchored one keeps its place and its pill (the DONE rule, port.js) (후속 3).
    raf(() => {
      for (const col of state.columns.values()) {
        if (col.id === next || !col.body) continue;
        if (!col.followAnchored && !col.userScrolledUp) scrollColumnToEnd(col); else syncJumpButton(col);
      }
    });
    if (next) track('col_focus', { provider: target.provider, on: 1 });
    else track('col_focus', { provider: parseColId(prev).provider, on: 0 });
  }
  /** ⤢ / ⤡: focus this column, or back to the grid when it is the focused one. */
  function toggleColumnFocus(colId) { setColumnFocus(state.focusedCol === colId ? null : colId); }
  /** The head's ⤢ button: hidden before the session; ⤡ + 「원래 크기로」 on the focused column. */
  function syncFocusButton(col) {
    const focused = state.focusedCol === col.id;
    col.focusBtn.hidden = !state.sessionStarted;
    col.focusBtn.textContent = focused ? '⤡' : '⤢';
    const label = t(focused ? 'col_unfocus' : 'col_focus');
    col.focusBtn.title = label;
    col.focusBtn.setAttribute('aria-label', label);
    col.focusBtn.setAttribute('aria-pressed', focused ? 'true' : 'false');
  }
  /** Some column is gated, or the extension itself is signed out — a status re-read could change something. */
  function anyGate() {
    const st = state.status;
    if (!st || !st.providers) return false;
    if (!st.loggedIn) return true;
    return COMPARE_PROVIDERS.some((p) => gateKindFor(st.providers[p]) !== null);
  }
  /**
   * 「아직 로그인된 AI가 없어요」 (login guidance #4): the extension is signed in and the status loaded,
   * but no provider can be sent to. Never over another notice — the extension-login / error
   * notices refreshStatus put up first win; the source exclusion does not count (that is a choice).
   */
  function syncZeroTargetsNotice() {
    const st = state.status;
    if (!st || !st.providers || !st.loggedIn || state.notice) return;
    if (sendableTargets(st, src, false).length === 0) showNotice('info', [t('no_ai_signed_in')], null, NOTICE_OWNER_STATUS);
  }

  // ── column thread · activity panel · port / streaming ──
  // These slices live in ui/compare/column-thread.js (the turns of a column body, paint / follow,
  // the action row, the per-column composer, retry, error copy), ui/compare/activity.js (the
  // process panel above an answer) and ui/compare/port.js (the session port, every SW message,
  // the keepalive, beginSend / finishSend) — installed above (installColumnThread / installActivity /
  // installPort). Their column DOM and mount-time listeners stay in this file.

  /** Participating, visible columns — the follow-up routing's universe. */
  const liveColumns = () => allColumns().filter((c) => c.participated && !c.node.hidden); // page order (a re-keyed column keeps its place)
  ctx.liveColumns = liveColumns;
  /**
   * A lost port is survivable (D3) only for a session whose SEND carried saveHistory:true — the
   * provider conversations still exist — and only through a column that reported a continuation
   * (DONE.continuation). An incognito session, or one lost before any DONE, has nothing to resume.
   */
  // #1985: any KEPT provider makes the session resumable — an incognito provider's columns hold no
  // continuation (port.js keeps one per kept provider only) and fall out through columnDead.
  const canResume = () => state.sessionStarted && state.sessionEnded && SAVE_PROVIDERS.some((p) => keptFor(state.sessionSaveBy, p)) && liveColumns().some((c) => !!c.continuation);
  ctx.canResume = canResume;
  /** A participating column the session can no longer reach: its port is gone (or was replaced by a resume) and it never reported a continuation. */
  const columnDead = (col) => (state.sessionEnded || state.resumed) && !col.continuation;
  ctx.columnDead = columnDead;
  /**
   * A participating column stuck behind a sign-in / permission gate (3R #6): it errored with a
   * gate code and no status read since has found it sendable (col.gateCleared). ONE predicate for
   * every surface that would otherwise contradict the hidden retry — the C4 button, the routing
   * boxes / followupPlan, and the C5 judge candidates (worker-3's answeredColumns). Its earlier
   * answer stays what it is (copyable, attachable as evidence); only new sends are off.
   */
  // A gate is a PROVIDER fact: one column of the provider stuck behind it gates every column of that provider (cmp-columns §0).
  const providerUnresolvedGate = (p) => allColumns().some((col) => col.provider === p && col.status === 'error' && GATE_CODES.has(col.errorCode) && !col.gateCleared);
  ctx.providerUnresolvedGate = providerUnresolvedGate;
  /** Live columns a follow-up may be routed to: participating, visible, not behind an unresolved gate. */
  const routableColumns = () => liveColumns().filter((c) => !providerUnresolvedGate(c.provider));
  ctx.routableColumns = routableColumns;
  // Follow-ups need the same login the first send needed: a 401/403 on a follow-up consume flips
  // `loggedIn` to false and must stop the next click too (Codex #5). And no port ⇒ no session —
  // unless the session can be resumed on a new one (canResume).
  // Everything a follow-up needs except being signed in — split out so a kept session opened while
  // logged out can say 「log in to continue」 instead of being treated as over (#2012).
  // #3275 U2b (R2-B1): a Slack cross-check page takes ONE send — no follow-up of any kind (the composers, a column's
  // retry, 요약·비교) is offered; the SW would refuse it (`busy`) with an error over the finished run. In the shared
  // half, so both readings below (#2012) agree.
  const followableIfLoggedIn = () => (!state.cseMode || state.runDebate) && state.sessionStarted && !state.disabled && ((!state.sessionEnded && !!state.port) || canResume());
  const loggedIn = () => !!(state.status && state.status.loggedIn);
  const canFollowUp = () => loggedIn() && followableIfLoggedIn();
  ctx.canFollowUp = canFollowUp;
  ctx.followUpNeedsLogin = () => !loggedIn() && followableIfLoggedIn();

  /**
   * { targets, skipped } for the current follow-up routing set (AC21 + item 2). Every participant
   * checked (「전체」) keeps today's rule: columns whose error a resend cannot cure (sign-in,
   * provider limits, timeouts) are skipped — but a lost TAB is cured by the resend itself (the SW
   * prepares FOLLOWUP with mayOpenTab:true and re-opens it), so those stay in; their error copy
   * tells the user exactly that. A column the user STOPPED, or one restored from history with an
   * error line, stays in too (FOLLOWUP_RESEND_CODES, #1746). A partial set sends to exactly the checked columns (an errored
   * one is retried). On a lost-but-resumable session (D3) only columns holding a continuation can
   * be sent to; the other checked ones are skipped with 「건너뜀」. Zero checked → no targets.
   */
  // threadless / resendable: ui/compare/round-footer.js (one resend rule for followupPlan and the round-footer chips).
  function followupPlan() {
    if (!canFollowUp()) return { targets: [], skipped: [] };
    const live = liveColumns();
    const routable = routableColumns();
    const checked = routable.filter((c) => state.followupTargets.has(c.id));
    let targets;
    let skipped;
    // 「전체」 = every routable column checked; the AC21 sweep still runs over every live column, so
    // a gated one is skipped with 「건너뜀」 like any other non-retriable error (3R #6).
    if (checked.length === routable.length) {
      targets = live.filter(resendable);
      skipped = live.filter((c) => !resendable(c));
    } else {
      targets = checked.filter((c) => !threadless(c));
      skipped = checked.filter(threadless);
    }
    // Lost-but-resumable, or already resumed: a column without a continuation has no client
    // behind it any more (batch-3 Codex #1) — skipped, never sent to as a fresh conversation.
    if (canResume() || state.resumed) {
      skipped = [...skipped, ...targets.filter((c) => columnDead(c))];
      targets = targets.filter((c) => !columnDead(c));
    }
    return { targets: targets.map((c) => c.id), skipped: skipped.map((c) => c.id) };
  }

  /**
   * Routing boxes: 「전체」 + every participating column, one checkbox each; the set is pruned to
   * the columns that still exist. The input NODES are reused whenever the choice set is
   * unchanged — rebuilding them on every `change` replaced the focused input and broke keyboard
   * navigation (Codex 1R #1); only `checked` / `disabled` are updated in place. 「전체」 is checked
   * exactly when every column is.
   */
  function renderFollowupTargets() {
    const live = liveColumns();
    const routable = routableColumns();
    const choices = [[FOLLOWUP_ALL, t('followup_target_all'), null]];
    for (const col of live) choices.push([col.id, colLabel(col), col.provider]);
    // The set is pruned to what can be routed to: a column behind an unresolved gate leaves it
    // (its box is disabled and says why — 3R #6), a vanished column too.
    state.followupTargets = new Set(routable.map((c) => c.id).filter((id) => state.followupTargets.has(id)));
    const all = routable.length > 0 && state.followupTargets.size === routable.length;
    // Same choices, same nodes, in every instance; each instance's boxes carry their own name.
    for (const { select, radioName } of composers) {
      const existing = Array.from(select.querySelectorAll('input'));
      // A column's label follows its model (an in-session pick) — a changed label rebuilds too.
      const same = existing.length === choices.length && existing.every((input, i) => input.value === choices[i][0] && input.getAttribute('data-label') === choices[i][1]);
      if (!same) {
        clear(select);
        for (const [v, label, provider] of choices) {
          const item = el('label', 'cmp-seg-item' + (provider ? '' : ' cmp-seg-item-all'));
          const input = el('input');
          input.type = 'checkbox';
          input.name = radioName;
          input.value = v;
          input.setAttribute('value', v);
          input.setAttribute('data-label', label);
          item.appendChild(input);
          const text = el('span', 'cmp-seg-label');
          if (provider) text.appendChild(dot(provider));
          text.appendChild(el('span', null, label));
          item.appendChild(text);
          select.appendChild(item);
        }
      }
      for (const input of select.querySelectorAll('input')) {
        const boxCol = input.value !== FOLLOWUP_ALL ? state.columns.get(input.value) : null;
        const gated = !!boxCol && providerUnresolvedGate(boxCol.provider);
        input.checked = input.value === FOLLOWUP_ALL ? all : state.followupTargets.has(input.value);
        input.disabled = state.sending || gated;
        // The gate reason on the segment (the label wraps the input): sign in / allow access on the column first.
        if (input.parentNode) { if (gated) input.parentNode.title = t('followup_target_gated', PROVIDER_META[boxCol.provider].label); else input.parentNode.removeAttribute('title'); }
      }
    }
  }
  /** The bottom caption: 「전체」, the checked labels (`Claude + Gemini`), or the pick-one hint. */
  function followupTargetText() {
    const routable = routableColumns();
    const checked = routable.filter((c) => state.followupTargets.has(c.id));
    if (routable.length && checked.length === routable.length) return t('followup_target_all');
    if (!checked.length) return t('followup_target_none');
    return checked.map((c) => colLabel(c)).join(' + ');
  }

  /** The composers' placeholder: the debate's shorter one while the bar is folded (#1819 — one line at 420px). */
  ctx.syncComposerPlaceholders = () => syncComposerPlaceholders(); // debate.js renderBar (#1852)
  function syncComposerPlaceholders() {
    const debating = ctx.debateActive();
    // The short wording is for the eye at a narrow width only; the accessible name keeps the full one.
    // #1852: while the AI moderator waits for the user's answer, the box says so.
    const asked = debating && !!(ctx.debateAsked && ctx.debateAsked());
    const full = t(asked ? 'debate_answer_placeholder' : debating ? 'debate_followup_placeholder' : 'followup_placeholder');
    for (const c of composers) {
      c.input.placeholder = asked ? full : t(debating ? (topbarFolded ? 'debate_followup_placeholder_short' : 'debate_followup_placeholder') : 'followup_placeholder');
      c.input.setAttribute('aria-label', full);
    }
  }
  function updateControls() {
    // A counted quota at 0 disables every send (the dock, the follow-up composers, the per-column
    // inputs) through the ONE predicate the retry / Auto rows and the 「요약·비교」 button already read
    // — quotaExhausted() (plan compare-quota-premium §3 U3). Drafting stays possible; only the
    // send waits, like it does while a round streams. The server's 429 remains the backstop.
    const exhausted = quotaExhausted();
    // 🔴 `linkReading` blocks the send (Codex 3/3 1R blocker 3): sending while the conversation is
    // still being read asked all three columns the question WITHOUT the context — the round that
    // the chip promised would continue a conversation was a plain one, and the late LINK_OK then
    // built a receipt for a session already under way.
    // The debate tab's opening carries the tray (#1961), so the tray's gates — a read in flight, a
    // column that takes files — are its too, beside its own reasons (debateStartProblem).
    const inDebateTab = debateTab();
    const debateHeld = inDebateTab && !!ctx.debateStartProblem();
    // #1838: a column still waiting on site access counts as a target for the BUTTON — pressing it
    // is what asks for the access (sendInitial). The crosscheck tab only; the debate tab's roster
    // rules (debateStartProblem) decide there.
    // With a file attached, only a pending column that can TAKE the file counts (Codex 1R follow-up:
    // granting access for a site with no upload path ended in a send with no target).
    const pendingProviders = inDebateTab ? [] : ctx.permissionPendingProviders();
    const pendingCols = ctx.allColumns().filter((c) => pendingProviders.includes(c.provider) && !c.closed).map((c) => c.id);
    const permissionPending = attachableTargets(pendingCols).length > 0;
    const trayOk = !attachBusy() && (attachableTargets(roundTargetsNow()).length > 0 || permissionPending);
    const canSend = !state.sending && !state.permissionAsking && !state.sessionStarted && !exhausted && !state.linkReading && !debateHeld && currentQuestion().length > 0 && trayOk;
    sendBtn.disabled = !canSend;
    sendBtn.textContent = state.sending ? t('sending') : t(inDebateTab ? 'debate_start_btn' : 'send');
    const addLabel = t(inDebateTab ? 'debate_add_participant' : 'col_add');
    if (addColBtn.textContent !== addLabel) addColBtn.textContent = addLabel;
    const qHolder = t(inDebateTab ? 'debate_topic_placeholder' : 'question_placeholder');
    if (qInput.placeholder !== qHolder) { qInput.placeholder = qHolder; qInput.setAttribute('aria-label', qHolder); }
    excludeLabel.hidden = !src || inDebateTab;
    qCard.classList.toggle('is-quota-exhausted', exhausted);
    for (const c of composers) c.section.classList.toggle('is-quota-exhausted', exhausted);
    // Once the session started the question composer leaves the dock (its whole section: the
    // textarea, the action row with the toggles, the send button) — the follow-up composer is the
    // dock's face from here (finding B), the topbar chip still says where the question came from,
    // and the columns show who got it (the bubble at the top of each thread).
    sendBtn.hidden = state.sessionStarted;
    controls.hidden = state.sessionStarted;
    qCard.hidden = state.sessionStarted;
    // The question is on the wire from the first click: locked (readOnly keeps focus and the
    // caret, unlike disabled) until the round settles — CONSUME_FAIL unlocks, CONSUME_OK freezes.
    qInput.readOnly = state.sending || state.sessionStarted;
    // Locked from the first click: flipping it while consume is pending would hide a column that
    // is already being sent to (Codex #10).
    excludeInput.disabled = state.sessionStarted || state.sending;
    incognitoInput.disabled = state.sessionStarted || state.sending;
    syncSaveHistory();
    // Model pills lock while a send is in flight (addendum) — the choice was already put on the wire.
    for (const col of state.columns.values()) { col.modelSelect.disabled = state.sending; syncModelHint(col); }
    // A session to leave is what makes 새 대화 meaningful (also the way out of a dead session).
    newChatBtn.disabled = !state.sessionStarted;
    const reopenable = state.sessionStarted ? reopenableColumns().length : 0;
    reopenBtn.hidden = reopenable === 0;
    reopenBtn.disabled = state.sending;
    if (reopenable) reopenBtn.textContent = t('reopen_closed', reopenable);
    for (const col of state.columns.values()) {
      renderColumnActions(col);
      // #4752: the version notice and the 「· 최신」 mark are pre-session only — gone from the first click.
      if (state.sending || state.sessionStarted) { ctx.renderLatest(col); renderPickerLabel(col); ctx.renderSlow(col); }
      col.pickerBtn.hidden = state.sessionStarted && !col.modelKnown;
      col.pickerBtn.disabled = state.sending;
      syncRemoveButton(col);
      syncServiceButton(col);
      syncFocusButton(col);
    }
    addColBtn.hidden = state.sessionStarted || state.columnIds.length >= MAX_COLUMNS;
    if (state.pickerFor && (state.sending || (state.sessionStarted && (state.pickerKind === 'service' || !state.columns.get(state.pickerFor).modelKnown)))) closePicker();
    syncCopyAll();
    syncSummaryButton();
    ctx.syncShareButton();
    for (const c of composers) c.section.hidden = !state.sessionStarted;
    // The per-column input on every column that can take a follow-up of its own; a column that
    // stopped qualifying hides the whole thing — its open state and draft are kept, so a column
    // that comes back (a resume, a cleared gate) shows the composer as the user left it. Its
    // textarea is inert while a round is in flight, like the dock's send.
    // A draft must never vanish (Codex layout 1R #1): when the column is gone for good (dead —
    // port lost without a continuation —, behind a gate, hidden) while its composer holds text,
    // the text moves into the dock's textarea if that is empty (the routing set is left alone:
    // the user sees the words and re-targets); otherwise the column box stays on screen, read-only
    // (copyable) until 새 대화 or the column comes back. The transient "no port yet" moment of a
    // port loss is not a reason (columnDead needs sessionEnded, set right after).
    for (const col of state.columns.values()) {
      const askable = columnAskable(col);
      const draft = String(col.askInput.value || '').trim();
      const gone = !askable && !!draft && (columnDead(col) || providerUnresolvedGate(col.provider) || col.node.hidden);
      if (gone && !String(followup.input.value || '').trim()) {
        followup.input.value = col.askInput.value;
        autoGrow(followup.input);
        col.askInput.value = '';
        setColumnAsk(col, false);
      }
      const stranded = gone && !!String(col.askInput.value || '').trim();
      if (stranded) setColumnAsk(col, true);
      col.ask.hidden = !askable && !stranded;
      col.ask.classList.toggle('is-stranded', stranded);
      col.askTab.hidden = stranded;
      col.askInput.readOnly = stranded;
      col.askColBtn.hidden = !askable;
      col.askColBtn.disabled = state.sending || exhausted;
      col.askInput.disabled = state.sending && !stranded;
    }
    if (state.sessionStarted) {
      renderFollowupTargets();
      // Drafting is allowed while a round streams (the textarea stays enabled); only the send
      // waits for the round to settle.
      // An attached file that no participating column can take leaves nothing to send to (#1617) —
      // the same "no targets" the routing boxes produce when they are all unticked.
      const noTargets = attachableTargets(followupPlan().targets).length === 0 || attachBusy();
      const canType = canFollowUp();
      const targetText = followupTargetText();
      for (const c of composers) {
        c.btn.disabled = state.sending || noTargets || exhausted;
        c.input.disabled = !canType;
        if (c.caption) c.caption.textContent = targetText;
      }
    }
    // 「토론 모드」 (#1769): the setup block before the session; in a debate session the dock is the
    // debate's — no routing boxes (the orchestrator picks the column), no 📎 (only the opening
    // carries the tray, #1961), no 「요약·비교」 (it compares one round's answers), and the send stays
    // enabled while an AI speaks (the words are queued for after its turn).
    ctx.renderDebateSetup();
    const debating = ctx.debateActive();
    syncComposerPlaceholders();
    for (const c of composers) {
      c.meta.hidden = debating;
      c.attachBtn.hidden = debating;
      // A debate has no 「follow-up question」: the button says what it does there (#1818 ①).
      const sendText = t(debating ? 'send' : 'followup_send');
      if (c.btn.textContent !== sendText) c.btn.textContent = sendText;
      if (debating && state.sessionStarted) {
        c.btn.disabled = exhausted || !canFollowUp();
        if (c.caption) c.caption.textContent = '';
      }
    }
    if (debating || inDebateTab) summaryBtn.hidden = true;
    ctx.renderDebateBar();
    ctx.renderModeTabs();
    syncModeHeading();
    ctx.renderRoundFooter();
    ctx.syncSummaryCards();
    // Last: the tray reads the targets this pass just settled, so unticking the only column that
    // takes files repaints the note in the same frame that disables the button.
    renderAttachment();
    recomputeReadiness();
  }
  /**
   * #2418: the ONE place the readiness strip's facts are recomputed — from the state as it is, never
   * a status re-read. Called at the end of updateControls(), which every change it depends on already
   * runs through: a status read (readStatus), 원본 제외, a column added / removed / replaced, a tab
   * switch (modeChanged), the session starting or being reset. One caller, so no path can go stale.
   */
  function recomputeReadiness() {
    state.readiness = computeReadiness(state.status, allColumns(), state.excludeSrc, src);
    state.readinessShown = readinessVisible({ readiness: state.readiness, status: state.status, crosscheckTab: !ctx.debateChosen(), sessionStarted: state.sessionStarted, disabled: state.disabled, armOn: state.onboardArm === ONBOARD_ARM_ON });
    ctx.renderReadiness();
    ctx.syncPermissionGates(); // v2 gate words follow a refusal / the session starting without a full renderColumns (Codex R1 후속)
  }

  /**
   * The page's tab changed (debate.js applyMode / followEntry, plan §17): what differs between the
   * rooms before a session — the empty state, 원본 제외 (a debate has no 「original」: a column it
   * hid would silently leave the cast, so it is let go), a link OFFER (never consent) — then the
   * controls. The tray is kept and shown in both rooms (#1961 — the debate's opening carries it).
   */
  function modeChanged() {
    if (debateTab()) {
      if (state.excludeSrc) { state.excludeSrc = false; excludeInput.checked = false; }
      if (state.linkOffer) state.linkOffer = null;
    }
    // Each tab has its own columns (plan §17.6) — rebuilt here only before a session with nothing
    // on the wire (applyLayout refuses otherwise: a loaded entry keeps its columns, §17.11 ⑤).
    if (applyLayout()) syncWaitTimer();
    renderColumns();
    if (!state.sessionStarted) { renderExampleChips(); renderExamplesIntro(); }
    updateControls();
  }
  /** The heading and the document title follow the mode on screen; the h1 hides behind the tabs while they show. */
  function syncModeHeading() {
    const debating = !ctx.debateModeTabs.hidden && ctx.debateMode() === MODE_DEBATE;
    const text = t(debating ? 'heading_debate' : 'heading');
    if (heading.textContent !== text) heading.textContent = text;
    heading.classList.toggle('cmp-sr-only', !ctx.debateModeTabs.hidden);
    const title = t(debating ? 'page_title_debate' : 'page_title');
    if (doc.title !== title) doc.title = title;
  }

  /**
   * New chat: abort what is in flight, drop the port (the SW disposes the session's temporary
   * conversations on disconnect), and return every piece of page state to what a fresh load has —
   * except the status answer, which is re-read (gates, quota) rather than assumed.
   */
  function resetSession() {
    // No session → nothing to leave; the guard is repeated here so a stale-enabled button cannot
    // tear down a first SEND that is still waiting for its CONSUME_OK.
    if (state.disabled || !state.sessionStarted) return;
    closeViewer(); // the image on show belongs to the session being left
    ctx.closeShareDialog(); // so is the share dialog
    track('new_chat', { rounds: state.rounds, resumable: canResume() });
    if (state.sending && state.port) { try { state.port.postMessage({ type: 'ABORT' }); } catch { /* port already gone */ } }
    closePort();
    // A debate took no file after its opening (attachLocked), so a tray still holding one is what the
    // user left before it — or before opening it from the history — and it outlives the debate
    // (#1961). A cross-check session's tray is its own and goes with it, as it always has.
    const keepTray = ctx.debateActive();
    ctx.debateReset(); // before anything re-renders: the page is the columns again
    state.debateDefault = null; // the next conversation's default layout is picked afresh (plans / catalogs may have arrived)
    state.debateAdded = null; // and so is a seat added to a stored seatless layout (addDebateSeat)
    state.sending = false;
    state.sessionStarted = false;
    state.sessionEnded = false;
    state.resumed = false;
    state.resuming = false;
    state.idleEnded = false;
    state.sessionSaveBy = null; // the switch keeps the user's last choice; the next SEND fixes it again
    ctx.resetCrossConsent(); // #1985: a cross consent is this conversation's only
    // A bridged debate's map (#1976 R6) was for ITS conversation: the next one starts from the preference.
    if (state.saveByOnce) { state.saveByOnce = false; state.saveTouched = false; seedSaveBy(); }
    state.question = '';
    state.pendingFollowup = '';
    state.roundTargets = [];
    state.rounds = 0;
    state.roundSeq = 0;
    state.roundInFlight = null;
    state.activeRound = null;
    state.firstRound = null;
    state.footerRound = null;
    state.footerShownRound = null;
    state.autoSummaryTried = new Set();
    if (ctx.resetSuggest) ctx.resetSuggest(); // #2026: round ids restart — row 1 and its once-per-round record belong to the session left
    state.autoSkipNote = null;
    state.roundStartedAt = null;
    state.sessionId = null;
    state.frozenDebate = false;
    state.followupTargets = new Set();
    state.pendingFollowupCol = null;
    state.summaryPending = null;
    state.judgeChoice = null;
    setColumnFocus(null); // before sessionStarted is read again: the grid comes back with the hero
    closeSummaryPop();
    closeHistoryPanel();
    syncHistoryButton(null); // count re-read from the last good list (Codex hist 1R #9)
    statusEpoch++; // a status answer asked before the reset describes the old session
    ctx.releaseOutputImages(); // the answer images' originals belonged to the session being left (#1695)
    for (const col of state.columns.values()) resetColumn(col);
    applyLayout(); // the tab's own layout — not the columns a loaded entry brought (plan §17.11 ③)
    renderColumns(); // a column closed in the session is back (resetColumn cleared `closed`)
    releasePrompt();
    clearCopyFeedback();
    for (const c of composers) { c.input.value = ''; autoGrow(c.input); }
    if (!keepTray) {
      state.attachError = null;
      clearAttachment(); // 새 대화 starts empty in every sense — the file belonged to the session that just ended
    }
    clearNotice();
    stopBtn.disabled = true;
    syncWaitTimer();
    updateControls();
    qInput.focus();
    refreshStatus();
  }

  // ── local history (recent sessions) ──
  // The slice lives in ui/compare/history.js (installHistory, installed above): storage, the
  // cross-tab lock, snapshot / fit / persist, the validated read, the list and loadSession. The
  // panel DOM below and its wiring stay here (DOM order and mount-time listeners are this file's).
  // The panel: a small dialog under the topbar listing the entries newest first — question preview,
  // when, which providers — each with its own 「삭제」, and 「모두 삭제」 at the bottom.
  const historyPanel = el('div', 'cmp-history');
  historyPanel.id = 'cmp-history-panel';
  historyPanel.hidden = true;
  historyPanel.setAttribute('role', 'dialog');
  historyPanel.setAttribute('aria-label', t('history_title'));
  const historyHead = el('div', 'cmp-history-head');
  historyHead.appendChild(el('span', 'cmp-history-title', t('history_title')));
  // Search (chathub batch 1, C2): filters the cached list over the question AND every stored turn
  // — a keyword that only appears in an answer still finds the conversation. Debounced; never a
  // storage read per keystroke. Esc keeps closing the panel (the document handler sees it bubble).
  const historySearch = el('input', 'cmp-history-search');
  historySearch.type = 'search';
  historySearch.id = 'cmp-history-search';
  historySearch.placeholder = t('history_search_placeholder');
  historySearch.setAttribute('aria-label', t('history_search_placeholder'));
  historySearch.setAttribute('autocomplete', 'off');
  historyHead.appendChild(historySearch);
  const historyClearBtn = el('button', 'cmp-btn cmp-btn-sm cmp-history-clear', t('history_clear'));
  historyClearBtn.type = 'button';
  historyHead.appendChild(historyClearBtn);
  historyPanel.appendChild(historyHead);
  const historyList = el('div', 'cmp-history-list');
  historyPanel.appendChild(historyList);
  // The note: incognito is never stored, and an answer is stored (so searchable) only up to its clip.
  const historyNote = el('p', 'cmp-history-note', `${t('history_incognito_note')} ${t('history_search_note', HISTORY_TEXT_MAX.toLocaleString())}`);
  historyPanel.appendChild(historyNote);
  // 「내 공유 링크」 (share-ON batch review 1R ①): the always-reachable door to the public links this
  // account made — list and delete — independent of the conversation on screen. share.js decides
  // when it shows (syncMySharesEntry) and opens the dialog in manage mode.
  const historySharesBtn = el('button', 'cmp-btn cmp-btn-sm cmp-history-shares');
  historySharesBtn.appendChild(ctx.linkIcon());
  historySharesBtn.appendChild(el('span', null, t('share_mine')));
  historySharesBtn.type = 'button';
  historySharesBtn.id = 'cmp-history-shares';
  historySharesBtn.hidden = true;
  historySharesBtn.addEventListener('click', () => { closeHistoryPanel(); ctx.openMyShares(historyBtn); });
  historyPanel.appendChild(historySharesBtn);
  // #2081: the server-sync switch + 「서버 기록도 삭제」, always reachable here (history-sync.js decides when it shows).
  if (ctx.historySyncPanelControls) historyPanel.appendChild(ctx.historySyncPanelControls());
  root.appendChild(historyPanel);
  Object.assign(ctx, { historyPanel, historyHead, historySearch, historyClearBtn, historyList, historyNote, historySharesBtn });
  let historySearchTimer = null;
  historySearch.addEventListener('input', () => {
    if (historySearchTimer != null) clock.clearTimeout(historySearchTimer);
    historySearchTimer = clock.setTimeout(() => { historySearchTimer = null; paintHistoryList(); }, HISTORY_SEARCH_DEBOUNCE_MS);
  });
  historyBtn.addEventListener('click', () => { if (historyPanel.hidden) openHistoryPanel(); else closeHistoryPanel(); });
  historyClearBtn.addEventListener('click', clearHistory);
  if (typeof doc.addEventListener === 'function') {
    // Escape leaves focus mode — only when nothing else owns the key: a picker / column composer
    // Escape arrives defaultPrevented, the history panel and the summary popover are checked here
    // (this listener runs before theirs — registration order).
    doc.addEventListener('keydown', (e) => {
      if (!e || e.key !== 'Escape' || !state.focusedCol || e.defaultPrevented) return;
      if (state.pickerFor || !historyPanel.hidden || !summaryPop.hidden) return;
      setColumnFocus(null);
    });
    doc.addEventListener('keydown', (e) => { if (e && e.key === 'Escape' && !historyPanel.hidden) closeHistoryPanel(); });
    // Focus mode is a ≥721px layout (compare.css ── focus ──): when the viewport drops into the
    // single-column range the mode ends rather than lingering as a stale class whose only effect
    // would be a `col_focus` event on every click in another column (substitute review 후속 2).
    try {
      // The same query folds the topbar into 「⋯」 and shortens the debate composer's placeholder (#1819).
      const narrow = win && typeof win.matchMedia === 'function' ? win.matchMedia(NARROW_MEDIA) : null;
      if (narrow) { setTopbarFolded(!!narrow.matches); syncComposerPlaceholders(); }
      if (narrow && typeof narrow.addEventListener === 'function') narrow.addEventListener('change', (e) => { if (e.matches) setColumnFocus(null); setTopbarFolded(!!e.matches); syncComposerPlaceholders(); });
    } catch { /* no matchMedia (tests) */ }
    doc.addEventListener('click', (e) => {
      if (historyPanel.hidden || !e || !e.target) return;
      const inside = (node) => { for (let n = node; n; n = n.parentNode) if (n === historyPanel || n === historyBtn) return true; return false; };
      if (!inside(e.target)) closeHistoryPanel();
    });
  }
  if (historyStorage) {
    // The share map first (🔗 on the history rows, 「업데이트」 in the dialog); a failed read is an empty map.
    ctx.loadShares().then(() => { if (!historyPanel.hidden) paintHistoryList(); });
    historyUpdate(null).then((r) => {
      syncHistoryButton(r.ok ? r.list : null);
      // Stored images no history entry names any more — a delete that did not finish, another tab's
      // abandoned session — once old enough to be nobody's work in progress (image-store sweep).
      if (r.ok) imageStore.sweep(r.list.map((e) => e.id));
    });
  }

  // The confirm popover: what goes where, what it costs, the judge select, send / cancel. Built
  // once; its lines are refilled on open. Same dialog conventions as the history panel (Esc,
  // outside click, aria-expanded on its button).
  const summaryPop = el('div', 'cmp-summary-pop');
  summaryPop.id = 'cmp-summary-pop';
  summaryPop.hidden = true;
  summaryPop.setAttribute('role', 'dialog');
  summaryPop.setAttribute('aria-label', t('summary_pop_title'));
  summaryPop.appendChild(el('p', 'cmp-summary-pop-title', t('summary_pop_title')));
  const summaryDesc = el('p', 'cmp-summary-pop-desc');
  summaryPop.appendChild(summaryDesc);
  const summaryJudgeLabel = el('label', 'cmp-summary-judge');
  summaryJudgeLabel.appendChild(el('span', 'cmp-summary-judge-label', t('summary_judge_label')));
  const summaryJudge = el('select', 'cmp-model-select cmp-summary-judge-select');
  summaryJudge.id = 'cmp-summary-judge';
  summaryJudgeLabel.appendChild(summaryJudge);
  summaryPop.appendChild(summaryJudgeLabel);
  const summaryCost = el('p', 'cmp-summary-pop-note', t('summary_pop_cost'));
  summaryCost.id = 'cmp-summary-cost';
  summaryPop.appendChild(summaryCost);
  const summaryHistoryNote = el('p', 'cmp-summary-pop-note');
  summaryPop.appendChild(summaryHistoryNote);
  // #1985 §3.4.5-1: 「시크릿인 {0}의 답이 {1} 대화 기록에 남아요」 — the popover is then the consent card (summary.js paintSummaryPop).
  const summaryCross = el('p', 'cmp-summary-pop-note cmp-summary-cross');
  summaryCross.setAttribute('role', 'status');
  summaryCross.hidden = true;
  summaryPop.appendChild(summaryCross);
  // 「다음부터 묻지 않고 바로 정리」 (#1976 R4) — right under the history note it consents to (paintSummaryPop shows both or neither).
  const summaryAutoLabel = el('label', 'cmp-check cmp-summary-auto');
  const summaryAuto = el('input');
  summaryAuto.type = 'checkbox';
  summaryAuto.id = 'cmp-summary-auto';
  summaryAutoLabel.appendChild(summaryAuto);
  summaryAutoLabel.appendChild(el('span', null, t('summary_pop_auto')));
  summaryAutoLabel.hidden = true;
  summaryPop.appendChild(summaryAutoLabel);
  // 「답이 끝나면 자동으로 정리」 (#1976 stage 4) — default off, saved on change; turning it on is consent too (summary.js setSummaryAutorun).
  const summaryAutorunLabel = el('label', 'cmp-check cmp-summary-auto');
  const summaryAutorun = el('input');
  summaryAutorun.type = 'checkbox';
  summaryAutorun.id = 'cmp-summary-autorun';
  summaryAutorunLabel.appendChild(summaryAutorun);
  summaryAutorunLabel.appendChild(el('span', null, t('summary_pop_autorun')));
  summaryAutorunLabel.hidden = true;
  summaryPop.appendChild(summaryAutorunLabel);
  summaryAutorun.addEventListener('change', () => ctx.setSummaryAutorun(!!summaryAutorun.checked));
  const summaryActions = el('div', 'cmp-summary-pop-actions');
  const summarySendBtn = el('button', 'cmp-btn cmp-btn-sm cmp-btn-primary', t('summary_pop_send'));
  summarySendBtn.id = 'cmp-summary-send';
  summarySendBtn.type = 'button';
  const summaryCancelBtn = el('button', 'cmp-btn cmp-btn-sm', t('summary_pop_cancel'));
  summaryCancelBtn.id = 'cmp-summary-cancel';
  summaryCancelBtn.type = 'button';
  // 「시크릿 답 빼고 보내기」 (#1985 §3.4.4): offered only while the popover asks and the rest still makes a summary.
  const summaryExcludeBtn = el('button', 'cmp-btn cmp-btn-sm cmp-consent-exclude', t('cross_consent_exclude'));
  summaryExcludeBtn.id = 'cmp-summary-exclude';
  summaryExcludeBtn.type = 'button';
  summaryExcludeBtn.hidden = true;
  summaryActions.appendChild(summarySendBtn);
  summaryActions.appendChild(summaryExcludeBtn);
  summaryActions.appendChild(summaryCancelBtn);
  summaryPop.appendChild(summaryActions);
  root.appendChild(summaryPop);
  Object.assign(ctx, { summaryPop, summaryDesc, summaryJudgeLabel, summaryJudge, summaryCost, summaryHistoryNote, summaryCross, summaryExcludeBtn, summaryAutoLabel, summaryAuto, summaryAutorunLabel, summaryAutorun, summaryActions, summarySendBtn, summaryCancelBtn });
  ctx.loadSummaryConsent();
  // The same popover opens from the round footer too (#1976 R9) — this button toggles only its own opening.
  summaryBtn.addEventListener('click', () => { if (!summaryPop.hidden && ctx.summaryOpener() === summaryBtn) closeSummaryPop(); else openSummaryPop(summaryBtn); });
  summaryJudge.addEventListener('change', () => { state.judgeChoice = summaryJudge.value || null; paintSummaryPop(); });
  summarySendBtn.addEventListener('click', () => ctx.sendFromPop(false));
  summaryExcludeBtn.addEventListener('click', () => ctx.sendFromPop(true));
  summaryCancelBtn.addEventListener('click', () => ctx.cancelFromPop());
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', (e) => { if (e && e.key === 'Escape' && !summaryPop.hidden) closeSummaryPop(); });
    doc.addEventListener('click', (e) => {
      if (summaryPop.hidden || !e || !e.target) return;
      const opener = ctx.summaryOpener();
      const inside = (node) => { for (let n = node; n; n = n.parentNode) if (n === summaryPop || n === summaryBtn || n === opener) return true; return false; };
      if (!inside(e.target)) closeSummaryPop();
    });
  }

  // ── status ──
  // A COMPARE_STATUS answer is a snapshot of the moment it was ASKED. Anything that made the page's
  // own count newer since — a CONSUME_OK / quota CONSUME_FAIL, or 새 대화 — bumps this epoch, and
  // an answer that comes back under an older epoch is dropped whole (the next call redoes it).
  // Without it the refresh 새 대화 launches, or a pre-consume disconnect's refreshQuota, lands after
  // the replacement round's CONSUME_OK and paints the old count over the new one (Codex 2R #1).
  let statusEpoch = 0;
  /** The epoch bump for a slice module (ui/compare/*.js): a `let` cannot be shared across files, a call can. */
  function bumpStatusEpoch() { statusEpoch++; }
  /**
   * The quota facts only — re-read after a send whose outcome the page could not observe, or a
   * round that went out before a beta reset. Everything the quota line and the beta offer read
   * comes from the SAME status answer: `quota`, `quotaError` and `betaReset` (Codex 2R #1: applying
   * the quota alone left a `betaReset:false` / a stale network notice from a failed post-reset read
   * in place, and the offer stayed hidden at the next exhaustion). Never the gates / columns —
   * that is readStatus, which repaints the session's columns and is not for mid-session use.
   */
  async function refreshQuota() {
    if (state.disabled) return;
    const epoch = statusEpoch;
    const res = await sendMessage(chrome, { type: 'COMPARE_STATUS' });
    if (epoch !== statusEpoch) return; // stale: a newer count was written while this was in flight
    if (!res || !res.ok || !state.status) return;
    const qe = res.quotaError || null;
    state.status.quota = res.quota;
    state.status.quotaError = qe;
    state.status.betaReset = res.betaReset === true;
    // The previous read's quota-error notice (the only status-owned `error` notice, see readStatus)
    // is superseded by this read: gone when the read succeeded, replaced when it failed again.
    if (state.notice && state.notice.owner === NOTICE_OWNER_STATUS && state.notice.kind === 'error') clearNotice();
    if (qe && statusOwnsNotice()) showNotice('error', [t(qe.code === CODE_NETWORK_ERROR ? 'err_network_error' : 'err_generic')], null, NOTICE_OWNER_STATUS);
    renderQuota(res.quota, qe); // + the beta offer (renderResetOffer)
    renderExamplesIntro();
    // The count gates more than its line: the retry / Auto rows and the 「요약·비교」 button read it
    // through quotaExhausted() — repaint them as a status read would (Codex C5 3R #4: a re-read
    // that came back 0 left the button enabled and the rows stale).
    updateControls();
  }

  // One status read at a time: a second call while one is in flight under the SAME epoch joins
  // it (a reset bumps the epoch, so its own read still goes out). `state.checking` is what the
  // gates show as 「확인 중…」.
  let statusInflight = null; // { epoch, promise }
  function refreshStatus() {
    if (state.disabled) return Promise.resolve(); // coming-soon is final for this page load
    if (statusInflight && statusInflight.epoch === statusEpoch) return statusInflight.promise;
    const epoch = statusEpoch;
    const promise = readStatus(epoch).finally(() => {
      if (statusInflight && statusInflight.epoch === epoch) statusInflight = null;
      setChecking(!!statusInflight);
    });
    statusInflight = { epoch, promise };
    setChecking(true);
    return promise;
  }
  /** #2117: the status answer is overdue — a status-owned notice with 「다시 확인」 (a fresh read under a new epoch). */
  function showStatusTimeout() {
    state.statusStalled = true;
    if (!statusOwnsNotice()) return;
    const btn = el('button', 'cmp-btn cmp-btn-sm cmp-status-retry', t('gate_check_again'));
    btn.type = 'button';
    btn.addEventListener('click', retryStatus);
    showNotice('error', [t('status_timeout'), t('status_timeout_desc')], btn, NOTICE_OWNER_STATUS);
  }
  /** A new read that does not join the overdue one (refreshStatus shares an in-flight read of the same epoch). */
  // Mid-session too (Codex 2R): a status read there is the beta reset's own path, and an unknown token
  // after it holds every follow-up until a read finds the token — this button must be able to ask.
  function retryStatus() {
    if (state.disabled || state.sending) return;
    bumpStatusEpoch();
    refreshStatus();
  }
  function setChecking(on) {
    state.checking = on;
    for (const col of state.columns.values()) syncGateStatus(col);
    ctx.renderReadiness(); // its 「확인 중…」 line (same shape → only the line changes)
  }
  // Every status read gets a sequence number at its START (before the await): a column records the
  // count at its gate-code error, and only reads numbered above it may clear or revoke the gate.
  let statusReadSeq = 0;
  /** The read sequence for a slice module (port.js stamps it on a gate-code error): a `let` cannot be shared across files, a getter can. */
  function currentStatusReadSeq() { return statusReadSeq; }
  async function readStatus(epoch) {
    const seq = ++statusReadSeq;
    // #2117: no answer within STATUS_REPLY_TIMEOUT_MS → say so (a page without a status has no column
    // and a dead 「보내기」). The read keeps listening: a late answer is applied as usual.
    let timedOut = false;
    const timer = clock.setTimeout(() => {
      if (epoch !== statusEpoch) return;
      timedOut = true;
      showStatusTimeout();
      track('status_timeout', { late: 0, framed: !!embedHost });
    }, STATUS_REPLY_TIMEOUT_MS);
    let res;
    try { res = await sendMessage(chrome, { type: 'COMPARE_STATUS' }); } finally { clock.clearTimeout(timer); }
    if (epoch !== statusEpoch) return; // stale (see statusEpoch) — nothing of it is applied
    if (timedOut) {
      track('status_timeout', { late: res && res.ok ? 1 : 0, framed: !!embedHost });
      // A late FAILURE (the SW died with the request) is not "the flag is off": the timeout notice and
      // its 「다시 확인」 stay, rather than a terminal coming-soon page.
      if (!(res && res.ok)) return;
    }
    state.statusStalled = false;
    state.status = res && res.ok ? res : { ok: false, flagOn: false };
    // The history's account (#2081) — even from a read that ends the page below (Codex gate 1R follow-up).
    if (ctx.noteStatusAccount) ctx.noteStatusAccount();
    const qe = state.status.quotaError;
    if (!state.status.flagOn || (qe && Number(qe.status) === HTTP_NOT_FOUND)) { renderComingSoon(); return; }
    // The notice slot: a status read clears / replaces only what a status read put there. A
    // consume error or the quota notice (page-owned) stays through an auto-reconnect read — the
    // one exception is the extension-login notice, which replaces anything (see showLoginRequired).
    const authRefused = !!(qe && (Number(qe.status) === HTTP_UNAUTHORIZED || Number(qe.status) === HTTP_FORBIDDEN));
    // #2117: `loggedIn: null` = the SW could not read the token in time — unknown, not signed out. No target
    // either way (currentTargets reads loggedIn), but the notice is the overdue one with 「다시 확인」, not 「로그인」.
    const tokenUnknown = state.status.loggedIn === null && !authRefused;
    const signedOut = (!state.status.loggedIn && !tokenUnknown) || authRefused;
    // …and a consume-time login notice is resolved by a read that finds the extension signed in.
    if (statusOwnsNotice() || (state.notice.owner === NOTICE_OWNER_LOGIN && !signedOut)) clearNotice();
    renderQuota(state.status.quota, qe);
    renderExamplesIntro();
    // The chips follow the status too (the server pool arrives with it); only while the block is
    // still the empty state — a session in progress has nothing to re-pick.
    if (!state.sessionStarted) renderExampleChips();
    if (signedOut) {
      state.status.loggedIn = false;
      showLoginRequired();
    } else if (tokenUnknown) {
      showStatusTimeout();
    } else if (qe && statusOwnsNotice()) {
      // bg/compare.js reports a failed status call as {status:0, code:'network_error'}.
      showNotice('error', [t(qe.code === CODE_NETWORK_ERROR ? 'err_network_error' : 'err_generic')], null, NOTICE_OWNER_STATUS);
    }
    // The history's account (#2081): known from THIS read, or — unknown (`loggedIn: null`) — the one last known.
    if (ctx.noteStatusAccount) ctx.noteStatusAccount();
    // The stored preference seeds the toggle until the user touches it on this page.
    // Never while a SEND is in flight or a session exists: the value on the wire is fixed, and a
    // late answer must not flip the toggle out from under it (Codex wire 1R #1).
    // #1985: the map when the SW answers one (an old SW: its boolean for every provider). All or
    // nothing — a touched page is never re-seeded provider by provider (plan §4-6).
    if (!state.saveTouched && !state.sessionStarted && !state.sending) seedSaveBy();
    if (repickDebateSeat() || addDebateSeat()) syncWaitTimer();
    renderColumns();
    // C3: only a read STARTED after the column's gate-code error speaks for it (Codex batch-1 #2):
    // sendable again → the retry comes back; still gated → cleared is revoked (a later negative
    // read takes the retry away again). A read from before the error changes nothing.
    const providers = state.status.providers || {};
    for (const col of state.columns.values()) {
      if (col.status === 'error' && GATE_CODES.has(col.errorCode) && seq > col.gateErrorSeq) col.gateCleared = gateKindFor(providers[col.provider]) === null;
    }
    syncZeroTargetsNotice();
    updateControls();
    if (ctx.pendingLoad && state.columns.size) { const entry = ctx.pendingLoad; const opts = ctx.pendingLoadOpts || {}; ctx.pendingLoad = null; ctx.pendingLoadOpts = null; loadSession(entry, opts); }
    // A link that arrived WITH the page (`q` — a share page's 「이어서 질문하기」, #1784 U4) is offered
    // like a pasted one once the page can take it; the user still presses 「이어서」 (idempotent).
    if (!state.sessionStarted) offerLinkFrom(qInput.value);
    // The history server-sync notice (#2081): once per browser, on the first screen the gates allow it on.
    if (ctx.historySyncStatus) ctx.historySyncStatus();
  }

  // ── auto-reconnect (login guidance) ──
  // The user signs in to a provider in another tab and comes back: the tab regaining focus /
  // visibility (or being restored from bfcache) re-reads the status, so the gate opens by itself
  // instead of asking for a reload. Only before a session (a gated column cannot join a running
  // one — the manual 「다시 확인」 still works there and shows GATE_JOINED), never while a send is
  // pending, only when something is gated, at most once per AUTO_REFRESH_MIN_MS.
  let lastAutoRefreshAt = -Infinity;
  function autoRefresh() {
    if (state.disabled || state.sending) return;
    // An exhausted page (the composer is gated on the count, plan §3 U3) re-reads the quota on
    // focus as well — the day rolls over at UTC midnight while the tab sits in the background,
    // and the gate must open without a reload. Mid-session that is the quota-only read.
    const exhausted = quotaExhausted();
    // #2117: an overdue status (no columns yet) is retried on focus too — anyGate() has no column to see.
    const stalled = !!state.statusStalled && !state.sessionStarted;
    if (!exhausted && !stalled && (state.sessionStarted || !anyGate())) return;
    const now = clock.now();
    if (now - lastAutoRefreshAt < AUTO_REFRESH_MIN_MS) return;
    lastAutoRefreshAt = now;
    if (state.sessionStarted) refreshQuota(); else if (stalled) retryStatus(); else refreshStatus();
  }
  // This mount's identity in the registry: a teardown removes only its OWN entry — a late
  // coming-soon of a replaced mount must not strip the replacement's listeners (Codex b2 3R #3).
  const mountToken = {};
  ctx.mountToken = mountToken;
  /** Drop the auto-reconnect listeners registered on this document — any mount's at mount time, only this mount's at teardown. */
  function removeAutoRefreshListeners(onlyMine) {
    const prev = AUTO_REFRESH_LISTENERS.get(doc);
    if (!prev || (onlyMine && prev.token !== mountToken)) return;
    AUTO_REFRESH_LISTENERS.delete(doc);
    try { if (typeof prev.doc.removeEventListener === 'function') prev.doc.removeEventListener('visibilitychange', prev.visibility); } catch { /* gone */ }
    try {
      if (prev.win && typeof prev.win.removeEventListener === 'function') { prev.win.removeEventListener('focus', prev.focus); prev.win.removeEventListener('pageshow', prev.pageshow); }
    } catch { /* gone */ }
  }
  removeAutoRefreshListeners(false); // a previous mount on this document must not keep reading too
  {
    // Focus / visibility are user activity for the keepalive's idle clock as well. Becoming visible
    // also re-measures the composers (H): a page mounted while hidden may never have had a width.
    const regrow = () => { autoGrow(qInput); for (const c of composers) autoGrow(c.input); };
    const handlers = { token: mountToken, win, doc, focus: () => { noteActivity(); autoRefresh(); }, pageshow: (e) => { if (e && e.persisted) autoRefresh(); }, visibility: () => { if (doc.visibilityState === 'visible') { noteActivity(); autoRefresh(); regrow(); } } };
    if (typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', handlers.visibility);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('focus', handlers.focus);
      win.addEventListener('pageshow', handlers.pageshow);
    }
    AUTO_REFRESH_LISTENERS.set(doc, handlers);
  }

  // ── events ──
  // Attachments (#1617): three ways in, one handler. The picker is the 📎's; drop and paste are the
  // ones people reach for, and both hand over a `files` list this page treats identically.
  attachInput.addEventListener('change', () => { if (!attachLocked()) takeFiles(attachInput.files); });
  const DROP_CLASS = 'is-dropping';
  /** A drag that carries FILES — a dragged selection or link carries text and must not paint the dock. */
  const dragHasFiles = (e) => {
    const types = e && e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    return Array.prototype.indexOf.call(types, 'Files') >= 0;
  };
  if (typeof dock.addEventListener === 'function') {
    // 🔴 preventDefault FIRST, and for every file drag — whether this page will TAKE the file is a
    // separate question from whether the browser may navigate away to it (Codex 1R follow-up). A
    // drop on an unprevented page replaces the document with the image: the compare session, its
    // answers and the draft all go, mid-round, for a gesture the user meant as an attachment.
    dock.addEventListener('dragover', (e) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      if (!attachLocked()) dock.classList.add(DROP_CLASS);
    });
    dock.addEventListener('dragleave', (e) => { if (!e || !e.relatedTarget || !dock.contains(e.relatedTarget)) dock.classList.remove(DROP_CLASS); });
    dock.addEventListener('drop', (e) => {
      dock.classList.remove(DROP_CLASS);
      if (!dragHasFiles(e)) return;
      e.preventDefault(); // see dragover: navigation is refused even when the file itself is not taken
      if (attachLocked()) return;
      takeFiles(e.dataTransfer.files);
    });
  }
  /** Ctrl+V of an image. A text paste carries no files and falls through to the textarea untouched. */
  function bindPaste(textarea) {
    if (typeof textarea.addEventListener !== 'function') return;
    textarea.addEventListener('paste', (e) => {
      if (attachLocked() || !e || !e.clipboardData) return;
      if (!takeFiles(e.clipboardData.files)) return;
      e.preventDefault();
    });
  }
  bindPaste(qInput);
  // A conversation link in the composer offers itself (#1651) — on paste AND on typing, because a
  // link can arrive either way and the offer must not depend on how.
  qInput.addEventListener('input', () => offerLinkFrom(qInput.value));
  excludeInput.addEventListener('change', () => {
    state.excludeSrc = !!excludeInput.checked;
    renderColumns();
    updateControls();
  });
  incognitoInput.addEventListener('change', () => {
    // 🔴 Incognito and a held link cannot both be true (Codex 3/3 1R blocker 6). The worker refuses
    // that round (`link_needs_history`) and the page used to show a generic "try again", with the
    // chip still claiming a conversation was being continued. The toggle is the user's newer
    // choice, so it wins and the link goes — visibly, rather than as a refusal three steps later.
    // A SHARE link is not held against incognito (#1784 U4): it appends to no conversation in the
    // user's history, so the SW does not refuse it and the toggle leaves it alone.
    // #1985: the switch sets EVERY provider (mixed / all kept → all incognito, all incognito → all kept).
    setSaveBy(uniformSaveBy(!incognitoInput.checked));
    track('incognito_toggle', { on: !!incognitoInput.checked, scope: 'all' });
  });
  /**
   * The user's new choice for the next conversation (switch or per-service popover). A held vendor
   * link whose provider becomes incognito goes — the SW would refuse that round.
   */
  function setSaveBy(next) {
    const linkProvider = state.link ? state.link.provider : state.linkReading ? state.linkReadingProvider : state.linkOffer ? state.linkOffer.provider : null;
    const shareLink = (state.link && state.link.kind === 'share') || (state.linkOffer && state.linkOffer.kind === 'share') || (state.linkReading && state.linkReadingKind === 'share');
    if (!shareLink && linkProvider && !keptFor(next, linkProvider) && (state.link || state.linkReading || state.linkOffer)) {
      state.linkHistoryForced = false;   // they are choosing incognito NOW; nothing to restore
      state.linkPrevSave = null;
      clearLink();
    }
    state.saveBy = normalizeSaveBy(next, false);
    state.saveTouched = true;
    if (state.linkPrevSave) state.linkPrevSave.touched = true; // the link's restore must not un-touch a choice made since
    state.saveByOnce = false; // the user's own choice now — a bridged map no longer stands in for it
    syncSaveHistory();
  }
  ctx.setSaveBy = setSaveBy;
  /** First send, from the button or Enter in the question card. */
  function sendInitial() {
    noteActivity();
    // 🔴 While the prompt is open the send is ALREADY decided — Enter / a second click must not go
    // around it (Codex 1R #1: Enter fell through to sendNow and debited a round without the column
    // the user was granting).
    if (state.permissionAsking) return;
    // #1838 — ASK AT THE SEND. A column still lacking site access used to wait behind its own
    // 「허용」 button, and ~2/3 of the people who met that gate never pressed it (GA 09-20~27: 204
    // saw it, ~70 granted, 6–7 refused). Now the send itself asks: one prompt for every pending
    // site, INSIDE this click / keydown (askSitePermission requests before any await, so the
    // gesture holds). Granted → a FRESH status read and the round includes those columns (Auto —
    // their plan is unknown until the site is readable; the MODELS re-list catches up after the
    // tab opens); refused / dismissed → the round goes to the columns that can take it.
    if (!debateTab() && !state.disabled && !state.sending && !state.sessionStarted && currentQuestion() && !quotaExhausted()) {
      // v2: after a no on this visit, 「보내기」 does not ask again — it sends to the AIs that are ready, and the
      // gates / strip offer 「다시 허용하기」 (perm-funnel.js). The control arm keeps asking at every send.
      // With NOTHING ready (원본 제외 hid the only one) it asks again — a 보내기 that does nothing is a dead end (Codex R1 B1).
      // v2 signed out of Claude Tuner: no prompt — the send cannot go anyway; sendNow says to sign in (Codex R1 후속).
      const v2 = !!(ctx.permV2 && ctx.permV2());
      const skipAsk = v2 && (!loggedIn() || (ctx.permRefused() && currentTargets().length > 0));
      // Signed out with nothing sendable, 보내기 would do nothing: point at the sign-in notice's button instead (Codex R2 후속).
      if (v2 && !loggedIn() && !currentTargets().length) { const cta = noticeBox.querySelector('a, button'); if (cta) { revealNode(noticeBox); cta.focus(); } return; }
      const pending = skipAsk ? [] : ctx.permissionPendingProviders();
      if (pending.length) {
        // What the user pressed 「보내기」 ON. If any of it changed while the prompt was open (the
        // question edited, the debate tab chosen, a link read started) the queued send is dropped,
        // not re-aimed at the new state (Codex 1R #2).
        const intent = currentQuestion();
        state.permissionAsking = true;
        updateControls();
        const asked = ctx.askSitePermission(pending, 'send'); // synchronous start: the gesture holds
        asked.then(async ({ granted, unavailable }) => {
          if (granted) {
            // A read that started BEFORE the grant would answer the old permissions and the round
            // would leave the new column out (Codex 1R #3) — bump so it is dropped and read anew.
            bumpStatusEpoch();
            await ctx.refreshStatus();
          }
          return { granted, unavailable };
        }).catch(() => ({ granted: false, unavailable: false })).then(({ unavailable }) => {
          state.permissionAsking = false;
          updateControls();
          if (debateTab() || state.linkReading || currentQuestion() !== intent) return;
          const willSend = currentTargets().length > 0;
          if (unavailable) {
            // The web shell's iframe would not SHOW the prompt (Codex 1R #4): say so in the waiting
            // columns, and when nothing else can take the round, go where the prompt is guaranteed —
            // the same extension-tab fallback the gate's own button uses.
            ctx.notePermissionTabHint();
            if (!willSend) { ctx.openInExtensionTab(); return; }
          }
          sendNow();
        });
        return;
      }
    }
    sendNow();
  }
  /** The send itself, once any site-access prompt has settled (sendInitial). */
  function sendNow() {
    // The button is disabled during a link read, but sendNow can now run AFTER the click (a prompt
    // in between) — the read-in-flight rule is repeated here (Codex 1R #2).
    if (state.linkReading) return;
    const text = currentQuestion();
    const targets = currentTargets();
    // 🔴 AC17: no targets → no port, no consume. `disabled` alone is not a guarantee (a stale
    // status could re-enable the button between renders), so the guard is repeated here. The
    // `sending` check also makes Enter + click in the same tick a single send: beginSend flips
    // it synchronously before anything is awaited.
    // 🔴 `targets` stays the FULL list even with a file attached: the columns whose site has no
    // upload path are refused by the SW (`unsupported`, undebited) and say so in their own column,
    // which is where the user is looking. Only a round where NOTHING could take the file is held
    // back here — the SW would answer CONSUME_FAIL{no_targets}, which names no column and explains
    // nothing (#1617).
    if (state.disabled || state.sending || state.sessionStarted || !text || quotaExhausted()) return;
    if (ctx.debateChosen()) {
      // 「토론」 tab: the orchestrator composes the opening and sends it (debate.js start). The opening
      // carries the tray (#1961), so it waits on the same tray gates as the cross-check's SEND.
      if (!targets.length || !attachableTargets(ctx.debateOpeningTargets()).length || attachBusy() || ctx.debateStartProblem() || state.link || state.linkReading) return;
      state.sessionSaveBy = state.saveBy;
      if (!ctx.debateStart(text)) state.sessionSaveBy = null;
      return;
    }
    if (!attachableTargets(targets).length || attachBusy()) return;
    // #2418 U4: one distinct provider is not a comparison — held once, with 「그래도 보내기」 (readiness-strip.js).
    if (ctx.holdSingleProviderSend(text, targets)) return;
    state.question = text;
    state.sessionSaveBy = state.saveBy; // fixed for the session (FOLLOWUP carries no field); a frozen SaveBy
    beginSend(text, targets, 'SEND');
  }
  /**
   * #3275 U2b: a Slack cross-check page opens its port at once — the SW admits it (nonce · tab · frame · URL) and
   * answers with CSE_JOB — and keeps the SW awake from then on (the keepalive starts before the SEND here).
   * Not admitted → the SW drops the port and the page says why (settlePortLoss).
   */
  function openCse() {
    if (!state.cseMode || state.port) return;
    if (!ctx.ensurePort()) { showNotice('error', [t('cse_not_admitted')]); return; }
    ctx.startKeepalive();
    ctx.ping();
  }
  /**
   * The question the SW sent over the admitted port, sent once as this page's first SEND. Not sendNow: that path
   * holds a single-provider round, follows a stored 「토론」 tab and returns without a send when nothing is ready —
   * a Slack run must always answer the SW (an empty target list → CONSUME_FAIL{no_targets} → `not_ready`).
   * History is off whatever the stored preference (the SW enforces it too).
   */
  function cseSend(msg) {
    if (!state.cseMode || state.cseJobSeen || state.sending || state.sessionStarted) return;
    const text = typeof msg?.question === 'string' ? msg.question.trim() : '';
    if (!text) return;
    state.cseJobSeen = true;
    qInput.value = text;
    autoGrow(qInput);
    state.question = text;
    state.saveBy = uniformSaveBy(false);
    state.sessionSaveBy = state.saveBy;
    syncSaveHistory();
    if (state.relayMode && msg.mode === MODE_DEBATE) {
      state.runDebate = true;
      ctx.debateRun(text, msg);
      if (state.sending) showNotice('info', [t('relay_running')]);
      return;
    }
    beginSend(text, currentTargets(), 'SEND');
    // After beginSend (it clears the notice line): what this page is, until something more important replaces it.
    if (state.sending) showNotice('info', [t(state.relayMode ? 'relay_running' : 'cse_running')]);
  }
  ctx.onCseJob = cseSend;
  ctx.sendNow = sendNow; // 「그래도 보내기」 (#2418 U4) sends past the single-provider hold, at the same boundary
  ctx.sendInitial = sendInitial; // the consent card's 「동의하고 시작」 starts again (consent.js / debate.js)
  sendBtn.addEventListener('click', sendInitial);
  bindComposer(qInput, sendInitial, updateControls, win);
  qInput.addEventListener('keydown', noteActivity);
  stopBtn.addEventListener('click', () => {
    if (ctx.debateActive()) { ctx.debatePause(); stopBtn.disabled = true; return; } // aborts the turn AND pauses the loop
    if (ctx.cancelQueuedSend && ctx.cancelQueuedSend()) { track('stop', { round: state.rounds + 1 }); return; } // #2026: a send still waiting behind the hidden one
    if (!state.port || !state.sending) return;
    state.port.postMessage({ type: 'ABORT' });
    stopBtn.disabled = true;
    state.abortAskedAt = clock.now(); // a summary card's waiting line stops counting now, not when the ERROR lands
    ctx.syncSummaryCards();
    track('stop', { round: state.rounds + 1 });
  });
  newChatBtn.addEventListener('click', resetSession);
  reopenBtn.addEventListener('click', reopenClosedColumns);
  /** A follow-up from `from`: its text goes out, every instance is emptied (they held the same draft). */
  function sendFollowup(from) {
    noteActivity();
    const text = String(from.input.value || '').trim();
    if (ctx.debateActive()) {
      // A debate: the words join the timeline (queued while an AI speaks) — debate.js userMessage.
      if (!text || !canFollowUp() || quotaExhausted()) return;
      for (const c of composers) { c.input.value = ''; autoGrow(c.input); }
      ctx.debateUserMessage(text);
      return;
    }
    const { targets, skipped } = followupPlan();
    if (!text || !attachableTargets(targets).length || attachBusy() || state.sending || !canFollowUp() || quotaExhausted()) return;
    state.pendingFollowup = text;
    state.pendingFollowupCol = null; // typed in the dock: a rollback restores it there
    for (const c of composers) { c.input.value = ''; autoGrow(c.input); }
    beginSend(text, targets, 'FOLLOWUP', skipped);
  }
  /** Typing in one instance shows up in the other(s) — one draft, two places to write it. */
  function mirrorDraft(from) {
    for (const c of composers) {
      if (c === from || c.input.value === from.input.value) continue;
      c.input.value = from.input.value;
      autoGrow(c.input);
    }
    syncAttachNeedText();
  }
  for (const c of composers) {
    // The boxes bubble `change` up to the group. 「전체」 checks / unchecks every column at once;
    // a column box toggles itself. The set is rebuilt from the group's boxes, so a programmatic
    // change (tests, restored state) resolves the same way; the other instance's group follows
    // through updateControls → renderFollowupTargets.
    c.select.addEventListener('change', (e) => {
      const inputs = Array.from(c.select.querySelectorAll('input'));
      const target = e && e.target && typeof e.target.value === 'string' ? e.target : null;
      if (target && target.value === FOLLOWUP_ALL) {
        for (const i of inputs) { if (i.value !== FOLLOWUP_ALL) i.checked = !!target.checked; }
        // 「전체」 means every column — a closed one too, once it is reopened (Codex cmp-fix 2R).
        for (const col of reopenableColumns()) col.closedTargeted = !!target.checked;
      }
      state.followupTargets = new Set(inputs.filter((i) => i.value !== FOLLOWUP_ALL && i.checked).map((i) => i.value));
      updateControls();
      track('target_change', { targets: [...state.followupTargets].join(',') });
    });
    bindComposer(c.input, () => sendFollowup(c), () => mirrorDraft(c), win);
    c.input.addEventListener('keydown', noteActivity);
    c.btn.addEventListener('click', () => sendFollowup(c));
    bindPaste(c.input);
  }

  // The question card takes focus on load: empty → start typing; pre-filled from `?q` → the
  // caret sits at the end, so Enter sends as-is and typing appends.
  autoGrow(qInput);
  qInput.focus();
  if (q && typeof qInput.setSelectionRange === 'function') qInput.setSelectionRange(q.length, q.length);

  track('open', { src: src || '', framed: !!embedHost, lang, has_q: !!q, visit_id: ctx.visitId });
  readFeedbackAccount();
  // The stored layout must be known before the first status builds the columns.
  // A debate tab opened by 「🗣 토론 붙이기」 (#1976 stage 3) takes its one-shot handoff before the columns are built.
  // #2418 U5: the A/B arm too — known before the first status, so the strip never flashes in the `off` arm.
  Promise.all([readLayout(), ctx.readDebatePrefs(), ctx.readOnboardArm()]).then(() => ctx.takeDebateHandoff()).then(() => refreshStatus(), () => refreshStatus())
    .then(openCse, openCse);

  // Exposed for the flow guard only.
  return { state, refreshStatus, sendableTargets: currentTargets, loadSession, snapshotSession, fitEntry, setColumnFocus };
}

// ── bootstrap (real page only) ──
if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('compare-root')) {
  listenEmbedTheme(window, document);
  // Framed by the web shell: the SHELL's language (`?lang=ko|en`, the site header's toggle) wins,
  // so the page matches the site around it; an extension tab without `?lang=` keeps the extension setting.
  // Unframed, `?lang=` comes only from openInExtensionTab (the frame's fallback tab), which keeps
  // the language the framed page was speaking — so it is honoured there too.
  const shellLang = new URLSearchParams(window.location.search || '').get('lang');
  chrome.storage.sync.get({ lang: 'auto' }, (cfg) => {
    mountComparePage({
      chrome,
      document,
      location: window.location,
      window,
      lang: shellLang === 'ko' || shellLang === 'en' ? shellLang : resolveLang(cfg && cfg.lang, navigator.language),
      raf: (fn) => window.requestAnimationFrame(fn),
    });
  });
}
