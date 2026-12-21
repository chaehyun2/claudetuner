// ui/down-ask-card.js — the popup card for 「shall we lower your Claude plan?」 (#4145, docs/plans/plan-down-ask.md).
// The question comes from bg/down-ask.js (DOWN_ASK_GET: what is stored, then DOWN_ASK_REFRESH), the answer goes back
// through it (DOWN_ASK_ANSWER) — the popup never calls the server itself. Text goes in via textContent only.
//
// 🔴 This is the ONLY place of the extension that accepts: it says that going back up is charged that day and restarts
// the billing date, and that accepting keeps automatic downgrades on unless the box is unticked (`once`).
import { DOWN_ASK_KEY, sameAccount, downAskCopy, downAskDay } from '../bg/down-ask-model.js';
import { extTokenEmailRaw } from '../bg/ext-token-claims.js';
import { PAP_NUDGE_URL, PAP_NUDGE_CACHE_KEY } from './pap-nudge.js';

/** Where the 「관리자 요청 자동 수락」 switch is (the dashboard's settings page, as options.js links it). */
export const DOWN_ASK_TEAM_SETTINGS_URL = 'https://claudetuner.com/dashboard/settings/#plan-order-card';
import { planDisplayName } from './util.js';

const track = (name, params) => { if (typeof sendGAEvent === 'function') sendGAEvent(name, { source: 'popup', ...params }); };

/** Pure: server code → the i18n key of what the card says about it. */
export function downAskErrorKey(code) {
  switch (code) {
    case 'ask_changed': return 'down_ask_err_changed';
    case 'ask_stale': return 'down_ask_err_stale';
    case 'ask_expired': case 'ask_not_found': return 'down_ask_err_ended';
    case 'ask_accepted': case 'ask_declined': case 'ask_stopped': return 'down_ask_err_answered';
    case 'order_open': return 'down_ask_err_order_open';
    case 'order_refused': case 'feature_off': return 'down_ask_err_off';
    case 'premium_required': return 'down_ask_err_premium';
    case 'signed_out': return 'down_ask_err_signed_out';
    default: return 'down_ask_err_retry';
  }
}

// Order statuses (worker utils/plan-order-status.ts). One that is in neither list — unknown, unresolved, new — is
// 「not known yet」, never 「nothing changed」.
const ORDER_WAITING = Object.freeze(['pending', 'delivered', 'accepted', 'executing']);
const ORDER_ENDED = Object.freeze(['cancelled', 'failed', 'expired', 'declined']);

/** Pure: the person's own calendar day of a moment, in the card's date style. */
const localDay = (ms, lang) => { const d = new Date(ms); return downAskDay(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, lang); };

/** A 「not this time」 to a question already stopped on another surface is a stop. */
const doneAs = (action, res) => (action === 'decline' && res.stopped ? 'stop' : action);

/** Pure: what the card says after a recorded answer: what the server stored, not what this card asked. */
export function downAskDoneText({ action: asked, res, ask, wantedOnce, lang, t }) {
  const action = doneAs(asked, res);
  if (action === 'accept') {
    const st = res.orderStatus;
    if (ORDER_ENDED.includes(st)) return t('down_ask_done_ended');
    if (st !== 'completed' && !ORDER_WAITING.includes(st)) return t('down_ask_done_check');
    const day = downAskDay(res.effectiveDate || ask.renewal_date, lang);
    const to = res.toPlan && res.toPlan !== ask.to_plan ? planDisplayName(res.toPlan, 'claude') : ask.to_label;
    const team = typeof res.team === 'boolean' ? res.team : ask.team;   // the path really ordered on
    const out = [t(st === 'completed' ? 'down_ask_done_booked' : 'down_ask_done_accept', to, day, ask.from_label), 
      // A team's, not known to be one-time: a reservation cancelled while the switch is on is made again the next day.
      t(!team ? 'down_ask_done_cancel' : res.once === true ? 'down_ask_done_cancel_team' : 'down_ask_done_cancel_team_keep', day)];
    // About next time only when this very press was recorded and the server knows what it kept.
    if (!res.already && typeof res.once === 'boolean') out.push(t(res.once ? 'down_ask_done_once' : wantedOnce ? 'down_ask_done_kept' : 'down_ask_done_auto'));
    return out.join(' ');
  }
  if (action === 'decline') return res.pauseUntil ? t('down_ask_done_decline', localDay(res.pauseUntil, lang)) : t('down_ask_done_decline_nodate');
  return t(action === 'stop' ? 'down_ask_done_stop' : 'down_ask_done_resume');
}

