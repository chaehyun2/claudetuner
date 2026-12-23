// Usage-limit reset pass cards (#2092 P2). Moved out of bg/notifications.js (#3389).
import { PROVIDER_LABELS, RP_NOTIFY_DEFAULTS } from './constants.js';
import { bt } from './i18n.js';
import { readHistory } from './usage-history-db.js';
import { blockedSlotsOf, clearNowCall, holdsAny, isPassCount, MODEL_PASS_KIND, orgHistory, passKindClears, pastWeeklyBlocks, resetPassLiveView, resetPassSiteUrl, RESET_PASS_TICKETS_MAX } from './reset-pass-model.js';
import { SITE_ORIGINS } from '../vendor-ai/sites.js';
import { chatgptPaceWindows, expiringPassPays, RP_AUTO_LAST_CHANCE_MS, RP_TELL_MIN_USED } from './reset-pass-auto-policy.js';
import { slackDedupKey, slackDay } from './slack-forward.js';
import { inNudgeQuietHours, logNotification, createCountedNotification, DAY_MS } from './notifications.js';

// === Usage-limit reset pass notifications (#2092 P2) ===
//
// Three cards, each about ONE org's passes (docs/plans/usage-reset-passes.md §3 P2):
//   rp-expiry  an unused pass expires within RP_EXPIRY_LEAD_MS and using it NOW is worth it
//              (expiringPassWorthUsing) — once per pass, whenever inside that stretch it becomes so.
//              No earlier 「heads-up」 card (user decision 2026-12-23): 3 days ahead there was nothing
//              to do, and the phone app it was mirrored to said 「keep it」.
//   rp-limit   a window is at its limit AND clearNowCall says a pass should clear it now — once per
//              window cycle (the blocked windows' resets_at)
//   rp-new     a pass we had not seen before for this org — never on the first observation (an
//              install or upgrade that finds passes already held seeds silently)
// Clicking any of them opens the provider's usage settings (resetPassSiteUrl) — a deep link where
// the user spends a pass themselves. We never spend one.
//
// Every collected org is checked, not only the pinned one checkUsageAlerts reads: a ChatGPT pass or
// a second Claude org's pass is just as lost when it expires unseen. The limit card is still the
// 100% path — blockedSlotsOf is the same `>= 100` reading every reset-pass surface uses.
//
// 🔴 The 「clear it now」 call is clearNowCall, the one every surface uses (batch review 1.55.2:
// surfaces that judged on their own contradicted each other). Same inputs as the overview badge:
// the org's own fields and its own history rows (orgHistory, legacy rows for the Claude primary).
//
// The ids are FIXED per family and org (#1132): a second limit cycle replaces the first. Dedup lives in
// storage.local (RP_NOTIFY_STATE_KEY), written BEFORE the cards are created, so a service-worker restart
// can skip a card but never repeat one — the ordering the auth ladder chose for the same reason.
//
// Quiet hours (the nudge window, 22:00–08:00 local) DEFER these cards rather than drop them: nothing
// is marked while quiet, so a pass still expiring / a limit still blocked in the same cycle / a new
// pass still held is announced on the first collection after the window. Not budgeted: they are
// about the user's own passes, not re-engagement.
const RP_NOTIFY_STATE_KEY = 'rpNotifyState';
// A pass is announced only this close to its expiry — the app's and auto-use's own 「last chance」. Longer than
// the quiet window, so a pass lapsing overnight is due before 22:00; lapsed tickets are dropped before any
// card is decided (rpTicketCounts). 🪤 A pass FIRST observed during quiet hours that lapses before
// NUDGE_QUIET_END_HOUR is never warned: no earlier cycle knew it.
export const RP_EXPIRY_LEAD_MS = RP_AUTO_LAST_CHANCE_MS;
const RP_EXPIRY_TAG = 'due';
// Tags of versions up to 1.59.29: a pass their 24-hour card announced is not announced again.
const RP_EXPIRY_OLD_TAG = '1d';
const ACCOUNT_KINDS = ['full', 'five_hour', 'weekly'];
// The app's STALE_AFTER_MINUTES (shared/presentation/rules.ts).
export const RP_READING_MAX_AGE_MS = 90 * 60 * 1000;

