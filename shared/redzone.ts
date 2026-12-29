// RedZone switching engine: a pure state machine stepped by the client once a second.
import { DEFAULT_MOMENT_CONFIG, MomentConfig, isBigMoment, isLateClose, momentScore, rankMultiplier, topTrigger } from './moments';
import type { Trigger, TriggerKind } from './types';

export interface RZMatch {
  id: string;
  live: boolean;
  rank: number | null; // 24h-volume rank, 1 = biggest
  minute: number;
  homeScore: number;
  awayScore: number;
  delaySec: number; // stream delay of the match's primary stream (0 if none)
  hasStream: boolean;
  paused?: boolean; // half-time, delayed: live, but nothing is happening
  name: string; // "ARS 1-0 CHE"
}

export interface SwitchRecord {
  matchId: string;
  at: number;
  reason: string;
  kind: 'auto' | 'goal' | 'baseline' | 'manual' | 'pin' | 'skip' | 'ended';
  triggerKind?: TriggerKind; // the moment that caused the cut, if one did
  triggerId?: string; // its label can still improve (scorer names arrive late)
}

export interface RZOptions {
  minDwellMs: number; // stay at least this long unless a goal happens elsewhere
  switchThreshold: number; // minimum moment score to steal focus
  hotThreshold: number; // score at which a match counts as "hot" for quad-box
  hysteresis: number; // challenger must beat current score by this factor
  goalFreshMs: number; // a visible goal younger than this can override dwell
  skipCooldownMs: number; // a skipped match is ignored this long (goals still override)
  quadEnabled: boolean;
  quadFreshMs: number; // the quad also needs a big moment this recent (else a busy slate never leaves it)
  penaltyHoldMs: number; // stay for the kick: it comes 80-115s after the award
  goalHoldMs: number; // after cutting to a goal, wait this long before cutting to the next goal
  rotateMs: number; // quiet spell: time on one match before moving on (data view)
  streamRotateMs: number; // same, when the match has a video stream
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
  quadFreshMs: 60_000,
  penaltyHoldMs: 150_000,
  goalHoldMs: 12_000,
  rotateMs: 75_000,
  streamRotateMs: 180_000,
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
  anchor: string | null; // the match we settled on in the quiet; moments elsewhere interrupt it
  anchorMs: number; // screen time the anchor has had
  lastShown: Record<string, number>; // match id -> last time it was the main match
  lastStepAt: number;
  endedAt: number | null; // when the on-screen match went final
  rotateAt: number | null; // next quiet-spell move (null when none is planned)
}

export function initialState(): RZState {
  return {
    current: null,
    since: 0,
    pinned: null,
    skippedUntil: {},
    handledGoals: {},
    history: [],
    quad: [],
    scores: {},
    lastReason: '',
    anchor: null,
    anchorMs: 0,
    lastShown: {},
    lastStepAt: 0,
    endedAt: null,
    rotateAt: null,
  };
}

export function visibleAtFn(matches: Map<string, RZMatch>) {
  return (t: Trigger) => t.at + (matches.get(t.matchId)?.delaySec ?? 0) * 1000;
}

const NEW_MATCH_AGE_MS = 15 * 60_000; // a match nobody has seen yet counts as last shown this long ago
const isSkipped = (state: RZState, id: string, now: number) => (state.skippedUntil[id] ?? 0) > now;
const holdFor = (m: RZMatch, opts: RZOptions) => (m.hasStream ? opts.streamRotateMs : opts.rotateMs);

/** How interesting a match is while nothing big is happening: big markets, tight finishes, recent chances. */
export function quietWeight(m: RZMatch, score: number, rankedCount: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): number {
  let w = rankMultiplier(m.rank, rankedCount, opts.moment) ** 2;
  if (isLateClose(m.minute, m.homeScore, m.awayScore, m.live)) w *= 2;
  else if (m.minute >= 70 && Math.abs(m.homeScore - m.awayScore) <= 1) w *= 1.3;
  return w * (1 + Math.min(1, score / opts.switchThreshold));
}

