// Site-access permission page for one provider, or several at once (#2126, #3570).
//
// Why a page of its own: a web page cannot request an extension's host permission — only an
// extension page can, and only inside a user click. The welcome page sends OPEN_PERMISSION_PAGE
// (background.js), the SW opens this tab, and the ONE click here is the gesture
// chrome.permissions.request needs. On success it hands focus back to the tab that asked and
// closes itself, so the user lands where they were with the row already flipped to granted.
import { GRANTABLE, parseGrantProviders } from './bg/grantable.js';
import { PERM_NUDGE_SOURCES, permNudgeGaProvider, createGrantOutcomeReporter } from './bg/perm-nudge.js';
import { sendGAEvent } from './bg/analytics.js';

const GO_BACK_DELAY_MS = 900;

const params = new URLSearchParams(location.search);
const providers = parseGrantProviders(params.get('p'));
const fromTabId = Number(params.get('from'));
// Which surface sent us here, for its GA funnel (#3570). Only known surfaces report — the URL is
// typeable. The welcome page counts its own outcome (welcome_grant_done), so it passes no `src`.
const src = PERM_NUDGE_SOURCES.includes(params.get('src')) ? params.get('src') : null;
const reportOutcome = createGrantOutcomeReporter((action) => {
  if (src) sendGAEvent('perm_banner_action', { action, provider: permNudgeGaProvider(providers), surface: src }).catch(() => {});
});

const $ = (id) => document.getElementById(id);

function setStatus(text, ok) {
  const el = $('grant-status');
  el.textContent = text;
  el.classList.toggle('ok', !!ok);
}

// Back to the page that sent us here. Both calls may fail (that tab was closed, or this tab was
// opened some other way) — the user then simply has the done message and closes it themselves.
async function goBack() {
  try {
    if (Number.isInteger(fromTabId) && fromTabId > 0) await chrome.tabs.update(fromTabId, { active: true });
  } catch { /* opener gone */ }
  try {
    const me = await chrome.tabs.getCurrent();
    if (me && Number.isInteger(me.id)) await chrome.tabs.remove(me.id);
  } catch { /* stay open */ }
}

function showGranted(label) {
  const btn = $('grant-btn');
  setStatus(t('grant_done', label), true);
  btn.textContent = t('grant_back');
  btn.disabled = false;
  btn.onclick = goBack;
}

async function init() {
  await initI18n();
  const btn = $('grant-btn');
  if (!providers.length) {
    $('grant-title').textContent = t('grant_bad_title');
    btn.hidden = true;
    return;
  }
  const label = providers.map((p) => GRANTABLE[p].label).join(t('grant_and') || ', ');
  const origins = providers.map((p) => GRANTABLE[p].origin);
  document.title = t('grant_title', label);
  $('grant-title').textContent = t('grant_title', label);
  $('grant-desc').textContent = t('grant_desc', label);
  btn.textContent = t('grant_btn');

  if (await chrome.permissions.contains({ origins })) { reportOutcome('already_granted'); showGranted(label); return; }

  btn.onclick = async () => {
    btn.disabled = true;
    let granted = false;
    let threw = false;
    try {
      granted = await chrome.permissions.request({ origins });
    } catch (e) {
      threw = true;
      console.warn('[Claude Tuner] Permission request failed:', e && e.message);
    }
    reportOutcome(granted ? 'grant' : threw ? 'grant_error' : 'grant_denied');
    if (!granted) {
      btn.disabled = false;
      setStatus(t('grant_denied'), false);
      return;
    }
    // 🔴 No preference write (#2628): Settings is the ONE writer of the collect toggle. The welcome
    // page only offers this for providers the user wants (get_status `enabled`), and the default
    // toggle is on, so collection starts with the grant; a provider switched off in Settings stays
    // off until Settings turns it back on.
    chrome.runtime.sendMessage({ type: 'MANUAL_COLLECT' }).catch(() => {});
    showGranted(label);
    setTimeout(goBack, GO_BACK_DELAY_MS);
  };
}

init();
