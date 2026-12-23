// Builds the usage payload the in-page sidebar renders, and pushes it.
// Moved verbatim out of background.js (#1126); only the `export` keywords and these imports are new.
import { calcPredictedAtReset } from '../ui/prediction-core.js';
import { capEtaHours } from '../ui/usage-tiers.js';
import { formatDuration } from '../ui/card-view/format.js';
import { usageWithheldIsFreeCutover } from '../ui/util.js';
import { hasProviderPermission } from './providers.js';
import { SITE_TAB_PATTERNS } from './constants.js';
import { getLastStatus, getUsageHistory } from './storage.js';
import { getProviderState, liveProviderErrors } from './provider-state.js';
import { resetPassSiteUrl, resetPassHelpUrl, clearNowCall, blockedSlotsOf, pastWeeklyBlocks, orgHistory, liveResetPasses } from './reset-pass-model.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';
import { readRpAuto } from './reset-pass-offer.js';

// === Sidebar Usage: build data for content script ===
export async function buildSidebarUsageData(reqOrgId, provider, account) {
  const wantProvider = provider || 'claude';
  const [status, history, local] = await Promise.all([
    getLastStatus(),
    getUsageHistory(),
    new Promise(r => chrome.storage.local.get({ collectedOrgs: [], sidebarLang: null }, r)),
  ]);

  const allOrgs = local.collectedOrgs || [];
  // The Claude snapshot only describes Claude data — never apply it to a
  // non-Claude provider's panel (ChatGPT/Gemini).
  const snapshot = wantProvider === 'claude' ? status?.snapshot : null;

  // Each provider's in-page panel only displays that provider's data.
  const collectedOrgs = allOrgs.filter(o => (o.provider || 'claude') === wantProvider);
  if (!snapshot && collectedOrgs.length === 0) return noDataReason(wantProvider);

  // Determine which org to show. Claude content scripts pass the active org id
  // (lastActiveOrg cookie) and we respect it strictly. Non-Claude panels pass
  // no org id — fall back to the pinned/first org of that provider.
  let orgData = null;
  if (reqOrgId && collectedOrgs.length > 0) {
    orgData = collectedOrgs.find(o => o.uuid === reqOrgId);
    // Requested org not collected: return null (don't fall back to another org)
    if (!orgData) return null;
  }
  if (!orgData && collectedOrgs.length > 0) {
    // A `localOnly` org (ChatGPT's personal account while a workspace is active) was not read and is
    // not the account the page is on — never the in-page panel's pick, even when pinned (Codex R2-B1).
    // ChatGPT marks the account the site is on (`isActive`): the panel sits ON that site, so it beats a
    // pin to another account. Providers without the mark keep pinned → first.
    const readable = collectedOrgs.filter(o => !o.localOnly);
    // Gemini (#2709): the tab's Google account. Once orgs carry `authuser`, a tab whose account has
    // not been collected yet shows nothing rather than ANOTHER account's numbers — the defect this
    // replaces. The address the page shows decides; /u/<n> alone is only a fallback, because it
    // shifts when an earlier account signs out (Codex R1-B2) — and when both are known they must
    // agree with the same org. Orgs from the single-account path carry no `authuser` and keep the old pick.
    // A known page address applies to EVERY org, including ones an older version stored without
    // `authuser` — otherwise such an org is shown under another account's page (Codex R2-B1).
    const pageEmail = account && account.email ? account.email.toLowerCase() : null;
    if (pageEmail) {
      orgData = readable.find(o => (o.email || '').toLowerCase() === pageEmail) || null;
      // Empty, not the provider's error: that status describes the DEFAULT account (collectGemini).
      if (!orgData) return null;
    } else if (account && Number.isInteger(account.authuser) && readable.some(o => Number.isInteger(o.authuser))) {
      orgData = readable.find(o => o.authuser === account.authuser) || null;
      if (!orgData) return null;
    } else {
      orgData = readable.find(o => o.isActive) || readable.find(o => o.isPrimary) || readable[0] || null;
    }
  }

  // Prefer snapshot when it's for the same org and is newer than collectedOrgs.
  // Between setStatus (updates snapshot) and collectedOrgs write (happens after multi-org
  // polling), collectedOrgs can be stale — use timestamp comparison to pick the fresher source.
  const snapshotOrgMatch = snapshot && orgData &&
    snapshot.claude_org_uuid === orgData.uuid &&
    snapshot.five_hour?.utilization != null;
  const useSnapshot = snapshotOrgMatch && status?.timestamp &&
    (!orgData.updatedAt || status.timestamp >= orgData.updatedAt);

  // 🔴 THE SNAPSHOT MAY ONLY FILL IN FOR THE ORG IT DESCRIBES. `useSnapshot` above checks the UUID,
  // but the FALLBACK arms below used to read `snapshot?.…` unconditionally — so asking for org B
  // while the snapshot belonged to org A returned A's percentages under B's name. Reproduced by
  // Codex on the 1.29.71 batch review (A = 25/35 shown for an empty B), and it is the worst shape
  // in this file: not a stale number or a missing one, but SOMEBODY ELSE'S number wearing this
  // org's label. The popup got B right, so our own two screens disagreed.
  //
  // 🪤 `snap` is NOT simply `snapshotOrgMatch`. That one also requires a non-null 5h utilization
  // (it decides which SOURCE IS FRESHER), and reusing it here would drop the legacy single-org
  // case, where there is no collectedOrgs entry at all and the snapshot is the only data we have.
  // The question here is narrower: does this snapshot describe the org being rendered?
  //
  // 🪤 `!orgData` is NOT enough on its own. When a specific org WAS requested but the list is empty
  // (a fresh profile, a cleared storage, a provider whose orgs have not been written yet), orgData
  // is null and the snapshot — which may describe a completely different org — would be admitted
  // under the requested id. Codex found this exact combination missing from the first cut. So a
  // requested id must still match; only an UNSPECIFIED request falls back freely, which is the
  // legacy single-org path.
  const snapIsThisOrg = !!snapshot && (orgData
    ? snapshot.claude_org_uuid === orgData.uuid
    : (!reqOrgId || snapshot.claude_org_uuid === reqOrgId));
  const snap = snapIsThisOrg ? snapshot : null;

  const h5 = useSnapshot ? snapshot.five_hour.utilization : (orgData?.h5 ?? snap?.five_hour?.utilization ?? null);
  const d7 = useSnapshot ? (snapshot.seven_day?.utilization ?? orgData?.d7 ?? null) : (orgData?.d7 ?? snap?.seven_day?.utilization ?? null);
  const r5 = useSnapshot ? (snapshot.five_hour?.resets_at ?? orgData?.resetsAt5h ?? null) : (orgData?.resetsAt5h ?? snap?.five_hour?.resets_at ?? null);
  const r7 = useSnapshot ? (snapshot.seven_day?.resets_at ?? orgData?.resetsAt7d ?? null) : (orgData?.resetsAt7d ?? snap?.seven_day?.resets_at ?? null);
  // Same rule for the plan label: naming this org with another org's tier is the same mistake in
  // words rather than numbers.
  const plan = orgData?.plan || snap?.plan || null;

  // Extra usage
  const eu = orgData?.extraUsage;
  const euEnabled = !!(eu && eu.is_enabled);
  const euUsed = eu?.used_credits ?? null;
  const euLimit = eu?.monthly_limit ?? null;

  // Prediction calculation (reuse popup logic)
  // Legacy org-less points belong to the Claude PRIMARY org only — the same rule as the popup's
  // _filteredHistory (ui/state.js). A secondary org must not inherit them: the 7d model reads prior
  // cycles from this history, so another org's past weeks would become this org's "usual final".
  const legacyIsThisOrg = wantProvider === 'claude' && (!orgData || !!orgData.isPrimary);
  const fc5h = calcSidebarPrediction(history, 'h5', h5, r5, reqOrgId || orgData?.uuid, legacyIsThisOrg, wantProvider);
  const fc7d = calcSidebarPrediction(history, 'd7', d7, r7, reqOrgId || orgData?.uuid, legacyIsThisOrg, wantProvider, orgData?.w7s ?? null);
  const pred5h = fc5h ? fc5h.predicted : null;
  const pred7d = fc7d ? fc7d.predicted : null;
  // When the forecast reaches the limit BEFORE the reset: the moment it does (epoch ms, to the
  // minute). The input strips turn it into 「N 대기」 (reset − hit) — the popup's wait headline.
  // The wait comes from the exact moment; the moment itself travels minute-rounded, which is all the
  // tooltip shows and keeps the strips' "did anything change" comparison from firing every poll.
  const wait5h = waitSpan(fc5h ? fc5h.hitAt : null, r5);
  const wait7d = waitSpan(fc7d ? fc7d.hitAt : null, r7);
  const hit5h = toMinute(fc5h ? fc5h.hitAt : null);
  const hit7d = toMinute(fc7d ? fc7d.hitAt : null);

  // Language detection
  const lang = local.sidebarLang || (snapshot?.user_lang) || 'en';

  // No-limit plan (Gemini Workspace/Business/Enterprise): the collector sets this
  // by plan (these seats report 0% windows, not null), so trust the stored flag.
  const noLimits = !!orgData?.noLimits;

  // Per-feature buckets and provider-declared model gates ride along for the in-page panels.
  // 🔴 ChatGPT ONLY, by construction rather than by convention: the note the sidebar draws next to
  // these ("the percentage excludes text chat") is true for ChatGPT and false for Claude, whose
  // gauge really is all usage. `wantProvider` is the resolved provider, not a non-Claude catch-all
  // — the same distinction #1209's guard pins down on the dashboard, where gating on "not Claude"
  // would have put the note on Gemini.
  const isChatGPT = wantProvider === 'chatgpt';
  const addl = isChatGPT && Array.isArray(orgData?.additionalLimits) ? orgData.additionalLimits : null;
  const gates = isChatGPT && Array.isArray(orgData?.modelGates) ? orgData.modelGates : null;

  // 🔴 The reported window SPANS. They were already stored on the org (`w5s`/`w7s`, written by the
  // collectors) and simply never returned here, so every in-page widget labelled by SLOT instead —
  // "주간 사용률" on ChatGPT Free's 30-day window (inquiry #198). The popup got this right in #954
  // via ui/util.js; the content scripts could not, because the data stopped at this function.
  const w5s = orgData?.w5s ?? null;
  const w7s = orgData?.w7s ?? null;

  // 🔴 The provider answered and withheld the windows (inquiry #198). Distinct from "no data yet",
  // which is what every widget used to say in this situation — and saying "수집 중" about something
  // that will never arrive is how a provider policy change reads as our bug.
  //
  // 🔴 THE STORED FLAG IS NECESSARY, NOT SUFFICIENT. It records a fact about ONE response; the
  // values below are assembled from several sources (this org, a possibly fresher snapshot, an
  // adaptive-poll cache) by writers that do not all set it. Trusting it alone put the notice over
  // working gauges in three separate ways, all reproduced by Codex:
  //   · extra usage present — the notice returned before the spend branch and hid a live gauge
  //   · recovery — org-merge spreads the previous org, so a stale `true` outlived the withholding
  //     itself (`{noUsage: true, h5: 25}`)
  //   · the snapshot/org seam — gauges taken from the fresher snapshot, the flag from the older
  //     org (`{h5: 25, d7: 35, noUsage: true}`)
  // Requiring the SAME payload to be empty makes all three impossible by construction: whatever the
  // flag says, a notice can only appear when there is genuinely nothing on this panel to show.
  //
  // 🪤 The conjunction is deliberately one-directional. A missing flag means no notice (the old
  // blank/"수집 중" behaviour), which is a lost improvement; a wrong notice would be a false
  // statement about the user's account. Only one of those two is acceptable to get wrong.
  // 🪤 ASK WHAT THE SCREEN ASKS, AND ASK IT THE WAY THE SCREEN ASKS IT. This test has now been
  // wrong twice in the same direction — each time LOOSER than the panels' own draw condition, so
  // the builder thought a gauge was up, suppressed the notice, and the widget showed neither a
  // number nor a reason:
  //   · `!euEnabled && euUsed == null && euLimit == null` — counted a disabled all-zero org as
  //     "something to show" (Codex, #1405 ②)
  //   · `is_enabled && used_credits > 0` — the popup's rule, which correctly matches the POPUP's
  //     render but omits the limit the panels require (#1410 ②)
  // So it no longer restates the rule: `extraGaugeDrawn` is the panels' own condition, kept in
  // usage-shared.js next to the code that draws the bar. This is a MECHANICAL SYNC COPY — the SW
  // is a module in another world and cannot read that global — held identical by
  // test/extra-gauge-drawn-guard.mjs, which runs both over the same truth table.
  //
  // 🔴 Do not "unify" this with the popup's own predicate in ui/util.js. Each notice must match
  // the renderer
  // it sits next to; one shared predicate would have to be wrong for one of the two surfaces, and
  // that is exactly how this started.
  function extraGaugeDrawn(d) {
    return !!(d && d.euEnabled && d.el && (d.eu || 0) > 0);
  }
  const extraDrawnHere = extraGaugeDrawn({ euEnabled, el: euLimit, eu: euUsed });
  const nothingToShow = h5 == null && d7 == null && !extraDrawnHere;
  const noUsage = !!orgData?.noUsage && nothingToShow;
  // Whether the notice may also carry the dated Free-plan explanation (ⓘ tooltip, inquiry #208).
  // Decided HERE, by the popup's own predicate, so the content scripts only read a boolean and never
  // restate the plan rule. `noUsagePlan` is written with the observation; `plan` can be stale.
  const noUsageFree = noUsage && usageWithheldIsFreeCutover(orgData?.noUsagePlan);

  const rpAuto = await readRpAuto(wantProvider, orgData?.resetPasses);
  return {
    plan, h5, d7, r5, r7, w5s, w7s, noUsage, noUsageFree, eu: euUsed, el: euLimit, euEnabled, pred5h, pred7d, hit5h, hit7d, wait5h, wait7d, lang, noLimits,
    createdAt: orgData?.createdAt ?? null,   // for the "usage counts half" line (usage-shared.js usageOfferActive)
    addl: addl && addl.length ? addl : null,
    gates: gates && gates.length ? gates : null,
    // Reset-pass summary of THIS org (#2092 P1-1), drawn by usage-shared.js buildResetPassChipHtml.
    // Never from the snapshot fallback: the summary lives on the org entry only.
    // Expired passes taken out (liveResetPasses) — the same view the popup and the notifier use.
    rp: liveResetPasses(orgData?.resetPasses, Date.now()),
    // true = draw 「Smart use」 / 「✓ Smart use on」 beside the pass line (bg/reset-pass-offer.js).
    rpOffer: rpAuto.offer, rpOn: rpAuto.on,
    // Its link, built here because the panels are classic scripts that cannot import the one
    // builder (bg/reset-pass-model.js resetPassSiteUrl). null for Gemini → no chip.
    rpUrl: resetPassSiteUrl(wantProvider, SITE_ORIGINS),
    // The provider's "what is a reset pass" article for the chip's 「?」 (same reason: one builder).
    rpHelpUrl: resetPassHelpUrl(wantProvider),
    // One pass clears every window at its limit right now — the panel line's 「지금 풀 수 있어요」.
    // Decided here, over the SAME values the panel draws, by the popup's own predicate.
    rpNow: clearNowCall(liveResetPasses(orgData?.resetPasses, Date.now()), blockedSlotsOf({ h5, d7, w5s, w7s }), Date.parse(r5 || ''), Date.parse(r7 || ''),
      pastWeeklyBlocks(orgHistory(history, reqOrgId || orgData?.uuid, legacyIsThisOrg), Date.now())),
    // 🔴 `reachedType` is deliberately NOT returned. It is the most interesting field we now
    // collect — the provider's own answer to "is anything actually exhausted", which is the
    // question behind 문의 #195/#196 — but no panel reads it yet, and a populated field with no
    // reader is worse than an absent one: the next person assumes a consumer exists.
    //
    // It is also not ready to be shown. Every observation we have of it is `null` (n=1, the live
    // 2026-09-07 capture); we have never seen it carry a value in production. Telling a user at
    // 100% "nothing is blocked" on the strength of a field we have never seen populated is exactly
    // the kind of unvalidated claim this whole change exists to stop making. The AE `cg_obs`
    // stream collects it now — wire the UI once the readout says what values actually occur.
  };
}

