// Builds ESPN and Polymarket response bodies for a World at its current time, by filling in
// templates trimmed from real responses (fixtures/*.json).
import { Json, Match, MockRequest, Play, World, espnDay, espnFx, polyFx } from './world';

// ---------------- padding ----------------

const UNIT = JSON.stringify({ id: '401879186', type: 'filler', displayName: 'Trimmed content', value: 12.5, links: [{ rel: ['clubhouse', 'desktop'], href: 'https://www.espn.com/soccer/' }] });
const fillers = new Map<number, string>();
/** A JSON array of small objects of about `bytes`: costs the parser what the trimmed content would. */
function filler(bytes: number): string {
  const n = Math.max(0, Math.round(bytes / (UNIT.length + 1)));
  let s = fillers.get(n);
  if (s == null) fillers.set(n, (s = `[${Array(n).fill(UNIT).join(',')}]`));
  return s;
}
function padded(o: Json, targetBytes: number, on: boolean): string {
  const s = JSON.stringify(o);
  if (!on || s.length >= targetBytes) return s;
  return `${s.slice(0, -1)},"trimmedContent":${filler(targetBytes - s.length)}}`;
}

// ---------------- ESPN ----------------

const espnDate = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';

function status(m: Match, t: number): Json {
  const c = m.clock(t);
  const st = (id: string, name: string, state: string, description: string, detail: string, displayClock: string, period: number) => ({
    clock: Math.round(c.sec),
    displayClock,
    period,
    type: { id, name, state, completed: state === 'post', description, detail, shortDetail: detail },
  });
  switch (c.phase) {
    case 'pre':
      return { ...espnFx.event.competitions[0].status, period: 0 };
    case '1h':
      return st('25', 'STATUS_FIRST_HALF', 'in', 'First Half', c.display, c.display, 1);
    case 'ht':
      return st('23', 'STATUS_HALFTIME', 'in', 'Halftime', 'HT', c.display, 1);
    case '2h':
      return st('26', 'STATUS_SECOND_HALF', 'in', 'Second Half', c.display, c.display, 2);
    default:
      return espnFx.finalStatus;
  }
}

function scoreboardEvent(m: Match, t: number): Json {
  const [h, a] = m.score('sb', t);
  const uid = `s:600~l:${espnFx.leagueIds[m.league]}~e:${m.id}`;
  const comp = espnFx.event.competitions[0];
  const st = status(m, t);
  const side = (i: number, team: Json, score: number) => ({ ...comp.competitors[i], id: team.id, uid: team.uid, score: String(score), team });
  return {
    ...espnFx.event,
    id: m.id,
    uid,
    date: espnDate(m.kickoffMs),
    name: `${m.away.displayName} at ${m.home.displayName}`,
    shortName: `${m.away.abbreviation} @ ${m.home.abbreviation}`,
    season: { ...espnFx.event.season, slug: m.seasonSlug },
    competitions: [
      { ...comp, id: m.id, uid: `${uid}~c:${m.id}`, date: espnDate(m.kickoffMs), startDate: espnDate(m.kickoffMs), altGameNote: espnFx.leagueNames[m.league], status: st, competitors: [side(0, m.home, h), side(1, m.away, a)] },
    ],
    status: st,
  };
}

/**
 * Which ESPN day a request without `dates` gets. ESPN answers with the nearest matchday; how it rolls
 * over isn't documented. This mock keeps the day of any match in play, then today's, then the next day with fixtures.
 */
function defaultDay(ms: Match[], w: World): string {
  const live = ms.filter((m) => !['pre', 'ft'].includes(m.clock(w.t).phase)).map((m) => espnDay(m.kickoffMs)).sort();
  if (live.length) return live[0];
  const today = espnDay(w.appNow());
  const days = ms.map((m) => espnDay(m.kickoffMs)).sort();
  return days.includes(today) ? today : days.find((d) => d > today) ?? today;
}