let _card = null;       // { el, me, ask, busy, done }
let _watching = false;
let _gen = 0;           // an answer to a read asked for before the account changed is never drawn

const remove = () => { _card?.el.remove(); _card = null; };

/** Draw `view` = { ask, me }, or take the idle card down. A card whose answer is in flight, or that shows its result,
 *  stays; the same question is not redrawn (the person may have unticked the box). */
function show(view, t) {
  const box = document.getElementById('down-ask-cards');
  const tpl = document.getElementById('down-ask-card-tpl');
  if (!box || !tpl || !view) return;   // an older cached popup.html has no slot; null = nothing could be judged
  if (view.stale) return;   // neither drawn nor taken down on an old answer
  if (_card && (_card.busy || (_card.done && !(_card.resumed && view.ask)))) return;
  if (!view.ask) { remove(); return; }
  if (_card && sameAccount(_card.me, view.me) && JSON.stringify(_card.ask) === JSON.stringify(view.ask)) return;
  // A redraw (the billing date moved) keeps what the person chose.
  const unticked = !!_card && sameAccount(_card.me, view.me) && _card.el.querySelector('.da-auto')?.checked === false;
  remove();
  const el = tpl.content.firstElementChild.cloneNode(true);
  _card = { el, me: view.me, ask: view.ask, busy: false, done: false };
  fill(_card, t);
  if (unticked) el.querySelector('.da-auto').checked = false;
  box.appendChild(el);
  document.getElementById('pap-nudge')?.classList.add('hidden');   // the older banner offers the same thing
  track('down_ask_shown', {});
}

function fill(card, t) {
  const { el, ask } = card;
  const $ = (cls) => el.querySelector(cls);
  const lang = getLang();
  const copy = downAskCopy(ask, lang);
  $('.da-title').textContent = copy.title;
  $('.da-body').textContent = copy.body;
  $('.da-note').textContent = t('down_ask_note', downAskDay(ask.renewal_date, lang), ask.from_label);
  $('.da-auto-label').textContent = t('down_ask_auto');
  $('.da-auto-hint').textContent = t(ask.team ? 'down_ask_auto_hint_team' : 'down_ask_auto_hint');   // a team's: keeping it on also accepts the admin's requests
  const accept = $('.da-accept'), decline = $('.da-decline'), stop = $('.da-stop');
  accept.textContent = copy.accept;
  decline.textContent = copy.decline;
  stop.textContent = t('down_ask_stop');
  accept.onclick = () => send(card, 'accept', t);
  decline.onclick = () => send(card, 'decline', t);
  stop.onclick = () => send(card, 'stop', t);
}

function say(card, text, link) {
  const out = card.el.querySelector('.da-result');
  out.textContent = text;
  if (link) {
    const a = document.createElement('a');
    a.href = link.href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = link.text;
    out.append(' ', a);
  }
}

/** Nothing left to press: only the title line and what happened stay. `undo` = a button that puts it back. */
function finish(card, text, undo, link) {
  card.done = true;
  for (const part of card.el.querySelectorAll('.da-ask')) part.remove();
  say(card, text, link);
  if (undo) card.el.appendChild(undo);
}

