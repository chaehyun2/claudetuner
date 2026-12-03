// ui/seat-check-card.js — the popup card for an admin's 「do you still use this Claude seat?」 request (#3089 B3, plan §2.2 ②).
// The list comes from bg (SEAT_CHECKS_GET: stored list for the signed-in account, then a fresh read); the answer goes
// through bg (SEAT_CHECK_ANSWER) — the popup never calls the server itself. Server text (org name, plan) goes in via
// textContent only.

/** "12/17" style date of an ISO datetime, or ''. */
const shortDate = (s) => {
  const ms = Date.parse(s || '');
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : '';
};

function renderList(box, tpl, checks, t) {
  // A card showing its result (answered / gone) stays until the popup closes, and a card whose answer is in flight is
  // never replaced (R1-B3: its callback would complete a card no longer on screen). Only idle cards are replaced.
  for (const el of [...box.children]) if (!el.dataset.done && !el.dataset.busy) el.remove();
  const shown = new Set([...box.children].map((el) => Number(el.dataset.id)));
  for (const c of checks) {
    if (shown.has(c.id)) continue;
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.dataset.id = String(c.id);
    el.querySelector('.sc-card-text').textContent = t('seat_check_card', c.org_name || '—', c.plan);
    const until = shortDate(c.expires_at);
    const untilEl = el.querySelector('.sc-card-until');
    untilEl.textContent = until ? t('seat_check_until', until) : '';
    const result = el.querySelector('.sc-card-result');
    const btns = [...el.querySelectorAll('button[data-answer]')];
    for (const b of btns) {
      b.textContent = t(b.dataset.answer === 'using' ? 'seat_check_using' : 'seat_check_not_using');
      b.onclick = () => {
        btns.forEach((x) => { x.disabled = true; });
        el.dataset.busy = '1';
        chrome.runtime.sendMessage({ type: 'SEAT_CHECK_ANSWER', id: c.id, answer: b.dataset.answer }, (res) => {
          delete el.dataset.busy;
          if (chrome.runtime.lastError || !res?.ok) {
            btns.forEach((x) => { x.disabled = false; });
            result.textContent = t('seat_check_failed');
            return;
          }
          el.dataset.done = '1';
          btns.forEach((x) => x.remove());
          untilEl.textContent = '';
          result.textContent = res.gone ? t('seat_check_gone') : t(b.dataset.answer === 'using' ? 'seat_check_done_using' : 'seat_check_done_not_using');
        });
      };
    }
    box.appendChild(el);
  }
}

/** Show the stored requests at once, then whatever a fresh read returns. */
export function renderSeatCheckCards(t) {
  const box = document.getElementById('seat-check-cards');
  const tpl = document.getElementById('seat-check-card-tpl');
  if (!box || !tpl) return;   // an older cached popup.html has no slot
  let fresh = false;   // a stored list arriving after the fresh one must not bring back a request the server dropped
  chrome.runtime.sendMessage({ type: 'SEAT_CHECKS_GET' }, (res) => {
    if (fresh || chrome.runtime.lastError || !res || !Array.isArray(res.checks)) return;
    renderList(box, tpl, res.checks, t);
  });
  chrome.runtime.sendMessage({ type: 'SEAT_CHECKS_REFRESH' }, (res) => {
    // null = nothing could be read (offline, signed out): keep what is shown.
    if (chrome.runtime.lastError || !res || !Array.isArray(res.checks)) return;
    fresh = true;
    renderList(box, tpl, res.checks, t);
  });
}
