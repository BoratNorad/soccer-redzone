// The rehearsal scenarios. Each group runs its own copy of the app against its own world, so one
// group's faults can't disturb another. Every time below is in seconds on the app's clock, which runs
// faster than real time; the app polls at its production intervals on that clock.
import net from 'node:net';
import zlib from 'node:zlib';
import type { FeedHealth } from '../../shared/types';
import { App, Viewer } from './app';
import type { MockServer } from './mock';
import { Fault, Match, Phases, World } from './world';

export type Verdict = 'pass' | 'fail' | 'n/a' | 'info';
export interface Row {
  group: string;
  check: string;
  verdict: Verdict;
  detail: string;
}
export interface Ctx {
  mock: MockServer;
  row: (check: string, ok: boolean | Verdict, detail?: string) => void;
}
export interface Group {
  name: string;
  port?: number; // default: any free one of 3206-3215
  run: (c: Ctx, port: number) => Promise<void>;
}

// How long the app may take to notice something, given its polling: one interval plus margin.
const SB = 21; // scoreboard, every 15s
const FAST = 21; // summary of a top-10 match, every 12s on a 2s tick
const SLOW = 39; // summary of any other live match, every 30s
const FALLBACK = 60; // league-by-league scoreboards, every 30s while the all-leagues feed is down

const f0 = (n: number) => String(Math.round(n));
/** A first half that starts now and outlasts the scenario. */
const LONG: Phases = { first: [[5, 0]] };

const isScoreboard = (r: { kind: string }) => r.kind === 'scoreboard';
/** The all-leagues scoreboard, or one league's. */
const isBoardOf = (...leagues: string[]) => (r: { kind: string; league?: string }) => isScoreboard(r) && leagues.includes(r.league ?? '');

const firstShown = (g: { sb: number; sum: number }) => Math.min(g.sb, g.sum);

/**
 * Exactly one goal trigger per scripted goal, in time: whichever feed shows it first has one poll to
 * be noticed. `low` = the match is outside the top 10 by volume; `extra` allows for a scripted outage.
 */
function goalCheck(v: Viewer, m: Match, o: { low?: boolean; extra?: number; goals?: typeof m.goals } = {}) {
  const want = (o.goals ?? m.goals).slice().sort((a, b) => firstShown(a) - firstShown(b));
  const got = v.of(m.id, 'goal').map((x) => x.t).sort((a, b) => a - b);
  const deadline = (g: { sb: number; sum: number }) => Math.min(g.sb + SB, g.sum + (o.low ? SLOW : FAST)) + (o.extra ?? 0);
  const ok = got.length === want.length && want.every((g, i) => got[i] > firstShown(g) - 2 && got[i] <= deadline(g));
  const lat = got.length === want.length ? got.map((t, i) => t - firstShown(want[i])) : [];
  return { ok, lat, detail: `${m.title}: goals shown at ${want.map((g) => f0(firstShown(g))).join(', ') || 'none'}s, triggers at ${got.map(f0).join(', ') || 'none'}s` };
}

function goalRow(c: Ctx, check: string, v: Viewer, ms: Match[], low: Match[] = [], extra = 0) {
  const rs = ms.map((m) => goalCheck(v, m, { low: low.includes(m), extra }));
  const bad = rs.filter((r) => !r.ok);
  const lats = rs.flatMap((r) => r.lat);
  c.row(check, !bad.length, bad.length ? bad.map((r) => r.detail).join('; ') : `${ms.reduce((n, m) => n + m.goals.length, 0)} goals, slowest ${f0(Math.max(0, ...lats))}s after first shown`);
}

/** Ten live matches with more volume than anything else, so the matches under test get slow summaries. */
function addTopTen(w: World, league = 'eng.3') {
  for (let i = 0; i < 10; i++) w.addMatch(league, { phases: LONG, volume: 1_000_000 + i });
}

/** Number of times a match's board score changed. */
const scoreChanges = (v: Viewer, m: Match, from: number, to: number) => {
  const s = v.between(from, to).map((b) => b.matches.get(m.id)?.score);
  return s.filter((y, i) => i > 0 && y !== s[i - 1]).length;
};
const lastScore = (v: Viewer, m: Match) => v.boards.at(-1)?.matches.get(m.id)?.score;
const late = (t: number | null, from: number) => (t == null ? 'never' : `${f0(t - from)}s later`);

/** A fault that the app never ran into proves nothing. */
function faultRow(c: Ctx, check: string, fault: Fault, ok: boolean, detail: string) {
  c.row(check, fault.hits.length ? ok : 'n/a', fault.hits.length ? detail : `the app never made the request that "${fault.name}" breaks`);
}

/** Samples /healthz every 5s until world time `to`. */
async function watchHealth(app: App, to: number) {
  const out: { t: number; ok: boolean; feeds: FeedHealth[] }[] = [];
  while (app.world.t < to) {
    const h = await app.get<{ feeds: FeedHealth[] }>('/healthz').catch(() => null);
    out.push({ t: app.world.t, ok: !!h, feeds: h?.feeds ?? [] });
    await app.world.until(app.world.t + 5);
  }
  return out;
}
const flagged = (hs: { feeds: FeedHealth[] }[], feed: RegExp) => hs.some((h) => h.feeds.some((f) => feed.test(f.name) && (f.lastError || f.stale || f.backoffUntil)));

async function withApp(port: number, mock: MockServer, w: World, env: Record<string, string>, fn: (app: App, v: Viewer) => Promise<void>, o: { nodeArgs?: string[]; expect?: number } = {}) {
  mock.add(w);
  const app = new App(port, mock, w, env, o.nodeArgs);
  const v = new Viewer(app, w.matches[0]?.id);
  let ok = false;
  try {
    await app.start();
    await v.connect();
    await app.startWorld(o.expect);
    await fn(app, v);
    if (app.exited) throw new Error(`app died: ${JSON.stringify(app.exited)}`);
    ok = true;
  } finally {
    v.disconnect();
    await app.stop();
    if (ok && !process.env.REHEARSAL_KEEP_LOGS) app.cleanup();
    else console.error(`[${w.name}] app log kept at ${app.logFile}`);
  }
}

