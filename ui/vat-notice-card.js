// ui/vat-notice-card.js — the popup card for a team admin's VAT note (#3418): which company number to add to the
// personal Claude / ChatGPT billing settings, with copy buttons and the billing pages. The list comes from bg
// (VAT_NOTICES_GET: stored list for the signed-in account, then VAT_NOTICES_REFRESH); 「닫기」 goes through bg
// (VAT_NOTICE_DISMISS) — the popup never calls the server itself. Server text goes in via textContent only.

export const VAT_CLAUDE_BILLING_URL = 'https://claude.ai/settings/billing';
export const VAT_CHATGPT_BILLING_URL = 'https://chatgpt.com/settings/billing';
const COPIED_MS = 1500;

function copyButton(btn, value, t) {
  btn.textContent = t('vat_notice_copy');
  btn.onclick = async () => {
    try { await navigator.clipboard.writeText(value); } catch { return; }
    btn.textContent = t('vat_notice_copied');
    setTimeout(() => { btn.textContent = t('vat_notice_copy'); }, COPIED_MS);
  };
}

function renderList(box, tpl, notices, t) {
  // A card whose dismiss is in flight is never replaced (its callback would complete a card no longer on screen).
  for (const el of [...box.children]) if (!el.dataset.busy) el.remove();
  const shown = new Set([...box.children].map((el) => Number(el.dataset.org)));
  for (const n of notices) {
    if (shown.has(n.org_id)) continue;
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.dataset.org = String(n.org_id);
    const svc = [n.claude && 'Claude', n.chatgpt && 'ChatGPT'].filter(Boolean).join(t('vat_notice_svc_sep'));
    el.querySelector('.vn-text').textContent = t('vat_notice_card', n.org_name || '—', svc);
    el.querySelector('.vn-company').textContent = n.company_name;
    el.querySelector('.vn-number').textContent = n.business_no;
    el.querySelector('.vn-company-label').textContent = t('vat_notice_company');
    el.querySelector('.vn-number-label').textContent = t('vat_notice_number');
    copyButton(el.querySelector('.vn-copy-company'), n.company_name, t);
    copyButton(el.querySelector('.vn-copy-number'), n.business_no.replace(/-/g, ''), t);
    const claude = el.querySelector('.vn-open-claude');
    const chatgpt = el.querySelector('.vn-open-chatgpt');
    claude.href = VAT_CLAUDE_BILLING_URL; claude.textContent = t('vat_notice_open_claude'); claude.hidden = !n.claude;
    chatgpt.href = VAT_CHATGPT_BILLING_URL; chatgpt.textContent = t('vat_notice_open_chatgpt'); chatgpt.hidden = !n.chatgpt;
    el.querySelector('.vn-only').textContent = t('vat_notice_only');
    const result = el.querySelector('.vn-result');
    const close = el.querySelector('.vn-dismiss');
    close.textContent = t('vat_notice_dismiss');
    close.onclick = () => {
      close.disabled = true;
      el.dataset.busy = '1';
      chrome.runtime.sendMessage({ type: 'VAT_NOTICE_DISMISS', orgId: n.org_id }, (res) => {
        delete el.dataset.busy;
        if (chrome.runtime.lastError || !res?.ok) { close.disabled = false; result.textContent = t('vat_notice_failed'); return; }
        el.remove();
      });
    };
    box.appendChild(el);
  }
}

/** Show the stored notes at once, then whatever a fresh read returns. */
export function renderVatNoticeCards(t) {
  const box = document.getElementById('vat-notice-cards');
  const tpl = document.getElementById('vat-notice-card-tpl');
  if (!box || !tpl) return;
  _view = { box, tpl, t };
  const gen = _gen;
  let fresh = false;   // a stored list arriving after the fresh one must not bring back a note the server dropped
  chrome.runtime.sendMessage({ type: 'VAT_NOTICES_GET' }, (res) => {
    if (gen !== _gen || fresh || chrome.runtime.lastError || !res || !Array.isArray(res.notices)) return;
    renderList(box, tpl, res.notices, t);
  });
  chrome.runtime.sendMessage({ type: 'VAT_NOTICES_REFRESH' }, (res) => {
    if (gen !== _gen || chrome.runtime.lastError || !res || !Array.isArray(res.notices)) return;
    fresh = true;
    renderList(box, tpl, res.notices, t);
  });
  // A sign-out or account switch while this page stays open (a popup.html tab) must not leave the previous account's
  // company number on screen: clear at once, drop every answer asked for before the change (_gen), and re-read the
  // stored list — which the background shows only for the signed-in account.
  if (!_watching) {
    _watching = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(changes.extToken || changes._vatNotices) || !_view) return;
      const v = _view;
      const myGen = ++_gen;
      if (changes.extToken) v.box.replaceChildren();   // even a card mid-dismiss belongs to the previous account
      chrome.runtime.sendMessage({ type: 'VAT_NOTICES_GET' }, (res) => {
        if (myGen !== _gen || chrome.runtime.lastError) return;
        renderList(v.box, v.tpl, Array.isArray(res?.notices) ? res.notices : [], v.t);
      });
    });
  }
}

let _watching = false;
let _gen = 0;          // bumped on every account / list change: an answer from before it is never painted
let _view = null;      // the latest box/template/t, so a re-render's elements are the ones the watcher updates
