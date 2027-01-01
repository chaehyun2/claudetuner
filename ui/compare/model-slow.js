// ui/compare/model-slow.js — 「this model is slow right now」 (#4325): a column set to a model the server
// reports as slow (COMPARE_STATUS `modelSpeed`, measured from everybody's recent answers —
// worker/src/services/compare-model-speed.ts) says so before the first send and offers Auto.
//
// 🔴 Nothing is switched by itself: a model the user picked is theirs (2026-12-29 decision). And nothing
// here decides what 「slow」 is — once the server stops saying it, the strip and the picker's mark are gone
// at the next status read (page load, 새 대화). No answer from the server = no notice.

import { colIdOf, modelSpeedOf, parseColId } from './constants.js';
import { sentBySubstitute } from './helpers.js';

/** chrome.storage.sync: `{ <colId>: ms }` — 「그대로 쓰기」 pressed for that model. */
export const SLOW_KEEP_KEY = 'compareSlowKeep';
/** How long 「그대로 쓰기」 keeps the strip away. */
export const SLOW_KEEP_TTL_MS = 24 * 60 * 60 * 1000;

/** What storage holds, cut to the shape above. */
export const readSlowKeep = (raw) => Object.fromEntries(Object.entries(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}).filter(([, at]) => Number.isFinite(at)));

/** Installs the slice onto `ctx` (after model-latest.js: its `modelNoticeOpen` and `noticeButton`). */
export function installModelSlow(ctx) {
  const { t, state, el, clear, track } = ctx;
  state.slowKeep = {};
  const shown = new Set(); // column ids already counted as shown on this page

  const slowNow = (provider, model) => modelSpeedOf(state.status, provider, model)?.slow === true;
  const kept = (id) => Date.now() - (state.slowKeep[id] ?? -Infinity) < SLOW_KEEP_TTL_MS;

  /**
   * Whether this column can go to Auto without one question going out twice: no other column is an Auto one, or
   * sends Auto in place of a model its account lacks — the picker's own rule (columnChoices `present`). A column
   * that already IS the Auto one (sending a stored pick) only has to mind the latter.
   */
  function canSwitch(col) {
    if (parseColId(col.id).model == null) return !sentBySubstitute(ctx.allColumns(), col.provider, null);
    const auto = ctx.columnChoices().find((c) => c.provider === col.provider && c.model == null);
    return !!auto && !auto.present;
  }

  /** The strip under a column's head. Judged by the model the column SENDS, which an Auto column may take from a stored pick. */
  function renderSlow(col) {
    const box = col.slowBox;
    if (!box) return;
    clear(box);
    const id = colIdOf(col.provider, col.model);
    box.hidden = !(ctx.modelNoticeOpen() && col.modelKnown && slowNow(col.provider, col.model) && !kept(id));
    if (box.hidden) return;
    if (!shown.has(id)) { shown.add(id); track('model_slow', { action: 'shown', col: id }); }
    const switchable = canSwitch(col);
    box.appendChild(el('p', 'cmp-col-latest-text', t('model_slow_now', ctx.modelDisplayOf(col.provider, col.model), modelSpeedOf(state.status, col.provider, col.model).pct) + (switchable ? ` ${t('model_slow_auto')}` : '')));
    const row = el('div', 'cmp-col-latest-actions');
    if (switchable) {
      row.appendChild(ctx.noticeButton(t('model_slow_switch'), true, () => {
        if (!ctx.modelNoticeOpen() || !canSwitch(col) || !ctx.chooseColumn(col.id, { provider: col.provider, model: null })) return;
        track('model_slow', { action: 'switch', col: id });
        ctx.focusQuietly(col.pickerBtn);
      }));
    }
    row.appendChild(ctx.noticeButton(t('model_slow_keep'), false, () => {
      state.slowKeep = Object.fromEntries(Object.entries({ ...state.slowKeep, [id]: Date.now() }).filter(([k]) => k === id || kept(k)));
      ctx.syncWrite({ [SLOW_KEEP_KEY]: state.slowKeep });
      track('model_slow', { action: 'keep', col: id });
      for (const c of ctx.allColumns()) renderSlow(c);
      ctx.focusQuietly(col.pickerBtn);
    }));
    box.appendChild(row);
  }

  Object.assign(ctx, { renderSlow, slowNow });
}