// ---------------- 27 matches at once ----------------

async function matchday(c: Ctx, port: number) {
  const w = new World('matchday');
  w.heavy = true;
  const KO = 20;
  const HT = 210;
  const FT = 460;
  const phases: Phases = { first: [[KO, 0], [140, 43.8]], ht: HT, second: [[270, 45], [370, 88.5]], ft: FT };
  const ms: Match[] = [];
  for (const [league, n] of [['eng.1', 3], ['eng.2', 12], ['eng.3', 12]] as const)
    for (let i = 0; i < n; i++) ms.push(w.addMatch(league, { phases, volume: 100_000 - ms.length * 3_000 }));
  // The all-leagues feed also carries leagues nobody asked for.
  for (let i = 0; i < 12; i++) w.addMatch('eng.4', { phases });

  const low = ms.slice(10);
  const [sbHi, sumHi, penHi, redHi, swing, noSwing, brace, own, htGoal, whistle] = ms;
  const [sbLo, sumLo, penLo, redLo, ...rest] = low;
  for (const m of [sbHi, sbLo]) {
    m.goal({ sb: 60, sum: 80 });
    m.goal({ sb: 300, sum: 325, side: 'away' });
  }
  for (const m of [sumHi, sumLo]) {
    m.goal({ sum: 60, sb: 80 });
    m.goal({ sum: 300, sb: 325, side: 'away' });
  }
  for (const m of [penHi, penLo]) {
    m.penaltyAwarded(70, 'home');
    m.goal({ t: 118, type: 'penalty---scored' });
  }
  redHi.redCard(75, 'away');
  redLo.redCard(75, 'home', true);
  swing.priceAt(90, { home: 0.57, draw: 0.24, away: 0.19 });
  noSwing.priceAt(90, { home: 0.5, draw: 0.26, away: 0.24 });
  brace.goal({ sb: 100, sum: 115 });
  brace.goal({ sb: 100.1, sum: 115.1, side: 'away' });
  own.goal({ t: 105, type: 'own-goal' });
  htGoal.goal({ t: HT }); // in the same update as half-time
  const winner = whistle.goal({ sb: FT, sum: FT + 15, scorer: 'Late Winner' }); // with the final whistle
  rest.forEach((m, i) => {
    if (i % 4 !== 3) m.goal({ t: 45 + i * 9 });
    if (i % 3 === 0) m.goal({ t: 280 + i * 11, side: 'away' });
  });

  // A heap limit like the one Node picks on a 512 MB host (it scales the limit with memory).
  const heap = process.env.REHEARSAL_HEAP_MB ?? '256';
  const nodeArgs = heap === '0' ? [] : [`--max-old-space-size=${heap}`];
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2,eng.3' }, async (app, v) => {
    const phone = new Viewer(app); // drops out and comes back
    await phone.connect();
    const others = Array.from({ length: 5 }, (_, i) => new Viewer(app, ms[i].id));
    for (const o of others) await o.connect();

    await w.until(65);
    phone.disconnect();
    await w.until(145);
    const midMem = app.memory();
    const backAt = w.t;
    await phone.connect();
    await w.until(160);
    const missed = [...v.triggers.entries()].filter(([, s]) => s.t <= backAt).map(([id]) => id);
    const replay = new Set(phone.replays.at(-1) ?? []);
    const lost = missed.filter((id) => !replay.has(id));
    const phoneBoard = phone.boards.some((b) => b.t >= backAt && b.matches.size === ms.length);
    await w.until(FT + 85);
    const final = await app.board();
    const detail = (await app.match(whistle.id)).detail;
    const mem = app.memory();

    c.row('only the configured leagues are on the board', final.matches.length === 27, `${final.matches.length} matches (the feed also lists 12 from another league)`);
    const koTimes = ms.map((m) => v.firstTime(m.id, KO, (x) => x.state === 'in'));
    c.row('27 matches kick off together', koTimes.every((t) => t != null && t <= KO + SB), `${koTimes.filter((t) => t != null).length}/27 live, last one ${f0(Math.max(...koTimes.map((t) => t ?? 999)) - KO)}s after kick-off`);
    const linked = ms.filter((m) => v.at(m.id, 145)?.gameId === m.gameId).length;
    c.row('all 27 linked to the right Polymarket game', linked === 27, `${linked}/27`);
    const htT = ms.map((m) => v.firstTime(m.id, HT, (x) => x.clock === 'HT' && x.state === 'in') ?? 999);
    const shT = ms.map((m) => v.firstTime(m.id, 270, (x) => x.clock !== 'HT' && x.minute > 45 && x.state === 'in') ?? 999);
    c.row('half-time and second half', Math.max(...htT) <= HT + SB && Math.max(...shT) <= 270 + SB, `HT on all boards after ${f0(Math.max(...htT) - HT)}s, second half after ${f0(Math.max(...shT) - 270)}s`);
    const done = ms.filter((m) => {
      const b = final.matches.find((x) => x.id === m.id);
      const [h, a] = m.score('sb', w.t);
      return b?.state === 'post' && b.home.score === h && b.away.score === a;
    }).length;
    c.row('full time with the right scores', done === 27, `${done}/27`);

    goalRow(c, 'goal seen first on the scoreboard (top-10 and lower match)', v, [sbHi, sbLo], low);
    goalRow(c, 'goal seen first in the summary (top-10 and lower match)', v, [sumHi, sumLo], low);
    goalRow(c, 'two goals in one scoreboard update', v, [brace]);
    goalRow(c, 'goal in the same update as half-time', v, [htGoal]);
    goalRow(c, 'all other goals, one trigger each', v, [penHi, penLo, redHi, redLo, swing, noSwing, own, ...rest], low);
    goalRow(c, 'goal in the same update as full time', v, [whistle]);
    const gotWinner = detail.timeline.some((e) => e.id === winner.id);
    const gotFt = detail.timeline.some((e) => /Second Half ends|full/i.test(e.text));
    c.row('gamecast is complete after full time', gotWinner && gotFt, `85s later: last goal ${gotWinner ? 'present' : 'missing'}, full-time event ${gotFt ? 'present' : 'missing'}`);

    const cards = (kind: 'penalty' | 'red_card', hi: Match, lo: Match, at: number) => {
      const [a, b] = [v.of(hi.id, kind), v.of(lo.id, kind)];
      const say = (x: typeof a) => x.map((y) => `${y.trigger.label} (${f0(y.t - at)}s)`).join('; ') || 'none';
      return [a.length === 1 && b.length === 1 && a[0].t <= at + FAST && b[0].t <= at + SLOW, `top-10: ${say(a)}; lower: ${say(b)}`] as const;
    };
    c.row('penalty awarded', ...cards('penalty', penHi, penLo, 70));
    c.row('red card (straight and second yellow)', ...cards('red_card', redHi, redLo, 75));
    const swings = [...v.triggers.values()].filter((x) => x.trigger.kind === 'swing');
    c.row('market swing over 8 points', swings.length === 1 && swings[0].trigger.matchId === swing.id && swings[0].t <= 90 + 21, `12-point move: ${v.of(swing.id, 'swing').map((x) => `${x.trigger.label} (${f0(x.t - 90)}s)`).join('; ') || 'none'}; 5-point move: ${v.of(noSwing.id, 'swing').length} trigger(s)`);

    const extra = [...phone.triggers.keys()].filter((id) => !v.triggers.has(id));
    const never = [...v.triggers.keys()].filter((id) => !phone.triggers.has(id));
    c.row('SSE client drops for 80s and reconnects', missed.length > 0 && !lost.length && phoneBoard && phone.hellos === 2 && !extra.length && !never.length, `${missed.length - lost.length}/${missed.length} earlier triggers replayed, board ${phoneBoard ? 'resent' : 'not resent'}, ${never.length} triggers never seen`);

    const urls = w.requests.filter(isScoreboard);
    const ranges = urls.filter((r) => r.dates?.includes('-')).length;
    c.row('scoreboard query form is one ESPN accepts', !ranges, ranges ? `${ranges} requests used dates=A-B, which the real ESPN answered with HTTP 400 on 2026-12-29` : `e.g. ${urls[0]?.url.replace(/^\/[^/]+\/espn/, '')}`);
    const espn = w.requests.filter((r) => (r.kind === 'scoreboard' || r.kind === 'summary') && r.t > KO + 20 && r.t < HT).length;
    c.row('ESPN request rate with 27 live matches', 'info', `${(espn / (HT - KO - 20)).toFixed(1)} per second`);
    c.row('app memory with 27 live matches', mem ? mem.peakMb < 512 : 'n/a', mem ? `peak ${mem.peakMb} MB resident, ${midMem?.rssMb} MB mid-match (7 viewers, --max-old-space-size=${heap}, host has 512 MB)` : 'needs /proc');
    phone.disconnect();
    others.forEach((o) => o.disconnect());
  }, { nodeArgs, expect: ms.length });
}

