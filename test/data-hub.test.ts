import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Hub, SummaryUpdate } from '../server/hub';
import type { RawPlay } from '../server/plays';
import { Poller, summaryInterval } from '../server/poller';
import { newScoreState, readScore } from '../server/score';
import type { PolyGame } from '../server/sources/polymarket';
import { DataStore } from '../server/store';
import { TeamMatcher } from '../shared/teams';
import type { MatchCore, Trigger } from '../shared/types';

const T = Date.parse('2026-12-29T19:30:00Z');
const S = 1000;

function core(h = 0, a = 0, o: Partial<MatchCore> = {}): MatchCore {
  return {
    id: '1', league: 'eng.1', leagueName: 'EPL', kickoff: new Date(T).toISOString(), state: 'in', clock: "30'", minute: 30, period: 1, statusDetail: '', phase: 'live',
    home: { id: 'h', name: 'Hull City', short: 'Hull', abbr: 'HUL', score: h },
    away: { id: 'a', name: 'Leeds United', short: 'Leeds', abbr: 'LEE', score: a },
    ...o,
  };
}
const summary = (h: number, a: number, plays: RawPlay[] = [], o: Partial<SummaryUpdate> = {}): SummaryUpdate => ({ plays, timeline: [], commentary: [], stats: [], lineups: [], scores: { home: h, away: a }, ...o });
const goal = (id: string, clock = "30'"): RawPlay => ({ id, seq: 1, type: 'goal', text: '', clock, sec: null, key: true, scorer: `Player ${id}` });
const game = (o: Partial<PolyGame> = {}): PolyGame => ({
  gameId: 'g1', sportCode: 'epl', slug: 's', title: 't', kickoff: T, homeNames: ['Hull City AFC'], awayNames: ['Leeds United FC'], volume24h: 10,
  probs: { home: 0.2, draw: 0.3, away: 0.5 }, tokens: { home: 'H', draw: 'D', away: 'A' }, url: '', ended: false, ...o,
});
function setup() {
  const hub = new Hub(false, new DataStore(path.join(os.tmpdir(), 'rz-none')), new TeamMatcher());
  const fired: Trigger[] = [];
  hub.on('trigger', (t: Trigger) => fired.push(t));
  const kinds = (k: string) => new Set(fired.filter((t) => t.kind === k).map((t) => t.id)).size;
  const score = () => { const m = hub.board().matches[0]; return `${m.home.score}-${m.away.score}`; };
  return { hub, fired, kinds, score };
}

