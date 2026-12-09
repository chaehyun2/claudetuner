let _prevSelectedOrgIds = [];
let _saveTimer = null;
let _lastInteractedCard = null;

// ── Folders dark-launch flag (mirrors claude-folders.js) ──
// Folders is gated behind a static CDN flag so it can ship to CWS dark and be
// turned on later by flipping one file — no Worker, no CWS resubmit. The
// options page has no guaranteed Claude tab open, so it does its own
// fail-safe CORS fetch (same URL, same shape) in addition to reading the
// cache claude-folders.js writes, and stays live via storage.onChanged.
const FOLDERS_FLAGS_URL = 'https://cdn.claudetuner.com/flags.json';
// Deep-link scroll: first attempt after the initial render, then wait this long at most for a
// target that is still hidden (a flag-gated card becomes visible once flags.json answers).
const DEEP_LINK_START_DELAY_MS = 300;
const DEEP_LINK_WAIT_MS = 3000;
// Each dark-launch-gated row: CDN flag field → row element id + the storage.local
// cache key the matching content script (claude-folders.js / chatgpt-folders.js)
// writes. Feature-agnostic so adding a gated feature is one row — the compare
// card (#1452) rides the same mechanism; its cache key is written only by this
// page (the content scripts ask the SW for the flag instead).
const FOLDER_FLAG_ROWS = [
  { flag: 'folders', rowId: 'folders-enabled-row', cacheKey: 'foldersAvailable' },
  { flag: 'foldersChatgpt', rowId: 'chatgpt-folders-enabled-row', cacheKey: 'foldersChatgptAvailable' },
  // The compare row follows the in-page BUTTON gate (`compare` AND `compare_cta`, like the three
  // composer scripts via COMPARE_FLAG.cta — 2026-09-18 launch order: page first, button later):
  // a toggle for a button that cannot show would be a dead control (pre-deploy Codex #2).
  { flag: 'compare', alsoFlag: 'compare_cta', rowId: 'compare-enabled-row', cacheKey: 'compareAvailable' },
];
// The in-page usage table's folders column (header + cells) shows only while a folders row is
// revealed, so a dark-launched feature does not leave an empty column behind.
const FOLDER_COLUMN_ROW_IDS = ['folders-enabled-row', 'chatgpt-folders-enabled-row'];
function _syncFoldersColumn() {
  const table = document.getElementById('page-usage-table');
  if (!table) return;
  const anyShown = FOLDER_COLUMN_ROW_IDS.some((id) => {
    const row = document.getElementById(id);
    return row && row.style.display !== 'none';
  });
  table.classList.toggle('show-folders', anyShown);
}
function _setRowVisible(rowId, available) {
  const row = document.getElementById(rowId);
  if (row) row.style.display = available === true ? '' : 'none';
  if (FOLDER_COLUMN_ROW_IDS.includes(rowId)) _syncFoldersColumn();
}
function _hideAllFolderRows() {
  for (const { rowId } of FOLDER_FLAG_ROWS) _setRowVisible(rowId, false);
}
async function _refreshFoldersAvailability() {
  let json = null;
  try {
    // no-store: flags.json carries no Cache-Control, so Chrome would otherwise keep a heuristic
    // (Last-Modified-based, hours-long) HTTP-cached copy and a flag flip would not reach this page.
    const res = await fetch(FOLDERS_FLAGS_URL, { cache: 'no-store' });
    if (res.ok) json = await res.json();
  } catch { json = null; } // network/parse error → fail-safe below (hidden, keep cache)
  for (const { flag, alsoFlag, rowId, cacheKey } of FOLDER_FLAG_ROWS) {
    if (json && typeof json[flag] === 'boolean') {
      // Definitive 200 result with a real boolean — safe to self-heal storage,
      // even when the definitive value is `false` (corrects a stale cached `true`).
      // A second field (`alsoFlag`) must ALSO be exactly true; missing = false (fail-safe).
      const available = json[flag] === true && (!alsoFlag || json[alsoFlag] === true);
      _setRowVisible(rowId, available);
      try { chrome.storage.local.set({ [cacheKey]: available }); } catch { /* noop */ }
    } else {
      // non-OK/404/missing-field/parse-error: hidden for this session, don't touch cache.
      _setRowVisible(rowId, false);
    }
  }
}
// Keep the rows in sync if a content script (or our own fetch above) updates a
// cached flag while this options page stays open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const { rowId, cacheKey } of FOLDER_FLAG_ROWS) {
    if (changes[cacheKey]) _setRowVisible(rowId, changes[cacheKey].newValue === true);
  }
});

// Check + display permission hints for optional providers
async function _updateProviderPermHints() {
  const providers = [
    { id: 'collect-chatgpt', origins: ['https://chatgpt.com/*'] },
    { id: 'collect-gemini', origins: ['https://gemini.google.com/*'] },
  ];
  for (const p of providers) {
    const cb = document.getElementById(p.id);
    if (!cb) continue;
    const hint = cb.closest('label')?.querySelector('.perm-hint');
    const granted = await chrome.permissions.contains({ origins: p.origins });
    if (hint) {
      hint.style.display = (cb.checked && !granted) ? '' : 'none';
    }
  }
}

// === Theme ===
function initOptionsTheme() {
  chrome.storage.local.get({ 'ct-theme': 'system' }, (r) => {
    const pref = r['ct-theme'];
    const resolved = pref === 'system'
      ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : pref;
    document.documentElement.setAttribute('data-theme', resolved);
    updateThemeButtons(pref);
  });
  // Bind theme buttons (inline onclick blocked by MV3 CSP)
  document.getElementById('opt-theme-light')?.addEventListener('click', () => setOptTheme('light'));
  document.getElementById('opt-theme-dark')?.addEventListener('click', () => setOptTheme('dark'));
  document.getElementById('opt-theme-system')?.addEventListener('click', () => setOptTheme('system'));
}
function setOptTheme(mode) {
  const resolved = mode === 'system'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : mode;
  chrome.storage.local.set({ 'ct-theme': mode });
  document.documentElement.setAttribute('data-theme', resolved);
  updateThemeButtons(mode);
}
function updateThemeButtons(mode) {
  ['light', 'dark', 'system'].forEach(m => {
    const btn = document.getElementById('opt-theme-' + m);
    if (btn) btn.classList.toggle('active', m === mode);
  });
}

// Authenticated fetch = THE authedFetch in bg/storage.js (#2065). This page is a classic script, so
// the module comes in through a dynamic import (like bg/review-nudge.js below). The hand copy that
// used to live here lacked the 403 scope_insufficient → needsFullLogin branch. The API-key default
// mirrors ui/auth.js: this page has always fallen back to CT_CONFIG when apiKey is empty.
async function _authedFetch(cfg, url, options = {}) {
  const { authedFetch } = await import('./bg/storage.js');
  return authedFetch({ ...cfg, apiKey: cfg.apiKey || CT_CONFIG.DEFAULT_API_KEY }, url, options);
}

// === Auto plan optimization consent (#2181) ===
// A sub-checkbox of the `auto` radio. Its truth is on the server (plan_auto_consent — possibly
// seeded for a dogfood org), so the box stays disabled until GET /admin-order-setting answers.
let _autoOptConsentLoaded = false;
// #2332: the separate ChatGPT consent. Its own flag — a server without the field leaves this box disabled
// and the PATCH omits it, so an older server never sees a value the member could not have set.
let _autoOptCgLoaded = false;
// The member touched the optimization radio on this page — an explicit choice, worth sending even
// before the server values have loaded.
let _optRadioTouched = false;
// The optimization mode on screen. initRadioGroup re-fires onChange on a click of the selected item,
// so "entering auto" is decided against this, not the click.
let _optModeShown = null;
// The member entered `auto` on this page (both boxes start checked). The server answer may land later
// and must not erase that, nor leave it unsent: until the load, the PATCH omits the consents (Codex R1).
let _optEnteredAutoHere = false;
// The radio or a consent box changed on this page since the last admin-order PATCH. Only then is the
// setting sent: an autosave of an unrelated option would otherwise push this page's possibly stale
// boxes and re-grant a consent revoked elsewhere (dashboard, another device) — deploy-1.55.26 R1-B2.
let _adminOrderDirty = false;
function _markAdminOrderDirtyAndSave() { _adminOrderDirty = true; autoSave(); }
// admin-order-setting PATCHes run one at a time, newest wins: two overlapping requests could
// otherwise commit out of order and re-enable a consent the member just turned off (Codex R1).
let _adminOrderSync = Promise.resolve();
let _adminOrderSyncSeq = 0;
// #3281 plan §9.5 — the split cards. On only while the last GET said split === true; otherwise (flag
// off, an older worker) the coupled boxes above work exactly as before.
let _consentSplit = false;
let _optConfig = null;
const _papFieldSeq = {};   // field → seq of its newest queued save (each field: newest wins)
// Its own counter: bumping _adminOrderSyncSeq here would make a queued radio save think a newer radio
// save exists and drop itself.
let _papSeq = 0;
// The account whose setting is on screen (set by the last good GET). A save made after the extension
// switched accounts must not land on the new one with the old card's values (U3 R1-B6).
let _optLoadedEmail = null;
// A GET is in flight — a held-back radio choice retries the load only when none is (U3 R1-B3).
let _adminOrderLoading = false;
const PAP_ORG_STATUSES = ['live', 'org', 'none'];
// #3281 §10.10: the personal boxes are on screen (personal mode live, no live org).
let _papPersonal = false;
const PAP_PERSONAL_BOX = { claude: 'pap-p-rec', chatgpt: 'pap-p-cg' };
// #3281 Codex P4 redesign (R8/R9/R10-B1). Invariant: an ENABLED split box shows what the server confirmed after
// the last write. `_papEpoch` moves before and after every split PATCH; a GET that started in another epoch is
// dropped (and read once more) — so a slow re-read can never overwrite a save that landed after it began. A save
// that did not land locks the box; only a current-epoch GET (_applyConsentSplit) enables it again.
let _papEpoch = 0;
// Codex P4 C2 R1 (R11-B1): a GET that both began and answered while a split PATCH was in flight sees no epoch
// change yet predates the write — so an answer is also dropped while any PATCH is in flight, and the PATCH re-reads
// when it settles.
let _papPatchInFlight = 0;
let _papRereadAfterPatch = false;
/** The ack the personal API requires (worker settings.ts PERSONAL_ACK). */
const PAP_PERSONAL_ACK = 'personal_v1';