/**
 * Board size once every match has a full sparkline (32 points, 15s apart). Also the only group that
 * pushes enough data to show what viewers who stop reading cost the server.
 */
async function payload(c: Ctx, port: number) {
  const w = new World('payload');
  for (const [league, n] of [['eng.1', 3], ['eng.2', 12], ['eng.3', 12]] as const)
    for (let i = 0; i < n; i++) {
      const m = w.addMatch(league, { phases: LONG });
      m.wobble = 0.02;
      if (i % 2) m.goal({ t: 50 + i * 10 });
    }
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2,eng.3' }, async (app, v) => {
    await w.until(60);
    const before = app.memory();
    // Connected but not reading: a suspended laptop or a phone browser in the background.
    const stalled = Array.from({ length: 40 }, () => {
      const s = net.connect(port, '127.0.0.1');
      s.on('error', () => {}).pause();
      s.write('GET /api/stream HTTP/1.1\r\nHost: rehearsal\r\n\r\n');
      return s;
    });
    await w.until(530);
    const b = await app.board();
    const after = app.memory();
    stalled.forEach((x) => x.destroy());
    const raw = Buffer.from(JSON.stringify(b));
    const spark = Buffer.byteLength(JSON.stringify(b.matches.map((m) => m.spark)));
    const kb = (n: number) => Math.round(n / 1024);
    const live = b.matches.filter((m) => m.state === 'in').length;
    const mins = v.boards.at(-1)!.t / 60;
    c.row('board payload with 27 live matches', 'info', `${live} live, ${Math.min(...b.matches.map((m) => m.spark.length))}-point sparklines: ${kb(raw.length)} KB JSON (${kb(spark)} KB of it sparklines), ${kb(zlib.gzipSync(raw).length)} KB gzipped; ${Math.round(v.boards.length / mins)} boards a minute, ${((v.maxBoardBytes * v.boards.length * 60) / mins / 1e6).toFixed(0)} MB an hour per viewer at the largest size`);
    const grew = before && after ? after.rssMb - before.rssMb : 0;
    c.row('viewers that stop reading do not eat memory', before && after ? grew < 120 : 'n/a', `40 stalled viewers for 8 minutes: app went from ${before?.rssMb} to ${after?.rssMb} MB while one reading viewer was sent ${Math.round(v.bytes / 1e6)} MB`);
  });
}

// ---------------- VAR ----------------