describe('score tracking', () => {
  it('fires again for a goal after a disallowed one', () => {
    const { hub, kinds, score } = setup();
    hub.setFixtures([core(0)], T);
    hub.setFixtures([core(1)], T + 15 * S);
    expect(kinds('goal')).toBe(1);
    for (const t of [30, 45, 60]) hub.setFixtures([core(0)], T + t * S);
    expect(score()).toBe('0-0');
    expect(kinds('var')).toBe(1);
    hub.setFixtures([core(1)], T + 300 * S);
    hub.setFixtures([core(1)], T + 315 * S);
    expect(kinds('goal')).toBe(2);
  });
  it('ignores the scoreboard lagging behind the summary', () => {
    const { hub, kinds, score } = setup();
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(1, 0), T + 2 * S);
    for (let t = 3; t < 60; t += 6) {
      hub.setFixtures([core(0)], T + t * S);
      hub.setSummary('1', summary(1, 0), T + (t + 3) * S);
      expect(score()).toBe('1-0');
    }
    hub.setFixtures([core(1)], T + 70 * S);
    expect(kinds('goal')).toBe(1);
    expect(kinds('var')).toBe(0);
  });
  it('fires for the other team right after a disallowed goal, but not for a corrected scorer', () => {
    const s = newScoreState({ home: 1, away: 0 }, 0);
    expect(readScore(s, { home: 0, away: 1 }, 10)).toEqual({ goals: 0, revoked: false });
    expect(readScore(s, { home: 0, away: 2 }, 20).goals).toBe(1);
  });
  it('does not announce goals missed during an outage', () => {
    const { hub, kinds, score } = setup();
    hub.setFixtures([core(0)], T);
    hub.setFixtures([core(2)], T + 10 * 60 * S);
    expect(score()).toBe('2-0');
    expect(kinds('goal')).toBe(0);
  });
  it('does not announce plays missed during an outage, but does announce the current ones', () => {
    const { hub, fired } = setup();
    const red = (id: string, clock: string): RawPlay => ({ ...goal(id, clock), type: 'red-card' });
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(0, 0), T + S);
    hub.setFixtures([core(0, 0, { minute: 42, clock: "42'" })], T + 720 * S);
    hub.setSummary('1', summary(0, 0, [red('r1', "33'"), red('r2', "41'")]), T + 721 * S);
    expect(fired.map((t) => t.label)).toEqual(["Red card — r2 41'"]);
  });
  it('fires once when play and score arrive together, or the score comes first', () => {
    const { hub, kinds, fired } = setup();
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(0, 0), T + S);
    hub.setSummary('1', summary(1, 0, [goal('p1')]), T + 13 * S);
    hub.setFixtures([core(1)], T + 15 * S);
    expect(kinds('goal')).toBe(1);
    hub.setFixtures([core(2)], T + 200 * S);
    hub.setSummary('1', summary(2, 0, [goal('p1'), goal('p2')]), T + 205 * S);
    expect(kinds('goal')).toBe(2);
    expect(fired.at(-1)!.label).toContain('p2');
  });
  it('does not announce a goal from a long outage, whichever feed recovers first', () => {
    for (const first of ['summary', 'board']) {
      const { hub, kinds, score } = setup();
      hub.setFixtures([core(0)], T);
      hub.setSummary('1', summary(0, 0), T + S);
      const plays = [goal('p1', "31'")];
      const read = { summary: (t: number) => hub.setSummary('1', summary(0, 1, plays), T + t * S), board: (t: number) => hub.setFixtures([core(0, 1)], T + t * S) };
      for (const t of [300, 312, 324, 390]) {
        read[first as 'summary' | 'board'](t);
        read[first === 'board' ? 'summary' : 'board'](t + 5);
      }
      expect(score()).toBe('0-1');
      expect(kinds('goal')).toBe(0);
    }
  });
  it('does not take rows from before an outage for a new reading', () => {
    const { hub, kinds, score } = setup();
    const row = core(0);
    hub.setFixtures([row], T);
    hub.setFixtures([row], T + 290 * S, new Set([row])); // another day's scores came back first
    hub.setFixtures([core(1)], T + 300 * S);
    expect(score()).toBe('1-0');
    expect(kinds('goal')).toBe(0);
  });
  it('announces a goal seconds after a disallowed one, with the right scorer', () => {
    const { hub, fired, kinds, score } = setup();
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(0, 0), T + S);
    hub.setSummary('1', summary(1, 0, [goal('p1')]), T + 12 * S);
    hub.setFixtures([core(1)], T + 15 * S);
    hub.setSummary('1', summary(0, 0), T + 60 * S);
    hub.setFixtures([core(0)], T + 62 * S); // both feeds took it back
    expect(score()).toBe('0-0');
    expect(kinds('var')).toBe(1);
    hub.setFixtures([core(0, 1)], T + 75 * S);
    hub.setSummary('1', summary(0, 1, [goal('p2', "31'")]), T + 80 * S);
    expect(kinds('goal')).toBe(2);
    expect(fired.at(-1)!.label).toContain('p2');
    hub.setSummary('1', summary(0, 2, [goal('p2', "31'"), goal('p3', "34'")]), T + 260 * S);
    expect(kinds('goal')).toBe(3);
    expect(fired.at(-1)!.label).toContain('p3');
  });
  it('waits for a slow summary while the scoreboard hangs', () => {
    const { hub, kinds, score } = setup();
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(0, 0), T + S);
    hub.setFixtures([core(1)], T + 15 * S);
    for (let t = 20; t < 135; t += 12) hub.setSummary('1', summary(0, 0), T + t * S);
    expect(score()).toBe('1-0');
    hub.setSummary('1', summary(1, 0, [goal('p1')]), T + 140 * S);
    expect(kinds('goal')).toBe(1);
    expect(kinds('var')).toBe(0);
  });
  it('ignores a score in the summary before kick-off', () => {
    const { hub, fired, score } = setup();
    const pre = { state: 'pre' as const, minute: 0, clock: '' };
    hub.setFixtures([core(0, 0, pre)], T);
    hub.setSummary('1', summary(2, 1, [], { core: pre }), T + S);
    expect(score()).toBe('0-0');
    hub.setFixtures([core(0, 0, { minute: 1, clock: "1'" })], T + 15 * S);
    hub.setSummary('1', summary(1, 0, [goal('p1', "1'")], { core: { state: 'in', minute: 1, clock: "1'" } }), T + 27 * S);
    expect(fired.map((t) => t.kind)).toEqual(['goal']);
  });
  it('ignores a goal play that ESPN re-issues under a new id', () => {
    const { hub, kinds } = setup();
    hub.setFixtures([core(0)], T);
    hub.setSummary('1', summary(0, 0), T + S);
    hub.setSummary('1', summary(1, 0, [goal('p1')]), T + 13 * S);
    hub.setSummary('1', summary(1, 0, [goal('p1b')]), T + 25 * S);
    expect(kinds('goal')).toBe(1);
  });
  it('treats everything before a restart as history', () => {
    const { hub, fired } = setup();
    hub.setFixtures([core(2, 1, { minute: 87, clock: "87'", period: 2 })], T);
    hub.setSummary('1', summary(2, 1, [goal('p1'), goal('p2'), goal('p3', "86'")]), T + S);
    hub.setFixtures([core(2, 1, { minute: 88, clock: "88'", period: 2 })], T + 15 * S);
    expect(fired).toHaveLength(0);
    hub.setFixtures([core(2, 2, { minute: 89, clock: "89'", period: 2 })], T + 30 * S);
    expect(fired.map((t) => t.kind)).toEqual(['goal']);
  });
  it('does not count shootout kicks as goals', () => {
    const { hub, fired, score } = setup();
    const pens = core(2, 2, { minute: 120, clock: 'Pens', period: 5 });
    hub.setFixtures([pens], T);
    hub.setSummary('1', summary(2, 2), T + S);
    hub.setSummary('1', summary(2, 2, [{ ...goal('k1', ''), type: 'penalty---scored', period: 5 }], { shootout: { home: 1, away: 0 } }), T + 12 * S);
    expect(fired.map((t) => t.kind)).toEqual(['penalty']);
    expect(score()).toBe('2-2');
    expect(hub.board().matches[0].shootout).toEqual({ home: 1, away: 0 });
  });
});

