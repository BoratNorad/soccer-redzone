import { describe, expect, it } from 'vitest';
import type { BoardMatch, BoardPayload, Trigger } from '../shared/types';
import { calledOff, countdown, dayDiff, dayLabel, diffScores, filterByLeague, goalFlash, groupBoard, hasScore, heldUp, leagueOptions, scoresDelayed, serverStarting, tickerItems, winner } from '../web/src/lib/board';

const NOW = Date.parse('2026-12-29T03:00:00Z'); // 10pm on Dec 28 in New York
const NY = 'America/New_York';
const H = 3600_000;

const mk = (id: string, state: BoardMatch['state'], kickoff: number, o: { vol?: number; score?: [number, number]; league?: string; clock?: string } = {}): BoardMatch => {
  const team = (n: string, score: number) => ({ id: n, name: n, short: n, abbr: n.slice(0, 3), score });
  return {
    id,
    league: o.league ?? 'eng.1',
    leagueName: o.league ?? 'English Premier League',
    kickoff: new Date(kickoff).toISOString(),
    state,
    clock: o.clock ?? (state === 'in' ? "30'" : state === 'post' ? 'FT' : 'Scheduled'),
    minute: 30,
    period: 1,
    statusDetail: '',
    home: team(`${id}-home`, o.score?.[0] ?? 0),
    away: team(`${id}-away`, o.score?.[1] ?? 0),
    market: o.vol == null ? null : { gameId: id, slug: id, title: id, volume24h: o.vol, probs: null, url: '', updatedAt: 0 },
    volumeRank: null,
    spark: [],
    hot: false,
    swing5m: 0,
    streams: [],
    delaySec: 0,
  };
};
const board = (matches: BoardMatch[], now = NOW, feeds: BoardPayload['feeds'] = []): BoardPayload => ({ now, sim: false, matches, feeds });
const ids = (l: BoardMatch[]) => l.map((m) => m.id);

describe('days in the viewer’s timezone', () => {
  it('labels a UTC-today fixture as tomorrow for a New York evening', () => {
    const kick = Date.parse('2026-12-29T20:15:00Z');
    expect(dayDiff(kick, NOW, NY)).toBe(1);
    expect(dayDiff(kick, NOW, 'UTC')).toBe(0);
    expect(dayLabel(kick, NOW, NY)).toBe('Tomorrow · Tue, Dec 29');
    expect(dayLabel(kick + 72 * H, NOW, NY)).toBe('Fri, Jan 1');
  });
  it('counts whole days across a clock change', () => {
    expect(dayDiff(Date.parse('2026-03-09T03:30:00Z'), Date.parse('2026-03-07T17:00:00Z'), NY)).toBe(1);
  });
  it('counts down only when kickoff is near', () => {
    expect(countdown(NOW + 12 * 60_000, NOW)).toBe('in 12m');
    expect(countdown(NOW + 65 * 60_000, NOW)).toBe('in 1h 5m');
    expect(countdown(NOW + 2 * H, NOW)).toBe('in 2h');
    expect(countdown(NOW - 1000, NOW)).toBe('starting');
    expect(countdown(NOW + 4 * H, NOW)).toBeNull();
  });
});

describe('groupBoard', () => {
  const list = [
    mk('soon', 'pre', NOW + 20 * 60_000, { vol: 1 }),
    mk('live-small', 'in', NOW - H, { vol: 10 }),
    mk('live-none', 'in', NOW - H),
    mk('live-big', 'in', NOW - H, { vol: 900 }),
    mk('tom-late-big', 'pre', NOW + 20 * H, { vol: 500 }),
    mk('tom-early', 'pre', NOW + 15 * H, { vol: 5 }),
    mk('done', 'post', NOW - 5 * H),
    mk('off', 'post', NOW - 5 * H, { clock: 'Postponed' }),
    mk('overdue', 'pre', NOW - 60_000),
  ];
  it('puts live first by volume, then soon by kickoff, then days', () => {
    const g = groupBoard(list, NOW, 'volume', NY);
    expect(ids(g.live)).toEqual(['live-big', 'live-small', 'live-none']);
    expect(ids(g.soon)).toEqual(['overdue', 'soon']);
    expect(ids(g.off)).toEqual(['off']);
    expect(g.results.flatMap((d) => ids(d.matches))).toEqual(['done']);
    expect(g.later.map((d) => d.label)).toEqual(['Tomorrow · Tue, Dec 29']);
    expect(ids(g.later[0].matches)).toEqual(['tom-late-big', 'tom-early']);
    expect(ids(groupBoard(list, NOW, 'kickoff', NY).later[0].matches)).toEqual(['tom-early', 'tom-late-big']);
  });
  it('loses no match', () => {
    const g = groupBoard(list, NOW, 'volume', NY);
    const n = g.live.length + g.soon.length + g.off.length + [...g.later, ...g.results].reduce((s, d) => s + d.matches.length, 0);
    expect(n).toBe(list.length);
  });
});

