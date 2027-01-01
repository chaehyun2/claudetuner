// Pure parsing for Claude's usage response — no chrome.*, no fetch, no Date.now().
//
// Same reason as bg/parse-chatgpt.js (#1315): bg/collect.js imports chrome-only siblings at the
// top, so these helpers were unreachable from anything but the extension itself, and the contract
// runner had to slice them out of the source text by signature string. Placement mirrors the
// ChatGPT side.
//
// 🔴 KEEP THIS FILE IMPORTABLE UNDER PLAIN NODE — bg/reset-time.js's normalizeResetTime is the only
// dependency it may take.
//
// Extracted from bg/collect.js with NO behaviour change; verified against the #1316 contract's
// captured case outputs.
import { normalizeResetTime } from './reset-time.js';
import {
  emptyResetPassKinds, emptyUsableKinds, FIVE_HOUR_SLOT, isPassCount, ticketsFromPasses, unknownResetPassSummary, WEEKLY_SLOT_RE,
} from './reset-pass-model.js';

/** Normalize raw extra_usage API response into a consistent shape */
export function normalizeExtraUsage(raw) {
  if (!raw) return null;
  return {
    is_enabled: raw.is_enabled || false,
    monthly_limit: raw.monthly_limit ?? null,
    used_credits: raw.used_credits ?? null,
    utilization: raw.utilization ?? null,
  };
}

/** This billing cycle's extra usage in cents, or null when there is none (#4778: whether the balance is worth reading). */
export function claudeExtraUsageCents(usageData) {
  const used = usageData?.extra_usage?.used_credits;
  return typeof used === 'number' && Number.isFinite(used) && used > 0 ? Math.round(used) : null;
}

// Cents past this are not a credit balance (same bound as the server, services/credit-balance.ts).
const CREDIT_MAX_CENTS = 1e9;
const creditCents = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= CREDIT_MAX_CENTS ? Math.round(v) : null);
const isFilled = (v) => (Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' && Object.keys(v).length > 0);

/**
 * What an account's credit amounts count: US cents, or another currency's minor units ('eur_minor'). null = not a currency.
 * The server only ever compares amounts of ONE account with each other, so the currency itself never matters to it.
 */
export function creditUnit(currency) {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  return currency === 'USD' ? 'usd_cents' : `${currency.toLowerCase()}_minor`;
}

/** The unit of this cycle's extra-usage counter, or null when /usage does not say (#4778). */
export function claudeExtraUsageUnit(usageData) {
  return creditUnit(usageData?.extra_usage?.currency);
}

/** Why a `/prepaid/credits` body cannot be read — 'error_body' | 'shape' | 'currency' — or null when it can (#4783). */
export function prepaidCreditsProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'shape';
  if (body.type === 'error') return 'error_body';
  const { promo_tranches: promo, tranches } = body;
  if (!Array.isArray(promo) || !Array.isArray(tranches) || [...promo, ...tranches].some((t) => !t || typeof t !== 'object')) return 'shape';
  // Every stated currency must be the same one, and at least one must be stated.
  const stated = new Set([body, ...promo, ...tranches].map((t) => t.currency).filter((c) => c != null));
  if (stated.size !== 1 || !creditUnit([...stated][0])) return 'currency';
  return promo.some((t) => creditCents(t.granted_amount_minor_units) === null || creditCents(t.remaining_amount_minor_units) === null) ? 'shape' : null;
}

/**
 * `/prepaid/credits` → how much of the usage credit is free (promotional) and whether any was ever
 * bought (#4778). Amounts only: tranche ids, program names, scopes and dates are dropped here.
 *
 * `promo_tranches` was captured live (2027-01-01). Purchased `tranches` carry the same granted / remaining fields (two live
 * accounts read correctly, 2027-01-02); one that does not gives null amounts and still counts as bought.
 * A purchase or past-credit field that is absent or of another shape is null = not known, never "no": the server then
 * claims nothing. `history_seen` = the response carries past credits whose kind we cannot tell.
 * null = unreadable (prepaidCreditsProblem says why).
 */