/**
 * Would using this expiring pass now give the person something back? Never true where the app's pass screen
 * says 「keep it」 (shared/presentation/rules.ts passAdvice). Claude: only a pass the site lets them use now,
 * on a window (or, for a model pass, a model limit) used at least RP_TELL_MIN_USED percent. ChatGPT: the pace
 * rule. Unknown, or read longer ago than the app calls current (an org kept from an earlier collection) → false:
 * the next good reading decides.
 */
export function expiringPassWorthUsing(provider, kind, live, org, now) {
  if (!(now - Number(live?.observed_at) <= RP_READING_MAX_AGE_MS)) return false;
  if (provider === 'chatgpt') return expiringPassPays(provider, kind, chatgptPaceWindows(org), now);
  // The site names usable passes only as counts: unless every held one is usable, the expiring one may not be, and
  // the person would spend another pass (the app's passUsable says 「unclear」 there).
  const kinds = kind === MODEL_PASS_KIND ? [MODEL_PASS_KIND] : ACCOUNT_KINDS;
  const usable = live?.usable_by_kind || {};
  if (!(usable[kind] > 0) || !kinds.every((k) => (usable[k] || 0) >= (live.by_kind?.[k] || 0))) return false;
  if (kind === MODEL_PASS_KIND) {
    return (Array.isArray(org?.additionalLimits) ? org.additionalLimits : [])
      .some((l) => l && l.name === live.model_name && typeof l.used === 'number' && l.used >= RP_TELL_MIN_USED);
  }
  const one = (used, resetsAt) => ({ used, resetsAtMs: Date.parse(resetsAt || '') });
  return expiringPassPays(provider, kind, { seven_day: one(org?.d7, org?.resetsAt7d), five_hour: one(org?.h5, org?.resetsAt5h) }, now);
}

/** The soonest expiry among the passes that clear every blocked slot, or null. */
function rpClearingExpiry(live, blocked, now) {
  const at = (Array.isArray(live?.tickets) ? live.tickets : [])
    .filter((t) => passKindClears(t.kind, blocked) && (live.usable_by_kind?.[t.kind] || 0) > 0)
    .map((t) => Date.parse(t.expires_at)).filter((ms) => ms > now);
  return at.length ? Math.min(...at) : null;
}
// Two resets_at readings this close are the same window cycle (providers jitter by seconds).
const RP_LIMIT_SAME_CYCLE_TOL_MS = 30 * 60 * 1000;
// An org not observed for this long is forgotten (a re-appearing org seeds silently again).
const RP_STATE_TTL_MS = 30 * DAY_MS;
const RP_NOTIF_FAMILIES = ['rp-expiry-', 'rp-limit-', 'rp-new-', 'rp-auto-'];

/** The provider's usage-settings URL for a reset-pass card id, or null for any other id. */
export function resetPassNotifUrl(notifId) {
  const id = String(notifId || '');
  const fam = RP_NOTIF_FAMILIES.find((f) => id.startsWith(f));
  if (!fam) return null;
  return resetPassSiteUrl(id.slice(fam.length).split('-')[0], SITE_ORIGINS);
}

/**
 * `{ "kind|expires_at": count }` of the passes held and still valid at `now`, or null when the kinds
 * are not known. Lapsed tickets go here, so no card — new or expiry — is decided from a pass a stale
 * summary still lists (Codex 4R: a deferred 「new pass」 card after the pass lapsed overnight).
 */
