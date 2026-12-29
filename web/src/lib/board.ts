// Pure board logic: grouping, filtering, ticker order and score-change detection.
import type { BoardMatch, BoardPayload, FeedHealth, Trigger } from '../../../shared/types';

export const SOON_MS = 60 * 60_000;
const HOUR = 3600_000;

// ---------------- Days ----------------

/** Whole calendar days from `now` to `at` in the viewer's timezone (0 = today, 1 = tomorrow). */
export function dayDiff(at: number, now: number, timeZone?: string): number {
  const day = (t: number) => Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t));
  return Math.round((day(at) - day(now)) / 86_400_000);
}

export function dayLabel(at: number, now: number, timeZone?: string): string {
  const d = dayDiff(at, now, timeZone);
  const date = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(at);
  if (d === 0) return 'Today';
  if (d === 1) return `Tomorrow · ${date}`;
  if (d === -1) return `Yesterday · ${date}`;
  return date;
}

/** Short prefix for a kickoff time that isn't today: "Wed", or "Jan 9" when over 6 days away. */
export function dayPrefix(at: number, now: number, timeZone?: string): string {
  const d = dayDiff(at, now, timeZone);
  if (d === 0) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone, ...(Math.abs(d) <= 6 ? { weekday: 'short' } : { month: 'short', day: 'numeric' }) }).format(at);
}

/** "in 12m", "in 1h 5m", "starting" once kickoff has passed; null when more than 3 hours away. */
export function countdown(kickoff: number, now: number): string | null {
  const ms = kickoff - now;
  if (ms > 3 * HOUR) return null;
  if (ms <= 0) return 'starting';
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `in ${min}m`;
  return `in ${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}`;
}

// ---------------- Status ----------------

const OFF = /postpon|cancel|abandon|suspend|delay|forfeit|walkover/i;

/** "Postponed", "Abandoned"… when the match isn't following its normal course. */
export function offStatus(m: Pick<BoardMatch, 'state' | 'clock' | 'statusDetail'>): string | null {
  if (m.state === 'in') return null;
  const hit = [m.clock, m.statusDetail].find((s) => OFF.test(s ?? ''));
  return hit ? hit.trim() : null;
}

/** Scores mean nothing before kickoff or for a match that never started. */
export function hasScore(m: Pick<BoardMatch, 'state' | 'clock' | 'statusDetail'>): boolean {
  return m.state !== 'pre' && !/postpon|cancel/i.test(offStatus(m) ?? '');
}

/** Fits a narrow column: "PPD", "CANC", "ABD". */
export function offShort(status: string): string {
  if (/postpon/i.test(status)) return 'PPD';
  if (/cancel/i.test(status)) return 'CANC';
  if (/abandon/i.test(status)) return 'ABD';
  return status;
}

// ---------------- Grouping ----------------

export type UpcomingSort = 'volume' | 'kickoff';

export interface DayGroup {
  key: string;
  label: string;
  matches: BoardMatch[];
}

export interface BoardGroups {
  live: BoardMatch[];
  soon: BoardMatch[]; // kickoff within the hour, or due
  later: DayGroup[]; // rest, by local day
  results: DayGroup[]; // newest day first
}

const kick = (m: BoardMatch) => Date.parse(m.kickoff);
const vol = (m: BoardMatch) => m.market?.volume24h ?? -1;
const byVolume = (a: BoardMatch, b: BoardMatch) => vol(b) - vol(a) || kick(a) - kick(b) || a.home.name.localeCompare(b.home.name);
const byKickoff = (a: BoardMatch, b: BoardMatch) => kick(a) - kick(b) || vol(b) - vol(a) || a.home.name.localeCompare(b.home.name);

function byDay(list: BoardMatch[], now: number, timeZone?: string): DayGroup[] {
  const groups = new Map<number, BoardMatch[]>();
  for (const m of list) {
    const d = dayDiff(kick(m), now, timeZone);
    groups.set(d, [...(groups.get(d) ?? []), m]);
  }
  return [...groups].sort((a, b) => a[0] - b[0]).map(([d, matches]) => ({ key: String(d), label: dayLabel(kick(matches[0]), now, timeZone), matches }));
}

export function groupBoard(matches: BoardMatch[], now: number, sort: UpcomingSort = 'volume', timeZone?: string): BoardGroups {
  const pre = matches.filter((m) => m.state === 'pre');
  const isSoon = (m: BoardMatch) => kick(m) - now <= SOON_MS && !offStatus(m);
  return {
    live: matches.filter((m) => m.state === 'in').sort(byVolume),
    soon: pre.filter(isSoon).sort(byKickoff),
    later: byDay(pre.filter((m) => !isSoon(m)).sort(sort === 'volume' ? byVolume : byKickoff), now, timeZone),
    results: byDay(matches.filter((m) => m.state === 'post').sort((a, b) => kick(b) - kick(a) || byVolume(a, b)), now, timeZone).reverse(),
  };
}

/**
 * Ticker order: live, then kicking off soon, then today's results. Old finals never lead;
 * with nothing on today it falls back to the next fixtures.
 */