// Nothing collected for this provider: say WHY when we know (#852's in-page remainder, #1592).
//
// 🔴 "수집 중" IS A CLAIM — that data is on its way. Every in-page panel used to make it whenever
// this function answered null, and null covered two different facts: "not collected YET" and
// "collection is FAILING" (signed out, session expired, blocked, our own parse throw). The popup
// has said which since #852 (provider-state.js); the panels never asked. So a user whose ChatGPT
// collection had failed on every cycle since install read "수집 중..." on chatgpt.com for hours
// while the popup, one click away, named the reason — and an outside diagnosis concluded the
// extension had hung (#1592).
//
// The answer is `{ err: code }` — the STORED code, not copy: the panels are classic content
// scripts with their own inline i18n, and usage-shared.js turns the code into a sentence in
// ONE place for all four. No usage fields, so every existing "is there a gauge to draw" check
// (`h5 == null && d7 == null`) still reads this as no data; the panels branch on `err` first.
//
// 🪤 Only READ failures. A send failure (`err_send_*`) means our server, and a provider whose
// collection succeeded has orgs — this branch is never reached for it. Dismissals (#1130) are
// deliberately NOT honoured here: they quiet the popup for someone who stopped using the
// provider, and someone on the provider's own page is not that person.
//
// 🪤 Claude stays null. Its panels are driven by `lastStatus` (input-usage.js / sidebar-usage.js
// have withheld / auth / disconnected states of their own) and reportClaudeCollectFail is the
// reason axis there — a second voice on the same screen is the double-messaging trap.
async function noDataReason(provider) {
  if (provider === 'claude') return null;
  const st = (await getProviderState())[provider];
  const err = liveProviderErrors(st).find((e) => e && e.code && !/^err_send_/.test(e.code));
  return err ? { err: err.code } : null;
}