export function parseClaudePrepaidCredits(body) {
  if (prepaidCreditsProblem(body)) return null;
  const { promo_tranches: promo, tranches, last_paid_purchase_cents: lastPaid, past_credits: past } = body;
  const sumOf = (list, key) => {
    const xs = list.map((t) => creditCents(t[key]));
    return xs.includes(null) ? null : xs.reduce((a, b) => a + b, 0);
  };
  const currency = [body, ...promo, ...tranches].map((t) => t.currency).find((c) => c != null);
  const paidBefore = lastPaid === null ? false : creditCents(lastPaid) === null ? null : lastPaid > 0;
  return {
    unit: creditUnit(currency),
    promo_granted: sumOf(promo, 'granted_amount_minor_units'),
    promo_remaining: promo.reduce((a, t) => a + Math.min(creditCents(t.remaining_amount_minor_units), creditCents(t.granted_amount_minor_units)), 0),
    paid_granted: sumOf(tranches, 'granted_amount_minor_units'),
    paid_remaining: sumOf(tranches, 'remaining_amount_minor_units'),
    paid_seen: tranches.length > 0 ? true : paidBefore,
    history_seen: past === null ? false : past === undefined || typeof past !== 'object' ? null : isFilled(past),
  };
}

/**
 * Resolve the two model-scoped weekly slots from the usage response.
 *
 * Anthropic moved the per-model weekly limit out of the top-level
 * `seven_day_<model>` fields (now null) into the generic `limits[]` array:
 * entries with `kind === 'weekly_scoped'` carry `scope.model.display_name`
 * (e.g. "Fable") and a 0-100 `percent` on the same scale as the old
 * `.utilization`. We map each scoped entry into the two legacy numeric slots
 * (omelette / sonnet) so the entire server + chart pipeline keeps working
 * unchanged. The `model` sub-field is transient metadata: the server's epoch
 * observer reads it to label the slot; snapshot storage ignores it.
 *
 * Slot assignment is deterministic (sorted by model name) so a given model keeps
 * a stable slot — a single active scoped model always lands in the omelette slot.
 * Falls back to the legacy top-level fields when `limits[]` is absent/empty
 * (older API shape or a slot with no active scoped model).
 */
export function resolveScopedWeeklySlots(usageData) {
  const scoped = Array.isArray(usageData.limits)
    ? usageData.limits
        .filter((l) => l && l.kind === 'weekly_scoped' && l.scope?.model?.display_name)
        .map((l) => ({
          model: l.scope.model.display_name,
          utilization: l.percent ?? null,
          resets_at: l.resets_at ?? null,
        }))
        // Locale-independent (code-unit) order so slot assignment is deterministic
        // across browser locales — localeCompare could otherwise order two model names
        // differently per user and swap their slots.
        .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    : [];

  const slotFrom = (entry, legacy) => entry
    ? {
        utilization: entry.utilization,
        resets_at: normalizeResetTime(entry.resets_at),
        model: entry.model,
      }
    : {
        utilization: legacy?.utilization ?? null,
        resets_at: normalizeResetTime(legacy?.resets_at),
        model: null,
      };

  return {
    omelette: slotFrom(scoped[0], usageData.seven_day_omelette),
    sonnet: slotFrom(scoped[1], usageData.seven_day_sonnet),
  };
}

/**
 * The provider-response half of a Claude usage snapshot.
 *
 * Split out of buildUsageFields() (#1315), which mixed these five fields with the user's timezone,
 * UI language and poll settings. Those four are environment, not response — they cannot be pinned
 * by a fixture and their presence is what kept this whole block out of reach of a contract. The
 * caller re-joins the two halves; the key order is preserved so the emitted payload is unchanged.
 *
 * 🔴 Deliberately NOT null-tolerant: it reads `usageData.five_hour` without optional chaining, the
 * same as resolveScopedWeeklySlots below it, so a null response throws here rather than producing
 * a snapshot of nulls that would look like a real reading of an idle account. Preserved from the
 * original; changing it is a decision, not a cleanup.
 */