export function scoreboard(w: World, league: string, q: URLSearchParams): { status: number; body: string } {
  const bad = { status: 400, body: JSON.stringify({ code: 400, message: 'Failed to get events endpoint.' }) };
  const all = league === 'all';
  const mine = w.matches.filter((m) => all || m.league === league);
  const dates = q.get('dates');
  let from: string;
  let to: string;
  if (!dates) from = to = defaultDay(mine, w);
  else {
    const m = dates.match(/^(\d{8})(?:-(\d{8}))?$/);
    if (!m) return bad;
    from = m[1];
    to = m[2] ?? m[1];
    // Real ESPN answered every range with this 400 on 2026-12-29. Accepted by default, because the
    // rehearsal has its own check that reports an app relying on ranges.
    if (m[2] && process.env.MOCK_DATE_RANGE === '400') return bad;
  }
  const limit = Number(q.get('limit')) || 100;
  const events = mine.filter((m) => espnDay(m.kickoffMs) >= from && espnDay(m.kickoffMs) <= to).slice(0, limit);
  const parts = events.map((m) => padded(scoreboardEvent(m, w.t), espnFx.bytes.scoreboardEvent, w.heavy));
  for (const e of w.extraEvents?.(league, w.t) ?? []) parts.push(JSON.stringify(e));
  const leagues = all ? [{ calendar: [] }] : [{ ...espnFx.league, id: espnFx.leagueIds[league], uid: `s:600~l:${espnFx.leagueIds[league]}`, name: espnFx.leagueNames[league] ?? league, slug: league }];
  const head = JSON.stringify({ leagues, ...(dates ? {} : { day: { date: `${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6)}` } }) });
  return { status: 200, body: `${head.slice(0, -1)},"events":[${parts.join(',')}]}` };
}

const TYPE_FALLBACK: Record<string, Json> = {
  'red-card': { id: '93', text: 'Red Card', type: 'red-card' },
  'own-goal': { id: '97', text: 'Own Goal', type: 'own-goal' },
};
const playType = (t: string) => espnFx.summary.playTypes[t] ?? TYPE_FALLBACK[t] ?? { id: '0', text: t, type: t };

export function summary(w: World, eventId: string): { status: number; body: string } {
  const m = w.matches.find((x) => x.id === eventId);
  if (!m) return { status: 404, body: JSON.stringify({ code: 404, message: 'Not Found' }) };
  const t = w.t;
  const tpl = espnFx.summary;
  const plays = m.plays.filter((p) => p.t <= t).sort((a, b) => a.t - b.t);
  const commentary: Json[] = m.clock(t).phase === 'pre' ? [] : [tpl.lineOnly];
  const keyEvents: Json[] = [];
  const running = { home: 0, away: 0 };
  for (const p of plays) {
    const c = m.clock(p.t);
    const display = p.clock ?? (c.phase === 'ht' ? "45'+2'" : c.display);
    const team = p.side ? m[p.side] : undefined;
    const period = c.phase === '2h' || c.phase === 'ft' ? 2 : 1;
    let { type, text } = p;
    if (p.goal) ({ type, text } = goalPlay(m, p, t, running));
    // Fields as in a real play; ESPN caps clock.value at the end of the half.
    const play = {
      id: p.id,
      type: playType(type),
      text,
      shortText: `${p.who ?? ''} ${playType(type).text}`.trim(),
      period: { number: period },
      clock: { value: Math.min(period === 2 ? 5400 : 2700, Math.round(c.sec)), displayValue: display },
      ...(team ? { team: { displayName: team.displayName } } : {}),
      ...(p.who ? { participants: [{ athlete: { displayName: p.who } }] } : {}),
      source: tpl.goalKeyEvent.source,
      wallclock: tpl.goalKeyEvent.wallclock,
    };
    const time = { value: Math.round(c.sec), displayValue: display };
    if (type && type !== 'kickoff') {
      commentary.push({ sequence: commentary.length, time, text: text || undefined, play });
      if (p.pairText) commentary.push({ sequence: commentary.length, time, text: p.pairText, play: { ...play, text: p.pairText } });
    } else if (!type) commentary.push({ sequence: commentary.length, time, text });
    if (p.key && type !== 'deleted-after-review') {
      keyEvents.push({ ...play, scoringPlay: !!p.goal, shootout: false, ...(team ? { team: { id: team.id, displayName: team.displayName } } : {}) });
    }
  }
  const [h, a] = m.score('sum', t);
  const hc = tpl.header.competitions[0];
  // The observed summary header status has only `type`; the minute is in type.shortDetail.
  const st = { type: status(m, t).type };
  const side = (i: number, team: Json, score: number) => ({
    ...hc.competitors[i],
    id: team.id,
    uid: team.uid,
    team: { ...team, logos: [{ href: team.logo }] },
    ...(m.clock(t).phase === 'pre' ? {} : { score: String(score) }),
  });
  const body = {
    boxscore: { teams: [m.home, m.away].map((team, i) => ({ ...tpl.boxscoreTeam, team, homeAway: i ? 'away' : 'home' })) },
    format: tpl.format,
    rosters: [m.home, m.away].map((team, i) => ({
      ...tpl.roster,
      homeAway: i ? 'away' : 'home',
      team,
      roster: Array.from({ length: 23 }, (_, k) => ({ ...tpl.roster.roster[0], starter: k < 11, jersey: String(k + 1), formationPlace: k < 11 ? String(k + 1) : '0' })),
    })),
    header: { ...tpl.header, id: m.id, uid: `s:600~l:${espnFx.leagueIds[m.league]}~e:${m.id}`, competitions: [{ ...hc, id: m.id, date: espnDate(m.kickoffMs), status: st, competitors: [side(0, m.home, h), side(1, m.away, a)] }] },
    keyEvents,
    commentary,
  };
  return { status: 200, body: padded(body, espnFx.bytes.summary, w.heavy) };
}