// Lightweight prediction for sidebar (mirrors popup calcPredictedAtReset).
// Returns { predicted, hitAt } or null. `predicted` is the rounded at-reset %; `hitAt` (epoch ms,
// minute-rounded, or null) is when the window reaches the limit before it resets — the popup's own
// answer (ui/usage-tiers.js capEtaHours), so the strip's 「N 대기」 and the popup's wait agree.
// `windowSeconds` is the provider-reported 7d-slot span (org `w7s`), used by the 7d forecast only.
// `orgHistory` (bg/reset-pass-model.js) is the per-org row rule the popup's _filteredHistory uses.
export function calcSidebarPrediction(history, key, currentUtil, resetsAt, orgUuid, includeLegacy, provider, windowSeconds) {
  if (!resetsAt || currentUtil == null || !history || history.length < 3) return null;

  const now = Date.now();
  const hoursToReset = (new Date(resetsAt).getTime() - now) / 3600000;
  if (hoursToReset <= 0) return null;

  // Filter history for matching org. The legacy unscoped (no `org`) points are pre-multi-org
  // samples of the Claude PRIMARY org — the caller decides (includeLegacy), mirroring the popup.
  const orgRows = orgHistory(history, orgUuid, includeLegacy);

  let rate = null;
  let hoursDiff = 0;

  if (key === 'd7') {
    // 7d: THE shared forecast (ui/prediction-core.js calcPredictedAtReset -> pace-how, #1681) —
    // this used to call the diurnal projector directly, a second copy of the core's sample mapping
    // that drifts the moment the core gains an input. Pass the org-scoped history so prior cycles
    // come from this org's own samples. The viewer's timezone is read here, at the edge.
    const dp = calcPredictedAtReset(orgRows, 'd7', currentUtil, resetsAt, {
      windowSeconds, tzOffsetMin: -new Date().getTimezoneOffset(), provider: provider || 'claude',
    });
    if (!dp || !(dp.rate > 0)) return null;
    // A forecast that says "you will hit the limit" is shown however little it adds — 98% -> 100
    // grows by 2pt and would otherwise be hidden by the "< 3pt" rule below (Codex R1, #1681).
    const hitsCap = dp.willHit === true || (dp.predicted >= 100 && currentUtil < 100);
    if (!hitsCap && dp.predicted - currentUtil < 3) return null;
    return { predicted: Math.round(dp.predicted), hitAt: capHitAt(dp, currentUtil, now, hoursToReset) };
  } else {
    const lookbacks = [2 * 3600000, 6 * 3600000, Infinity];
    let valid = [];
    for (const lb of lookbacks) {
      valid = orgRows.filter(p => p[key] != null && (lb === Infinity || p.t > now - lb));
      if (valid.length >= 2) break;
    }
    if (valid.length < 2) return null;
    const first = valid[0], last = valid[valid.length - 1];
    hoursDiff = (last.t - first.t) / 3600000;
    if (hoursDiff < 0.5) return null;
    rate = (last[key] - first[key]) / hoursDiff;
  }

  if (rate == null) return null;
  const predicted = currentUtil + (rate * hoursToReset);
  if (rate <= 0 || predicted - currentUtil < 3) return null;
  return { predicted: Math.round(predicted), hitAt: capHitAt({ predicted, rate }, currentUtil, now, hoursToReset) };
}


