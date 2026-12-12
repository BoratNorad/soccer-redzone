// RedZone switching engine: a pure state machine stepped by the client once a second.
import { DEFAULT_MOMENT_CONFIG, MomentConfig, isLateClose, momentScore, topTrigger } from './moments';
import type { Trigger } from './types';

export interface RZMatch {
  id: string;
  live: boolean;
  rank: number | null; // 24h-volume rank, 1 = biggest
  minute: number;
  homeScore: number;
  awayScore: number;
  delaySec: number; // stream delay of the match's primary stream (0 if none)
  hasStream: boolean;
  name: string; // "ARS 1-0 CHE"
}

export interface SwitchRecord {
  matchId: string;
  at: number;
  reason: string;
  kind: 'auto' | 'goal' | 'baseline' | 'manual' | 'pin' | 'skip' | 'ended';
}

export interface RZOptions {
  minDwellMs: number; // stay at least this long unless a goal happens elsewhere
  switchThreshold: number; // minimum moment score to steal focus
  hotThreshold: number; // score at which a match counts as "hot" for quad-box
  hysteresis: number; // challenger must beat current score by this factor
  goalFreshMs: number; // a visible goal younger than this can override dwell
  skipCooldownMs: number; // a skipped match is ignored this long (goals still override)
  quadEnabled: boolean;
  moment: MomentConfig;
}

export const DEFAULT_RZ_OPTIONS: RZOptions = {
  minDwellMs: 45_000,
  switchThreshold: 25,
  hotThreshold: 30,
  hysteresis: 1.15,
  goalFreshMs: 60_000,
  skipCooldownMs: 120_000,
  quadEnabled: true,
  moment: DEFAULT_MOMENT_CONFIG,
};

export interface RZState {
  current: string | null;
  since: number;
  pinned: string | null;
  skippedUntil: Record<string, number>;
  handledGoals: Record<string, number>; // trigger id -> handled at
  history: SwitchRecord[];
  quad: string[]; // match ids in the 2x2 grid (empty = single view); quad[0] = current
  scores: Record<string, number>;
  lastReason: string;
}

export function initialState(): RZState {
  return { current: null, since: 0, pinned: null, skippedUntil: {}, handledGoals: {}, history: [], quad: [], scores: {}, lastReason: '' };
}

export function visibleAtFn(matches: Map<string, RZMatch>) {
  return (t: Trigger) => t.at + (matches.get(t.matchId)?.delaySec ?? 0) * 1000;
}

/** Live match with the best volume rank (preferring ones with a stream) that isn't skipped. */
export function baselineMatch(matches: RZMatch[], state: RZState, now: number): RZMatch | null {
  const live = matches.filter((m) => m.live && !((state.skippedUntil[m.id] ?? 0) > now));
  if (!live.length) return null;
  const sorted = [...live].sort((a, b) => {
    if (a.hasStream !== b.hasStream) return a.hasStream ? -1 : 1;
    return (a.rank ?? Infinity) - (b.rank ?? Infinity);
  });
  return sorted[0];
}

function record(state: RZState, matchId: string, now: number, reason: string, kind: SwitchRecord['kind']): RZState {
  const history = [{ matchId, at: now, reason, kind }, ...state.history].slice(0, 50);
  return { ...state, current: matchId, since: now, history, lastReason: reason };
}