async function varGroup(c: Ctx, port: number) {
  const w = new World('var');
  addTopTen(w);
  const add = (volume: number) => w.addMatch('eng.2', { phases: LONG, volume });
  const hi = add(5_000_000); // top 10
  const lo = add(1000); // slow summaries
  const ghost = add(5_000_001);
  const quick = add(5_000_002);
  const other = add(5_000_003);
  // hi, lo: goal, ruled out, a real goal three minutes later, then another.
  for (const m of [hi, lo]) {
    m.overturn(m.goal({ sb: 40, sum: 50, scorer: 'Ruled Out' }), { sb: 120, sum: 130 });
    m.goal({ sb: 300, sum: 322, scorer: 'Real Goal' });
    m.goal({ sb: 400, sum: 415, side: 'away', scorer: 'Reply Goal' });
  }
  // The ruled-out goal never got a play of its own.
  ghost.overturn(ghost.goal({ sb: 40, sum: 1e6, scorer: 'Ghost Goal' }), { sb: 100, sum: 102 });
  ghost.goal({ sb: 190, sum: 200, scorer: 'Second Try' });
  // ESPN corrects the score late, so the next goal comes 20s after the correction.
  quick.overturn(quick.goal({ t: 40 }), { t: 100 });
  quick.goal({ t: 120, scorer: 'Same Side' });
  other.overturn(other.goal({ t: 40 }), { t: 100 });
  other.goal({ t: 120, side: 'away', scorer: 'Other Side' });
  const third = quick.goal({ sb: 300, sum: 310, scorer: 'Ann Third' });

  await withApp(port, c.mock, w, { LEAGUES: 'eng.2,eng.3' }, async (_app, v) => {
    await w.until(450);
    const back = [hi, lo].map((m) => v.firstTime(m.id, 100, (x) => x.score === '0-0'));
    c.row('goal ruled out: board goes back to 0-0', back.every((t) => t != null && t <= 130 + 25 + 2 * SB), `${back.map((t) => late(t, 130)).join(' and ')} than the second feed (top-10 and lower match)`);
    const vars = [hi, lo].map((m) => v.of(m.id, 'var'));
    c.row('goal ruled out: one VAR trigger', vars.every((x) => x.length === 1), vars.map((x) => x.map((y) => `${y.trigger.label} (${f0(y.t)}s)`).join('; ') || 'none').join(' | '));
    const again = [hi, lo].map((m) => v.of(m.id, 'goal').filter((x) => x.t > 115 && x.t < 299).length);
    c.row('ruling a goal out fires no new goal', again.every((n) => n === 0), `${again.join(' and ')} goal triggers between the decision and the next goal`);
    goalRow(c, 'real goals after a ruled-out one', v, [hi, lo], [lo]);
    const g = goalCheck(v, ghost);
    c.row('real goal 90s after a ruled-out one that never had a play', g.ok, `${g.detail}; labels: ${v.of(ghost.id, 'goal').map((x) => x.trigger.label).join(' / ')}`);
    c.row('final scores after VAR', [hi, lo].every((m) => lastScore(v, m) === '1-1') && lastScore(v, ghost) === '1-0' && lastScore(v, quick) === '2-0' && lastScore(v, other) === '0-1', [hi, lo, ghost, quick, other].map((m) => lastScore(v, m)).join(', '));
    const q = goalCheck(v, quick, { goals: quick.goals.filter((x) => x !== third) });
    const before = v.of(quick.id, 'goal').filter((x) => x.t < 299);
    c.row('next goal within 25s of the correction, same side', before.length === 2, `${q.detail}; score ${v.at(quick.id, 299)?.score}`);
    const labels = v.of(quick.id, 'goal').filter((x) => x.t >= 299).map((x) => x.trigger.label);
    c.row('the goal after that names its own scorer', labels.length === 1 && /Third/.test(labels[0]), `scored by Third, announced as: ${labels.join(' / ') || 'nothing'}`);
    const o = goalCheck(v, other);
    c.row('next goal within 25s of the correction, other side', o.ok, `${o.detail}; score ${lastScore(v, other)}`);
  });
}

/** Nothing else is on, so after full time the app drops to its idle polling. */
async function finalWhistle(c: Ctx, port: number) {
  const w = new World('final-whistle');
  const FT = 200;
  const phases: Phases = { first: [[5, 0]], ht: 40, second: [[60, 88]], ft: FT };
  const goal = w.addMatch('eng.1', { phases });
  const ruled = w.addMatch('eng.1', { phases });
  goal.goal({ sb: FT, sum: FT + 15, scorer: 'Late Winner' });
  ruled.overturn(ruled.goal({ t: 150, scorer: 'Not To Be' }), { t: FT - 10 });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(FT + 150);
    goalRow(c, 'winner with the last whistle of the day', v, [goal]);
    const t = v.firstTime(ruled.id, FT - 10, (x) => x.score === '0-0');
    c.row('goal ruled out just before full time: final score corrected', t != null && t <= FT + 120, `result shows ${lastScore(v, ruled)}, corrected ${late(t, FT)} than full time; VAR triggers: ${v.of(ruled.id, 'var').length}`);
    c.row('goal ruled out just before full time: one goal trigger', v.of(ruled.id, 'goal').length === 1, `${v.of(ruled.id, 'goal').length}`);
  });
}

// ---------------- Feeds disagreeing ----------------

