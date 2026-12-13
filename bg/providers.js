// ChatGPT/Gemini: permission check, content-script registration, and org merge.
// Moved verbatim out of background.js (#1126); only the `export` keywords and these imports are new.
import { withCollectLock } from './collect-lock.js';
import { updateBadgeForSelectedOrg, paintClaudeFailureBadge } from './badge.js';

// A Claude user whose Claude collect just FAILED has a badge painted from the provider data as it
// was before this merge (bg/badge.js paintClaudeFailureBadge). Repaint it now that the merge has
// stored the fresh value; a healthy Claude user's badge is owned by the Claude path, so skip.
async function repaintAfterProviderMerge() {
  const { lastStatus } = await chrome.storage.local.get({ lastStatus: null });
  if (lastStatus?.error) await paintClaudeFailureBadge();
}
import { collectChatGPT } from './collect-chatgpt.js';
import { checkLeftoverNotifications, chatgptLeftoverObservation } from './leftover.js';
import { isChatGPTAccountSwitch } from './parse-chatgpt.js';
import { collectGemini } from './collect-gemini.js';
import { appendUsageHistory, isAccountDeleted, reconcileProviderRecs } from './storage.js';
import { CLAUDE_SESSION_COOKIE, isUsableTab, providerForUrl } from '../vendor-ai/sites.js';
import { CLAUDE_API_BASE, SITE_TAB_PATTERNS } from './constants.js';

// Check if optional host permission is granted for a provider
export function hasProviderPermission(provider) {
  const origins = {
    chatgpt: [SITE_TAB_PATTERNS.chatgpt],
    gemini: [SITE_TAB_PATTERNS.gemini],
  };
  if (!origins[provider]) return Promise.resolve(true);
  return chrome.permissions.contains({ origins: origins[provider] });
}

// ── ChatGPT in-page usage panel (content scripts) ──
// chatgpt.com is an OPTIONAL host permission, so its content scripts can't be
// declared statically in the manifest — register them dynamically once the
// permission is granted, and unregister when revoked.
// claude-folders.js registers the single canonical folders engine
// (globalThis.__ctFoldersEngine) and self-mounts ONLY on claude.ai; here it is
// injected purely to expose that engine, then chatgpt-folders.js mounts the
// ChatGPT adapter against it — no duplicated folder logic. claude-folders.css is
// provider-agnostic (neutral grays + brand accent + color:inherit; the theme text
// tokens are swapped in JS via the adapter), so it is reused as-is — no ChatGPT CSS
// fork. Order matters: claude-folders.js MUST precede chatgpt-folders.js.
const CHATGPT_INJECT = {
  id: 'ct-chatgpt-usage',
  matches: [SITE_TAB_PATTERNS.chatgpt],
  js: ['usage-shared.js', 'chatgpt-sidebar.js', 'ui/cmp-msg-rows.js', 'ui/prompt-picker.js', 'chatgpt-input.js', 'claude-folders.js', 'chatgpt-folders.js'],
  css: ['chatgpt-usage.css', 'claude-folders.css'],
  runAt: 'document_idle',
};

export async function registerChatGPTScripts() {
  try {
    if (!(await hasProviderPermission('chatgpt'))) return;
    const existing = await chrome.scripting
      .getRegisteredContentScripts({ ids: [CHATGPT_INJECT.id] })
      .catch(() => []);
    // Update (not skip) when already registered: a persisted registration from an
    // older build could otherwise keep injecting a stale js/css list after update.
    if (existing.length > 0) {
      await chrome.scripting.updateContentScripts([CHATGPT_INJECT]);
    } else {
      await chrome.scripting.registerContentScripts([CHATGPT_INJECT]);
    }
  } catch (e) {
    console.warn('[Claude Tuner] registerChatGPTScripts failed:', e.message);
  }
}

export async function unregisterChatGPTScripts() {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CHATGPT_INJECT.id] });
  } catch { /* not registered */ }
}

// Inject into already-open chatgpt.com tabs (registerContentScripts only affects
// future navigations) — covers permission-grant and extension update/reload.
export async function injectChatGPTOpenTabs() {
  try {
    if (!(await hasProviderPermission('chatgpt'))) return;
    // Discarded/frozen tabs are skipped (#2064, vendor-ai isUsableTab) — a discarded one gets the
    // registered content scripts when it reloads, a frozen one is revived when it thaws (#2672).
    const tabs = (await chrome.tabs.query({ url: SITE_TAB_PATTERNS.chatgpt })).filter(isUsableTab);
    for (const tab of tabs) injectPanels(tab.id, CHATGPT_INJECT);
  } catch { /* tabs API may fail in some contexts */ }
}

