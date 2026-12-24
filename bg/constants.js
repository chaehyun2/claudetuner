// === Constants & Configuration ===

import { CLAUDE_CLIENT_HEADERS, SITE_ORIGINS } from '../vendor-ai/sites.js';

export const DEFAULT_SERVER_URL = 'https://api.claudetuner.com';
export const SITE_URL = 'https://claudetuner.com';
// Static announcements feed on the CDN (ACAO:*). Read by the popup (ui/notices.js) and the
// update-time what's-new check (bg/whats-new.js). usage-shared.js is a classic content script and
// keeps its own copy.
export const ANNOUNCEMENTS_URL = 'https://cdn.claudetuner.com/announcements.json';

export const ALARM_NAME = 'claude-usage-poll';
export const ALARM_EXPIRE_PREFIX = 'claude-expire-';
// The reset windows that get their own expire alarms — and, since #1132, their own notification
// ids (`reset-soon-<key>`). SHARED so the scheduler and the alarm handler cannot drift: a key the
// scheduler emits but the handler does not know would silently produce no notification, and a key
// the handler accepts but nothing schedules is an id we cannot describe. test/notif-no-stack-guard
// pins the scheduler's literals against this list.
export const RESET_ALARM_KEYS = ['5h', '7d', 'design', 'sonnet'];
export const ALARM_BOOST = 'claude-boost-poll';
export const ALARM_WEEKLY_REPORT = 'weekly-report';
export const ALARM_REC = 'claude-rec-poll';
// storage.local: orgs the server is dropping at the 3-org cap. Written by bg/cadence-config.js
// (recordCapDrop), read by the popup's banner (ui/capdrop-banner.js) — ONE literal, both sides.
export const CAP_DROP_KEY = '_ct_cap_drop';

export const DEFAULT_INTERVAL_MINUTES = 10;
export const FREE_PLAN_INTERVAL_MINUTES = 60;

// Activity-aware local polling intervals (server POST gated separately)
export const LOCAL_ACTIVE_INTERVAL_MINUTES = 2;
export const LOCAL_BACKGROUND_INTERVAL_MINUTES = 5;
export const VISIBILITY_THROTTLE_MS = 30_000;
export const POPUP_COLLECT_THROTTLE_MS = 60_000;
// The three sites and their session cookies are the vendored package's facts (vendor-ai/sites.js,
// #2054) — the compare clients judge a site, a link and a cookie by the same file, so they are
// spelled once. Import the cookie names/predicates from there directly.
export const CLAUDE_API_BASE = SITE_ORIGINS.claude;
export const CHATGPT_API_BASE = SITE_ORIGINS.chatgpt;
export const GEMINI_API_BASE = SITE_ORIGINS.gemini;
// `chrome.tabs.query({ url })` / host-permission match patterns for each site — every path of the
// origin (#2067: the literals were spelled at ~15 call sites).
export const SITE_TAB_PATTERNS = Object.freeze({
  claude: `${SITE_ORIGINS.claude}/*`,
  chatgpt: `${SITE_ORIGINS.chatgpt}/*`,
  gemini: `${SITE_ORIGINS.gemini}/*`,
});
export const HEARTBEAT_INTERVAL_MS = 1 * 60 * 60 * 1000; // 1 hour
// Backoff after a heartbeat that did NOT land. The interval above is the SUCCESS cadence; a
// heartbeat the server never received must not consume it (#980 — see bg/heartbeat.js for why the
// bias is one-directional). Capped at HEARTBEAT_INTERVAL_MS by heartbeatRetryDelayMs so a
// permanently-rejected install can never exceed the request rate it already has today.
export const HEARTBEAT_RETRY_BASE_MS = 5 * 60 * 1000; // 5 min after the 1st failed delivery
// Abort a heartbeat that never answers. Awaiting the request is what keeps the MV3 service worker
// alive long enough to flush it, so an unbounded hang would stall the alarm handler that awaits
// collectAndSend — the timeout is the price of awaiting.
export const HEARTBEAT_TIMEOUT_MS = 10_000;
export const HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (for Enterprise spending monthly chart)

export const PLAN_HIERARCHY = ['Pro', 'Max 5x', 'Max 20x'];

// USD/month list price per plan. Used to show the user what a plan change costs BEFORE they
// confirm it (popup plan confirmation modal), so it must stay in sync with Anthropic's pricing.
export const PLAN_MONTHLY_COST_USD = { 'Pro': 20, 'Max 5x': 100, 'Max 20x': 200 };

export const PLAN_API_MAP = {
  'Pro': 'pro_monthly',
  'Max 5x': 'max_5x_monthly',
  'Max 20x': 'max_20x_monthly',
};

// Variant Team seats (nonprofit, labs) are listed explicitly; planFromSeatTier() in bg/plan.js
// folds any other `team_*_premium` / `team_*_standard` by suffix, so a new variant is not a Pro (#1891).
export const SEAT_TIER_MAP = {
  'team_standard': 'Team Standard', 'team_tier_1': 'Team Premium', 'team_tier_2': 'Team Tier 2',
  'team_bendep_nonprofit_premium': 'Team Premium', 'team_bendep_nonprofit_standard': 'Team Standard',
  'team_labs_premium': 'Team Premium', 'team_labs_standard': 'Team Standard',
};

// Display names for the three collected services. Was hand-copied in background.js and
// ui/org-selector.js; a third copy (bg/notifications.js) is what prompted the merge. Not i18n keys
// on purpose — these are product names and read the same in every locale.
// PROVIDER_ORDER fixes the sequence wherever several are listed together, so the wording does not
// change with whatever order collection happened to write into `collectedOrgs`.
export const PROVIDER_LABELS = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
export const PROVIDER_ORDER = ['claude', 'chatgpt', 'gemini'];

// Where a user goes to sign in / open a tab for each provider. Derived from the API bases above
// rather than re-typed: a link that disagrees with the host we actually collect from would send
// someone to fix the wrong account. Consumed by the popup's collection-fault banner, which is the
// only place that turns an `err_*` code into a destination.
export const PROVIDER_SITE_URLS = {
  claude: CLAUDE_API_BASE,
  chatgpt: CHATGPT_API_BASE,
  gemini: GEMINI_API_BASE,
};

