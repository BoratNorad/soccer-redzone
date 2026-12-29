// ESPN public soccer endpoints (site.api.espn.com). No key.
import type { Lineup, MatchCore, MatchPhase, MatchState } from '../../shared/types';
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
  shootoutScore?: number;
  team: EspnTeam;
}
interface EspnStatus {
  displayClock?: string;
  period?: number;
  type: { name: string; state: MatchState; completed?: boolean; detail?: string; shortDetail?: string };
}
interface EspnEvent {
  id: string;
  uid?: string; // "s:600~l:<league id>~e:<event id>"
  date: string;
  name: string;
  status: EspnStatus;
  competitions: { geoBroadcasts?: { region?: string; media?: { shortName?: string } }[]; broadcasts?: { names?: string[] }[]; competitors: EspnCompetitor[]; status?: EspnStatus }[];
}
interface EspnScoreboard {
  leagues?: { id?: string; name?: string; abbreviation?: string; slug?: string }[];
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
  shootout?: boolean;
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
  if (state === 'post') {
    const played = status.type.completed !== false;
    return { clock: status.type.shortDetail || 'FT', minute: played ? Math.max(90, clockToMinute(status.displayClock) ?? 90) : 0 };
  }
  const clock = status.displayClock || status.type.shortDetail || '';
  if (name === 'STATUS_SHOOTOUT') return { clock: 'Pens', minute: Math.max(90, clockToMinute(clock) ?? 90) };
  return { clock, minute: clockToMinute(clock) ?? 0 };
}

/** Seen live: SCHEDULED, FULL_TIME, FINAL_AET, FINAL_PEN, POSTPONED. The rest are matched by name. */
export function statusPhase(status: EspnStatus): MatchPhase {
  const { name, state } = status.type;
  if (/POSTPONED/.test(name)) return 'postponed';
  if (/CANCEL/.test(name)) return 'canceled';
  if (/ABANDON|FORFEIT/.test(name)) return 'abandoned';
  if (/SUSPEND/.test(name)) return 'suspended';
  if (/DELAY/.test(name)) return 'delayed';
  if (state === 'pre') return 'scheduled';
  if (state === 'post') return 'finished';
  if (/HALFTIME$/.test(name) && !/EXTRA/.test(name)) return 'halftime';
  if (/SHOOTOUT|PENALT/.test(name) || status.period === 5) return 'shootout';
  if (/EXTRA|OVERTIME/.test(name) || (status.period ?? 0) > 2) return 'extra_time';
  return 'live';
}

/** The parts of a MatchCore that come from an ESPN status block (scoreboard or summary header). */
export function statusFields(status: EspnStatus): Pick<MatchCore, 'state' | 'clock' | 'minute' | 'phase'> & { period?: number; statusDetail?: string } {
  return { state: status.type.state, ...statusClock(status), phase: statusPhase(status), period: status.period, statusDetail: status.type.detail };
}

/** Numeric league id from an event uid. */
export function leagueIdOf(e: { uid?: string }): string | null {
  return e.uid?.match(/~l:(\d+)~/)?.[1] ?? null;
}

/** US channels for a fixture: geoBroadcasts for region "us", else the generic broadcasts list. */
export function usBroadcasts(comp: EspnEvent['competitions'][number]): string[] {
  const geo = (comp.geoBroadcasts ?? []).filter((b) => b.region?.toLowerCase() === 'us').map((b) => b.media?.shortName);
  const pick = (names: (string | undefined)[]) => [...new Set(names.map((n) => n?.trim()).filter((n): n is string => !!n))];
  const us = pick(geo);
  return us.length ? us : pick((comp.broadcasts ?? []).flatMap((b) => b.names ?? []));
}

function parseEvent(e: EspnEvent, league: string, leagueName: string): MatchCore | null {
  const comp = e.competitions?.[0];
  const status = e.status ?? comp?.status;
  if (!e.id || !comp?.competitors || !status?.type) return null;
  const raw = (ha: 'home' | 'away') => comp.competitors.find((x) => x.homeAway === ha);
  const side = (c?: EspnCompetitor) =>
    c?.team
      ? {
          id: c.team.id,
          name: c.team.displayName,
          short: c.team.shortDisplayName ?? c.team.displayName,
          abbr: c.team.abbreviation ?? c.team.displayName.slice(0, 3).toUpperCase(),
          logo: c.team.logo ?? c.team.logos?.[0]?.href,
          score: Number(c.score) || 0,
        }
      : null;
  const home = side(raw('home'));
  const away = side(raw('away'));
  if (!home || !away) return null;
  const pens = { home: raw('home')?.shootoutScore, away: raw('away')?.shootoutScore };
  const f = statusFields(status);
  const broadcasts = usBroadcasts(comp);
  return {
    id: e.id,
    league,
    leagueName,
    kickoff: e.date,
    state: f.state,
    clock: f.clock,
    minute: f.minute,
    period: f.period ?? 0,
    statusDetail: f.statusDetail ?? '',
    home,
    away,
    phase: f.phase,
    ...(broadcasts.length ? { broadcasts } : {}),
    ...(pens.home != null && pens.away != null ? { shootout: { home: Number(pens.home), away: Number(pens.away) } } : {}),
  };
}