describe('match lifecycle', () => {
  it('keeps a live match that drops out of the feed for a while', () => {
    const { hub } = setup();
    hub.setFixtures([core()], T);
    hub.setFixtures([], T + 60 * S);
    expect(hub.board().matches).toHaveLength(1);
    hub.setFixtures([], T + 30 * 60 * S);
    expect(hub.board().matches).toHaveLength(0);
  });
  it('lets the clock go back at half-time but not within a half', () => {
    const { hub } = setup();
    const at = (o: Partial<MatchCore>, t: number) => { hub.setFixtures([core(0, 0, o)], T + t * S); return hub.board().matches[0].clock; };
    at({ clock: "45'+3'", minute: 48 }, 0);
    hub.setSummary('1', summary(0, 0, [], { core: { state: 'in', clock: "45'+5'", minute: 50, period: 1 } }), T + S);
    expect(at({ clock: "45'+4'", minute: 49 }, 2)).toBe("45'+5'");
    expect(at({ clock: 'HT', minute: 45 }, 15)).toBe('HT');
    expect(at({ clock: "46'", minute: 46, period: 2 }, 900)).toBe("46'");
  });
  it('ends the match from the summary and ignores a lagging scoreboard', () => {
    const { hub } = setup();
    hub.setFixtures([core()], T);
    hub.setSummary('1', summary(0, 0, [], { core: { state: 'post', clock: 'FT', phase: 'finished' } }), T + S);
    hub.setFixtures([core()], T + 5 * S);
    expect(hub.board().matches[0]).toMatchObject({ state: 'post', clock: 'FT', phase: 'finished' });
  });
  it('carries broadcasts to the board payload', () => {
    const { hub } = setup();
    hub.setFixtures([core(0, 0, { broadcasts: ['USA Net', 'Universo'] })], T);
    hub.setSummary('1', summary(0, 0), T + S);
    expect(hub.board().matches[0].broadcasts).toEqual(['USA Net', 'Universo']);
  });
});