function _autoOptConsentChecked() {
  const cb = document.getElementById('auto-opt-consent');
  return !!cb && cb.checked;
}

/** Render the box: checked only while `auto` is selected; usable only once the server value is in. */
function _applyAutoOptConsent(checked, autoSelected) {
  _applyConsentBox('auto-opt-consent', 'auto-opt-consent-row', checked, autoSelected, _autoOptConsentLoaded);
}
function _applyAutoOptCgConsent(checked, autoSelected) {
  _applyConsentBox('auto-opt-consent-cg', 'auto-opt-consent-cg-row', checked, autoSelected, _autoOptCgLoaded);
}
function _applyConsentBox(boxId, rowId, checked, autoSelected, loaded) {
  const cb = document.getElementById(boxId);
  const row = document.getElementById(rowId);
  if (!cb || !row) return;
  // Checked only once the server values are in: an unloaded box is never sent, so showing it ticked
  // would claim a consent the server does not hold (deploy-1.55.26 R1-B1).
  cb.checked = !!checked && !!autoSelected && !!loaded;
  cb.disabled = !autoSelected || !loaded;
  row.classList.toggle('is-disabled', cb.disabled);
}
function _autoOptCgChecked() {
  const cb = document.getElementById('auto-opt-consent-cg');
  return !!cb && cb.checked;
}

function _loadAutoOptConsent(config) {
  const cb = document.getElementById('auto-opt-consent');
  if (!cb) return;
  _optConfig = config;
  cb.addEventListener('change', _markAdminOrderDirtyAndSave);
  document.getElementById('auto-opt-consent-cg')?.addEventListener('change', _markAdminOrderDirtyAndSave);
  [['pap-rec', 'allow_auto_rec'], ['pap-cg', 'allow_auto_chatgpt'], ['pap-waitlist', 'personal_waitlist']].forEach(([id, field]) => {
    const box = document.getElementById(id);
    // The value is the click's, taken now: a refused save's re-read may redraw the box before this
    // queued save runs, and reading it then would turn a revoke into a grant (U3 R1-B2).
    box?.addEventListener('change', () => _papSave(field, box.checked));
  });
  // #3281 §10.4: the personal boxes write through the personal API only (the one writer of the personal stamp).
  [['pap-p-rec', 'claude'], ['pap-p-cg', 'chatgpt']].forEach(([id, provider]) => {
    const box = document.getElementById(id);
    box?.addEventListener('change', () => { _papSavePersonal(provider, box.checked); _papRenderPreview(); });
  });
  _fetchAdminOrderSetting(config);
}

