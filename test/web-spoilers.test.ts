import { describe, expect, it } from 'vitest';
import type { BoardMatch, MatchDetail, Trigger } from '../shared/types';
import { hideSpoilers, newMemory } from '../web/src/lib/spoilers';

const match = (id: string, home: number, extra: Partial<BoardMatch> = {}) =>
  ({
    id, state: 'in', minute: 30, home: { id: 'h', score: home }, away: { id: 'a', score: 0 }, spark: [], hot: false, swing5m: 0, streams: [], delaySec: 0,
    market: { probs: { home: home ? 0.8 : 0.4, draw: 0.1, away: 0.1 } }, lastEvent: home ? 'Saka 30' : undefined, ...extra,
  }) as unknown as BoardMatch;
const goal = { id: 't1', matchId: 'x', kind: 'goal', at: 0, minute: 30, label: 'GOAL — Saka' } as Trigger;
const other = { ...goal, id: 't2', matchId: 'y' };
const detail = (n: number) => ({ id: 'x', timeline: Array(n), updatedAt: n }) as unknown as MatchDetail;
const feed = (matches: BoardMatch[], triggers: Trigger[] = [], d: MatchDetail | null = null, changes = {}) =>
  ({ board: { now: 0, sim: false, feeds: [], matches }, triggers, detail: d, scoreChanges: changes }) as never as Parameters<typeof hideSpoilers>[0];
const open = (m: BoardMatch) => ({ hidden: [], spoiled: false, score: { home: m.home.score, away: m.away.score } });

describe('spoiler filter', () => {
  it('hides every trace of a goal until the stream shows it, then reveals it', () => {
    const mem = newMemory();
    hideSpoilers(feed([match('x', 0), match('y', 0)], [], detail(1)), open, mem);
    const raw = feed([match('x', 1, { hot: true, swing5m: 40 }), match('y', 1)], [goal, other], detail(2), { x: 1, y: 1 });
    const safe = hideSpoilers(raw, (m) => (m.id === 'x' ? { hidden: [goal], spoiled: true, score: { home: 0, away: 0 } } : open(m)), mem);
    const x = safe.board!.matches[0];
    expect([x.home.score, x.hot, x.swing5m, x.lastEvent, x.market!.probs!.home]).toEqual([0, false, 0, undefined, 0.4]);
    expect(JSON.stringify(safe)).not.toContain('"t1"');
    expect(safe.detail!.updatedAt).toBe(1);
    expect(Object.keys(safe.scoreChanges)).toEqual(['y']);
    expect([...safe.spoiled]).toEqual(['x']);
    // The other match is untouched.
    expect(safe.board!.matches[1].home.score).toBe(1);
    expect(safe.triggers).toEqual([other]);

    const after = hideSpoilers(raw, open, mem);
    expect(after.board!.matches[0].home.score).toBe(1);
    expect(after.triggers).toHaveLength(2);
    expect(after.detail!.updatedAt).toBe(2);
  });

  it('falls back to the last safe score when the right one is unknown', () => {
    const mem = newMemory();
    hideSpoilers(feed([match('x', 0)]), open, mem);
    const safe = hideSpoilers(feed([match('x', 1)], [goal]), () => ({ hidden: [goal], spoiled: true, score: null }), mem);
    expect(safe.board!.matches[0].home.score).toBe(0);
  });

  it('never shows another match’s details in place of hidden ones', () => {
    const mem = newMemory();
    hideSpoilers(feed([match('x', 0)], [], { ...detail(1), id: 'y' }), open, mem);
    const safe = hideSpoilers(feed([match('x', 1)], [goal], detail(2)), () => ({ hidden: [goal], spoiled: true, score: null }), mem);
    expect(safe.detail).toBeNull();
  });
});
