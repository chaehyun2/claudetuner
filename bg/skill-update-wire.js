// Team skill updates in the service worker: the updater instance (bg/skill-update.js) wired to
// chrome.*, its two notification cards and its 6h alarm. The click/button handlers that act on
// these cards stay in background.js with the other notification listeners.
// Moved verbatim from background.js (#3400) — no listener is registered here.
import { sendGAEvent } from './analytics.js';
import { SITE_URL } from './constants.js';
import { bt } from './i18n.js';
import { fetchClaudeApi } from './api.js';
import { createCountedNotification } from './notifications.js';
import { createSkillUpdater, makeSettingsOpener } from './skill-update.js';
import { skillUpdateServer } from './skill-update-server.js';
import { SKILLS_PAGE_URL, skillOrgsCached } from './prompts.js';

// ─── Team skills: claude.ai copies kept up to date (#2821, bg/skill-update.js, docs/plans/skill-team.md §15) ───
export const ALARM_SKILL_UPDATE = 'skill-update';
const SKILL_UPDATE_PERIOD_MIN = 360;
export const SKILL_NOTIF_DONE = 'skill-upd-done';   // completed: fades by itself (no requireInteraction)
export const SKILL_NOTIF_WAIT = 'skill-upd-wait';   // manual mode: stays until acted on
const SKILL_NOTIF_NAMES = 2;                 // names spelled out in a 「여러 개」 message
export const SKILL_UPDATES_URL = SKILLS_PAGE_URL.replace('#skills', '?from=ext_skill_update#skills');
// #3016 required team skills: one card after an add — it stays (the member's chance to remove it), and its 「자세히」
// opens the team tab's skill (one skill: its detail; several: the list).
export const SKILL_NOTIF_REQ = 'skill-req-added';
const SKILL_REQ_URL = `${SITE_URL}/dashboard/team/?tab=skills&from=ext_req`;
export const skillReqDetails = (ids) => chrome.tabs.create({ url: ids.length === 1 ? `${SKILL_REQ_URL}#skills/${ids[0]}` : SKILL_REQ_URL });
export const skillReqTrack = (action) => sendGAEvent('skill_req_notif', { action }).catch(() => {});

/** The two cards (plan §15-6). Resolves true when the browser showed it. */
async function skillUpdateNotify({ kind, items }) {
  if (kind === 'clear_wait') { chrome.notifications.clear(SKILL_NOTIF_WAIT); return true; }
  const one = items.length === 1 ? items[0] : null;
  const names = items.slice(0, SKILL_NOTIF_NAMES).map((i) => i.name).join(', ');
  const listed = items.length > SKILL_NOTIF_NAMES ? await bt('sku_more', names, String(items.length - SKILL_NOTIF_NAMES)) : names;
  if (kind === 'req_added') {
    // 「<org> 관리자 <who>님의 요청으로 「<name>」 스킬을 claude.ai(<email>)에 추가했어요. <summary>」 (plan §25-2 3)
    const where = one && one.email ? await bt('skr_where', one.email) : '';
    const message = !one ? await bt('skr_many', items[0].org_name, String(items.length), listed)
      : `${one.by ? await bt('skr_one', one.org_name, one.by, one.name, where) : await bt('skr_one_noby', one.org_name, one.name, where)}${one.summary ? ` ${one.summary}` : ''}`;
    const buttons = one ? [{ title: await bt('skr_remove') }, { title: await bt('skr_details') }] : [{ title: await bt('skr_details') }];
    return createCountedNotification(SKILL_NOTIF_REQ, {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: 1, requireInteraction: true,
      title: await bt('skr_title'), message, buttons,
    }, 'skill-req-added').then((id) => { if (id) skillReqTrack('shown'); return !!id; });
  }
  // Not awaited inline (notif-telemetry guard): the dedup write follows the browser's answer through the promise.
  if (kind === 'done') {
    return createCountedNotification(SKILL_NOTIF_DONE, {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: 0,
      title: one ? await bt('sku_done_one', one.name, String(one.v)) : await bt('sku_done_many', String(items.length)),
      message: one ? (one.summary ? (one.by ? `${one.summary} — ${one.by}` : one.summary) : (one.by ? await bt('sku_by', one.by) : '')) : listed,
    }, 'skill-upd-done').then((id) => !!id);
  }
  return createCountedNotification(SKILL_NOTIF_WAIT, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 1, requireInteraction: true,
    title: one ? await bt('sku_wait_one', one.name, String(one.v)) : await bt('sku_wait_many', String(items.length)),
    message: one ? (one.summary || await bt('sku_wait_msg')) : listed,
    buttons: [{ title: await bt('sku_update_all') }, { title: await bt('sku_view') }],
  }, 'skill-upd-wait').then((id) => !!id);
}
export const skillUpdater = createSkillUpdater({
  fetchApi: fetchClaudeApi, server: { ...skillUpdateServer, skillOrgs: skillOrgsCached }, store: chrome.storage.local, notify: skillUpdateNotify,
  openSettings: () => openSkillSettings(),
  track: (name, params) => { sendGAEvent(name, params).catch(() => {}); },   // #3016 skill_req_add / skill_req_remove
});

// The dashboard's 「⚙ 설정」 (bg/skill-update.js makeSettingsOpener — one options tab, reused). A literal hash:
// test/options-deep-link-guard.mjs checks every options deep link points at a real element.
const openSkillSettings = makeSettingsOpener({
  url: chrome.runtime.getURL('options.html#skill-update-auto'),
  page: chrome.runtime.getURL('options.html'),
  contexts: () => (typeof chrome.runtime.getContexts === 'function' ? chrome.runtime.getContexts({ contextTypes: ['TAB'] }) : Promise.resolve([])),
  update: (tabId, url) => chrome.tabs.update(tabId, { url, active: true }),
  focus: (windowId) => chrome.windows.update(windowId, { focused: true }),
  create: (url) => chrome.tabs.create({ url }),
});

export async function scheduleSkillUpdate() {
  if (await chrome.alarms.get(ALARM_SKILL_UPDATE)) return;
  // Same de-sync jitter as scheduleRecFetch: a fleet-wide CWS update must not land every check on one grid.
  chrome.alarms.create(ALARM_SKILL_UPDATE, { delayInMinutes: 2 + Math.random() * 58, periodInMinutes: SKILL_UPDATE_PERIOD_MIN });
}
