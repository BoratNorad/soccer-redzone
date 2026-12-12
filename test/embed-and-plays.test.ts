import { describe, expect, it } from 'vitest';
import { toEmbed } from '../shared/embed';
import { TeamMatcher } from '../shared/teams';
import type { MatchCore, Trigger } from '../shared/types';
import { Hub } from '../server/hub';
import { RawPlay, clockToMinute, playerFromText, triggerKind, triggerLabel } from '../server/plays';
import { baseSlug, eventsToGames } from '../server/sources/polymarket';
import type { DataStore } from '../server/store';

const opts = { parentHost: 'redzone.example.com', muted: true };

describe('toEmbed', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ?'],
    ['https://youtu.be/dQw4w9WgXcQ?t=10', 'https://www.youtube.com/embed/dQw4w9WgXcQ?'],
    ['https://www.youtube.com/live/dQw4w9WgXcQ?si=x', 'https://www.youtube.com/embed/dQw4w9WgXcQ?'],
    ['https://m.youtube.com/embed/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ?'],
    ['https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/live', 'https://www.youtube.com/embed/live_stream?'],
  ])('youtube %s', (url, prefix) => {
    const e = toEmbed(url, opts)!;
    expect(e.kind).toBe('youtube');
    expect(e.src.startsWith(prefix)).toBe(true);
    expect(e.src).toContain('mute=1');
    expect(e.src).toContain('autoplay=1');
  });

  it('twitch channel and video, with parent host', () => {
    const ch = toEmbed('https://www.twitch.tv/SomeChannel', { ...opts, muted: false })!;
    expect(ch.kind).toBe('twitch');
    expect(ch.src).toBe('https://player.twitch.tv/?parent=redzone.example.com&autoplay=true&muted=false&channel=somechannel');
    const v = toEmbed('https://twitch.tv/videos/123456', opts)!;
    expect(v.src).toContain('video=123456');
  });

  it('falls back to a raw iframe', () => {
    expect(toEmbed('https://player.example.com/embed/abc', opts)).toEqual({ kind: 'iframe', src: 'https://player.example.com/embed/abc' });
  });

  it('rejects junk and non-http schemes', () => {
    expect(toEmbed('not a url', opts)).toBeNull();
    expect(toEmbed('javascript:alert(1)', opts)).toBeNull();
  });
});

const play = (p: Partial<RawPlay>): RawPlay => ({ id: 'p', seq: 0, type: '', text: '', clock: "63'", sec: 3780, key: true, ...p });

describe('play classification', () => {
  it('clock strings to minutes', () => {
    expect(clockToMinute("63'")).toBe(63);
    expect(clockToMinute("45'+5'")).toBe(50);
    expect(clockToMinute("90'+3'")).toBe(93);
    expect(clockToMinute('')).toBeNull();
  });

  it('classifies ESPN play types into triggers', () => {
    expect(triggerKind(play({ type: 'goal---header' }))).toBe('goal');
    expect(triggerKind(play({ type: 'penalty---scored' }))).toBe('goal');
    expect(triggerKind(play({ type: 'own-goal' }))).toBe('goal');
    expect(triggerKind(play({ type: 'red-card' }))).toBe('red_card');
    expect(triggerKind(play({ type: 'yellow-card', text: 'Second yellow card to X (AZ) for a bad foul.' }))).toBe('red_card');
    expect(triggerKind(play({ type: 'var---referee-decision-cancelled', text: 'VAR Decision: No Goal' }))).toBe('var');
    expect(triggerKind(play({ type: 'deleted-after-review' }))).toBe('var');
    expect(triggerKind(play({ type: 'start-delay', text: 'Delay in match (NEC). VAR checking.' }))).toBe('var');
    expect(triggerKind(play({ type: 'foul', text: 'Penalty conceded by Nayef Aguerd (Marseille) after a foul in the penalty area.' }))).toBe('penalty');
    expect(triggerKind(play({ type: 'foul', text: 'Penalty Celtic. Yang Hyun-Jun draws a foul in the penalty area.' }))).toBe('penalty');
    expect(triggerKind(play({ type: 'shot-on-target' }))).toBe('chance');
    expect(triggerKind(play({ type: 'shot-hit-woodwork' }))).toBe('chance');
    expect(triggerKind(play({ type: 'foul', text: 'Foul by X (Y).' }))).toBeNull();
    expect(triggerKind(play({ type: 'yellow-card', text: 'X is shown the yellow card' }))).toBeNull();
  });

  it('builds broadcast labels', () => {
    const goal = play({ type: 'goal', text: 'Goal! Arsenal 1, Chelsea 0. Bukayo Saka (Arsenal) left footed shot from the centre of the box.' });
    expect(triggerLabel('goal', goal)).toBe("GOAL — Saka 63'");
    expect(triggerLabel('goal', play({ type: 'penalty---scored', scorer: 'Vitinha', clock: "10'" }))).toBe("GOAL — Vitinha 10' (pen)");
    expect(triggerLabel('penalty', play({ text: 'Penalty Celtic. Yang Hyun-Jun draws a foul in the penalty area.' }))).toBe("Penalty awarded — Celtic 63'");
    expect(playerFromText("Own Goal by Dara O'Shea, Ipswich Town. Ipswich Town 0, Newcastle United 3.")).toBe("Dara O'Shea");
  });
});