/**
 * TRUE when Claude answered but told us nothing — every window null and no scoped limits.
 *
 * 🔴 THIS IS NOT "we have not collected yet", and the difference is the whole point. Anthropic
 * stopped giving Free-plan accounts their windows at 2026-08-21 17:00 UTC: the request still
 * returns 200 and the KEYS ARE STILL THERE, filled with explicit `null`, with `limits: []`
 * (verified against a live Free account 2026-09-10; 821 weekly active users). The widgets could
 * not tell that apart from a cold start, so they rendered "수집 중" or nothing at all and a user
 * reasonably concluded the extension was broken — which is what inquiry #198 actually was.
 *
 * 🪤 DELIBERATELY NOT A PLAN CHECK. Gating on `plan === 'Free'` would be a guess about WHY, would
 * miss any other plan this happens to, and would keep lying after Anthropic changes it back. The
 * response's own emptiness is the fact; the plan is a story about it.
 *
 * Returns false for a null/absent response: that is a FAILED read, which the error path already
 * describes and must not be relabelled as "the provider withheld it".
 */
export function claudeUsageWithheld(usageData) {
  if (!usageData || typeof usageData !== 'object' || Array.isArray(usageData)) return false;
  const empty = (w) => w == null || w.utilization == null;
  if (!empty(usageData.five_hour) || !empty(usageData.seven_day)) return false;
  if (!empty(usageData.seven_day_omelette) || !empty(usageData.seven_day_sonnet)) return false;
  // A scoped limit is still usage we can show, so its presence means nothing was withheld.
  if (Array.isArray(usageData.limits) && usageData.limits.length > 0) return false;
  // 🔴 THE WINDOWS WE WATCH BUT DO NOT RENDER COUNT TOO. cl2 (drift-obs.js) watches six more keys
  // because we could not answer "did the usage move somewhere else in this response". If it ever
  // does move there, the conventional windows go null and this predicate would have said "the
  // provider withheld it" — a FALSE statement while the provider is in fact serving usage we
  // simply cannot draw yet. Not drawing it is a gap; asserting it was not sent is a lie, and this
  // whole change exists to stop the widget saying untrue things.
  //
  // 🪤 SPELLED OUT, NOT LOOPED. `usageData[k]` slips past the read-set scan in
  // test/provider-contract-guard.mjs section [6], which derives "what this file reads" from
  // `usageData.<field>`. A bracket index makes that derivation blind, so the guard rejects it —
  // rightly: the point of the scan is that a field this file reads cannot become invisible.
  if (!empty(usageData.nimbus_quill)) return false;
  if (!empty(usageData.spend)) return false;
  if (!empty(usageData.seven_day_opus)) return false;
  if (!empty(usageData.seven_day_cowork)) return false;
  if (!empty(usageData.seven_day_oauth_apps)) return false;
  if (!empty(usageData.seven_day_breakdown)) return false;
  return true;
}

/**
 * The keys cl2 added over cl1 (bg/drift-obs.js DRIFT_KEYSETS). Exported so a guard can execute
 * both sides and prove this list has not drifted from the keyset — a silent divergence would put
 * the notice back over a window the provider actually served.
 */
export const CL2_WATCHED_WINDOWS = [
  'nimbus_quill', 'spend', 'seven_day_opus', 'seven_day_cowork',
  'seven_day_oauth_apps', 'seven_day_breakdown',
];

// ── Weekly usage by surface (#3525) ─────────────────────────────────────────────────────────────
// `seven_day_breakdown` (live capture 2026-12-13, Max): how this week's usage splits across Claude
// Code, chat, Cowork and other. Per row, `percent` = share of the week's usage, `percent_of_limit` =
// share of the weekly limit (the rows sum to ~seven_day.utilization). Weekly only, integers.
//
// 🔴 A CLOSED KEY LIST, and only two numbers per key leave this parser. `display_name` is localized
// text and `as_of` is noise; an unknown key is dropped rather than forwarded, so the provider cannot
// put a new label on the wire through us. The server enforces the same list (claude-surface-usage.ts).
export const CLAUDE_SURFACE_KEYS = ['claude_code', 'chat', 'cowork', 'other'];
const SURFACE_WINDOW_ROUND_MS = 60 * 1000;

function surfacePercent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v) : null;
}