// Client headers claude.ai's own page sends — the vendored package's (vendor-ai v0.40.0, #2067). Frozen.
export const ANTHROPIC_HEADERS = CLAUDE_CLIENT_HEADERS;

// Plans that are NOT personal (no subscription API access)
export const NON_PERSONAL_PLANS = ['Enterprise', 'Team', 'Team Standard', 'Team Premium', 'Team Tier 2', 'API'];

export const NOTIF_ID_OPTIMIZE = 'claude-plan-optimize';

// executePlanChange's verdict when the plan on claude.ai no longer matches the one the
// recommendation was computed for. Produced by bg/plan.js, consumed by bg/plan.js and popup.js —
// a value that crosses module boundaries, so it is not a literal repeated at each end.
export const ERR_PLAN_CHANGED_EXTERNALLY = 'Plan already changed externally';
/** #3868 B2-d: Auto Bill Saver manages this subscription — a recommendation press does not change it (bg/billday-managed.js). */
export const ERR_BILLDAY_MANAGED = 'Managed by Auto Bill Saver';
/** #4096: the person makes this upgrade on claude.ai (bg/raise-link.js) — the extension never sends it. */
export const ERR_RAISE_BY_LINK = 'Upgrade is made on claude.ai';
/** The server no longer holds this plan order open (withdrawn, expired, answered) — or the popup's order is not
 *  the one in the slot any more. Nothing was changed on claude.ai. */
export const ERR_PLAN_ORDER_INACTIVE = 'Plan order is no longer active';
// A second accept of an order this browser is still running (deploy-1.59.11 R3-B1).
export const ERR_PLAN_ORDER_RUNNING = 'Plan order is already running';
export const NOTIF_ID_ALERT = 'usage-alert';
// #3088 leftover-usage card: `leftover-<provider>-<resets_at ms>` (bg/leftover.js).
export const LEFTOVER_NOTIF_PREFIX = 'leftover-';
// #3089 B3 seat confirmation card: `seat-check-<request id>` (bg/seat-checks.js).
export const SEAT_CHECK_NOTIF_PREFIX = 'seat-check-';
// #4145 the downgrade question: `down-ask-<question id>-<stage>` (bg/down-ask.js).
export const DOWN_ASK_NOTIF_PREFIX = 'down-ask-';
export const VAT_NOTICE_NOTIF_PREFIX = 'vat-notice-';   // #3418 team admin's VAT note (bg/vat-notices.js)
// #2092 P2 — the three reset-pass notification toggles (storage.sync) and their defaults. ONE literal
// read by both the service worker (bg/notifications.js) and the options page (options.js imports this
// module), so the two can never disagree about what an unset toggle means (#2235 is that bug for
// notifyUsageWarn). All on: each fires rarely (a pass's 3d/1d expiry, a new pass, a limit a pass can
// clear — at most once per window cycle) and each is about something the user would otherwise lose
// or not know they can do.
export const RP_NOTIFY_DEFAULTS = Object.freeze({ notifyRpExpiry: true, notifyRpLimit: true, notifyRpNew: true });
// #3405 — reset-pass auto-use opt-in per service (storage.sync, keys = RP_AUTO_PREF_KEYS in
// bg/reset-pass-auto-policy.js). Both OFF: spending a pass cannot be undone, so only an explicit
// opt-in does it. ONE literal for the service worker and the options page.
// 🔴 The phone app can set them too (#4390): read them with effectiveAutoPrefs (bg/reset-pass-auto-policy.js), never bare.
export const RP_AUTO_DEFAULTS = Object.freeze({ rpAutoClaude: false, rpAutoChatgpt: false });
// #3405 — the whole feature (kill switch). Off: the options toggles stay hidden and nothing is
// claimed or spent; only the local presence history is recorded.
export const RP_AUTO_ENABLED = true;
// #3405 — services whose spend endpoint was captured live and has a consumer (bg/reset-pass-auto.js
// RESET_PASS_CONSUMERS — same keys, pinned by test/reset-pass-auto-guard.mjs). Only these toggles show.
export const RP_AUTO_PROVIDERS = Object.freeze(['claude', 'chatgpt']);
// #2235 — the usage-threshold toggles' defaults: danger (95%) on, warn (80%) off since 2026-05-03.
// The service worker spells them nowhere else; options.js (a classic script that loads its config
// synchronously) keeps a copy in its defaults object, pinned to this one by test/notif-budget-guard.mjs.
export const USAGE_NOTIFY_DEFAULTS = Object.freeze({ notifyUsageWarn: false, notifyUsageDanger: true });

// === Adaptive Polling for secondary orgs ===
export const ORG_POLL_TIERS = {
  active:  { intervalMs: 0,                  promoteAfter: 6 },  // every alarm cycle (5min), promote after 30min unchanged
  idle:    { intervalMs: 30 * 60 * 1000,     promoteAfter: 6 },  // 30min, promote to dormant after 3h unchanged
  dormant: { intervalMs: 2 * 60 * 60 * 1000, promoteAfter: Infinity }, // 2h, stays dormant
};
export const ORG_POLL_TIER_ORDER = ['active', 'idle', 'dormant'];
export const ORG_POLL_CHANGE_THRESHOLD = 0.1; // utilization pp change to consider "changed"