function send(card, action, t) {
  if (card.busy) return;
  const controls = [...card.el.querySelectorAll('button, input')];
  const wantedOnce = !card.el.querySelector('.da-auto')?.checked;
  const ask = card.ask;
  card.busy = true;
  for (const c of controls) c.disabled = true;
  say(card, t('down_ask_sending'));
  chrome.runtime.sendMessage({ type: 'DOWN_ASK_ANSWER', action, askId: ask.ask_id, me: card.me,
    ...(action === 'accept' ? { toPlan: ask.to_plan, team: ask.team, once: wantedOnce } : {}) }, (r) => {
    const res = chrome.runtime.lastError || !r ? { ok: false, code: 'error' } : r;
    if (_card !== card) return;   // taken down meanwhile (another account)
    card.busy = false;
    for (const c of controls) c.disabled = false;
    track('down_ask_answer', { action, result: res.ok ? 'ok' : String(res.code || 'error'), ...(action === 'accept' ? { once: wantedOnce ? 1 : 0 } : {}) });
    if (action === 'resume') {
      card.done = true;
      if (res.ok) { card.resumed = true; card.ask = null; }   // the server may open the question again: now, or on a later read
      if (res.ok && res.view?.ask) { show(res.view, t); return; }
      say(card, t(res.ok ? 'down_ask_done_resume' : downAskErrorKey(res.code)));
      if (!res.ok) card.el.appendChild(undoStop(card, t));
      return;
    }
    // A team's question turns on the admin-request switch, which lives on another settings card (#4177).
    const settings = { href: ask.team ? DOWN_ASK_TEAM_SETTINGS_URL : PAP_NUDGE_URL, text: t('down_ask_settings') };
    if (res.ok) {
      finish(card, downAskDoneText({ action, res, ask, wantedOnce, lang: getLang(), t }), doneAs(action, res) === 'stop' ? undoStop(card, t) : null, action === 'accept' ? settings : null);
      return;
    }
    const text = t(downAskErrorKey(res.code));
    if (res.code === 'ask_changed' && res.ask) { card.ask = res.ask; fill(card, t); say(card, text); return; }
    if (res.final) { finish(card, text, null, res.code === 'order_open' ? settings : null); return; }
    say(card, text, res.code === 'premium_required' ? settings : null);
  });
}

/** 「그만 받기」 has no switch elsewhere in the extension, so a slip can be taken back right here. */
function undoStop(card, t) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'da-link';
  b.textContent = t('down_ask_resume');
  b.onclick = () => { b.remove(); card.done = false; send(card, 'resume', t); };
  return b;
}

/** Show the stored question at once, then whatever a fresh read returns. */
export function renderDownAskCard(t) {
  const ask = (type) => {
    const gen = _gen;
    chrome.runtime.sendMessage({ type }, (res) => { if (!chrome.runtime.lastError && gen === _gen) show(res, t); });
  };
  ask('DOWN_ASK_GET');
  ask('DOWN_ASK_REFRESH');
  if (_watching) return;
  _watching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // Another account (or none): even a card whose answer is in flight belongs to the previous person.
    if (changes.extToken) {
      const now = extTokenEmailRaw(changes.extToken.newValue);
      if (!sameAccount(extTokenEmailRaw(changes.extToken.oldValue), now)) _gen++;   // also before the first draw: a late reply is void
      if (_card && !sameAccount(_card.me, now)) { _gen++; remove(); }
    }
    // Answered from the notification, or replaced: the background says what is true now.
    // Another plan collected: the question may be about the old one.
    if (changes.extToken || changes[DOWN_ASK_KEY] || changes.collectedOrgs) ask('DOWN_ASK_GET');
    // The banner has just read the same endpoint: the card follows that newer answer (no request of its own).
    if (changes[PAP_NUDGE_CACHE_KEY]?.newValue?.data) ask('DOWN_ASK_REFRESH');
  });
}
