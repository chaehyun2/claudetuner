// ui/prompt-picker.js — the in-page prompt picker (#2038, docs/plans/prompt-inpage.md S1).
// Classic content script (no imports), loaded before the strip that uses it — like ui/cmp-msg-rows.js.
// The strip (input-usage.js on claude.ai; chatgpt-input.js / gemini-input.js in S2) supplies the
// site-specific parts through create(opts); everything else — the popover, the server calls via the
// background proxy (bg/prompts.js), inserting into the composer — lives here once.
//
// create(opts) → { button(cls), starButton(cls, getEl), open(src), close(), destroy(), enabled(), saveText(text, src) → Promise<boolean> }
//   opts.document, opts.chrome — the page's globals (passed in, like cmp-msg-rows.js)
//   opts.site                  — 'claude' | 'chatgpt' | 'gemini' (create's `source`, GA `site`)
//   opts.getEditor()           — the composer's contenteditable, or null
//   opts.anchor()              — the element the popover sits above (the strip host), or null
//   opts.strip()               — optional: the usage strip right under the anchor; opening below starts under it
//   opts.lang()                — 'ko' | 'en'
//   opts.isDark()              — the site's theme
//   opts.onEnabledChange()     — optional: the options page switched the picker on/off (promptButtonEnabled) —
//                                the strip re-renders (mountPromptButton asks enabled()) and re-syncs its rows
//
// 🔴 Data is only ever written with textContent (titles and bodies are user / admin text).
// 🔴 Insertion is `execCommand('insertText')` — the one method S0 measured working on all three
// composers (ProseMirror ×2, Quill); a synthetic paste does nothing on Gemini. When the text did not
// land, the body goes to the clipboard and the user is told to paste.
(() => {
  'use strict';
  const HOST_ID = 'ct-prompt-picker-host';
  const MSG = 'ct_prompts';
  const OPEN_MSG = 'ct_prompts_open';      // background → tab, from the keyboard shortcut
  const INSERT_MSG = 'ct_prompts_insert';  // background → the tab it opened for our prompt pages (bg/prompts.js PROMPT_INSERT_MSG)
  const WEB_INSERT_TRIES = 3;              // the composer can exist a moment before it takes input
  const WEB_RECHECK_MS = 1500;             // the site swapping in a new composer after load drops what we typed — put it back once
  const SHORTCUT_LABEL = { mac: '⌥⇧P', other: 'Alt+Shift+P' };   // manifest `commands` suggested_key
  const TITLE_MAX = 60;                    // auto title from the first line (server cap is 120)
  const STALE_MS = 60 * 1000;              // reopening within this reuses the lists (and refreshes after)
  const TOAST_MS = 3500;
  const INSERT_PROBE_CHARS = 24;           // how much of the body must show up to count as inserted
  // Typed after a prompt that went into an EMPTY composer: a separator line and the caret on a fresh line below it,
  // so what the user adds next (the text the prompt works on) starts apart from the instruction (2026-10-27 user ask).
  const INSERT_TAIL = '\n\n---\n\n';
  const POPOVER_GAP = 8;
  const POPOVER_MIN_W = 320;
  const POPOVER_MAX_W = 560;
  const POPOVER_MAX_H = 480;               // also capped by the room actually left on screen (position())
  const VIEWPORT_MARGIN = 8;
  // 내 프롬프트 with fewer than FILL_UNDER saved: popular 추천 rows are laid under them (up to FILL_COUNT),
  // so a new user's picker is not an empty box (2026-10-25 user decision — over 「open on 추천」).
  const FILL_UNDER = 5;
  const FILL_COUNT = 5;
  // Sorting (2026-12-08 user ask). Per tab, because the lists carry different facts: 추천 arrives with the server's
  // use and like counts, 내 프롬프트 / 팀 only with when they were last edited. `popular` (추천) and `saved` (내 것·팀)
  // ARE the server's ORDER BY, so they sort by nothing and keep what arrived — no second copy of that rule here.
  const SORT_KEYS = { mine: ['used', 'saved', 'title'], store: ['popular', 'new', 'title'], team: ['saved', 'title'] };
  const SORT_DEFAULT = { mine: 'used', store: 'popular', team: 'saved' };
  const SORT_MIN_ROWS = 2;                  // one row cannot be re-ordered: no control over it
  // 「최근 쓴 순」 can only live in this browser: the server records the DAY a 추천 row was taken (store_prompt_uses)
  // and nothing at all for 내 프롬프트. 🔴 The chosen sort and that use log are **owned by the background**
  // (bg/prompts.js prefsOp, serialized) — see loadPrefs.
  const NEW_DAYS = 14;                      // 추천 rows newer than this carry 「NEW」 — what 최신순 is there to find
  const INTRO_DELAY_MS = 1500;             // after the chip appears (and between visibility checks)
  const INTRO_WAIT_TRIES = 20;
  const INTRO_SHOW_MS = 12000;
  const INTRO_TRACK_MS = 250;              // the ring follows the chip (layout shifts, resizes)
  const INTRO_RING_PAD = 3;
  const INTRO_GAP = 10;
  const INTRO_BY = 'by Claude Tuner';      // product name — not translated
  const UNDO_MS = 6000;                    // a deleted row offers 「되돌리기」 this long
  const TRASH_PATHS = ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'];
  const KEEP_PATHS = ['M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z'];   // bookmark
  const USERS_PATHS = ['M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2', 'M9 3a4 4 0 1 0 0 8a4 4 0 1 0 0-8', 'M23 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'];
  const LOGIN_CODES = ['ext_token_required', 'login_proof_required', 'scope_insufficient', 'Unauthorized'];

  const I18N = {
    ko: {
      title: '프롬프트', tab_mine: '내 프롬프트', tab_store: '추천', search: '검색',
      sort_label: '정렬', sort_used: '최근 쓴 순', sort_saved: '최근 저장순', sort_title: '이름순',
      sort_popular: '인기순', sort_new: '최신순', badge_new: 'NEW',
      loading: '불러오는 중…', load_failed: '불러오지 못했어요. 잠시 후 다시 열어 주세요.',
      mine_empty: '아직 저장한 프롬프트가 없어요. 보낸 메시지 아래 책갈피나 아래 「지금 입력 저장」으로 모아 보세요.',
      store_empty: '아직 추천 프롬프트가 없어요.', no_match: '검색 결과가 없어요.',
      mine_empty_short: '아직 저장한 프롬프트가 없어요 · 보낸 메시지 아래 책갈피로 저장', fill_head: '인기 프롬프트',
      intro_title: '새 기능 · 프롬프트', intro_body: '자주 쓰는 프롬프트를 저장해 두면 Claude·ChatGPT·Gemini 어디서든 바로 꺼내 쓸 수 있어요.',
      news_title: '새 프롬프트 {n}개', news_body: '추천에 새 프롬프트가 올라왔어요. 눌러서 최신순으로 바로 보세요.',
      news_skills_title: '새 팀 스킬 {n}개', news_skills_body: '팀에 새 스킬이 올라왔어요. 눌러서 바로 확인해 보세요.',
      hint_keys: '↑↓ 이동 · Enter 넣기', del: '삭제', deleted: '삭제했어요', undo: '되돌리기', delete_failed: '삭제하지 못했어요', users_short: '{n}명',
      login_text: 'Claude Tuner에 로그인하면 프롬프트를 저장하고 Claude·ChatGPT·Gemini 어디서든 꺼내 쓸 수 있어요.',
      login_btn: '로그인하기', inactive: '이 계정은 삭제 처리됐어요. 대시보드에 다시 로그인하면 복구돼요.',
      save_current: '+ 지금 입력 저장', open_page: '전체 보기 ↗', team_skills: '팀 스킬 ↗', close: '닫기',
      users: '{n}명 사용', like: '좋아요',
      saved: '저장했어요 · {key}로 어디서든 꺼내 쓰기', dup: '이미 저장돼 있어요', empty_input: '입력창이 비어 있어요',
      limit: '저장 가능한 개수({n}개)를 다 썼어요', save_failed: '저장하지 못했어요', save_login: '저장하려면 Claude Tuner 로그인이 필요해요',
      inserted_fallback: '입력창에 넣지 못해 복사했어요. 붙여넣기(⌘V) 해 주세요.', copy_failed: '넣지 못했어요. 「전체 보기」에서 복사해 주세요.',
      star_tip: '이 메시지를 프롬프트로 저장', star_done: '저장됨',
      saved_inline: '✓ 저장했어요', dup_inline: '✓ 이미 저장돼 있어요',
      keep: '내 프롬프트에 저장', kept: '내 프롬프트에 있어요',
      btn_tip: '프롬프트 꺼내 쓰기 ({key})', btn_label: '프롬프트',
      // Team prompts (#2601)
      tab_team: '팀', team_empty: '아직 팀 프롬프트가 없어요. 내 프롬프트에 마우스를 올리고 팀 아이콘으로 공유해 보세요.',
      share_team: '팀에 공유', share_ask_one: '{org} 팀원 모두에게 보여요 (공유한 사람으로 내 이름도)', share_ask_many: '어느 팀에 공유할까요? 팀원 모두에게 보여요',
      share_btn: '공유', cancel: '취소', team_shared: '{org}에 공유했어요', team_exists: '{org}에 같은 프롬프트가 이미 있어요',
      team_share_failed: '팀에 공유하지 못했어요', team_limit: '팀 프롬프트가 가득 찼어요({n}개)', team_by_gone: '떠난 멤버', team_by_me: '나',
      // Team skills (#2905) — claude.ai only
      tab_skills: '팀 스킬', skills_empty: '아직 팀 스킬이 없어요. 회의실 예약·회의록 정리 같은 템플릿으로 1분 만에 시작할 수 있어요.', skills_tpl_start: '템플릿으로 시작하기', skill_holders: '{n}명 사용 중',
      skill_add: '+ claude.ai에 추가', skill_adding: '추가하는 중…', skill_have: '✓ 추가됨', skill_stale: '새 판 받기', skill_check: '확인 필요',
      skill_added: 'claude.ai에 추가했어요 — 새 대화부터 Claude가 알아서 써요', skill_already: '이미 claude.ai에 있어요',
      skill_pick_org: '어느 claude.ai 조직에 넣을까요?', skill_exists: '같은 이름의 스킬이 claude.ai에 이미 있어요 — 「팀 스킬 ↗」에서 바꿀 수 있어요',
      skill_claude_login: '이 브라우저에서 claude.ai에 로그인돼 있어야 해요', skill_tuner_login: 'Claude Tuner 로그인이 필요해요',
      skill_other_account: '계정이 바뀌었어요 — 다시 열어 주세요', skill_held: '이 스킬은 확인이 필요해요 — 「팀 스킬 ↗」에서 봐 주세요',
      skill_rejected: 'claude.ai가 이 스킬을 받지 않았어요', skill_failed: '추가하지 못했어요 — 잠시 후 다시 눌러 주세요',
      skill_hint: '↑↓ 이동 · Enter 추가',
      nudge_title: '팀 스킬 {n}개가 있어요', nudge_body: '동료가 만든 스킬을 클릭 한 번으로 내 claude.ai에 넣어 보세요.',
      nudge_empty_title: '팀 스킬을 쓸 수 있어요', nudge_empty_body: '회의실 예약·회의록 정리 같은 스킬을 팀에 올리면 동료 모두가 claude.ai에서 바로 써요.',
    },
    en: {
      title: 'Prompts', tab_mine: 'My prompts', tab_store: 'Recommended', search: 'Search',
      sort_label: 'Sort', sort_used: 'Recently used', sort_saved: 'Recently saved', sort_title: 'Name',
      sort_popular: 'Popular', sort_new: 'Newest', badge_new: 'NEW',
      loading: 'Loading…', load_failed: 'Could not load. Please reopen in a moment.',
      mine_empty: 'No prompts yet. Save one with the bookmark under a sent message, or “Save current input” below.',
      store_empty: 'No recommended prompts yet.', no_match: 'No matches.',
      mine_empty_short: 'No saved prompts yet · save one with the bookmark under a sent message', fill_head: 'Popular prompts',
      intro_title: 'New · Prompts', intro_body: 'Save the prompts you use often and drop them into Claude, ChatGPT or Gemini.',
      news_title: '{n} new prompts', news_body: 'New prompts just landed in Recommended. Tap to see the newest first.',
      news_skills_title: '{n} new team skills', news_skills_body: 'Your team just added new skills. Tap to take a look.',
      hint_keys: '↑↓ move · Enter insert', del: 'Delete', deleted: 'Deleted', undo: 'Undo', delete_failed: 'Could not delete', users_short: '{n} users',
      login_text: 'Sign in to Claude Tuner to save prompts and use them in Claude, ChatGPT and Gemini.',
      login_btn: 'Sign in', inactive: 'This account was deleted. Sign in to the dashboard again to restore it.',
      save_current: '+ Save current input', open_page: 'See all ↗', team_skills: 'Team skills ↗', close: 'Close',
      users: '{n} users', like: 'Like',
      saved: 'Saved · open it anywhere with {key}', dup: 'Already saved', empty_input: 'The input box is empty',
      limit: 'You have reached the limit ({n})', save_failed: 'Could not save', save_login: 'Sign in to Claude Tuner to save prompts',
      inserted_fallback: 'Could not type it in, so it was copied. Paste it (Ctrl/⌘+V).', copy_failed: 'Could not insert. Copy it from “See all”.',
      star_tip: 'Save this message as a prompt', star_done: 'Saved',
      saved_inline: '✓ Saved', dup_inline: '✓ Already saved',
      keep: 'Save to my prompts', kept: 'In my prompts',
      btn_tip: 'Use a prompt ({key})', btn_label: 'Prompts',
      // Team prompts (#2601)
      tab_team: 'Team', team_empty: 'No team prompts yet. Hover one of your prompts and use the team icon to share it.',
      share_team: 'Share with team', share_ask_one: 'Everyone in {org} will see it, with you as the sharer', share_ask_many: 'Share with which team? Everyone there will see it',
      share_btn: 'Share', cancel: 'Cancel', team_shared: 'Shared with {org}', team_exists: '{org} already has this prompt',
      team_share_failed: 'Could not share with your team', team_limit: 'Your team\'s prompt list is full ({n})', team_by_gone: 'former member', team_by_me: 'you',
      // Team skills (#2905) — claude.ai only
      tab_skills: 'Team skills', skills_empty: 'No team skills yet. Start in a minute from a template such as meeting-room booking or meeting notes.', skills_tpl_start: 'Start from a template', skill_holders: '{n} using',
      skill_add: '+ Add to claude.ai', skill_adding: 'Adding…', skill_have: '✓ Added', skill_stale: 'Get new version', skill_check: 'Needs review',
      skill_added: 'Added to claude.ai — Claude will use it automatically in new chats', skill_already: 'Already in your claude.ai',
      skill_pick_org: 'Which claude.ai organization?', skill_exists: 'A skill with this name is already in your claude.ai — replace it from “Team skills ↗”',
      skill_claude_login: 'Sign in to claude.ai in this browser first', skill_tuner_login: 'Sign in to Claude Tuner first',
      skill_other_account: 'Your account changed — reopen this', skill_held: 'This skill needs review — see “Team skills ↗”',
      skill_rejected: 'claude.ai did not accept this skill', skill_failed: 'Could not add it — try again in a moment',
      skill_hint: '↑↓ move · Enter add',
      nudge_title: 'Your team has {n} skills', nudge_body: 'Add skills your teammates made to your claude.ai in one click.',
      nudge_empty_title: 'Team skills are here', nudge_empty_body: 'Share a skill such as meeting-room booking or meeting notes, and your whole team can use it in claude.ai.',
    },
  };

  const CSS = `
:host { all: initial; }
.pp { position: fixed; z-index: 2147483000; box-sizing: border-box; display: flex; flex-direction: column;
  max-height: 480px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; color: #111827;
  box-shadow: 0 10px 30px rgba(0,0,0,.18); font: 13px/1.45 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; overflow: hidden auto; }
.pp.dark { background: #1f1f1e; border-color: #3a3a38; color: #ececec; }
.pp-head { display: flex; align-items: center; gap: 6px; padding: 8px 10px 4px; }
.pp-search { flex: 1; min-width: 0; border: 1px solid rgba(127,127,127,.3); border-radius: 8px; padding: 5px 8px; background: transparent; color: inherit; font: inherit; outline: none; }
.pp-x { border: 0; background: none; color: inherit; opacity: .5; font-size: 16px; cursor: pointer; padding: 0 4px; }
/* A native <select>: its open list is drawn by the browser, so it cannot be clipped by the popover (overflow: hidden)
   the way a menu of our own was. An explicit background — a transparent one leaves the OS list unreadable in dark. */
.pp-sort { flex-shrink: 0; max-width: 45%; border: 1px solid rgba(127,127,127,.3); border-radius: 8px; padding: 4px 4px 4px 6px;
  background: #fff; color: inherit; font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
.pp.dark .pp-sort { background: #1f1f1e; }
.pp-badge { flex-shrink: 0; font-size: 10px; font-weight: 700; line-height: 1; padding: 2px 5px; border-radius: 4px;
  background: rgba(37,99,235,.14); color: #1d4ed8; white-space: nowrap; }
.pp.dark .pp-badge { background: rgba(96,165,250,.18); color: #93c5fd; }
/* The rows keep at least ~1.5 rows; in a short box the chip row and the preview give up their height instead (a box
   too short even for that scrolls as a whole — .pp overflow-y). */
.pp-list { overflow-y: auto; padding: 4px; flex: 1; min-height: 72px; }
.pp { container-type: inline-size; }
.pp-item { display: flex; gap: 8px; align-items: flex-start; padding: 7px 8px; border-radius: 8px; cursor: pointer; }
.pp-item.on { background: rgba(127,127,127,.12); }
.pp-main { flex: 1; min-width: 0; }
.pp-th { display: flex; align-items: center; gap: 6px; min-width: 0; }
.pp-t { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.pp-tag { flex-shrink: 0; font-size: 10px; font-weight: 600; line-height: 1; padding: 2px 6px; border-radius: 999px; background: rgba(127,127,127,.14); opacity: .8; white-space: nowrap; }
.pp-b { opacity: .65; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* The chosen row's prompt as it will be typed (line breaks kept) in a FIXED-height pane under the list: rows stay one
   line, so moving the pointer never reflows the list under it (an expanding hovered row did — the next row slid under
   the pointer and took the selection). */
.pp-prev { flex-shrink: 1; min-height: 0; box-sizing: border-box; height: 92px; margin: 0 6px 4px; padding: 7px 10px; border-radius: 8px; background: rgba(127,127,127,.08);
  font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; overflow: hidden; opacity: .85;
  -webkit-mask-image: linear-gradient(to bottom, #000 72%, transparent); mask-image: linear-gradient(to bottom, #000 72%, transparent); }
.pp-prev:empty { display: none; }
.pp-side { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.pp-meta { font-size: 11px; opacity: .55; white-space: nowrap; }
.pp-like { border: 0; background: none; color: inherit; opacity: .6; border-radius: 999px; font: inherit; font-size: 12px; padding: 1px 4px; cursor: pointer; white-space: nowrap; }
.pp-like:hover { opacity: 1; }
.pp-like.on { color: #ec4899; opacity: 1; }
.pp-del { visibility: hidden; flex-shrink: 0; border: 0; background: none; color: inherit; opacity: .5; padding: 2px; border-radius: 6px; cursor: pointer; display: inline-flex; }
.pp-del svg { width: 14px; height: 14px; }
.pp-del:hover { opacity: 1; color: #dc2626; background: rgba(220,38,38,.1); }
.pp-item.on .pp-del { visibility: visible; }
.pp-share { visibility: hidden; flex-shrink: 0; border: 0; background: none; color: inherit; opacity: .5; padding: 2px; border-radius: 6px; cursor: pointer; display: inline-flex; }
.pp-share svg { width: 14px; height: 14px; }
.pp-share:hover { opacity: 1; color: #7c3aed; background: rgba(124,58,237,.1); }
.pp-item.on .pp-share { visibility: visible; }
/* 「내 프롬프트에 저장」 on 추천 / 팀 rows: on the chosen row, and always (filled) once the prompt is in 내 프롬프트. */
.pp-keep { visibility: hidden; flex-shrink: 0; border: 0; background: none; color: inherit; opacity: .5; padding: 2px; border-radius: 6px; cursor: pointer; display: inline-flex; }
.pp-keep svg { width: 14px; height: 14px; }
.pp-keep:hover { opacity: 1; color: #7c3aed; background: rgba(124,58,237,.1); }
.pp-item.on .pp-keep, .pp-keep.on { visibility: visible; }
.pp-keep.on { opacity: 1; color: #7c3aed; cursor: default; }
.pp-keep.on svg { fill: currentColor; }
.pp.dark .pp-keep.on, .pp.dark .pp-keep:hover { color: #c4b5fd; }
.pp-keep:disabled:not(.on) { opacity: .3; cursor: default; }
.pp-share-row { flex-wrap: wrap; }
/* Team skills (#2905): the row's own button (the row click does the same) and its outcome / org choice under the text. */
.pp-skill-btn { flex-shrink: 0; border: 1px solid rgba(124,58,237,.45); background: none; color: #7c3aed; border-radius: 999px; font: inherit; font-size: 11px; font-weight: 600; padding: 2px 9px; cursor: pointer; white-space: nowrap; }
.pp-skill-btn:hover:not(:disabled) { background: rgba(124,58,237,.1); }
.pp-skill-btn:disabled { cursor: default; opacity: .6; }
.pp-skill-btn.have { border-color: transparent; color: inherit; opacity: .6; }
.pp.dark .pp-skill-btn:not(.have) { color: #c4b5fd; border-color: rgba(196,181,253,.45); }
.pp-skill-note { font-size: 11px; margin-top: 3px; opacity: .8; white-space: normal; }
.pp-skill-orgs { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.pp-undo-btn:disabled { opacity: .4; cursor: default; }
.pp-item.pp-undo { cursor: default; align-items: center; opacity: .75; font-size: 12px; }
.pp-undo-btn { border: 0; background: none; color: #7c3aed; font: inherit; font-weight: 600; cursor: pointer; padding: 0 4px; }
.pp.dark .pp-undo-btn { color: #c4b5fd; }
/* Chips wrap onto more lines instead of scrolling sideways: a hidden-scrollbar row left the right-most categories
   with no visible way to reach them (2026-10-27 user report). Past three lines (a narrow composer) the row scrolls
   down, with its scrollbar shown. */
.pp-cats { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 10px 8px; max-height: 84px; min-height: 28px; overflow-y: auto; flex-shrink: 1; box-sizing: border-box; border-bottom: 1px solid rgba(127,127,127,.2); }
.pp-cats-sep { flex-shrink: 0; width: 1px; height: 14px; background: rgba(127,127,127,.3); }
.pp-cat { flex-shrink: 0; border: 1px solid rgba(127,127,127,.3); background: none; color: inherit; border-radius: 999px; font: inherit; font-size: 11px; font-weight: 600; padding: 2px 9px; cursor: pointer; opacity: .75; white-space: nowrap; }
.pp-cat:hover { opacity: 1; }
.pp-cat.on { opacity: 1; background: rgba(124,58,237,.12); border-color: transparent; color: #7c3aed; }
.pp.dark .pp-cat.on { color: #c4b5fd; }
.pp-n { margin-left: 4px; font-weight: 500; opacity: .6; }
.pp-hint { font-size: 11px; opacity: .45; white-space: nowrap; }
@container (max-width: 440px) { .pp-hint { display: none; } }
.pp-msg { padding: 18px 14px; text-align: center; opacity: .75; }
.pp-note { padding: 8px 10px 4px; font-size: 12px; opacity: .65; }
.pp-sep { padding: 8px 8px 2px; font-size: 11px; font-weight: 600; opacity: .55; text-transform: uppercase; letter-spacing: .02em; }
.pp-cta { margin-top: 10px; border: 0; border-radius: 8px; padding: 6px 14px; background: #7c3aed; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
.pp-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 10px; border-top: 1px solid rgba(127,127,127,.2); }
.pp-link { border: 0; background: none; color: #7c3aed; font: inherit; font-size: 12px; cursor: pointer; padding: 2px 4px; }
.pp.dark .pp-link { color: #c4b5fd; }
.pp-link:disabled { opacity: .4; cursor: default; }
.pp-link.done, .pp-link.done:disabled { opacity: 1; color: #059669; font-weight: 600; }
.pp.dark .pp-link.done { color: #34d399; }
.pp-link.err { color: #dc2626; font-weight: 600; }
.pp.dark .pp-link.err { color: #f87171; }
.pp-item.new { background: rgba(124,58,237,.12); box-shadow: inset 3px 0 0 #7c3aed; }
.pp-ring { position: fixed; z-index: 2147482999; box-sizing: border-box; pointer-events: none; border: 2px solid #7c3aed; border-radius: 999px;
  animation: pp-pulse 1.6s ease-out infinite; }
@keyframes pp-pulse { 0% { box-shadow: 0 0 0 0 rgba(124,58,237,.55); } 100% { box-shadow: 0 0 0 12px rgba(124,58,237,0); } }
@media (prefers-reduced-motion: reduce) { .pp-ring { animation: none; box-shadow: 0 0 0 4px rgba(124,58,237,.3); } }
.pp-intro { position: fixed; z-index: 2147483001; box-sizing: border-box; max-width: 260px; padding: 10px 28px 10px 12px; border-radius: 10px;
  background: #7c3aed; color: #fff; font: 13px/1.45 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.25); cursor: pointer; }
.pp-intro b { display: block; font-weight: 700; margin-bottom: 2px; }
.pp-intro-by { display: block; margin-top: 4px; text-align: right; font-size: 11px; opacity: .75; }
.pp-intro::after { content: ''; position: absolute; left: var(--ax, 50%); bottom: -5px; width: 10px; height: 10px; background: #7c3aed; transform: translateX(-50%) rotate(45deg); }
.pp-intro.below::after { bottom: auto; top: -5px; }
.pp-intro-x { position: absolute; top: 4px; right: 6px; border: 0; background: none; color: #fff; opacity: .8; font-size: 15px; line-height: 1; cursor: pointer; padding: 2px; }
.pp-intro-x:hover { opacity: 1; }
.pp-toast { position: fixed; z-index: 2147483001; transform: translateX(-50%); background: #7c3aed; color: #fff; padding: 8px 16px; border-radius: 10px;
  font: 600 13px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; box-shadow: 0 6px 18px rgba(0,0,0,.25); max-width: 80vw; text-align: center; }
`;

  function create(opts) {
    const { document, chrome, site } = opts;
    const t = (key, vars) => {
      const d = I18N[opts.lang && opts.lang() === 'ko' ? 'ko' : 'en'];
      const s = d[key] != null ? d[key] : I18N.en[key] != null ? I18N.en[key] : key;
      return s.replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
    };
    const shortcut = () => (/Mac|iPhone|iPad/.test(navigator.platform || '') ? SHORTCUT_LABEL.mac : SHORTCUT_LABEL.other);

    // newId: the row to highlight (just saved / found as a duplicate) · saveNote: the last 「지금 입력 저장」 outcome for its text.
    // status / loadedAt are 내 프롬프트's; the 추천 list has its own (storeStatus: 'idle' | 'loading' | 'error' | 'ready')
    // so its failure shows as a failure on its tab and is retried on the next open (#2547).
    const state = { tab: 'mine', mine: null, store: null, status: 'idle', storeStatus: 'idle', code: null, query: '', active: 0, loadedAt: 0, storeLoadedAt: 0, storeLang: '', category: '', range: null, newId: null, saveNote: null, limit: '',
      sort: { ...SORT_DEFAULT }, uses: {} };
    // 팀 (#2601): every org's team prompts the account reads + those orgs. No org (or a worker without the route) → no 팀 chip.
    // sharingId: the 내 프롬프트 row showing its 「팀에 공유」 confirmation in place.
    Object.assign(state, { team: null, teamOrgs: [], teamStatus: 'idle', teamLoadedAt: 0, sharingId: null });
    // 팀 스킬 (#2905, claude.ai only): the list, the account key the add path checks, what this account already tracks
    // ({ id: 'have' | 'stale' | 'check' | 'paused' }), and per-row outcomes ({ id: { busy, note, orgs } }).
    // skillsFresh: answered since this open — until then the 팀 스킬 tab shows 「불러오는 중」 and adds nothing (an account
    // switch between opens must not show or act on the previous account's list, R1-B2). skillsUnsure: claude.ai account
    // unknown → nothing is 「추가됨」 and no nudge (R1-B1).
    Object.assign(state, { skills: null, skillsStatus: 'idle', skillsLoadedAt: 0, skillsMe: null, skillsTracked: {}, skillRows: {}, skillsFresh: false, skillsUnsure: false });
    let sharing = false;   // one team share request at a time
    let host = null, shadow = null, toastTimer = null;
    // By id, never on the row objects: a list answer replaces those with fresh copies, which silently dropped
    // per-object marks (Codex UI R2 — R1-B1/B3/B4 still open).
    const deletedIds = new Set();    // deleted from this picker (removeMine)
    const removingIds = new Set();   // a delete request in flight
    const undoingIds = new Set();    // an undo (re-create) in flight
    let destroyed = false;
    // The options page's 「입력창 프롬프트 버튼」 (chrome.storage.sync promptButtonEnabled, default on). Off: no chip,
    // no message bookmark, no spotlight, the shortcut does nothing. Assumed on until read (the default).
    let enabledOpt = true;
    // Until the stored value is known, nothing that leaves a trace waits on 「on」: the spotlight (it marks the site as
    // shown) holds until then (Codex R1-B3). A change event seen first is newer than the initial read (R1-B2).
    let enabledKnown = false, enabledChangeSeen = false;   // destroy(): nothing of this instance may draw again (Codex S2 R1-B1 / R2-B1)
    // Every prompt this instance created, oldest first: a list answer that was asked for before a create
    // landed must not drop it (#2544 — the next bookmark on the same text would then create it twice).
    const created = [];
    // An extension update re-injects this file into open tabs: the previous instance's popover (its runtime
    // is dead) must not stay on screen next to ours.
    document.querySelectorAll('#' + HOST_ID).forEach((h) => h.remove());

    const send = (msg) => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: MSG, ...msg }, (resp) => {
          void chrome.runtime.lastError;   // a dead context answers nothing
          resolve(resp || { ok: false, status: -1 });
        });
      } catch { resolve({ ok: false, status: -1 }); }
    });
    // 「팀 스킬 ↗」 in the footer (#2771 entry points) — claude.ai only (skills are a claude.ai thing), and only when the
    // account's org has team skills. Asked once per page; the background caches it.
    // Asked again on every open (the background caches it): an account switch or logout is followed (Codex R1-B2).
    let skillOrgs = [];
    const askSkillOrgs = () => {
      if (site !== 'claude') return;
      send({ op: 'skill_orgs' }).then((r) => {
        const next = r && r.ok !== false && Array.isArray(r.orgs) ? r.orgs : [];
        const changed = (next.length > 0) !== (skillOrgs.length > 0);
        skillOrgs = next;
        // R1-B1: left the last team. Only on a real 「no team」 — not while the skills list is still loading (batch R1-B3).
        if (state.tab === 'skills' && !skillOrgs.length && !skillsTabOn()) { state.tab = 'mine'; autoSkillsTab = false; }   // R3-B1: the list's own orgs win over a late cache
        if (changed && !destroyed && isOpen()) render();
        // For the 팀 스킬 nudge (#2905): the list is needed before the picker is ever opened — only where skills exist.
        if (next.length && !destroyed && state.skillsStatus === 'idle' && !loadingSkills) loadSkills();
      });
    };
    askSkillOrgs();
    // 「팀 스킬」 is a tab when the list answered and there is something to show: skills, or — for a member of a team that
    // has none yet — the 「start from a template」 note (#3048). Signed out / no team / an older worker: no tab.
    let autoSkillsTab = false;   // the open put 「팀 스킬」 first on its own (not the member's choice) — see adoptMine
    const sortChosen = new Set();   // tabs the member has picked a sort on: the first storage read must not undo it (R1-B2)
    let sortSel = null;             // the sort <select> of the head drawn now (hidden, never dropped — R1-B3)
    // #3305: the 「새로 올라온 것」 bubble opens a tab in 최신순 for THAT visit only — { tab, sort }. The member's own
    // choice is never overwritten by it: nothing here is ever written to the background's prefs.
    let sortOnce = null;
    // The empty case stands on the list answer's own `orgs` (the teams I read skills in, batch R1-B2) — never on the
    // background's 30-minute membership cache, which can outlive leaving the last team. An older worker sends none: no tab.
    const teamIds = () => (Array.isArray(state.skillsOrgs) ? state.skillsOrgs : []);
    const skillsTabOn = () => Array.isArray(state.skills) && (state.skills.length > 0 || teamIds().length > 0);
    const track = (event, params) => { try { chrome.runtime.sendMessage({ type: MSG, op: 'track', event, params: { site, ...params } }); } catch { /* context dead */ } };

    function el(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }

    function ensureHost() {
      if (host && document.documentElement.contains(host)) return;
      host = el('div');
      host.id = HOST_ID;
      shadow = host.attachShadow({ mode: 'open' });
      const style = el('style'); style.textContent = CSS;
      shadow.appendChild(style);
      document.documentElement.appendChild(host);
    }

    // ── data ──────────────────────────────────────────────────────────────────────────────────
    function isLoginFailure(r) { return r.status === 401 || (r.status === 403 && LOGIN_CODES.includes(r.code)); }

    /** Adopts a list answer requested when `created` had `mark` entries, keeping what was created since. */
    function adoptMine(prompts, mark) {
      // Deleted here: never back from a list asked before the delete answered (Codex UI R1-B1); a row still
      // offering 「되돌리기」 keeps its place at the top.
      const fetched = (prompts || []).filter((p) => !deletedIds.has(p.id));
      const ids = new Set(fetched.map((p) => p.id));
      const pending = (state.mine || []).filter((p) => p.deleted);
      state.mine = pending.concat(created.slice(mark).filter((p) => !ids.has(p.id) && !deletedIds.has(p.id)).reverse(), fetched);
      state.loadedAt = Date.now();
      // #3048: 「팀 스킬」 was chosen at open only because my prompts were not known yet — they are mine after all.
      if (autoSkillsTab && state.tab === 'skills' && liveMine().length) state.tab = 'mine';
      autoSkillsTab = false;
    }

    // Each list is applied as soon as it answers — one waiting for the other is what let a late 추천 answer
    // overwrite a save made in between (#2544). One request per list at a time.
    let loadingMine = false, loadingStore = false;
    /** The 추천 language — the extension's UI language (2026-10-25 user report: Korean and English rows mixed). */
    const storeLang = () => (opts.lang && opts.lang() === 'ko' ? 'ko' : 'en');
    /**
     * The 추천 list to SHOW: only one fetched in the current language, else none (= 「불러오는 중…」 / no fill rows).
     * Every display and insert path reads this, never state.store — a list of the previous language can still be
     * in state while its replacement is in flight, and must not be seen or inserted (Codex R1-B2).
     */
    const currentStore = () => (state.store && state.storeLang === storeLang() ? state.store : null);
    function load() {
      if (!loadingMine && !(state.mine && Date.now() - state.loadedAt < STALE_MS)) loadMine();
      // A list in another language (the user switched the extension's language) is not shown at all.
      if (state.store && state.storeLang !== storeLang()) { state.store = null; state.storeStatus = 'idle'; }
      if (!loadingStore && !(state.storeStatus === 'ready' && Date.now() - state.storeLoadedAt < STALE_MS)) loadStore();
      if (!loadingTeam && !(state.teamStatus === 'ready' && Date.now() - state.teamLoadedAt < STALE_MS)) loadTeam();
      // Every open asks again (the account may have changed since, R1-B2) — also when an ask from before this open is in flight.
      if (site === 'claude' && (!loadingSkills || skillsAskGen !== openGen)) loadSkills();
    }

    let loadingSkills = false;
    // openGen: bumped by every open. Only the LATEST ask's answer is applied at all (asks can overlap — an older one,
    // even a failure, changes nothing: R2-B1), and it counts as 「fresh」 only when asked during the current open.
    let openGen = 0, skillsAskGen = -1, skillsSeq = 0;
    // id → the newest list ask (skillsSeq) when an add of that skill finished here: a list asked no later than that read
    // the record before the add settled and must not repaint that row (deploy-1.56.21 R1-B2).
    const addDoneSeq = {};
    /** 팀 스킬 (#2905): the team skills this account reads + which it already has. No access / signed out → no chip. */
    async function loadSkills() {
      if (site !== 'claude') return;
      loadingSkills = true;
      const gen = skillsAskGen = openGen, seq = ++skillsSeq;
      const r = await send({ op: 'team_skills' });
      if (destroyed || seq !== skillsSeq) return;   // a newer ask is in flight: it decides
      loadingSkills = false;
      if (r && r.ok && Array.isArray(r.skills)) {
        state.skills = r.skills;
        state.skillsMe = r.me;
        const tracked = r.tracked && typeof r.tracked === 'object' ? { ...r.tracked } : {};
        for (const id of Object.keys(addDoneSeq)) if (seq <= addDoneSeq[id]) tracked[id] = 'have';
        state.skillsTracked = tracked;
        state.skillsUnsure = r.unsure === true;
        state.skillsFresh = gen === openGen;
        state.skillsStatus = 'ready';
        state.skillsOrgs = Array.isArray(r.orgs) ? r.orgs : null;
        state.skillsLoadedAt = Date.now();
      } else {
        // Signed out, no team skills, an older worker: nothing from an earlier answer stays (an account switch).
        state.skills = null; state.skillsMe = null; state.skillsOrgs = null; state.skillsTracked = {}; state.skillsStatus = 'idle'; state.skillsFresh = false;
      }
      if (state.tab === 'skills' && !skillsTabOn()) state.tab = 'mine';
      render();
      maybeNudge();
      if (news) maybeNews();   // #3305: the 팀 스킬 batch is counted from THIS list, which can answer after the news op
    }

    let loadingTeam = false;
    async function loadTeam() {
      loadingTeam = true;
      const r = await send({ op: 'team' });
      loadingTeam = false;
      if (destroyed) return;
      if (r.ok) {
        state.team = r.data?.prompts || [];
        state.teamOrgs = r.data?.orgs || [];
        state.teamStatus = 'ready';
        state.teamLoadedAt = Date.now();
      } else if (r.status === 404 || r.status === 403 || isLoginFailure(r)) {
        // No team route (older worker) or no access: nothing from an earlier answer stays on screen (Codex R3-B2).
        state.team = null; state.teamOrgs = []; state.teamStatus = 'idle';
      } else if (!state.team) {
        state.teamStatus = 'error';   // no chip yet (no orgs known); the next open asks again
      }
      if (state.tab === 'team' && !state.teamOrgs.length) state.tab = 'mine';   // left the last org meanwhile
      render();
    }

    async function loadMine() {
      loadingMine = true;
      if (!state.mine) { state.status = 'loading'; render(); }
      const mark = created.length;
      const mine = await send({ op: 'list' });
      loadingMine = false;
      if (destroyed) return;   // answered after the strip's teardown: nothing more from this instance
      if (mine.ok) {
        adoptMine(mine.data?.prompts, mark);
        state.status = 'ready';
      } else if (isLoginFailure(mine)) {
        state.status = 'login';
      } else if (mine.status === 403 && mine.code === 'account_inactive') {
        state.status = 'inactive';
      } else if (!state.mine) {
        state.status = 'error';
      }
      render();
    }

    async function loadStore() {
      loadingStore = true;
      if (!state.store) { state.storeStatus = 'loading'; render(); }
      const lang = storeLang();
      const store = await send({ op: 'store', lang });
      loadingStore = false;
      if (destroyed) return;   // no re-ask in a new language either (Codex S2 merge review, 후속)
      if (lang !== storeLang()) { load(); return; }   // switched while asking — ask again in the new language
      if (store.ok) {
        // `?lang=` filters on the server (that language + language-neutral rows, before its LIMIT); the same
        // rule here too, so a worker without the filter (older deploy, rollback) never mixes them back in.
        state.store = (store.data?.prompts || []).filter((p) => !p.lang || p.lang === lang);
        state.storeLang = lang;
        state.storeStatus = 'ready';
        state.storeLoadedAt = Date.now();
      } else if (!state.store) {
        state.storeStatus = 'error';   // shown on the 추천 tab; the next open asks again
      }
      // A failed refresh of a list already shown keeps it (storeLoadedAt stays old → retried next open).
      render();
    }

    // ── composer ──────────────────────────────────────────────────────────────────────────────
    function rememberSelection() {
      const ed = opts.getEditor();
      const sel = document.getSelection && document.getSelection();
      state.range = ed && sel && sel.rangeCount && ed.contains(sel.getRangeAt(0).commonAncestorContainer)
        ? sel.getRangeAt(0).cloneRange() : null;
    }

    const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    // Two prompts whose text differs only in spaces / line breaks are the same prompt (2026-10-27 user report) —
    // the server compares the same way (routes/prompts.ts sameBody).
    const sameKey = (s) => String(s || '').replace(/\s+/g, '');
    // Gemini's last-resort composer is a <textarea> (gemini-input.js COMPOSER_SELECTORS): its text is `value`, and
    // innerText stays empty — reading that called every insert a failure and retried it (deploy-1.56.0 R1-B1).
    const isField = (el) => !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');
    const composerText = (el) => (isField(el) ? el.value : el.innerText);

    /**
     * The text of a composer or a sent-message bubble, one line per paragraph. `innerText` is not it:
     * Chrome puts a blank line around every <p>, so a 2-paragraph input saved as innerText came back
     * with 10 newlines (measured on claude.ai, 2026-10-25). Lists become "- item" lines.
     */
    function blockText(root) {
      if (!root) return '';
      const kids = [...root.children];
      if (!kids.length) return String(root.innerText || root.textContent || '').trim();
      const line = (el) => String(el.innerText != null ? el.innerText : el.textContent || '').replace(/\n+$/, '');
      const start = (ol) => { const n = parseInt(ol.getAttribute('start'), 10); return Number.isFinite(n) ? n : 1; };
      return kids.map((ch) => (ch.matches('ul, ol')
        ? [...ch.children].map((li, i) => (ch.matches('ol') ? (start(ch) + i) + '. ' : '- ') + line(li).trim()).join('\n')
        : line(ch))).join('\n').trim();
    }

    // What 「지금 입력 저장」 saves: the composer text, minus the separator WE appended after an inserted
    // prompt (INSERT_TAIL) — only while the composer still reads exactly as our insert left it. Saving right
    // after an insert stored 「prompt ---」 beside the existing prompt (deploy-1.56.5 R1-B1); a 「---」 the
    // user typed themselves is their text and stays (R2-B1).
    const TAIL_LINE = /\n[ \t]*-{3,}[ \t]*$/;
    // Tied to the composer ELEMENT it was typed into, with the listener that clears it on the same element:
    // a swapped composer can never satisfy the condition the old element's listener guards (deploy-1.56.5 R4).
    let tail = null;   // { ed, text }: blockText right after an insert that appended INSERT_TAIL
    const composerBody = () => {
      const ed = opts.getEditor();
      const b = blockText(ed);
      return tail && ed === tail.ed && b === tail.text ? b.replace(TAIL_LINE, '').trim() : b;
    };

    /** Type `text` into the composer at the remembered caret (else at the end). True when it landed. */
    function insertText(text) {
      const ed = opts.getEditor();
      if (!ed) return false;
      const hadFocus = document.activeElement === ed;
      // Probed on the prompt alone: the separator may render as a rule (no text) on a rich composer.
      const probe = squash(text).slice(0, INSERT_PROBE_CHARS);
      if (!squash(composerText(ed))) text += INSERT_TAIL;
      ed.focus();
      const count = () => squash(composerText(ed)).split(probe).length - 1;
      let replaced = '';
      if (isField(ed)) {
        // A field keeps its own caret: insert at it when it is inside, else at the end.
        if (!hadFocus || ed.selectionStart == null) ed.setSelectionRange(ed.value.length, ed.value.length);
        replaced = ed.value.slice(ed.selectionStart, ed.selectionEnd);
      } else {
        const sel = document.getSelection();
        let range = state.range && ed.contains(state.range.commonAncestorContainer) ? state.range : null;
        if (!range) { range = document.createRange(); range.selectNodeContents(ed); range.collapse(false); }
        sel.removeAllRanges(); sel.addRange(range);
        replaced = range.toString();
      }
      // Counted, not measured: replacing a long selection with a short prompt shrinks the text yet succeeds.
      // When the replaced selection itself held the body, the count may not rise — present afterwards is enough.
      const before = count();
      const replacedHadIt = !!probe && squash(replaced).includes(probe);
      let ok = false;
      try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
      const after = count();
      const landed = ok && !!probe && (after > before || (replacedHadIt && after >= 1));
      const rec = landed && text.endsWith(INSERT_TAIL) ? { ed, text: blockText(ed) } : null;
      tail = rec;
      // Any edit afterwards makes the text the user's own, even if it ends up reading the same (R3-B1).
      if (rec) ed.addEventListener('input', () => { if (tail === rec) tail = null; }, { once: true });
      return landed;
    }

    function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).then(() => true, () => false);
      return Promise.resolve(false);
    }

    async function use(item, kind) {
      if (kind === 'skill') { addSkill(item); return; }   // a skill is added to claude.ai, never typed in
      close();
      const body = item.body || '';
      if (insertText(body)) {
        noteUse(item, kind);
        track('prompt_insert', { kind, result: 'ok' });
      } else {
        const copied = await copyText(body);
        // Copied counts as used (the text is in hand); a failure does not — nothing reached the user.
        if (copied) noteUse(item, kind);
        toast(t(copied ? 'inserted_fallback' : 'copy_failed'));
        track('prompt_insert', { kind, result: copied ? 'fallback_clipboard' : 'failed' });
      }
      if (kind === 'store') send({ op: 'use', id: item.id });
      else if (kind === 'team') send({ op: 'team_use', id: item.id });
    }

    // ── save ──────────────────────────────────────────────────────────────────────────────────
    function autoTitle(text) {
      const first = String(text).split('\n').map((l) => l.trim()).find(Boolean) || '';
      return first.length > TITLE_MAX ? first.slice(0, TITLE_MAX - 1) + '…' : first;
    }

    /**
     * Saves `text` as a personal prompt; toasts the outcome. Resolves true when it is (now) saved.
     * Serialized: two bookmark-save clicks in a row must not both pass the duplicate check before either is stored.
     */
    let saveChain = Promise.resolve();
    function saveText(text, src, quiet) {
      const run = saveChain.then(() => saveOne(text, src, quiet));
      saveChain = run.catch(() => 'error');
      return run;
    }

    /**
     * One save. Answers the outcome — 'saved' | 'dup' | 'empty' | 'login' | 'limit' | 'error' — and toasts it
     * unless `quiet` (the picker's own 「지금 입력 저장」 shows it on the button it was clicked from instead:
     * a toast at the popover's edge read as part of the popover and went unnoticed, 2026-10-25 user report).
     */
    async function saveOne(text, src, quiet) {
      const body = String(text || '').trim();
      // Decided when the answer arrives, not when the click happened: the outcome is silent only if the button
      // that will show it is on screen — picker open AND the composer still holding this text. Closed, or
      // reopened over other text (the button then speaks for that text), the toast is the only place left.
      const onButton = () => quiet && isOpen() && composerBody() === body;
      const say = (msg, onClick) => { if (!onButton()) toast(msg, onClick); };
      if (!body) { say(t('empty_input')); return 'empty'; }
      if (!state.mine) {
        // Never opened on this page load (e.g. a bookmark-save right after a reload): fetch the list so the
        // duplicate check below sees what is already saved.
        const mark = created.length;
        const r0 = await send({ op: 'list' });
        if (r0.ok) adoptMine(r0.data?.prompts, mark);
      }
      // No list yet (every list request so far failed): what this page saved is all we know (Codex R1-B2).
      const key = sameKey(body);
      const existing = (state.mine ? liveMine() : created).find((p) => sameKey(p.body) === key);
      if (existing) { state.newId = existing.id; say(t('dup')); return 'dup'; }
      // The text of a 추천 / 팀 prompt (typed in from it): saved as THAT prompt's copy — its title, its use counted.
      const store = (currentStore() || []).find((p) => sameKey(p.body) === key);
      const team = !store && (state.team || []).find((p) => sameKey(p.body) === key);
      const r = await send(store ? { op: 'save', id: store.id } : team ? { op: 'team_save', id: team.id }
        : { op: 'create', body: { title: autoTitle(body), body, source: site } });
      if (r.ok && r.data?.prompt) {
        adoptSaved(r.data.prompt);
        state.newId = r.data.prompt.id;
        if (r.data.existing) { say(t('dup')); return 'dup'; }   // saved meanwhile (another tab, the dashboard)
        say(t('saved', { key: shortcut() }));
        track('prompt_save', { src, result: 'ok' });
        return 'saved';
      }
      const login = isLoginFailure(r);
      const limit = r.status === 409 && r.code === 'limit_reached';
      if (login) say(t('save_login'), () => send({ op: 'open_login' }));
      else if (limit) { state.limit = r.data?.limit ?? ''; say(t('limit', { n: state.limit })); }
      else say(t('save_failed'));
      track('prompt_save', { src, result: login ? 'login' : 'error' });
      return login ? 'login' : limit ? 'limit' : 'error';
    }

    /** A prompt the server just saved (or found saved) into 내 프롬프트, unless already listed there. */
    function adoptSaved(p) {
      if (!created.some((x) => x.id === p.id)) created.push(p);
      if (state.mine && !state.mine.some((x) => x.id === p.id && !x.deleted)) state.mine.unshift(p);
    }

    /** The 내 프롬프트 row a 추천 / 팀 prompt already lives in: its store copy, or the same text. */
    function savedCopy(p, kind) {
      const key = sameKey(p.body);
      return liveMine().find((m) => (kind === 'store' && m.store_id === p.id) || sameKey(m.body) === key) || null;
    }

    // 「내 프롬프트에 저장」 on a 추천 / 팀 row. The outcome shows on the button itself (filled = saved); only a failure toasts.
    const keepingIds = new Set();
    async function keep(p, kind) {
      if (keepingIds.has(p.id) || savedCopy(p, kind)) return;
      keepingIds.add(p.id);
      renderListOnly();
      const r = await send({ op: kind === 'team' ? 'team_save' : 'save', id: p.id });
      keepingIds.delete(p.id);
      if (destroyed) return;
      let result;
      if (r.ok && r.data?.prompt) {
        adoptSaved(r.data.prompt);
        result = r.data.existing ? 'dup' : 'ok';
      } else {
        const login = isLoginFailure(r);
        const limit = r.status === 409 && r.code === 'limit_reached';
        if (login) toast(t('save_login'), () => send({ op: 'open_login' }));
        else if (limit) { state.limit = r.data?.limit ?? ''; toast(t('limit', { n: state.limit })); }
        else toast(t('save_failed'));
        result = login ? 'login' : limit ? 'limit' : 'error';
      }
      track('prompt_save', { src: kind, result });
      if (isOpen()) render();   // the whole popover: 「내 프롬프트 N」 counts it too
    }

    function keepButton(p, kind) {
      const on = !!savedCopy(p, kind);
      const b = el('button', 'pp-keep' + (on ? ' on' : ''));
      b.type = 'button';
      b.title = t(on ? 'kept' : 'keep'); b.setAttribute('aria-label', b.title);
      b.disabled = on || keepingIds.has(p.id);
      b.appendChild(icon(KEEP_PATHS));
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => { e.stopPropagation(); keep(p, kind); });
      return b;
    }

    // ── UI ────────────────────────────────────────────────────────────────────────────────────
    function toast(text, onClick) {
      if (destroyed) return;   // a save answered after the strip's teardown must not re-create the host
      ensureHost();
      const old = shadow.querySelector('.pp-toast');
      if (old) old.remove();
      const box = el('div', 'pp-toast', text);
      const a = opts.anchor && opts.anchor();
      const r = a ? a.getBoundingClientRect() : { left: innerWidth / 2 - 100, width: 200, top: innerHeight - 80 };
      box.style.left = (r.left + r.width / 2) + 'px';
      box.style.top = Math.max(8, r.top - 44) + 'px';
      if (onClick) { box.style.cursor = 'pointer'; box.addEventListener('click', () => { onClick(); box.remove(); }); }
      shadow.appendChild(box);
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => box.remove(), TOAST_MS);
    }

    // ── sorting ────────────────────────────────────────────────────────────────────────────────
    const ts = (v) => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : 0; };
    const sortKey = () => (SORT_KEYS[state.tab] ? (sortOnce && sortOnce.tab === state.tab ? sortOnce.sort : state.sort[state.tab]) : '');
    const usedAt = (p) => (p && p.id && state.uses[p.id]) || 0;
    const isNewRow = (p) => ts(p && p.created_at) > Date.now() - NEW_DAYS * 24 * 60 * 60 * 1000;

    /**
     * The sort chosen per tab and this browser's use log. 🔴 **The background owns both** (bg/prompts.js prefsOp):
     * every page we run in holds its own copy, so a read-modify-write from here loses whatever another page wrote
     * in between — storage has no compare-and-set (Codex R1-B1, twice). We only ask, and never write these keys.
     * Asked once per strip; a picker already open re-renders with the answer.
     */
    function loadPrefs() {
      send({ op: 'prefs' }).then((r) => {
        if (destroyed || !r || !r.ok) return;
        adoptPrefs(r, true);
        if (isOpen()) render();
      });
    }

    /**
     * Takes the background's copy. `respectChosen`: this first answer can land AFTER the member picked a sort, and
     * putting the stored one in then would undo their choice (Codex R1-B2). The use log is merged, never replaced —
     * anything used while the answer was in flight is newer than what the answer carries.
     */
    function adoptPrefs(r, respectChosen) {
      const sort = r.sort && typeof r.sort === 'object' ? r.sort : {};
      for (const tab of Object.keys(SORT_KEYS)) {
        if (respectChosen && sortChosen.has(tab)) continue;
        // Only a key this tab actually offers: a stored 'used' on 추천 (an older build, a renamed key) would otherwise
        // sort by a rule the control cannot show, and nothing in the UI could set it back.
        if (SORT_KEYS[tab].includes(sort[tab])) state.sort[tab] = sort[tab];
      }
      if (r.uses && typeof r.uses === 'object') state.uses = { ...r.uses, ...state.uses };
    }

    /** Notes that this browser just used a prompt, for 「최근 쓴 순」. The background writes it (one writer). */
    function noteUse(item, kind) {
      const id = item && item.id;
      if (!id || kind === 'skill') return;
      state.uses = { ...state.uses, [id]: Date.now() };   // this picker re-orders at once
      // Not gated on `destroyed`: a use noted by the last click must still reach the background.
      send({ op: 'prefs_use', id }).then((r) => {
        if (!destroyed && r && r.ok && r.uses && typeof r.uses === 'object') state.uses = { ...r.uses, ...state.uses };
      });
    }

    /**
     * The control is drawn wherever the tab HAS an order to choose, and only hidden while there is nothing to
     * re-order — never dropped from the head. renderListOnly keeps the head, so a search that narrows the list to
     * one row and is then cleared has to bring the control back (Codex R1-B3).
     */
    function syncSort() { if (sortSel) sortSel.hidden = visibleItems().length < SORT_MIN_ROWS; }

    /**
     * Re-orders one group of rows. `popular` (추천) and `saved` (내 것·팀) are the order the server already sent, so
     * they sort by nothing — re-implementing `users_recent DESC, likes DESC` here would drift from it. Stable sort
     * (ES2019+), so rows that tie keep the server's order under them.
     */
    function sortRows(rows) {
      const key = sortKey();
      if (!key || key === 'popular' || key === 'saved') return rows;
      const lang = storeLang();
      const by = key === 'title'
        ? (a, b) => String(a.p.title || '').localeCompare(String(b.p.title || ''), lang, { sensitivity: 'base' })
        : key === 'new'
          ? (a, b) => ts(b.p.created_at) - ts(a.p.created_at)
          // 'used': only by this browser's log. Rows it has never seen tie at 0 and keep the order they arrived in
          // (the server's `updated_at DESC`) — sorting them by updated_at here would be that rule written twice.
          : (a, b) => usedAt(b.p) - usedAt(a.p);
      return rows.slice().sort(by);
    }

    const matches = (p, q) => !q || [p.title, p.body, p.category].some((v) => v && String(v).toLowerCase().includes(q));

    /** Popular 추천 rows to lay under a short 내 프롬프트 — none already saved (by store id or same body). */
    function fillItems() {
      const mine = liveMine();
      const store = currentStore();
      if (mine.length >= FILL_UNDER || !store || !store.length) return [];
      const ids = new Set(mine.map((p) => p.store_id).filter(Boolean));
      const bodies = new Set(mine.map((p) => sameKey(p.body)));
      return store.filter((p) => !ids.has(p.id) && !bodies.has(sameKey(p.body))).slice(0, FILL_COUNT);
    }

    /** False while renderList shows a message (loading / error / login / deleted account) instead of rows — its checks, in its order. */
    function rowsShown() {
      if (state.tab === 'skills') return !!state.skills && state.skillsFresh;   // its own list — 내 프롬프트's loading / error do not apply
      if (state.status === 'loading' && !state.mine) return false;   // 「불러오는 중…」 on either tab (Codex R2-B1)
      if (state.status === 'error' || state.status === 'inactive' || state.status === 'login') return false;
      return state.tab === 'store' ? !!currentStore() : state.tab === 'team' ? !!state.team : !!state.mine;
    }

    /**
     * The rows of the open tab, as { p, kind: 'mine' | 'store' } — 내 프롬프트 may end with popular fill rows.
     * Empty while a message is shown: Enter must never insert a row the user cannot see (Codex R1-B1).
     */
    function visibleItems() {
      if (!rowsShown()) return [];
      const q = state.query.toLowerCase();
      // The sort runs after the search and the category chip, so 「분류 × 최신순」 is just the two together.
      if (state.tab === 'store') return sortRows((currentStore() || []).filter((p) => matches(p, q) && (!state.category || p.category === state.category)).map((p) => ({ p, kind: 'store' })));
      if (state.tab === 'team') return sortRows((state.team || []).filter((p) => matches(p, q)).map((p) => ({ p, kind: 'team' })));
      if (state.tab === 'skills') return (state.skills || []).map((x) => ({ ...x, title: x.name, body: x.description })).filter((p) => matches(p, q)).map((p) => ({ p, kind: 'skill' }));
      // Only 내 것 is sorted: the 「인기 프롬프트」 fill rows under them are a different group with its own heading,
      // and they stay last in the server's popular order (renderList reads that boundary to draw the heading).
      return sortRows((state.mine || []).filter((p) => matches(p, q)).map((p) => ({ p, kind: p.deleted ? 'undo' : p.id === state.sharingId && state.teamOrgs.length ? 'share' : 'mine' })))
        .concat(fillItems().filter((p) => matches(p, q)).map((p) => ({ p, kind: 'store' })));
    }

    function position(pp) {
      const a = (opts.anchor && opts.anchor()) || opts.getEditor();
      const r = a ? a.getBoundingClientRect() : { left: 16, top: innerHeight - 16, width: POPOVER_MAX_W, bottom: innerHeight - 16 };
      const w = Math.min(POPOVER_MAX_W, Math.max(POPOVER_MIN_W, r.width), innerWidth - 16);
      pp.style.width = w + 'px';
      pp.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
      // Below starts under the site's usage strip when one sits right under the composer (ChatGPT, Gemini): opening
      // below a centred composer covered it (deploy-1.56.4 batch R1-B1). Not under it → the anchor's own bottom.
      const s = opts.strip && opts.strip();
      const sr = s && s !== a ? s.getBoundingClientRect() : null;
      const belowEdge = sr && sr.height > 0 && sr.top >= r.top ? Math.max(r.bottom, sr.bottom) : r.bottom;
      // Above when the full height fits there, else the side with more room (a centred composer, a short window).
      const above = r.top >= POPOVER_MAX_H + POPOVER_GAP + VIEWPORT_MARGIN || r.top >= innerHeight - belowEdge;
      if (above) { pp.style.bottom = (innerHeight - r.top + POPOVER_GAP) + 'px'; pp.style.top = ''; }
      else { pp.style.top = (belowEdge + POPOVER_GAP) + 'px'; pp.style.bottom = ''; }
      // Never past the screen edge: only as tall as the room on its side of the anchor. A fixed height, not a cap:
      // sized to its rows, the box jumped every time a tab, chip or search changed how many rows there were.
      const room = (above ? r.top : innerHeight - belowEdge) - POPOVER_GAP - VIEWPORT_MARGIN;
      pp.style.height = Math.max(0, Math.min(POPOVER_MAX_H, room)) + 'px';
    }

    function renderList(list) {
      if (state.tab === 'skills') { renderSkills(list); return; }
      if (state.status === 'loading' && !state.mine) { list.appendChild(el('div', 'pp-msg', t('loading'))); return; }
      if (state.status === 'error') { list.appendChild(el('div', 'pp-msg', t('load_failed'))); return; }
      if (state.status === 'inactive') { list.appendChild(el('div', 'pp-msg', t('inactive'))); return; }
      if (state.status === 'login') {
        const m = el('div', 'pp-msg', t('login_text'));
        const b = el('button', 'pp-cta', t('login_btn'));
        b.type = 'button';
        b.addEventListener('click', () => { send({ op: 'open_login' }); close(); });
        m.appendChild(el('br')); m.appendChild(b);
        list.appendChild(m);
        return;
      }
      if (state.tab === 'store' && !currentStore()) {
        list.appendChild(el('div', 'pp-msg', t(state.storeStatus === 'error' ? 'load_failed' : 'loading')));
        return;
      }
      if (state.tab === 'team' && !state.team) {
        list.appendChild(el('div', 'pp-msg', t(state.teamStatus === 'error' ? 'load_failed' : 'loading')));
        return;
      }
      const items = visibleItems();
      if (!items.length) {
        const all = state.tab === 'mine' ? state.mine : state.tab === 'team' ? state.team : currentStore();
        list.appendChild(el('div', 'pp-msg', (all && all.length) ? t('no_match') : t(state.tab === 'mine' ? 'mine_empty' : state.tab === 'team' ? 'team_empty' : 'store_empty')));
        return;
      }
      if (state.tab === 'mine' && !liveMine().length && !state.query) list.appendChild(el('div', 'pp-note', t('mine_empty_short')));
      state.active = Math.max(0, Math.min(state.active, items.length - 1));
      const painters = [];
      items.forEach(({ p, kind }, i) => {
        if (state.tab === 'mine' && kind === 'store' && (i === 0 || items[i - 1].kind !== 'store')) list.appendChild(el('div', 'pp-sep', t('fill_head')));
        if (kind === 'undo' || kind === 'share') {
          // Selectable like any row (↑↓ shows where the keyboard is), with nothing to preview or insert (R1-B5).
          const u = kind === 'undo' ? undoRow(p) : shareRow(p);
          const paintUndo = (on) => { u.classList.toggle('on', on); if (on) showPreview(null); };
          paintUndo(i === state.active);
          painters.push(paintUndo);
          list.appendChild(u);
          return;
        }
        const row = el('div', 'pp-item' + (kind === 'mine' && p.id === state.newId ? ' new' : ''));
        row.setAttribute('role', 'option');
        const main = el('div', 'pp-main');
        const th = el('div', 'pp-th');
        th.appendChild(el('div', 'pp-t', p.title || ''));
        // Where it was saved (내 프롬프트) / its category (추천) — small, after the title.
        // `sourceLabel` comes from the background proxy (bg/constants.js PROVIDER_LABELS — the one copy of those names).
        const tag = kind === 'mine' ? p.sourceLabel : kind === 'team' ? (state.teamOrgs.length > 1 ? teamOrgName(p.org_id) : p.sourceLabel) : p.category;
        if (tag) th.appendChild(el('span', 'pp-tag', String(tag)));
        // 추천 rows added in the last NEW_DAYS: what 최신순 is there to find, marked so it is visible without sorting.
        if (kind === 'store' && isNewRow(p)) th.appendChild(el('span', 'pp-badge', t('badge_new')));
        main.appendChild(th);
        const body = el('div', 'pp-b');
        main.appendChild(body);
        row.appendChild(main);
        if (kind === 'store' || kind === 'team') {
          row.appendChild(kind === 'store' ? storeSide(p) : teamSide(p));
          row.appendChild(keepButton(p, kind));
        }
        else {
          if (state.teamOrgs.length) {
            const sh = el('button', 'pp-share');
            sh.type = 'button'; sh.title = t('share_team'); sh.setAttribute('aria-label', t('share_team'));
            sh.appendChild(icon(USERS_PATHS));
            sh.addEventListener('mousedown', (e) => e.preventDefault());
            sh.addEventListener('click', (e) => { e.stopPropagation(); state.sharingId = p.id; renderListOnly(); });
            row.appendChild(sh);
          }
          const del = el('button', 'pp-del');
          del.type = 'button'; del.title = t('del'); del.setAttribute('aria-label', t('del'));
          del.appendChild(icon(TRASH_PATHS));
          del.addEventListener('mousedown', (e) => e.preventDefault());
          del.addEventListener('click', (e) => { e.stopPropagation(); removeMine(p); });
          row.appendChild(del);
        }
        body.textContent = String(p.body || '').replace(/\s+/g, ' ').trim();
        const paint = (on) => {
          row.classList.toggle('on', on);
          row.setAttribute('aria-selected', on ? 'true' : 'false');
          if (on) showPreview(p);
        };
        paint(i === state.active);
        painters.push(paint);
        row.addEventListener('mouseenter', () => setActive(i));
        row.addEventListener('mousedown', (e) => e.preventDefault());   // keep the search box focused
        row.addEventListener('click', () => use(p, kind));
        list.appendChild(row);
      });
      // Hover moves the selection without rebuilding the list (a rebuild under the pointer would re-fire it).
      function setActive(i) {
        if (i === state.active) return;
        if (painters[state.active]) painters[state.active](false);
        state.active = i;
        if (painters[i]) painters[i](true);
      }
    }

    // ── 팀 스킬 (#2905) ────────────────────────────────────────────────────────────────────────
    const SKILL_FAIL_KEYS = { claude_login: 'skill_claude_login', tuner_login: 'skill_tuner_login', other_account: 'skill_other_account',
      check: 'skill_held', paused: 'skill_held', conflict: 'skill_held', unknown: 'skill_held', exists: 'skill_exists', linked_other: 'skill_exists',
      rejected: 'skill_rejected', pick_org: 'skill_pick_org' };

    function skillButtonLabel(p) {
      const row = state.skillRows[p.id] || {};
      if (row.busy) return { text: t('skill_adding'), off: true };
      const st = state.skillsTracked[p.id];
      // Still pressable: the copy may have been removed in claude.ai since — the add path checks and says 「이미 있어요」 or adds
      // it again (deploy-1.56.21 R1-B1).
      if (st === 'have') return { text: t('skill_have'), have: true };
      if (st === 'stale') return { text: t('skill_stale') };
      if (st === 'check' || st === 'paused') return { text: t('skill_check') };
      return { text: t('skill_add') };
    }

    function renderSkills(list) {
      if (!state.skills || !state.skillsFresh) { list.appendChild(el('div', 'pp-msg', t(state.skillsStatus === 'error' ? 'load_failed' : 'loading'))); return; }
      const items = visibleItems();
      if (!items.length && state.skills.length) { list.appendChild(el('div', 'pp-msg', t('no_match'))); return; }
      if (!items.length) {   // #3048: the team has none yet — the dashboard's template cards are one click away
        const box = el('div', 'pp-msg', t('skills_empty'));
        const go = el('button', 'pp-skill-btn pp-tpl-start', t('skills_tpl_start'));
        go.type = 'button';
        go.addEventListener('mousedown', (e) => e.preventDefault());
        go.addEventListener('click', (e) => {
          if (!e.isTrusted) return;   // the page's script cannot open tabs through us
          track('skills_entry', { src: 'picker_empty' });
          send({ op: 'open_skills', from: 'picker_empty', ...(teamIds().length ? { org: teamIds()[0] } : {}) }); close();
        });
        box.appendChild(el('br')); box.appendChild(go);
        list.appendChild(box);
        return;
      }
      state.active = Math.max(0, Math.min(state.active, items.length - 1));
      const painters = [];
      items.forEach(({ p }, i) => {
        const row = el('div', 'pp-item');
        row.setAttribute('role', 'option');
        const main = el('div', 'pp-main');
        const th = el('div', 'pp-th');
        th.appendChild(el('div', 'pp-t', p.name));
        if (p.holders > 0) th.appendChild(el('span', 'pp-tag', t('skill_holders', { n: p.holders })));
        main.appendChild(th);
        main.appendChild(el('div', 'pp-b', String(p.description || '').replace(/\s+/g, ' ').trim()));
        const r = state.skillRows[p.id];
        if (r && r.note) main.appendChild(el('div', 'pp-skill-note', r.note));
        if (r && Array.isArray(r.orgs) && r.orgs.length) {
          const orgs = el('div', 'pp-skill-orgs');
          for (const o of r.orgs) {
            const b = el('button', 'pp-skill-btn', o.org_name || o.org_id);
            b.type = 'button';
            b.addEventListener('mousedown', (e) => e.preventDefault());
            b.addEventListener('click', (e) => { e.stopPropagation(); if (e.isTrusted) addSkill(p, o.org_id); });
            orgs.appendChild(b);
          }
          main.appendChild(orgs);
        }
        row.appendChild(main);
        const lab = skillButtonLabel(p);
        const btn = el('button', 'pp-skill-btn' + (lab.have ? ' have' : ''), lab.text);
        btn.type = 'button'; btn.disabled = !!lab.off;
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', (e) => { e.stopPropagation(); if (e.isTrusted) addSkill(p); });
        row.appendChild(btn);
        const paint = (on) => { row.classList.toggle('on', on); row.setAttribute('aria-selected', on ? 'true' : 'false'); if (on) showPreview(p); };
        paint(i === state.active);
        painters.push(paint);
        row.addEventListener('mouseenter', () => { if (i === state.active) return; if (painters[state.active]) painters[state.active](false); state.active = i; paint(true); });
        row.addEventListener('mousedown', (e) => e.preventDefault());
        row.addEventListener('click', (e) => { if (e.isTrusted) addSkill(p); });
        list.appendChild(row);
      });
    }

    /**
     * 「claude.ai에 추가」 — the background runs the updater's add (it fetches the zip from our server, writes it to this
     * browser's claude.ai, starts tracking). One add per row at a time; the outcome stays on the row.
     */
    async function addSkill(p, orgId) {
      autoSkillsTab = false;   // R1-B2: adding from this tab = the member's choice
      const row = state.skillRows[p.id] || (state.skillRows[p.id] = {});
      if (row.busy || !state.skillsMe || !state.skillsFresh) return;
      row.busy = true; row.note = ''; row.orgs = null;
      if (isOpen()) renderListOnly();
      const r = await send({ op: 'skill_add', team_id: p.id, me: state.skillsMe, ...(orgId ? { org_id: orgId } : {}) });
      row.busy = false;
      if (destroyed) return;
      const reason = r && r.ok ? (r.already ? 'already' : 'added') : String((r && r.reason) || 'error').slice(0, 24);
      if (r && r.ok) {
        state.skillsTracked[p.id] = 'have';
        addDoneSeq[p.id] = skillsSeq;
        row.note = t(r.already ? 'skill_already' : 'skill_added');
        if (!r.already) toast(t('skill_added'));
      } else {
        row.note = t(SKILL_FAIL_KEYS[reason] || 'skill_failed');
        if (reason === 'pick_org' && Array.isArray(r.orgs)) row.orgs = r.orgs.filter((o) => o && typeof o.org_id === 'string').slice(0, 10);
      }
      track('skill_add_picker', { result: reason });
      if (isOpen()) renderListOnly();
    }

    /** 추천 categories of the current-language list, most used first (ties keep list order). */
    function categories() {
      const n = new Map();
      for (const p of currentStore() || []) if (p.category) n.set(p.category, (n.get(p.category) || 0) + 1);
      return [...n.keys()].sort((a, b) => n.get(b) - n.get(a));
    }

    /** The preview pane under the list: the chosen prompt in full, as it will be typed (null = empty, pane hidden). */
    function showPreview(p) {
      const pane = shadow && shadow.querySelector('.pp-prev');
      if (pane) pane.textContent = p ? String(p.body || '').trim() : '';
    }

    /** 추천 row's right side: 「N명」 only when someone used it, then ♡/♥ with the count only when there is one. */
    function storeSide(p) {
      const side = el('div', 'pp-side');
      const users = Number(p.users) || 0;
      if (users) side.appendChild(el('span', 'pp-meta', t('users_short', { n: users })));
      const likes = Number(p.likes) || 0;
      const like = el('button', 'pp-like' + (p.liked ? ' on' : ''), (p.liked ? '♥' : '♡') + (likes ? ' ' + likes : ''));
      like.type = 'button'; like.title = t('like'); like.setAttribute('aria-label', t('like'));
      like.addEventListener('mousedown', (e) => e.preventDefault());
      like.addEventListener('click', async (e) => {
        e.stopPropagation();
        const r = await send({ op: p.liked ? 'unlike' : 'like', id: p.id });
        if (r.ok && r.data) { p.liked = !!r.data.liked; p.likes = r.data.likes; render(); }
      });
      side.appendChild(like);
      return side;
    }

    function teamOrgName(id) { const o = state.teamOrgs.find((x) => x.id === id); return o ? o.name : ''; }

    /** 팀 row's right side: who shared it (the name before @; a sharer who left has none) and 「N명」 when someone used it. */
    function teamSide(p) {
      const side = el('div', 'pp-side');
      const who = p.mine ? t('team_by_me') : p.created_by ? String(p.created_by).split('@')[0] : t('team_by_gone');
      side.appendChild(el('span', 'pp-meta', who));
      const users = Number(p.users) || 0;
      if (users) side.appendChild(el('span', 'pp-meta', t('users_short', { n: users })));
      return side;
    }

    /** A 내 프롬프트 row asking where to share it: one team → [공유], several → one button per team. Never inserts. */
    function shareRow(p) {
      const row = el('div', 'pp-item pp-undo pp-share-row');
      const orgs = state.teamOrgs;
      row.appendChild(el('span', 'pp-main', orgs.length > 1 ? t('share_ask_many') : t('share_ask_one', { org: orgs[0].name })));
      const btn = (label, fn) => {
        const b = el('button', 'pp-undo-btn', label);
        b.type = 'button';
        b.disabled = sharing;   // a re-render mid-request must not offer a second share
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
        row.appendChild(b);
      };
      if (orgs.length > 1) for (const o of orgs) btn(o.name, () => shareTeam(p, o));
      else btn(t('share_btn'), () => shareTeam(p, orgs[0]));
      btn(t('cancel'), () => { state.sharingId = null; renderListOnly(); });
      return row;
    }

    /** Shares one of my prompts into `org`. The server answers the existing row for the same body (no second copy). */
    async function shareTeam(p, org) {
      if (sharing) return;
      sharing = true;
      renderListOnly();
      const r = await send({ op: 'team_share', body: { org_id: org.id, title: p.title, body: p.body, source: p.source } });
      sharing = false;
      if (destroyed) return;
      state.sharingId = null;
      let result;
      if (r.ok && r.data?.prompt) {
        const tp = r.data.prompt;
        if (state.team) state.team = [tp].concat(state.team.filter((x) => x.id !== tp.id));
        result = r.data.existing ? 'existing' : 'ok';
        toast(t(r.data.existing ? 'team_exists' : 'team_shared', { org: org.name }));
      } else {
        const limit = r.status === 409 && r.code === 'limit_reached';
        result = limit ? 'limit' : isLoginFailure(r) ? 'login' : 'error';
        toast(limit ? t('team_limit', { n: r.data?.limit ?? '' }) : t('team_share_failed'));
      }
      track('prompt_team_share', { result });
      if (isOpen()) render();
    }

    function icon(paths) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      for (const d of paths) { const path = document.createElementNS(SVG_NS, 'path'); path.setAttribute('d', d); svg.appendChild(path); }
      return svg;
    }

    // ── delete / undo ─────────────────────────────────────────────────────────────────────────
    /** The saved prompts that are not waiting in a 「삭제했어요 · 되돌리기」 row. */
    function liveMine() { return (state.mine || []).filter((p) => !p.deleted); }

    let undoTimer = null;
    function dropDeleted() {
      clearTimeout(undoTimer); undoTimer = null;
      if (state.mine && state.mine.some((p) => p.deleted)) { state.mine = liveMine(); if (isOpen()) renderListOnly(); }
    }

    /** Deletes on the server, then keeps the row as 「삭제했어요 · 되돌리기」 for UNDO_MS (or until the picker closes). */
    async function removeMine(p) {
      const id = p.id;
      if (removingIds.has(id) || deletedIds.has(id)) return;   // one request per prompt (R1-B3)
      removingIds.add(id);
      const r = await send({ op: 'remove', id });
      removingIds.delete(id);
      if (destroyed) return;
      // 404 = already gone (deleted in another tab / the dashboard): the same outcome as ours.
      if (!r.ok && r.status !== 404) { toast(t('delete_failed')); return; }
      deletedIds.add(id);
      // Out of `created` too: adoptMine would otherwise add it back from there on the next list answer.
      for (let k = created.length - 1; k >= 0; k--) if (created[k].id === id) created.splice(k, 1);
      if (state.newId === id) state.newId = null;
      if (!isOpen()) {   // closed before the answer: no 「되돌리기」 left to offer (R1-B4) — just gone
        if (state.mine) state.mine = state.mine.filter((x) => x.id !== id);
        return;
      }
      const row = state.mine && state.mine.find((x) => x.id === id);   // the current copy, whatever list it came from
      if (row) row.deleted = true;
      clearTimeout(undoTimer);
      undoTimer = setTimeout(dropDeleted, UNDO_MS);
      render();   // the tab count changes too
      track('prompt_delete', {});
    }

    function undoRow(p) {
      const row = el('div', 'pp-item pp-undo');
      row.appendChild(el('span', 'pp-main', t('deleted') + ' · ' + (p.title || '')));
      const b = el('button', 'pp-undo-btn', t('undo'));
      b.type = 'button';
      b.disabled = undoingIds.has(p.id);   // a re-render mid-request must not offer a second create (R1-B2)
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (undoingIds.has(p.id)) return;
        undoingIds.add(p.id);
        b.disabled = true;
        // A new row with the same title / body / source (the old id is gone on the server).
        const r = await send({ op: 'create', body: { title: p.title, body: p.body, source: p.source } });
        undoingIds.delete(p.id);
        if (destroyed) return;
        if (r.ok && r.data?.prompt) {
          const np = r.data.prompt;
          if (!created.some((x) => x.id === np.id)) created.push(np);
          if (state.mine) {
            // The server may answer a row already listed (saved again from 추천 while this offered 「되돌리기」 —
            // the same prompt, so `existing`): it takes this row's place, never shows twice (Codex picker-ux R1-B2).
            state.mine = state.mine.filter((x) => x.id !== np.id);
            const at = state.mine.findIndex((x) => x.id === p.id);
            if (at >= 0) state.mine[at] = np; else state.mine.unshift(np);
          }
          render();
        } else { if (b.isConnected) b.disabled = false; else renderListOnly(); toast(t('save_failed')); }
      });
      row.appendChild(b);
      return row;
    }

    function render() {
      if (!isOpen()) return;
      if (state.store && state.storeLang !== storeLang()) load();   // the language changed: fetch it (shown as loading meanwhile)
      const old = shadow.querySelector('.pp');
      const pp = el('div', 'pp' + (opts.isDark && opts.isDark() ? ' dark' : ''));
      pp.setAttribute('role', 'dialog');
      pp.setAttribute('aria-label', t('title'));
      const head = el('div', 'pp-head');
      const search = el('input', 'pp-search');
      search.type = 'search'; search.placeholder = t('search'); search.value = state.query;
      search.addEventListener('input', () => { autoSkillsTab = false; state.query = search.value; state.active = 0; renderListOnly(); });   // R1-B2: typing = using this tab
      search.addEventListener('keydown', onKey);
      head.appendChild(search);
      // Sorting (2026-12-08 user ask). Only a tab that has an order to choose (not 스킬); whether there is anything
      // to re-order right now is syncSort()'s call, from both render paths.
      const sortKeys = SORT_KEYS[state.tab];
      sortSel = null;
      if (sortKeys) {
        const sel = el('select', 'pp-sort');
        sel.setAttribute('aria-label', t('sort_label'));
        sel.title = t('sort_label');
        for (const k of sortKeys) {
          const o = el('option', '', t('sort_' + k));
          o.value = k;
          if (k === sortKey()) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('mousedown', (e) => e.stopPropagation());   // the row list must not take the click
        sel.addEventListener('change', () => {
          if (!sortKeys.includes(sel.value)) return;
          autoSkillsTab = false;                 // sorting = working in this tab (R1-B2)
          sortOnce = null;                       // #3305: their own pick replaces the bubble's one-visit order
          const tab = state.tab;
          sortChosen.add(tab);                   // a late first read must not undo this (R1-B2)
          state.sort[tab] = sel.value;
          state.active = 0;                      // the top row moved: select it, never a row that slid away
          // Only the tab just chosen on, and the background does the writing: pushing all three from this copy would
          // put our defaults over another page's choices (R1-B1).
          send({ op: 'prefs_sort', tab, sort: sel.value });
          track('prompt_sort', { tab, sort: sel.value });
          renderListOnly();                      // head kept, so the <select> keeps focus for the next choice
        });
        head.appendChild(sel);
        sortSel = sel;
      }
      const x = el('button', 'pp-x', '×');
      x.type = 'button'; x.title = t('close');
      x.addEventListener('click', close);
      head.appendChild(x);
      pp.appendChild(head);
      // One chip row instead of tabs (2026-10-25 user decision): 내 프롬프트 · 추천 · each 추천 category, visible the
      // moment the picker opens. A category chip = 추천 narrowed to it. Categories come with the 추천 list.
      const cats = categories();
      // Gone from the list, or chips not drawn (one category or none) — then nothing could undo the filter (R2-B1).
      if (state.category && (cats.length < 2 || !cats.includes(state.category))) state.category = '';
      const chips = el('div', 'pp-cats');
      const chip = (cls, label, on, pick) => {
        const b = el('button', cls + (on ? ' on' : ''), label);
        b.type = 'button';
        b.addEventListener('mousedown', (e) => e.preventDefault());   // keep the search box focused
        b.addEventListener('click', () => {
          autoSkillsTab = false;
          const was = state.tab;
          pick();
          if (state.tab !== was) sortOnce = null;   // #3305: leaving the tab the bubble opened ends its one-visit order
          state.active = 0;
          render();
        });   // a chip = the member's choice
        chips.appendChild(b);
        return b;
      };
      // #3048: a team member sees 「팀 스킬」 first (before 내 것 / 팀 / 추천).
      if (skillsTabOn()) {
        const skChip = chip('pp-cat pp-tab', t('tab_skills'), state.tab === 'skills', () => { state.tab = 'skills'; state.category = ''; track('skills_entry', { src: 'picker_chip' }); });
        if (state.skills.length) skChip.appendChild(el('span', 'pp-n', String(state.skills.length)));
      }
      const mineChip = chip('pp-cat pp-tab', t('tab_mine'), state.tab === 'mine', () => { state.tab = 'mine'; state.category = ''; });
      if (state.mine && liveMine().length) mineChip.appendChild(el('span', 'pp-n', String(liveMine().length)));
      if (state.teamOrgs.length) {
        const teamChip = chip('pp-cat pp-tab', t('tab_team'), state.tab === 'team', () => { state.tab = 'team'; state.category = ''; });
        if (state.team && state.team.length) teamChip.appendChild(el('span', 'pp-n', String(state.team.length)));
      }
      chip('pp-cat pp-tab', t('tab_store'), state.tab === 'store' && !state.category, () => { state.tab = 'store'; state.category = ''; });
      if (cats.length > 1) {
        chips.appendChild(el('span', 'pp-cats-sep'));
        for (const c of cats) chip('pp-cat', c, state.tab === 'store' && state.category === c, () => { state.tab = 'store'; state.category = c; });
      }
      pp.appendChild(chips);
      const list = el('div', 'pp-list');
      list.setAttribute('role', 'listbox');
      pp.appendChild(list);
      pp.appendChild(el('div', 'pp-prev'));
      const foot = el('div', 'pp-foot');
      const save = el('button', 'pp-link', t('save_current'));
      save.type = 'button';
      const ed = opts.getEditor();
      paintSave(save);
      save.addEventListener('pointerenter', () => paintSave(save));
      save.addEventListener('click', async () => {
        paintSave(save);   // judge the text as it is now
        if (save.dataset.note === 'saved' || save.dataset.note === 'dup') return;   // this exact text is saved
        if (save.dataset.note === 'login') { send({ op: 'open_login' }); close(); return; }
        save.disabled = true;
        const body = composerBody();
        const outcome = await saveText(body, 'composer', true);
        state.saveNote = { body, outcome };
        if (outcome === 'saved' || outcome === 'dup') { state.tab = 'mine'; state.query = ''; state.active = 0; }
        render();
      });
      const page = el('button', 'pp-link', t('open_page'));
      page.type = 'button';
      page.addEventListener('click', () => { send({ op: 'open_page' }); close(); });
      foot.appendChild(save); foot.appendChild(el('span', 'pp-hint', t(state.tab === 'skills' ? 'skill_hint' : 'hint_keys')));
      if (skillOrgs.length) {
        const skills = el('button', 'pp-link', t('team_skills'));
        skills.type = 'button';
        skills.addEventListener('click', (e) => {
          if (!e.isTrusted) return;   // the page's script cannot open tabs through us (Codex R1-B1)
          track('skills_entry', { src: 'picker' }); send({ op: 'open_skills', from: 'picker' }); close();
        });
        foot.appendChild(skills);
      }
      foot.appendChild(page);
      pp.appendChild(foot);
      if (old) old.replaceWith(pp); else shadow.appendChild(pp);
      renderList(list);   // attached first: the rows fill the preview pane through the shadow root
      syncSort();
      position(pp);
      // The chosen chip in view when the wrapped row scrolls — after position(): the popover's width (and so where the
      // chips wrap) is set there (Codex R1).
      const onChip = chips.querySelector('.on');
      if (onChip) chips.scrollTop = Math.max(0, onChip.offsetTop - chips.offsetTop - chips.clientHeight / 2 + onChip.offsetHeight / 2);
      const focused = shadow.activeElement;
      if (!focused || focused === document.body || !pp.contains(focused)) search.focus();
      const at = search.value.length; search.setSelectionRange(at, at);
    }

    let listenedEditor = null;   // the composer node our input listener is on (listenComposer)
    /**
     * The 「지금 입력 저장」 button for the CURRENT composer text: the outcome of the last save stays on it
     * while that text is unchanged. Repainted on every composer input while the picker is open (the user
     * can tab back to the composer and edit) — repaint only, never a full render (that would take focus).
     */
    function paintSave(save) {
      if (!save) return;
      const ed = opts.getEditor();
      const current = composerBody();
      const note = state.saveNote && state.saveNote.body === current ? state.saveNote.outcome : null;
      const done = note === 'saved' || note === 'dup';
      save.textContent = !note ? t('save_current') : done ? t(note === 'saved' ? 'saved_inline' : 'dup_inline')
        : note === 'login' ? t('save_login') : note === 'limit' ? t('limit', { n: state.limit })
        : note === 'empty' ? t('empty_input') : t('save_failed');
      save.classList.toggle('done', done);
      save.classList.toggle('err', !!note && !done);
      save.dataset.note = note || '';
      // Never locked by a past outcome: the composer may have been swapped by the site (our input listener
      // then sits on the old node), so a click/hover re-judges against the current text instead.
      // Not disabled for an empty input either: a swapped composer may hold text our listener never saw,
      // and a disabled button cannot be re-judged by keyboard. An empty click answers 「입력창이 비어 있어요」.
      save.disabled = state.status === 'login';
      if (isOpen() && ed !== listenedEditor) listenComposer(true);   // follow a swapped composer
    }

    // On the composer element only, and only while the picker is open — never a document/window input
    // listener (test/compare-privacy-guard.mjs [8]: content scripts leave the provider page alone).
    function onComposerInput() { if (shadow) paintSave(shadow.querySelector('.pp-link')); }
    function listenComposer(on) {
      if (listenedEditor) { listenedEditor.removeEventListener('input', onComposerInput); listenedEditor = null; }
      const ed = on && opts.getEditor();
      if (ed) { ed.addEventListener('input', onComposerInput); listenedEditor = ed; }
    }

    function renderListOnly() {
      const list = shadow.querySelector('.pp-list');
      if (!list) return render();
      list.textContent = '';
      showPreview(null);
      renderList(list);
      syncSort();
    }

    function onKey(e) {
      const items = visibleItems();
      if (e.key === 'Escape') { e.preventDefault(); close(); const ed = opts.getEditor(); if (ed) ed.focus(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter') autoSkillsTab = false;   // R1-B2: working in this tab
      // Clamped at 0 on an empty list too: -1 would leave rows that arrive later unselectable (Codex R1-B2).
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        state.active = Math.max(0, Math.min(items.length - 1, state.active + (e.key === 'ArrowDown' ? 1 : -1)));
        renderListOnly();
        const on = shadow.querySelector('.pp-item.on');
        if (on) on.scrollIntoView({ block: 'nearest' });   // the list follows the keyboard
        return;
      }
      const cur = items[state.active];
      if (e.key === 'Enter' && !e.isComposing && cur && cur.kind !== 'undo' && cur.kind !== 'share') {
        e.preventDefault();
        if (cur.kind === 'skill' && !e.isTrusted) return;   // a write to claude.ai: a real key press only, as the clicks
        use(cur.p, cur.kind);
      }
    }

    function onOutside(e) {
      if (host && !e.composedPath().includes(host)) close();
    }

    function isOpen() { return !!(shadow && shadow.querySelector('.pp')); }

    function open(src) {
      if (destroyed || !enabledOpt || !opts.getEditor()) return;
      endIntro('opened');   // opened another way (shortcut) while the spotlight is up
      rememberSelection();
      ensureHost();
      if (!isOpen()) { shadow.appendChild(el('div', 'pp')); }
      state.query = ''; state.active = 0;
      // #3048: a team member who keeps no prompts of their own opens on 「팀 스킬」 (the chip is first, too).
      // Before my prompts are known (the first open of a page) it is provisional: adoptMine takes it back if I have some.
      // R1-B3: still provisional until my list answers — unless this open IS the member's choice (the 팀 스킬 bubble, R2-B1)
      if (src === 'skills_nudge' || !(autoSkillsTab && !state.mine && state.tab === 'skills')) autoSkillsTab = false;
      if (src !== 'skills_nudge' && state.tab === 'mine' && skillOrgs.length && !(state.mine && liveMine().length)) { state.tab = 'skills'; autoSkillsTab = !state.mine; }
      openGen++;
      if (site === 'claude') state.skillsFresh = false;   // re-asked below (load) — not shown / acted on until then
      render();
      document.addEventListener('mousedown', onOutside, true);
      listenComposer(true);
      track('prompt_picker_open', { src });
      load();
      askSkillOrgs();
    }

    function close() {
      state.newId = null; state.saveNote = null; state.sharingId = null;
      sortOnce = null;                           // #3305: the bubble's order lasts for the visit it opened, no longer
      dropDeleted();
      const pp = shadow && shadow.querySelector('.pp');
      if (pp) pp.remove();
      document.removeEventListener('mousedown', onOutside, true);
      listenComposer(false);
    }

    /** The strip's bookmark chip (light DOM of the strip's shadow root — styled by the strip's CSS class). */
    // Bookmark glyphs (Feather/Lucide paths): the strip's picker = a bookmark, a message's save = bookmark-plus
    // → filled bookmark once saved — one picture links 「saved here」 to 「taken out there」. SVG, not emoji
    // (user feedback 2026-10-05: in-page UI wears the site's quiet line icons; #2551).
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const BOOKMARK_PATH = 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z';
    function bookmarkIcon(plus, filled) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', filled ? 'currentColor' : 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const paths = [BOOKMARK_PATH].concat(plus && !filled ? ['M12 7v6', 'M9 10h6'] : []);
      for (const d of paths) { const path = document.createElementNS(SVG_NS, 'path'); path.setAttribute('d', d); svg.appendChild(path); }
      return svg;
    }

    // ── first-visit spotlight ─────────────────────────────────────────────────────────────────
    // The first time the strip's chip is on screen on each site, a pulsing ring around it and a bubble above it
    // say what it is — once per site (2026-10-25 user request: 「처음 방문 때 눈에 띄게 한 번」). Drawn in our own
    // shadow host (never the site's DOM) and following the chip; gone on its click, the bubble's ×, or INTRO_SHOW_MS.
    let lastChip = null;            // the strip's newest chip (a re-render makes a new one)
    let introPhase = 'idle';        // idle → waiting → showing → done
    let introTries = 0, introTimer = null, introTrack = null, introRing = null, introBubble = null, introEditor = null;
    // The bubble sits over the composer's lower edge: typing ends it. On the composer element only — never a
    // document/window input listener (test/compare-privacy-guard.mjs [8]).
    const onIntroTyping = () => endIntro('typed');
    // On the composer's WRAPPER (opts.anchor — the box around the editor): an input from an editor the site swapped in
    // still bubbles up to it (R1-B3). Re-bound by the follow loop if the wrapper itself is replaced.

    /** Shown only when the chip is really visible: in the page, laid out, inside the viewport, tab in front. */
    function chipOnScreen() {
      const c = lastChip;
      if (!c || !c.isConnected || document.visibilityState !== 'visible') return false;
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
    }

    function maybeIntro() {
      if (introPhase !== 'idle' || destroyed || !enabledOpt) return;
      introPhase = 'waiting';
      introTimer = setTimeout(introWait, INTRO_DELAY_MS);
    }

    function introWait() {
      introTimer = null;
      if (destroyed) { introPhase = 'done'; return; }
      if (!enabledOpt) { introPhase = 'idle'; introTries = 0; return; }   // switched off: the next chip (if on again) retries
      if (!enabledKnown) {   // the stored switch not read yet: look again (counts as a try)
        if (++introTries < INTRO_WAIT_TRIES) introTimer = setTimeout(introWait, INTRO_DELAY_MS);
        else { introPhase = 'idle'; introTries = 0; }
        return;
      }
      if (!chipOnScreen() || isOpen()) {
        // Not yet (hidden tab, chip off screen, picker already open): look again a few times, then let the next chip retry.
        if (++introTries < INTRO_WAIT_TRIES) introTimer = setTimeout(introWait, INTRO_DELAY_MS);
        else { introPhase = 'idle'; introTries = 0; }
        return;
      }
      claimIntro();
    }

    // ── 팀 스킬 first nudge (#2905) ────────────────────────────────────────────────────────────
    // claude.ai, an account whose org has team skills and that has none of them yet: the same ring + bubble as the
    // chip's intro, once per browser (bg/prompts.js intro_claim 'claude_skills'), only after the chip's own intro is
    // over (never both at once). The bubble opens the picker on 「팀 스킬」.
    const NUDGE_KEY = 'claude_skills';
    let nudgePhase = 'idle', nudgeTries = 0, nudgeTimer = null;
    function nudgeWanted() {
      if (site !== 'claude' || destroyed || !enabledOpt || !Array.isArray(state.skills)) return false;
      if (!state.skills.length) return teamIds().length > 0;   // #3048: a team that has none yet (the list's own answer, batch R1-B2)
      return !state.skillsUnsure && !Object.keys(state.skillsTracked).length;
    }
    function maybeNudge() {
      if (nudgePhase !== 'idle' || !nudgeWanted()) return;
      nudgePhase = 'waiting';
      nudgeTimer = setTimeout(nudgeWait, INTRO_DELAY_MS);
    }
    function nudgeWait() {
      nudgeTimer = null;
      if (destroyed) { nudgePhase = 'done'; return; }
      if (!nudgeWanted()) { nudgePhase = 'idle'; nudgeTries = 0; return; }
      if (!enabledKnown || introPhase !== 'done' || !chipOnScreen() || isOpen()) {
        if (++nudgeTries < INTRO_WAIT_TRIES) nudgeTimer = setTimeout(nudgeWait, INTRO_DELAY_MS);
        else { nudgePhase = 'idle'; nudgeTries = 0; }
        return;
      }
      send({ op: 'intro_claim', site: NUDGE_KEY }).then((r) => {
        if (!r || !r.ok) { nudgePhase = 'done'; return; }   // shown before (any tab)
        if (destroyed) { send({ op: 'intro_release', site: NUDGE_KEY }); return; }
        if (!nudgeWanted() || introPhase !== 'done' || !chipOnScreen() || isOpen()) {
          send({ op: 'intro_release', site: NUDGE_KEY }); nudgePhase = 'waiting'; nudgeTimer = setTimeout(nudgeWait, INTRO_DELAY_MS); return;
        }
        nudgePhase = 'done';
        const none = !state.skills.length;
        showIntro({ title: none ? t('nudge_empty_title') : t('nudge_title', { n: state.skills.length }), body: t(none ? 'nudge_empty_body' : 'nudge_body'), by: false, event: 'skills_nudge',
          onClick: () => { state.tab = 'skills'; state.category = ''; open('skills_nudge'); } });
      });
    }

    // ── 새로 올라온 것 (#3305) ────────────────────────────────────────────────────────────────
    // A batch of new 추천 prompts gets ONE bubble — the same ring and bubble as the two above. It is the only way
    // the prompt library reaches someone who never opens the picker (2026-12-09 user ask; GA 2026-12-08: of 928
    // yearly users 57 had saved a prompt). What counts as new, how many are enough and how long since the last
    // bubble are all decided in the background (bg/prompts.js newsOp) — one writer, one copy of the rule. Here we
    // re-check only what the background cannot see: the chip on screen, a bubble already up, the picker open.
    let news = null;                  // the background's answer: { seen, min, cooldownOk, store: { max, n } }
    let newsAsked = false;
    let newsPhase = 'idle', newsTries = 0, newsTimer = null;

    function loadNews() {
      send({ op: 'news', lang: storeLang() }).then((r) => {
        if (destroyed || !r || !r.ok) return;
        news = r;
        maybeNews();
      });
    }

    /**
     * The 추천 batch to announce, or null: enough rows, newer than the mark this browser has — and counted in the
     * language shown NOW (R1-B2: 「5 new」 taken in Korean must never open the English list).
     */
    function storeNews() {
      const st = news.store;
      if (!st || st.lang !== storeLang()) return null;
      return st.n >= news.min && st.max > (Number(news.seen && news.seen.store) || 0)
        ? { source: 'store', max: st.max, n: st.n, lang: st.lang } : null;
    }

    /**
     * The 팀 스킬 batch (#3305) — counted HERE and not in the background, because the list this account reads lives
     * in this instance (the background's news op only ever fetches the 추천 dates). The rule stays the background's
     * all the same: it owns the floor (`news.floor.skills`, anchored there and never recomputed from the clock —
     * R1-B1), `max`/`n` go back with the claim, and it alone decides the cooldown, the mark and the lease.
     * `created_at` is when the skill was FIRST registered — an edit must never re-announce an old skill. An older
     * worker sends none, which is counted as 「not new」: a silent bubble beats announcing the whole list.
     */
    function skillsNews() {
      const floor = Number(news.floor && news.floor.skills) || 0;
      if (site !== 'claude' || !floor || !Array.isArray(state.skills) || !state.skills.length) return null;
      let max = 0, n = 0;
      for (const sk of state.skills) {
        const ts = Date.parse(sk && sk.created_at);
        if (!Number.isFinite(ts) || ts <= floor) continue;
        n += 1;
        if (ts > max) max = ts;
      }
      return n >= news.min ? { source: 'skills', max, n } : null;
    }

    /**
     * The one batch to announce, or null. Team skills win over 추천: a colleague's skill is rarer and closer to this
     * account than a curated row, and the cooldown is shared — whichever is picked here is the only bubble either
     * source gets for the next two weeks.
     */
    function newsBatch() {
      if (!news || !news.cooldownOk || !enabledOpt || destroyed) return null;
      return skillsNews() || storeNews();
    }

    function maybeNews() {
      if (newsPhase !== 'idle' || !newsBatch()) return;
      newsPhase = 'waiting';
      newsTimer = setTimeout(newsWait, INTRO_DELAY_MS);
    }

    function newsWait() {
      newsTimer = null;
      if (destroyed) { newsPhase = 'done'; return; }
      if (!newsBatch()) { newsPhase = 'idle'; newsTries = 0; return; }
      // After the chip's own intro and never over another bubble: introPhase is 'showing' for whichever one is up.
      if (!enabledKnown || introPhase !== 'done' || nudgePhase === 'waiting' || !chipOnScreen() || isOpen()) {
        if (++newsTries < INTRO_WAIT_TRIES) newsTimer = setTimeout(newsWait, INTRO_DELAY_MS);
        else { newsPhase = 'idle'; newsTries = 0; }
        return;
      }
      const batch = newsBatch();
      const sentAt = Date.now();
      send({ op: 'news_claim', source: batch.source, max: batch.max, n: batch.n }).then((r) => {
        if (!r || !r.ok) { newsPhase = 'done'; return; }   // another tab took this batch, or the background says no
        const token = r.token;
        const back = () => { send({ op: 'news_release', source: batch.source, token }); };
        if (destroyed) { back(); return; }
        // The lease we were granted may be gone by the time the yes gets here — a tab frozen or asleep through
        // its whole life. Another tab may have shown this batch meanwhile, so the yes says nothing any more
        // (R2-B1): hand it back and look again, which re-reads the mark and the cooldown.
        const stale = Date.now() - sentAt >= (Number(news && news.leaseMs) || 60000);
        // And it must still be the SAME batch: a language switch, another source winning or a list that answered
        // again during the round trip leaves a candidate with other numbers, which must never be announced with
        // the ones we claimed (R1-B2) — `n` included, since that is the number the bubble says (unit B R1-B2).
        const nowBatch = newsBatch();
        if (stale || !nowBatch || nowBatch.source !== batch.source || nowBatch.max !== batch.max
          || nowBatch.n !== batch.n || nowBatch.lang !== batch.lang
          || introPhase !== 'done' || !chipOnScreen() || isOpen()) {
          // Hidden, opened, stale or interrupted during the round trip: give the batch back, never spent unseen.
          back(); newsPhase = 'waiting'; newsTimer = setTimeout(newsWait, INTRO_DELAY_MS); return;
        }
        newsPhase = 'done';
        const skills = batch.source === 'skills';
        showIntro({ title: t(skills ? 'news_skills_title' : 'news_title', { n: batch.n }), body: t(skills ? 'news_skills_body' : 'news_body'),
          by: false, event: 'prompt_news', params: { source: batch.source },
          // 팀 스킬 needs no sort: the list already comes newest-updated first, so a just-registered skill is at the top.
          onClick: () => {
            state.category = '';
            if (skills) state.tab = 'skills';
            else { state.tab = 'store'; sortOnce = { tab: 'store', sort: 'new' }; }
            open('news');
          } });
        // Shown — only now does the batch count as spent (the claim held a lease, nothing more: R1-B1), and
        // only on our own lease (R2-B2).
        send({ op: 'news_shown', source: batch.source, max: batch.max, token });
      });
    }

    // 「Once per site」 across tabs and windows is decided in ONE place: the background (bg/prompts.js intro_claim)
    // checks-and-marks per site in a serialized queue, so of two tabs asking at once exactly one gets yes — per-tab
    // storage reads and writes kept leaving gaps (Codex R1-B1, R2-B1/B2). Asked only while the chip is on screen.
    function claimIntro() {
      send({ op: 'intro_claim', site }).then((r) => {
        if (!r || !r.ok) { introPhase = 'done'; return; }   // already shown somewhere (or no background)
        if (destroyed) { send({ op: 'intro_release', site }); return; }   // re-injected meanwhile: let the next instance show it (R2-B3)
        // Hidden / opened during the round trip: give it back and wait again (R3 후속) — never shown unseen.
        if (!enabledOpt || !chipOnScreen() || isOpen()) { send({ op: 'intro_release', site }); introPhase = 'waiting'; introTimer = setTimeout(introWait, INTRO_DELAY_MS); return; }
        showIntro();
      });
    }

    // What the bubble on screen is — the chip's intro (default) or the 팀 스킬 nudge: its text, GA event and click.
    let introCfg = null;
    function showIntro(cfg) {
      introCfg = cfg || { title: t('intro_title'), body: t('intro_body'), by: true, event: 'prompt_intro', onClick: () => open('intro') };
      introPhase = 'showing';
      ensureHost();
      introRing = el('div', 'pp-ring');
      introBubble = el('div', 'pp-intro');
      introBubble.setAttribute('role', 'status');
      introBubble.appendChild(el('b', null, introCfg.title));
      introBubble.appendChild(el('span', null, introCfg.body));
      if (introCfg.by) introBubble.appendChild(el('span', 'pp-intro-by', INTRO_BY));   // who made it (2026-10-25 user request)
      const x = el('button', 'pp-intro-x', '×');
      x.type = 'button'; x.title = t('close'); x.setAttribute('aria-label', t('close'));
      x.addEventListener('click', (e) => { e.stopPropagation(); endIntro('closed'); });
      introBubble.appendChild(x);
      introBubble.addEventListener('mousedown', (e) => e.preventDefault());   // keep the composer's caret
      introBubble.addEventListener('click', () => { const go = introCfg.onClick; endIntro('clicked'); rememberSelection(); go(); });
      shadow.appendChild(introRing);
      shadow.appendChild(introBubble);
      placeIntro();
      introTrack = setInterval(placeIntro, INTRO_TRACK_MS);
      bindIntroEditor();
      introTimer = setTimeout(() => endIntro('timeout'), INTRO_SHOW_MS);
      track(introCfg.event, { ...(introCfg.params || {}), action: 'shown' });
    }

    /** Ring on the chip, bubble above it (below when there is no room), its arrow pointing at the chip. */
    function placeIntro() {
      if (!introRing || !introBubble) return;
      bindIntroEditor();   // the site may have swapped the composer since (R1-B3)
      const c = lastChip;
      const r = c && c.isConnected ? c.getBoundingClientRect() : null;
      const shown = !!(r && r.width > 0);
      introRing.style.display = introBubble.style.display = shown ? '' : 'none';
      if (!shown) return;
      Object.assign(introRing.style, { left: (r.left - INTRO_RING_PAD) + 'px', top: (r.top - INTRO_RING_PAD) + 'px',
        width: (r.width + 2 * INTRO_RING_PAD) + 'px', height: (r.height + 2 * INTRO_RING_PAD) + 'px' });
      const bw = introBubble.offsetWidth, bh = introBubble.offsetHeight;
      const left = Math.max(VIEWPORT_MARGIN, Math.min(r.left + r.width / 2 - bw / 2, innerWidth - bw - VIEWPORT_MARGIN));
      const above = r.top - bh - INTRO_GAP >= VIEWPORT_MARGIN;
      introBubble.style.left = left + 'px';
      introBubble.style.top = (above ? r.top - bh - INTRO_GAP : r.bottom + INTRO_GAP) + 'px';
      introBubble.classList.toggle('below', !above);
      introBubble.style.setProperty('--ax', (r.left + r.width / 2 - left) + 'px');
    }

    function bindIntroEditor() {
      const ed = (opts.anchor && opts.anchor()) || opts.getEditor();
      if (ed === introEditor) return;
      if (introEditor) introEditor.removeEventListener('input', onIntroTyping);
      introEditor = ed;
      if (ed) ed.addEventListener('input', onIntroTyping);
    }

    function endIntro(action) {
      if (introPhase !== 'showing') return;
      introPhase = 'done';
      clearTimeout(introTimer); clearInterval(introTrack); introTimer = introTrack = null;
      if (introEditor) { introEditor.removeEventListener('input', onIntroTyping); introEditor = null; }
      if (introRing) introRing.remove();
      if (introBubble) introBubble.remove();
      introRing = introBubble = null;
      if (!destroyed) track(introCfg ? introCfg.event : 'prompt_intro', { ...((introCfg && introCfg.params) || {}), action });
      introCfg = null;
    }

    function button(className) {
      const b = el('button', className);
      b.appendChild(bookmarkIcon(false, false));
      b.appendChild(el('span', 'ct-prompt-btn-label', t('btn_label')));
      b.type = 'button';
      b.title = t('btn_tip', { key: shortcut() });
      b.setAttribute('aria-label', t('btn_tip', { key: shortcut() }));
      b.addEventListener('mousedown', (e) => { e.preventDefault(); rememberSelection(); });   // keep the caret
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); endIntro('clicked'); if (isOpen()) close(); else open('button'); });
      lastChip = b;
      maybeIntro();
      if (!newsAsked) { newsAsked = true; loadNews(); } else if (news) maybeNews();
      return b;
    }

    /** A bookmark-plus that saves a sent message — `getEl()` answers its bubble at click time (the per-message rows). */
    function starButton(className, getEl) {
      const b = el('button', className);
      b.appendChild(bookmarkIcon(true, false));
      b.type = 'button';
      b.title = t('star_tip');
      b.setAttribute('aria-label', t('star_tip'));
      b.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (b.disabled) return;
        b.disabled = true;
        const outcome = await saveText(blockText(getEl()), 'msg_row');
        b.disabled = false;
        if (outcome === 'saved' || outcome === 'dup') {
          b.replaceChildren(bookmarkIcon(true, true));
          b.title = t('star_done'); b.setAttribute('aria-label', t('star_done')); b.dataset.saved = '1';
        }
      });
      return b;
    }

    // The keyboard shortcut. Removed by destroy(): a strip superseded by a re-injection in the SAME live
    // extension context (ChatGPT / Gemini re-register) would otherwise open a second picker (Codex S2 R1-B1).
    // 「Claude / ChatGPT / Gemini」 on our prompt pages (#2584): the background opened this tab and offers the text
    // until we take it. Not gated on enabledOpt — that option hides the chip; the user asked for this either way
    // (2026-10-26). Never sent: the user reads it in the composer and presses send. The page already copied it,
    // so the fallback toast can say 「paste」.
    let webDone = false, webTries = 0;
    const onPage = (url) => { try { const u = new URL(url); return u.origin === location.origin && u.pathname === location.pathname; } catch { return false; } };
    function insertFromWeb(text, url, reply) {
      if (webDone) { reply({ ok: true }); return; }   // a retried offer after our answer was lost
      if (!onPage(url)) { reply({ ok: false, retry: true }); return; }   // another page: not ours to type into — the background waits (R1-B3)
      const ed = opts.getEditor();
      if (!ed) { reply({ ok: false, retry: true }); return; }
      state.range = null;                              // a fresh composer: at the end
      if (insertText(text)) {
        webDone = true;
        reply({ ok: true });
        track('prompt_insert', { kind: 'web', result: 'ok' });
        // Only a composer the SITE replaced (a new element, still empty, same page) gets it again — the user
        // clearing it or sending it (→ another URL) leaves it alone (Codex R1-B4).
        setTimeout(() => {
          const now = opts.getEditor();
          if (!destroyed && now && now !== ed && onPage(url) && !squash(composerText(now))) insertText(text);
        }, WEB_RECHECK_MS);
        return;
      }
      webTries += 1;
      const last = webTries >= WEB_INSERT_TRIES;
      reply({ ok: false, retry: !last });
      if (last) {
        webDone = true;
        toast(t('inserted_fallback'));
        track('prompt_insert', { kind: 'web', result: 'fallback_clipboard' });
      }
    }

    function onRuntimeMessage(m, _sender, sendResponse) {
      if (!destroyed && m && m.type === INSERT_MSG && typeof m.text === 'string') { insertFromWeb(m.text, m.url, sendResponse); return false; }
      if (!destroyed && enabledOpt && m && m.type === OPEN_MSG && document.visibilityState === 'visible') {
        if (isOpen()) close(); else open('shortcut');
      }
      return false;
    }
    try { chrome.runtime.onMessage.addListener(onRuntimeMessage); } catch { /* context dead */ }
    // The extension's language changed while the picker is open (Codex R1-B1): load() drops a list of the old
    // language and asks again — also after a failed 추천 load, which left no list to compare (R2-B1) — then redraw.
    // On the next task, so the strip's own onChanged has already updated opts.lang(). Removed by destroy() too.
    function onStorageChanged(changes, area) {
      if (!destroyed && area === 'sync' && changes.promptButtonEnabled) { enabledChangeSeen = true; enabledKnown = true; setEnabled(changes.promptButtonEnabled.newValue !== false); }
      if (!destroyed && area === 'sync' && changes.lang && isOpen()) setTimeout(() => { if (!destroyed && isOpen()) { load(); render(); } }, 0);
      // #3305 R1-B2: the counts were taken in the old language — drop them and ask again, open or not.
      if (!destroyed && area === 'sync' && changes.lang) {
        news = null;
        clearTimeout(newsTimer); newsTimer = null;
        newsPhase = 'idle'; newsTries = 0;
        setTimeout(() => { if (!destroyed && newsAsked) loadNews(); }, 0);
      }
    }
    try { chrome.storage.onChanged.addListener(onStorageChanged); } catch { /* context dead */ }

    /** For the strip's teardown: closes, stops listening, and leaves its chips inert. */
    function setEnabled(on) {
      if (on === enabledOpt) return;
      enabledOpt = on;
      if (!on) { endIntro('disabled'); close(); }
      if (opts.onEnabledChange) { try { opts.onEnabledChange(); } catch { /* the strip's own problem */ } }
    }
    try {
      loadPrefs();
      chrome.storage.sync.get({ promptButtonEnabled: true }, (cfg) => {
        void chrome.runtime.lastError;
        if (destroyed || enabledChangeSeen) return;   // a change already told us the newer value
        enabledKnown = true;
        setEnabled(!cfg || cfg.promptButtonEnabled !== false);
        // The spotlight may have given up waiting for this answer (slow read): start it again for the chip on screen (R2-B1).
        if (enabledOpt && lastChip && introPhase === 'idle') maybeIntro();
      });
    } catch { /* context dead */ }
    function enabled() { return enabledOpt; }

    function destroy() {
      destroyed = true;
      tail = null;
      endIntro('destroyed');
      clearTimeout(introTimer);
      clearTimeout(newsTimer);
      close();
      try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch { /* context dead */ }
      try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context dead */ }
    }

    return { button, starButton, open, close, destroy, enabled, saveText, isOpen };
  }

  globalThis.__ctPromptPicker = { create, OPEN_MSG, HOST_ID };
})();