/** Matches worth moving to in a quiet spell: streamed ones first, then anything not at half-time. */
function quietPool(eligible: RZMatch[], current: RZMatch | undefined): RZMatch[] {
  const others = eligible.filter((m) => m.id !== current?.id);
  const streamed = others.filter((m) => m.hasStream && !m.paused);
  if (streamed.length) return streamed;
  if (current?.hasStream && !current.paused) return []; // the only video there is: stay with it
  const active = others.filter((m) => !m.paused);
  if (active.length) return active;
  return current && (current.hasStream || !current.paused) ? [] : others;
}

/** Weight x time since last shown, so big matches come round more often but every match gets a turn. */
function pickQuiet(pool: RZMatch[], state: RZState, rankedCount: number, now: number, opts: RZOptions): RZMatch | null {
  let best: RZMatch | null = null;
  let bestVal = -1;
  for (const m of pool) {
    const shown = state.lastShown[m.id];
    const age = shown == null ? NEW_MATCH_AGE_MS : now - shown;
    const v = quietWeight(m, state.scores[m.id] ?? 0, rankedCount, opts) * age;
    if (v > bestVal) {
      best = m;
      bestVal = v;
    }
  }
  return best;
}

const countRanked = (matches: RZMatch[]) => matches.filter((m) => m.rank != null).length;

/** Where to go when nothing is happening and no match is on screen. Fresh start = biggest market with a stream. */
export function baselineMatch(matches: RZMatch[], state: RZState, now: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): RZMatch | null {
  const live = matches.filter((m) => m.live && !isSkipped(state, m.id, now));
  return pickQuiet(quietPool(live, undefined), state, countRanked(matches), now, opts);
}

function record(state: RZState, matchId: string, now: number, reason: string, kind: SwitchRecord['kind'], cause?: Trigger | null): RZState {
  const history = [{ matchId, at: now, reason, kind, triggerKind: cause?.kind, triggerId: cause?.id }, ...state.history].slice(0, 50);
  // An open quad stays in step at once: the new main match swaps tiles with the old one.
  let quad = state.quad;
  if (quad.length) {
    const i = quad.indexOf(matchId);
    quad = quad.map((id, k) => (k === 0 ? matchId : k === i ? quad[0] : id));
  }
  return { ...state, current: matchId, since: now, history, lastReason: reason, endedAt: null, quad };
}

/** Settle on a match in the quiet (keeps the screen time it already had when returning to it). */
function settle(state: RZState, matchId: string): RZState {
  return state.anchor === matchId ? state : { ...state, anchor: matchId, anchorMs: 0 };
}

