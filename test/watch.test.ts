import { describe, expect, it } from 'vitest';
import { DEFAULT_WATCH_PREFS, SERVICES, safeUrl, watchFor, watchLabel, watchOptions } from '../shared/watch';

const m = (league: string, broadcasts?: string[], id = 'x') => ({ id, league, broadcasts });
const off = (...ids: any[]) => ({ ...DEFAULT_WATCH_PREFS, off: ids });

describe('watch links', () => {
  it('maps the channels ESPN lists for 29 December', () => {
    const hull = watchFor(m('eng.1', ['Peacock']))!;
    expect(hull).toMatchObject({ service: 'peacock', level: 'service', confidence: 'listed', url: 'https://www.peacocktv.com/sports/premier-league' });
    expect(watchLabel(hull)).toBe('Watch on Peacock');
    const city = watchOptions(m('eng.1', ['USA Net', 'Universo']));
    expect(city.map((l) => l.service)).toEqual(['usa', 'universo']);
  });

  it.each([
    ['NBC', 'nbc'], ['NBCSN', 'nbcsn'], ['Telemundo', 'telemundo'], ['Paramount+', 'paramount'], ['CBSSN', 'cbssn'],
    ['CBS Sports Network', 'cbssn'], ['CBS Sports Golazo Network', 'golazo'], ['CBS', 'cbs'], ['beIN SPORTS', 'bein'], ['beIN Sports en Español', 'bein'],
    ['ESPN2', 'espn'], ['ESPN+', 'espn'], ['ABC', 'espn'], ['FS1', 'fox'], ['TNT', 'tnt'], ['TUDN', 'vix'], ['Apple TV', 'apple'],
  ])('%s -> %s', (channel, service) => {
    expect(watchFor(m('esp.1', [channel]))?.service).toBe(service);
  });

  it('labels league guesses as guesses', () => {
    expect(watchLabel(watchFor(m('eng.2'))!)).toBe('Usually on Paramount+');
    expect(watchLabel(watchFor(m('por.1', []))!)).toBe('Usually on beIN SPORTS');
    expect(watchLabel(watchFor(m('eng.3'))!)).toBe('May be on Paramount+');
    expect(watchFor(m('eng.1'))).toBeNull();
    expect(watchFor(m('eng.2', ['Some Regional Net']))).toBeNull(); // listed elsewhere: do not guess
  });

  it('prefers a service the viewer has', () => {
    const city = m('eng.1', ['USA Net', 'Universo']);
    expect(watchFor(city, off('usa'))).toMatchObject({ service: 'universo', owned: true });
    expect(watchFor(city, off('usa', 'universo'))).toMatchObject({ service: 'usa', owned: false });
  });

  it("uses the viewer's own link first", () => {
    const own = { off: [], custom: { x: 'https://example.com/live' } };
    expect(watchFor(m('eng.1', ['Peacock']), own)).toMatchObject({ service: 'custom', level: 'match', url: 'https://example.com/live' });
    expect(watchFor(m('eng.1', ['Peacock']), { off: [], custom: { x: 'javascript:alert(1)' } })?.service).toBe('peacock');
  });

  it('accepts only http and https', () => {
    expect(safeUrl('example.com/a')).toBe('https://example.com/a');
    expect(safeUrl('http://example.com')).toBe('http://example.com/');
    for (const bad of ['', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://u:p@example.com', 'https://localhost/x', 'nonsense']) {
      expect(safeUrl(bad), bad).toBeNull();
    }
    for (const s of Object.values(SERVICES)) for (const u of [s.url, ...Object.values(s.leagueUrl ?? {})]) expect(safeUrl(u)).toBe(u);
  });
});
