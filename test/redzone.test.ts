import { describe, expect, it } from 'vitest';
import { DEFAULT_RZ_OPTIONS, RZMatch, RZState, baselineMatch, initialState, jump, pin, skip, step } from '../shared/redzone';
import type { Trigger, TriggerKind } from '../shared/types';

const T0 = 1_000_000_000;
const S = 1000;

const match = (id: string, rank: number | null, extra: Partial<RZMatch> = {}): RZMatch => ({
  id,
  live: true,
  rank,
  minute: 30,
  homeScore: 0,
  awayScore: 0,
  delaySec: 0,
  hasStream: true,
  name: id.toUpperCase(),
  ...extra,
});

let n = 0;
const trig = (matchId: string, kind: TriggerKind, at: number, label = `${kind} ${matchId}`): Trigger => ({ id: `t${++n}`, matchId, kind, at, minute: 30, label });

/** Run the engine once a second from `from` to `to`. */
function run(state: RZState, matches: RZMatch[], triggers: Trigger[], from: number, to: number, opts = DEFAULT_RZ_OPTIONS) {
  let s = state;
  for (let t = from; t <= to; t += S) s = step(s, matches, triggers, t, opts);
  return s;
}

const A = match('a', 1);
const B = match('b', 2);
const C = match('c', 3);
const all = [A, B, C];

describe('start-up and baseline', () => {
  it('starts on the highest-volume live match', () => {
    const s = step(initialState(), all, [], T0);
    expect(s.current).toBe('a');
    expect(s.history[0].kind).toBe('baseline');
  });

  it('prefers matches with a stream for the baseline', () => {
    const s = step(initialState(), [match('a', 1, { hasStream: false }), B], [], T0);
    expect(s.current).toBe('b');
  });

  it('returns to the baseline once things calm down (after the dwell)', () => {
    const triggers = [trig('c', 'red_card', T0)];
    let s = run(step(initialState(), all, [], T0 - 60 * S), all, triggers, T0 - 59 * S, T0 + 2 * S);
    expect(s.current).toBe('c');
    // Red card decays below the switch threshold after a couple of half-lives.
    s = run(s, all, triggers, T0 + 3 * S, T0 + 240 * S);
    expect(s.current).toBe('a');
    expect(s.history[0].kind).toBe('baseline');
  });

  it('has nothing to show when no match is live', () => {
    const s = step(initialState(), [match('a', 1, { live: false })], [], T0);
    expect(s.current).toBeNull();
  });
});

describe('minimum dwell', () => {
  it('does not leave a match within 45s for a non-goal moment', () => {
    let s = step(initialState(), all, [], T0); // on A
    const triggers = [trig('b', 'penalty', T0 + 10 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 44 * S);
    expect(s.current).toBe('a');
    s = run(s, all, triggers, T0 + 45 * S, T0 + 46 * S);
    expect(s.current).toBe('b');
    expect(s.lastReason).toBe('penalty b');
  });

  it('a goal elsewhere overrides the dwell immediately', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('c', 'goal', T0 + 5 * S, 'GOAL — Saka 63\'')];
    s = run(s, all, triggers, T0 + S, T0 + 5 * S);
    expect(s.current).toBe('c');
    expect(s.history[0].kind).toBe('goal');
    expect(s.lastReason).toBe("GOAL — Saka 63'");
  });

  it('a goal is only acted on once', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('c', 'goal', T0 + 5 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 6 * S);
    s = jump(s, 'a', T0 + 7 * S);
    s = run(s, all, triggers, T0 + 8 * S, T0 + 20 * S);
    expect(s.current).toBe('a');
  });

  it('hysteresis: a slightly bigger moment does not cause ping-pong', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('a', 'red_card', T0 + 50 * S), trig('b', 'red_card', T0 + 50 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 120 * S);
    // B has a lower volume rank so never beats A by the hysteresis margin.
    expect(s.current).toBe('a');
  });
});