// ── Gemini in-page usage panel (content scripts) ──
// gemini.google.com is an OPTIONAL host permission — register/unregister its
// content scripts dynamically, mirroring the ChatGPT block above. The panel
// (gemini-sidebar.js) and input strip (gemini-input.js) share usage-shared.js.
const GEMINI_INJECT = {
  id: 'ct-gemini-usage',
  matches: [SITE_TAB_PATTERNS.gemini],
  js: ['usage-shared.js', 'gemini-sidebar.js', 'ui/prompt-picker.js', 'gemini-input.js'],
  css: ['gemini-usage.css', 'gemini-input.css'],
  runAt: 'document_idle',
};

export async function registerGeminiScripts() {
  try {
    if (!(await hasProviderPermission('gemini'))) return;
    const existing = await chrome.scripting
      .getRegisteredContentScripts({ ids: [GEMINI_INJECT.id] })
      .catch(() => []);
    // Update (not skip) when already registered: a persisted registration from an
    // older build could otherwise keep injecting a stale js/css list after update.
    if (existing.length > 0) {
      await chrome.scripting.updateContentScripts([GEMINI_INJECT]);
    } else {
      await chrome.scripting.registerContentScripts([GEMINI_INJECT]);
    }
  } catch (e) {
    console.warn('[Claude Tuner] registerGeminiScripts failed:', e.message);
  }
}

export async function unregisterGeminiScripts() {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [GEMINI_INJECT.id] });
  } catch { /* not registered */ }
}

// Inject into already-open gemini.google.com tabs (registerContentScripts only
// affects future navigations) — covers permission-grant and update/reload.
export async function injectGeminiOpenTabs() {
  try {
    if (!(await hasProviderPermission('gemini'))) return;
    const tabs = (await chrome.tabs.query({ url: SITE_TAB_PATTERNS.gemini })).filter(isUsableTab); // #2064, as above
    for (const tab of tabs) injectPanels(tab.id, GEMINI_INJECT);
    if (tabs.length > 0) maybeCollectGeminiForTab(); // fill the freshly-injected panel
  } catch { /* tabs API may fail in some contexts */ }
}

// Inject a provider's panel scripts + styles into one open tab. Never rejects; callers that
// must not overlap a second injection await it (revivePanelsInTab), the rest fire and forget.
export function injectPanels(tabId, spec) {
  return Promise.all([
    chrome.scripting.executeScript({ target: { tabId }, files: spec.js }).catch(() => {}),
    chrome.scripting.insertCSS({ target: { tabId }, files: spec.css }).catch(() => {}),
  ]);
}

// claude.ai panels are manifest content scripts; this is only the re-injection set for tabs
// that were already open (install/update, #2672 thaw). claude-folders.js is deliberately left
// out — it is not re-injected on update either.
export const CLAUDE_REINJECT = {
  js: ['usage-shared.js', 'sidebar-usage.js', 'ui/cmp-msg-rows.js', 'ui/prompt-picker.js', 'ui/skills-banner.js', 'input-usage.js', 'duet-usage.js'],   // skills-banner: #2771 (Codex R1-B5) · duet: #3533
  css: ['sidebar-usage.css', 'input-usage.css', 'duet-usage.css'],
};

// #2672: the install/update re-injection skips frozen tabs (#2064), on the premise that they get
// the content scripts when they reload — but a frozen tab never reloads, it just thaws. Its old
// panels died with the previous extension context (and removed themselves), so the usage strip
// stays gone until the user refreshes. When such a tab comes back (activated / unfrozen), probe
// for a live panel of THIS build and re-inject if there is none. usage-shared.js stamps the
// version, so an orphan from the previous build sharing the isolated world does not count.
const PANEL_REINJECT = { claude: CLAUDE_REINJECT, chatgpt: CHATGPT_INJECT, gemini: GEMINI_INJECT };
const _reviving = new Set(); // tab ids with a probe in flight (activation + thaw fire together)
export async function revivePanelsInTab(tab) {
  const provider = providerForUrl(tab?.url);
  const spec = PANEL_REINJECT[provider];
  if (!spec || !isUsableTab(tab) || _reviving.has(tab.id)) return;
  _reviving.add(tab.id);
  try {
    if (!(await hasProviderPermission(provider))) return;
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (ver) => globalThis.__ctUsageCoreVer === ver,
      args: [chrome.runtime.getManifest().version],
    });
    if (probe?.result !== false) return; // live panels (or no answer — never inject blind)
    // Held under _reviving until the scripts have run: a second event released earlier would
    // probe before usage-shared.js stamps the version and inject a duplicate instance.
    await injectPanels(tab.id, spec);
    if (provider === 'gemini') maybeCollectGeminiForTab(); // fill the freshly-injected panel
  } catch { /* tab closed / navigated mid-probe */ } finally {
    _reviving.delete(tab.id);
  }
}

