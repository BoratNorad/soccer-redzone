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
    s = run(s, all, triggers, T0 + 3 * S, T0 + 120 * S);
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
    const triggers = [trig('b', 'red_card', T0 + 10 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 44 * S);
    expect(s.current).toBe('a');
    s = run(s, all, triggers, T0 + 45 * S, T0 + 46 * S);
    expect(s.current).toBe('b');
    expect(s.lastReason).toBe('red_card b');
  });

  it('a penalty elsewhere overrides the dwell, and we stay until the kick is settled', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('c', 'penalty', T0 + 5 * S), trig('b', 'red_card', T0 + 60 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 5 * S);
    expect(s.current).toBe('c');
    s = run(s, all, triggers, T0 + 6 * S, T0 + 120 * S); // recorded kicks came 79-113s after the award
    expect(s.current).toBe('c');
    s = run(s, all, triggers, T0 + 121 * S, T0 + 260 * S); // never taken, as far as we know
    expect(s.current).not.toBe('c');
  });

  it('a goal elsewhere still interrupts the wait for a penalty', () => {
    let s = step(initialState(), all, [], T0);
    const triggers = [trig('c', 'penalty', T0 + 5 * S), trig('b', 'goal', T0 + 30 * S)];
    s = run(s, all, triggers, T0 + S, T0 + 30 * S);
    expect(s.current).toBe('b');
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
    s = run(s, all, [], T0 + 101 * S, T0 + 400 * S);
    expect(s.history.some((h) => h.matchId === 'a' && h.at > T0 + 121 * S)).toBe(true); // cooldown over, back in the rotation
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

// ---------------- A busy slate: 27 live at once ----------------

/** Repeatable random numbers. */
function rng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

const slate = (count = 27, extra: (i: number) => Partial<RZMatch> = () => ({})) =>
  Array.from({ length: count }, (_, i) => match(`m${i + 1}`, i < 12 ? i + 1 : null, { hasStream: false, ...extra(i) }));

/** An hour with realistic event rates (per match, per hour). */
function busyHour(matches: RZMatch[], seed: number): Trigger[] {
  const rnd = rng(seed);
  const rates: [TriggerKind, number][] = [['goal', 1.8], ['penalty', 0.2], ['var', 0.25], ['red_card', 0.12], ['swing', 1.5], ['chance', 5]];
  const out: Trigger[] = [];
  for (const m of matches) for (const [kind, perHour] of rates) for (let t = 0; t < 3600; t++) if (rnd() < perHour / 3600) out.push(trig(m.id, kind, T0 + t * S));
  return out.sort((a, b) => a.at - b.at);
}

function simulate(matches: RZMatch[], triggers: Trigger[], seconds = 3600) {
  let s = initialState();
  const cuts: { from: string; to: string; stayed: number; kind: string; trigger?: TriggerKind; at: number }[] = [];
  let quadSec = 0;
  let quadChanges = 0;
  for (let i = 0; i <= seconds; i++) {
    const now = T0 + i * S;
    // Like the real feed: a trigger is only known once it has been detected.
    const next = step(s, matches, triggers.filter((t) => t.at <= now), now);
    if (s.current && next.current && next.current !== s.current) cuts.push({ from: s.current, to: next.current, stayed: now - s.since, kind: next.history[0].kind, trigger: next.history[0].triggerKind, at: now });
    if (next.quad.length) quadSec++;
    if (!!next.quad.length !== !!s.quad.length) quadChanges++;
    if (next.quad.length) {
      expect(next.quad[0]).toBe(next.current);
      expect(new Set(next.quad).size).toBe(next.quad.length);
    }
    s = next;
  }
  return { s, cuts, quadShare: quadSec / seconds, quadChanges };
}

describe('busy slate (27 live matches, no streams)', () => {
  it.each([1, 2, 3, 4, 5])('an hour of football, seed %i: no ping-pong, no flicker, no sticking', (seed) => {
    const matches = slate();
    const triggers = busyHour(matches, seed);
    const { cuts, quadShare, quadChanges } = simulate(matches, triggers);

    // Only a goal or a penalty may cut a visit short of the 45s dwell, and then never under 12s after a goal.
    for (const [i, c] of cuts.entries()) {
      if (c.kind !== 'goal' && c.trigger !== 'penalty') expect(c.stayed).toBeGreaterThanOrEqual(45 * S);
      else if (cuts[i - 1]?.kind === 'goal') expect(c.stayed).toBeGreaterThanOrEqual(12 * S);
    }
    // A -> B -> A only when A did something new, or was cut off before it had a proper look.
    for (let i = 1; i < cuts.length; i++) {
      if (cuts[i].to !== cuts[i - 1].from) continue;
      const news = triggers.some((t) => t.matchId === cuts[i].to && t.at > cuts[i - 1].at && t.at <= cuts[i].at);
      expect(news || cuts[i - 1].stayed <= 30 * S).toBe(true);
    }
    expect(cuts.length).toBeGreaterThan(40);
    expect(cuts.length).toBeLessThan(110);
    // Longest: a full 75s turn, then a penalty awarded there at the very end (150s hold).
    expect(Math.max(...cuts.map((c) => c.stayed))).toBeLessThanOrEqual(225 * S);
    expect(quadShare).toBeLessThan(0.6);
    expect(quadChanges).toBeLessThan(60);
  });

  it('quiet hour: tours the slate, big markets more often, and everyone gets a turn', () => {
    const { cuts } = simulate(slate(), [], 3600);
    const visits = (id: string) => cuts.filter((c) => c.to === id).length + (id === 'm1' ? 1 : 0);
    for (const m of slate()) expect(visits(m.id)).toBeGreaterThanOrEqual(1);
    expect(visits('m1')).toBeGreaterThan(visits('m27'));
    expect(cuts.every((c) => c.stayed === 75 * S)).toBe(true);
  });

  it('avoids matches at half-time while others are playing', () => {
    const matches = slate(27, (i) => ({ paused: i < 20 }));
    const { cuts } = simulate(matches, [], 1200);
    expect(cuts.every((c) => Number(c.to.slice(1)) > 20)).toBe(true);
  });

  it('still rotates when every match is at half-time together', () => {
    const { cuts } = simulate(slate(27, () => ({ paused: true })), [], 600);
    expect(new Set(cuts.map((c) => c.to)).size).toBeGreaterThan(5);
  });

  it('favours tight finishes when it is quiet', () => {
    const matches = slate(27, (i) => (i === 25 ? { minute: 88, homeScore: 1, awayScore: 1 } : {}));
    const { cuts } = simulate(matches, [], 400);
    expect(cuts.slice(0, 2).map((c) => c.to)).toContain('m26');
  });

  it('goals that land together are each shown, 12s apart, once', () => {
    const matches = slate();
    const triggers = ['m5', 'm14', 'm20'].map((id) => trig(id, 'goal', T0 + 20 * S));
    const { cuts } = simulate(matches, triggers, 60);
    expect(cuts.filter((c) => c.kind === 'goal').map((c) => c.to).sort()).toEqual(['m14', 'm20', 'm5']);
    expect(cuts.slice(1, 3).map((c) => c.stayed)).toEqual([12 * S, 12 * S]);
  });

  it('a moment already watched does not pull the screen back', () => {
    const matches = slate();
    const { cuts } = simulate(matches, [trig('m20', 'goal', T0 + 10 * S)], 600);
    expect(cuts.filter((c) => c.to === 'm20').length).toBe(1);
  });

  it('stays on the only stream unless something happens elsewhere', () => {
    const matches = slate(27, (i) => ({ hasStream: i === 7 }));
    expect(simulate(matches, [], 1200).cuts).toEqual([]);
    const { s, cuts } = simulate(matches, [trig('m20', 'goal', T0 + 60 * S)], 400);
    expect(cuts.map((c) => c.to)).toEqual(['m20', 'm8']);
    expect(s.current).toBe('m8');
  });

  it('says when the next quiet-spell move is due', () => {
    let s = run(initialState(), slate(), [], T0, T0 + 10 * S);
    expect(s.rotateAt).toBe(T0 + 75 * S);
    s = run(pin(s, s.current, T0 + 11 * S), slate(), [], T0 + 11 * S, T0 + 12 * S);
    expect(s.rotateAt).toBeNull();
  });
});

describe('quad picks on a busy slate', () => {
  it('fills spare tiles with interesting matches, never one at half-time', () => {
    const matches = slate(27, (i) => (i < 5 ? { paused: true } : i === 25 ? { minute: 89 } : {}));
    const triggers = [trig('m20', 'goal', T0 + S), trig('m21', 'penalty', T0 + S)];
    const s = run(step(initialState(), matches, [], T0), matches, triggers, T0 + S, T0 + 3 * S);
    expect(s.quad.slice(0, 2)).toEqual(['m20', 'm21']);
    expect(s.quad).toContain('m26'); // 89', level
    expect(s.quad.some((id) => ['m1', 'm2', 'm3', 'm4', 'm5'].includes(id))).toBe(false);
  });

  it('keeps tiles in their slots; promoting one swaps it with the main match', () => {
    const matches = slate();
    const triggers = [trig('m20', 'goal', T0 + S), trig('m21', 'red_card', T0 + S)];
    let s = run(step(initialState(), matches, [], T0), matches, triggers, T0 + S, T0 + 5 * S);
    const before = s.quad;
    s = run(s, matches, triggers, T0 + 6 * S, T0 + 30 * S);
    expect(s.quad).toEqual(before);
    s = jump(s, before[2], T0 + 31 * S);
    expect(s.quad).toEqual([before[2], before[1], before[0], before[3]]); // at once, not a tick later
    s = step(s, matches, triggers, T0 + 31 * S);
    expect(s.quad[0]).toBe(before[2]);
    expect(s.quad[1]).toBe(before[1]);
    expect(s.quad[2]).toBe(before[0]);
    expect(s.quad[3]).toBe(before[3]);
  });

  it('closes once the action is a couple of minutes old', () => {
    const matches = slate();
    const triggers = [trig('m1', 'goal', T0 + S), trig('m2', 'goal', T0 + S)];
    const s = run(step(initialState(), matches, [], T0), matches, triggers, T0 + S, T0 + 130 * S);
    expect(s.quad).toEqual([]);
  });
});

describe('controls on a busy slate', () => {
  it('unpinning does not yank the match away', () => {
    let s = pin(step(initialState(), slate(), [], T0), 'm9', T0);
    s = run(s, slate(), [], T0 + S, T0 + 600 * S);
    expect(s.current).toBe('m9');
    s = run(pin(s, null, T0 + 601 * S), slate(), [], T0 + 602 * S, T0 + 640 * S);
    expect(s.current).toBe('m9');
  });

  it('a pinned match is released when it ends', () => {
    let s = pin(step(initialState(), slate(), [], T0), 'm9', T0);
    s = step(s, slate(27, (i) => ({ live: i !== 8 })), [], T0 + S);
    expect(s.pinned).toBeNull();
    expect(s.current).not.toBe('m9');
  });

  it('repeated skips never get stuck, even after skipping everything', () => {
    let s = step(initialState(), all, [], T0);
    for (let i = 1; i <= 7; i++) {
      const before = s.current;
      s = skip(s, all, T0 + i * S);
      expect(s.current).not.toBe(before);
      s = step(s, all, [], T0 + i * S);
      expect(s.current).not.toBe(before);
    }
  });

  it('a goal that went in before the viewer jumped away does not drag them back', () => {
    const matches = slate();
    const triggers = [trig('m5', 'goal', T0 + 20 * S), trig('m14', 'goal', T0 + 20 * S)];
    let s = run(initialState(), matches, triggers, T0, T0 + 22 * S);
    s = run(jump(s, 'm3', T0 + 23 * S), matches, triggers, T0 + 23 * S, T0 + 60 * S);
    expect(s.current).toBe('m3');
    // but a new one does cut in
    s = step(s, matches, [...triggers, trig('m6', 'goal', T0 + 61 * S)], T0 + 61 * S);
    expect(s.current).toBe('m6');
  });

  it('jumping to a skipped match un-skips it', () => {
    let s = step(initialState(), slate(), [], T0);
    const first = s.current!;
    s = jump(skip(s, slate(), T0 + S), first, T0 + 2 * S);
    expect(s.skippedUntil[first]).toBeUndefined();
  });
});

describe('ended matches', () => {
  it('lets a delayed stream finish before leaving', () => {
    const on = [match('a', 1, { delaySec: 20 }), B];
    const off = [match('a', 1, { delaySec: 20, live: false }), B];
    let s = step(initialState(), on, [], T0);
    s = run(s, off, [], T0 + S, T0 + 20 * S);
    expect(s.current).toBe('a');
    s = step(s, off, [], T0 + 21 * S);
    expect(s.current).toBe('b');
  });

  it('goes blank when the last match ends, and picks up the next kick-off', () => {
    let s = step(initialState(), [A], [], T0);
    s = step(s, [match('a', 1, { live: false })], [], T0 + S);
    expect(s.current).toBeNull();
    s = step(s, [match('a', 1, { live: false }), B], [], T0 + 2 * S);
    expect(s.current).toBe('b');
  });

  it('records what kind of moment caused a cut', () => {
    let s = step(initialState(), all, [], T0);
    s = run(s, all, [trig('b', 'penalty', T0 + 40 * S)], T0 + S, T0 + 46 * S);
    expect(s.history[0]).toMatchObject({ matchId: 'b', kind: 'auto', triggerKind: 'penalty' });
  });
});