// === Delta-gated server send (primary org) ===
// Local collection/history still runs every alarm tick (popup stays fresh);
// we only gate the SERVER POST: send when usage changed (and >= MIN_INTERVAL
// since the last POST), or force a flat heartbeat every FLOOR. This both cuts
// snapshot INSERTs and avoids the wasted POST+read the server-side dedup would
// otherwise do. FLOOR (1h) must stay < the server disconnection-email gate
// (6h — index.ts, "skip if any Claude snapshot landed within the last 6 hours")
// and < the dashboard chart gap CLAUDE_GAP_MS (140min),
// and >= the server unchanged-usage dedup window (60min) so heartbeats aren't
// deduped away. Do NOT remove the floor — it is the liveness signal.
export const SEND_HEARTBEAT_FLOOR_MS = 60 * 60 * 1000; // 1h: force-send even if unchanged
export const SEND_MIN_INTERVAL_MS = 10 * 60 * 1000;    // 10min: suppress rapid changed re-sends
// Server-failure backoff: when /api/snapshots returns 5xx (server/D1 overload) or
// the POST fails at the network layer, exponentially back off the SERVER POST so a
// sustained outage isn't retried every SEND_MIN_INTERVAL tick (the retry-on-5xx
// rollback added in #228/#233 otherwise hammers the server exactly when it's
// already saturated — 2026-06-18 read-saturation incident). The first failure
// backs off BASE (= one normal interval, same as today's next-tick retry); only
// CONSECUTIVE failures escalate (BASE, 2×, 4×, … up to CAP). CAP stays < the chart
// gap CLAUDE_GAP_MS (140min) and the 6h disconnection-email gate so even at max
// backoff a client resumes well before any false "수집 끊김" / disconnection email.
export const SERVER_BACKOFF_BASE_MS = SEND_MIN_INTERVAL_MS; // 10min
export const SERVER_BACKOFF_CAP_MS = 60 * 60 * 1000;       // 60min

// Upgrade-required (426) backoff — bg/upgrade-gate.js. A DIFFERENT problem from the 5xx backoff
// above, so a different ladder: a 5xx is transient and the server wants us back soon, while a 426
// cannot resolve until the USER updates the extension. Retrying that on the 10min ladder is pure
// waste at both ends, so BASE starts far higher and CAP is deliberately allowed past the
// 6h disconnection-email gate — a version-blocked install genuinely IS disconnected, and pretending
// otherwise by probing under the gate would only manufacture load, not data.
// CAP is a PROBE interval, not a give-up: MIN_INGEST_VERSION / _MODE are env knobs that can be
// lowered without a release, so a client that stopped forever would stay dead after the server had
// already forgiven it. A user-driven update recovers instantly instead (version-keyed, no wait).
export const UPGRADE_BACKOFF_BASE_MS = 30 * 60 * 1000;     // 30min
export const UPGRADE_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;  // 6h

// authBlocked (email-provider guard 401 login_required) backoff — bg/storage.js. Same shape and
// same reasoning as the upgrade ladder: the block cannot resolve until the USER logs in, so the
// every-cycle retry it replaces was pure waste (measured 3,557 401/day, 2026-07-28). Kept as its
// own pair rather than reusing the UPGRADE_* values so the two can be tuned independently — they
// answer to different populations and different fixes.
// CAP is lower (2h) than the upgrade cap: logging in is a far lighter action than shipping and
// adopting a new extension build, so a blocked account is much more likely to fix itself soon,
// and the probe should not lag that by hours. Recovery does not actually wait for the probe —
// clearing `authBlocked` on login releases it immediately — so the cap only bounds the case where
// the block ends server-side without a login.
export const AUTH_BLOCK_BACKOFF_BASE_MS = 30 * 60 * 1000;     // 30min
export const AUTH_BLOCK_BACKOFF_CAP_MS = 2 * 60 * 60 * 1000;  // 2h

// === Token-withheld fast retry — bg/storage.js noteTokenWithheld ===
// The INVERSE of the two ladders above. Those slow a retry down because only the USER can end the
// block; this one speeds a retry UP because the block is transient server state that ends on its
// own. The server answers an api_key POST 200 with no `ext_token` when the [C1] guard's D1 read
// degrades (routes/snapshots.ts resolveEmailProviderGuard), and for a TOKENLESS install that
// response was its only supply — so it waits a full cycle holding nothing, for a condition that is
// usually over in seconds. See .omc/report-token-loss.md.
//
// 🔴 BASE is 1 minute because chrome.alarms clamps sub-minute delays in a packed extension — a
// 30s ladder would silently become a 1min one. Normal cadence is DEFAULT_INTERVAL_MINUTES (10) /
// SEND_MIN_INTERVAL_MS (10min), so 1→2→4min is a real speed-up, not a cosmetic one.
export const TOKEN_RETRY_BASE_MS = 60 * 1000;                 // 1min (alarm granularity floor)
export const TOKEN_RETRY_MAX_ATTEMPTS = 3;                    // 1min, 2min, 4min — then give up
// After the attempts are spent, stop probing for a while rather than restarting the ladder on the
// very next cycle. Without this a persistently degrading replica would turn every cycle into
// 3 extra forced POSTs, which is load amplification aimed at the exact D1 that is already sick.
export const TOKEN_RETRY_COOLDOWN_MS = 60 * 60 * 1000;        // 1h

// === Ad impression/click counter flush cadence (design §5.4) ===
// The background SW is the single owner of the ad counters; it flushes the batched
// impression/click deltas to /api/event on this alarm. Default 60min; the server can
// steer it fleet-wide via impression_flush_minutes (cadence-config.js), unclamped
// (type-validated only, like the send floor).
export const IMPRESSION_FLUSH_DEFAULT_MS = 60 * 60 * 1000; // 60min default