export interface LeagueRef {
  slug: string;
  name: string;
}

/**
 * Parse a scoreboard. With `leagues` (numeric id -> league) this is the all-leagues feed: events of
 * other leagues are dropped. A malformed event is skipped, it never fails the whole board.
 */
export function parseScoreboard(sb: EspnScoreboard, league: string, leagues?: Map<string, LeagueRef>): MatchCore[] {
  const out: MatchCore[] = [];
  for (const e of sb.events ?? []) {
    const ref = leagues ? leagues.get(leagueIdOf(e) ?? '') : { slug: league, name: sb.leagues?.[0]?.name ?? league };
    if (!ref) continue;
    try {
      const core = parseEvent(e, ref.slug, ref.name);
      if (core) out.push(core);
    } catch (err) {
      console.warn(`[espn] skipped event ${e?.id}: ${(err as Error).message}`);
    }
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
    period: p.shootout ? 5 : p.period?.number,
    teamId: p.team?.id,
    teamName: p.team?.displayName,
    key,
    scorer: p.participants?.[0]?.athlete?.displayName,
  };
}

export function parseSummary(s: EspnSummary): ParsedSummary & { status?: EspnStatus; scores?: { home: number; away: number }; shootout?: { home: number; away: number } } {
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
  const score = (ha: string) => {
    const v = comps.find((c) => c.homeAway === ha)?.score; // absent before kickoff
    return v == null || v === '' ? NaN : Number(v);
  };
  const pens = (ha: string) => comps.find((c) => c.homeAway === ha)?.shootoutScore;
  const [ph, pa] = [pens('home'), pens('away')];
  return {
    plays,
    timeline: buildTimeline(plays),
    commentary: buildCommentary(plays),
    stats: buildStats(statsOf(hTeam), statsOf(aTeam)),
    lineups,
    status: hc?.status,
    scores: Number.isFinite(score('home')) && Number.isFinite(score('away')) ? { home: score('home'), away: score('away') } : undefined,
    shootout: ph != null && pa != null ? { home: Number(ph), away: Number(pa) } : undefined,
  };
}

export class EspnSource {
  readonly scoreboardFeed: Feed;
  readonly summaryFeed: Feed;
  private readonly leagueFeed: Feed; // per-league fallback and id lookups

  constructor(
    private readonly base: string,
    scoreboardMs: number,
    summaryMs: number,
  ) {
    this.scoreboardFeed = new Feed('ESPN scores', scoreboardMs);
    this.leagueFeed = new Feed('ESPN league scores', scoreboardMs);
    this.summaryFeed = new Feed('ESPN gamecast', summaryMs);
  }

  /**
   * One ESPN day (US Eastern, YYYYMMDD) for all leagues in a single request. Date ranges are
   * rejected by the API (400), and without `dates` it returns each league's nearest matchday.
   */
  async day(day: string, leagues: Map<string, LeagueRef>): Promise<MatchCore[]> {
    const sb = await this.scoreboardFeed.json<EspnScoreboard>(`${this.base}/all/scoreboard?dates=${day}&limit=500`, {}, day);
    if (!Array.isArray(sb.events)) throw new Error(`ESPN day ${day}: no events array`);
    return parseScoreboard(sb, 'all', leagues);
  }

  /** Fallback when the all-leagues feed is down: one league, one day. */
  async leagueDay(league: string, day: string): Promise<MatchCore[]> {
    const sb = await this.leagueFeed.json<EspnScoreboard>(`${this.base}/${league}/scoreboard?dates=${day}`, {}, league);
    return parseScoreboard(sb, league);
  }

  /** Numeric id and name of a league that isn't in the built-in table. */
  async league(league: string): Promise<{ id: string; name: string } | null> {
    const l = (await this.leagueFeed.json<EspnScoreboard>(`${this.base}/${league}/scoreboard`, {}, league)).leagues?.[0];
    return l?.id ? { id: String(l.id), name: l.name ?? league } : null;
  }

  async summary(league: string, eventId: string) {
    const s = await this.summaryFeed.json<EspnSummary>(`${this.base}/${league}/summary?event=${eventId}`, {}, eventId);
    return parseSummary(s);
  }
}