/** Advance the engine. Returns the new state; compare `current` to detect a switch. */
export function step(prev: RZState, matches: RZMatch[], triggers: Trigger[], now: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): RZState {
  let state: RZState = { ...prev, rotateAt: null, lastStepAt: now };
  const byId = new Map(matches.map((m) => [m.id, m]));
  const visibleAt = visibleAtFn(byId);
  const rankedCount = countRanked(matches);
  const live = matches.filter((m) => m.live);

  // Prune bookkeeping.
  const skippedUntil: Record<string, number> = {};
  for (const [id, until] of Object.entries(state.skippedUntil)) if (until > now) skippedUntil[id] = until;
  const handledGoals: Record<string, number> = {};
  for (const [id, at] of Object.entries(state.handledGoals)) if (now - at < 30 * 60_000) handledGoals[id] = at;
  state.skippedUntil = skippedUntil;
  state.handledGoals = handledGoals;
  state.lastShown = { ...state.lastShown };
  for (const m of live) state.lastShown[m.id] ??= now - NEW_MATCH_AGE_MS;
  if (state.current) {
    state.lastShown[state.current] = now;
    if (state.current === state.anchor && prev.lastStepAt) state.anchorMs += Math.max(0, now - Math.max(prev.lastStepAt, state.since));
  }

  // Scores.
  const byMatch = new Map<string, Trigger[]>();
  for (const t of triggers) {
    if (!byMatch.has(t.matchId)) byMatch.set(t.matchId, []);
    byMatch.get(t.matchId)!.push(t);
  }
  const scores: Record<string, number> = {};
  const lastNews: Record<string, number> = {}; // latest visible trigger per match
  const lastBig: Record<string, number> = {}; // same, goals / penalties / VAR / red cards only
  for (const m of live) {
    const own = byMatch.get(m.id) ?? [];
    scores[m.id] = momentScore(
      {
        triggers: own,
        visibleAt,
        lateClose: isLateClose(m.minute, m.homeScore, m.awayScore, m.live),
        rank: m.rank,
        rankedCount,
      },
      now,
      opts.moment,
    );
    for (const t of own) {
      const v = visibleAt(t);
      if (t.kind === 'late_close' || v > now) continue;
      lastNews[m.id] = Math.max(v, lastNews[m.id] ?? 0);
      if (isBigMoment(t.kind)) lastBig[m.id] = Math.max(v, lastBig[m.id] ?? 0);
    }
  }
  state.scores = scores;
  const scoreOf = (id: string | null) => (id ? scores[id] ?? 0 : 0);
  const topOf = (m: RZMatch) => topTrigger(byMatch.get(m.id) ?? [], visibleAt, now, opts.moment.halfLifeSec);
  const tight = (m: RZMatch) => isLateClose(m.minute, m.homeScore, m.awayScore, m.live);
  const cutTo = (m: RZMatch, kind: SwitchRecord['kind']) => {
    const top = topOf(m);
    return record(state, m.id, now, top?.label ?? (tight(m) ? `Tight finish — ${m.minute}'` : 'Big moment'), kind, top);
  };
  const finish = () => {
    state.quad = computeQuad(state, live, scores, opts, lastBig, now, rankedCount);
    return state;
  };

  const currentMatch = state.current ? byId.get(state.current) : undefined;
  let currentLive = !!currentMatch?.live;
  if (currentMatch && !currentLive) {
    // Full time in the data; a delayed stream is still showing the last seconds.
    state.endedAt ??= now;
    if (now - state.endedAt < currentMatch.delaySec * 1000) currentLive = true;
  } else state.endedAt = null;

  // 1) A pinned match wins until it ends.
  if (state.pinned) {
    const p = byId.get(state.pinned);
    if (p && (p.live || (state.current === p.id && currentLive))) {
      if (state.current !== state.pinned) state = record(state, state.pinned, now, 'Pinned', 'pin');
      return finish();
    }
    state.pinned = null;
  }

  // 2) A fresh, visible goal or penalty award elsewhere overrides dwell time (and skip cooldowns). Goals that land
  // together are shown one after the other, each for at least goalHoldMs.
  const arrivedBy = state.history[0]?.kind;
  const userChose = arrivedBy === 'manual' || arrivedBy === 'skip';
  const freshGoals = triggers
    .filter((t) => (t.kind === 'goal' || t.kind === 'penalty') && !state.handledGoals[t.id] && byId.get(t.matchId)?.live)
    .filter((t) => {
      const age = now - visibleAt(t);
      return age >= 0 && age <= opts.goalFreshMs;
    })
    .sort((a, b) => scoreOf(b.matchId) - scoreOf(a.matchId) || visibleAt(b) - visibleAt(a));
  const handle = (t: Trigger) => (state.handledGoals = { ...state.handledGoals, [t.id]: now });
  // Already on screen, or the viewer moved away after it went in: nothing to cut to.
  const waiting = freshGoals.filter((t) => {
    const seen = t.matchId === state.current || (userChose && visibleAt(t) <= state.since);
    if (seen) handle(t);
    return !seen;
  });
  // A penalty was given on the current match and nothing has settled it yet: stay for the kick.
  const award = (byMatch.get(state.current ?? '') ?? [])
    .filter((t) => isBigMoment(t.kind) && visibleAt(t) <= now)
    .sort((a, b) => visibleAt(b) - visibleAt(a))[0];
  const kickPending = currentLive && award?.kind === 'penalty' && now - visibleAt(award) < opts.penaltyHoldMs;
  const showingGoal = arrivedBy === 'goal' && currentLive && now - state.since < opts.goalHoldMs;
  const next = waiting.find((t) => t.kind === 'goal' || !kickPending); // a second penalty waits its turn
  if (next && !showingGoal) {
    const g = next;
    for (const t of waiting) if (t.matchId === g.matchId) handle(t);
    state = record(state, g.matchId, now, g.label, g.kind === 'goal' ? 'goal' : 'auto', g);
    return finish();
  }

  const eligible = live.filter((m) => !isSkipped(state, m.id, now));

  // 3) Nothing on screen (start-up) or the current match ended: pick immediately.
  if (!state.current || !currentLive) {
    const kind = state.current ? 'ended' : 'baseline';
    const best = [...eligible].sort((a, b) => scoreOf(b.id) - scoreOf(a.id))[0];
    if (best && scoreOf(best.id) >= opts.switchThreshold) state = cutTo(best, kind);
    else {
      const target = pickQuiet(quietPool(eligible.length ? eligible : live, undefined), state, rankedCount, now, opts);
      if (target) {
        const reason = tight(target) ? `Tight finish — ${target.minute}'` : kind === 'ended' ? 'Full time there — moving on' : 'Starting here';
        state = settle(record(state, target.id, now, reason, kind), target.id);
      } else state = { ...state, current: null, endedAt: null };
    }
    return finish();
  }

  if (kickPending) return finish(); // only a goal elsewhere (step 2) can leave before the kick

  // 4) Regular switching once the minimum dwell has passed.
  const cur = scoreOf(state.current);
  const dwelled = now - state.since;
  // A match we already showed must have produced something new before it can take the screen back.
  const challenger = eligible
    .filter((m) => m.id !== state.current && scoreOf(m.id) >= opts.switchThreshold && (lastNews[m.id] ?? 0) > (state.lastShown[m.id] ?? 0))
    .sort((a, b) => scoreOf(b.id) - scoreOf(a.id))[0];
  if (challenger && dwelled >= opts.minDwellMs && scoreOf(challenger.id) > cur * opts.hysteresis) {
    state = cutTo(challenger, 'auto');
    return finish();
  }

  // 5) Quiet spell: leave once the moment has passed, or this match has had its turn.
  const hold = currentMatch ? holdFor(currentMatch, opts) : 0;
  const stillHot = cur >= opts.switchThreshold && now - (lastNews[state.current] ?? 0) < hold;
  const pool = quietPool(eligible, currentMatch);
  if (!stillHot && !challenger && pool.length) {
    const cameForMoment = arrivedBy === 'goal' || arrivedBy === 'auto';
    const elapsed = state.anchor === state.current ? Math.max(state.anchorMs, dwelled) : dwelled;
    const leaveEarly = cameForMoment || (currentMatch?.paused && !userChose && pool.some((m) => !m.paused));
    const wait = Math.max(opts.minDwellMs - dwelled, leaveEarly ? 0 : hold - elapsed);
    if (wait > 0) state.rotateAt = now + wait;
    else {
      const anchor = pool.find((m) => m.id === state.anchor);
      const back = anchor && holdFor(anchor, opts) - state.anchorMs >= opts.minDwellMs ? anchor : null;
      const next = back ?? pickQuiet(pool, state, rankedCount, now, opts)!;
      const reason = back ? 'Back after the action' : tight(next) ? `Tight finish — ${next.minute}'` : 'Checking in while it’s quiet';
      if (!back) state = { ...state, anchor: null };
      state = settle(record(state, next.id, now, reason, 'baseline'), next.id);
    }
  }
  return finish();
}

