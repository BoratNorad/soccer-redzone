import { describe, expect, it } from 'vitest';
import { TeamMatcher, basicNormalize, linkFixtures, normalizeTeam } from '../shared/teams';

const m = new TeamMatcher();
const T0 = Date.parse('2026-12-12T15:00:00Z');
const H = 3600_000;

describe('normalization', () => {
  it('strips accents, punctuation and club suffixes', () => {
    expect(basicNormalize('Atlético Madrid')).toBe('atletico madrid');
    expect(normalizeTeam('Manchester City FC')).toBe('manchester city');
    expect(normalizeTeam('BV Borussia 09 Dortmund')).toBe('borussia dortmund');
    expect(normalizeTeam('1. FC Köln')).toBe('koln');
    expect(normalizeTeam('FK Bodø/Glimt')).toBe('bodo glimt');
    expect(normalizeTeam("Hapoel Be'er")).toBe('hapoel beer');
    expect(normalizeTeam('Brighton & Hove Albion FC')).toBe('brighton hove albion');
  });
  it('never returns an empty name', () => {
    expect(normalizeTeam('AC')).toBe('ac');
  });
});

describe('aliases', () => {
  it.each([
    ['Man City', 'Manchester City'],
    ['Inter', 'Internazionale'],
    ['FC Internazionale Milano', 'Internazionale'],
    ['Paris Saint-Germain FC', 'PSG'],
    ['FC Cologne', '1. FC Köln'],
    ['Racing Santander', 'Real Racing Club'],
    ['Bayern Munich', 'FC Bayern München'],
    ['Wolves', 'Wolverhampton Wanderers FC'],
    ['Spurs', 'Tottenham Hotspur'],
    ['Olympiakos', 'Olympiacos'],
  ])('%s = %s', (a, b) => {
    expect(m.similarity(a, b)).toBe(1);
  });

  it('subset names score high but below exact', () => {
    const s = m.similarity('Real Betis', 'Real Betis Balompié');
    expect(s).toBe(1); // via alias
    const sub = m.similarity('NK Celje', 'NK Celje Zalec');
    expect(sub).toBeGreaterThan(0.75);
    expect(sub).toBeLessThan(1);
  });

  it('keeps different clubs apart', () => {
    expect(m.similarity('Manchester City', 'Manchester United')).toBeLessThan(0.6);
    expect(m.similarity('Inter', 'Inter Miami')).toBeLessThan(0.6);
    expect(m.similarity('Real Madrid', 'Atlético Madrid')).toBeLessThan(0.6);
    expect(m.similarity('Arsenal', 'Chelsea')).toBe(0);
  });

  it('accepts runtime aliases', () => {
    const local = new TeamMatcher({ 'sporting gijon': ['real sporting'] });
    expect(local.similarity('Real Sporting', 'Sporting Gijón')).toBe(1);
  });
});

describe('linkFixtures', () => {
  const poly = [
    { key: 'pm1', home: ['Manchester City FC', 'Man City'], away: ['Chelsea FC', 'Chelsea'], kickoff: T0 },
    { key: 'pm2', home: ['Paris Saint-Germain FC', 'PSG'], away: ['Paris FC'], kickoff: T0 + H },
    { key: 'pm3', home: ['Real Racing Club'], away: ['Real Betis Balompié', 'Betis'], kickoff: T0 },
    { key: 'pm4', home: ['Arsenal FC'], away: ['AFC Bournemouth'], kickoff: T0 + 24 * H }, // tomorrow
  ];
  const espn = [
    { key: 'e1', home: ['Manchester City', 'Man City'], away: ['Chelsea'], kickoff: T0 + 0.5 * H },
    { key: 'e2', home: ['Paris Saint-Germain', 'PSG'], away: ['Paris FC'], kickoff: T0 + H },
    { key: 'e3', home: ['Real Betis', 'Betis'], away: ['Racing Santander', 'Racing'], kickoff: T0 }, // home/away disagree
    { key: 'e4', home: ['Arsenal'], away: ['AFC Bournemouth'], kickoff: T0 },
  ];

  it('links by names within the kickoff window', () => {
    const r = linkFixtures(m, poly, espn);
    const pairs = Object.fromEntries(r.pairs.map((p) => [p.a, p.b]));
    expect(pairs.pm1).toBe('e1');
    expect(pairs.pm2).toBe('e2'); // Paris FC must not pair with PSG
    expect(pairs.pm3).toBe('e3'); // swapped sides accepted
    expect(pairs.pm4).toBeUndefined(); // 24h apart: outside ±3h
    expect(r.unmatchedA.map((u) => u.key)).toEqual(['pm4']);
    expect(r.unmatchedB.map((u) => u.key)).toEqual(['e4']);
  });

  it('rejects kickoffs more than 3h apart', () => {
    const r = linkFixtures(m, [{ ...poly[0], kickoff: T0 + 3.5 * H }], [espn[0]].map((e) => ({ ...e, kickoff: T0 })));
    expect(r.pairs).toHaveLength(0);
    expect(r.unmatchedA[0].reason).toMatch(/±3h/);
  });

  it('uses each fixture at most once', () => {
    const dupes = [poly[0], { ...poly[0], key: 'pm1b' }];
    const r = linkFixtures(m, dupes, [espn[0]]);
    expect(r.pairs).toHaveLength(1);
    expect(r.unmatchedA).toHaveLength(1);
  });

  it('explains partial matches', () => {
    const r = linkFixtures(m, [{ key: 'x', home: ['Manchester City'], away: ['Totally Unknown FC'], kickoff: T0 }], [espn[0]]);
    expect(r.unmatchedA[0].reason).toMatch(/partial name match/);
  });
});