describe('stream delay', () => {
  it('waits for the stream delay before cutting to a goal', () => {
    const delayed = [A, match('b', 2, { delaySec: 20 }), C];
    let s = step(initialState(), delayed, [], T0);
    const triggers = [trig('b', 'goal', T0 + 5 * S)];
    s = run(s, delayed, triggers, T0 + S, T0 + 24 * S);
    expect(s.current).toBe('a'); // goal hasn't happened on B's stream yet
    s = run(s, delayed, triggers, T0 + 25 * S, T0 + 25 * S);
    expect(s.current).toBe('b');
  });

  it('a stale goal (older than the override window) does not force a cut', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('b', 'goal', T0 - 5 * 60 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 10 * S);
    expect(s.current).toBe('a');
  });
});

describe('volume rank breaks ties', () => {
  it('equal moments in two matches go to the bigger market', () => {
    let s = step(initialState(), [C, B, match('d', 4)], [], T0); // starts on b (rank 2)
    s = jump(s, 'd', T0); // sit on a small match
    const triggers = [trig('b', 'penalty', T0 + 50 * S), trig('c', 'penalty', T0 + 50 * S)];
    s = run(s, [C, B, match('d', 4)], triggers, T0 + S, T0 + 52 * S);
    expect(s.current).toBe('b');
  });
});

describe('quad box', () => {
  it('shows a 2x2 grid with the main match first when 2+ matches are hot', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('b', 'goal', T0 + S), trig('c', 'goal', T0 + 2 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 3 * S);
    expect(s.quad.length).toBeGreaterThanOrEqual(3);
    expect(s.quad[0]).toBe(s.current);
    expect(new Set(s.quad)).toEqual(new Set(['a', 'b', 'c']));
  });

  it('is empty when only one match is hot, or when disabled', () => {
    let s = step(initialState(), all, [], T0);
    s = run(s, all, [trig('b', 'goal', T0 + S)], T0 + S, T0 + 3 * S);
    expect(s.quad).toEqual([]);
    const triggers = [trig('b', 'goal', T0 + S), trig('c', 'goal', T0 + 2 * S)];
    const off = run(step(initialState(), all, [], T0), all, triggers, T0 + S, T0 + 3 * S, { ...DEFAULT_RZ_OPTIONS, quadEnabled: false });
    expect(off.quad).toEqual([]);
  });
});

describe('controls', () => {
  it('pin holds a match through goals elsewhere; unpin releases it', () => {
    let s = step(initialState(), all, [], T0);
    s = pin(s, 'b', T0);
    const triggers = [trig('c', 'goal', T0 + 5 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 10 * S);
    expect(s.current).toBe('b');
    s = pin(s, null, T0 + 11 * S);
    expect(s.pinned).toBeNull();
  });

  it('skip moves on and ignores the skipped match for the cooldown', () => {
    let s = step(initialState(), all, [], T0);
    s = skip(s, all, T0 + S);
    expect(s.current).not.toBe('a');
    expect(s.history[0].kind).toBe('skip');
    s = run(s, all, [], T0 + 2 * S, T0 + 100 * S);
    expect(s.current).not.toBe('a'); // baseline (a) is skipped for 2 minutes
    expect(baselineMatch(all, s, T0 + 100 * S)?.id).not.toBe('a');
    s = run(s, all, [], T0 + 101 * S, T0 + 200 * S);
    expect(s.current).toBe('a'); // cooldown over, back to baseline
  });

  it('jump switches immediately and records a manual switch', () => {
    let s = step(initialState(), all, [], T0);
    s = jump(s, 'c', T0 + S);
    expect(s.current).toBe('c');
    expect(s.history[0].kind).toBe('manual');
    // and dwell applies from the jump
    s = run(s, all, [], T0 + 2 * S, T0 + 30 * S);
    expect(s.current).toBe('c');
  });

  it('moves on right away when the current match ends', () => {
    let s = step(initialState(), all, [], T0);
    const ended = [match('a', 1, { live: false }), B, C];
    s = step(s, ended, [], T0 + S);
    expect(s.current).toBe('b');
    expect(s.history[0].kind).toBe('ended');
  });

  it('keeps a bounded switch history, newest first', () => {
    let s = step(initialState(), all, [], T0);
    for (let i = 1; i <= 60; i++) s = jump(s, i % 2 ? 'b' : 'c', T0 + i * S);
    expect(s.history.length).toBe(50);
    expect(s.history[0].at).toBe(T0 + 60 * S);
  });
});