// Whether the user currently has a Claude.ai session (sessionKey cookie).
// Used to attempt Claude collection even for provider-first users who later
// sign in to Claude — without it, skipClaude would permanently skip Claude.
export async function hasClaudeSession() {
  try {
    const cookies = await chrome.cookies.getAll({ url: CLAUDE_API_BASE });
    return cookies.some((c) => c.name === CLAUDE_SESSION_COOKIE);
  } catch {
    return false;
  }
}

// Merge ChatGPT orgs into collectedOrgs storage (independent of Claude collection)
export async function mergeChatGPTOrgs(force = false, userManual = false) {
  // #2863: the 410 is seen by postSnapshot, but only the Claude collector used to check the flag, so these
  // two kept fetching and being refused until the token expired.
  if (await isAccountDeleted()) return;
  // The account generation this collect started under. A switch while it ran means its orgs describe
  // the PREVIOUS account: the shared collect lock lets a periodic collect overlap the switch collect,
  // and a late write from it would put the old account back over the new one (Codex R1-B1). Its POSTs
  // already went out under the right keys; only the local list is skipped — the switch collect writes it.
  const gen = _chatgptAccountGen;
  try {
    const result = await collectChatGPT(force, userManual);
    if (gen !== _chatgptAccountGen) {
      console.log('[Claude Tuner] ChatGPT account switched during collect — local list left to the switch collect');
      return;
    }
    // Reconcile the stored recs against what we just OBSERVED, on both branches — the empty one is
    // the whole point. collectChatGPT() returns no orgs when the user is signed out of ChatGPT (or
    // it is unreadable), and the merge below deliberately leaves the previously-collected orgs in
    // place, so without this the popup keeps rendering a rec whose signal is gone. Runs after the
    // collection (which POSTs and may store a FRESH rec), so a just-written rec is reconciled
    // against the very orgs it was computed from and survives.
    // A `localOnly` org (the personal account while a workspace is active) was NOT read this cycle, so
    // it is not evidence that its stored rec still holds — left out, its rec is dropped (Codex R1-B2).
    await reconcileProviderRecs('chatgpt', result.orgs.filter(o => !o.localOnly));
    const { collectedOrgs = [] } = await chrome.storage.local.get({ collectedOrgs: [] });
    const nonChatGPT = collectedOrgs.filter(o => o.provider !== 'chatgpt');
    if (result.orgs.length > 0) {
      // Preserve user-pinned primary org
      const prevPrimaryUuid = collectedOrgs.find(o => o.isPrimary)?.uuid;
      const merged = result.orgs.map(o => ({ ...o, isPrimary: o.uuid === prevPrimaryUuid }));
      // Checked again HERE, with no await before the write: the awaits above (rec reconcile, storage
      // read) are where a switch could still land after the first check (Codex R2: R1-B1 not fixed).
      if (gen !== _chatgptAccountGen) return;
      await chrome.storage.local.set({ collectedOrgs: [...nonChatGPT, ...merged] });
      // #3088: the leftover card judges only accounts READ this cycle (a localOnly org was not).
      await checkLeftoverNotifications(result.orgs.filter(o => !o.localOnly).map(chatgptLeftoverObservation), Date.now(), { isCurrent: () => gen === _chatgptAccountGen });
      // Save history for chart display. A local-only org was not read this cycle — no point.
      for (const org of result.orgs.filter(o => !o.localOnly)) {
        await appendUsageHistory({
          t: Date.now(), h5: org.h5 ?? null, d7: org.d7 ?? null,
          // r5 = the 5h window's reset id. Without it a 5h boundary can only be inferred from the
          // value FALLING, and it does not always fall: the new window can already hold more than
          // the old one did by the time we next sample (49% -> reset -> 50%). Burn measured across
          // such a boundary then reads +1 instead of "this cycle is already at 50". Samples
          // written before this field exists simply lack it, and the shared projector falls back
          // to drop-detection for those, so a mixed history stays safe.
          p: org.plan, r7: org.resetsAt7d || null, r5: org.resetsAt5h || null, org: org.uuid,
        });
      }
      // Provider-only users (no Claude) — refresh the badge to this provider's
      // usage, since the Claude path won't run to update it.
      const { accountCache } = await chrome.storage.local.get({ accountCache: null });
      if (!accountCache?.email) await updateBadgeForSelectedOrg(null);
      else await repaintAfterProviderMerge();
    }
  } catch (e) {
    console.warn('[Claude Tuner] ChatGPT collection skipped:', e.message);
  }
}