describe('Polymarket grouping', () => {
  it('base slug strips sibling suffixes', () => {
    expect(baseSlug('epl-mac-che-2026-12-12-more-markets')).toBe('epl-mac-che-2026-12-12');
    expect(baseSlug('epl-mac-che-2026-12-12')).toBe('epl-mac-che-2026-12-12');
  });

  it('sums 24h volume across a game and reads 1X2 prices', () => {
    const ml = (slug: string, title: string, q: string, price: string) => ({
      slug, groupItemTitle: title, question: q, outcomes: '["Yes", "No"]', outcomePrices: `["${price}", "0"]`, clobTokenIds: `["${slug}-yes", "x"]`, sportsMarketType: 'moneyline',
    });
    const teams = [
      { name: 'Manchester City FC', alias: 'Man City', abbreviation: 'mac', ordering: 'home' as const },
      { name: 'Chelsea FC', alias: 'Chelsea', abbreviation: 'che', ordering: 'away' as const },
    ];
    const games = eventsToGames(
      [
        {
          id: '1', slug: 'epl-mac-che-2026-12-12', title: 'Manchester City FC vs. Chelsea FC', startTime: '2026-12-12T17:30:00Z', gameId: 9, volume24hr: 200_000, teams,
          markets: [
            ml('epl-mac-che-2026-12-12-mac', 'Manchester City FC', 'Will Manchester City FC win?', '0.535'),
            ml('epl-mac-che-2026-12-12-draw', 'Draw (Manchester City FC vs. Chelsea FC)', 'Will it end in a draw?', '0.235'),
            ml('epl-mac-che-2026-12-12-che', 'Chelsea FC', 'Will Chelsea FC win?', '0.225'),
          ],
        },
        { id: '2', slug: 'epl-mac-che-2026-12-12-more-markets', title: 'Manchester City FC vs. Chelsea FC - More Markets', gameId: 9, volume24hr: 350_000, teams, markets: [] },
        { id: '3', slug: 'epl-mac-che-2026-12-12-total-corners', title: 'x', gameId: null, volume24hr: 50_000, markets: [] },
      ],
      'epl',
    );
    expect(games).toHaveLength(1);
    expect(games[0].volume24h).toBe(600_000);
    expect(games[0].probs).toEqual({ home: 0.535, draw: 0.235, away: 0.225 });
    expect(games[0].homeNames).toEqual(['Manchester City FC', 'Man City']);
    expect(games[0].tokens.home).toBe('epl-mac-che-2026-12-12-mac-yes');
  });
});

describe('Hub trigger detection', () => {
  const fakeStore = { onChange: () => () => {}, streamsFor: () => [] } as unknown as DataStore;
  const core = (score: [number, number], minute = 30): MatchCore => ({
    id: 'm1', league: 'eng.1', leagueName: 'EPL', kickoff: '2026-12-12T15:00:00Z', state: 'in', clock: `${minute}'`, minute, period: 1, statusDetail: '',
    home: { id: 'h', name: 'Arsenal', short: 'Arsenal', abbr: 'ARS', score: score[0] },
    away: { id: 'a', name: 'Chelsea', short: 'Chelsea', abbr: 'CHE', score: score[1] },
  });
  const summary = (plays: RawPlay[]) => ({ plays, timeline: [], commentary: [], stats: [], lineups: [] });

  it('treats the first snapshot as history, then fires on new plays, and merges score+play goals', () => {
    const hub = new Hub(false, fakeStore, new TeamMatcher());
    const fired: Trigger[] = [];
    hub.on('trigger', (t: Trigger) => fired.push(t));
    hub.setScoreboard('eng.1', [core([1, 0])], 1000);
    hub.setSummary('m1', summary([play({ id: 'old-goal', type: 'goal', text: 'Goal! Arsenal 1, Chelsea 0. Bukayo Saka (Arsenal) shot.' })]), 1000);
    expect(fired).toHaveLength(0);

    // Scoreboard sees 2-0 before the summary has the goal play.
    hub.setScoreboard('eng.1', [core([2, 0], 40)], 2000);
    expect(fired.map((t) => t.label)).toEqual(['GOAL — ARS 2-0 CHE']);
    // Summary then reports the goal play: the pending trigger is relabelled, not duplicated.
    hub.setSummary('m1', summary([play({ id: 'old-goal', type: 'goal' }), play({ id: 'g2', type: 'goal', clock: "40'", text: 'Goal! Arsenal 2, Chelsea 0. Martin Ødegaard (Arsenal) shot.' })]), 3000);
    const goals = hub.recentTriggers(60_000, 3000).filter((t) => t.kind === 'goal');
    expect(goals).toHaveLength(1);
    expect(goals[0].label).toBe("GOAL — Ødegaard 40'");
  });

  it('fires penalty once for ESPN’s paired lines and a late-close trigger at 85+', () => {
    const hub = new Hub(false, fakeStore, new TeamMatcher());
    hub.setScoreboard('eng.1', [core([1, 1], 80)], 1000);
    hub.setSummary('m1', summary([]), 1000);
    hub.setSummary(
      'm1',
      summary([
        play({ id: 'p1', type: 'foul', text: 'Penalty conceded by X (Chelsea) after a foul in the penalty area.' }),
        play({ id: 'p2', type: '', text: 'Penalty Arsenal. Y draws a foul in the penalty area.' }),
      ]),
      2000,
    );
    hub.setScoreboard('eng.1', [core([1, 1], 86)], 3000);
    const kinds = hub.recentTriggers(60_000, 3000).map((t) => t.kind);
    expect(kinds.filter((k) => k === 'penalty')).toHaveLength(1);
    expect(kinds).toContain('late_close');
  });
});