/**
 * 2x2 grid when 2+ matches are hot at the same time. quad[0] is always the main (audio) match.
 * Tiles keep their slot while the grid is up, so streams don't reload and nothing jumps around.
 */
export function computeQuad(
  state: RZState,
  live: RZMatch[],
  scores: Record<string, number>,
  opts: RZOptions,
  lastBig: Record<string, number>,
  now: number,
  rankedCount: number,
): string[] {
  if (!opts.quadEnabled || !state.current) return [];
  const open = state.quad.length > 0;
  // Harder to open than to keep open, so it doesn't flicker around the threshold.
  const minScore = opts.hotThreshold * (open ? 0.7 : 1);
  const maxAge = opts.quadFreshMs * (open ? 1.3 : 1);
  const hot = live.filter((m) => (scores[m.id] ?? 0) >= minScore && now - (lastBig[m.id] ?? 0) <= maxAge);
  if (hot.length < 2) return [];

  const byScore = (a: RZMatch, b: RZMatch) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0) || (a.rank ?? Infinity) - (b.rank ?? Infinity);
  const others = live.filter((m) => m.id !== state.current);
  const wanted = new Set(hot.filter((m) => m.id !== state.current).sort(byScore).map((m) => m.id));
  for (const id of state.quad) if (others.some((m) => m.id === id)) wanted.add(id);
  const fill = others
    .filter((m) => !m.paused && !isSkipped(state, m.id, now))
    .sort((a, b) => quietWeight(b, scores[b.id] ?? 0, rankedCount, opts) - quietWeight(a, scores[a.id] ?? 0, rankedCount, opts));
  for (const m of fill) wanted.add(m.id);
  const picked = [...wanted].slice(0, 3);

  const slots: (string | null)[] = [1, 2, 3].map((i) => (picked.includes(state.quad[i]) ? state.quad[i] : null));
  const incoming = picked.filter((id) => !slots.includes(id));
  return [state.current, ...slots.map((id) => id ?? incoming.shift()).filter((id): id is string => !!id)];
}