export function tickerItems(matches: BoardMatch[], now: number, timeZone?: string, max = 40): BoardMatch[] {
  const live = matches.filter((m) => m.state === 'in').sort(byVolume);
  const pre = matches.filter((m) => m.state === 'pre' && !offStatus(m)).sort(byKickoff);
  const soon = pre.filter((m) => kick(m) - now <= 3 * HOUR);
  const done = matches
    // "Today" also covers a late game that finished after midnight.
    .filter((m) => m.state === 'post' && hasScore(m) && (dayDiff(kick(m), now, timeZone) === 0 || now - kick(m) < 6 * HOUR))
    .sort((a, b) => kick(b) - kick(a) || byVolume(a, b));
  const items = [...live, ...soon, ...done];
  return (items.length ? items : pre.slice(0, 12)).slice(0, max);
}

// ---------------- Leagues ----------------

const LEAGUE_SHORT: Record<string, string> = {
  'eng.1': 'Premier League',
  'uefa.champions': 'Champions League',
  'uefa.europa': 'Europa League',
  'uefa.europa.conf': 'Conference League',
  'esp.1': 'LaLiga',
  'ita.1': 'Serie A',
  'ger.1': 'Bundesliga',
  'fra.1': 'Ligue 1',
  'por.1': 'Primeira Liga',
  'ned.1': 'Eredivisie',
  'eng.2': 'Championship',
  'eng.3': 'League One',
  'eng.4': 'League Two',
  'eng.fa': 'FA Cup',
  'eng.league_cup': 'Carabao Cup',
  'sco.1': 'Scottish Prem',
  'tur.1': 'Süper Lig',
  'usa.1': 'MLS',
};
const LEAGUE_ORDER = Object.keys(LEAGUE_SHORT);

export interface LeagueOption {
  league: string;
  label: string;
  total: number;
  live: number;
}

export function leagueOptions(matches: BoardMatch[]): LeagueOption[] {
  const by = new Map<string, LeagueOption>();
  for (const m of matches) {
    const o = by.get(m.league) ?? { league: m.league, label: LEAGUE_SHORT[m.league] ?? m.leagueName, total: 0, live: 0 };
    o.total++;
    if (m.state === 'in') o.live++;
    by.set(m.league, o);
  }
  const rank = (l: string) => (LEAGUE_ORDER.indexOf(l) + 1 || 999);
  return [...by.values()].sort((a, b) => rank(a.league) - rank(b.league) || a.label.localeCompare(b.label));
}

/** Empty selection = every league. */
export function filterByLeague(matches: BoardMatch[], selected: string[]): BoardMatch[] {
  if (!selected.length) return matches;
  const set = new Set(selected);
  return matches.filter((m) => set.has(m.league));
}

// ---------------- Score changes ----------------

export interface ScoreChange {
  side: 'home' | 'away' | null;
  /** goal: seen as it happened. missed: scored while we weren't connected. corrected: score went down. */
  kind: 'goal' | 'missed' | 'corrected';
  at: number; // server time
}
export type ScoreChanges = Record<string, ScoreChange>;

export const GOAL_SHOW_MS = 90_000;

export function diffScores(prev: BoardPayload | null, next: BoardPayload, cur: ScoreChanges): ScoreChanges {
  const out: ScoreChanges = {};
  for (const [id, c] of Object.entries(cur)) if (next.now - c.at < GOAL_SHOW_MS) out[id] = c;
  if (!prev) return out;
  const before = new Map(prev.matches.map((m) => [m.id, m]));
  const gap = next.now - prev.now;
  for (const m of next.matches) {
    const p = before.get(m.id);
    if (!p || m.state === 'pre') continue;
    const h = m.home.score - p.home.score;
    const a = m.away.score - p.away.score;
    if (!h && !a) continue;
    out[m.id] = {
      side: h && a ? null : h ? 'home' : 'away',
      kind: h < 0 || a < 0 ? 'corrected' : gap > 90_000 ? 'missed' : 'goal',
      at: next.now,
    };
  }
  return out;
}

export interface GoalFlash extends ScoreChange {
  label?: string; // "GOAL — Saka 63'"
}

/** What a card should highlight right now. Triggers cover a goal just before this page was opened. */
export function goalFlash(id: string, changes: ScoreChanges, triggers: Trigger[], now: number): GoalFlash | null {
  const c = changes[id];
  const live = c && now - c.at < GOAL_SHOW_MS ? c : null;
  const t = triggers.filter((x) => x.matchId === id && x.kind === 'goal' && now - x.at < GOAL_SHOW_MS).at(-1);
  if (live) return { ...live, label: live.kind === 'corrected' ? undefined : t?.label };
  return t ? { side: null, kind: 'goal', at: t.at, label: t.label } : null;
}

// ---------------- Feed health ----------------

const scoresFeed = (b: BoardPayload): FeedHealth | undefined => b.feeds.find((f) => f.name === 'ESPN scores');

/** The server answers but hasn't fetched its first scoreboard yet (just woke up). */
export function serverStarting(b: BoardPayload | null): boolean {
  return !!b && !b.sim && b.matches.length === 0 && scoresFeed(b) != null && scoresFeed(b)!.lastOk == null;
}

/** Scores themselves are behind, so clocks and scores must not look live. */
export function scoresDelayed(b: BoardPayload | null): boolean {
  return !!b && !!scoresFeed(b)?.stale;
}
