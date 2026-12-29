// Turns score readings from two feeds that briefly disagree into goals and disallowed goals.
export interface Score {
  home: number;
  away: number;
}

export interface ScoreState extends Score {
  lastAt: number; // last reading
  lowSince: number | null; // first of an unbroken run of lower readings
  lowCount: number;
}

/** A lower score must hold this long, unchallenged by either feed, to count as a disallowed goal. */
export const REVOKE_CONFIRM_MS = 25_000;
/** After a gap this long, score changes are old news: accept them without announcing goals. */
export const GAP_MS = 4 * 60_000;

export function newScoreState(s: Score, now: number): ScoreState {
  return { home: s.home, away: s.away, lastAt: now, lowSince: null, lowCount: 0 };
}

/**
 * Feed one reading. The scoreboard and the summary endpoint can disagree for a few seconds, so
 * increases are accepted at once and decreases only when no reading contradicts them for
 * REVOKE_CONFIRM_MS. `state` always holds the accepted score.
 */
export function readScore(state: ScoreState, next: Score, now: number, confirmMs = REVOKE_CONFIRM_MS): { goals: number; revoked: boolean } {
  const gap = now - state.lastAt > GAP_MS;
  state.lastAt = now;
  const dh = next.home - state.home;
  const da = next.away - state.away;
  const accept = () => {
    state.home = next.home;
    state.away = next.away;
    state.lowSince = null;
    state.lowCount = 0;
  };
  if ((dh === 0 && da === 0) || gap) {
    accept();
    return { goals: 0, revoked: false };
  }
  // One side down and the other up is a correction (goal given to the wrong team), never a lagging feed.
  if (dh > 0 || da > 0) {
    accept();
    return { goals: Math.max(0, dh + da), revoked: false };
  }
  state.lowSince ??= now;
  state.lowCount++;
  if (now - state.lowSince >= confirmMs && (state.lowCount >= 2 || confirmMs === 0)) {
    accept();
    return { goals: 0, revoked: true };
  }
  return { goals: 0, revoked: false };
}
