// The phone icon in the usage line under the message box on claude.ai / chatgpt.com / Gemini (#4506).
//
// The icon is a plain link to the app guide (usage-shared.js buildPhoneIconHtml), so it works with the
// service worker asleep or gone. What only the SW can do is here: say once per install — not once per
// site, nor once per tab — that the first-time unfold may play, and send GA.
//
// GA (`provider` = claude | chatgpt | gemini):
//   phone_icon_shown       — the icon was on screen (≤ once a local day per service)
//   phone_icon_intro       — the first-time unfold played (≤ once per install)
//   phone_icon_click       — the icon was pressed
//   phone_icon_intro_click — …while it was unfolded (sent beside phone_icon_click)
// What happens next is the site's GA: /app/?from=strip_<provider>, app_store_click_*, app_qr_*.
import { localDay } from './grantable.js';
import { withStorageLock } from './serialize.js';

export const PHONE_ICON_MSG = 'phone_icon';
export const PHONE_ICON_STATE_KEY = 'phoneIcon'; // storage.local { introAt: ms, shownDay: { claude: 'YYYY-MM-DD', … } }
const PROVIDERS = ['claude', 'chatgpt', 'gemini'];

export function createPhoneIcon({ chrome, sendGAEvent, now = () => Date.now() }) {
  const track = (name, provider) => { Promise.resolve(sendGAEvent(name, { provider })).catch(() => {}); };

  // Under the lock: two tabs answering at once must not both play the unfold.
  const shown = (provider) => withStorageLock(async () => {
    const got = await chrome.storage.local.get({ [PHONE_ICON_STATE_KEY]: null });
    const state = got[PHONE_ICON_STATE_KEY] || {};
    const today = localDay(new Date(now()));
    const intro = !state.introAt;
    const firstToday = state.shownDay?.[provider] !== today;
    if (!intro && !firstToday) return { ok: true, intro: false };
    await chrome.storage.local.set({
      [PHONE_ICON_STATE_KEY]: { introAt: state.introAt || now(), shownDay: { ...state.shownDay, [provider]: today } },
    });
    if (firstToday) track('phone_icon_shown', provider);
    if (intro) track('phone_icon_intro', provider);
    return { ok: true, intro };
  });

  async function handle(message, sender) {
    const { op, provider } = message || {};
    if (!sender || sender.id !== chrome.runtime.id || !sender.tab || !PROVIDERS.includes(provider)) return { ok: false };
    if (op === 'shown') return shown(provider);
    if (op !== 'click') return { ok: false };
    track('phone_icon_click', provider);
    if (message.intro === true) track('phone_icon_intro_click', provider);
    return { ok: true };
  }
  return { handle: (m, s) => handle(m, s).catch(() => ({ ok: false })) };
}