/** GET /admin-order-setting → render. Also the re-read after a refused split save. */
function _fetchAdminOrderSetting(config, retried = false) {
  _adminOrderLoading = true;
  const epoch = _papEpoch;
  let again = false;
  chrome.storage.local.get({ lastStatus: null }, async (status) => {
    const email = status.lastStatus?.snapshot?.user_email;
    if (!email) { _adminOrderLoading = false; return; }
    try {
      const res = await _authedFetch(config, `${config.serverUrl.replace(/\/+$/, '')}/api/snapshots/admin-order-setting?user_email=${encodeURIComponent(email)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data.allow_auto_rec !== 'boolean' || typeof data.admin_order_auto_approve !== 'boolean') return;
      // A split save went out or settled while this was in flight: the answer may predate it — drop it, read once more.
      if (_papPatchInFlight > 0) { _papRereadAfterPatch = true; return; }
      if (_papEpoch !== epoch) { again = !retried; return; }
      // Another account than the one on screen: every edit made on this page was made against the old
      // account's card — drop them, so the re-read neither keeps its radio nor re-sends it (U3 R2 B6).
      if (_optLoadedEmail && email !== _optLoadedEmail) {
        _adminOrderDirty = false;
        _optRadioTouched = false;
        _optEnteredAutoHere = false;
        for (const k of Object.keys(_papFieldSeq)) _papFieldSeq[k] = 0;
      }
      // The server is the source of truth for both flags: a stale local `auto` flag would otherwise
      // let the next autosave overwrite (and revoke) what the server holds.
      // …unless the member already chose on this page: their choice is in flight and wins.
      if (!_optRadioTouched && (getRadioValue('optimization-group') === 'auto') !== data.admin_order_auto_approve) {
        const want = data.admin_order_auto_approve ? 'auto'
          : (getRadioValue('optimization-group') === 'auto' ? 'notify_only' : getRadioValue('optimization-group'));
        _selectRadio('optimization-group', want);
        _optModeShown = want;
        chrome.storage.local.set({ ct_admin_order_auto_approve: data.admin_order_auto_approve });
      }
      _optLoadedEmail = email;
      _applyConsentSplit(data);
      if (_consentSplit) {
        // Split: the boxes above are hidden and the radio grants nothing. A radio choice made before
        // this answer was held back (_syncAdminOrderSetting) — send it now, on the split contract.
        _autoOptConsentLoaded = true;
        _autoOptCgLoaded = true;
        if (_adminOrderDirty) autoSave();
        return;
      }
      const autoNow = getRadioValue('optimization-group') === 'auto';
      const keepEntered = _optEnteredAutoHere && autoNow;
      _autoOptConsentLoaded = true;
      _applyAutoOptConsent(keepEntered || data.allow_auto_rec, autoNow);
      if (typeof data.allow_auto_chatgpt === 'boolean') {
        _autoOptCgLoaded = true;
        _applyAutoOptCgConsent(keepEntered || data.allow_auto_chatgpt, autoNow);
      }
      // The earlier PATCH went out without the consents; send them now that the boxes are real.
      if (keepEntered && (!data.allow_auto_rec || data.allow_auto_chatgpt === false)) _markAdminOrderDirtyAndSave();
      else if (_adminOrderDirty) autoSave();   // a radio choice held back until this answer
    } catch { /* offline/old server: the box stays disabled and the PATCH omits allow_auto_rec */ }
    finally {
      _adminOrderLoading = false;
      if (again) _fetchAdminOrderSetting(config, true);
    }
  });
}

/** Switch between the coupled boxes and the split card from one GET answer (#3281 plan §9.5). */
function _applyConsentSplit(data) {
  _consentSplit = data.split === true;
  // The radio grants nothing in split mode, so an `auto` entered here earlier is no longer a consent
  // choice — left set, a later fall back to the coupled contract would grant both (U3 R1-B1).
  if (_consentSplit) _optEnteredAutoHere = false;
  const org = PAP_ORG_STATUSES.includes(data.org_status) ? data.org_status : 'none';
  for (const id of ['auto-opt-consent-row', 'auto-opt-consent-cg-row', 'auto-opt-consent-note']) {
    const el = document.getElementById(id);
    if (el) el.style.display = _consentSplit ? 'none' : '';
  }
  // The admin-order radio means nothing without an org — hidden there, as on the dashboard (§9.4).
  const poCard = document.getElementById('plan-order-card');
  if (poCard) poCard.style.display = (_consentSplit && org === 'none') ? 'none' : '';
  const card = document.getElementById('plan-auto-personal-card');
  if (!card) return;
  card.style.display = _consentSplit ? '' : 'none';
  if (!_consentSplit) return;
  const status = document.getElementById('pap-status');
  status.setAttribute('data-i18n', `pap_status_${org}`);
  status.textContent = t(`pap_status_${org}`);
  const member = org !== 'none';
  // #3281 §10.10: with the personal path live, a person outside a live org turns it on for themselves
  // (personal API only). A live org keeps the org-path boxes — the org path wins (§10.5).
  _papPersonal = data.personal_mode === 'live' && org !== 'live';
  if (_papPersonal) {
    status.setAttribute('data-i18n', 'pap_status_personal');
    status.textContent = t('pap_status_personal');
  }
  document.getElementById('pap-consents').style.display = member && !_papPersonal ? '' : 'none';
  document.getElementById('pap-waitlist-row').style.display = member || _papPersonal ? 'none' : '';
  const personalBox = document.getElementById('pap-personal');
  if (personalBox) personalBox.style.display = _papPersonal ? '' : 'none';
  const orgNote = document.getElementById('pap-org-note');
  if (orgNote) orgNote.style.display = org === 'live' && (data.personal_rec === true || data.personal_chatgpt === true) ? '' : 'none';
  const boxes = { 'pap-rec': data.allow_auto_rec, 'pap-cg': data.allow_auto_chatgpt, 'pap-waitlist': data.personal_waitlist,
    'pap-p-rec': data.personal_rec, 'pap-p-cg': data.personal_chatgpt };
  for (const [id, v] of Object.entries(boxes)) {
    const box = document.getElementById(id);
    if (box) { box.checked = v === true; box.disabled = false; }
  }
  _papPreview = { list: Array.isArray(data.personal_preview) ? data.personal_preview : [],
    reserved: (Array.isArray(data.personal_reservations) ? data.personal_reservations : []).map((r) => r.provider) };
  _papRenderPreview();
}

// --- #3359 "based on your usage today": what turning it on would do, per service (worker plan-auto/preview.ts) ---
// DISPLAY ONLY — the providers' current names (twin of site/dashboard/settings/settings-prefs.js PAP_PLAN_NAMES).
const PAP_PLAN_NAMES = { claude: { 'Max 5x': 'Max', 'Max 20x': 'Ultra' }, chatgpt: { 'Pro 5x': 'Pro 100', 'Pro 20x': 'Pro 200', 'Pro 25x': 'Pro 500' } };
const PAP_SERVICE = { claude: 'Claude', chatgpt: 'ChatGPT' };
let _papPreview = { list: [], reserved: [] };
const _papPlan = (p, provider) => (PAP_PLAN_NAMES[provider] || {})[p] || p || '';
function _papDay(s) {
  const d = s ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s) : null;
  if (!d || isNaN(d.getTime())) return null;
  return d.toLocaleDateString(getLang() === 'ko' ? 'ko-KR' : 'en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}
const _papUsd = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
/** One line (+ an optional muted second line) per service. textContent only — plan names come from the server. */
function _papRenderPreview() {
  const box = document.getElementById('pap-preview');
  if (!box) return;
  box.textContent = '';
  // A service with a reservation already shows it in the popup card; any preview line would repeat or contradict it (deploy-1.56.46 R1-B1).
  const list = _papPersonal ? _papPreview.list.filter((p) => !_papPreview.reserved.includes(p.provider)) : [];
  box.style.display = list.length ? '' : 'none';
  if (!list.length) return;
  const el = (cls, text) => { const e = document.createElement('div'); e.className = cls; e.textContent = text; return e; };
  box.appendChild(el('radio-label', t('pap_pv_title')));
  let basis = null;
  for (const p of list) {
    const svc = PAP_SERVICE[p.provider] || '';
    const cur = _papPlan(p.current_plan, p.provider);
    const to = _papPlan(p.target_plan, p.provider);
    let line;
    if (p.state === 'down') line = typeof p.saving_usd === 'number' && p.saving_usd > 0
      ? t('pap_pv_down', svc, cur, to, _papUsd(p.saving_usd)) : t('pap_pv_down_nosave', svc, cur, to);
    else if (p.state === 'keep') line = t('pap_pv_keep', svc, cur);
    else if (p.state === 'up') line = t('pap_pv_up', svc, to);
    else if (p.state === 'need_data') line = typeof p.coverage_days === 'number' && typeof p.coverage_needed === 'number'
      ? t('pap_pv_need', svc, String(p.coverage_days), String(p.coverage_needed)) : t('pap_pv_need_nodays', svc);
    else continue;
    const row = el('pap-pv-row', '');
    row.appendChild(el('pap-pv-line', line));
    if (p.state === 'down') {
      const on = document.getElementById(PAP_PERSONAL_BOX[p.provider])?.checked === true;
      row.appendChild(el('pap-pv-sub', t(on ? 'pap_pv_when_on' : 'pap_pv_when_off', _papDay(p.effective_date) || t('pap_pv_next_renewal'))));
    }
    box.appendChild(row);
    if (!basis || p.decision_date > basis) basis = p.decision_date;
  }
  if (basis) box.appendChild(el('pap-pv-sub', t('pap_pv_basis', _papDay(basis) || basis)));
}

/** One personal box per save through PATCH /api/snapshots/plan-auto-personal (#3281 §10.4). Same queue,
 *  same account check and same refusal handling as the split saves. */
function _papSavePersonal(provider, on) {
  const cfg = _optConfig;
  if (!_consentSplit || !_papPersonal || !cfg) return;
  const field = `personal_${provider}`;
  const seq = ++_papSeq;
  _papFieldSeq[field] = seq;
  _adminOrderSync = _adminOrderSync.then(async () => {
    if (_papFieldSeq[field] !== seq) return;
    const email = await _papEmail(cfg);
    if (email === undefined) {
      // No account known: nothing is dropped. Lock this box (unless a newer click on it is queued) and re-read.
      showToast(t('pap_save_failed'));
      if (_papFieldSeq[field] === seq) _papLockPersonal(provider);
      _fetchAdminOrderSetting(cfg);
    }
    if (!email) return;   // null = account switched: _papRefused already locked the boxes and re-reads
    const ok = await _papPatch(cfg, { user_email: email, provider, on, ack: PAP_PERSONAL_ACK, ext_version: chrome.runtime.getManifest().version },
      undefined, '/api/snapshots/plan-auto-personal');
    if (ok) showToast(t('auto_saved'));
  });
}

/** One field per save through PATCH /api/snapshots/personal-consent (each field writes its own column
 *  only). Shares the admin-order queue so saves commit in click order. */
function _papSave(field, value) {
  const cfg = _optConfig;
  if (!_consentSplit || !cfg) return;
  const seq = ++_papSeq;
  _papFieldSeq[field] = seq;
  _adminOrderSync = _adminOrderSync.then(async () => {
    if (_papFieldSeq[field] !== seq) return; // a newer click on this field is queued (or a refusal dropped it)
    const email = await _papEmail(cfg);
    if (email === undefined) showToast(t('pap_save_failed'));
    if (!email) return;
    const ok = await _papPatch(cfg, { user_email: email, [field]: value, ext_version: chrome.runtime.getManifest().version });
    if (ok) showToast(t('auto_saved'));
  });
}

/** The account to save for — only the one whose setting is on screen. After an account switch the
 *  card shows the old account: refuse and re-read instead of writing its values to the new one (null).
 *  undefined = no account known right now (e.g. a failed collect replaced lastStatus) — nothing refused. */
async function _papEmail(cfg) {
  const { lastStatus } = await chrome.storage.local.get({ lastStatus: null });
  const email = lastStatus?.snapshot?.user_email;
  if (!email) return undefined;
  if (email === _optLoadedEmail) return email;
  _papRefused(cfg);
  return null;
}

/** PATCH the split contract. On refusal (409 flag turned off, 404 worker rolled back) or a network error,
 *  re-read the server and show its truth. Resolves to whether it saved. */
async function _papPatch(cfg, body, onRefused, path = '/api/snapshots/personal-consent') {
  _papEpoch++;
  _papPatchInFlight++;
  try {
    const res = await _authedFetch(cfg, `${cfg.serverUrl.replace(/\/+$/, '')}${path}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return true;
  } catch { /* fall through */ }
  finally {
    _papEpoch++;
    _papPatchInFlight--;
    if (_papPatchInFlight === 0 && _papRereadAfterPatch) { _papRereadAfterPatch = false; _fetchAdminOrderSetting(cfg); }
  }
  onRefused?.();
  _papRefused(cfg);
  return false;
}

/** Lock the personal box(es) — only a current-epoch GET (_applyConsentSplit) enables them again. */
function _papLockPersonal(provider) {
  for (const [p, id] of Object.entries(PAP_PERSONAL_BOX)) {
    if (provider && p !== provider) continue;
    const box = document.getElementById(id);
    if (box) box.disabled = true;
  }
}

/** A split save did not land: drop the queued ones (they were made against what is now unknown), say so,
 *  and re-read the server's truth onto the screen. */
function _papRefused(cfg) {
  for (const k of Object.keys(_papFieldSeq)) _papFieldSeq[k] = 0;
  // Every queued save is dropped, so no personal box can claim to show the server — lock both until the re-read.
  _papLockPersonal();
  _optEnteredAutoHere = false;
  showToast(t('pap_save_failed'));
  _fetchAdminOrderSetting(cfg);
}

/** Push `auto_approve` (+ the consent once loaded) to the server. Called from every autosave. */
function _syncAdminOrderSetting(cfg) {
  // Until the server's values are on screen, the radio may show a stale local flag; an autosave of
  // some unrelated setting would then send `auto_approve:false` and revoke a seeded consent the
  // member never saw. So before the load, only an explicit radio choice is sent (Codex R1).
  // #3281: and an explicit choice too waits for the answer — until then this page cannot know whether
  // the server runs the split contract, where the old `auto_approve:false` would revoke consents the
  // radio no longer governs. The answer re-sends a held-back choice (_fetchAdminOrderSetting).
  // Held back, not dropped: retry the load (whose answer re-sends it) and tell doSave it was not sent.
  if (!_autoOptConsentLoaded) {
    if (_adminOrderDirty && !_adminOrderLoading) _fetchAdminOrderSetting(cfg);
    return !_adminOrderDirty;
  }
  if (!_adminOrderDirty) return true; // nothing of this setting changed here — never push stale boxes
  const seq = ++_adminOrderSyncSeq;
  _adminOrderSync = _adminOrderSync.then(async () => {
    if (seq !== _adminOrderSyncSeq) return; // a newer save is queued — it carries the latest state
    _adminOrderDirty = false; // a change made while this request is in flight marks it again
    // Read the controls when the request is SENT, not when it was queued.
    const autoApproveVal = getRadioValue('optimization-group') === 'auto';
    if (_consentSplit) {
      // Split: the radio is the admin-order setting alone — it grants and revokes nothing (§9.2 I1).
      const email = await _papEmail(cfg);
      // No account known: keep the change pending — the next autosave retries it (U3 R2 B1).
      if (email === undefined) { _adminOrderDirty = true; return; }
      if (!email) { _optRadioTouched = false; return; }
      // Refused: let the re-read put the radio back to the server's value (not the unsaved click).
      if (await _papPatch(cfg, { user_email: email, admin_order_auto_approve: autoApproveVal, ext_version: chrome.runtime.getManifest().version },
        () => { _optRadioTouched = false; })) {
        chrome.storage.local.set({ ct_admin_order_auto_approve: autoApproveVal });
      }
      return;
    }
    const body = { auto_approve: autoApproveVal, ext_version: chrome.runtime.getManifest().version };
    // Omitted until loaded: an unloaded box shows nothing real, and omitting leaves the server row as is.
    if (_autoOptConsentLoaded) body.allow_auto_rec = autoApproveVal && _autoOptConsentChecked();
    if (_autoOptCgLoaded) body.allow_auto_chatgpt = autoApproveVal && _autoOptCgChecked();
    const { lastStatus } = await chrome.storage.local.get({ lastStatus: null });
    const email = lastStatus?.snapshot?.user_email;
    if (!email) { _adminOrderDirty = true; return; }
    try {
      const res = await _authedFetch(cfg, `${cfg.serverUrl}/api/snapshots/admin-order-setting`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_email: email, ...body }),
      });
      if (!res.ok) { _adminOrderDirty = true; return; }
      // The checkbox is NOT re-rendered from the response: a pending (debounced) change of the box
      // would be overwritten by this older answer and then re-sent wrong (Codex R2).
      chrome.storage.local.set({ ct_admin_order_auto_approve: autoApproveVal });
    } catch { _adminOrderDirty = true; /* offline: the next autosave retries with the then-current state */ }
  });
  return true;
}

