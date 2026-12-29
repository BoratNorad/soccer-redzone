// Turns score readings from two feeds that briefly disagree into goals and disallowed goals.
//
// Each feed is tracked on its own. A low score means "goal taken back" only from a feed that had
// shown the goal before; from a feed that never had it, it just means that feed is behind.
export interface Score {
  home: number;
  away: number;
}

export type ScoreFeed = 'board' | 'summary';

interface FeedReading {
  last: Score | null;
  at: number;
  reached: boolean; // has shown the accepted score
  lowSince: number | null; // since when it has shown less than the accepted score, after reaching it
  lowCount: number;
}

export interface ScoreState extends Score {
  lastAt: number; // last reading from either feed
  feeds: Record<ScoreFeed, FeedReading>;
}

/** With only one feed to go by, a lower score must hold this long to count as a disallowed goal. */
export const REVOKE_CONFIRM_MS = 25_000;
/** The other feed still showing the goal blocks that, as long as its reading is this fresh. */
const HOLD_FRESH_MS = 60_000;
/** After a gap this long, score changes are old news: accept them without announcing goals. */
export const GAP_MS = 4 * 60_000;

const eq = (a: Score | null, b: Score) => !!a && a.home === b.home && a.away === b.away;
const total = (s: Score) => s.home + s.away;
const reading = (last: Score | null, at: number): FeedReading => ({ last, at, reached: !!last, lowSince: null, lowCount: 0 });

/** The first score of a match always comes from the scoreboard. */
export function newScoreState(s: Score, now: number): ScoreState {
  return { home: s.home, away: s.away, lastAt: now, feeds: { board: reading({ home: s.home, away: s.away }, now), summary: reading(null, now) } };
}

/** Is a feed currently showing less than the accepted score, after having shown it? */
export const unsettled = (s: ScoreState) => s.feeds.board.lowSince != null || s.feeds.summary.lowSince != null;

/** Did both feeds go silent for so long that goals since then are old news? */
export const afterGap = (s: ScoreState, now: number) => now - s.lastAt > GAP_MS;

/** Feed one reading. `state` always holds the accepted score, which is what the board shows. */
export function readScore(state: ScoreState, next: Score, now: number, feed: ScoreFeed = 'board', confirmMs = REVOKE_CONFIRM_MS): { goals: number; revoked: boolean } {
  const gap = afterGap(state, now);
  const f = state.feeds[feed];
  const g = state.feeds[feed === 'board' ? 'summary' : 'board'];
  const before = f.last;
  state.lastAt = now;
  f.last = { home: next.home, away: next.away };
  f.at = now;
  const accept = () => {
    state.home = next.home;
    state.away = next.away;
    for (const x of [f, g]) Object.assign(x, { reached: eq(x.last, next), lowSince: null, lowCount: 0 });
  };
  const none = { goals: 0, revoked: false };
  if (gap) {
    accept();
    return none;
  }
  if (eq(state, next)) {
    Object.assign(f, { reached: true, lowSince: null, lowCount: 0 });
    return none;
  }
  const agree = eq(g.last, next);
  const down = next.home < state.home || next.away < state.away;

  if (next.home > state.home || next.away > state.away) {
    // A feed repeating what it said before has no news: the accepted score came from the other one.
    if (eq(before, next) && !agree) return none;
    // One side down and the other up: a goal moved to the right team, unless this feed had
    // already taken the old goal back, which makes it a new one.
    const base = down && f.lowSince != null && before ? before : state;
    const goals = Math.max(0, total(next) - total(base));
    accept();
    return { goals, revoked: false };
  }

  if (confirmMs > 0) {
    if (!f.reached && !agree) return none; // this feed is behind
    f.lowSince ??= now;
    f.lowCount++;
    const bothTookItBack = agree && f.reached && g.reached;
    if (!bothTookItBack) {
      if (eq(g.last, state) && now - g.at < HOLD_FRESH_MS) return none;
      if (now - f.lowSince < confirmMs || f.lowCount < 2) return none;
    }
  }
  accept();
  return { goals: 0, revoked: true };
}