async function disagree(c: Ctx, port: number) {
  const w = new World('disagree');
  addTopTen(w);
  const add = (volume: number) => w.addMatch('eng.2', { phases: LONG, volume });
  const hi = Array.from({ length: 5 }, (_, i) => add(5_000_000 + i));
  const lo = Array.from({ length: 5 }, (_, i) => add(1000 + i));
  // Each script runs on a top-10 match and on one with slow summaries.
  const pairs = hi.map((h, i) => [h, lo[i]]);
  const [sb, sum, long, over, glitch] = pairs;
  for (const m of sb) m.goal({ sb: 40, sum: 62 });
  for (const m of sum) m.goal({ sum: 40, sb: 62 });
  for (const m of long) m.goal({ sb: 40, sum: 130 });
  for (const m of over) m.overturn(m.goal({ t: 40 }), { sum: 120, sb: 180 });
  for (const m of glitch) {
    m.goal({ t: 40 });
    m.scoreboardGlitch = (t) => (t >= 120 && t < 165 ? [0, 0] : null);
  }
  await withApp(port, c.mock, w, { LEAGUES: 'eng.2,eng.3' }, async (_app, v) => {
    await w.until(290);
    goalRow(c, 'scoreboard 22s ahead: one trigger', v, sb, lo);
    goalRow(c, 'summary 22s ahead: one trigger', v, sum, lo);
    goalRow(c, 'scoreboard 90s ahead: one trigger', v, long, lo);
    const all = [...sb, ...sum, ...long];
    const flips = all.map((m) => scoreChanges(v, m, 20, 290));
    c.row('score shows the goal once and does not flicker', flips.every((n) => n === 1) && all.every((m) => lastScore(v, m) === '1-0'), `score changes per one-goal match: ${flips.join(', ')}`);
    goalRow(c, 'feeds disagree about a ruled-out goal: no extra trigger', v, over, lo);
    const gone = over.map((m) => v.firstTime(m.id, 100, (x) => x.score === '0-0'));
    c.row('ruled-out goal is gone once both agree', gone.every((t) => t != null && t <= 180 + 25 + 2 * SB), `${gone.map((t) => late(t, 180)).join(' and ')} than the second feed`);
    const gl = glitch.map((m) => scoreChanges(v, m, 20, 290));
    c.row('scoreboard drops a goal for 45s, summary keeps it: score holds', gl.every((n) => n === 1), `score changes: ${gl.join(' and ')}; VAR triggers: ${glitch.map((m) => v.of(m.id, 'var').length).join(' and ')}`);
    goalRow(c, 'scoreboard restores the goal: not announced again', v, glitch, lo);
  });
}

// ---------------- Feed faults ----------------

async function outage(c: Ctx, port: number) {
  const w = new World('outage');
  const m = w.addMatch('eng.1', { phases: LONG });
  const m2 = w.addMatch('eng.1', { phases: LONG });
  m.goal({ t: 120 });
  const f = w.addFault({ name: 'all ESPN requests 500', from: 100, to: 160, match: (r) => r.kind === 'scoreboard' || r.kind === 'summary', action: { type: 'status', status: 500 } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (app, v) => {
    await w.until(125);
    const health = await watchHealth(app, 160);
    await w.until(260);
    const kept = v.between(100, 160).every((b) => b.matches.get(m.id)?.state === 'in' && b.matches.get(m2.id)?.state === 'in') && v.at(m.id, 160)?.state === 'in';
    faultRow(c, 'one minute of 500s: last good board is kept', f, kept && health.every((h) => h.ok), `/healthz answered ${health.filter((h) => h.ok).length}/${health.length} times`);
    faultRow(c, 'one minute of 500s: outage is reported', f, flagged(health, /ESPN/), 'ESPN feed health during the outage');
    const n = w.requests.filter((r) => (r.kind === 'scoreboard' || r.kind === 'summary') && r.t >= 100 && r.t < 160).length;
    faultRow(c, 'one minute of 500s: requests back off', f, n <= 25, `${n} ESPN requests in 60s`);
    const g = goalCheck(v, m, { extra: 40 + 45 });
    faultRow(c, 'one minute of 500s: goal scored meanwhile fires once afterwards', f, g.ok, g.detail);
  });
}

async function longOutage(c: Ctx, port: number) {
  const w = new World('long-outage');
  const m = w.addMatch('eng.1', { phases: LONG });
  const n = w.addMatch('eng.1', { phases: LONG });
  // The clock of `old` jumps ahead during the outage: its missed goal is 20 match minutes old after it.
  const old = w.addMatch('eng.1', { phases: { first: [[5, 0], [200, 22]] } });
  for (const x of [m, old]) {
    x.goal({ t: 40 });
    x.goal({ t: 150, side: 'away' });
  }
  const f = w.addFault({ name: 'all ESPN requests 500', from: 60, to: 330, match: (r) => r.kind === 'scoreboard' || r.kind === 'summary', action: { type: 'status', status: 500 } });
  const next = n.goal({ t: 480 });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(540);
    const t = v.firstTime(m.id, 330, (x) => x.score === '1-1');
    faultRow(c, 'four and a half minutes of 500s: board catches up within 2 minutes', f, t != null && t <= 330 + 120, `right score ${late(t, 330)} than ESPN's recovery`);
    const goals = [m, old].map((x) => v.of(x.id, 'goal').map((y) => f0(y.t)));
    faultRow(c, 'four and a half minutes of 500s: missed goal (3 match minutes old) is not announced', f, goals[0].length === 1, `goals at 40 and 150s, triggers at ${goals[0].join(', ')}s`);
    faultRow(c, 'four and a half minutes of 500s: missed goal (20 match minutes old) is not announced', f, goals[1].length === 1, `goals at 40 and 150s, triggers at ${goals[1].join(', ')}s`);
    const g = goalCheck(v, n, { goals: [next] });
    faultRow(c, 'four and a half minutes of 500s: next goal, 150s after recovery, fires', f, g.ok, g.detail);
  });
}

