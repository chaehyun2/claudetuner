// The overview's one-line verdict across every account (모아 보기 맨 위 한 줄).
//
// Pure: it decides WHAT to say from facts the cards already computed — it never forecasts on its
// own. The per-window inputs come from the same calcPredictedAtReset / isAtRiskOfCap / capEtaHours
// calls that draw each card's wait block (ui/overview.js _cardModel), so the line and the card
// below it cannot disagree about whether a window hits its limit, or when.
//
// Severity order — one sentence, the most urgent fact only:
//   1. blocked: an account is at its limit now  → when it opens again (+ whether others are usable)
//   2. risk:    a window is projected to hit its limit before it resets → the earliest such time
//   3. tight:   no hit projected, but a card shows the near-limit line (isNearLimit) → the highest
//               projection. Without this rung the line said "all usable" right above a red
//               "⚠️ near limit at reset" line on a card — true, and still a contradiction to the eye.
//   4. ok:      nothing of the above → "all usable" + the next reset
// Deliberately NOT an average of headroom across services: averaging hides the one that is empty.

/**
 * @param {Array<{who: string, known: boolean, windows: Array<{label: string, cur: number,
 *   resetMs: number|null, hitMs: number|null}>}>} accounts
 *   `known`: the account's usage state is known (has windows, or is a no-limit plan). An account
 *   whose usage could not be read is not known, so "모두 쓸 수 있어요" would be a claim we cannot make.
 *   `hitMs`: projected limit-hit instant when the card shows the at-risk wait block, else null.
 *   `nearPct`: the projection at reset when the card shows the near-limit line, else null.
 * @param {number} nowMs
 * @returns {null | {kind: 'blocked', who, label, untilMs: number|null, othersFree: boolean}
 *   | {kind: 'risk', who, label, hitMs: number, resetMs: number|null}
 *   | {kind: 'tight', who, label, pct: number, resetMs: number|null}
 *   | {kind: 'ok', next: null | {who, label, resetMs: number}}}
 */
export function overviewVerdict(accounts, nowMs) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return null;
  const valid = (ms) => typeof ms === 'number' && Number.isFinite(ms);
  // A capped window whose reset already passed is a stale reading (collection lagged): the account
  // may be usable again. It is neither "at its limit" nor known, so it cannot hide another account's
  // projected hit, nor count as "usable" (#3633).
  const stale = (w) => w.cur >= 100 && valid(w.resetMs) && w.resetMs <= nowMs;
  const known = (a) => a.known && !(a.windows || []).some(stale);

  // 1. Blocked accounts. An account is usable again when EVERY capped window has reset, so its
  // return time is the latest of their resets (unknown if any capped window has none).
  const blocked = [];
  for (const a of list) {
    const capped = (a.windows || []).filter((w) => w.cur >= 100 && !stale(w));
    if (!capped.length) continue;
    const allKnown = capped.every((w) => valid(w.resetMs) && w.resetMs > nowMs);
    const last = capped.reduce((m, w) => (valid(w.resetMs) && (!m || w.resetMs > m.resetMs) ? w : m), null) || capped[0];
    blocked.push({ acct: a, who: a.who, label: last.label, untilMs: allKnown ? last.resetMs : null });
  }
  if (blocked.length) {
    // The soonest return first: that is the answer to "when can I work again".
    blocked.sort((x, y) => (x.untilMs ?? Infinity) - (y.untilMs ?? Infinity));
    // "Your other accounts are usable" is a claim about EVERY other account: each must be known and
    // have no capped window. One blocked or unread account elsewhere makes it false (R1-B4, R2-B2).
    const { acct, ...head } = blocked[0];
    const others = list.filter((a) => a !== acct);
    const othersFree = others.length > 0
      && others.every((a) => known(a) && !(a.windows || []).some((w) => w.cur >= 100));
    return { kind: 'blocked', ...head, othersFree };
  }

  // 2. The earliest projected limit-hit that lands before its own window resets.
  let risk = null;
  for (const a of list) {
    for (const w of a.windows || []) {
      // hitMs is set only when the card's wait block exists (the caller decides hit-before-reset on
      // the forecast's own clock), so it is not re-compared against resetMs here (R1-B2).
      if (!valid(w.hitMs) || w.hitMs < nowMs) continue;
      if (!risk || w.hitMs < risk.hitMs) risk = { who: a.who, label: w.label, hitMs: w.hitMs, resetMs: valid(w.resetMs) ? w.resetMs : null };
    }
  }
  if (risk) return { kind: 'risk', ...risk };

  // 3. The tightest window the cards already flag as near the limit.
  let tight = null;
  for (const a of list) {
    for (const w of a.windows || []) {
      if (!valid(w.nearPct)) continue;
      if (!tight || w.nearPct > tight.pct) tight = { who: a.who, label: w.label, pct: w.nearPct, resetMs: valid(w.resetMs) ? w.resetMs : null };
    }
  }
  if (tight) return { kind: 'tight', ...tight };

  // 4. All clear — but only when every account's state is actually known.
  if (!list.every(known)) return null;
  let next = null;
  for (const a of list) {
    for (const w of a.windows || []) {
      // A window at 0% resetting frees nothing worth announcing.
      if (!(w.cur > 0) || !valid(w.resetMs) || w.resetMs <= nowMs) continue;
      if (!next || w.resetMs < next.resetMs) next = { who: a.who, label: w.label, resetMs: w.resetMs };
    }
  }
  return { kind: 'ok', next };
}