/**
 * `{ window_started_at, surfaces: { <key>: { share, of_limit } } }`, or null when the response has
 * no usable breakdown (absent on this plan, malformed, or no known key with a number). Pure.
 * The window start is ROUNDED to the nearest minute. 🔴 Not floored: Claude reports an on-the-hour
 * start with ±0.5 s of jitter (measured 2026-12-13: 01:59:59.6 … 02:00:00.4), so flooring flipped
 * between :59 and :00 on every other read — two server rows per week, and a "new week" resend on
 * nearly every cycle (~4,700 PUT/h in 1.58.2–1.59.1). Rounding is stable for any start that is not
 * itself ~30 s past a minute; bg/surface-usage.js also treats starts within 10 min as one week.
 */
export function parseClaudeSurfaceBreakdown(usageData) {
  if (!usageData || typeof usageData !== 'object') return null;
  const b = usageData.seven_day_breakdown;
  if (!b || typeof b !== 'object' || !Array.isArray(b.rows)) return null;
  const startMs = typeof b.window_started_at === 'string' ? Date.parse(b.window_started_at) : NaN;
  if (!Number.isFinite(startMs)) return null;
  const surfaces = {};
  for (const row of b.rows) {
    const key = row && row.key;
    if (!CLAUDE_SURFACE_KEYS.includes(key) || key in surfaces) continue;
    const share = surfacePercent(row.percent);
    const ofLimit = surfacePercent(row.percent_of_limit);
    if (share === null && ofLimit === null) continue;
    surfaces[key] = { share, of_limit: ofLimit };
  }
  if (Object.keys(surfaces).length === 0) return null;
  const windowStart = new Date(Math.round(startMs / SURFACE_WINDOW_ROUND_MS) * SURFACE_WINDOW_ROUND_MS).toISOString();
  return { window_started_at: windowStart, surfaces };
}

// ── Claude Duet credits (#3533) ─────────────────────────────────────────────────────────────────
// `maple_sundial` (live capture 2026-12-13, Ultra): the promotional Duet credit that claude.ai's
// settings screen shows as 「Claude Duet 크레딧」 — a weekly dollar budget (`limit_dollars`,
// `remaining_dollars`, `resets_at`) with a rolling 24-hour cap inside it (`daily_limit_dollars`,
// `daily_remaining_dollars`, `daily_resets_at`). The numbers matched the settings screen exactly.
//
// Feeds the in-page Duet card and chip (local record) and, since #3608, a sparse server copy for the
// mobile App (bg/duet-credit.js syncDuetCredit — dollar amounts, times and status only). Never put on
// a snapshot.
//
// The response says nothing about WHICH budget Duet is drawing from right now — the panel derives
// that (usage-shared.js duetCreditView) from these numbers and the terms text: credits first,
// then the plan once either credit cap is spent.
const DUET_MAX_DOLLARS = 1e6; // a dollar figure past this is not a credit balance

function duetDollars(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= DUET_MAX_DOLLARS
    ? Math.round(v * 100) / 100 : null;
}
function duetTime(v) {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function duetPercent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}
// `state` is a provider enum we have seen only as "available". It is kept only when it is a short
// lowercase token, so an unexpected value is shown as unknown rather than echoed into the page.
const DUET_STATE_RE = /^[a-z][a-z_]{0,31}$/;

/**
 * The Duet credit block, normalized, or null when the response carries none (not offered on this
 * account, or no usable weekly budget). Pure; never throws.
 */