async function allFeedDown(c: Ctx, port: number) {
  const w = new World('all-feed-down');
  w.addMatch('eng.1', { phases: LONG });
  const a = w.addMatch('eng.2', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: { first: [[130, 0]] } });
  const x = w.addMatch('eng.2', { phases: LONG });
  // Only the scoreboard has these goals in time, so they prove that it is being read.
  a.goal({ sb: 230, sum: 330 });
  const after = a.goal({ sb: 470, sum: 540, side: 'away' });
  x.redCard(180, 'home');
  const all = w.addFault({ name: 'all-leagues scoreboard 500', from: 60, to: 400, match: isBoardOf('all'), action: { type: 'status', status: 500 } });
  const one = w.addFault({ name: 'eng.1 scoreboard 500 as well', from: 60, to: 400, match: isBoardOf('eng.1'), action: { type: 'status', status: 500 } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (app, v) => {
    await w.until(150);
    const health = await watchHealth(app, 390);
    await w.until(530);
    const live = v.firstTime(b.id, 130, (m) => m.state === 'in');
    faultRow(c, 'all-leagues feed and one league down: other league goes live', all, one.hits.length > 0 && live != null && live <= 130 + FALLBACK, `live on the board ${late(live, 130)} than kick-off`);
    const [g1, g2] = v.of(a.id, 'goal').map((y) => y.t);
    faultRow(c, 'all-leagues feed down: goal fires through the fallback', all, g1 != null && g1 <= 230 + FALLBACK, `goal at 230s, trigger at ${g1 == null ? 'none' : f0(g1)}s`);
    faultRow(c, 'all-leagues feed down: problem is reported', all, flagged(health, /ESPN/), 'ESPN feed health');
    const back = w.requests.find((r) => isScoreboard(r) && r.league === 'all' && r.status === 200 && r.t > 400);
    faultRow(c, 'all-leagues feed recovers: goal fires once', all, g2 != null && g2 <= after.sb + FALLBACK && v.of(a.id, 'goal').length === 2, `goal at 470s, trigger at ${g2 == null ? 'none' : f0(g2)}s; all-leagues feed used again ${back ? `${f0(back.t - 400)}s after recovery` : 'not within 130s'}`);
    const reds = v.of(x.id, 'red_card').map((r) => r.t);
    faultRow(c, 'all-leagues feed down: gamecasts unaffected', all, reds.length === 1 && reds[0] <= 180 + FAST, `red card at 180s, trigger at ${reds.map(f0).join(', ') || 'none'}s`);
  });
}

async function rateLimit(c: Ctx, port: number) {
  const w = new World('rate-limit');
  const m = w.addMatch('eng.1', { phases: LONG });
  m.goal({ t: 110 });
  m.goal({ t: 300, side: 'away' });
  const secs = w.addFault({ name: '429 with Retry-After: 60', from: 80, to: 140, once: true, match: isScoreboard, action: { type: 'status', status: 429, headers: { 'retry-after': '60' }, body: '{"message":"Too Many Requests"}' } });
  let until = 0;
  const date = w.addFault({
    name: '429 with a Retry-After date',
    from: 220,
    to: 270,
    once: true,
    match: isScoreboard,
    action: {
      type: 'status',
      status: 429,
      headers: () => {
        const at = Math.ceil((w.appNow() + 60_000) / 1000) * 1000;
        until = w.t + (at - w.appNow()) / 1000;
        return { 'retry-after': new Date(at).toUTCString() };
      },
    },
  });
  // From here every scoreboard request is refused, the per-league ones too.
  const strict = w.addFault({ name: 'every scoreboard 429 with Retry-After: 60', from: 360, to: 540, match: isScoreboard, action: { type: 'status', status: 429, headers: { 'retry-after': '60' } } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(535);
    const reqs = w.requests.filter(isScoreboard);
    const quiet = (from: number, to: number) => reqs.filter((r) => r.t > from + 0.5 && r.t < to - 0.5).length;
    const nextAfter = (t: number) => reqs.find((r) => r.t > t + 0.5)?.t ?? 999;
    const t1 = secs.hits[0] ?? 0;
    faultRow(c, 'Retry-After in seconds is respected', secs, quiet(t1, t1 + 60) === 0, `asked to wait 60s, next scoreboard request after ${f0(nextAfter(t1) - t1)}s`);
    faultRow(c, 'polling resumes soon after it expires', secs, nextAfter(t1) <= t1 + 60 + SB, `${f0(nextAfter(t1) - t1 - 60)}s late`);
    const t2 = date.hits[0] ?? 0;
    faultRow(c, 'Retry-After as an HTTP date is respected', date, quiet(t2, until) === 0, `asked to wait ${f0(until - t2)}s, next scoreboard request after ${f0(nextAfter(t2) - t2)}s`);
    const h = strict.hits;
    const early = h.filter((t, i) => i > 0 && t - h[i - 1] < 59.5).length;
    faultRow(c, 'repeated 429s: no other ESPN scoreboard is asked during the wait', strict, early === 0, `refused at ${h.map(f0).join(', ')}s: ${early} of them inside the 60s wait`);
    goalRow(c, 'goals while rate-limited fire once', v, [m]);
  });
}