function goalPlay(m: Match, p: Play, t: number, running: { home: number; away: number }) {
  const g = p.goal!;
  const team = m[g.side].shortDisplayName;
  if (g.overturned && g.overturned.sum <= t) {
    return { type: 'deleted-after-review', text: `GOAL OVERTURNED BY VAR: ${g.scorer} (${team}) scores but the goal is ruled out after a VAR review.` };
  }
  running[g.side]++;
  const score = `${m.home.shortDisplayName} ${running.home}, ${m.away.shortDisplayName} ${running.away}.`;
  if (g.type === 'own-goal') return { type: g.type, text: `Own Goal by ${g.scorer}, ${team}. ${score}` };
  if (g.type === 'penalty---scored') return { type: g.type, text: `Goal! ${score} ${g.scorer} (${team}) converts the penalty with a right footed shot to the bottom left corner.` };
  return { type: g.type, text: `Goal! ${score} ${g.scorer} (${team}) right footed shot from the centre of the box to the bottom left corner.` };
}

// ---------------- Polymarket ----------------

/** ESPN league -> [Polymarket sport code, series id]. */
const seriesId = (code: string): string => polyFx.sports.find((x: Json) => x.sport === code).series;
export const SERIES: Record<string, [string, string]> = {
  'eng.1': ['epl', '10188'],
  'eng.2': ['elc', '10355'],
  'eng.3': ['el1', seriesId('el1')],
  'eng.4': ['el2', seriesId('el2')],
  'por.1': ['por', '10330'],
};

export const sports = (): Json[] => polyFx.sports;

const polyName = (t: Json) => (/\bFC\b/.test(t.displayName) ? t.displayName : `${t.displayName} FC`);
export const tokensOf = (m: Match) => ({ home: `10658374616158386190625713365323499${m.id}1`, draw: `10658374616158386190625713365323499${m.id}2`, away: `10658374616158386190625713365323499${m.id}3` });