/** Select a radio without firing its onChange (initRadioGroup's click handler would autosave). */
function _selectRadio(groupId, value) {
  const group = document.getElementById(groupId);
  if (!group) return;
  group.querySelectorAll('.radio-item').forEach(item => {
    const radio = item.querySelector('input[type="radio"]');
    const on = radio.value === value;
    radio.checked = on;
    item.classList.toggle('active', on);
  });
}

// === Radio group helper ===
function initRadioGroup(groupId, value, onChange) {
  const group = document.getElementById(groupId);
  if (!group) return;
  group.querySelectorAll('.radio-item').forEach(item => {
    const radio = item.querySelector('input[type="radio"]');
    if (radio.value === value) {
      radio.checked = true;
      item.classList.add('active');
    }
    item.addEventListener('click', () => {
      group.querySelectorAll('.radio-item').forEach(i => i.classList.remove('active'));
      item.classList.add('active');
      radio.checked = true;
      if (onChange) onChange(radio.value);
    });
  });
}

function getRadioValue(groupId) {
  const checked = document.querySelector(`#${groupId} input[type="radio"]:checked`);
  return checked ? checked.value : null;
}

// === Update notification example text with current thresholds ===
function updateNotifyExamples() {
  const warn = document.getElementById('threshold-warn').value;
  const danger = document.getElementById('threshold-danger').value;
  const warnEl = document.querySelector('[data-i18n="notify_usage_warn_ex"]');
  const dangerEl = document.querySelector('[data-i18n="notify_usage_danger_ex"]');
  if (warnEl) warnEl.textContent = t('notify_usage_warn_ex', warn);
  if (dangerEl) dangerEl.textContent = t('notify_usage_danger_ex', danger);
}

// === Auto-save (debounced 800ms) ===
// The per-question checkbox follows the master cross-check toggle: greyed out (its stored value
// kept, so switching the master back on restores the previous choice) while the master is off.
function syncCompareMsgButtonRow() {
  const master = document.getElementById('compare-enabled');
  for (const id of ['compare-msg-button-enabled', 'compare-suggest-enabled']) {
    const sub = document.getElementById(id);
    if (master && sub) sub.disabled = !master.checked;
  }
}

// #2081: set once the history-sync switch changed anywhere while this page is open — the initial read never overrides it.
let _histSyncSeenChange = false;
// #2092 P2: true once the reset-pass toggles show their stored (or default) state — see doSave.
let _rpNotifyLoaded = false;

// The dots switch only matters while the ChatGPT input strip itself is on (chatgpt-input.js unmounts everything
// when chatgptInputUsageEnabled is off) — show it greyed out then, keeping its own stored value.
function _syncDotsInputToggle() {
  const parentOn = document.getElementById('chatgpt-input-usage-enabled').checked;
  const cb = document.getElementById('chatgpt-dots-input-usage-enabled');
  cb.disabled = !parentOn;
  const label = cb.closest('label');
  if (label) label.style.opacity = parentOn ? '' : '0.5';
}

function autoSave() {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(doSave, 800);
}

function doSave() {
  const serverUrl = document.getElementById('server-url').value.replace(/\/+$/, '');
  const apiKey = document.getElementById('api-key').value.trim();
  const optimizationMode = getRadioValue('optimization-group') || 'notify_only';
  // Collection interval is no longer user-set — managed automatically (adaptive +
  // server cadence). Keep intervalExplicitlySet=false so the server poll hint always
  // applies, and never overwrite the stored intervalMinutes (idle base) from here.
  const intervalExplicitlySet = false;
  const usageDisplayMode = getRadioValue('usage-display-group') || '7d';
  const thresholdWarn = parseInt(document.getElementById('threshold-warn').value, 10) || 80;
  const thresholdDanger = parseInt(document.getElementById('threshold-danger').value, 10) || 95;

  if (thresholdDanger <= thresholdWarn) return; // Skip save on validation failure

  // Active org selection moved to dashboard settings — no longer persisted client-side
  const collectClaude = document.getElementById('collect-claude').checked;
  const collectChatGPT = document.getElementById('collect-chatgpt').checked;
  const collectGemini = document.getElementById('collect-gemini').checked;

  const sidebarUsageEnabled = document.getElementById('sidebar-usage-enabled').checked;
  const inputUsageEnabled = document.getElementById('input-usage-enabled').checked;
  const foldersEnabled = document.getElementById('folders-enabled').checked;
  const chatgptSidebarUsageEnabled = document.getElementById('chatgpt-sidebar-usage-enabled').checked;
  const chatgptInputUsageEnabled = document.getElementById('chatgpt-input-usage-enabled').checked;
  const chatgptDotsInputUsageEnabled = document.getElementById('chatgpt-dots-input-usage-enabled').checked;
  const foldersEnabledChatgpt = document.getElementById('chatgpt-folders-enabled').checked;
  const geminiSidebarUsageEnabled = document.getElementById('gemini-sidebar-usage-enabled').checked;
  const geminiInputUsageEnabled = document.getElementById('gemini-input-usage-enabled').checked;
  const compareEnabled = document.getElementById('compare-enabled').checked;
  const compareMsgButtonEnabled = document.getElementById('compare-msg-button-enabled').checked;
  const compareSuggestEnabled = document.getElementById('compare-suggest-enabled').checked;
  const promptButtonEnabled = document.getElementById('prompt-button-enabled').checked;

  const notifyLeftover = document.getElementById('notify-leftover').checked;
  const notifyResetSoon = document.getElementById('notify-reset-soon').checked;
  const notifyResetDone = document.getElementById('notify-reset-done').checked;
  const notifyUsageWarn = document.getElementById('notify-usage-warn').checked;
  const notifyUsageDanger = document.getElementById('notify-usage-danger').checked;
  const notifyWeeklyReport = document.getElementById('notify-weekly-report').checked;
  const notifyPlanChange = document.getElementById('notify-plan-change').checked;
  const notifyCollectFail = document.getElementById('notify-collect-fail').checked;
  const notifyAuthBlockedFollowup = document.getElementById('notify-authblock-followup').checked;

  const config = { serverUrl, apiKey: apiKey || CT_CONFIG.DEFAULT_API_KEY, intervalExplicitlySet, optimizationMode, collectClaude, collectChatGPT, collectGemini, usageDisplayMode, thresholdWarn, thresholdDanger, sidebarUsageEnabled, inputUsageEnabled, foldersEnabled, chatgptSidebarUsageEnabled, chatgptInputUsageEnabled, chatgptDotsInputUsageEnabled, foldersEnabledChatgpt, geminiSidebarUsageEnabled, geminiInputUsageEnabled, compareEnabled, compareMsgButtonEnabled, compareSuggestEnabled, promptButtonEnabled, notifyLeftover, notifyResetSoon, notifyResetDone, notifyUsageWarn, notifyUsageDanger, notifyWeeklyReport, notifyPlanChange, notifyCollectFail, notifyAuthBlockedFollowup };
  // #2092 P2 reset-pass toggles — written only once their stored state has been shown. Before that
  // the boxes hold no decision (options.html leaves them unchecked), and saving them would turn
  // every one OFF for a user who only touched another setting.
  if (_rpNotifyLoaded) {
    config.notifyRpLimit = document.getElementById('notify-rp-limit').checked;
    config.notifyRpExpiry = document.getElementById('notify-rp-expiry').checked;
    config.notifyRpNew = document.getElementById('notify-rp-new').checked;
  }

  // Sync plan change request settings to server. false = the radio change is held until the server
  // answers — the toast must not claim it saved (U3 R1-B3).
  const adminOrderSent = _syncAdminOrderSetting(config);

  chrome.storage.sync.set(config, () => {
    // Poll alarm is owned by background.js (activity-adaptive + server cadence) — the
    // options page no longer forces a fixed period.
    chrome.runtime.sendMessage({ type: 'REFRESH_BADGE' });

    // Sync settings to server for analytics (fire-and-forget)
    chrome.storage.local.get({ lastStatus: null }, (st) => {
      const userEmail = st.lastStatus?.snapshot?.user_email;
      if (userEmail) {
        const extSettings = {
          usageDisplayMode, thresholdWarn, thresholdDanger,
          sidebarUsageEnabled, inputUsageEnabled, chatgptSidebarUsageEnabled, chatgptInputUsageEnabled, geminiSidebarUsageEnabled, geminiInputUsageEnabled, compareEnabled, promptButtonEnabled, optimizationMode,
          collectClaude, collectChatGPT, collectGemini,
          notifyResetSoon, notifyResetDone, notifyUsageWarn, notifyUsageDanger,
          notifyWeeklyReport, notifyPlanChange, notifyCollectFail, notifyAuthBlockedFollowup,
        };
        _authedFetch(config, `${serverUrl}/api/snapshots/settings`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_email: userEmail, ext_settings: extSettings }),
        }).catch(() => {});
      }
    });

    if (!adminOrderSent) { showToast(t('pap_save_held')); return; }
    showToast(_lastInteractedCard ? `${_lastInteractedCard} ${t('auto_saved')}` : t('auto_saved'));
  });
}