async function malformed(c: Ctx, port: number) {
  const w = new World('malformed');
  const a = w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: LONG });
  const a2 = w.addMatch('eng.1', { phases: { first: [[270, 0]] } });
  b.goal({ t: 80 });
  a.goal({ t: 90 });
  const bad = isBoardOf('eng.1', 'all');
  const cut = w.addFault({ name: 'truncated JSON', from: 60, to: 120, match: (r) => bad(r) || r.eventId === a.id, action: { type: 'truncate' } });
  const html = w.addFault({ name: 'HTML error page with HTTP 200', from: 120, to: 170, match: bad, action: { type: 'body', body: '<html><body>Bad gateway</body></html>', contentType: 'text/html' } });
  // One half-filled event next to good ones.
  w.extraEvents = (l, t) =>
    (l === 'eng.1' || l === 'all') && t >= 220 && t < 330 ? [{ id: '999', uid: 's:600~l:700~e:999', date: '2026-12-29T19:30Z', name: 'TBD at TBD', status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } }, competitions: [{ id: '999' }] }] : [];
  const empty = w.addFault({ name: '{} with HTTP 200', from: 340, to: 380, match: bad, action: { type: 'body', body: '{}' } });
  const none = w.addFault({ name: 'no events with HTTP 200', from: 420, to: 460, match: bad, action: { type: 'body', body: '{"leagues":[],"events":[]}' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (app, v) => {
    await w.until(80);
    const health = await watchHealth(app, 170);
    await w.until(490);
    const kept = v.between(60, 170).every((x) => x.matches.get(a.id)?.state === 'in') && v.at(a.id, 170) != null;
    faultRow(c, 'malformed JSON: last good data is kept', cut, kept && health.every((h) => h.ok) && html.hits.length > 0, `${cut.hits.length} truncated and ${html.hits.length} HTML responses`);
    faultRow(c, 'malformed JSON: other league unaffected', cut, goalCheck(v, b).ok, goalCheck(v, b).detail);
    const g = goalCheck(v, a, { extra: 30 + 30 });
    faultRow(c, 'malformed JSON: goal fires once after recovery', cut, g.ok, g.detail);
    faultRow(c, 'malformed JSON: problem is reported', cut, flagged(health, /ESPN/), flagged(health, /ESPN/) ? 'feed health shows an error' : 'every ESPN feed looked healthy during 90s of broken responses');
    const live = v.firstTime(a2.id, 270, (x) => x.state === 'in');
    c.row('one incomplete event does not block the others', live != null && live <= 270 + SB, `another match went live ${late(live, 270)} than its kick-off`);
    const gone = v.between(340, 490).filter((x) => !x.matches.has(a.id)).length;
    faultRow(c, 'empty 200 responses do not wipe live matches', empty, none.hits.length > 0 && gone === 0, `live match missing from ${gone} of ${v.between(340, 490).length} boards`);
  });
}

async function hangScoreboard(c: Ctx, port: number) {
  const w = new World('hang-scoreboard');
  w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: LONG });
  const b2 = w.addMatch('eng.2', { phases: { first: [[100, 0]] } });
  b.goal({ t: 90 });
  b.goal({ sb: 200, sum: 330, side: 'away' });
  const lag = w.addMatch('eng.2', { phases: LONG });
  lag.goal({ sb: 180, sum: 225 });
  const hang = w.addFault({ name: 'hanging all-leagues and eng.1 scoreboards', from: 60, to: 999, match: isBoardOf('all', 'eng.1'), action: { type: 'hang' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (_app, v) => {
    await w.until(300);
    const live = v.firstTime(b2.id, 100, (x) => x.state === 'in');
    faultRow(c, 'scoreboards hang: working league still goes live', hang, live != null && live <= 100 + FALLBACK, `live on the board ${late(live, 100)} than kick-off`);
    const goals = v.of(b.id, 'goal').map((x) => x.t);
    faultRow(c, 'scoreboards hang: goals in the working league fire', hang, goals.length >= 2 && goals[0] <= 90 + FAST && goals[1] <= 200 + FALLBACK, `goals at 90 and 200s (the second only on its own scoreboard), first triggers at ${goals.slice(0, 2).map(f0).join(', ') || 'none'}s`);
    const say = (m: Match) => `${v.of(m.id, 'goal').length} goal and ${v.of(m.id, 'var').length} VAR triggers, ${scoreChanges(v, m, 150, 300)} score changes`;
    const clean = (m: Match, n: number) => v.of(m.id, 'goal').length === n && !v.of(m.id, 'var').length;
    faultRow(c, 'scoreboards hang, summary 45s behind: no false VAR or repeat goal', hang, clean(lag, 1), `one goal: ${say(lag)}`);
    faultRow(c, 'scoreboards hang, summary 100s+ behind: no false VAR or repeat goal', hang, clean(b, 2), `one more goal: ${say(b)}`);
  });
}

async function hangSummary(c: Ctx, port: number) {
  const w = new World('hang-summary');
  const x = w.addMatch('eng.1', { phases: LONG, volume: 9e6 });
  const y = w.addMatch('eng.1', { phases: LONG, volume: 8e6 });
  const at = [75, 105, 150, 210];
  at.forEach((t, i) => y.redCard(t, i % 2 ? 'home' : 'away'));
  const hang = w.addFault({ name: 'hanging summary', from: 60, to: 999, match: (r) => r.kind === 'summary' && r.eventId === x.id, action: { type: 'hang' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(260);
    const reds = v.of(y.id, 'red_card').map((r) => r.t);
    // The hung request may hold things up for one 15s timeout, no more.
    faultRow(c, 'one summary hangs: other gamecasts still update', hang, reds.length === at.length && reds.every((t, i) => t <= at[i] + FAST + 15), `red cards in the other match noticed after ${reds.map((t, i) => f0(t - at[i])).join(', ') || '-'}s`);
  });
}

async function partialFailures(c: Ctx, port: number) {
  const w = new World('partial-failures');
  const bad = w.addMatch('eng.1', { phases: LONG });
  const x = w.addMatch('eng.2', { phases: LONG });
  // More live matches than the summary poller's concurrency, with the one under test at the back.
  for (let i = 0; i < 6; i++) w.addMatch('eng.2', { phases: LONG });
  const last = w.addMatch('eng.2', { phases: LONG });
  last.redCard(120, 'home');
  last.redCard(240, 'away');
  last.volumeAt(100, 777_000);
  const err = { type: 'status', status: 500 } as const;
  const sm = w.addFault({ name: 'two summaries 500', from: 60, to: 999, match: (r) => r.kind === 'summary' && (r.eventId === x.id || r.eventId === bad.id), action: err });
  const gm = w.addFault({ name: 'one Polymarket series 500', from: 60, to: 999, match: (r) => r.kind === 'events' && r.series === '10188', action: err });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (_app, v) => {
    await w.until(290);
    const reds = v.of(last.id, 'red_card').map((r) => r.t);
    faultRow(c, 'two summaries keep failing: other gamecasts still update', sm, reds.length === 2 && reds[0] <= 120 + FAST && reds[1] <= 240 + FAST, `red cards at 120 and 240s in another match, triggers at ${reds.map(f0).join(', ') || 'none'}s`);
    const vol = v.firstTime(last.id, 100, (m) => (m.volume ?? 0) >= 777_000);
    faultRow(c, 'one Polymarket league fails: other markets update', gm, vol != null && vol <= 100 + 75, `new volume on the board ${late(vol, 100)}`);
  });
}

// ---------------- Restart ----------------

async function restart(c: Ctx, port: number) {
  const w = new World('restart');
  addTopTen(w);
  const a = w.addMatch('eng.1', { phases: LONG, volume: 9e6 });
  const b = w.addMatch('eng.1', { phases: LONG, volume: 10 });
  const pending = w.addMatch('eng.1', { phases: LONG, volume: 8e6 });
  a.goal({ t: 30 });
  a.goal({ t: 50, side: 'away' });
  a.redCard(60, 'home');
  b.goal({ sb: 50, sum: 70 });
  b.penaltyAwarded(60, 'away');
  // A goal is ruled out just before the restart; one feed is still wrong when the app comes back.
  pending.overturn(pending.goal({ t: 40 }), { sum: 118, sb: 190 });
  const fresh = [a, b].map((m) => m.goal({ t: 260, scorer: 'After Restart' }));
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.3' }, async (app, v) => {
    await w.until(120);
    const before = [a, b, pending].map((m) => v.of(m.id, 'goal').length);
    c.row('before the restart: one trigger per goal', before.join() === '2,1,1', before.join(', '));
    await app.stop('SIGTERM');
    await app.start();
    const up = w.t;
    const v2 = new Viewer(app, a.id);
    await v2.connect();
    await w.until(255);
    const old = [...v2.triggers.values()].map((x) => x.trigger).filter((x) => x.kind !== 'late_close' && x.kind !== 'chance' && x.matchId !== pending.id);
    c.row('restart: no old goals, cards or penalties fire again', old.length === 0, `back up ${f0(up - 120)}s later; ${old.length ? old.map((x) => x.label).join('; ') : 'none'}`);
    const s = [a, b].map((m) => lastScore(v2, m));
    c.row('restart: scores and gamecast restored', s[0] === '1-1' && s[1] === '1-0' && (await app.match(a.id)).detail.timeline.filter((e) => e.kind === 'goal').length === 2, s.join(' and '));
    c.row('restart while a goal is being ruled out: no goal fires, score ends right', v2.of(pending.id, 'goal').length === 0 && lastScore(v2, pending) === '0-0', `${v2.of(pending.id, 'goal').length} goal triggers, score ${lastScore(v2, pending)}, ${v2.of(pending.id, 'var').length} VAR trigger(s)`);
    await w.until(310);
    const g = [goalCheck(v2, a, { goals: [fresh[0]] }), goalCheck(v2, b, { goals: [fresh[1]], low: true })];
    c.row('restart: next goals fire once', g.every((x) => x.ok), g.map((x) => x.detail).join('; '));
    v2.disconnect();
  });
}

