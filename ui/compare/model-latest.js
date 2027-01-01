// ui/compare/model-latest.js — 「항상 최신」 for a Claude column (#4752): a column may FOLLOW its model
// family (Opus, Sonnet, …), so a new conversation starts on the newest version the account can run, and
// a column pinned to an older version says once that a newer one is out.
//
// Claude only: its ids carry the family and the version. ChatGPT names its models another way, and a
// Gemini id is an opaque hash whose lane the site moves to the new version by itself.
//
// 🔴 A saved column id stays a REAL model id (`claude:claude-opus-5-6`), never an alias: the SW, the
// server (`isColId`), the history and older extension versions all read it. Following is a list BESIDE
// the layout, and moving to a new version re-keys the column the way every model change does
// (model-picker.js setColumnModel). Nothing moves once a send left the page.

import { claudeModelLabel } from '../../vendor-ai/models.js';
import { parseColId, colIdOf } from './constants.js';
import { lockedInCatalog } from './helpers.js';
import { MODE_DEBATE } from './debate-core.js';

const PROVIDER = 'claude';
/** chrome.storage.sync: `{ cols: {<mode>: colId[]}, keep: {<family>: modelId}, refused: {<modelId>: ms} }`. */
export const MODEL_FOLLOW_KEY = 'compareModelFollow';
/** How long a version the service refused is passed over before it is tried again. */
export const REFUSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// claudeModelLabel spells every id it can order as 「Family major[.minor]」 and echoes any other.
const LABEL_RE = /^([A-Z][a-z]+) (\d+)(?:\.(\d+))?$/;

/** `{ family, major, minor }` of a Claude model id, or null when it cannot be ordered. */
export function modelVersion(id) {
  const m = id == null ? null : LABEL_RE.exec(claudeModelLabel(String(id)) || '');
  return m ? { family: m[1], major: Number(m[2]), minor: Number(m[3] || 0) } : null;
}
/** Whether `a` is a newer version than `b` of the same family. */
export function isNewerModel(a, b) {
  const x = modelVersion(a);
  const y = modelVersion(b);
  return !!x && !!y && x.family === y.family && (x.major > y.major || (x.major === y.major && x.minor > y.minor));
}
/** The newest id of `family` in a catalog that the plan can run and `skip(id)` does not pass over, or null. */
export function newestOfFamily(list, family, skip = () => false) {
  let best = null;
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || m.id == null || lockedInCatalog(list, m) || skip(String(m.id))) continue;
    const id = String(m.id);
    if (modelVersion(id)?.family === family && (best === null || isNewerModel(id, best))) best = id;
  }
  return best;
}

const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** What storage holds, cut to the shape above — anything malformed reads as 「not following」. */
export function readFollow(raw) {
  const v = plainObject(raw);
  const strings = (o) => Object.fromEntries(Object.entries(plainObject(o)).filter(([, x]) => typeof x === 'string'));
  const cols = {};
  for (const [mode, ids] of Object.entries(plainObject(v.cols))) cols[mode] = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  return { cols, keep: strings(v.keep), refused: Object.fromEntries(Object.entries(plainObject(v.refused)).filter(([, x]) => Number.isFinite(x))) };
}