// === Server-tunable cadence (cadence-config.js) ===
// Collection (Claude/ChatGPT/Gemini fetch) and server POST cadence can be steered
// fleet-wide by the server (faster than a CWS release) for provider incidents
// (Claude outage / rate-limit change) and our own D1 load. Each parameter has a
// hardcoded default here so the extension ALWAYS works standalone; the server only
// OVERRIDES. Overrides decay back to these defaults after CADENCE_TTL_MS if the
// server can't reconfirm them — so an aggressive value can't persist if the server
// dies (this TTL-decay replaces clamps for the unclamped send floor).
export const COLLECT_HARD_FLOOR_MS = 5 * 60 * 1000;        // 5min: never collect faster, even at active tier (clamp kept — too-fast = provider ban risk)
export const HEARTBEAT_FLOOR_MIN_MS = 60 * 60 * 1000;      // heartbeat clamp lower bound (>= server 60min dedup window)
// 🪤 This bound used to cite a "3h skip" gate. There is no such gate: 3h was the OLD value of the
// disconnection-email skip, widened 1h → 3h (2026-06-04) → 6h (2026-06-14) — see the history comment
// at worker/src/index.ts. The retired value was left sitting next to its own replacement, which read
// as two independent gates and sent more than one person hunting for a 3h check that does not exist.
export const HEARTBEAT_FLOOR_MAX_MS = 140 * 60 * 1000;     // heartbeat clamp upper bound (< chart gap CLAUDE_GAP_MS 140min / 6h disconnection email) — exclusive
export const CADENCE_TTL_MS = 12 * 60 * 60 * 1000;         // 12h: a server override not reconfirmed within this decays to the hardcoded default
// (HISTORY_BACKFILL_COOLDOWN_MS lived here. It rate-limited the history backfill, which is
// retired — #1081. Its note is worth keeping as evidence: at idle/dormant cadence the 6h window
// structurally holds < 30 points, so the trigger was PERMANENTLY true for those installs. That is
// why it could not identify the people backfill was for, and why the cooldown had to exist at all
// — it was holding back a forced POST that fired on nearly everyone.)

// === Error classification ===
export const ACTIONABLE_ERRORS = ['err_session_expired', 'err_no_cookies', 'err_auth_failed'];