function rpTicketCounts(rp, now) {
  if (rp.kinds_known !== true || !Array.isArray(rp.tickets)) return null;
  const out = {};
  for (const t of rp.tickets) {
    if (!t || typeof t.kind !== 'string' || typeof t.expires_at !== 'string') continue;
    if (!(Date.parse(t.expires_at) > now)) continue;
    const k = `${t.kind}|${t.expires_at}`;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/**
 * Passes in this observation that the previous one did not hold. Per pass (kind + expiry) when both
 * sides list every pass — so a pass used and another received between two cycles still counts —
 * else by the total. Tickets are capped at RESET_PASS_TICKETS_MAX: past the cap an expiring pass
 * lets the next one into the list, which would read as new, so a capped list uses the total too.
 */
function rpNewPassCount(prev, n, tickets) {
  const listed = (count) => isPassCount(count) && count <= RESET_PASS_TICKETS_MAX;
  if (prev.t && typeof prev.t === 'object' && tickets && listed(prev.n) && listed(n)) {
    let fresh = 0;
    for (const [k, c] of Object.entries(tickets)) fresh += Math.max(0, c - (Number(prev.t[k]) || 0));
    return fresh;
  }
  return Math.max(0, n - prev.n);
}

function rpMinCounts(a, b) {
  const out = {};
  for (const k of Object.keys(a)) if (b[k]) out[k] = Math.min(a[k], b[k]);
  return out;
}

const rpPad = (x) => String(x).padStart(2, '0');
function rpDate(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${rpPad(d.getHours())}:${rpPad(d.getMinutes())}`;
}

/**
 * Same cycle when every blocked slot's refill time matches the one we last notified for. A refill
 * time we did not know was stored as `now + nominal window` (rpLimEnd) and flagged in `guessed`:
 * an unknown refill is the same cycle while that guess is still ahead, and a refill that becomes
 * known is the same cycle when it falls inside the guessed window (Codex 2R) — never re-fire per
 * collection, never re-fire on the unknown → known transition.
 */
function rpSameCycle(prevLim, guessed, lim, now) {
  if (!prevLim || typeof prevLim !== 'object') return false;
  return Object.entries(lim).every(([slot, end]) => {
    const was = prevLim[slot];
    if (!Number.isFinite(was)) return false;
    if (end === null) return was > now;
    if (guessed && guessed[slot]) return end <= was + RP_LIMIT_SAME_CYCLE_TOL_MS;
    return Math.abs(was - end) <= RP_LIMIT_SAME_CYCLE_TOL_MS;
  });
}

const RP_SLOT_SPAN_MS = { five_hour: 5 * 60 * 60 * 1000, seven_day: 7 * DAY_MS };
/** The refill time to remember for a slot: the reported one, else now + its nominal window. */
const rpLimEnd = (slot, end, now) => (end === null ? now + (RP_SLOT_SPAN_MS[slot] || RP_SLOT_SPAN_MS.seven_day) : end);

/** How many passes an expiry mark announced — a count, or 1.55.8's `1` / `true`; anything else is none. */
function rpExpMarked(v) {
  if (v === true) return 1;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * A card the browser did not show (revoked permission, OS block) must not stay marked as shown —
 * its dedup was written before create(), so take back exactly what that card marked and let the
 * next cycle try again (Codex 1R). Never throws.
 */
async function rpUndoCard(c) {
  try {
    const { [RP_NOTIFY_STATE_KEY]: st = {} } = await chrome.storage.local.get({ [RP_NOTIFY_STATE_KEY]: {} });
    const e = st && st[c.key];
    // Only the cycle that marked it is undone: a later cycle has rewritten the entry from its own
    // observation, and reverting that would replay a card it showed (Codex 2R).
    if (!e || typeof e !== 'object' || e.at !== c.at) return;
    if (c.fam === 'expiry') {
      for (const [m, was] of c.undo.marks) {
        if (!e.exp) continue;
        if (was === null) delete e.exp[m]; else e.exp[m] = was;
      }
    }
    else if (c.fam === 'limit') { e.lim = c.undo.lim; e.limU = c.undo.limU; }
    else { e.n = c.undo.n; e.t = c.undo.t; }
    await chrome.storage.local.set({ [RP_NOTIFY_STATE_KEY]: st });
  } catch { /* best effort: the worst case is the pre-fix behaviour, one card missed */ }
}

/**
 * Decide and show the reset-pass cards for every collected org. Called once per collection cycle
 * (background.js, after every provider merged). Local data only.
 */
export async function checkResetPassNotifications(now = Date.now(), autoHandled = null) {
  const prefs = await chrome.storage.sync.get(RP_NOTIFY_DEFAULTS);
  const local = await chrome.storage.local.get({ collectedOrgs: [], [RP_NOTIFY_STATE_KEY]: {} });
  const orgs = Array.isArray(local.collectedOrgs) ? local.collectedOrgs : [];
  const raw = local[RP_NOTIFY_STATE_KEY];
  const state = {};
  // Storage is not a type system: keep only entries of the right shape that are still fresh.
  for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (v && typeof v === 'object' && Number.isFinite(v.at) && now - v.at < RP_STATE_TTL_MS) state[k] = v;
  }
  const quiet = inNudgeQuietHours(now);
  const cards = [];
  let history = null;
  for (const org of orgs) {
    const provider = (org && org.provider) || 'claude';
    const rp = org && org.resetPasses;
    // 「모름」 (known:false) leaves the state untouched: seeding it as zero passes would announce
    // every held pass as new the moment the summary is readable again.
    if (!org || !org.uuid || rp?.known !== true || !isPassCount(rp.available)) continue;
    if (!resetPassSiteUrl(provider, SITE_ORIGINS)) continue;
    const key = `${provider}:${org.uuid}`;
    const prev = state[key] && isPassCount(state[key].n) ? state[key] : null;
    // Every card below reads `live`, never `rp` (resetPassLiveView).
    const view = resetPassLiveView(rp, now);
    const live = view.rp;
    const tickets = rpTicketCounts(live, now);
    const cur = { at: now, n: live.available, t: tickets, exp: {}, lim: prev?.lim ?? null };
    // Name the org only when this service has more than one card — the label the overview's
    // account-switch note uses the same count for.
    const sameProvider = orgs.filter((o) => ((o && o.provider) || 'claude') === provider).length;
    const service = PROVIDER_LABELS[provider] || provider;
    const label = sameProvider >= 2 && org.name ? `${service} · ${org.name}` : service;
    const tail = `${provider}-${org.uuid}`;

    // ── new pass ── (no `prev` = first sight of this org: seed silently)
    if (prev && prefs.notifyRpNew === true && (view.stale || !view.expiryKnown)) {
      // Only a summary whose every pass has a known, unexpired expiry may say what is new. A stale
      // one, or one without ticket detail (ChatGPT before its detail read — fetched when the count
      // changes), could be announcing a pass that already lapsed (Codex 5R·6R): keep the last good
      // observation, and the next summary with detail decides — late, never about a lapsed pass.
      cur.n = prev.n;
      cur.t = prev.t ?? null;
    } else if (prev) {
      const fresh = rpNewPassCount(prev, live.available, tickets);
      if (fresh > 0 && prefs.notifyRpNew === true && quiet) {
        // Deferred: remember only what went AWAY, so the new pass still reads as new after quiet hours.
        cur.n = Math.min(prev.n, live.available);
        cur.t = prev.t && tickets ? rpMinCounts(prev.t, tickets) : (prev.t ?? null);
      } else if (fresh > 0 && prefs.notifyRpNew === true) {
        cards.push({ fam: 'new', key, at: now, provider, tail, label, fresh, held: live.available, undo: { n: prev.n, t: prev.t ?? null } });
      }
      // Toggle off: the state follows silently, so turning it on later does not replay old passes.
    }

    // ── expiry ──
    const prevExp = prev && prev.exp && typeof prev.exp === 'object' ? prev.exp : {};
    for (const [k, v] of Object.entries(prevExp)) {
      const exp = Date.parse(k.split('|')[1] || '');
      if (Number.isFinite(exp) && exp > now) cur.exp[k] = v;
    }
    if (prefs.notifyRpExpiry === true && tickets && !quiet) {
      let count = 0, earliest = Infinity;
      const marks = [];
      for (const [k, c] of Object.entries(tickets)) {
        const exp = Date.parse(k.split('|')[1] || '');
        if (!Number.isFinite(exp) || exp <= now) continue;
        if (exp - now > RP_EXPIRY_LEAD_MS) continue;
        // A mark holds how many passes of that kind and expiry were announced (1.55.8 stored `1`, the
        // same reading): one more pass with the very same expiry is announced too (1.55.9 batch review).
        const m = `${k}|${RP_EXPIRY_TAG}`;
        if (Math.max(rpExpMarked(cur.exp[m]), rpExpMarked(cur.exp[`${k}|${RP_EXPIRY_OLD_TAG}`])) >= c) continue;
        if (!expiringPassWorthUsing(provider, k.split('|')[0], live, org, now)) continue;
        marks.push([m, cur.exp[m] ?? null]);
        cur.exp[m] = c;
        count += c;
        earliest = Math.min(earliest, exp);
      }
      if (count) cards.push({ fam: 'expiry', key, at: now, provider, tail, label, count, earliest, undo: { marks } });
    }

    // ── limit reached + a pass clears it now ──
    // `lim` = per slot, the refill time of the cycle we last announced. Kept while the block lifts
    // and returns (100 → 99 → 100 is one cycle — Codex 1R); only refill times already past go.
    const prevLim = prev && prev.lim && typeof prev.lim === 'object' ? prev.lim : null;
    const prevGuessed = prev && prev.limU && typeof prev.limU === 'object' ? prev.limU : {};
    cur.lim = {};
    cur.limU = {};
    for (const [sl, end] of Object.entries(prevLim || {})) {
      if (!Number.isFinite(end) || end + RP_LIMIT_SAME_CYCLE_TOL_MS <= now) continue;
      cur.lim[sl] = end;
      if (prevGuessed[sl]) cur.limU[sl] = 1;
    }
    const blocked = blockedSlotsOf(org);
    // #3405: an org whose pass auto-use just spent (or tried to) gets its own outcome card instead.
    if (blocked.length && prefs.notifyRpLimit === true && !quiet && holdsAny(live) && !autoHandled?.has(key)) {
      const r5 = Date.parse(org.resetsAt5h || ''), r7 = Date.parse(org.resetsAt7d || '');
      if (history === null) {
        try { history = await readHistory(); } catch { history = []; }
      }
      const past = pastWeeklyBlocks(orgHistory(history, org.uuid, provider === 'claude' && !!org.isPrimary), now);
      if (clearNowCall(live, blocked, r5, r7, past, now)) {
        const lim = {};
        for (const sl of blocked) {
          const end = sl === 'five_hour' ? r5 : r7;
          lim[sl] = Number.isFinite(end) ? end : null;
        }
        if (rpSameCycle(cur.lim, cur.limU, lim, now)) {
          // A guessed refill that is now reported is replaced by the real one (same cycle, no card).
          for (const [sl, end] of Object.entries(lim)) {
            if (end !== null && cur.limU[sl]) { cur.lim[sl] = end; delete cur.limU[sl]; }
          }
        } else {
          const undo = { lim: { ...cur.lim }, limU: { ...cur.limU } };
          for (const [sl, end] of Object.entries(lim)) {
            cur.lim[sl] = rpLimEnd(sl, end, now);
            if (end === null) cur.limU[sl] = 1; else delete cur.limU[sl];
          }
          cards.push({ fam: 'limit', key, at: now, provider, tail, label, undo, lim, expires: rpClearingExpiry(live, blocked, now) });
        }
      }
    }
    state[key] = cur;
  }
  // Dedup first, cards second: a worker torn down in between skips a card, never repeats one.
  await chrome.storage.local.set({ [RP_NOTIFY_STATE_KEY]: state });
  for (const c of cards) {
    // ChatGPT passes clear only the Codex / Work limits — never let a card read as a chat-limit fix.
    const scope = c.provider === 'chatgpt' ? ' ' + await bt('rp_notif_chatgpt_scope') : '';
    const base = { type: 'basic', iconUrl: 'icons/icon128.png' };
    if (c.fam === 'expiry') {
      createCountedNotification(`rp-expiry-${c.tail}`, {
        ...base,
        title: await bt(c.earliest - now <= DAY_MS ? 'rp_notif_expiry1_title' : 'rp_notif_expiry2_title', c.label),
        message: await bt('rp_notif_expiry_msg', c.count, rpDate(c.earliest)) + scope,
        priority: 2,
      }, 'rp-expiry', undefined, rpSlack(c, c.earliest)).then((id) => { if (!id) rpUndoCard(c); });
      logNotification('rp-expiry');
    } else if (c.fam === 'limit') {
      createCountedNotification(`rp-limit-${c.tail}`, {
        ...base,
        title: await bt('rp_notif_limit_title', c.label),
        message: await bt('rp_notif_limit_msg') + scope,
        priority: 2,
      }, 'rp-limit', undefined, rpLimitPush(c, now)).then((id) => { if (!id) rpUndoCard(c); });
      logNotification('rp-limit');
    } else {
      createCountedNotification(`rp-new-${c.tail}`, {
        ...base,
        title: await bt('rp_notif_new_title', c.label),
        message: await bt('rp_notif_new_msg', c.fresh, c.held) + scope,
        priority: 0,
      }, 'rp-new').then((id) => { if (!id) rpUndoCard(c); });  // not mirrored: no cross-device grant identity (#3142)
      logNotification('rp-new');
    }
  }
}

// The rp-limit card on the phone (#4181): a push only — the server never sends it to Slack, which already
// gets usage_danger for the same limit. One per blocked cycle on every computer: keyed on the blocked
// windows' refill times, rounded because providers jitter them by seconds.
const RP_LIMIT_KEY_ROUND_MS = 10 * 60 * 1000;
function rpLimitPush(c, now) {
  const account = String(c.tail).slice(String(c.provider).length + 1);
  const cycle = Object.keys(c.lim).sort().map((sl) => (c.lim[sl] === null
    ? `${sl}.${slackDay(now)}` : `${sl}.${Math.round(c.lim[sl] / RP_LIMIT_KEY_ROUND_MS) * RP_LIMIT_KEY_ROUND_MS}`)).join('.');
  const data = { provider: c.provider, pass: 'limit' };
  if (c.expires !== null) data.expires_at_ms = c.expires;   // the app opens on the pass that expires then
  return { category: 'reset_pass', dedupKey: slackDedupKey(c.provider, account, 'limit', cycle), data };
}

// Mirror of an rp-expiry card (#3142) to Slack and the phone. `worth_now` = judged above on a live reading, so the
// server does not judge it again on its stored one, which may lag by a send interval. `tail` = `<provider>-<org uuid>`; the earliest expiry makes one expiry one
// message on every device.
function rpSlack(c, earliest) {
  const account = String(c.tail).slice(String(c.provider).length + 1);
  const data = { provider: c.provider, pass: 'expiring', worth_now: true };
  if (Number.isFinite(earliest)) data.expires_at_ms = earliest;
  return { category: 'reset_pass', dedupKey: slackDedupKey(c.provider, account, 'expiring', earliest), data };
}