// An open options tab reused with a new hash (the dashboard's 「⚙ 설정」, #2821) does not reload — scroll on the change.
window.addEventListener('hashchange', () => { if (location.hash) _scrollToDeepLink(location.hash, 0, DEEP_LINK_WAIT_MS); });

// === Initialization ===
document.addEventListener('DOMContentLoaded', async () => {
  // Deep link (e.g. #notifications, #page-usage): FIRST, before any await, so the user-input
  // listeners exist while the rest of this handler is still loading storage (Codex 2R/3R).
  if (location.hash) {
    _scrollToDeepLink(location.hash, DEEP_LINK_START_DELAY_MS, DEEP_LINK_WAIT_MS);
  }
  initOptionsTheme();
  const manifest = chrome.runtime.getManifest();
  document.getElementById('version').textContent = `v${manifest.version}`;

  // Initialize i18n
  const { lang } = await chrome.storage.sync.get({ lang: 'auto' });
  initRadioGroup('lang-group', lang, (newLang) => {
    chrome.storage.sync.set({ lang: newLang });
    setLang(newLang);
    // Re-translate radio descriptions etc. after i18n change
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    updateBadgePreview();
    _papRenderPreview();   // JS-rendered, no data-i18n (#3359 R1-B4)
    loadStatus();
  });
  await initI18n();

  // Load organization list
  loadOrgOptions();

  // Display mode (hide if sidePanel API not available)
  const hasSidePanel = !!(chrome.sidePanel && chrome.sidePanel.setPanelBehavior);
  if (!hasSidePanel) {
    document.getElementById('display-mode-card')?.style.setProperty('display', 'none');
  } else {
    const { preferSidePanel } = await chrome.storage.local.get({ preferSidePanel: true });
    initRadioGroup('display-mode-group', preferSidePanel ? 'sidepanel' : 'popup', (val) => {
      const isSidePanel = val === 'sidepanel';
      chrome.storage.local.set({ preferSidePanel: isSidePanel });
      chrome.runtime.sendMessage({ type: 'SET_SIDE_PANEL_MODE', enabled: isSidePanel });
      showToast(`${t('display_mode')} ${t('auto_saved')}`);
    });
  }

  // Extra usage card visibility (popup) — synced with the popup's × button.
  // Standalone storage.local key (popup-only pref, not part of synced config).
  const showExtraCb = document.getElementById('show-extra-usage');
  if (showExtraCb) {
    const { hiddenExtraUsage } = await chrome.storage.local.get({ hiddenExtraUsage: false });
    showExtraCb.checked = !hiddenExtraUsage;
    showExtraCb.addEventListener('change', () => {
      chrome.storage.local.set({ hiddenExtraUsage: !showExtraCb.checked });
      showToast(`${t('popup_display_title')} ${t('auto_saved')}`);
    });
  }

  // Runner animation (popup) — shares one storage key with the popup's pause button so the two
  // controls can't disagree. The key is absent until someone chooses, and while it is absent the
  // OS "reduce motion" setting decides; ticking or unticking here records an explicit choice.
  const showRunnerCb = document.getElementById('show-runner');
  if (showRunnerCb) {
    const { runnerPaused } = await chrome.storage.local.get({ runnerPaused: null });
    showRunnerCb.checked = !ctRunnerMotionOff(runnerPaused);
    showRunnerCb.addEventListener('change', () => {
      chrome.storage.local.set({ runnerPaused: !showRunnerCb.checked });
      showToast(`${t('popup_display_title')} ${t('auto_saved')}`);
    });
  }

  // Load saved settings
  chrome.storage.sync.get(
    { serverUrl: CT_CONFIG.DEFAULT_SERVER_URL, apiKey: CT_CONFIG.DEFAULT_API_KEY, intervalMinutes: 10, intervalExplicitlySet: false, optimizationMode: 'notify_only', collectClaude: true, collectChatGPT: true, collectGemini: true, usageDisplayMode: '7d', thresholdWarn: 80, thresholdDanger: 95, sidebarUsageEnabled: true, inputUsageEnabled: true, foldersEnabled: true, chatgptSidebarUsageEnabled: true, chatgptInputUsageEnabled: true, chatgptDotsInputUsageEnabled: true, foldersEnabledChatgpt: true, geminiSidebarUsageEnabled: true, geminiInputUsageEnabled: true, compareEnabled: true, compareMsgButtonEnabled: true, compareSuggestEnabled: true, promptButtonEnabled: true, notifyLeftover: true, notifyResetSoon: true, notifyResetDone: true, notifyUsageWarn: false, notifyUsageDanger: true, notifyWeeklyReport: true, notifyPlanChange: true, notifyCollectFail: true, notifyAuthBlockedFollowup: true },
    (config) => {
      document.getElementById('server-url').value = config.serverUrl;
      document.getElementById('api-key').value = config.apiKey;

      // Optimization mode
      chrome.storage.local.get({ ct_admin_order_auto_approve: false }, (local) => {
        let optMode;
        if (local.ct_admin_order_auto_approve) optMode = 'auto';
        else if (config.optimizationMode === 'approval') optMode = 'approval';
        else optMode = 'notify_only';
        _optModeShown = optMode;
        initRadioGroup('optimization-group', optMode, (v) => {
          _optRadioTouched = true;
          if (_consentSplit) {
            // Split: the consents live in their own card; the radio touches none of them (§9.2 I1).
            _optModeShown = v;
            _markAdminOrderDirtyAndSave();
            return;
          }
          // Choosing `auto` is the member's own act, so both consents start checked (2026-10-18
          // decision); they can uncheck either. Re-clicking `auto` keeps what they set.
          const entering = v === 'auto' && _optModeShown !== 'auto';
          _optModeShown = v;
          if (v !== 'auto') _optEnteredAutoHere = false;
          else if (entering) _optEnteredAutoHere = true;
          _applyAutoOptConsent(v === 'auto' && (entering || _autoOptConsentChecked()), v === 'auto');
          _applyAutoOptCgConsent(v === 'auto' && (entering || _autoOptCgChecked()), v === 'auto');
          _markAdminOrderDirtyAndSave();
        });
        _applyAutoOptConsent(false, optMode === 'auto');
        _applyAutoOptCgConsent(false, optMode === 'auto');
        _loadAutoOptConsent(config);
      });

      // Badge display mode
      initRadioGroup('usage-display-group', config.usageDisplayMode || '7d', () => {
        updateBadgePreview();
        autoSave();
      });

      document.getElementById('threshold-warn').value = String(config.thresholdWarn || 80);
      document.getElementById('threshold-danger').value = String(config.thresholdDanger || 95);
      document.getElementById('collect-claude').checked = config.collectClaude !== false;
      document.getElementById('collect-chatgpt').checked = config.collectChatGPT !== false;
      document.getElementById('collect-gemini').checked = config.collectGemini !== false;
      // Show permission hint if toggle ON but permission not granted
      _updateProviderPermHints();
      document.getElementById('sidebar-usage-enabled').checked = config.sidebarUsageEnabled !== false;
      document.getElementById('input-usage-enabled').checked = config.inputUsageEnabled !== false;
      document.getElementById('folders-enabled').checked = config.foldersEnabled !== false;
      // Folders is dark-launched behind a CDN availability flag. claude-folders.js
      // writes `foldersAvailable` to storage.local; keep the toggle row HIDDEN until
      // the feature is available so users can't discover/toggle it pre-launch.
      document.getElementById('chatgpt-folders-enabled').checked = config.foldersEnabledChatgpt !== false;
      // 1) Default hidden immediately — never trust a possibly-stale cached `true`
      // (avoids a flash of the row while still dark). Only a fresh CDN confirmation
      // below is allowed to reveal each row (Claude + ChatGPT folders).
      _hideAllFolderRows();
      // 2) Our own fail-safe CDN check — options.html has no dependency on a Claude
      // tab having run. Reveals each row ONLY on a definitive flag===true; any
      // non-OK/404/missing-field/parse-error keeps it hidden for this session.
      _refreshFoldersAvailability();
      document.getElementById('chatgpt-sidebar-usage-enabled').checked = config.chatgptSidebarUsageEnabled !== false;
      document.getElementById('chatgpt-input-usage-enabled').checked = config.chatgptInputUsageEnabled !== false;
      document.getElementById('chatgpt-dots-input-usage-enabled').checked = config.chatgptDotsInputUsageEnabled !== false;
      _syncDotsInputToggle();
      document.getElementById('gemini-sidebar-usage-enabled').checked = config.geminiSidebarUsageEnabled !== false;
      document.getElementById('gemini-input-usage-enabled').checked = config.geminiInputUsageEnabled !== false;
      document.getElementById('compare-enabled').checked = config.compareEnabled !== false;
      document.getElementById('compare-msg-button-enabled').checked = config.compareMsgButtonEnabled !== false;
      document.getElementById('compare-suggest-enabled').checked = config.compareSuggestEnabled !== false;
      document.getElementById('prompt-button-enabled').checked = config.promptButtonEnabled !== false;
      // A change seen meanwhile (onChanged below) is newer than this read — it wins (Codex G2).
      chrome.storage.local.get({ compareHistorySync: true }, (v) => { if (!_histSyncSeenChange) document.getElementById('compare-history-sync').checked = !v || v.compareHistorySync !== false; });
      syncCompareMsgButtonRow();
      document.getElementById('notify-leftover').checked = config.notifyLeftover !== false;
      document.getElementById('notify-reset-soon').checked = config.notifyResetSoon !== false;
      document.getElementById('notify-reset-done').checked = config.notifyResetDone !== false;
      document.getElementById('notify-usage-warn').checked = config.notifyUsageWarn !== false;
      document.getElementById('notify-usage-danger').checked = config.notifyUsageDanger !== false;
      document.getElementById('notify-weekly-report').checked = config.notifyWeeklyReport !== false;
      document.getElementById('notify-plan-change').checked = config.notifyPlanChange !== false;
      document.getElementById('notify-collect-fail').checked = config.notifyCollectFail !== false;
      document.getElementById('notify-authblock-followup').checked = config.notifyAuthBlockedFollowup !== false;
      // #2092 P2: defaults from THE literal the service worker reads (RP_NOTIFY_DEFAULTS) — a second
      // copy here is how #2235's warn toggle came to disagree with what bg actually does.
      import('./bg/constants.js').then(({ RP_NOTIFY_DEFAULTS }) => chrome.storage.sync.get(RP_NOTIFY_DEFAULTS)).then((rp) => {
        for (const [id, k] of [['notify-rp-limit', 'notifyRpLimit'], ['notify-rp-expiry', 'notifyRpExpiry'], ['notify-rp-new', 'notifyRpNew']]) {
          const cb = document.getElementById(id);
          cb.checked = rp[k] === true;
          cb.disabled = false; // options.html ships them disabled until this read lands (Codex 1R)
        }
        _rpNotifyLoaded = true;
      }).catch(() => {});
      updateBadgePreview();
      updateNotifyExamples();
    }
  );

  // === Auto-save event bindings ===

  // Thresholds
  document.getElementById('threshold-warn').addEventListener('change', () => { validateThresholds(); updateBadgePreview(); updateNotifyExamples(); autoSave(); });
  document.getElementById('threshold-danger').addEventListener('change', () => { validateThresholds(); updateBadgePreview(); updateNotifyExamples(); autoSave(); });

  // Provider collection toggles
  document.getElementById('collect-claude').addEventListener('change', autoSave);
  // ChatGPT/Gemini: request optional permission when toggled ON
  document.getElementById('collect-chatgpt').addEventListener('change', async (e) => {
    if (e.target.checked) {
      try {
        const granted = await chrome.permissions.request({ origins: ['https://chatgpt.com/*'] });
        if (!granted) { e.target.checked = false; _updateProviderPermHints(); return; }
      } catch { e.target.checked = false; _updateProviderPermHints(); return; }
    }
    _updateProviderPermHints();
    autoSave();
  });
  document.getElementById('collect-gemini').addEventListener('change', async (e) => {
    if (e.target.checked) {
      try {
        const granted = await chrome.permissions.request({ origins: ['https://gemini.google.com/*'] });
        if (!granted) { e.target.checked = false; _updateProviderPermHints(); return; }
      } catch { e.target.checked = false; _updateProviderPermHints(); return; }
    }
    autoSave();
  });

  // Page usage toggles (sidebar + input area)
  document.getElementById('sidebar-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('input-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('folders-enabled').addEventListener('change', autoSave);
  document.getElementById('chatgpt-sidebar-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('chatgpt-input-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('chatgpt-folders-enabled').addEventListener('change', autoSave);
  document.getElementById('gemini-sidebar-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('gemini-input-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('compare-enabled').addEventListener('change', () => { syncCompareMsgButtonRow(); autoSave(); });
  document.getElementById('compare-msg-button-enabled').addEventListener('change', autoSave);
  document.getElementById('compare-suggest-enabled').addEventListener('change', autoSave);
  document.getElementById('prompt-button-enabled').addEventListener('change', autoSave);
  document.getElementById('chatgpt-dots-input-usage-enabled').addEventListener('change', autoSave);
  document.getElementById('chatgpt-input-usage-enabled').addEventListener('change', _syncDotsInputToggle);
  // #2821 team skills auto-update: the background owns the value (it also resets the 「대기」 card state).
  const skuBox = document.getElementById('skill-update-auto');
  const skrBox = document.getElementById('skill-required-auto');   // #3016
  chrome.runtime.sendMessage({ type: 'ct_skill_update', op: 'state' }, (r) => {
    void chrome.runtime.lastError;
    if (r && typeof r.auto === 'boolean') skuBox.checked = r.auto;
    if (r && typeof r.reqAuto === 'boolean' && skrBox) skrBox.checked = r.reqAuto;
  });
  if (skrBox) skrBox.addEventListener('change', () => {
    chrome.runtime.sendMessage({ type: 'ct_skill_update', op: 'req_pref', on: skrBox.checked }, () => { void chrome.runtime.lastError; });
  });
  skuBox.addEventListener('change', () => {
    chrome.runtime.sendMessage({ type: 'ct_skill_update', op: 'pref', auto: skuBox.checked }, () => { void chrome.runtime.lastError; });
  });
  // #2081: the history's server copy — per BROWSER (chrome.storage.local, never the synced config) and written AT
  // ONCE by its own change only (batch r5 G1: written by the debounced autosave of any setting, a stale checkbox
  // turned back on a switch the 「최근」 panel had turned off, and an 「off」 waited 800 ms while an upload went).
  // Key = ui/compare/constants.js HISTORY_SYNC_PREF_KEY (this page is a classic script).
  document.getElementById('compare-history-sync').addEventListener('change', (e) => {
    chrome.storage.local.set({ compareHistorySync: !!e.target.checked });
  });
  // …and it follows a change made elsewhere (the 「최근」 panel, the first-screen banner) while this page is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.compareHistorySync) return;
    _histSyncSeenChange = true;
    document.getElementById('compare-history-sync').checked = changes.compareHistorySync.newValue !== false;
  });
  // 「서버 기록도 삭제」 (#2081): every server copy of the cross-check / debate history — through the SW
  // (COMPARE_HISTORY op `clear`, ext_token only). This browser's own history is untouched.
  const histClearBtn = document.getElementById('compare-history-server-clear');
  const histClearMsg = document.getElementById('compare-history-server-clear-msg');
  if (histClearBtn) histClearBtn.addEventListener('click', () => {
    if (!confirm(t('compare_hist_server_clear_confirm'))) return;
    histClearBtn.disabled = true;
    histClearMsg.textContent = '';
    // `wipe`: the SW also resets this browser's sync ledger (the next settle uploads as new — #2081 batch r2).
    chrome.runtime.sendMessage({ type: 'COMPARE_HISTORY', op: 'clear', wipe: true }, (res) => {
      void chrome.runtime.lastError;
      histClearBtn.disabled = false;
      const ok = !!(res && res.ok);
      histClearMsg.textContent = t(ok ? 'compare_hist_server_clear_done' : res && res.code === 'ext_token_required' ? 'compare_hist_server_clear_login' : 'compare_hist_server_clear_failed');
    });
  });
  // AI Cross-Check page link (2026-09-22): the SW builds the shell URL (src-less OPEN_COMPARE,
  // placement `options`) so the utm/GA shape stays in bg/compare.js; nothing is saved here.
  const compareOpenLink = document.getElementById('compare-open-link');
  if (compareOpenLink) {
    compareOpenLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.sendMessage({ type: 'OPEN_COMPARE', placement: 'options' }, () => { void chrome.runtime.lastError; });
    });
  }

  // Notification checkboxes
  document.querySelectorAll('#notify-list input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', autoSave);
  });

  // Track last interacted card for contextual save toast
  document.addEventListener('change', (e) => {
    const card = e.target.closest('.card');
    if (card) {
      const title = card.querySelector('.card-title');
      if (title) _lastInteractedCard = title.textContent;
    }
  });

  // Show current status
  loadStatus();

  // Review banner — the gates and the click / dismiss record are bg/review-nudge.js (shared with
  // the popup and the cross-check page). A classic script, so the module comes in through a
  // dynamic import; no utilization gate here (this page holds no snapshot).
  const reviewNudge = import('./bg/review-nudge.js');
  const reviewBanner = document.getElementById('review-banner');
  reviewNudge.then((m) => chrome.storage.local.get({ [m.REVIEW_NUDGE_KEY]: null }, (store) => {
    if (m.reviewNudgeDue(store[m.REVIEW_NUDGE_KEY])) reviewBanner.style.display = 'flex';
  })).catch(() => {});
  // `pick(m)` → [action, GA event] from the module's constants.
  const recordReview = (pick) => reviewNudge.then((m) => {
    const [action, event] = pick(m);
    m.recordReviewNudgeAction(action, {
      storage: chrome.storage.local,
      getConfig: () => new Promise((r) =>
        chrome.storage.sync.get({ serverUrl: CT_CONFIG.DEFAULT_SERVER_URL, apiKey: CT_CONFIG.DEFAULT_API_KEY }, r)),
      authedFetch: _authedFetch,
    });
    if (typeof sendGAEvent === 'function') sendGAEvent(event, { source: 'options' });
  }).catch(() => {});
  document.querySelector('.review-banner-btn').addEventListener('click', () => recordReview((m) => [m.REVIEW_ACTION_CLICKED, m.REVIEW_EVENT_CLICKED]));
  document.getElementById('review-dismiss').addEventListener('click', () => {
    reviewBanner.style.display = 'none';
    recordReview((m) => [m.REVIEW_ACTION_DISMISSED, m.REVIEW_EVENT_DISMISSED]);
  });
  document.getElementById('review-confirm').addEventListener('click', () => {
    reviewBanner.style.display = 'none';
    recordReview((m) => [m.REVIEW_ACTION_CONFIRMED, 'review_nudge_confirmed']);
  });

  // Data reset button
  document.getElementById('reset-btn').addEventListener('click', () => {
    if (!confirm(t('reset_confirm'))) return;
    // `historyEmptyUntil` is no longer listed here: history backfill is retired (#1081), so
    // nothing reads that key and clearing it would be a no-op. The key is left in users' storage
    // on purpose — removing code is reversible, wiping storage is not.
    // The usage history lives in IndexedDB (#1957); its module also drops the legacy storage key.
    // A classic script, so the module comes in through a dynamic import. 🔴 Its result decides the
    // toast: a history that could not be emptied (IndexedDB unavailable) must not read as reset.
    const historyCleared = import('./bg/usage-history-db.js').then((m) => m.clearHistory()).catch(() => false);
    chrome.storage.local.remove(['optimizationState', 'lastStatus', 'alertState'], () => {
      historyCleared.then((cleared) => {
        if (!cleared) { showToast(t('reset_failed'), true); return; }
        showToast(t('reset_done'));
        document.getElementById('history-count').textContent = '0';
        document.getElementById('last-collected').textContent = '-';
      });
    });
  });

  // Check system notification permission
  chrome.notifications.getPermissionLevel((level) => {
    if (level === 'denied') {
      document.getElementById('notify-blocked-banner').style.display = 'block';
    }
  });

});