// Merge Gemini orgs into collectedOrgs storage (independent of Claude collection)
// Returns true when Gemini usage was actually collected + stored, false otherwise
// (so callers can debounce only on success, not on a failed/empty attempt).
export async function mergeGeminiOrgs(force = false, userManual = false) {
  if (await isAccountDeleted()) return false; // #2863, see mergeChatGPTOrgs
  try {
    const result = await collectGemini(force, userManual);
    // Gemini has no rec engine today, so this normally finds nothing to do. It is wired anyway
    // because the map is provider-GENERIC: the day a provider is added, the invalidation is
    // already here rather than waiting to be rediscovered as a stale-rec bug.
    await reconcileProviderRecs('gemini', result.orgs);
    const { collectedOrgs = [] } = await chrome.storage.local.get({ collectedOrgs: [] });
    const nonGemini = collectedOrgs.filter(o => o.provider !== 'gemini');
    // No orgs (every account signed out, or a failed cycle) writes nothing: the last Gemini orgs stay
    // under the popup's status line, which says signed out (err_gemini_not_logged_in) — the same as
    // ChatGPT above and Claude (background.js) do on sign-out (#2713, decided 2026-11-09).
    if (result.orgs.length > 0) {
      // Preserve user-pinned primary org
      const prevPrimaryUuid = collectedOrgs.find(o => o.isPrimary)?.uuid;
      const merged = result.orgs.map(o => ({ ...o, isPrimary: o.uuid === prevPrimaryUuid }));
      // Accounts still signed in but not read this cycle (#2709) keep their previous entry.
      const keep = new Set(result.keepUuids || []);
      const kept = collectedOrgs.filter(o => o.provider === 'gemini' && keep.has(o.uuid));
      await chrome.storage.local.set({ collectedOrgs: [...nonGemini, ...merged, ...kept] });
      // Save history for chart display
      for (const org of result.orgs) {
        await appendUsageHistory({
          t: Date.now(), h5: org.h5 ?? null, d7: org.d7 ?? null,
          // r5 = the 5h window's reset id. Without it a 5h boundary can only be inferred from the
          // value FALLING, and it does not always fall: the new window can already hold more than
          // the old one did by the time we next sample (49% -> reset -> 50%). Burn measured across
          // such a boundary then reads +1 instead of "this cycle is already at 50". Samples
          // written before this field exists simply lack it, and the shared projector falls back
          // to drop-detection for those, so a mixed history stays safe.
          p: org.plan, r7: org.resetsAt7d || null, r5: org.resetsAt5h || null, org: org.uuid,
        });
      }
      // Provider-only users (no Claude) — refresh the badge to this provider's
      // usage, since the Claude path won't run to update it.
      const { accountCache } = await chrome.storage.local.get({ accountCache: null });
      if (!accountCache?.email) await updateBadgeForSelectedOrg(null);
      else await repaintAfterProviderMerge();
      return true;
    }
    return false;
  } catch (e) {
    console.warn('[Claude Tuner] Gemini collection skipped:', e.message);
    return false;
  }
}

// Collect Gemini usage when a gemini.google.com tab loads/activates so the in-page
// panel fills immediately, instead of waiting for the periodic alarm or a manual
// re-collect. mergeGeminiOrgs() writes collectedOrgs → storage.onChanged →
// pushSidebarUsage() tells the panel to re-fetch.
//
// Debounce design (mirrors Claude's persisted tab-collect throttle):
//  - success debounce (_lastGeminiTabCollect, persisted): after a successful
//    collect, skip further collects for 30s — survives MV3 worker restarts.
//  - attempt floor (_lastGeminiTabAttempt, in-memory): after ANY attempt, wait 5s
//    before retrying, so a failed first collect fills soon instead of being locked
//    out for 30s, while still not hammering the RPC.
let _lastGeminiTabCollect = 0;
let _lastGeminiTabAttempt = 0;
let _geminiCollectInFlight = false;
const GEMINI_TAB_COLLECT_DEBOUNCE_MS = 30_000;
const GEMINI_TAB_ATTEMPT_FLOOR_MS = 5_000;
// Restore the persisted success timestamp; awaited inside maybeCollectGeminiForTab
// so a very early tab event doesn't ignore a recent (persisted) collect.
const _geminiCollectRestore = chrome.storage.local.get({ _lastGeminiTabCollect: 0 })
  .then((r) => { _lastGeminiTabCollect = r._lastGeminiTabCollect || 0; })
  .catch(() => {});