export function parseClaudeDuetCredit(usageData) {
  if (!usageData || typeof usageData !== 'object') return null;
  const m = usageData.maple_sundial;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const limit = duetDollars(m.limit_dollars);
  if (!limit) return null; // no budget → nothing to draw
  const used = duetDollars(m.used_dollars);
  let remaining = duetDollars(m.remaining_dollars);
  if (remaining === null && used !== null) remaining = Math.max(0, Math.round((limit - used) * 100) / 100);
  if (remaining === null) return null;
  const dailyLimit = duetDollars(m.daily_limit_dollars);
  const dailyRemaining = dailyLimit ? duetDollars(m.daily_remaining_dollars) : null;
  const extra = usageData.extra_usage;
  return {
    state: typeof m.state === 'string' && DUET_STATE_RE.test(m.state) ? m.state : 'unknown',
    limit,
    remaining: Math.min(remaining, limit),
    resets_at: duetTime(m.resets_at),
    daily_limit: dailyLimit,
    daily_remaining: dailyRemaining === null ? null : Math.min(dailyRemaining, dailyLimit),
    daily_resets_at: dailyLimit ? duetTime(m.daily_resets_at) : null,
    available_again_at: duetTime(m.available_again_at),
    ends_at: duetTime(m.ends_at),
    // The plan's own weekly reading and the extra-usage switch, for the 「플랜 한도로 작동 중」 view.
    plan_week: duetPercent(usageData.seven_day?.utilization),
    plan_week_resets_at: duetTime(usageData.seven_day?.resets_at),
    // The 5-hour plan window too: either plan window at 100% sends work to extra usage (R1-B1).
    plan_5h: duetPercent(usageData.five_hour?.utilization),
    plan_5h_resets_at: duetTime(usageData.five_hour?.resets_at),
    extra_enabled: !!(extra && typeof extra === 'object' && extra.is_enabled === true),
  };
}

export function parseClaudeUsageWindows(usageData) {
  const scopedSlots = resolveScopedWeeklySlots(usageData);
  return {
    five_hour: {
      utilization: usageData.five_hour?.utilization ?? null,
      resets_at: normalizeResetTime(usageData.five_hour?.resets_at),
    },
    seven_day: {
      utilization: usageData.seven_day?.utilization ?? null,
      resets_at: normalizeResetTime(usageData.seven_day?.resets_at),
    },
    seven_day_omelette: scopedSlots.omelette,
    seven_day_sonnet: scopedSlots.sonnet,
    extra_usage: normalizeExtraUsage(usageData.extra_usage),
  };
}

// Which windows a grant clears decides its kind — the grant carries no kind field, and the
// claude.ai bundle classifies it from `clears[]` the same way (docs/plans/usage-reset-passes.md
// §1.1). The values are already our slot names (five_hour / seven_day / seven_day_*).
//
// 🔴 STRICT, because a kind is a promise about what one pass clears (canClearNow reads the kind,
// not the grant): `full` must clear five_hour AND the plain seven_day, `weekly` the plain seven_day
// without five_hour, `five_hour` five_hour alone. A grant clearing five_hour + only a scoped weekly
// (seven_day_opus) is none of them — calling it `full` claimed it lifts the plain 7d limit (Codex
// 1R). Such combinations are `unknown`: observed, never counted or offered.
//
// `model` (#2938): a grant clearing ONLY scoped weekly windows — no five_hour, no plain seven_day.
// Measured 2026-11-11: the 「Fable 초기화」 grants (`launch-2610-fable*`) clear exactly
// ['seven_day_overage_included'] with `gives_back_weekly: true`. It never lifts the 5h or the plain
// 7d limit, so canClearNow / resetPassAdvice ignore it (it is not in KIND_CLEARS); it is held,
// counted and drawn as its own ticket. 🔴 The grant's own `type` field is NOT used: the Fable grants
// arrive as `type: "full"`, which they are not.
const SEVEN_DAY_SLOT = 'seven_day';
export function claudeResetPassKind(clears) {
  const fiveHour = clears.includes(FIVE_HOUR_SLOT);
  const sevenDay = clears.includes(SEVEN_DAY_SLOT);
  const anyWeekly = clears.some((c) => WEEKLY_SLOT_RE.test(c));
  if (fiveHour && sevenDay) return 'full';
  if (!fiveHour && sevenDay) return 'weekly';
  if (fiveHour && !anyWeekly) return 'five_hour';
  if (!fiveHour && anyWeekly) return 'model';
  return 'unknown';
}

/**
 * The model a `model` grant resets, or null. Needs TWO agreeing facts: the usage response's own
 * scoped weekly limits (`limits[]` weekly_scoped display names) and the grant's label naming
 * exactly one of them. The label is read here and dropped — never stored or sent (plan §2).
 * Ambiguous or absent → null, and the surfaces say 「모델 초기화」 without a name.
 */