/** Installs the slice onto `ctx` (ctx contract: ui/compare/history.js header). */
export function installModelLatest(ctx) {
  const { t, state, el, clear, track } = ctx;
  state.follow = readFollow(null);
  state.followMoved = new Map(); // movedKey → the version it was moved FROM on this page (the one-time notice)

  const catalog = () => (Array.isArray(state.status?.models?.[PROVIDER]) ? state.status.models[PROVIDER].filter((m) => m && typeof m === 'object') : []);
  const movedKey = (colId) => `${ctx.layoutMode()} ${colId}`; // per tab: the same column id may be pinned on the other one
  const followed = () => state.follow.cols[ctx.layoutMode()] || [];
  /** Before the first send, on the tab's own layout: the only time a version may move or be offered. */
  const open = () => !state.sessionStarted && !state.sending && !state.relayMode && !state.layoutFromEntry;
  const refused = (id) => Date.now() - (state.follow.refused[id] ?? -Infinity) < REFUSED_TTL_MS;
  const isFollowing = (col) => col.provider === PROVIDER && followed().includes(col.id);
  const persist = () => ctx.syncWrite({ [MODEL_FOLLOW_KEY]: state.follow });

  function setFollow(colId, on) {
    const rest = followed().filter((id) => id !== colId);
    state.follow.cols[ctx.layoutMode()] = on ? [...rest, colId] : rest;
    state.followMoved.delete(movedKey(colId));
  }
  /** A column's id changed (setColumnModel): a following column keeps following under its new id. */
  function followRekey(from, to) {
    if (followed().includes(from)) state.follow.cols[ctx.layoutMode()] = followed().map((id) => (id === from ? to : id));
  }
  /** The slice's part of a layout write: only columns the layout still has. */
  function followForSave() {
    state.follow.cols[ctx.layoutMode()] = followed().filter((id) => state.columnIds.includes(id));
    return { [MODEL_FOLLOW_KEY]: state.follow };
  }

  /**
   * Whether `id` belongs to another column — laid out on it, or following the same family from an
   * EARLIER place (that one takes a new version first). Two columns sending one model is a bad_request
   * at the SW, and Opus 5.5 beside Opus 5.6 is a comparison the user set up. Judged on layout ids and
   * order only, so the answer does not depend on which column renders first.
   */
  function takenByOther(col, id) {
    const at = state.columnIds.indexOf(col.id);
    return state.columnIds.some((otherId, i) => {
      if (otherId === col.id) return false;
      const { provider, model } = parseColId(otherId);
      if (provider !== PROVIDER || model == null) return false;
      return model === id || (i < at && followed().includes(otherId) && isNewerModel(id, model));
    });
  }
  /**
   * The model a following column should hold now (its own id when it is already there), or null when it does
   * not follow: the newest version neither refused nor another column's — a refused version whose predecessor
   * sits in the next column goes one further back, never out again (Codex R1).
   */
  function followTarget(col) {
    if (!open() || !isFollowing(col)) return null;
    const own = parseColId(col.id).model;
    const family = modelVersion(own)?.family;
    return family ? newestOfFamily(catalog(), family, (id) => refused(id) || takenByOther(col, id)) : null;
  }
  /** A following column was just moved: say so once, when it went UP (a withdrawn version needs no cheer). */
  function noteMoved(col, from) {
    if (!isNewerModel(col.model, from)) return;
    state.followMoved.set(movedKey(col.id), from);
    track('model_latest', { action: 'moved', col: ctx.gaCol(col) });
  }
  /** The newer version to offer a pinned column, or null. */
  function offerFor(col) {
    if (!open() || col.provider !== PROVIDER || !col.modelKnown || isFollowing(col)) return null;
    if (ctx.layoutMode() === MODE_DEBATE && state.debateSeat === col.id) return null; // our default moderator, chosen for speed
    const own = parseColId(col.id).model;
    const family = modelVersion(own)?.family;
    const latest = family ? newestOfFamily(catalog(), family, refused) : null;
    if (!latest || !isNewerModel(latest, own) || takenByOther(col, latest)) return null;
    const keep = state.follow.keep[family];
    return keep === latest || isNewerModel(keep, latest) ? null : latest;
  }
  /** The user settled on a version knowing what the list offers: quiet until the family's next one. */
  function keepVersion(model) {
    const family = modelVersion(model)?.family;
    const latest = family ? newestOfFamily(catalog(), family) : null;
    if (latest) state.follow.keep[family] = latest;
  }
  /** The service refused this column's model: a following column passes that version over next time. */
  function noteModelRefused(col) {
    if (!isFollowing(col) || col.model == null) return;
    for (const id of Object.keys(state.follow.refused)) if (!refused(id)) delete state.follow.refused[id];
    state.follow.refused[String(col.model)] = Date.now();
    persist();
  }
  /** What 「다시 보내기」 falls back to for a following column whose version was refused: the one before it, or null (= Auto). */
  function previousVersion(col) {
    if (!isFollowing(col)) return null;
    const family = modelVersion(col.model)?.family;
    if (!family) return null;
    // In a session a column may send another model than its id says: what every other column SENDS counts too.
    const sent = new Set(ctx.allColumns().filter((c) => c !== col && c.provider === PROVIDER).map((c) => c.model));
    return newestOfFamily(catalog(), family, (id) => refused(id) || sent.has(id) || !isNewerModel(col.model, id));
  }

  /** The picker's 「Opus 최신」 rows: one per family the plan can run, in the catalog's order. */
  function latestChoices(choices) {
    const families = [...new Set(catalog().map((m) => modelVersion(m.id)?.family).filter(Boolean))];
    return families.map((family) => {
      const model = newestOfFamily(catalog(), family, refused);
      const row = model && choices.find((c) => c.provider === PROVIDER && c.model === model);
      return row ? { ...row, follow: true, label: t('model_latest_row', family, claudeModelLabel(model).slice(family.length + 1)) } : null;
    }).filter(Boolean);
  }

  const button = (label, primary, onClick) => {
    const b = el('button', `cmp-btn cmp-btn-sm${primary ? ' cmp-btn-primary' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  /** The strip under a column's head: a newer version is out, or the column was just moved to it. */
  function renderLatest(col) {
    const box = col.latestBox;
    if (!box) return;
    clear(box);
    if (state.sessionStarted) state.followMoved.clear(); // seen: the conversation went on with it
    const from = open() ? state.followMoved.get(movedKey(col.id)) : undefined;
    const latest = from === undefined ? offerFor(col) : null;
    box.hidden = from === undefined && latest === null;
    if (box.hidden) return;
    const choose = (model, follow, action) => () => {
      if (!open()) return;
      if (!follow) keepVersion(model);
      if (!ctx.chooseColumn(col.id, { provider: PROVIDER, model, follow })) return;
      track('model_latest', { action, col: ctx.gaCol(col) });
      ctx.focusQuietly(col.pickerBtn);
    };
    const row = el('div', 'cmp-col-latest-actions');
    if (from !== undefined) {
      box.appendChild(el('p', 'cmp-col-latest-text', t('model_latest_moved', claudeModelLabel(from), claudeModelLabel(col.model))));
      if (catalog().some((m) => String(m.id) === from && !lockedInCatalog(catalog(), m))) row.appendChild(button(t('model_latest_undo', claudeModelLabel(from)), false, choose(from, false, 'undo')));
      row.appendChild(button(t('model_latest_ok'), false, () => { state.followMoved.delete(movedKey(col.id)); renderLatest(col); ctx.focusQuietly(col.pickerBtn); }));
    } else {
      const own = parseColId(col.id).model;
      box.appendChild(el('p', 'cmp-col-latest-text', t('model_latest_out', claudeModelLabel(latest), claudeModelLabel(own))));
      row.appendChild(button(t('model_latest_follow'), true, choose(latest, true, 'follow')));
      row.appendChild(button(t('model_latest_switch'), false, choose(latest, false, 'switch')));
      row.appendChild(button(t('model_latest_keep'), false, () => {
        keepVersion(own);
        persist();
        track('model_latest', { action: 'keep', col: ctx.gaCol(col) });
        for (const c of ctx.allColumns()) renderLatest(c);
        ctx.focusQuietly(col.pickerBtn);
      }));
    }
    box.appendChild(row);
  }

  Object.assign(ctx, {
    isFollowing, setFollow, followRekey, followForSave, followTarget, noteMoved, keepVersion, noteModelRefused, previousVersion, latestChoices, renderLatest,
    modelNoticeOpen: open, noticeButton: button, // shared with model-slow.js
    /** Whether a following column still has to move (applyLayout: same ids are then not 「nothing to do」). */
    followPending: () => ctx.allColumns().some((c) => { const to = followTarget(c); return to !== null && colIdOf(c.provider, to) !== c.id; }),
  });
}