// ---------------- Midnight ----------------

async function midnight(c: Ctx, port: number) {
  for (const [label, hourUtc] of [['00:00 UTC', 0], ['midnight US Eastern', 5]] as const) {
    // Start the app's clock so that the boundary falls 80s to 110s into the scenario.
    const target = new Date();
    target.setUTCHours(24 + hourUtc, 0, 0, 0);
    const w = new World(`midnight-${hourUtc}`, target.getTime() - 110_000);
    const m = w.addMatch('eng.1', { phases: { first: [[0, 33]] }, kickoffMs: target.getTime() - 35 * 60_000 });
    const next = w.addMatch('eng.1', { phases: { first: [[150, 0]] }, kickoffMs: target.getTime() + 60_000 });
    m.goal({ t: 30 });
    m.goal({ t: 160, side: 'away' });
    await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
      const cross = (target.getTime() - w.appNow()) / 1000;
      await w.until(200);
      const after = v.between(cross, 200);
      const gone = after.filter((b) => b.matches.get(m.id)?.state !== 'in').length;
      const unlinked = after.filter((b) => !b.matches.get(m.id)?.gameId).length;
      c.row(`${label}: live match stays on the board and linked`, !(cross > 35 && cross < 155) ? 'n/a' : gone === 0 && unlinked === 0 && after.length > 0, `crossed at ${f0(cross)}s; missing from ${gone} and unlinked in ${unlinked} of ${after.length} boards after it`);
      const g = goalCheck(v, m);
      c.row(`${label}: goals either side fire once`, g.ok, g.detail);
      const live = v.firstTime(next.id, 150, (x) => x.state === 'in');
      c.row(`${label}: match kicking off after it goes live`, live != null && live <= 150 + SB, `${late(live, 150)} than kick-off`);
    });
  }
}

// Longest first, so that a busy port delays the short ones.
export const GROUPS: Group[] = [
  { name: 'matchday', port: 3204, run: matchday },
  { name: 'long-outage', run: longOutage },
  { name: 'payload', run: payload },
  { name: 'rate-limit', run: rateLimit },
  { name: 'all-feed-down', run: allFeedDown },
  { name: 'midnight', run: midnight },
  { name: 'malformed', run: malformed },
  { name: 'var', run: varGroup },
  { name: 'final-whistle', run: finalWhistle },
  { name: 'restart', run: restart },
  { name: 'hang-scoreboard', run: hangScoreboard },
  { name: 'disagree', run: disagree },
  { name: 'partial-failures', run: partialFailures },
  { name: 'hang-summary', run: hangSummary },
  { name: 'outage', run: outage },
];
