// ESPN public soccer endpoints (site.api.espn.com). No key.
import type { Lineup, MatchCore, MatchState } from '../../shared/types';
import { Feed } from '../http';
import { ParsedSummary, RawPlay, buildCommentary, buildStats, buildTimeline, clockToMinute } from '../plays';

// ---- Raw shapes (verified against live responses, Dec 2026) ----
interface EspnTeam {
  id: string;
  displayName: string;
  shortDisplayName?: string;
  abbreviation?: string;
  logo?: string;
  logos?: { href: string }[];
}
interface EspnCompetitor {
  homeAway: 'home' | 'away';
  score?: string;
  team: EspnTeam;
}
interface EspnStatus {
  displayClock?: string;
  period?: number;
  type: { name: string; state: MatchState; completed?: boolean; detail?: string; shortDetail?: string };
}
interface EspnEvent {
  id: string;
  date: string;
  name: string;
  status: EspnStatus;
  competitions: { competitors: EspnCompetitor[]; status?: EspnStatus }[];
}
interface EspnScoreboard {
  leagues?: { name?: string; abbreviation?: string; slug?: string }[];
  events?: EspnEvent[];
}
interface EspnPlayLike {
  id?: string;
  type?: { type?: string; text?: string };
  text?: string | null;
  shortText?: string | null;
  clock?: { value?: number; displayValue?: string };
  period?: { number?: number };
  team?: { id?: string; displayName?: string } | null;
  participants?: { athlete?: { displayName?: string } }[];
}
interface EspnSummary {
  header?: { competitions?: { status?: EspnStatus; competitors?: EspnCompetitor[] }[] };
  keyEvents?: EspnPlayLike[];
  commentary?: { sequence?: number; text?: string; time?: { value?: number; displayValue?: string }; play?: EspnPlayLike }[];
  boxscore?: { teams?: { team: EspnTeam; statistics?: { name: string; displayValue: string }[] }[] };
  rosters?: {
    homeAway?: 'home' | 'away';
    formation?: string;
    team: EspnTeam;
    roster?: {
      starter?: boolean;
      jersey?: string;
      subbedIn?: boolean;
      subbedOut?: boolean;
      formationPlace?: string;
      position?: { abbreviation?: string };
      athlete?: { displayName?: string };
    }[];
  }[];
}

export function statusClock(status: EspnStatus): { clock: string; minute: number } {
  const name = status.type.name;
  const state = status.type.state;
  if (state === 'pre') return { clock: status.type.shortDetail ?? '', minute: 0 };
  if (name === 'STATUS_HALFTIME') return { clock: 'HT', minute: 45 };
  if (state === 'post') return { clock: status.type.shortDetail || 'FT', minute: 90 };
  const clock = status.displayClock || status.type.shortDetail || '';
  return { clock, minute: clockToMinute(clock) ?? 0 };
}

export function parseScoreboard(sb: EspnScoreboard, league: string): MatchCore[] {
  const leagueName = sb.leagues?.[0]?.name ?? league;
  const out: MatchCore[] = [];
  for (const e of sb.events ?? []) {
    const comp = e.competitions?.[0];
    if (!comp) continue;
    const side = (ha: 'home' | 'away') => {
      const c = comp.competitors.find((x) => x.homeAway === ha);
      if (!c) return null;
      return {
        id: c.team.id,
        name: c.team.displayName,
        short: c.team.shortDisplayName ?? c.team.displayName,
        abbr: c.team.abbreviation ?? c.team.displayName.slice(0, 3).toUpperCase(),
        logo: c.team.logo ?? c.team.logos?.[0]?.href,
        score: Number(c.score) || 0,
      };
    };
    const home = side('home');
    const away = side('away');
    if (!home || !away) continue;
    const { clock, minute } = statusClock(e.status);
    out.push({
      id: e.id,
      league,
      leagueName,
      kickoff: e.date,
      state: e.status.type.state,
      clock,
      minute,
      period: e.status.period ?? 0,
      statusDetail: e.status.type.detail ?? '',
      home,
      away,
    });
  }
  return out;
}

function toPlay(p: EspnPlayLike, seq: number, key: boolean, text?: string): RawPlay | null {
  if (!p.id) return null;
  return {
    id: String(p.id),
    seq,
    type: p.type?.type ?? '',
    text: (text ?? p.text ?? '').trim(),
    clock: p.clock?.displayValue ?? '',
    sec: typeof p.clock?.value === 'number' ? p.clock.value : null,
    period: p.period?.number,
    teamId: p.team?.id,
    teamName: p.team?.displayName,
    key,
    scorer: p.participants?.[0]?.athlete?.displayName,
  };
}