// The popup's wait rounding (ui/card-view/format.js formatDuration: minutes under an hour, else
// whole hours) run with labels that return the PARTS, not words — so the classic-script strips
// localize {d, h, m} themselves and never carry a copy of the rounding rule.
const WAIT_PARTS = { durM: (m) => ({ m }), durH: (h) => ({ h }), durD: (d) => ({ d }), durDH: (d, h) => ({ d, h }) };
const MINUTE_MS = 60000;
const toMinute = (ms) => (ms != null ? Math.round(ms / MINUTE_MS) * MINUTE_MS : null);
/** The expected wait at the limit (reset − hit) as {d?, h?, m?}, or null when there is none. */
export function waitSpan(hitAt, resetsAt) {
  const ms = hitAt != null ? Date.parse(resetsAt || '') - hitAt : NaN;
  return ms > 0 ? formatDuration(ms, WAIT_PARTS) : null;
}
/** capEtaHours as an epoch-ms moment, only when the hit lands before the reset. Unrounded: the
 *  wait is derived from it with the popup's own rounding (waitSpan), and rounding here first would
 *  move the wait across that rounding's boundaries (59분 instead of the popup's 1시간). */
function capHitAt(pred, currentUtil, now, hoursToReset) {
  const h = capEtaHours(pred, currentUtil);
  // 🪤 null first: `null >= 0` is true in JS, so "no hit" would read as "hit right now" (Codex R2).
  if (h == null || !(h >= 0) || !(h < hoursToReset)) return null;
  return now + h * 3600000;
}