// Deep link (options.html#<id>): scroll the target's card into view and highlight it; a TOC group
// anchor (#grp-*) is not inside a card and only scrolls. The target can be missing or inside a
// hidden card at first — the cross-check card (#compare-enabled-row) stays display:none until
// flags.json answers — so keep watching the DOM until it can be shown, for at most `waitMs`.
// Anyone who scrolls, clicks, touches or types in the meantime — including before the first
// attempt at `startDelayMs` — is not dragged away afterwards (Codex 2R).
// test/options-deep-link-guard.mjs [5] runs this function against a stub DOM.
function _scrollToDeepLink(hash, startDelayMs, waitMs) {
  const USER_EVENTS = ['wheel', 'touchstart', 'mousedown', 'keydown'];
  let done = false;
  let observer = null;
  let timer = null;
  const stop = () => {
    if (done) return;
    done = true;
    if (observer) observer.disconnect();
    clearTimeout(timer);
    for (const type of USER_EVENTS) window.removeEventListener(type, stop, true);
  };
  const attempt = () => {
    let el = null;
    try { el = document.querySelector(hash); } catch { stop(); return true; } // not a valid selector
    if (!el) return false;
    const card = el.closest('.card');
    const target = card || el;
    if (target.getClientRects().length === 0) return false; // display:none on it or an ancestor
    target.scrollIntoView({ behavior: 'smooth', block: card ? 'center' : 'start' });
    if (card) card.classList.add('card--highlight');
    stop();
    return true;
  };
  for (const type of USER_EVENTS) window.addEventListener(type, stop, true);
  timer = setTimeout(() => {
    if (done || attempt()) return;
    observer = new MutationObserver(() => { if (!done) attempt(); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    timer = setTimeout(stop, waitMs);
  }, startDelayMs);
}

// 「현재 상태」 rows: plan + last collection per provider. Claude reads lastStatus (GET_STATUS, the
// Claude collector's status); ChatGPT/Gemini read what the popup reads — their collectedOrgs entry
// (plan) and providerCollectionState (bg/provider-state.js, lastSuccessAt). A provider row shows
// only when it has data; with none, the Claude row stays with "-".
const STATUS_ROWS = {
  claude: { row: 'status-row-claude', plan: 'current-plan', at: 'last-collected' },
  chatgpt: { row: 'status-row-chatgpt', plan: 'chatgpt-plan', at: 'chatgpt-last-collected' },
  gemini: { row: 'status-row-gemini', plan: 'gemini-plan', at: 'gemini-last-collected' },
};

function _otherProviderStatus(provider, orgs, state) {
  const mine = orgs.filter((o) => o && o.provider === provider);
  const org = mine.find((o) => o.isPrimary) || mine[0];
  const at = state?.[provider]?.lastSuccessAt;
  if (!org && typeof at !== 'number') return null;
  return { plan: org?.plan || null, at: typeof at === 'number' ? at : null };
}

function renderProviderStatus(claude, orgs, state) {
  const data = {
    claude: claude && (claude.plan || claude.at) ? claude : null,
    chatgpt: _otherProviderStatus('chatgpt', orgs, state),
    gemini: _otherProviderStatus('gemini', orgs, state),
  };
  const anyData = Object.values(data).some(Boolean);
  for (const [provider, ids] of Object.entries(STATUS_ROWS)) {
    const d = data[provider];
    const row = document.getElementById(ids.row);
    if (!row) continue;
    row.style.display = d || (provider === 'claude' && !anyData) ? '' : 'none';
    document.getElementById(ids.plan).textContent = d?.plan || '-';
    document.getElementById(ids.at).textContent = d?.at ? formatTimeAgo(d.at) : '-';
  }
}

function loadStatus() {
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (status) => {
    const ok = !chrome.runtime.lastError && !!status;
    if (ok && status.snapshot) {
      document.getElementById('account-email').textContent = status.snapshot.user_email || '-';
    }
    const claude = ok ? { plan: status.snapshot?.plan || null, at: status.timestamp || null } : null;
    chrome.storage.local.get({ collectedOrgs: [], providerCollectionState: null }, (r) => {
      const orgs = Array.isArray(r.collectedOrgs) ? r.collectedOrgs : [];
      renderProviderStatus(claude, orgs, r.providerCollectionState);
    });
  });

  chrome.runtime.sendMessage({ type: 'GET_USAGE_HISTORY' }, (history) => {
    if (chrome.runtime.lastError || !history) return;
    const count = history.length;
    if (count > 0) {
      const oldest = Math.min(...history.map((p) => p.t));
      const spanH = (Date.now() - oldest) / 3600000;
      const spanLabel = spanH < 1 ? `${Math.round(spanH * 60)}m` : spanH < 24 ? `${Math.round(spanH)}h` : `${(spanH / 24).toFixed(1)}d`;
      document.getElementById('history-count').textContent = `${count} ${t('status_items')} (${spanLabel})`;
    }
  });
}

function formatTimeAgo(timestamp) {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return t('ago_just_now');
  if (minutes < 60) return `${minutes}${t('ago_min')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}${t('ago_hour')}`;
  return `${Math.floor(hours / 24)}${t('ago_day')}`;
}

function showToast(message, isError) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = isError ? 'toast show error' : 'toast show success';
  if (toast._timer) clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.className = 'toast'; }, 2000);
}