describe('match phase', () => {
  const p = (phase: BoardMatch['phase'], state: BoardMatch['state'] = 'post') => ({ ...mk('x', state, NOW), phase });
  it('never treats a called-off match as a result, whatever state ESPN gives it', () => {
    for (const phase of ['postponed', 'canceled', 'abandoned'] as const) {
      expect(calledOff(p(phase))).toBeTruthy();
      expect(hasScore(p(phase))).toBe(false);
    }
    expect(calledOff(p('finished'))).toBeNull();
    expect(hasScore(p('finished'))).toBe(true);
  });
  it('keeps delayed and suspended matches in play', () => {
    expect(calledOff(p('delayed', 'pre'))).toBeNull();
    expect(heldUp(p('delayed', 'pre'))).toBe('Delayed');
    expect(heldUp(p('suspended', 'in'))).toBe('Suspended');
    expect(ids(groupBoard([p('delayed', 'pre')], NOW).soon)).toEqual(['x']);
  });
  it('lets penalties decide a level score', () => {
    const m = mk('x', 'post', NOW, { score: [1, 1] });
    expect(winner(m)).toBe(0);
    expect(winner({ ...m, shootout: { home: 3, away: 4 } })).toBe(-1);
  });
});

describe('tickerItems', () => {
  it('orders live, soon, today’s results and leaves out old finals and postponements', () => {
    const items = tickerItems(
      [
        mk('old', 'post', NOW - 30 * H),
        mk('today', 'post', NOW - 8 * H),
        mk('off', 'post', NOW - 2 * H, { clock: 'Postponed' }),
        mk('later', 'pre', NOW + 10 * H),
        mk('soon', 'pre', NOW + H),
        mk('live', 'in', NOW - H),
      ],
      NOW,
      NY,
    );
    expect(ids(items)).toEqual(['live', 'soon', 'today']);
  });
  it('falls back to the next fixtures, never to old finals', () => {
    expect(ids(tickerItems([mk('old', 'post', NOW - 30 * H), mk('later', 'pre', NOW + 10 * H)], NOW, NY))).toEqual(['later']);
  });
});

describe('league filter', () => {
  const list = [mk('a', 'in', NOW, { league: 'eng.3' }), mk('b', 'pre', NOW, { league: 'eng.1' }), mk('c', 'pre', NOW, { league: 'xyz.1' })];
  it('lists leagues in a fixed order with counts', () => {
    expect(leagueOptions(list).map((o) => [o.league, o.total, o.live])).toEqual([
      ['eng.1', 1, 0],
      ['eng.3', 1, 1],
      ['xyz.1', 1, 0],
    ]);
  });
  it('treats an empty selection as all', () => {
    expect(filterByLeague(list, [])).toHaveLength(3);
    expect(ids(filterByLeague(list, ['eng.3']))).toEqual(['a']);
  });
});

describe('score changes', () => {
  const at = (score: [number, number], now: number, state: BoardMatch['state'] = 'in') => board([mk('m', state, NOW - H, { score })], now);
  it('marks which side scored, then expires', () => {
    const c = diffScores(at([0, 0], NOW), at([0, 1], NOW + 5000), {});
    expect(c.m).toMatchObject({ side: 'away', kind: 'goal' });
    expect(diffScores(at([0, 1], NOW + 5000), at([0, 1], NOW + 50_000), c).m).toBeDefined();
    expect(diffScores(at([0, 1], NOW + 5000), at([0, 1], NOW + 200_000), c)).toEqual({});
  });
  it('does not call a goal scored during an outage a fresh one', () => {
    expect(diffScores(at([0, 0], NOW), at([1, 0], NOW + 600_000), {}).m.kind).toBe('missed');
  });
  it('marks a goal taken away as a correction', () => {
    expect(diffScores(at([1, 0], NOW), at([0, 0], NOW + 5000), {}).m.kind).toBe('corrected');
  });
  it('stays quiet on the first board and for matches seen for the first time', () => {
    expect(diffScores(null, at([2, 1], NOW), {})).toEqual({});
    expect(diffScores(board([]), at([2, 1], NOW), {})).toEqual({});
  });
  it('uses a recent goal trigger for the scorer, and on a fresh page load', () => {
    const t: Trigger = { id: 't', matchId: 'm', kind: 'goal', at: NOW - 10_000, minute: 55, label: "GOAL — Saka 55'" };
    expect(goalFlash('m', {}, [t], NOW)).toMatchObject({ kind: 'goal', label: t.label });
    expect(goalFlash('m', {}, [t], NOW + 200_000)).toBeNull();
    expect(goalFlash('m', { m: { side: 'home', kind: 'corrected', at: NOW } }, [t], NOW)?.label).toBeUndefined();
  });
});

describe('feed health', () => {
  const f = (lastOk: number | null, stale: boolean) => [{ name: 'ESPN scores', lastOk, lastError: null, stale, backoffUntil: null }];
  it('tells a server that just started from a day without matches', () => {
    expect(serverStarting(board([], NOW, f(null, false)))).toBe(true);
    expect(serverStarting(board([], NOW, f(NOW, false)))).toBe(false);
  });
  it('reports delayed scores', () => {
    expect(scoresDelayed(board([], NOW, f(NOW, true)))).toBe(true);
  });
});