export function parseSummary(s: EspnSummary): ParsedSummary & { status?: EspnStatus; scores?: { home: number; away: number } } {
  // Commentary is in true chronological order (its sequence); clock values are not, because
  // the 2nd-half clock restarts at 2700s while 1st-half stoppage time runs past it.
  const ordered: RawPlay[] = [];
  const byId = new Map<string, RawPlay>();
  let seq = 0;
  let period = 1;
  for (const c of s.commentary ?? []) {
    seq = c.sequence ?? seq + 1;
    let p = c.play ? toPlay(c.play, seq, false, c.text ?? undefined) : null;
    if (p) {
      if (!p.clock && c.time?.displayValue) p.clock = c.time.displayValue;
      // play.clock.value stops at 2700 in 1st-half stoppage time; commentary time keeps counting.
      if (typeof c.time?.value === 'number') p.sec = c.time.value;
      if (c.time?.displayValue) p.clock = c.time.displayValue;
    } else {
      // Commentary lines without a play (e.g. "Lineups are announced") still show in play-by-play.
      p = { id: `c${seq}`, seq, type: '', text: (c.text ?? '').trim(), clock: c.time?.displayValue ?? '', sec: c.time?.value ?? null, key: false };
    }
    period = p.period ?? period;
    p.period = period;
    if (byId.has(p.id)) {
      // Paired lines ("Foul by X" / "Y wins a free kick") share a play id: keep the text only.
      p = { ...p, id: `${p.id}~${seq}`, type: '', key: false };
    }
    byId.set(p.id, p);
    ordered.push(p);
  }
  const keyOnly: RawPlay[] = [];
  for (const k of s.keyEvents ?? []) {
    const p = toPlay(k, 0, true);
    if (!p) continue;
    const existing = byId.get(p.id);
    if (existing) {
      existing.key = true;
      existing.teamId = existing.teamId ?? p.teamId;
      existing.scorer = existing.scorer ?? p.scorer;
      if (!existing.text) existing.text = p.text;
    } else keyOnly.push(p);
  }
  // Slot key-event-only plays (kickoff, delays...) in by (period, clock).
  // Key-event clock values are capped at 45:00 in stoppage time, so also use the display clock.
  const pos = (p: RawPlay) => (p.period ?? 1) * 100_000 + Math.max(p.sec ?? 0, ((clockToMinute(p.clock) ?? 1) - 1) * 60);
  for (const k of keyOnly.sort((a, b) => pos(a) - pos(b))) {
    const i = ordered.findIndex((o) => pos(o) > pos(k));
    ordered.splice(i < 0 ? ordered.length : i, 0, k);
  }
  const plays = ordered;
  plays.forEach((p, i) => (p.seq = i));

  const teams = s.boxscore?.teams ?? [];
  const hc = s.header?.competitions?.[0];
  const homeId = hc?.competitors?.find((c) => c.homeAway === 'home')?.team.id;
  const statsOf = (t?: (typeof teams)[number]) => Object.fromEntries((t?.statistics ?? []).map((x) => [x.name, x.displayValue]));
  const hTeam = teams.find((t) => t.team.id === homeId) ?? teams[0];
  const aTeam = teams.find((t) => t !== hTeam);

  const lineups: Lineup[] = (s.rosters ?? [])
    .slice()
    .sort((a, b) => Number(a.homeAway !== 'home') - Number(b.homeAway !== 'home'))
    .map((r) => ({
      teamId: r.team.id,
      teamName: r.team.displayName,
      formation: r.formation,
      players: (r.roster ?? [])
        .slice()
        .sort((a, b) => Number(!a.starter) - Number(!b.starter) || Number(a.formationPlace ?? 99) - Number(b.formationPlace ?? 99))
        .map((p) => ({
          name: p.athlete?.displayName ?? '?',
          jersey: p.jersey,
          position: p.position?.abbreviation,
          starter: !!p.starter,
          subbedIn: p.subbedIn,
          subbedOut: p.subbedOut,
        })),
    }));

  const comps = hc?.competitors ?? [];
  const score = (ha: string) => Number(comps.find((c) => c.homeAway === ha)?.score);
  return {
    plays,
    timeline: buildTimeline(plays),
    commentary: buildCommentary(plays),
    stats: buildStats(statsOf(hTeam), statsOf(aTeam)),
    lineups,
    status: hc?.status,
    scores: Number.isFinite(score('home')) && Number.isFinite(score('away')) ? { home: score('home'), away: score('away') } : undefined,
  };
}

export class EspnSource {
  readonly scoreboardFeed: Feed;
  readonly summaryFeed: Feed;

  constructor(
    private readonly base: string,
    scoreboardMs: number,
    summaryMs: number,
  ) {
    this.scoreboardFeed = new Feed('ESPN scores', scoreboardMs);
    this.summaryFeed = new Feed('ESPN gamecast', summaryMs);
  }

  async scoreboard(league: string): Promise<MatchCore[]> {
    const sb = await this.scoreboardFeed.json<EspnScoreboard>(`${this.base}/${league}/scoreboard`);
    return parseScoreboard(sb, league);
  }

  async summary(league: string, eventId: string) {
    const s = await this.summaryFeed.json<EspnSummary>(`${this.base}/${league}/summary?event=${eventId}`);
    return parseSummary(s);
  }
}