// === Org checklist ===
const MAX_ORGS = 3;
let _selectedOrgIds = [];

function loadOrgOptions() {
  const container = document.getElementById('org-checklist');
  if (!container) return;

  const refreshBtn = document.getElementById('org-refresh');
  if (refreshBtn && !refreshBtn._bound) {
    refreshBtn._bound = true;
    refreshBtn.addEventListener('click', () => {
      refreshBtn.disabled = true;
      // Clear cache and reload
      chrome.storage.local.remove(['accountCache', 'autoSelectedOrg', 'collectedOrgs'], () => {
        loadOrgOptions();
        // Also trigger a forced re-collection
        chrome.runtime.sendMessage({ type: 'MANUAL_COLLECT' });
        showToast(t('org_refreshed'));
        setTimeout(() => { refreshBtn.disabled = false; }, 3000);
      });
    });
  }

  chrome.runtime.sendMessage({ type: 'GET_ORGANIZATIONS' }, (res) => {
    if (chrome.runtime.lastError || !res?.success) return;
    const orgs = res.orgs.filter(o => o.plan !== 'API');
    if (orgs.length < 2) return;

    chrome.storage.sync.get({ selectedOrgIds: null, selectedOrgId: null, orgAutoAll: true }, (config) => {
      const autoAllCb = document.getElementById('org-auto-all');
      const isAutoAll = config.orgAutoAll !== false; // Default true

      if (isAutoAll) {
        _selectedOrgIds = orgs.map(o => o.uuid);
      } else if (config.selectedOrgIds && Array.isArray(config.selectedOrgIds)) {
        _selectedOrgIds = config.selectedOrgIds;
      } else if (config.selectedOrgId && orgs.length > MAX_ORGS) {
        _selectedOrgIds = [config.selectedOrgId];
      } else {
        _selectedOrgIds = orgs.map(o => o.uuid);
      }

      autoAllCb.checked = isAutoAll;
      _prevSelectedOrgIds = [..._selectedOrgIds];
      renderOrgChecklist(container, orgs);
      updateOrgHint();

      // "Collect all organizations automatically" checkbox (prevent duplicate listeners)
      if (!autoAllCb._bound) {
      autoAllCb._bound = true;
      autoAllCb.addEventListener('change', () => {
        if (autoAllCb.checked) {
          _selectedOrgIds = orgs.map(o => o.uuid);
        }
        renderOrgChecklist(container, orgs);
        updateOrgHint();
        autoSave();
      });
      }
    });
  });
}