describe('prices', () => {
  const probs = (hub: Hub) => hub.board().matches[0].market!.probs!.home;
  it('refreshes pre-match odds from Gamma until there is a fresh midpoint', () => {
    const { hub } = setup();
    hub.setFixtures([core(0, 0, { state: 'pre', clock: '', minute: 0 })], T);
    hub.setGames('epl', [game()], T);
    hub.setGames('epl', [game({ probs: { home: 0.3, draw: 0.3, away: 0.4 } })], T + 60 * S);
    expect(probs(hub)).toBe(0.3);
    hub.setMidpoints({ H: 0.35, D: 0.3, A: 0.35 }, T + 65 * S);
    hub.setGames('epl', [game({ probs: { home: 0.1, draw: 0.3, away: 0.6 } })], T + 120 * S);
    expect(probs(hub)).toBe(0.35);
    hub.setGames('epl', [game({ probs: { home: 0.1, draw: 0.3, away: 0.6 } })], T + 180 * S); // midpoint is old now
    expect(probs(hub)).toBe(0.1);
  });
  it('does not call a change of price source a swing, and rejects empty books', () => {
    const { hub, fired } = setup();
    hub.setFixtures([core()], T);
    hub.setGames('epl', [game()], T);
    hub.setMidpoints({ H: 0.5, D: 0.5, A: 0.5 }, T + 5 * S);
    expect(probs(hub)).toBe(0.2);
    hub.setMidpoints({ H: 0.35, D: 0.3, A: 0.35 }, T + 15 * S);
    expect(fired).toHaveLength(0);
    hub.setMidpoints({ H: 0.55, D: 0.25, A: 0.2 }, T + 30 * S);
    expect(fired.map((t) => t.kind)).toEqual(['swing']);
  });
  it('keeps the market after Gamma stops listing a finished game', () => {
    const { hub } = setup();
    hub.setFixtures([core()], T);
    hub.setGames('epl', [game()], T);
    hub.setGames('epl', [], T + 2 * 3600 * S);
    expect(hub.board().matches[0].market?.volume24h).toBe(10);
  });
});

describe('polling', () => {
  it('slows down summaries for low-volume matches and half-time', () => {
    const ctx = { viewed: false, hasDetail: true, needsDetail: false, rank: 20, endedMsAgo: null };
    const live = { state: 'in' as const, clock: "30'" };
    expect(summaryInterval(live, ctx, 12_000)).toBe(30_000);
    expect(summaryInterval(live, { ...ctx, rank: 2 }, 12_000)).toBe(12_000);
    expect(summaryInterval(live, { ...ctx, viewed: true }, 12_000)).toBe(12_000);
    expect(summaryInterval(live, { ...ctx, needsDetail: true }, 12_000)).toBe(12_000);
    expect(summaryInterval({ state: 'in', clock: 'HT' }, { ...ctx, rank: 2 }, 12_000)).toBe(30_000);
    expect(summaryInterval({ state: 'pre', clock: '' }, ctx, 12_000)).toBeNull();
    expect(summaryInterval({ state: 'pre', clock: '' }, { ...ctx, viewed: true, hasDetail: false }, 12_000)).toBe(12_000);
  });
  it('falls back league by league when the all-leagues feed fails, and survives one bad league', async () => {
    const { hub } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = { espnBase: 'http://e', gammaBase: '', clobBase: '', pollScoreboardMs: 15000, pollSummaryMs: 12000, pollPolymarketMs: 60000, pollPricesMs: 15000, leagues: [{ espn: 'fra.1', polymarket: null }, { espn: 'eng.1', polymarket: null }] };
    const p = new Poller(cfg as never, hub);
    p.espn.day = async () => { throw new Error('HTTP 500'); };
    p.espn.leagueDay = async (slug) => { if (slug === 'fra.1') throw new Error('HTTP 500'); return [core()]; };
    await p.pollScoreboards(T);
    expect(hub.cores.size).toBe(1);
    vi.restoreAllMocks();
  });
});
