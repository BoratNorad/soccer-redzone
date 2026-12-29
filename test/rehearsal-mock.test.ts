// Checks the rehearsal's own parts: the mock must speak the shapes the real parsers read, or a
// green rehearsal would mean nothing. The scenarios themselves run in scripts/rehearsal/run.ts.
import { describe, expect, it } from 'vitest';
import { eventsToGames } from '../server/sources/polymarket';
import { parseScoreboard, parseSummary } from '../server/sources/espn';
import { SseParser } from '../scripts/rehearsal/app';
import { events, midpoints, scoreboard, sports, summary, tokensOf } from '../scripts/rehearsal/payloads';
import { Phases, World, espnDay } from '../scripts/rehearsal/world';

const PHASES: Phases = { ko: -50, ht: 1000, sh: 1010, ft: 2000 }; // already under way at t=0

const q = (s = '') => new URLSearchParams(s);
const boardIds = (w: World, league: string, query = '') => (JSON.parse(scoreboard(w, league, q(query)).body).events as { id: string }[]).map((e) => e.id);

describe('mock ESPN', () => {
  it('shows a goal on the scoreboard and in the summary at different times', () => {
    const w = new World('t');
    const m = w.addMatch('eng.1', { phases: PHASES });
    m.goal({ sb: -5, sum: 99 });
    m.goal({ sb: 99, sum: -5, side: 'away', scorer: 'Ann Other' });
    const [core] = parseScoreboard(JSON.parse(scoreboard(w, 'eng.1', q()).body), 'eng.1');
    expect(core).toMatchObject({ id: m.id, state: 'in', home: { name: 'Hull City', score: 1 }, away: { score: 0 } });
    const s = parseSummary(JSON.parse(summary(w, m.id).body));
    expect(s.scores).toEqual({ home: 0, away: 1 });
    expect(s.timeline.filter((e) => e.kind === 'goal')).toMatchObject([{ short: 'Ann Other' }]);
    expect(s.status?.type.state).toBe('in');
  });

  it('turns an overturned goal into a VAR decision and lowers the score', () => {
    const w = new World('t');
    const m = w.addMatch('eng.1', { phases: PHASES });
    m.overturn(m.goal({ t: -9 }), { t: -3 });
    const s = parseSummary(JSON.parse(summary(w, m.id).body));
    expect(s.scores).toEqual({ home: 0, away: 0 });
    expect(s.timeline.some((e) => e.kind === 'goal')).toBe(false);
    expect(s.plays.filter((p) => /OVERTURNED|No Goal/.test(p.text))).toHaveLength(2);
  });

  it('answers every scoreboard query form by US Eastern day', () => {
    const w = new World('t', Date.parse('2027-01-15T20:00Z') - Date.now());
    const day1 = w.addMatch('eng.1', { phases: PHASES, kickoffMs: Date.parse('2027-01-16T01:00Z') }); // still the 15th in New York
    const day2 = w.addMatch('eng.2', { phases: { ...PHASES, ko: 500 }, kickoffMs: Date.parse('2027-01-16T19:00Z') });
    expect(espnDay(day1.kickoffMs)).toBe('20270115');
    expect(boardIds(w, 'eng.1')).toEqual([day1.id]);
    expect(boardIds(w, 'eng.2')).toEqual([day2.id]); // no fixtures today: the next match day
    expect(boardIds(w, 'eng.2', 'dates=20270115')).toEqual([]);
    expect(boardIds(w, 'all', 'dates=20270115')).toEqual([day1.id]);
    expect(boardIds(w, 'all', 'dates=20270115-20270116')).toEqual([day1.id, day2.id]);
    expect(boardIds(w, 'all', 'dates=20270115-20270116&limit=1')).toEqual([day1.id]);
    expect(scoreboard(w, 'all', q('dates=tomorrow')).status).toBe(400);
  });

  it('pads bodies to realistic sizes without breaking them', () => {
    const w = new World('t');
    w.heavy = true;
    const m = w.addMatch('eng.1', { phases: PHASES });
    const body = summary(w, m.id).body;
    expect(body.length).toBeGreaterThan(400_000);
    expect(parseSummary(JSON.parse(body)).lineups).toHaveLength(2);
  });
});

describe('mock Polymarket', () => {
  it('yields one linked game per match with volume, prices and tokens', () => {
    const w = new World('t');
    const m = w.addMatch('eng.1', { phases: PHASES, volume: 5000, price: { home: 0.5, draw: 0.3, away: 0.2 } });
    const series = sports().find((s) => s.sport === 'epl')!.series;
    const list = JSON.parse(events(w, q(`series_id=${series}&closed=false&limit=100&offset=0`), true).body);
    expect(list).toHaveLength(7);
    const [g, ...others] = eventsToGames(list, 'epl');
    expect(others).toEqual([]);
    expect(g).toMatchObject({ gameId: m.gameId, volume24h: 5600, probs: { home: 0.5, draw: 0.3, away: 0.2 }, tokens: tokensOf(m) });
    expect(JSON.parse(events(w, q('series_id=1'), true).body)).toEqual([]);
    expect(events(w, q('limit=100'), false).status).toBe(422);
  });

  it('prices only the tokens it knows', () => {
    const w = new World('t');
    const m = w.addMatch('eng.1', { phases: PHASES });
    expect(midpoints(w, [{ token_id: tokensOf(m).home }, { token_id: 'nope' }])).toEqual({ [tokensOf(m).home]: '0.45' });
  });
});

describe('SseParser', () => {
  it('reassembles events split across chunks and skips comments', () => {
    const got: [string, string][] = [];
    const p = new SseParser((e, d) => got.push([e, d]));
    for (const c of ['retry: 3000\n\n: hb 1\n\neve', 'nt: board\nda', 'ta: {"a":1}\n', '\nevent: trigger\ndata: {}\n\n']) p.push(c);
    expect(got).toEqual([
      ['board', '{"a":1}'],
      ['trigger', '{}'],
    ]);
  });
});
