// ui/compare/model-picker.js — the MODEL slice of mountComparePage() (compare.js): the column
// head's two popovers (2026-09-21 user decision, split by place — the SERVICE list behind the ▾
// after the name, pre-session, replacing the column; the MODEL list behind the 「Auto ▾」 face,
// Auto + the column's own provider's catalog, re-keying a pre-session column / moving only the
// model in session), the model select and its hint, MODELS from the SW, and the `models` map /
// csv a send carries. The ONE popover element and its keydown listener stay in compare.js
// (attached to ctx); `state.pickerKind` says which list it holds. ctx contract: see ui/compare/history.js.

import { COMPARE_PROVIDERS, colIdOf, parseColId, PROVIDER_META, MODELS_CSV_AUTO, MODELS_CSV_ID_MAX, MODEL_ID_RE, MODEL_AUTO_VALUE } from './constants.js';
import { CHATGPT_EFFORT_SEPARATOR, GEMINI_MODEL_NUMBERS, GEMINI_ROLE_AUTO, GEMINI_WEB_MODELS, chatgptWorkLine, isChatgptWorkSlug, parseChatgptModelId } from '../../vendor-ai/models.js';
import { modelOptionText, lockedInCatalog, lockedSuffix } from './helpers.js';
import { MODE_DEBATE } from './debate-core.js';

