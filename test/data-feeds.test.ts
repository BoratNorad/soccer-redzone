import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LEAGUES, KNOWN_LEAGUE_CODES, LEAGUES, parseLeagues } from '../server/config';
import { BackoffError, Feed, retryAfterMs } from '../server/http';
import { parseScoreboard, parseSummary, statusFields } from '../server/sources/espn';
import { PolymarketSource } from '../server/sources/polymarket';
import { boardDays, espnDay, inWindow, needsFastPoll } from '../server/window';

const T = Date.parse('2026-12-29T19:00:00Z');
const H = 3600_000;
const iso = (t: number) => new Date(t).toISOString();
const res = (body: unknown, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

function event(id: string, leagueId: string, extra: Record<string, unknown> = {}, status: Record<string, unknown> = {}) {
  const team = (n: string) => ({ id: n, displayName: `Team ${n}`, abbreviation: n });
  return {
    id,
    uid: `s:600~l:${leagueId}~e:${id}`,
    date: '2026-12-29T19:30Z',
    name: 'x',
    status: { displayClock: "0'", type: { name: 'STATUS_SCHEDULED', state: 'pre', shortDetail: 'Scheduled' }, ...status },
    competitions: [{ competitors: [{ homeAway: 'home', score: '0', team: team('A') }, { homeAway: 'away', score: '0', team: team('B') }], ...extra }],
  } as never;
}
const EPL = new Map([['700', { slug: 'eng.1', name: 'English Premier League' }]]);

afterEach(() => vi.unstubAllGlobals());

describe('board window', () => {
  it('uses US Eastern days, like ESPN', () => {
    expect(espnDay(Date.parse('2026-12-27T04:15:00Z'))).toBe('20261226'); // 23:15 ET, seen in dates=20261226
    expect(espnDay(Date.parse('2026-12-27T05:00:00Z'))).toBe('20261227');
    expect(espnDay(Date.parse('2026-07-01T04:30:00Z'))).toBe('20260701'); // DST: midnight ET is 04:00Z
  });
  it('fetches every day the window touches', () => {
    expect(boardDays(T)).toEqual(['20261229', '20261230']);
    // Just after midnight ET the evening's games are still on yesterday's slate.
    expect(boardDays(Date.parse('2026-12-30T05:10:00Z'))).toContain('20261229');
  });
  it('bounds upcoming and finished but keeps live matches', () => {
    const c = (state: 'pre' | 'in' | 'post', dh: number) => ({ state, kickoff: iso(T + dh * H) });
    expect(inWindow(c('pre', 24), T)).toBe(true);
    expect(inWindow(c('pre', 90), T)).toBe(false);
    expect(inWindow(c('post', -5), T)).toBe(true);
    expect(inWindow(c('post', -20), T)).toBe(false);
    expect(inWindow(c('in', -3), T)).toBe(true);
    expect(inWindow(c('in', -9), T)).toBe(false); // never closed by the feed
    expect(needsFastPoll(c('pre', 0.2), T)).toBe(true);
    expect(needsFastPoll(c('pre', 2), T)).toBe(false);
  });
});

describe('leagues', () => {
  it('covers the added competitions with unique ids and codes', () => {
    const def = parseLeagues(DEFAULT_LEAGUES);
    expect(Object.fromEntries(def.map((l) => [l.espn, l.polymarket]))).toMatchObject({ 'eng.2': 'elc', 'eng.3': 'el1', 'por.1': 'por', 'sco.1': 'scop' });
    const ids = Object.values(LEAGUES).map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    const codes = Object.values(KNOWN_LEAGUE_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('ESPN parsing', () => {
  it('recovers the league from the event uid and drops other leagues', () => {
    const out = parseScoreboard({ events: [event('1', '700'), event('2', '19834')] }, 'all', EPL);
    expect(out.map((c) => [c.id, c.league, c.leagueName])).toEqual([['1', 'eng.1', 'English Premier League']]);
  });
  it('skips malformed events without losing the rest', () => {
    const bad = { id: '9', uid: 's:600~l:700~e:9', date: 'x', name: 'x' } as never;
    expect(parseScoreboard({ events: [bad, event('1', '700')] }, 'all', EPL)).toHaveLength(1);
  });
  it('exposes US broadcasts, deduped and in order', () => {
    const geo = (shortName: string, region = 'us') => ({ region, media: { shortName } });
    const get = (extra: Record<string, unknown>) => parseScoreboard({ events: [event('1', '700', extra)] }, 'all', EPL)[0].broadcasts;
    expect(get({ geoBroadcasts: [geo('USA Net'), geo('Sky', 'gb'), geo('Universo'), geo('USA Net')], broadcasts: [{ names: ['Other'] }] })).toEqual(['USA Net', 'Universo']);
    expect(get({ geoBroadcasts: [], broadcasts: [{ names: ['Peacock', 'Peacock'] }] })).toEqual(['Peacock']);
    expect(get({ geoBroadcasts: [], broadcasts: [] })).toBeUndefined();
  });
  it('separates postponed, extra-time and shootout results from normal ones', () => {
    const f = (name: string, state: string, more = {}) => statusFields({ type: { name, state, shortDetail: name.slice(7) }, ...more } as never);
    expect(f('STATUS_POSTPONED', 'post', { type: { name: 'STATUS_POSTPONED', state: 'post', completed: false, shortDetail: 'Postponed' } })).toMatchObject({ phase: 'postponed', clock: 'Postponed', minute: 0 });
    expect(f('STATUS_ABANDONED', 'post').phase).toBe('abandoned');
    expect(f('STATUS_FINAL_PEN', 'post', { period: 5 }).phase).toBe('finished');
    expect(f('STATUS_SHOOTOUT', 'in', { period: 5, displayClock: "120'" })).toMatchObject({ phase: 'shootout', clock: 'Pens', minute: 120 });
    expect(f('STATUS_HALFTIME', 'in', { period: 1 })).toMatchObject({ phase: 'halftime', clock: 'HT' });
    expect(f('STATUS_FIRST_HALF', 'in', { period: 1, displayClock: "12'" })).toMatchObject({ phase: 'live', minute: 12 });
  });
  it('has no score before kickoff', () => {
    const s = parseSummary({ header: { competitions: [{ competitors: [{ homeAway: 'home', team: { id: '1' } }, { homeAway: 'away', team: { id: '2' } }] as never }] } });
    expect(s.scores).toBeUndefined();
  });
});

describe('Feed backoff', () => {
  it('pauses only the failing key', async () => {
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (u.includes('bad') ? res('nope', 500) : res({ ok: 1 }))));
    const f = new Feed('x', 1000);
    await expect(f.json('bad', {}, 'fra.1')).rejects.toThrow('HTTP 500');
    await expect(f.json('bad', {}, 'fra.1')).rejects.toBeInstanceOf(BackoffError);
    await expect(f.json('good', {}, 'eng.1')).resolves.toEqual({ ok: 1 });
    expect(f.health().lastError).toMatch('HTTP 500');
    expect(f.health().stale).toBe(false);
  });
  it('backs off a 404 too, and treats HTML as an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (u === 'html' ? res('<html>') : res('missing', 404))));
    const f = new Feed('x', 1000);
    await expect(f.json('a', {}, 'a')).rejects.toThrow('404');
    await expect(f.json('a', {}, 'a')).rejects.toBeInstanceOf(BackoffError);
    await expect(f.json('html', {}, 'b')).rejects.toThrow('not JSON');
  });
  it('pauses the whole feed on 429 and honours Retry-After', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res('slow down', 429, { 'retry-after': '90' })));
    const f = new Feed('x', 1000);
    await expect(f.json('a', {}, 'a')).rejects.toThrow('429');
    await expect(f.json('b', {}, 'b')).rejects.toBeInstanceOf(BackoffError);
    expect(f.health().backoffUntil! - Date.now()).toBeGreaterThan(85_000);
    expect(retryAfterMs(new Date(T + 30_000).toUTCString(), T)).toBe(30_000);
  });
  it('is never stale while there is nothing to poll', () => {
    const f = new Feed('x', 1000);
    f.lastOk = 1;
    f.expect(null);
    expect(f.health(T).stale).toBe(false);
    f.expect(1000, T);
    expect(f.health(T + 1000).stale).toBe(false); // clock starts when polling resumes
    expect(f.health(T + 60_000).stale).toBe(true);
  });
});

describe('Polymarket paging', () => {
  it('reads past the 100-event page cap and survives overlapping pages', async () => {
    const ev = (i: number) => ({ id: `e${i}`, slug: `elc-a${i}-b${i}-2026-12-29`, title: `A${i} vs. B${i}`, endDate: '2026-12-29T19:45:00Z', gameId: i + 1, volume24hr: 1, markets: [{ slug: 'm', question: 'q', outcomes: '["Yes","No"]', sportsMarketType: 'moneyline' }] });
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      urls.push(u);
      if (u.endsWith('/sports')) return res([{ sport: 'elc', series: '10355' }]);
      const off = Number(new URL(u).searchParams.get('offset'));
      return res(off === 0 ? Array.from({ length: 100 }, (_, i) => ev(i)) : Array.from({ length: 30 }, (_, i) => ev(95 + i)));
    }));
    const games = await new PolymarketSource('http://g', 'http://c', 1000, 1000).gamesFor('elc');
    expect(games).toHaveLength(125);
    expect(urls).toHaveLength(3);
  });
});