// ---- User actions ----

export function pin(state: RZState, matchId: string | null, now: number): RZState {
  // Unpinning restarts the clock, so the match isn't yanked away the same second.
  if (!matchId) return { ...state, pinned: null, since: now, anchorMs: 0 };
  const s = state.current === matchId ? { ...state } : record(state, matchId, now, 'Pinned', 'pin');
  return { ...s, pinned: matchId };
}

/** Go to a match because the viewer asked. It also becomes the match to come back to. */
export function jump(state: RZState, matchId: string, now: number, reason = 'You picked this one'): RZState {
  const { [matchId]: _cleared, ...skippedUntil } = state.skippedUntil;
  return { ...record({ ...state, pinned: null, skippedUntil }, matchId, now, reason, 'manual'), anchor: matchId, anchorMs: 0 };
}

/** Skip the current match: ignore it for a while and pick the next best right away. */
export function skip(state: RZState, matches: RZMatch[], now: number, opts: RZOptions = DEFAULT_RZ_OPTIONS): RZState {
  if (!state.current) return state;
  const s: RZState = {
    ...state,
    pinned: null,
    skippedUntil: { ...state.skippedUntil, [state.current]: now + opts.skipCooldownMs },
    lastShown: { ...state.lastShown, [state.current]: now },
  };
  const others = matches.filter((m) => m.live && m.id !== state.current);
  const fresh = others.filter((m) => !isSkipped(s, m.id, now));
  const hot = fresh.filter((m) => (s.scores[m.id] ?? 0) >= opts.switchThreshold).sort((a, b) => (s.scores[b.id] ?? 0) - (s.scores[a.id] ?? 0))[0];
  // Everything else skipped already: go round again rather than getting stuck.
  const next = hot ?? pickQuiet(quietPool(fresh.length ? fresh : others, undefined), s, countRanked(matches), now, opts);
  if (!next) return s;
  return { ...record(s, next.id, now, 'Skipped ahead', 'skip'), anchor: next.id, anchorMs: 0 };
}