function renderOrgChecklist(container, orgs) {
  container.innerHTML = '';
  const isAutoAll = document.getElementById('org-auto-all')?.checked;

  for (const org of orgs) {
    const item = document.createElement('label');
    item.className = 'org-check-item' + (_selectedOrgIds.includes(org.uuid) ? ' checked' : '');

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = org.uuid;
    cb.checked = _selectedOrgIds.includes(org.uuid);

    if (isAutoAll) {
      // Auto-all mode: check all items + disable
      cb.checked = true;
      cb.disabled = true;
      item.classList.add('checked');
      item.style.opacity = '0.6';
    } else if (!cb.checked && _selectedOrgIds.length >= MAX_ORGS) {
      item.classList.add('disabled');
      cb.disabled = true;
    }

    const name = document.createElement('span');
    name.className = 'org-name';
    name.textContent = org.name;

    const plan = document.createElement('span');
    plan.className = 'org-plan';
    plan.textContent = org.plan;

    item.appendChild(cb);
    item.appendChild(name);
    item.appendChild(plan);
    container.appendChild(item);

    cb.addEventListener('change', () => {
      if (cb.checked) {
        if (_selectedOrgIds.length >= MAX_ORGS) { cb.checked = false; return; }
        _selectedOrgIds.push(org.uuid);
      } else {
        _selectedOrgIds = _selectedOrgIds.filter(id => id !== org.uuid);
      }
      renderOrgChecklist(container, orgs);
      updateOrgHint();
      autoSave();
    });
  }

  let countEl = container.parentElement.querySelector('.org-check-count');
  if (!countEl) {
    countEl = document.createElement('div');
    countEl.className = 'org-check-count';
    container.after(countEl);
  }
  // Hide count if auto-all or all selected
  if (isAutoAll || _selectedOrgIds.length === orgs.length) {
    countEl.textContent = '';
  } else {
    const limit = Math.min(MAX_ORGS, orgs.length);
    countEl.textContent = t('org_check_count', String(_selectedOrgIds.length), String(limit));
  }
}

function updateOrgHint() {
  const hint = document.getElementById('org-hint');
  if (!hint) return;
  if (_selectedOrgIds.length === 0) {
    chrome.storage.local.get({ autoSelectedOrg: null }, (data) => {
      const org = data.autoSelectedOrg;
      if (org) {
        // Claude's current plan names (#2768). Classic script without usage-shared.js — a copy of
        // ui/card-view/format.js CLAUDE_PLAN_DISPLAY, kept equal by test/plan-mult-twins-guard.mjs.
        const OPTIONS_CLAUDE_PLAN_DISPLAY = { 'Max 5x': 'Max', 'Max 20x': 'Ultra' };
        hint.textContent = t('org_auto_current', org.name, OPTIONS_CLAUDE_PLAN_DISPLAY[org.plan] || org.plan);
      } else {
        hint.textContent = t('org_select_hint');
      }
    });
  } else {
    hint.textContent = t('org_select_hint');
  }
}

function updateBadgePreview() {
  const mode = getRadioValue('usage-display-group') || '7d';
  const warn = parseInt(document.getElementById('threshold-warn').value, 10) || 80;
  const danger = parseInt(document.getElementById('threshold-danger').value, 10) || 95;

  const container = document.getElementById('badge-preview');
  container.innerHTML = '';

  function badgeTextColor(bg) {
    const r = parseInt(bg.slice(1, 3), 16), g = parseInt(bg.slice(3, 5), 16), b = parseInt(bg.slice(5, 7), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.5 ? '#000' : '#fff';
  }
  function addBadge(pct, color, label, range) {
    const div = document.createElement('div');
    div.className = 'badge-demo';
    div.innerHTML = `<span class="badge-pill" style="background:${color};color:${badgeTextColor(color)}">${pct}%</span><span class="badge-label">${label}</span><span class="badge-range">${range}</span>`;
    container.appendChild(div);
  }
  function addArrow() {
    const span = document.createElement('span');
    span.className = 'badge-arrow';
    span.textContent = '\u203A';
    container.appendChild(span);
  }

  const normalPct = Math.max(10, warn - 20);
  const normalRange = `0 ~ ${warn - 1}%`;
  const warnRange = `${warn} ~ ${danger - 1}%`;
  const dangerRange = `${danger}% ~`;

  if (mode === 'both') {
    addBadge(normalPct, '#06b6d4', t('badge_state_normal') + ' (5h)', normalRange);
    addBadge(normalPct, '#7c3aed', t('badge_state_normal') + ' (7d)', normalRange);
  } else {
    const normalColor = mode === '5h' ? '#06b6d4' : '#7c3aed';
    addBadge(normalPct, normalColor, t('badge_state_normal'), normalRange);
  }
  addArrow();
  addBadge(warn, '#f59e0b', t('badge_state_warn'), warnRange);
  addArrow();
  addBadge(danger, '#ef4444', t('badge_state_danger'), dangerRange);
}

function validateThresholds() {
  const warn = parseInt(document.getElementById('threshold-warn').value, 10) || 80;
  const danger = parseInt(document.getElementById('threshold-danger').value, 10) || 95;
  const errEl = document.getElementById('threshold-error');
  if (danger <= warn) {
    errEl.textContent = t('threshold_error');
    errEl.style.display = 'block';
  } else {
    errEl.style.display = 'none';
  }
}
