// Moment scoring: each live match accumulates decaying "trigger" weight.
import type { Trigger, TriggerKind } from './types';

/** Base weights, highest to lowest priority. */
export const TRIGGER_WEIGHTS: Record<TriggerKind, number> = {
  goal: 100,
  penalty: 70,
  var: 60,
  red_card: 50,
  swing: 40,
  chance: 15,
  late_close: 10,
};

/** Moments that get the full on-screen treatment (banner, alert, quad-box). */
export function isBigMoment(kind: TriggerKind): boolean {
  return kind === 'goal' || kind === 'penalty' || kind === 'var' || kind === 'red_card';
}

export interface MomentConfig {
  halfLifeSec: number; // exponential decay half-life for event triggers
  lateCloseWeight: number; // sustained weight for 85'+ in a one-goal game/draw
  maxRankBoost: number; // top-volume match gets x(1+maxRankBoost)
  noMarketMultiplier: number; // matches with no Polymarket market
}

export const DEFAULT_MOMENT_CONFIG: MomentConfig = {
  halfLifeSec: 75,
  lateCloseWeight: TRIGGER_WEIGHTS.late_close,
  maxRankBoost: 0.5,
  noMarketMultiplier: 0.9,
};

/**
 * Multiplier from the match's 24h-volume rank (1 = biggest). Linear from
 * 1+maxRankBoost for rank 1 down to 1.0 for the last ranked match.
 */
export function rankMultiplier(rank: number | null, rankedCount: number, cfg = DEFAULT_MOMENT_CONFIG): number {
  if (rank == null || rank < 1) return cfg.noMarketMultiplier;
  if (rankedCount <= 1) return 1 + cfg.maxRankBoost;
  const r = Math.min(rank, rankedCount);
  return 1 + cfg.maxRankBoost * (1 - (r - 1) / (rankedCount - 1));
}

export function decay(ageMs: number, halfLifeSec: number): number {
  if (ageMs < 0) return 0; // not visible yet
  return Math.pow(0.5, ageMs / 1000 / halfLifeSec);
}

/** Is the match in "late and close" territory (85'+ with a one-goal margin or level)? */
export function isLateClose(minute: number, homeScore: number, awayScore: number, live: boolean): boolean {
  return live && minute >= 85 && Math.abs(homeScore - awayScore) <= 1;
}

export interface ScoreInput {
  triggers: Trigger[]; // this match's triggers
  visibleAt: (t: Trigger) => number; // when the trigger becomes visible on the stream
  lateClose: boolean;
  rank: number | null;
  rankedCount: number;
}

/** Moment score at `now`. Triggers only count once they are visible on screen. */
export function momentScore(input: ScoreInput, now: number, cfg = DEFAULT_MOMENT_CONFIG): number {
  let raw = 0;
  for (const t of input.triggers) {
    if (t.kind === 'late_close') continue; // handled as a sustained state below
    const age = now - input.visibleAt(t);
    if (age < 0) continue;
    raw += TRIGGER_WEIGHTS[t.kind] * decay(age, cfg.halfLifeSec);
  }
  if (input.lateClose) raw += cfg.lateCloseWeight;
  return raw * rankMultiplier(input.rank, input.rankedCount, cfg);
}

/** Label for a switch: the highest-weighted visible trigger, most recent first on ties. */
export function topTrigger(triggers: Trigger[], visibleAt: (t: Trigger) => number, now: number, halfLifeSec = DEFAULT_MOMENT_CONFIG.halfLifeSec): Trigger | null {
  let best: Trigger | null = null;
  let bestVal = 0;
  for (const t of triggers) {
    const age = now - visibleAt(t);
    if (age < 0) continue;
    const v = TRIGGER_WEIGHTS[t.kind] * decay(age, halfLifeSec);
    if (v > bestVal) {
      best = t;
      bestVal = v;
    }
  }
  return best;
}

export interface SwingResult {
  points: number; // largest range (in probability points, 0..100) of home or away win prob
  outcome: 'home' | 'away';
  from: number; // prob at start of window (0..1)
  to: number; // latest prob
}

/**
 * Largest probability range for home- or away-win within the last `windowMs`.
 * Used for the HOT badge (10pts / 5min) and the swing trigger (8pts / 2min).
 */
export function maxSwing(points: { t: number; home: number; away: number }[], windowMs: number, now: number): SwingResult {
  const recent = points.filter((p) => now - p.t <= windowMs && p.t <= now);
  let best: SwingResult = { points: 0, outcome: 'home', from: 0, to: 0 };
  if (recent.length < 2) return best;
  for (const outcome of ['home', 'away'] as const) {
    const vals = recent.map((p) => p[outcome]);
    const range = (Math.max(...vals) - Math.min(...vals)) * 100;
    if (range > best.points) best = { points: range, outcome, from: vals[0], to: vals[vals.length - 1] };
  }
  return best;
}

export interface MomentCopy {
  word: string; // the big word on the banner: "GOAL", "NO GOAL", "PENALTY"…
  detail: string; // the rest of the label: "Saka 63'" (empty if there is nothing to add)
}

/** Splits a trigger label into a headline word and the detail next to it. */
export function momentCopy(kind: TriggerKind, label: string): MomentCopy {
  const [head, ...rest] = label.split(' — ');
  const clock = head.match(/\d+'(?:\+\d+')?$/)?.[0] ?? '';
  let detail = rest.join(' — ') || clock;
  switch (kind) {
    case 'goal':
      // "GOAL — ARS 1-0 CHE" is the scoreboard's version, before the scorer is known.
      if (/\d+-\d+/.test(detail)) detail = '';
      return { word: /^own goal/i.test(head) ? 'OWN GOAL' : 'GOAL', detail };
    case 'penalty':
      return { word: 'PENALTY', detail };
    case 'var':
      return /ruled out/i.test(label) ? { word: 'NO GOAL', detail: detail.replace(/^goal ruled out/, 'Ruled out by VAR') } : { word: 'VAR CHECK', detail };
    case 'red_card':
      return { word: 'RED CARD', detail };
    case 'swing':
      return { word: 'ODDS SWING', detail };
    case 'chance':
      return { word: /woodwork/i.test(head) ? 'WOODWORK' : 'BIG CHANCE', detail };
    case 'late_close':
      return { word: 'TIGHT FINISH', detail };
  }
}