/** Advance the engine. Returns the new state; compare `current` to detect a switch. */
export function step(prev: RZState, matches: RZMatch[], triggers: Trigger[], now: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): RZState {
  let state: RZState = { ...prev };
  const byId = new Map(matches.map((m) => [m.id, m]));
  const visibleAt = visibleAtFn(byId);
  const rankedCount = matches.filter((m) => m.rank != null).length;
  const live = matches.filter((m) => m.live);

  // Prune bookkeeping.
  const skippedUntil: Record<string, number> = {};
  for (const [id, until] of Object.entries(state.skippedUntil)) if (until > now) skippedUntil[id] = until;
  const handledGoals: Record<string, number> = {};
  for (const [id, at] of Object.entries(state.handledGoals)) if (now - at < 30 * 60_000) handledGoals[id] = at;
  state.skippedUntil = skippedUntil;
  state.handledGoals = handledGoals;

  // Scores.
  const byMatch = new Map<string, Trigger[]>();
  for (const t of triggers) {
    if (!byMatch.has(t.matchId)) byMatch.set(t.matchId, []);
    byMatch.get(t.matchId)!.push(t);
  }
  const scores: Record<string, number> = {};
  for (const m of live) {
    scores[m.id] = momentScore(
      {
        triggers: byMatch.get(m.id) ?? [],
        visibleAt,
        lateClose: isLateClose(m.minute, m.homeScore, m.awayScore, m.live),
        rank: m.rank,
        rankedCount,
      },
      now,
      opts.moment,
    );
  }
  state.scores = scores;
  const scoreOf = (id: string | null) => (id ? scores[id] ?? 0 : 0);
  const reasonFor = (m: RZMatch) => {
    const top = topTrigger(byMatch.get(m.id) ?? [], visibleAt, now, opts.moment.halfLifeSec);
    if (top) return top.label;
    if (isLateClose(m.minute, m.homeScore, m.awayScore, m.live)) return `Tight finish — ${m.minute}'`;
    return 'Big moment';
  };

  const currentMatch = state.current ? byId.get(state.current) : undefined;
  const currentLive = !!currentMatch?.live;

  // 1) Pinned match wins while it exists.
  if (state.pinned && byId.has(state.pinned)) {
    if (state.current !== state.pinned) state = record(state, state.pinned, now, 'Pinned', 'pin');
    state.quad = computeQuad(state, live, scores, opts);
    return state;
  }
  if (state.pinned && !byId.has(state.pinned)) state.pinned = null;

  // 2) A fresh, visible goal elsewhere overrides dwell time (and skip cooldowns).
  const freshGoals = triggers
    .filter((t) => t.kind === 'goal' && !state.handledGoals[t.id] && byId.get(t.matchId)?.live)
    .filter((t) => {
      const age = now - visibleAt(t);
      return age >= 0 && age <= opts.goalFreshMs;
    })
    .sort((a, b) => scoreOf(b.matchId) - scoreOf(a.matchId) || visibleAt(b) - visibleAt(a));
  if (freshGoals.length) {
    const g = freshGoals[0];
    for (const t of freshGoals) state.handledGoals = { ...state.handledGoals, [t.id]: now };
    if (g.matchId !== state.current) {
      state = record(state, g.matchId, now, g.label, 'goal');
      state.quad = computeQuad(state, live, scores, opts);
      return state;
    }
  }

  const dwellDone = now - state.since >= opts.minDwellMs;
  const eligible = live.filter((m) => !((state.skippedUntil[m.id] ?? 0) > now));

  // 3) Nothing on screen (start-up) or the current match ended: pick immediately.
  if (!state.current || !currentLive) {
    const best = [...eligible].sort((a, b) => scoreOf(b.id) - scoreOf(a.id))[0];
    const target = best && scoreOf(best.id) >= opts.switchThreshold ? best : baselineMatch(matches, state, now);
    if (target && target.id !== state.current) {
      const kind = state.current ? 'ended' : 'baseline';
      const reason = target === best && scoreOf(best.id) >= opts.switchThreshold ? reasonFor(target) : `Baseline — ${target.name}`;
      state = record(state, target.id, now, reason, kind);
    } else if (!target) {
      state.current = null;
    }
    state.quad = computeQuad(state, live, scores, opts);
    return state;
  }

  // 4) Regular switching once the minimum dwell has passed.
  if (dwellDone) {
    const ranked = [...eligible].sort((a, b) => scoreOf(b.id) - scoreOf(a.id));
    const challenger = ranked.find((m) => m.id !== state.current);
    const cur = scoreOf(state.current);
    if (challenger && scoreOf(challenger.id) >= opts.switchThreshold && scoreOf(challenger.id) > cur * opts.hysteresis) {
      state = record(state, challenger.id, now, reasonFor(challenger), 'auto');
    } else if (cur < opts.switchThreshold && !(challenger && scoreOf(challenger.id) >= opts.switchThreshold)) {
      const base = baselineMatch(matches, state, now);
      if (base && base.id !== state.current) state = record(state, base.id, now, `Back to baseline — ${base.name}`, 'baseline');
    }
  }

  state.quad = computeQuad(state, live, scores, opts);
  return state;
}

/** 2x2 grid when 2+ matches are hot. quad[0] is always the main (audio) match. */
export function computeQuad(state: RZState, live: RZMatch[], scores: Record<string, number>, opts: RZOptions): string[] {
  if (!opts.quadEnabled || !state.current) return [];
  const hot = live.filter((m) => (scores[m.id] ?? 0) >= opts.hotThreshold);
  if (hot.length < 2) return [];
  const others = [...live]
    .filter((m) => m.id !== state.current)
    .sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0) || (a.rank ?? Infinity) - (b.rank ?? Infinity));
  return [state.current, ...others.slice(0, 3).map((m) => m.id)];
}

// ---- User actions ----

export function pin(state: RZState, matchId: string | null, now: number): RZState {
  if (!matchId) return { ...state, pinned: null };
  const s = state.current === matchId ? { ...state } : record(state, matchId, now, 'Pinned', 'pin');
  return { ...s, pinned: matchId };
}

export function jump(state: RZState, matchId: string, now: number, reason = 'Manual'): RZState {
  return record({ ...state, pinned: null }, matchId, now, reason, 'manual');
}

/** Skip the current match: ignore it for a while and pick the next best right away. */
export function skip(state: RZState, matches: RZMatch[], now: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): RZState {
  if (!state.current) return state;
  const skippedUntil = { ...state.skippedUntil, [state.current]: now + opts.skipCooldownMs };
  const s: RZState = { ...state, pinned: null, skippedUntil };
  const candidates = matches
    .filter((m) => m.live && m.id !== state.current && !((skippedUntil[m.id] ?? 0) > now))
    .sort((a, b) => (state.scores[b.id] ?? 0) - (state.scores[a.id] ?? 0) || (a.rank ?? Infinity) - (b.rank ?? Infinity));
  const next = candidates[0];
  if (!next) return s;
  return record(s, next.id, now, `Skipped to ${next.name}`, 'skip');
}