export async function maybeCollectGeminiForTab() {
  if (_geminiCollectInFlight) return;                                        // serialize concurrent triggers
  const now = Date.now();
  if (now - _lastGeminiTabAttempt < GEMINI_TAB_ATTEMPT_FLOOR_MS) return;     // set BEFORE awaits so parallel calls can't all pass
  _lastGeminiTabAttempt = now;
  _geminiCollectInFlight = true;
  try {
    await _geminiCollectRestore;
    if (Date.now() - _lastGeminiTabCollect < GEMINI_TAB_COLLECT_DEBOUNCE_MS) return; // recent success (persisted)
    const { collectGemini: geminiEnabled = true } = await chrome.storage.sync.get({ collectGemini: true });
    if (!geminiEnabled) return;
    if (!(await hasProviderPermission('gemini'))) return;
    // #2210: a collection entry point — hold the collect lock like collectAndSend does.
    const ok = await withCollectLock(() => mergeGeminiOrgs(false)).catch(() => false);
    if (ok) {
      _lastGeminiTabCollect = Date.now();
      chrome.storage.local.set({ _lastGeminiTabCollect });
    }
  } finally {
    _geminiCollectInFlight = false;
  }
}

// === ChatGPT account switch → collect now ===
// The web app keeps its active account in the `.chatgpt.com`-wide `_account` cookie, and /wham/usage
// answers for that account (docs/DESIGN-provider-account-keying.md). Nothing collected on a switch, so
// the in-page strip and popup kept the previous account's numbers until the next cycle or a manual
// collect. Same idea as Claude's lastActiveOrg cookie listener (background.js).
// The delay lets the web app finish the switch (it re-mints the session and reloads); repeated changes
// within it collapse into one collect, and a switch that lands mid-collect is collected again after.
const CHATGPT_SWITCH_COLLECT_DELAY_MS = 4_000;
let _chatgptAccountSeen = null;
let _chatgptAccountGen = 0;
let _chatgptSwitchTimer = null;
let _chatgptSwitchInFlight = false;
let _chatgptSwitchAgain = false;

export function onChatGPTAccountCookieChanged(info) {
  if (!isChatGPTAccountSwitch(info, _chatgptAccountSeen)) return;
  _chatgptAccountSeen = info.cookie.value;
  _chatgptAccountGen++;
  clearTimeout(_chatgptSwitchTimer);
  _chatgptSwitchTimer = setTimeout(runChatGPTSwitchCollect, CHATGPT_SWITCH_COLLECT_DELAY_MS);
  // The stored `isActive` names the account the site WAS on. Drop it now, so a switch collect that
  // fails (orgs: [] keeps the old list) cannot leave the in-page panel showing the previous account
  // in preference to a pin or the list order (Codex R2-B1).
  clearChatGPTActiveMark().catch(() => {});
}

async function clearChatGPTActiveMark() {
  const { collectedOrgs = [] } = await chrome.storage.local.get({ collectedOrgs: [] });
  if (!collectedOrgs.some(o => o.provider === 'chatgpt' && o.isActive)) return;
  await chrome.storage.local.set({
    collectedOrgs: collectedOrgs.map(o => (o.provider === 'chatgpt' && o.isActive ? { ...o, isActive: false } : o)),
  });
}

async function runChatGPTSwitchCollect() {
  if (_chatgptSwitchInFlight) { _chatgptSwitchAgain = true; return; }
  _chatgptSwitchInFlight = true;
  try {
    const { collectChatGPT: enabled = true } = await chrome.storage.sync.get({ collectChatGPT: true });
    if (!enabled || !(await hasProviderPermission('chatgpt'))) return;
    console.log('[Claude Tuner] ChatGPT account switched → collecting');
    await withCollectLock(() => mergeChatGPTOrgs(false)).catch(() => {});
  } finally {
    _chatgptSwitchInFlight = false;
    if (_chatgptSwitchAgain) { _chatgptSwitchAgain = false; runChatGPTSwitchCollect(); }
  }
}