function scopedModelNames(usageData) {
  return Array.isArray(usageData?.limits)
    ? usageData.limits
      .filter((l) => l && l.kind === 'weekly_scoped' && typeof l.scope?.model?.display_name === 'string')
      .map((l) => l.scope.model.display_name.trim())
      .filter(Boolean)
    : [];
}
function grantModelName(label, names) {
  if (typeof label !== 'string' || !names.length) return null;
  const lower = label.toLowerCase();
  const hits = [...new Set(names.filter((n) => lower.includes(n.toLowerCase())))];
  return hits.length === 1 ? hits[0].slice(0, 40) : null;
}

/**
 * The used percent of the model limit one grant resets — its label names exactly one scoped model of
 * this response (the same matching as model_name). null when the grant, its model, or the limit is
 * not readable. The auto-use consumer's 「is that model still at its wall?」 (batch review 1.58.0).
 */
export function claudeModelGrantUsed(usageData, grantId) {
  const g = Array.isArray(usageData?.cedar_ember?.grants) ? usageData.cedar_ember.grants.find((x) => x && x.id === grantId) : null;
  const name = g ? grantModelName(g.label, scopedModelNames(usageData)) : null;
  if (!name) return null;
  const hit = usageData.limits.find((l) => l && l.kind === 'weekly_scoped' && typeof l.scope?.model?.display_name === 'string'
    && l.scope.model.display_name.trim().slice(0, 40) === name);
  return hit && typeof hit.percent === 'number' ? hit.percent : null;
}

/** `{ model_name, model_gives_back_weekly }` over the held model grants (null / false when none). */
function modelPassFacts(grants) {
  const names = new Set(grants.map((g) => g.name));
  return {
    model_name: names.size === 1 ? [...names][0] : null,
    model_gives_back_weekly: grants.length > 0 && grants.every((g) => g.givesBack),
  };
}

const isTimestamp = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));

// `ineligible_reason` is a provider enum. Only the values the claude.ai bundle lists (plan §1.1) are
// kept; anything else — a new value, free text — collapses to 'other', so P0b counts a closed
// vocabulary and never carries provider prose.
const INELIGIBLE_REASONS = new Set([
  'config_off', 'tier', 'seat', 'mobile', 'surface', 'cli_version', 'no_grant', 'tenure',
  'other_experiment', 'control', 'not_enrolled', 'plan_changed', 'unavailable',
]);
const INELIGIBLE_REASON_OTHER = 'other';

function claudeEligibility(ce) {
  const eligible = typeof ce.eligible === 'boolean' ? ce.eligible : null;
  let reason = null;
  if (eligible !== true && ce.ineligible_reason != null) {
    reason = INELIGIBLE_REASONS.has(ce.ineligible_reason) ? ce.ineligible_reason : INELIGIBLE_REASON_OTHER;
  }
  return { eligible, ineligible_reason: reason };
}

/**
 * Reset passes from Claude's `/usage?cedar_ember=1` response → { summary, passes }
 * (ResetPassSummary / ResetPass[], bg/reset-pass-model.js). Pure; never throws.
 *
 * 🔴 「모름」 IS NOT 0장. A missing/null `cedar_ember` (the bare `/usage` sends null),
 * `eligible !== true`, or an unreadable block all answer known:false — the renderer hides the
 * pass row instead of claiming the user holds none.
 *
 * Kept: grant id (a global promotion id, not personal) as pass_key, counts, window names, times,
 * `eligible` and `ineligible_reason` (enum token or 'other' — P0b counts reasons; filled on the
 * known:false summary too). Never kept: `label`, `event_props` (tier / tenure / billing),
 * `blocking` contents — only whether blocking is non-empty.
 *
 * usable_by_kind counts a grant only if it is `usable_now`, blocks on nothing, and — when the
 * response names one — is `next_grant_id`: claude.ai spends exactly that grant, so a usable full
 * grant behind a five_hour `next_grant_id` would not be the one the button uses.
 *
 * Unknown kinds (clears names no window we know) stay in `passes` and `by_kind.unknown` for
 * observation but are not added to `available` / `usable_now`, matching the ChatGPT rule.
 */