// Notify in-page usage panels (Claude + provider) to re-fetch with their own
// orgId/provider. Each content script re-requests GET_SIDEBAR_USAGE on receipt.
export async function pushSidebarUsage() {
  // Query each origin independently: a tabs.query that includes an origin the
  // extension lacks host permission for (chatgpt.com is optional) can reject,
  // and a combined query would then drop the Claude refresh too. Claude is
  // always granted; ChatGPT only when its optional permission is present.
  const refresh = (tab) => chrome.tabs.sendMessage(tab.id, { type: 'SIDEBAR_USAGE_REFRESH' }).catch(() => {});
  try {
    const tabs = await chrome.tabs.query({ url: SITE_TAB_PATTERNS.claude });
    for (const tab of tabs) refresh(tab);
  } catch { /* content script may not be ready */ }
  try {
    if (await hasProviderPermission('chatgpt')) {
      const tabs = await chrome.tabs.query({ url: SITE_TAB_PATTERNS.chatgpt });
      for (const tab of tabs) refresh(tab);
    }
  } catch { /* no permission / not ready */ }
  try {
    if (await hasProviderPermission('gemini')) {
      const tabs = await chrome.tabs.query({ url: SITE_TAB_PATTERNS.gemini });
      for (const tab of tabs) refresh(tab);
    }
  } catch { /* no permission / not ready */ }
}