// === i18n (lightweight translations for service worker) ===
export const BG_I18N = {
  ko: {
    // #966 badge tooltip. 🔴 Twin of `pin_move_title` in the popup dictionary
    // (i18n.js) — separate runtimes, so the two copies are pinned identical by
    // test/pin-heal-guard.mjs.
    pin_move_title: '대표 조직이 변경되었습니다',
    // #994 unit 3 — TOOLBAR TOOLTIP ONLY. 🔴 Deliberately NOT twinned into the popup dictionary
    // (i18n.js). The pin_move_* keys above are twinned because the popup RENDERS that same text, so
    // the two copies can drift and a guard pins them. A tooltip is chrome.action.setTitle and has
    // no popup counterpart — adding one would manufacture the very twin problem the guard exists
    // to police. One runtime, one copy.
    tip_rec: '{0} → {1} 변경을 추천합니다',
    tip_order: '{0} → {1} 변경을 처리하고 있습니다',
    tip_blocked: '사용량이 서버에 저장되지 않고 있습니다 — 확장을 열어 확인해 주세요',
    reset_soon_title: '{0} 한도 곧 리셋',
    reset_soon_msg: '약 5분 후 {0} 사용량이 리셋됩니다. 큰 작업은 리셋 후에 시작하세요!',
    reset_soon_usage_prefix: '현재 {0}% 사용 중. ',
    // #3088 남은 사용량 알림(bg/leftover.js). {0} = 서비스, {1} = 남은 %, {0}(msg) = 리셋 시각(M/D HH:MM).
    leftover_title: '이번 주 {0} 사용량 {1}% 남음',
    leftover_msg: '{0}에 초기화돼요. 미뤄 둔 작업을 지금 해 보세요.',
    // #3089 B3 좌석 확인 요청(bg/seat-checks.js). {0} = 조직 이름, {1} = 플랜.
    seat_check_notif_title: '이 Claude 좌석, 아직 쓰시나요?',
    seat_check_notif_msg: '{0} 관리자가 Claude {1} 좌석을 쓰고 계신지 묻고 있어요. 최근 3주 사용 기록이 보이지 않아요.',
    // #4145 다운그레이드를 먼저 묻기 — 알림과 팝업 카드가 같은 문구를 쓴다(bg/down-ask-model.js downAskCopy).
    // 🔴 사용자 승인 문구. 앱 푸시(worker down-ask-text.ts downAskPush)와 같아야 한다 — 가드 test/plan-auto/07.
    down_ask_title: 'Claude 플랜을 {from}에서 {to}로 낮출까요?',
    down_ask_body: '최근 사용량은 {to}로도 충분해요. 낮추면 다음 달에 ${save}를 절약할 수 있어요. {day}부터 바뀌고, 그 전엔 언제든지 취소할 수 있어요.',
    down_ask_accept: '{to}로 낮추기',
    down_ask_decline: '이번엔 안 할래요',
    vat_notice_notif_title: '회사 사업자번호 안내',
    vat_notice_notif_msg: '{0} 관리자가 보냈어요. 개인 구독에 사업자번호를 넣으면 부가세 10%가 빠져요. 눌러서 번호를 확인하세요.',
    // #3868 B3-c3 구독료 자동 절약(bg/billday.js) — 누르면 대시보드 확인 페이지. {0} = 원래 플랜.
    billday_confirm_title: '사용량이 많아요 — {0}(으)로 올릴까요?',
    billday_confirm_msg: '구독료 자동 절약으로 낮춘 플랜의 한도에 가까워요. 눌러서 이번 청구액을 확인하고, 더 필요하면 {0}(으)로 직접 올려 주세요.',
    billday_near_title: '곧 결제일이라 자동으로 올리지 않았어요',
    billday_near_msg: '하루 안에 결제일이 돌아와요. 지금 {0}(으)로 올리려면 눌러서 청구액을 확인하세요.',
    seat_check_using: '쓰고 있어요',
    seat_check_not_using: '안 써요 — 정리해도 돼요',
    // #1971 debate notifications (bg/debate-notify.js) — state only, never the topic or anyone's words.
    debate_notif_done_title: '토론 결론이 나왔어요',
    debate_notif_done_msg: '눌러서 결론을 확인하세요',
    debate_notif_asked_title: '진행자가 의견을 묻고 있어요',
    debate_notif_asked_msg: '눌러서 답해 주세요',
    debate_notif_budget_title: '토론이 전송 한도를 다 썼어요',
    debate_notif_budget_msg: '한도를 늘려 계속할지, 결론을 낼지 골라 주세요',
    debate_notif_cap_title: '토론이 최대 전송 횟수에 닿아 멈췄어요',
    debate_notif_cap_msg: '눌러서 확인하세요',
    debate_notif_usage_title: '토론이 멈췄어요',
    debate_notif_usage_msg: 'AI 사용량이 한도에 가까워요 — 눌러서 확인하세요',
    debate_notif_usage_msg_named: '{0} 사용량이 한도에 가까워요 — 눌러서 확인하세요',
    debate_notif_stopped_title: '토론이 멈췄어요',
    debate_notif_stopped_msg: '눌러서 확인해 주세요',
    reset_done_title: '{0} 한도 리셋 완료!',
    reset_done_msg: '{0} 사용량이 리셋되었습니다. 다시 마음껏 사용하세요!',
    alert_title: '사용량 {0}% 도달',
    alert_5h: '5시간 사용률이 {0}%에 도달했습니다.',
    alert_7d: '7일 사용률이 {0}%에 도달했습니다.',
    opt_done_title: '플랜 변경 완료',
    opt_done_msg: '{0} → {1} 변경이 완료되었습니다.',
    opt_fail_title: '플랜 변경 실패',
    opt_already_title: '플랜 변경 취소',
    opt_already_msg: '플랜이 이미 {0}(으)로 변경되었습니다.',
    opt_cancel_title: '다운그레이드 취소 완료',
    opt_cancel_msg: '기존 플랜({0})을 유지합니다.',
    // #2181 U4 — auto plan orders (bg/plan-auto.js). Mirrored in i18n.js for the popup card.
    pa_done_up_title: '플랜 자동 업그레이드',
    pa_done_up_msg: '관리자의 자동 최적화로 {0} → {1}(으)로 바뀌었습니다. 결제 수단에 바로 청구됩니다.',
    pa_done_down_title: '플랜 자동 다운그레이드 예약',
    pa_done_down_msg: '{0} → {1} — {2}부터 적용됩니다. 그 전에 지금 플랜이 맞는 사용량이 되면 자동으로 취소됩니다. 원하지 않으면 팝업의 [원치 않아요]로 이유를 알려 주세요 — 예약이 취소되고 7일 또는 14일 동안 자동 판정이 멈춥니다.',
    pa_done_down_msg_cg: '{0} → {1} — {2}부터 적용됩니다. 원하지 않으면 팝업의 [원치 않아요]로 이유를 알려 주세요 — 예약이 취소되고 7일 또는 14일 동안 자동 판정이 멈춥니다.',
    pa_cancel_down_title: '예약된 다운그레이드 자동 취소',
    pa_cancel_down_msg: '지금 사용량에는 {0} 플랜이 맞아 그대로 유지합니다.',
    pa_fail_title: '자동 플랜 변경 실패',
    pa_fail_msg: '{0} → {1} 변경이 실패했습니다. 다시 시도하지 않습니다.',
    pa_unknown_title: '자동 플랜 변경 확인 중',
    pa_unknown_msg: '{0} → {1} 변경 결과를 확인하지 못했습니다. 다시 시도하지 않으며, 결과는 다음 수집에서 확인합니다.',
    po_title: '플랜 변경 요청',
    po_msg: '{0} 관리자가 {1} → {2} 변경을 요청했습니다.',
    po_msg_ask: '{0} 자동 플랜 최적화가 {1} → {2} 업그레이드를 제안합니다. 승인해야 바뀝니다.',
    po_msg_ask_link: '{0} 자동 플랜 최적화가 {1} → {2} 업그레이드를 제안합니다. claude.ai에서 결제해야 바뀝니다.',
    po_accept: '변경하기',
    po_reject: '거절',
    weekly_title: '주간 사용 리포트',
    // Team skills auto-update (#2821, bg/skill-update.js). {0} = name, {1} = version, {2} = count.
    sku_done_one: '팀 스킬 업데이트됨 · {0} v{1}',
    sku_done_many: '팀 스킬 {0}개 업데이트됨',
    sku_by: '{0}님이 새 판을 올렸어요',
    sku_more: '{0} 외 {1}개',
    sku_wait_one: '팀 스킬 새 판 · {0} v{1}',
    sku_wait_many: '팀 스킬 새 판 {0}개',
    sku_wait_msg: '업데이트하면 내 claude.ai 스킬이 새 판으로 바뀌어요',
    sku_update_all: '모두 업데이트',
    sku_view: '보기',
    // #3016 required team skills (background.js skillUpdateNotify 'req_added')
    skr_title: '팀 스킬이 추가됐어요',
    skr_one: '{0} 관리자 {1}님의 요청으로 「{2}」 스킬을 claude.ai{3}에 추가했어요.',
    skr_one_noby: '{0} 관리자의 요청으로 「{1}」 스킬을 claude.ai{2}에 추가했어요.',
    skr_where: '({0})',
    skr_many: '{0} 관리자의 요청으로 스킬 {1}개를 추가했어요: {2}',
    skr_remove: '삭제',
    skr_details: '자세히',
    win_5h: '5시간',
    win_7d: '7일',
    // 모델별 주간 한도(#1134). `design`/`sonnet` 슬롯은 계정마다 다른 모델을 담으므로 이름은
    // 스냅샷에서 온다. 🔴 모델명만 쓰면 한도가 아니라 모델 얘기로 읽히므로 "주간"을 붙인다 —
    // 이 문장이 존재하는 이유가 7일 한도 알림과 구별되는 것이다.
    win_scoped: '{0} 주간',
    cf_title: '수집 중단',
    cf_paused_title: '수집 일시 중단',
    cf_session_msg: '세션이 만료되었습니다. Claude.ai에 다시 로그인해주세요.',
    cf_transient_msg: 'Claude.ai 연결에 문제가 있습니다. 잠시 후 자동으로 재시도합니다.',
    cf_reminder_title: '수집 중단 ({0}시간째)',
    cf_final_title: '수집이 하루째 중단 중',
    cf_final_msg: '더 이상 알림을 보내지 않습니다. Claude.ai에 로그인하면 자동으로 재개됩니다.',
    cf_btn_open: 'Claude.ai 열기',
    cf_firstrun_title: 'Claude.ai 로그인 필요',
    cf_firstrun_msg: 'Claude.ai에 로그인해야 사용량 데이터를 수집할 수 있습니다.',
    notif_settings_hint: '확장 설정에서 알림을 관리할 수 있습니다.',
    notif_settings_btn: '설정',
    promo_push_btn: '자세히 보기',
    // 서버 동기화 차단(email-provider 가드 401). 팝업 CTA는 "팝업을 여는 사람"에게만 닿는데,
    // 이 확장은 원래 열어볼 일이 없는 물건이라 배지·알림이 유일하게 도달하는 표면이다.
    // 🔴 어휘 3원칙 (login_cta_* / reauth_* 와 동일하게 유지할 것):
    //   ① 인증의 주체를 반드시 밝힌다 — 맨 "로그인/인증"은 사용자가 방금 한 Claude 로그인으로
    //      읽힌다("클로드에 로그인했는데 이건 또 무슨 소리지"). 1회차는 Claude와 별개임을 명시한다.
    //   ② 로컬은 안전하다는 사실을 먼저 말한다. 종전 1회차는 "저장되지 않고 있습니다"로 시작해
    //      기록이 날아간 것처럼 읽혔다 — 실제로는 이 브라우저에 온전히 남아 있다.
    //   ③ "서버"는 써도 된다(제품 오너 확인). 한때 이 자리에 "개발자 어휘이니 피하라"고 적었다가
    //      3회차를 "여러 기기 사용량이 모여야 만들어집니다"로 바꿔 **없는 제약을 지어냈다** —
    //      트렌드·히트맵·예측은 서버 저장 기능이지 멀티기기 전용이 아니다. 🔴 어휘 선호가
    //      사실관계를 이길 수 없다. 아래 "실재 확인된 것만" 원칙이 항상 우선한다.
    authblocked_title: '사용량이 이 브라우저에만 쌓이고 있습니다',
    // 🔴 세 서비스를 모두 적는다. 이 인구는 멀티 프로바이더다(차단 백오프가 이메일별로 스코프된
    // 이유가 그것 — bg/storage.js). "Claude 로그인과는 별개"라고만 쓰면 ChatGPT만 쓰는 사람에겐
    // 무의미하고, 셋 다 쓰는 사람에게 하나만 고르면 나머지는 여전히 오해로 남는다. 감지된
    // 프로바이더를 넣는 방법도 있으나 멀티 프로바이더에서 답이 없다. 나열이 항상 참이다.
    // 🔑 절의 순서는 잘림을 전제로 정했다. Chrome 알림 본문은 몇 줄 뒤 잘리므로 주체와 "별개"를
    // 앞에, 복구 안내를 뒤에 뒀다 — 뒷절이 잘려도 버튼('지금 인증하기')이 행동을 대신한다.
    // 반대로 놓으면 이 문구가 존재하는 이유(그 오해를 푸는 것)가 먼저 잘린다. 절 추가는 반드시 뒤에.
    authblocked_msg: 'Claude Tuner 인증이 필요합니다 — {0} 로그인과는 별개이며, 이메일 인증 한 번이면 서버 저장이 다시 켜집니다.',
    authblocked_btn: '지금 인증하기',
    // #3070 step 2: the 「Continue as B」 offer, outside the popup (bg/notifications.js notifyLoginOfferOnce)
    login_offer_title: 'Google 계정으로 바로 시작하기',
    login_offer_msg: '{0}(으)로 로그인하면 이 브라우저의 사용량이 대시보드에 저장되고, 여러 기기 통합·플랜 추천을 쓸 수 있어요.',
    login_offer_btn: '계속하기',
    login_offer_done_title: 'Claude Tuner에 로그인했어요',
    login_offer_done_msg: '{0} 계정의 대시보드에 사용량이 저장됩니다.',
    // 후속 사다리(2~4회차). 원칙: "인증하세요"로 시작하지 않고 손실/혜택을 먼저 말한다.
    // 여기 언급하는 기능은 전부 실재 확인된 것만 쓸 것 — "데이터 백업"이라는 기능은 없다(=서버 동기화).
    authblock_r2_title: '3일째 이 브라우저에만 쌓이고 있습니다',
    authblock_r2_msg: 'Claude Tuner 인증 한 번이면 여러 브라우저·기기의 사용량이 하나로 합쳐지고, 내 사용 패턴에 맞는 플랜 추천을 받을 수 있습니다.',
    authblock_r3_title: '지난 10일치 분석을 놓치고 있습니다',
    authblock_r3_msg: '주별 트렌드·시간대별 히트맵·7일 예측은 Claude Tuner에 저장된 사용량으로 만들어집니다. 인증 한 번이면 됩니다.',
    // 🔴 마지막 회차는 "다시 알리지 않겠다"를 반드시 명시한다 — 끝난다는 걸 아는 것 자체가 분노를 크게 낮춘다.
    authblock_r4_title: '마지막 안내입니다',
    authblock_r4_msg: '인증하지 않으면 사용량은 이 브라우저에서만 볼 수 있습니다. 다시 알리지 않겠습니다 — 필요하면 확장 아이콘을 눌러 언제든 Claude Tuner 인증을 할 수 있습니다.',
    // #2092 P2 사용 한도 초기화 패스 알림(bg/notifications.js checkResetPassNotifications). {0} = 서비스
    // 이름, 같은 서비스 카드가 2개 이상이면 「서비스 · 조직명」. 클릭 = 해당 사이트 사용량 설정(딥링크만).
    rp_notif_expiry2_title: '{0} 초기화 패스가 이틀 안에 만료돼요 — 지금 쓰면 이득이에요',
    rp_notif_expiry1_title: '{0} 초기화 패스가 24시간 안에 만료돼요 — 지금 쓰면 이득이에요',
    rp_notif_expiry_msg: '쓰지 않은 패스 {0}장 · 가장 빠른 만료 {1}. 쓰지 않으면 사라져요 — 눌러서 사용량 설정 열기',
    rp_notif_limit_title: '{0} 한도 도달 — 초기화 패스로 지금 풀 수 있어요',
    rp_notif_limit_msg: '보유한 초기화 패스 한 장으로 막힌 한도를 바로 풀 수 있어요. 눌러서 사용량 설정 열기',
    rp_notif_new_title: '{0} 초기화 패스를 받았어요',
    rp_notif_new_msg: '새 패스 {0}장 · 보유 {1}장. 한도에 닿았을 때 사용량 설정에서 쓸 수 있어요.',
    // ChatGPT 패스는 Codex·Work 한도에만 적용된다 — 채팅 한도를 풀어 준다고 읽히면 안 된다.
    rp_notif_chatgpt_scope: '(Codex·Work 한도에만 적용)',
    // #3405 초기화 패스 자동 사용 결과 카드(bg/reset-pass-auto.js). {0} = 서비스 이름, {1} = 이유 한 구절.
    rp_auto_done_title: '{0} 초기화 패스를 자동으로 썼어요',
    rp_auto_done_msg: '{0} 썼어요(스마트 한도 초기화). 눌러서 사용량 설정 열기',
    rp_auto_unknown_title: '{0} 스마트 한도 초기화 — 결과를 확인해 주세요',
    rp_auto_unknown_msg: '{0} 쓰려고 했지만 성공했는지 알 수 없어요. 눌러서 사용량 설정에서 확인하세요',
    rp_auto_reason_blocked: '한도에 막혀서',
    rp_auto_reason_expiry: '패스가 곧 만료돼서',
    rp_auto_reason_reserved: '휴대폰에서 예약하셔서',
    rp_reserved_done_title: '예약한 {0} 초기화 패스를 썼어요',
    rp_reserved_done_msg: '휴대폰 앱에서 예약한 패스예요. 눌러서 사용량 설정 열기',
    rp_reserved_unknown_title: '예약한 {0} 초기화 패스 — 결과를 확인해 주세요',
  },
  en: {
    // #966 badge tooltip. 🔴 Twin of `pin_move_title` in the popup dictionary
    // (i18n.js) — separate runtimes, so the two copies are pinned identical by
    // test/pin-heal-guard.mjs.
    pin_move_title: 'Your primary organization changed',
    // #994 unit 3 — toolbar tooltip only; see the note on the Korean side.
    tip_rec: 'Consider moving from {0} to {1}',
    tip_order: 'Changing from {0} to {1}…',
    tip_blocked: 'Your usage is not reaching the server — open the extension to fix it',
    reset_soon_title: '{0} limit resetting soon',
    leftover_title: '{1}% of your {0} weekly limit is left',
    leftover_msg: 'It resets {0}. A good time for the work you have been putting off.',
    seat_check_notif_title: 'Still using this Claude seat?',
    seat_check_notif_msg: 'Your {0} admin is asking whether you still use your Claude {1} seat. No usage has shown up in the last 3 weeks.',
    down_ask_title: 'Switch Claude from {from} to {to}?',
    down_ask_body: 'Your recent usage would fit {to}, and you’d save ${save} next month. The change takes effect {day}, and you can cancel any time before then.',
    down_ask_accept: 'Switch to {to}',
    down_ask_decline: 'Not this time',
    vat_notice_notif_title: 'Company business number',
    vat_notice_notif_msg: 'From your {0} admin: add the business number to your personal subscription and the 10% VAT is dropped. Click to see it.',
    billday_confirm_title: 'Heavy usage: move back to {0}?',
    billday_confirm_msg: 'You are close to the limit of the lower plan Auto Bill Saver moved you to. Click to see the charge, and move back to {0} yourself if you need more.',
    billday_near_title: 'Not moved back: your renewal is close',
    billday_near_msg: 'Your subscription renews within a day. To move back to {0} now, click to see the charge.',
    seat_check_using: 'I use it',
    seat_check_not_using: "I don't. OK to remove",
    reset_soon_msg: '{0} usage will reset in ~5 minutes. Start big tasks after the reset!',
    reset_soon_usage_prefix: 'Currently at {0}%. ',
    debate_notif_done_title: 'The debate reached a conclusion',
    debate_notif_done_msg: 'Click to read it',
    debate_notif_asked_title: 'The moderator is asking for your view',
    debate_notif_asked_msg: 'Click to answer',
    debate_notif_budget_title: 'The debate used up its send limit',
    debate_notif_budget_msg: 'Choose whether to raise it or conclude',
    debate_notif_cap_title: 'The debate stopped at its send limit',
    debate_notif_cap_msg: 'Click to take a look',
    debate_notif_usage_title: 'The debate stopped',
    debate_notif_usage_msg: 'An AI is close to its usage limit — click to take a look',
    debate_notif_usage_msg_named: '{0} is close to its usage limit — click to take a look',
    debate_notif_stopped_title: 'The debate stopped',
    debate_notif_stopped_msg: 'Click to take a look',
    reset_done_title: '{0} limit reset!',
    reset_done_msg: "{0} usage has been reset. You're good to go!",
    alert_title: 'Usage reached {0}%',
    alert_5h: '5-hour usage reached {0}%.',
    alert_7d: '7-day usage reached {0}%.',
    opt_done_title: 'Plan changed',
    opt_done_msg: 'Changed from {0} to {1}.',
    opt_fail_title: 'Plan change failed',
    opt_already_title: 'Plan change cancelled',
    opt_already_msg: 'Your plan has already been changed to {0}.',
    opt_cancel_title: 'Downgrade cancelled',
    opt_cancel_msg: 'Keeping current plan ({0}).',
    // #2181 U4 — auto plan orders (bg/plan-auto.js). Mirrored in i18n.js for the popup card.
    pa_done_up_title: 'Plan upgraded automatically',
    pa_done_up_msg: "Your admin's auto-optimization changed {0} → {1}. Your payment method is charged right away.",
    pa_done_down_title: 'Plan downgrade scheduled automatically',
    pa_done_down_msg: '{0} → {1} — takes effect {2}. If your usage comes to fit your current plan before then, it is cancelled automatically. If you do not want it, tell us why with [I don\'t want this] in the popup — the schedule is cancelled and automatic decisions pause for 7 or 14 days.',
    pa_done_down_msg_cg: '{0} → {1} — takes effect {2}. If you do not want it, tell us why with [I don\'t want this] in the popup — the schedule is cancelled and automatic decisions pause for 7 or 14 days.',
    pa_cancel_down_title: 'Scheduled downgrade cancelled automatically',
    pa_cancel_down_msg: 'Your current usage fits {0}, so you stay on it.',
    pa_fail_title: 'Automatic plan change failed',
    pa_fail_msg: 'Changing {0} → {1} failed. It will not be retried.',
    pa_unknown_title: 'Checking automatic plan change',
    pa_unknown_msg: 'The result of {0} → {1} could not be confirmed. It will not be retried; the next collection will show the outcome.',
    po_title: 'Plan change request',
    po_msg: 'The {0} admin requested a change from {1} to {2}.',
    po_msg_ask: '{0} automatic plan optimization suggests upgrading from {1} to {2}. Nothing changes unless you accept.',
    po_msg_ask_link: '{0} automatic plan optimization suggests upgrading from {1} to {2}. Nothing changes until you pay on claude.ai.',
    po_accept: 'Apply',
    po_reject: 'Decline',
    weekly_title: 'Weekly Usage Report',
    sku_done_one: 'Team skill updated · {0} v{1}',
    sku_done_many: '{0} team skills updated',
    sku_by: '{0} published a new version',
    sku_more: '{0} and {1} more',
    sku_wait_one: 'New team skill version · {0} v{1}',
    sku_wait_many: '{0} new team skill versions',
    sku_wait_msg: 'Updating replaces your claude.ai copy with the new version',
    sku_update_all: 'Update all',
    sku_view: 'View',
    skr_title: 'Team skill added',
    skr_one: 'At the request of {1}, an admin of {0}, “{2}” was added to claude.ai{3}.',
    skr_one_noby: 'At the request of an admin of {0}, “{1}” was added to claude.ai{2}.',
    skr_where: ' ({0})',
    skr_many: 'At the request of an admin of {0}, {1} skills were added: {2}',
    skr_remove: 'Remove',
    skr_details: 'Details',
    win_5h: '5-hour',
    win_7d: '7-day',
    win_scoped: '{0} weekly',
    cf_title: 'Collection stopped',
    cf_paused_title: 'Collection paused',
    cf_session_msg: 'Session expired. Please sign in to Claude.ai again.',
    cf_transient_msg: 'Connection issue with Claude.ai. Will retry automatically.',
    cf_reminder_title: 'Collection stopped ({0}h)',
    cf_final_title: 'Collection has been stopped for a day',
    cf_final_msg: 'No further alerts. Collection resumes when you sign in to Claude.ai.',
    cf_btn_open: 'Open Claude.ai',
    cf_firstrun_title: 'Claude.ai sign-in required',
    cf_firstrun_msg: 'Please sign in to Claude.ai so the extension can collect your usage data.',
    notif_settings_hint: 'Manage alerts in extension settings.',
    notif_settings_btn: 'Settings',
    promo_push_btn: 'View',
    // Server sync blocked (email-provider guard 401). The popup CTA only reaches someone who
    // opens the popup, and this extension is built to be ignored — the badge/notification is the
    // only surface that reaches a user who never opens it.
    // See the Korean block for the three copy rules: name WHO the verification is for (a bare
    // "sign in" reads as the Claude login the user just completed), lead with the fact that
    // nothing is lost locally, and prefer user-facing wording over "the server".
    authblocked_title: 'Your usage is only being saved on this browser',
    authblocked_msg: 'You need to verify Claude Tuner — separate from your {0} sign-in. One email verification turns server sync back on.',
    authblocked_btn: 'Verify now',
    login_offer_title: 'Start with your Google account',
    login_offer_msg: "Sign in as {0} to save this browser's usage to your dashboard and unlock multi-device stats and plan recommendations.",
    login_offer_btn: 'Continue',
    login_offer_done_title: 'Signed in to Claude Tuner',
    login_offer_done_msg: 'Your usage is now saved to the dashboard for {0}.',
    authblock_r2_title: '3 days of usage saved only on this browser',
    authblock_r2_msg: 'Verify Claude Tuner once to merge usage across your browsers and devices, and to get plan recommendations based on how you actually use it.',
    authblock_r3_title: "You're missing 10 days of insights",
    authblock_r3_msg: 'Weekly trends, hourly heatmaps and 7-day forecasts are built from usage saved to Claude Tuner. One verification is all it takes.',
    authblock_r4_title: 'Last reminder',
    authblock_r4_msg: "Without verifying, your usage stays visible only on this browser. We won't remind you again — you can verify Claude Tuner any time from the extension icon.",
    // #2092 P2 reset-pass notifications. {0} = service, or 「service · org」 with 2+ cards for it.
    rp_notif_expiry2_title: '{0} reset pass expires within 2 days — worth using now',
    rp_notif_expiry1_title: '{0} reset pass expires within 24 hours — worth using now',
    rp_notif_expiry_msg: '{0} unused pass(es) · earliest expiry {1}. Unused passes are lost — click to open usage settings',
    rp_notif_limit_title: '{0} limit reached — a reset pass can clear it now',
    rp_notif_limit_msg: 'One of your reset passes lifts the blocked limit right away. Click to open usage settings',
    rp_notif_new_title: '{0}: new reset pass received',
    rp_notif_new_msg: 'New: {0} · held: {1}. Use it from usage settings when you hit a limit.',
    rp_notif_chatgpt_scope: '(Codex/Work limits only)',
    rp_auto_done_title: '{0} reset pass used automatically',
    rp_auto_done_msg: 'Used {0} (Smart Limit Reset). Click to open usage settings',
    rp_auto_unknown_title: '{0} Smart Limit Reset — please check the result',
    rp_auto_unknown_msg: 'Tried to use one {0}, but could not confirm it worked. Click to check your usage settings',
    rp_auto_reason_blocked: 'because you hit a limit',
    rp_auto_reason_expiry: 'because it was about to expire',
    rp_auto_reason_reserved: 'pass because you reserved it on your phone',
    rp_reserved_done_title: 'Your reserved {0} reset pass was used',
    rp_reserved_done_msg: 'You reserved it in the phone app. Click to open usage settings',
    rp_reserved_unknown_title: 'Your reserved {0} reset pass — please check the result',
  },
};