function gameEvents(m: Match, t: number, heavy: boolean): string[] {
  const base = polyFx.baseEvent;
  const code = SERIES[m.league][0];
  const day = new Date(m.kickoffMs).toISOString().slice(0, 10);
  const ab = (x: Json) => String(x.abbreviation).toLowerCase();
  const slug = `${code}-${ab(m.home)}-${ab(m.away)}-${day}`;
  const start = new Date(m.kickoffMs).toISOString().replace('.000', '');
  const title = `${polyName(m.home)} vs. ${polyName(m.away)}`;
  const p = m.price(t);
  const tok = tokensOf(m);
  const market = (i: number, s: string, group: string, question: string, price: number, token: string) => ({
    ...base.markets[i],
    id: `${m.id}${i}`,
    slug: `${slug}-${s}`,
    question,
    groupItemTitle: group,
    outcomePrices: JSON.stringify([price.toFixed(3), (1 - price).toFixed(3)]),
    clobTokenIds: JSON.stringify([token, `${token}9`]),
    gameStartTime: start,
  });
  const common = { startTime: start, endDate: start, live: false, ended: m.clock(t).phase === 'ft', gameId: Number(`9${m.id}`) };
  const out = [
    padded(
      {
        ...base,
        ...common,
        id: `${m.id}0`,
        slug,
        ticker: slug,
        title,
        volume24hr: m.volume(t),
        teams: [m.home, m.away].map((x, i) => ({ ...base.teams[i], id: Number(x.id), name: polyName(x), alias: x.shortDisplayName, abbreviation: ab(x), league: code })),
        markets: [
          market(0, ab(m.home), polyName(m.home), `Will ${polyName(m.home)} win on ${day}?`, p.home, tok.home),
          market(1, 'draw', `Draw (${title})`, `Will ${title} end in a draw?`, p.draw, tok.draw),
          market(2, ab(m.away), polyName(m.away), `Will ${polyName(m.away)} win on ${day}?`, p.away, tok.away),
        ],
      },
      polyFx.eventBytes.base,
      heavy,
    ),
  ];
  for (const [i, kind] of ['more-markets', 'total-corners', 'halftime-result', 'exact-score', 'first-to-score', 'player-props'].entries()) {
    const e = { ...polyFx.sideEvent, ...common, id: `${m.id}${i + 1}`, slug: `${slug}-${kind}`, ticker: `${slug}-${kind}`, title: `${title} - ${kind}`, volume24hr: 100 };
    if (kind === 'total-corners') delete e.gameId; // as in the real feed
    out.push(padded(e, polyFx.eventBytes[kind], heavy));
  }
  return out;
}

export function events(w: World, q: URLSearchParams, gzip: boolean): { status: number; body: string } {
  const limit = Number(q.get('limit')) || 20;
  // README: Gamma refuses limit > 50 without gzip. The status code used here is a guess.
  if (limit > 50 && !gzip) return { status: 422, body: JSON.stringify({ type: 'validation error', error: 'limit > 50 requires gzip' }) };
  const offset = Number(q.get('offset')) || 0;
  const series = q.get('series_id');
  const lo = Date.parse(q.get('end_date_min') ?? '') || -Infinity;
  const hi = Date.parse(q.get('end_date_max') ?? '') || Infinity;
  const list = w.matches.filter((m) => SERIES[m.league] && (!series || SERIES[m.league][1] === series) && m.kickoffMs >= lo && m.kickoffMs <= hi);
  return { status: 200, body: `[${list.flatMap((m) => gameEvents(m, w.t, w.heavy)).slice(offset, offset + limit).join(',')}]` };
}

export function midpoints(w: World, req: { token_id?: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  const prices = new Map<string, number>();
  for (const m of w.matches) {
    const p = m.price(w.t);
    const tok = tokensOf(m);
    for (const k of ['home', 'draw', 'away'] as const) prices.set(tok[k], p[k]);
  }
  for (const { token_id } of req) if (token_id && prices.has(token_id)) out[token_id] = String(Number(prices.get(token_id)!.toFixed(3)));
  return out;
}

export function classify(service: string, path: string, q: URLSearchParams): MockRequest {
  if (service === 'espn') {
    const m = path.match(/^\/([^/]+)\/(scoreboard|summary)$/);
    if (m?.[2] === 'scoreboard') return { kind: 'scoreboard', league: m[1], dates: q.get('dates') ?? undefined };
    if (m) return { kind: 'summary', league: m[1], eventId: q.get('event') ?? undefined };
  }
  if (service === 'gamma' && path === '/sports') return { kind: 'sports' };
  if (service === 'gamma' && path === '/events') return { kind: 'events', series: q.get('series_id') ?? undefined };
  if (service === 'clob' && path === '/midpoints') return { kind: 'midpoints' };
  return { kind: 'other' };
}