export function parseClaudeResetPasses(usageData, now = Date.now()) {
  try {
    const ce = usageData?.cedar_ember;
    if (!ce || typeof ce !== 'object' || Array.isArray(ce)) return { summary: unknownResetPassSummary('claude', now), passes: [] };
    const eligibility = claudeEligibility(ce);
    const unknown = () => ({ summary: { ...unknownResetPassSummary('claude', now), ...eligibility }, passes: [] });
    if (ce.eligible !== true || !Array.isArray(ce.grants)) return unknown();
    const nextGrantId = typeof ce.next_grant_id === 'string' ? ce.next_grant_id : null;

    const passes = [];
    const usableByKind = emptyUsableKinds();
    let blocked = false;
    const modelNames = scopedModelNames(usageData);
    // Per `model` grant: the model it names (null = unnamed) and whether it also gives back the
    // weekly usage that model consumed. Summarised below; nothing per grant leaves this function.
    const modelGrants = [];
    for (const g of ce.grants) {
      // 🔴 A MALFORMED grant makes the whole summary 「모름」. Skipping it and answering
      // known:true would report "0장" for a pass we simply could not read.
      if (!g || typeof g !== 'object' || Array.isArray(g) || typeof g.id !== 'string' || !g.id
        || !isPassCount(g.resets_left) || (g.ends_at !== null && !isTimestamp(g.ends_at))) {
        return unknown();
      }
      // Well-formed but not held: used up, expired, or an explicit `ends_at: null` (claude.ai drops
      // those itself — expiry is mandatory). A MISSING ends_at key is malformed (caught above).
      if (g.resets_left === 0 || g.ends_at === null || Date.parse(g.ends_at) <= now) continue;
      // A HELD grant whose `clears` is missing or unreadable is malformed too: without it we cannot
      // say what the pass is, and counting it as an uncounted `unknown` would read as "0장".
      if (!Array.isArray(g.clears) || !g.clears.every((c) => typeof c === 'string')) return unknown();
      const rawClears = g.clears;
      const clears = rawClears.filter((c) => c === FIVE_HOUR_SLOT || WEEKLY_SLOT_RE.test(c));
      const kind = claudeResetPassKind(clears);
      passes.push({
        provider: 'claude',
        kind,
        clears,
        left: g.resets_left,
        total: isPassCount(g.resets_total) ? g.resets_total : null,
        starts_at: isTimestamp(g.starts_at) ? g.starts_at : null,
        expires_at: g.ends_at,
        usable_now: typeof g.usable_now === 'boolean' ? g.usable_now : null,
        requires_limit: typeof g.use_requires_limit === 'boolean' ? g.use_requires_limit : null,
        pass_key: g.id.slice(0, 100),
        raw_type: rawClears.join(',').slice(0, 200),
      });
      const grantBlocked = Array.isArray(g.blocking) && g.blocking.length > 0;
      if (kind === 'model') {
        modelGrants.push({ name: grantModelName(g.label, modelNames), givesBack: g.gives_back_weekly === true });
        // claude.ai offers a model reset its own button beside the weekly one while `next_grant_id`
        // names the weekly grant (measured 2026-11-11), so next_grant_id does not gate this kind.
        // Its `blocking` does not feed blocked_by_other: that flag is about the 5h / 7d passes.
        if (g.usable_now === true && !grantBlocked) usableByKind.model += g.resets_left;
        continue;
      }
      if (kind !== 'unknown' && grantBlocked) blocked = true;
      if (kind !== 'unknown' && g.usable_now === true && !grantBlocked && (nextGrantId === null || g.id === nextGrantId)) {
        usableByKind[kind] += g.resets_left;
      }
    }

    const byKind = emptyResetPassKinds();
    let available = 0;
    let usableNow = null;
    let nextExpires = null;
    for (const p of passes) {
      byKind[p.kind] += p.left;
      if (p.kind === 'unknown') continue;
      available += p.left;
      // A model pass is held (available, tickets) but says nothing about the account windows:
      // usable_now and next_expires_at stay about the 5h / 7d passes, as the server reads them.
      if (p.kind === 'model') continue;
      if (p.usable_now !== null) usableNow = (usableNow ?? 0) + (p.usable_now ? p.left : 0);
      if (nextExpires === null || Date.parse(p.expires_at) < Date.parse(nextExpires)) nextExpires = p.expires_at;
    }
    return {
      summary: {
        provider: 'claude',
        known: true,
        available,
        usable_now: usableNow,
        by_kind: byKind,
        next_expires_at: nextExpires,
        blocked_by_other: blocked,
        cooldown_until: isTimestamp(ce.cooldown_until) ? ce.cooldown_until : null,
        observed_at: now,
        ...eligibility,
        kinds_known: true,
        usable_by_kind: usableByKind,
        tickets: ticketsFromPasses(passes, now),
        ...modelPassFacts(modelGrants),
      },
      passes,
    };
  } catch {
    return { summary: unknownResetPassSummary('claude', now), passes: [] };
  }
}