/** Installs the model-picker slice onto `ctx` (ctx contract: ui/compare/history.js header). */
export function installModelPicker(ctx) {
  const { t, state, track, el, clear, dot } = ctx;
  // The column whose picker is open, by REFERENCE: a pre-session pick re-keys the column's id, so an
  // id lookup at close time would miss the opener (aria-expanded / the picking class stuck — Codex
  // integration #3). `state.pickerFor` (its id) follows a re-key too, for the toggle.
  ctx.pickerCol = null; // a `let` shared with the outside-click listener in compare.js → a ctx field
  // The button that opened the list (the column's serviceBtn or pickerBtn, by REFERENCE too): the
  // outside-click closer treats it as inside, Escape / a pick hand the focus back to it.
  ctx.pickerOpener = null;
  const SERVICE_POP_CLASS = 'is-service'; // on the popover while it holds the service list (compare.css: narrower)
  function closePicker() {
    const col = ctx.pickerCol;
    const opener = ctx.pickerOpener;
    ctx.pickerCol = null;
    ctx.pickerOpener = null;
    state.pickerFor = null;
    state.pickerKind = null;
    ctx.picker.hidden = true;
    clear(ctx.picker);
    if (ctx.picker.classList) ctx.picker.classList.remove(SERVICE_POP_CLASS);
    if (ctx.picker.parentNode !== ctx.columnsBox) ctx.columnsBox.appendChild(ctx.picker); // back to its parking place
    if (opener) opener.setAttribute('aria-expanded', 'false');
    if (col && col.node.classList) col.node.classList.remove(ctx.PICKING_CLASS);
  }
  function togglePicker(colId) {
    if (state.pickerFor === colId && state.pickerKind === 'model') { closePicker(); return; }
    openPicker(colId);
  }
  function toggleServicePicker(colId) {
    if (state.pickerFor === colId && state.pickerKind === 'service') { closePicker(); return; }
    openServicePicker(colId);
  }
  /** The service ▾ after the name: pre-session only (a thread belongs to its conversation), inert while a send is in flight. */
  function syncServiceButton(col) {
    col.serviceBtn.hidden = state.sessionStarted;
    col.serviceBtn.disabled = state.sending;
  }
  /** Shared by both lists: the popover under `col`'s head, opened by `opener`, holding `kind`. */
  function showPicker(col, opener, kind, label) {
    closePicker();
    state.pickerFor = col.id;
    state.pickerKind = kind;
    ctx.pickerCol = col;
    ctx.pickerOpener = opener;
    opener.setAttribute('aria-expanded', 'true');
    ctx.picker.setAttribute('aria-label', label);
    if (kind === 'service' && ctx.picker.classList) ctx.picker.classList.add(SERVICE_POP_CLASS);
  }
  /** After the list is filled: under the column's head, inside the page (the columns grid is the reference); focus on `first`. */
  function placePicker(col, first) {
    if (typeof col.node.appendChild === 'function') col.node.appendChild(ctx.picker);
    if (col.node.classList) col.node.classList.add(ctx.PICKING_CLASS); // the card stops clipping so the list can hang below it
    ctx.picker.hidden = false;
    // The list hangs below the head: a column on a lower grid row (a ＋-added one) opened it past the
    // fold, and nothing said the services were there until the page was scrolled (2026-09-26 user
    // feedback) — bring the whole list into view (nearest edge: no jump when it already shows).
    ctx.revealNode(ctx.picker);
    if (first) ctx.focusQuietly(first);
  }
  /**
   * The SERVICE list (2026-09-21): the three services, the column's own marked. Only the
   * (provider, model) PAIR is unique on the page — the service itself is always selectable (user
   * correction: 「Sonnet · Opus · Fable 비교」 = three Claude columns): choosing `p` lands on `p:auto`
   * when that is free, else on the FIRST catalog model of `p` not on the page yet (columnChoices
   * order; an alias of auto counts as present); only when every model of `p` is already a column
   * is the service disabled. The column is replaced in place (chooseColumn), the focus lands on
   * the fresh column's ▾.
   */
  function openServicePicker(colId) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId || state.sessionStarted) return;
    showPicker(col, col.serviceBtn, 'service', t('col_service_title'));
    const choices = ctx.columnChoices();
    let first = null;
    for (const p of COMPARE_PROVIDERS) {
      const own = choices.filter((c) => c.provider === p); // Auto first, then the catalog
      const target = own.find((c) => !c.present && !c.locked) || null; // `p:auto` when free, else the first free model the plan can run (#1831 1R #1)
      const free = target !== null;
      const current = p === col.provider;
      const opt = el('button', 'cmp-col-picker-opt');
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('data-provider', p);
      opt.setAttribute('data-choice', current ? col.id : free ? target.id : colIdOf(p, null)); // what a pick would land on
      opt.appendChild(dot(p));
      opt.appendChild(el('span', 'cmp-col-picker-text', PROVIDER_META[p].label));
      opt.setAttribute('aria-selected', current ? 'true' : 'false');
      if (current) opt.classList.add('is-current');
      opt.disabled = !free && !current; // every (p, model) is already a column
      if (!free && !current) opt.title = t('col_picker_dup');
      opt.addEventListener('click', () => {
        if (opt.disabled) return;
        if (current) { closePicker(); ctx.focusQuietly(col.serviceBtn); return; } // the same service: nothing to change
        const from = col.provider;
        if (!ctx.chooseColumn(state.pickerFor, { provider: p, model: target.model })) return;
        closePicker();
        track('provider_change', { from, to: p, model: target.model == null ? '' : String(target.model) });
        const landed = state.columns.get(target.id);
        if (landed && landed.id === target.id) ctx.focusQuietly(landed.serviceBtn);
      });
      ctx.picker.appendChild(opt);
      if (!first && !opt.disabled) first = opt;
    }
    placePicker(col, first);
  }
  /**
   * 🔴 A ChatGPT conversation has a MODE, fixed when it is created (package v0.12.0, measured live
   * 2026-09-25): a Work model sent into a Chat conversation is answered by `gpt-5-6`, a Chat model
   * into a Work one by `gpt-5.6-sol-wm` — silently. So in session a column only offers models of
   * its own mode; the other mode needs a new conversation. (The package refuses the send too; this
   * is so the user never gets as far as an error.)
   */
  const isWorkValue = (v) => v != null && v !== MODEL_AUTO_VALUE && isChatgptWorkSlug(parseChatgptModelId(String(v)).slug);
  // A Gemini id the PACKAGE retired: gone from the offered list, but its lane number deliberately
  // kept so a column saved with it still sends the number the site gave it (vendor-ai/models.js).
  // That pair — no longer offered, still numbered — is how a retirement is recorded, and the only
  // case a pre-session column may keep an id the catalog lacks (renderModelSelect, #3260).
  const GEMINI_OFFERED = new Set(GEMINI_WEB_MODELS.map((m) => String(m.id)));
  const isRetiredGeminiId = (v) => v != null && v !== MODEL_AUTO_VALUE
    && Object.prototype.hasOwnProperty.call(GEMINI_MODEL_NUMBERS, String(v)) && !GEMINI_OFFERED.has(String(v));
  /**
   * The thread's mode is what ANSWERED — not the model the column asked for (Codex ext 1R): a
   * conversation continued from a link has no known mode, and a Work conversation asked with a
   * Chat model answers with `gpt-5.6-sol-wm`. Read from the latest answer turn that recorded its
   * model, not from `col.servedModel`: that one is reset every round, so a round that failed before
   * its model arrived would forget the mode (Codex ext 2R). Turns survive rounds and restores.
   * Before any answer, the column's own model is all there is.
   */
  function threadIsWork(col) {
    const answered = threadModelId(col);
    return isWorkValue(answered != null ? answered : col.model);
  }
  /** The model that answered the thread last (the latest answer turn that recorded one), or null. */
  function threadModelId(col) {
    for (let i = col.turns.length - 1; i >= 0; i--) {
      const turn = col.turns[i];
      if (turn.role === 'assistant' && turn.model && turn.model.id != null) return String(turn.model.id);
    }
    return null;
  }
  function crossesMode(col, value) {
    return state.sessionStarted && col.provider === 'chatgpt' && isWorkValue(value) !== threadIsWork(col);
  }
  /**
   * 🔴 Put the column's model back in its thread's mode once the thread says which it is (1.35.0
   * batch review — #1661 × #1673): a conversation continued from a link can turn out to be Work
   * only when its answer arrives (asked with Pro, answered by `gpt-5.6-sol-wm`), and a restored one
   * only once its turns are back. The picker gate stops a new pick; this moves the pick the column
   * ALREADY holds, which would otherwise go out with the next follow-up.
   */
  function reconcileMode(col) {
    if (col && crossesMode(col, col.model == null ? MODEL_AUTO_VALUE : String(col.model))) renderModelSelect(col);
  }
  /** In-session pick = the model select's own change (the select is the state; the picker its face). */
  function pickSessionModel(colId, value) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId || !state.sessionStarted || col.modelSelect.disabled) return;
    if (![...col.modelSelect.querySelectorAll('option')].some((o) => o.value === value)) return;
    if (col.modelSelect.value === value) return;
    col.modelSelect.value = value;
    applyModelPick(col);
  }
  /** The user's own model pick on this page — from the select's change or the in-session picker. */
  function applyModelPick(col) {
    // Every in-session pick lands here (the popover and the select's own change): a pick across the
    // conversation's mode is put back, never applied.
    if (crossesMode(col, col.modelSelect.value)) {
      col.modelSelect.value = col.model == null ? MODEL_AUTO_VALUE : String(col.model);
      return;
    }
    col.modelTouched = true; // renderModelSelect keeps it over the stored seed
    if (!state.sessionStarted) ctx.setFollow(col.id, false); // a version was named: pinned (#4752)
    setColumnModel(col, col.modelSelect.value === MODEL_AUTO_VALUE ? null : col.modelSelect.value);
    renderPickerLabel(col); // in-session: the id stays, the face follows the model
    if (state.sessionStarted) ctx.renderFollowupTargets(); // the routing box label = colLabel(col), which names the model
    col.autoRetried = false; ctx.renderColumnActions(col); // a new choice may be offered the Auto retry again (C3)
    track('model_change', { provider: col.provider, col: gaCol(col), model: col.model == null ? '' : String(col.model) });
  }
  /**
   * In-session face (cmp-columns §0): the column's own provider only, its catalog models as the
   * hidden model select lists them; a pick goes THROUGH the select's change handler (one path for
   * modelTouched / the Auto retry reset / GA), so the colId stays and only `model` moves.
   */
  function sessionChoices(col) {
    return [...col.modelSelect.querySelectorAll('option')].map((o) => ({ id: col.id, provider: col.provider, model: o.value === MODEL_AUTO_VALUE ? null : o.value, value: o.value, label: o.textContent, present: false, locked: o.disabled }));
  }
  /**
   * The MODEL list: THIS column's provider only, in both phases (2026-09-21 — another service is
   * the service picker's job, so no vendor title above the single list). Pre-session the choices
   * are columnChoices() cut to the provider (`present` marks a (provider, model) the page already
   * shows; a pick re-keys through chooseColumn); in session the select's own options (a pick
   * moves only the model, pickSessionModel).
   */
  function openPicker(colId) {
    const col = state.columns.get(colId);
    if (!col || col.id !== colId || (state.sessionStarted && !col.modelKnown)) return;
    showPicker(col, col.pickerBtn, 'model', t('col_picker_title'));
    const inSession = state.sessionStarted;
    const choices = (inSession ? sessionChoices(col) : ctx.columnChoices()).filter((x) => x.provider === col.provider);
    // 「Opus 최신」 rows after Auto (#4752): before the session only — a conversation keeps its version.
    const following = !inSession && ctx.isFollowing(col);
    if (!inSession && col.provider === 'claude') choices.splice(1, 0, ...ctx.latestChoices(choices));
    let first = null;
    for (const c of choices) {
      const opt = el('button', `cmp-col-picker-opt${c.follow ? ' is-latest' : ''}`, c.label + (ctx.slowNow(c.provider, c.model) ? t('model_slow_suffix') : ''));
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('data-choice', c.follow ? `latest:${c.id}` : c.id);
      const own = inSession ? c.value === col.modelSelect.value : c.id === col.id;
      const current = own && (inSession || !!c.follow === following);
      opt.setAttribute('aria-selected', current ? 'true' : 'false');
      const otherMode = inSession && crossesMode(col, c.value);
      const locked = !current && c.locked === true; // the plan cannot run it (#1831) — shown, not pickable
      opt.disabled = (c.present && !own) || otherMode || locked; // a combo the page already shows / the other mode / the plan
      if (c.present && !own) opt.title = t('col_picker_dup');
      else if (otherMode) opt.title = t('col_picker_other_mode');
      else if (locked) opt.title = t('model_plan_locked');
      opt.addEventListener('click', () => {
        if (opt.disabled) return;
        const picked = inSession ? (pickSessionModel(state.pickerFor, c.value), true) : ctx.chooseColumn(state.pickerFor, c);
        if (!picked) return;
        closePicker();
        // Focus returns to the model face of the column now carrying the choice (the same column, re-keyed pre-session).
        const landed = state.columns.get(c.id);
        if (landed && landed.id === c.id) ctx.focusQuietly(landed.pickerBtn);
      });
      ctx.picker.appendChild(opt);
      if (!first && !opt.disabled) first = opt;
    }
    placePicker(col, first);
  }
  /** The picker button's face: dot-less (the head has the dot) — the model label, or 「Auto」. */
  function renderPickerLabel(col) {
    const caret = col.pickerBtn.querySelector('.cmp-col-picker-caret');
    clear(col.pickerBtn);
    col.pickerBtn.appendChild(el('span', 'cmp-col-picker-text', (ctx.modelDisplayOf(col.provider, col.model) || t('col_picker_auto')) + (!state.sessionStarted && ctx.isFollowing(col) ? t('model_latest_suffix') : '')));
    if (caret) col.pickerBtn.appendChild(caret); else col.pickerBtn.appendChild(el('span', 'cmp-col-picker-caret', '▾'));
  }
  /**
   * A column's model changes. Before the session the column IS its (provider, model) — the id
   * follows (re-keyed in the map, the DOM attribute; the routing set is empty then); once the
   * session started the id is fixed (the SW keys its client by it) and only the model the next
   * send carries changes — as the model select always worked.
   */
  function setColumnModel(col, model) {
    col.model = model == null ? null : String(model);
    if (state.sessionStarted) return;
    const next = colIdOf(col.provider, col.model);
    if (next === col.id) return;
    if (state.columns.has(next) && state.columns.get(next) !== col) return; // a duplicate: the id stays — the picker refuses this before it gets here
    state.columns.delete(col.id);
    state.columnIds = state.columnIds.map((id) => (id === col.id ? next : id));
    ctx.followRekey(col.id, next);
    if (state.pickerFor === col.id) state.pickerFor = next; // the open picker follows its column
    // The debate's moderator follows its column's new id (§18.9 ①): the default seat, and a chosen AI moderator.
    if (state.debateSeat === col.id) state.debateSeat = next;
    // On the debate tab only: the cross-check's column of the same id is another layout's (#4752 Codex R1).
    if (ctx.layoutMode() === MODE_DEBATE && state.debatePrefs && state.debatePrefs.modCol === col.id) { state.debatePrefs.modCol = next; if (ctx.saveDebatePrefs) ctx.saveDebatePrefs(); }
    col.id = next;
    col.node.setAttribute('data-col', next);
    state.columns.set(next, col);
    renderPickerLabel(col);
    ctx.saveLayout();
  }
  /**
   * Model catalog for a column (addendum): options from status.models[provider]; the selected value
   * is the user's choice this page load, else status.selectedModels[provider], else the catalog's
   * default entry, else the first. No / empty catalog → the pill is hidden and no `models` entry is
   * sent for that provider (the SW uses the provider's default).
   */
  function renderModelSelect(col) {
    const st = state.status || {};
    const list = st.models && Array.isArray(st.models[col.provider]) ? st.models[col.provider].filter((m) => m && typeof m === 'object') : [];
    const sel = col.modelSelect;
    if (!list.length) {
      col.modelWrap.hidden = true;
      clear(sel);
      col.modelKnown = false;
      return;
    }
    const toValue = (id) => (id == null ? MODEL_AUTO_VALUE : String(id));
    const known = new Set(list.map((m) => toValue(m.id)));
    // 🔴 A model the plan cannot run (#1831) is listed but never RESOLVED to — not from a stored seed,
    // a layout column, a previous pick, or as the fallback: resolving to it spends a send on a refusal.
    // `known` stays the full list (it only maps old ids forward in `carry`).
    // A catalog where NOTHING is runnable locks nothing (1R follow-up): falling back to a locked row
    // would send it anyway, and a list the gate emptied is not one we can improve on.
    const isLocked = (m) => lockedInCatalog(list, m);
    const usable = list.filter((m) => !isLocked(m));
    const selectable = new Set(usable.map((m) => toValue(m.id)));
    // 🔴 In session the thread's own model is KEPT even when a later catalog locks it (1R #2): a
    // silent switch to Auto mid-conversation changes who answers without telling anyone. Sending it
    // fails with the plan_tier copy and the 「Auto로 바꿔 다시 보내기」 action — an informed switch.
    const resolvable = (v) => (state.sessionStarted ? known.has(v) : selectable.has(v));
    // 🔴 A model id from before the catalog carried power stops (package v0.11.0): a stored
    // `gpt-5-6-thinking` is no row any more — its rows are `gpt-5-6-thinking__standard` / `__extended`
    // / `__max`. Without this the user's Thinking choice fell back to the default (Instant),
    // silently. It is carried to the FIRST row of the same model, which in the site's slider order
    // is its lowest stop (Medium) — what the plain slug always sent (no effort = the site's default).
    const carry = (id, owner = col) => {
      if (id == null || known.has(toValue(id))) return id;
      const prefix = `${String(id)}${CHATGPT_EFFORT_SEPARATOR}`;
      const row = list.find((m) => m.id != null && String(m.id).startsWith(prefix));
      return row ? row.id : carryWorkLine(id, owner);
    };
    // 🔴 BEFORE the session a saved Work model the list no longer carries goes to the listed row of
    // its LINE (vendor-ai v0.34.1 `chatgptWorkLine`, 2026-10-02): `gpt-6-sol-wm` → `gpt-6.1-sol-wm`.
    // Without it the column fell to the catalog default — Chat Auto — silently leaving Work mode.
    // Not carried: a line with no listed row (`gpt-5.6-terra-wm`), a nameless one (`gpt-5.5-wm` →
    // null — two nulls must not match), a row a column is LAID OUT on, or a row an EARLIER column of
    // the same line carries to (two columns sending one model is a bad_request at the SW). Decided
    // on the layout ids and their order only — never on a sibling's resolved `model`, which the
    // render order moves (Codex work-carry U2 1R: two old Sol columns, one went Chat Auto). A column
    // that is not carried keeps its own saved Work model (see `kept` below). In session the thread's
    // own model is kept instead, never carried.
    function carryWorkLine(id, owner) {
      if (state.sessionStarted || owner.provider !== 'chatgpt') return id;
      const line = chatgptWorkLine(String(id));
      if (!line) return id;
      const row = usable.find((m) => m.id != null && chatgptWorkLine(String(m.id)) === line);
      if (!row) return id;
      const target = String(row.id);
      const at = (c) => state.columnIds.indexOf(c.id);
      for (const other of state.columns.values()) {
        if (other === owner || other.provider !== owner.provider) continue;
        const om = parseColId(other.id).model;
        if (om == null) continue;
        if (String(om) === target) return id;
        if (at(other) < at(owner) && !known.has(toValue(om)) && chatgptWorkLine(String(om)) === line) return id;
      }
      return row.id;
    }
    // The stored per-provider choice (`compareModels`, written by the SW from the FIRST column of the
    // provider on each send) seeds the provider's FIRST column only (a later column was added with
    // its own model). The LAYOUT is authoritative (Codex integration #2): when the page already has an
    // explicit column for that provider+model, seeding the `auto` column with it would send the same
    // request twice (bad_request at the SW) — the seed is skipped and the column stays Auto.
    let stored = st.selectedModels && Object.hasOwn(st.selectedModels, col.provider) && ctx.firstColumnOf(col.provider) === col ? carry(st.selectedModels[col.provider]) : undefined;
    // 🔴 Compared AFTER carry on both sides (Codex ext 1R): a layout restored from before the stops
    // holds `chatgpt:gpt-5-6-thinking` while the seed is now `…__standard` — looked up by the new id
    // the explicit column was missed and both columns sent the same model.
    if (stored != null) {
      for (const other of state.columns.values()) {
        if (other === col || other.provider !== col.provider) continue;
        const om = parseColId(other.id).model;
        // A following sibling is about to hold its family's newest version (#4752) — not what its id still says.
        if (om != null && String(ctx.followTarget(other) ?? carry(om, other)) === String(stored)) { stored = undefined; break; }
      }
    }
    const fallback = usable.find((m) => m.default) || usable[0] || list[0];
    let value;
    // The column's own model: the user's pick on this page, or the model it was created with (a
    // non-auto colId); an `auto` column with nothing picked yet follows the stored seed / the default.
    // Pre-session that derived value is RE-DERIVED on every render (Codex 2R): a lone seeded auto
    // column keeps the seed, but once the user adds the same provider+model as an explicit column
    // the seed collides (skipped above) and the auto column goes back to Auto — one request each.
    // In-session the derived model is fixed (a later seed change must not move a live thread) —
    // INCLUDING a null one (Codex 3R): an auto column that started its thread on Auto (no seed at
    // the time) stays Auto when another compare tab later writes a seed for the provider.
    const explicit = parseColId(col.id).model != null;
    const target = ctx.followTarget(col); // #4752: a following column's version, before the session only
    const current = target !== null ? target : col.modelTouched || state.sessionStarted || (explicit && col.model != null) ? carry(col.model) : undefined;
    if (current !== undefined && resolvable(toValue(current))) value = toValue(current);
    // An intentional Auto (null — the user's pick, or 「Auto로 바꿔 다시 보내기」) on a catalog that has no
    // Auto entry reconciles to the catalog's DEFAULT, never back to the stored model that was just
    // rejected (Codex batch-1 #1).
    else if (current === null) value = toValue(fallback.id);
    else {
      value = stored !== undefined && selectable.has(toValue(stored)) ? toValue(stored) : toValue(fallback.id);
      // 🔴 A column whose OWN model the plan now locks (a layout saved on a paid plan, #1831) must not
      // land on what another column of the provider already sends (1.40.0 batch review): a
      // `claude:auto` debater + a `claude:claude-opus-5-5` moderator on Free both went out as Auto —
      // two "different" participants answering as one model, the usage spent twice. Checked on the
      // FINAL value, after the seed (2R: with the locked column first, a null seed made it Auto
      // before any check ran). It takes the first runnable row no sibling holds; when every row is
      // taken it keeps the value it had.
      // The same for a Claude column whose model left the list altogether (#4355 1R: one found on claude.ai's menu
      // and withdrawn there later) — it became Auto beside an Auto column.
      if (current != null && (known.has(toValue(current)) || col.provider === 'claude')) {
        const taken = new Set();
        for (const other of state.columns.values()) {
          if (other !== col && other.provider === col.provider) taken.add(toValue(other.model == null ? null : carry(other.model, other)));
        }
        const open = taken.has(value) ? usable.find((m) => !taken.has(toValue(m.id))) : null;
        if (open) value = toValue(open.id);
      }
    }
    // 🔴 In session a ChatGPT thread keeps its mode even when the list no longer has its model (a
    // restore on the static list, a MODELS refresh — Codex ext 1R): falling back across the mode
    // would send a Chat model into a Work conversation, answered silently by the Work equivalent.
    // A same-mode row is taken if there is one; else the thread's own model is kept as an option.
    // 🔴 …and when the list has no row of that mode at all (the static list — the site's catalog did
    // not load), the column keeps a model OF the thread's mode: its own pick if it is one, else the
    // model that answered the thread (1.35.0 batch review residual — a Chat pick restored onto a
    // linked Work conversation went out as `gpt-5-5`). An Auto column is held to it too.
    let kept = null;
    if (crossesMode(col, value)) {
      const same = usable.find((m) => !crossesMode(col, toValue(m.id)));
      if (same) value = toValue(same.id);
      else {
        const keep = [current == null ? null : toValue(current), threadModelId(col)].find((v) => v != null && !crossesMode(col, v));
        if (keep != null) { kept = keep; value = keep; }
      }
    }
    // 🔴 In session a Gemini thread keeps its own model when a refreshed list no longer names it
    // (#1929, Codex ext 1R): the static list is swapped for the account's picker after the first
    // send, and an id the account's menu lacks would otherwise fall to Auto — the follow-up answered
    // by another model with nobody told. The id is kept as an option; gemini.google.com substitutes
    // it server-side as it did for the first turn, and the served model is reported per turn.
    // 🔴 A ChatGPT column likewise keeps its own unlisted model of the thread's mode (2026-10-02,
    // vendor-ai v0.33.0): the list now carries only the newest Work generation (`gpt-6.1-sol-wm`)
    // while the site still serves `gpt-6-luna-wm`, and a Luna thread's follow-up went to the seed or
    // the list's first Work row — another model answering, nobody told (order- and seed-dependent,
    // Codex work-carry 1R). Checked AFTER the mode branch, which only runs when the value crossed.
    // A Claude thread too (#4355): a model found on claude.ai's own menu may be missing from this browser's list
    // (a conversation synced from another device, no claude.ai tab yet). claude.ai refuses an id it withdrew
    // out loud (`model_unavailable`), so keeping it never hides who answered.
    const ownMode = (v) => col.provider !== 'chatgpt' || !crossesMode(col, v);
    if (kept == null && state.sessionStarted && current != null && !known.has(toValue(current)) && ownMode(toValue(current))) {
      kept = toValue(current);
      value = kept;
    }
    // 🔴 BEFORE the session a column's own saved Work model that could not be carried (no listed row
    // of its line, or the row went to another column — carryWorkLine) is kept as an option rather
    // than falling to the catalog default, a Chat model (Codex work-carry U2 1R). The site still
    // serves the slugs it lists in `models[]`; one it dropped fails visibly on the send. The same for
    // an `auto` column's stored SEED (batch review #1: a `gpt-5.6-terra-wm` seed went out as `gpt-5-6`).
    const savedWork = current != null ? toValue(current) : current === undefined && stored != null ? toValue(stored) : null;
    if (kept == null && !state.sessionStarted && col.provider === 'chatgpt' && savedWork != null && !known.has(savedWork) && isWorkValue(savedWork)) {
      kept = savedWork;
      value = kept;
    }
    // 🔴 BEFORE the session a GEMINI column keeps its own saved id the menu no longer carries, the
    // same way (claude-tuner #3260). Falling to the catalog default means Auto, and the sibling-collision
    // guard above does NOT catch that: its gate is `known.has(toValue(current))`, which a retired id
    // fails by definition. So a saved 「4 Hydrogen Thinking」 column beside a `gemini:auto` column sent
    // ONE request twice — two debate seats answering as one model, the usage spent twice, which is the
    // exact harm the collision guard was written for (1.40.0 batch review). Keeping the id also keeps
    // the column's ID and the model it SENDS in agreement, so the pre-session list still marks that
    // choice taken (the mismatch is what let `carryWorkLine` hand out a duplicate before).
    // Only an id MEASURED into GEMINI_MODEL_NUMBERS is kept: gemini.google.com answers a retired id by
    // substituting a model server-side instead of failing (D1 `compare_events` 11-29~12-06 — every send
    // with `e051ce1aa80aa576` was answered, none of them by it), and the request carries that id's lane
    // number, which the default (3 = pro) would misstate. An id nothing measured still falls to Auto.
    // The model Google then serves MAY coincide with what Auto picks — that is its call, not ours, and
    // every turn reports the model that actually answered.
    // 🔴 RETIRED, not merely absent from THIS account's picker. Pre-session the account's own
    // picker is authoritative (#1929): a model it lacks while the package still OFFERS it must resolve
    // to a row the account can actually run — keeping it would send this account a model it cannot
    // select. So the keep applies only to an id the PACKAGE dropped. 4 Neon missing from one account's
    // picker is the first case; `e051ce1aa80aa576` is the second.
    // 🔴 The column's OWN saved model only — never the provider's stored SEED. ChatGPT keeps a Work
    // seed because losing it would leave Work MODE (a correctness need, batch review #1); Gemini has no
    // mode, so Auto is a safe resolution for an `auto` column, and keeping the seed would quietly turn
    // 「let Gemini pick」 into one retired lane on a stale SW record — with the column still keyed `auto`.
    // It buys nothing here either: a seed that collides with a sibling's laid-out model is already skipped.
    const ownGemini = current != null ? toValue(current) : null;
    if (kept == null && !state.sessionStarted && col.provider === 'gemini' && ownGemini != null
      && !known.has(ownGemini) && isRetiredGeminiId(ownGemini)) {
      kept = ownGemini;
      value = kept;
    }
    clear(sel);
    for (const m of list) {
      // 🔴 gemini.google.com's own 「Auto mode」 row (vendor-ai v0.52.1 `role: 'auto'`) reads as a second
      // Auto beside ours (「Auto · 자동 모드」, on a free account the whole menu), so it is DRAWN only in a
      // column that already sends it — a layout or seed saved while the menu offered it. It stays in
      // `list` / `known`: with the row gone from the catalog that column fell back to Auto beside an
      // Auto sibling, one request sent twice (#2992 Codex 1R).
      if (col.provider === 'gemini' && m.id != null && m.role === GEMINI_ROLE_AUTO && toValue(m.id) !== value) continue;
      const o = el('option', null, modelOptionText(m, t) + (isLocked(m) ? lockedSuffix(m, t) : ''));
      // The site's own one-liner, where it gives one (v0.10.2): 「리서치급 추론 능력」,
      // 「10월 14일 지원 종료」. 🔴 On the TITLE, not in the option text — it is written in the
      // SITE's language, which is usually but not always the reader's, and a mixed-language row
      // reads as broken. The visible line stays ours; this is the detail behind it.
      if (typeof m.explainer === 'string' && m.explainer) o.title = m.explainer;
      if (isLocked(m)) { o.disabled = true; o.title = t('model_plan_locked'); }
      o.value = toValue(m.id);
      o.setAttribute('value', toValue(m.id));
      if (o.value === value) o.setAttribute('selected', 'selected');
      sel.appendChild(o);
    }
    if (kept != null && !known.has(kept)) {
      // A kept id the menu no longer carries is NAMED (modelDisplayOf), never shown as the raw id:
      // a Gemini id reads as a hex hash (`e051ce1aa80aa576`), and the picker list takes an option's
      // own text (catalogOf below), so the echo would surface on the menu too (claude-tuner #3109).
      const o = el('option', null, ctx.modelDisplayOf(col.provider, kept));
      o.value = kept;
      o.setAttribute('value', kept);
      o.setAttribute('selected', 'selected');
      sel.appendChild(o);
    }
    sel.value = value;
    col.modelKnown = true;
    // The resolved model rides the wire for this column; the column's ID follows it only when the
    // user picked it on THIS page (modelTouched) — a stored seed or the catalog default leaves an
    // `auto` column `auto` (the id says what the user chose in the layout, `model` what is sent).
    // 🔴 A layout column CARRIED to its line's listed row (carryWorkLine) is re-keyed to that row
    // (batch review #2): left under its old id (`chatgpt:gpt-6-sol-wm` sending `gpt-6.1-sol-wm`), the
    // pre-session list — which marks a choice present by column id — offered 6.1 Sol again, and two
    // columns sent one model. The saved layout follows (the old row is gone from the list anyway).
    const laid = parseColId(col.id).model;
    const carriedLayout = !state.sessionStarted && !col.modelTouched && laid != null && !known.has(toValue(laid)) && value !== toValue(laid) && value === toValue(carry(laid));
    const moved = target !== null && laid !== target && value === target;
    if (col.modelTouched || carriedLayout || moved) setColumnModel(col, value === MODEL_AUTO_VALUE ? null : value);
    else col.model = value === MODEL_AUTO_VALUE ? null : value;
    if (moved) ctx.noteMoved(col, laid);
    renderPickerLabel(col);
    col.modelWrap.hidden = false;
  }

  /** The hint under a pill: only while its list is still pending at the SW AND a send is in flight. */
  function syncModelHint(col) {
    const pending = Array.isArray(state.status?.modelsPending) && state.status.modelsPending.includes(col.provider);
    col.modelHint.hidden = !(pending && state.sending && !col.modelWrap.hidden);
  }

  /**
   * MODELS (#1452 refresh): the SW re-listed some providers' pickers now that their tabs exist.
   * Replace those catalogs (and the source/pending bookkeeping) and repopulate each affected
   * select — renderModelSelect keeps the current choice when the new list still has it, else the
   * stored one, else the catalog default. Never while a column's pill would change under a locked
   * send: the select is disabled while sending, and only its options move.
   */
  function applyModels(msg) {
    if (!state.status || !msg.models || typeof msg.models !== 'object') return;
    const st = state.status;
    st.models = { ...(st.models || {}) };
    st.modelsSource = { ...(st.modelsSource || {}) };
    for (const [provider, list] of Object.entries(msg.models)) {
      if (!COMPARE_PROVIDERS.includes(provider) || !ctx.firstColumnOf(provider) || !Array.isArray(list)) continue;
      st.models[provider] = list;
      if (msg.modelsSource && typeof msg.modelsSource[provider] === 'string') st.modelsSource[provider] = msg.modelsSource[provider];
      for (const col of ctx.allColumns()) if (col.provider === provider) renderModelSelect(col);
    }
    if (Array.isArray(msg.modelsPending)) {
      // The message speaks for the providers it re-listed; others keep their state.
      const listed = new Set(Object.keys(msg.models));
      st.modelsPending = [...(st.modelsPending || []).filter((p) => !listed.has(p)), ...msg.modelsPending.filter((p) => typeof p === 'string')];
    }
    for (const col of state.columns.values()) syncModelHint(col);
  }

  /** The built picker exposes an Auto (`id:null` → MODEL_AUTO_VALUE) option — read from the <select>, not from a provider list. */
  function hasAutoOption(col) {
    for (const o of col.modelSelect.querySelectorAll('option')) if (o.getAttribute('value') === MODEL_AUTO_VALUE) return true;
    return false;
  }
  /** `models` map for a send (colId → model id | null = Auto): every target whose pill is shown. */
  function modelsFor(targets) {
    const out = {};
    for (const id of targets) {
      const col = state.columns.get(id);
      if (col && !col.modelWrap.hidden && col.modelKnown) out[id] = col.model;
    }
    return out;
  }
  /** The wire's `columns` (cmp-columns contract §1): `{id, provider, model}` per target, in target order. */
  function columnsFor(targets) {
    return targets.map((id) => state.columns.get(id)).filter(Boolean).map((c) => ({ id: c.id, provider: c.provider, model: c.model }));
  }
  /**
   * Analytics `send.models`: 'claude:auto,gemini:<id>' from what goes on the wire (a target
   * without a choice = auto). Each raw id must pass MODEL_ID_RE first (an invalid one drops the
   * whole pair); a valid id is then cut to MODELS_CSV_ID_MAX chars.
   */
  function modelsCsv(targets, models) {
    const parts = [];
    for (const colId of targets) {
      const col = state.columns.get(colId);
      const p = col ? col.provider : colId;
      if (models[colId] == null) { parts.push(`${p}:${MODELS_CSV_AUTO}`); continue; }
      const id = String(models[colId]);
      if (MODEL_ID_RE.test(id)) parts.push(`${p}:${id.slice(0, MODELS_CSV_ID_MAX)}`);
    }
    return parts.join(',');
  }
  /** A column's id for analytics: the model part only when it is a model id (MODEL_ID_RE) — anything else reads as the provider's auto column. */
  const gaCol = (col) => (col.model == null || MODEL_ID_RE.test(String(col.model)) ? col.id : colIdOf(col.provider, null));
  /** The served model's id for analytics (`column_done.model`): the id only, and only when it is one. */
  function servedModelId(col) {
    const id = col.servedModel && col.servedModel.id != null ? String(col.servedModel.id) : '';
    return MODEL_ID_RE.test(id) ? id : '';
  }
  // Everything another file reaches (compare.js destructures the names it calls bare).
  Object.assign(ctx, {
    closePicker, togglePicker, toggleServicePicker, syncServiceButton, openServicePicker, pickSessionModel, applyModelPick, sessionChoices, openPicker, renderPickerLabel, setColumnModel,
    renderModelSelect, syncModelHint, applyModels, hasAutoOption, modelsFor, columnsFor, modelsCsv, gaCol,
    servedModelId, reconcileMode,
  });
}
