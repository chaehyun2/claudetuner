// "Where in the window are we now" marker (▲) under a usage gauge bar.
//
// The bar says how much of the limit is used; the ▲ says how much of the window's TIME has passed.
// Bar ahead of the ▲ = spending faster than an even pace; behind it = room to spare — readable
// without the forecast sentence. ONE helper for both the overview cards (HTML string) and the
// detail gauges (live DOM), so the two can never place it differently.
//
// The position is derived from the window's resets_at every render and never stored: a reset pass
// that clears a window early moves resets_at, and the marker must follow it.
import { WINDOW_SECONDS } from './usage-tiers.js';

const MARKER_CLASS = 'gauge-elapsed';
const BAR_FLAG = 'has-elapsed';
// A resets_at further out than the window itself is not a position in that window (clock skew,
// a span the provider did not report and our nominal one is wrong for): draw nothing rather than
// pin the marker at 0%.
const SPAN_SLACK = 1.01;

/**
 * Fraction (0..1) of the window already elapsed, or null when it cannot be placed honestly.
 * `spanSeconds` is the provider-reported window length (null → the nominal 5h/7d, the same
 * fallback the degraded projection uses).
 */
export function windowElapsedFraction(key, resetsAt, spanSeconds, nowMs = Date.now()) {
  if (!resetsAt) return null;
  const span = (typeof spanSeconds === 'number' && isFinite(spanSeconds) && spanSeconds > 0)
    ? spanSeconds
    : WINDOW_SECONDS[key];
  if (!span) return null;
  const resetMs = new Date(resetsAt).getTime();
  if (!Number.isFinite(resetMs)) return null;
  const remaining = (resetMs - nowMs) / 1000;
  // Past the reset: the window already rolled over and the value on screen is stale.
  if (!(remaining > 0) || remaining > span * SPAN_SLACK) return null;
  return Math.min(Math.max(1 - remaining / span, 0), 1);
}

// Whole percent, not a finer step: the overview skips its DOM rebuild only when the HTML is
// unchanged, so a position that moved every few seconds would rebuild every card on each
// collection (R1-B5). 1% of a 5h window is 3 minutes — finer than anyone reads a ▲.
function _pct(frac) {
  return Math.round(frac * 100);
}

function _tip(pct) {
  return t('gauge_elapsed_tip', pct);
}

/** Overview card: `{ markerHtml, barAttrs }` to splice into a `.gauge-bar`, or empty strings. */
export function elapsedMarkerParts(key, resetsAt, spanSeconds, escHtml) {
  const frac = windowElapsedFraction(key, resetsAt, spanSeconds);
  if (frac == null) return { markerHtml: '', barClass: '', barTitle: '' };
  const pct = _pct(frac);
  return {
    markerHtml: `<span class="${MARKER_CLASS}" style="left:${pct}%" aria-hidden="true"></span>`,
    barClass: ` ${BAR_FLAG}`,
    barTitle: ` data-elapsed="${pct}" title="${escHtml(_tip(pct))}"`,
  };
}

/** Detail gauge: add, move or remove the marker on an existing `.gauge-bar` element. */
export function syncElapsedMarker(barEl, key, resetsAt, spanSeconds) {
  if (!barEl) return;
  const frac = windowElapsedFraction(key, resetsAt, spanSeconds);
  let mk = barEl.querySelector(`:scope > .${MARKER_CLASS}`);
  if (frac == null) {
    if (mk) mk.remove();
    barEl.classList.remove(BAR_FLAG);
    barEl.removeAttribute('title');
    delete barEl.dataset.elapsed;
    return;
  }
  if (!mk) {
    mk = document.createElement('span');
    mk.className = MARKER_CLASS;
    mk.setAttribute('aria-hidden', 'true');
    barEl.appendChild(mk);
  }
  const pct = _pct(frac);
  mk.style.left = `${pct}%`;
  barEl.classList.add(BAR_FLAG);
  barEl.dataset.elapsed = String(pct);
  barEl.title = _tip(pct);
}

/** Live language switch: re-translate every marker tooltip on screen (the title is imperative
 *  t() text, and the detail view of a non-primary org is not re-rendered on a switch — R1-B6). */
export function relabelElapsedMarkers(root = document) {
  for (const bar of root.querySelectorAll(`.gauge-bar.${BAR_FLAG}[data-elapsed]`)) {
    bar.title = _tip(Number(bar.dataset.elapsed));
  }
}