/**
 * VAT verdict of a personal subscription from claude.ai `GET /api/stripe/{org}/invoices` (#2157).
 * Live shape (2026-10-05): an array of `{ total, total_excluding_tax, currency, status, created_ts, … }`
 * in minor units. The verdict comes from the NEWEST paid invoice that actually charged something:
 *   tax = total − total_excluding_tax  →  > 0 'charged' (no business number in Korea) · else 'none'.
 * Zero-total invoices (credits, free switches) and unpaid ones say nothing about tax and are skipped.
 * Only the verdict and that invoice's date leave this function — never an amount.
 * @returns {{ status: 'charged'|'none', invoiceAt: string } | null} null = nothing to judge from
 */
export function parseClaudeVatStatus(invoices) {
  if (!Array.isArray(invoices)) return null;
  let newest = null;
  for (const inv of invoices) {
    if (!inv || typeof inv !== 'object' || inv.status !== 'paid') continue;
    const { total, total_excluding_tax: net, created_ts: ts } = inv;
    if (![total, net, ts].every(Number.isFinite) || total <= 0) continue;
    if (!newest || ts > newest.ts) newest = { ts, tax: total - net };
  }
  if (!newest) return null;
  return { status: newest.tax > 0 ? 'charged' : 'none', invoiceAt: new Date(newest.ts * 1000).toISOString() };
}

/**
 * Tax on the NEXT bill, from claude.ai `GET /api/stripe/{org}/upcoming_invoice` (#2157, shadow).
 * Live shape (2026-10-06): `{ invoice: { total, currency, status: 'draft', lines: [{ total, proration, … }], … } }`
 * — no tax field, so tax = total − Σ lines[].total. Stripe recomputes the preview with the customer's
 * CURRENT tax IDs, so a business number entered today should show here at once, unlike the paid invoices
 * (unverified on a taxed account — collected next to the invoice verdict to compare before use).
 * Only the verdict leaves this function — never an amount.
 * @returns {'charged'|'none'|null|undefined} null = nothing to judge (no upcoming bill, zero total) ·
 *   undefined = unreadable body
 */
export function parseClaudeUpcomingVat(body) {
  if (!body || typeof body !== 'object') return undefined;
  const inv = body.invoice;
  if (inv === null) return null;
  if (!inv || typeof inv !== 'object' || !Array.isArray(inv.lines) || !Number.isFinite(inv.total)) return undefined;
  if (inv.total <= 0 || inv.lines.length === 0) return null;
  let lines = 0;
  for (const l of inv.lines) {
    if (!Number.isFinite(l?.total)) return undefined;
    lines += l.total;
  }
  return inv.total - lines > 0 ? 'charged' : 'none';
}

/**
 * Billing country from claude.ai `GET /api/organizations/{org}/address` (#2157): `billing_address.country`
 * (ISO 3166-1 alpha-2, e.g. 'KR'). Decides whether a verdict is VAT at all — a US "tax" is sales tax,
 * which a business number does not remove. Only the country code leaves this function.
 * @returns {string|null} null = no billing address / unreadable
 */
export function parseClaudeBillingCountry(body) {
  const c = body?.billing_address?.country;
  return typeof c === 'string' && /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : null;
}
