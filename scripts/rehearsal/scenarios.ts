// The rehearsal scenarios. Each group runs its own copy of the app against its own world, so one
// group's faults can't disturb another. Poll intervals are 1s (the app's minimum) instead of the
// production 12-60s, so detection limits below are a few polls, not a promise about production.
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

const LAT = 3.5; // seconds from first exposure to the trigger, at 1s polls
const f1 = (n: number) => n.toFixed(1);
/** One long first half: for groups that don't care about the match clock. */
const LONG: Phases = { ko: 1, ht: 120, sh: 125, ft: 240 };

const firstShown = (g: { sb: number; sum: number }) => Math.min(g.sb, g.sum);

/** Exactly one goal trigger per scripted goal, each soon after either feed first showed it. */
function goalCheck(v: Viewer, m: Match, maxLat: number | number[] = LAT, goals = m.goals) {
  const want = goals.map(firstShown).sort((a, b) => a - b);
  const got = v.of(m.id, 'goal').map((x) => x.t).sort((a, b) => a - b);
  const lat = got.map((t, i) => t - (want[i] ?? t));
  const limit = (i: number) => (Array.isArray(maxLat) ? maxLat[i] : maxLat);
  const ok = got.length === want.length && lat.every((d, i) => d > -0.5 && d <= limit(i));
  return { ok, lat, detail: `${m.title}: goals shown at ${want.map(f1).join(', ') || 'none'}s, triggers at ${got.map(f1).join(', ') || 'none'}s` };
}

function goalRow(c: Ctx, check: string, v: Viewer, ms: Match[], maxLat = LAT) {
  const rs = ms.map((m) => goalCheck(v, m, maxLat));
  const bad = rs.filter((r) => !r.ok);
  const lats = rs.flatMap((r) => r.lat);
  c.row(check, !bad.length, bad.length ? bad.map((r) => r.detail).join('; ') : `${ms.reduce((n, m) => n + m.goals.length, 0)} goals, slowest ${f1(Math.max(0, ...lats))}s after first shown`);
}

/** A fault that the app never ran into proves nothing. */
function faultRow(c: Ctx, check: string, fault: Fault, ok: boolean, detail: string) {
  c.row(check, fault.hits.length ? ok : 'n/a', fault.hits.length ? detail : `the app never made the request that "${fault.name}" breaks`);
}

/** Samples /healthz twice a second until world time `to`. */
async function watchHealth(app: App, to: number) {
  const out: { t: number; ok: boolean; feeds: FeedHealth[] }[] = [];
  while (app.world.t < to) {
    const h = await app.get<{ feeds: FeedHealth[] }>('/healthz').catch(() => null);
    out.push({ t: app.world.t, ok: !!h, feeds: h?.feeds ?? [] });
    await app.world.until(app.world.t + 0.5);
  }
  return out;
}
const flagged = (hs: { feeds: FeedHealth[] }[], feed: RegExp) => hs.some((h) => h.feeds.some((f) => feed.test(f.name) && (f.lastError || f.stale || f.backoffUntil)));

async function withApp(port: number, mock: MockServer, w: World, env: Record<string, string>, fn: (app: App, v: Viewer) => Promise<void>, nodeArgs: string[] = []) {
  mock.add(w);
  const app = new App(port, mock, w, env, nodeArgs);
  const v = new Viewer(app, w.matches[0]?.id);
  let ok = false;
  try {
    await app.start();
    await v.connect();
    await app.startWorld();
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
  const phases: Phases = { ko: 2, ht: 17, sh: 21, ft: 40 };
  const ms: Match[] = [];
  for (const [league, n] of [['eng.1', 3], ['eng.2', 12], ['eng.3', 12]] as const)
    for (let i = 0; i < n; i++) ms.push(w.addMatch(league, { phases, volume: 100_000 - ms.length * 3_000 }));

  const [sbFirst, sumFirst, pen, red, red2, swing, noSwing, brace, own, htGoal, whistle] = ms;
  sbFirst.goal({ sb: 7, sum: 11 });
  sbFirst.goal({ sb: 26, sum: 30, side: 'away' });
  sumFirst.goal({ sum: 7, sb: 11 });
  sumFirst.goal({ sum: 26, sb: 30, side: 'away' });
  pen.penaltyAwarded(8, 'home');
  pen.goal({ t: 11, type: 'penalty---scored' });
  red.redCard(9, 'away');
  red2.redCard(12, 'home', true);
  swing.priceAt(13, { home: 0.57, draw: 0.24, away: 0.19 });
  noSwing.priceAt(13, { home: 0.5, draw: 0.26, away: 0.24 });
  brace.goal({ sb: 13, sum: 15 });
  brace.goal({ sb: 13.01, sum: 15.01, side: 'away' });
  own.goal({ t: 14, type: 'own-goal' });
  htGoal.goal({ t: phases.ht }); // appears in the same update as half-time
  // The winner and full time reach the scoreboard together; the gamecast catches up a moment later.
  const winner = whistle.goal({ sb: phases.ft, sum: phases.ft + 1.5, scorer: 'Late Winner' });
  const rest = ms.slice(11);
  rest.forEach((m, i) => {
    if (i % 4 !== 3) m.goal({ t: 5 + i * 0.7 });
    if (i % 3 === 0) m.goal({ t: 23 + i * 0.9, side: 'away' });
  });

  // A heap limit like the one Node picks on a 512 MB host (it scales the limit with memory).
  const heap = process.env.REHEARSAL_HEAP_MB ?? '256';
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2,eng.3:el1', POLL_POLYMARKET_MS: '5000' }, async (app, v) => {
    const phone = new Viewer(app); // drops out and comes back
    await phone.connect();
    const others = Array.from({ length: 5 }, (_, i) => new Viewer(app, ms[i].id));
    for (const o of others) await o.connect();

    await w.until(7.5);
    phone.disconnect();
    await w.until(15);
    const midMem = app.memory();
    await w.until(16);
    const backAt = w.t;
    await phone.connect();
    await w.until(17.5);
    const missed = [...v.triggers.entries()].filter(([, s]) => s.t <= backAt).map(([id]) => id);
    const replay = new Set(phone.replays.at(-1) ?? []);
    const lost = missed.filter((id) => !replay.has(id));
    const phoneBoard = phone.boards.some((b) => b.t >= backAt && b.matches.size === ms.length);
    await w.until(phases.ft + 6);
    const final = await app.board();
    const detail = (await app.match(whistle.id)).detail;
    const mem = app.memory();
    await w.until(phases.ft + 8);

    const koTimes = ms.map((m) => v.firstTime(m.id, phases.ko, (x) => x.state === 'in'));
    c.row('27 matches kick off together', koTimes.every((t) => t != null && t <= phases.ko + LAT), `${koTimes.filter((t) => t != null).length}/27 live, last one ${f1(Math.max(...koTimes.map((t) => t ?? 99)) - phases.ko)}s after kick-off`);
    const linked = ms.filter((m) => v.at(m.id, 15)?.gameId === m.gameId).length;
    c.row('all 27 linked to the right Polymarket game', linked === 27, `${linked}/27`);
    const ht = ms.filter((m) => v.firstTime(m.id, phases.ht, (x) => x.clock === 'HT' && x.state === 'in') != null).length;
    const second = ms.filter((m) => v.firstTime(m.id, phases.sh, (x) => x.minute > 45 && x.state === 'in') != null).length;
    c.row('half-time and second half', ht === 27 && second === 27, `HT shown on ${ht}/27, second half on ${second}/27`);
    const done = ms.filter((m) => {
      const b = final.matches.find((x) => x.id === m.id);
      const [h, a] = m.score('sb', w.t);
      return b?.state === 'post' && b.home.score === h && b.away.score === a;
    }).length;
    c.row('full time with the right scores', done === 27, `${done}/27`);

    goalRow(c, 'goal seen first on the scoreboard', v, [sbFirst]);
    goalRow(c, 'goal seen first in the summary', v, [sumFirst]);
    goalRow(c, 'two goals in one scoreboard update', v, [brace]);
    goalRow(c, 'goal in the same update as half-time', v, [htGoal]);
    goalRow(c, 'all other goals, one trigger each', v, [pen, red, red2, swing, noSwing, own, ...rest], LAT + 1);
    goalRow(c, 'goal in the same update as full time', v, [whistle]);
    const gotWinner = detail.timeline.some((e) => e.id === winner.id);
    const gotFt = detail.timeline.some((e) => /ends|full/i.test(e.text) && e.minute != null && e.minute >= 90);
    c.row('gamecast is complete after full time', gotWinner && gotFt, `last goal ${gotWinner ? 'present' : 'missing'}, full-time event ${gotFt ? 'present' : 'missing'}`);

    const pens = v.of(pen.id, 'penalty');
    c.row('penalty awarded', pens.length === 1 && pens[0].t <= 8 + LAT, `${pens.length} trigger(s): ${pens.map((p) => p.trigger.label).join('; ')}`);
    const reds = [red, red2].map((m) => v.of(m.id, 'red_card'));
    c.row('red card (straight and second yellow)', reds.every((r) => r.length === 1), reds.map((r) => r.map((x) => x.trigger.label).join('; ') || 'none').join(' | '));
    const swings = [...v.triggers.values()].filter((x) => x.trigger.kind === 'swing');
    c.row('market swing over 8 points', swings.length === 1 && swings[0].trigger.matchId === swing.id && swings[0].t <= 13 + LAT, `12-point move: ${v.of(swing.id, 'swing').map((x) => x.trigger.label).join('; ') || 'none'}; 5-point move: ${v.of(noSwing.id, 'swing').length} trigger(s)`);

    const extra = [...phone.triggers.keys()].filter((id) => !v.triggers.has(id));
    const never = [...v.triggers.keys()].filter((id) => !phone.triggers.has(id));
    c.row('SSE client drops for 8s and reconnects', !lost.length && phoneBoard && phone.hellos === 2 && !extra.length && !never.length, `${missed.length - lost.length}/${missed.length} earlier triggers replayed, board ${phoneBoard ? 'resent' : 'not resent'}, ${never.length} triggers never seen`);

    const urls = w.requests.filter((r) => r.kind === 'scoreboard');
    const ranges = urls.filter((r) => r.dates?.includes('-')).length;
    c.row('scoreboard query form is one ESPN accepts', !ranges, ranges ? `${ranges} requests used dates=A-B, which the real ESPN answered with HTTP 400 on 2026-12-29` : `e.g. ${urls[0]?.url.replace(/^\/[^/]+\/espn/, '')}`);

    c.row('app memory with 27 live matches', mem ? mem.peakMb < 512 : 'n/a', mem ? `peak ${mem.peakMb} MB resident, ${midMem?.rssMb} MB mid-match (7 viewers, --max-old-space-size=${heap}, host has 512 MB)` : 'needs /proc');
    phone.disconnect();
    others.forEach((o) => o.disconnect());
  }, heap === '0' ? [] : [`--max-old-space-size=${heap}`]);
}

/**
 * Board size once every match has a full sparkline (48 points): needs minutes of history. Also the
 * only group that pushes enough data to show what viewers who stop reading cost the server.
 */
async function payload(c: Ctx, port: number) {
  const w = new World('payload');
  for (const [league, n] of [['eng.1', 3], ['eng.2', 12], ['eng.3', 12]] as const)
    for (let i = 0; i < n; i++) {
      const m = w.addMatch(league, { phases: LONG });
      m.wobble = 0.02;
      if (i % 2) m.goal({ t: 5 + i });
    }
  // The app's clock runs 8x, so 1s price polls give history points 8s apart.
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2,eng.3:el1', REHEARSAL_CLOCK_RATE: '8', POLL_POLYMARKET_MS: '5000' }, async (app, v) => {
    const full = async () => {
      const b = await app.board();
      return { b, live: b.matches.filter((m) => m.state === 'in').length, spark: Math.min(...b.matches.map((m) => m.spark.length)) };
    };
    await w.until(12);
    const before = app.memory();
    // Connected but not reading: a suspended laptop or a phone browser in the background.
    const stalled = Array.from({ length: 20 }, () => {
      const s = net.connect(port, '127.0.0.1');
      s.on('error', () => {}).pause();
      s.write('GET /api/stream HTTP/1.1\r\nHost: rehearsal\r\n\r\n');
      return s;
    });
    await w.until(56);
    const s = await full();
    const after = app.memory();
    stalled.forEach((x) => x.destroy());
    const raw = Buffer.from(JSON.stringify(s.b));
    const spark = Buffer.byteLength(JSON.stringify(s.b.matches.map((m) => m.spark)));
    const kb = (n: number) => Math.round(n / 1024);
    c.row('board payload with 27 live matches', 'info', `${s.live} live, ${s.spark}-point sparklines: ${kb(raw.length)} KB JSON (${kb(spark)} KB of it sparklines), ${kb(zlib.gzipSync(raw).length)} KB gzipped; largest pushed over SSE ${kb(v.maxBoardBytes)} KB`);
    const grew = before && after ? after.rssMb - before.rssMb : 0;
    c.row('viewers that stop reading do not eat memory', before && after ? grew < 75 : 'n/a', `20 stalled viewers for 44s: app went from ${before?.rssMb} to ${after?.rssMb} MB while one reading viewer was sent ${Math.round(v.bytes / 1e6)} MB`);
  });
}

// ---------------- VAR ----------------

async function varGroup(c: Ctx, port: number) {
  const w = new World('var');
  const a = w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.1', { phases: LONG });
  // a: goal, ruled out, then (7 minutes later on the app's clock) a real goal and another.
  a.overturn(a.goal({ sb: 4, sum: 6, scorer: 'Ruled Out' }), { sb: 9, sum: 10 });
  a.goal({ sb: 21, sum: 27, scorer: 'Real Goal' });
  a.goal({ sb: 32, sum: 34, side: 'away', scorer: 'Reply Goal' });
  // b: the ruled-out goal never got a play of its own; the real goal follows within 5 minutes.
  const ghost = b.goal({ sb: 4, sum: 1e6, scorer: 'Ghost Goal' });
  b.overturn(ghost, { sb: 9, sum: 10 });
  b.goal({ sb: 13, sum: 14, scorer: 'Quick Goal' });

  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (app, v) => {
    await w.until(18);
    app.skipClock(7 * 60_000);
    await w.until(38);
    const back = v.firstTime(a.id, 9, (x) => x.score === '0-0');
    c.row('goal ruled out: board goes back to 0-0', back != null && back <= 10 + LAT, back == null ? 'never' : `${f1(back - 9)}s after the scoreboard`);
    c.row('goal ruled out: VAR trigger', v.of(a.id, 'var').length === 1, `${v.of(a.id, 'var').length} trigger(s): ${v.of(a.id, 'var').map((x) => x.trigger.label).join('; ')}`);
    const again = [a, b].map((m) => v.of(m.id, 'goal').filter((x) => x.t > 9 && x.t < 13).length);
    c.row('ruling a goal out fires no new goal', again.every((n) => n === 0), `${again.join(' and ')} goal triggers between the decision and the next goal`);
    const ra = goalCheck(v, a);
    c.row('real goals after a ruled-out one (minutes later)', ra.ok, ra.detail);
    const rb = goalCheck(v, b);
    c.row('real goal soon after a ruled-out one', rb.ok, `${rb.detail}; labels: ${v.of(b.id, 'goal').map((x) => x.trigger.label).join(' / ')}`);
    c.row('final score after VAR', v.boards.at(-1)?.matches.get(a.id)?.score === '1-1' && v.boards.at(-1)?.matches.get(b.id)?.score === '1-0', `${v.boards.at(-1)?.matches.get(a.id)?.score} and ${v.boards.at(-1)?.matches.get(b.id)?.score}`);
  });
}

// ---------------- Feeds disagreeing ----------------

async function disagree(c: Ctx, port: number) {
  const w = new World('disagree');
  const m = () => w.addMatch('eng.2', { phases: LONG });
  const sb = m();
  const sum = m();
  const over = m();
  const glitch = m();
  sb.goal({ sb: 4, sum: 10 });
  sum.goal({ sum: 4, sb: 10 });
  over.overturn(over.goal({ t: 4 }), { sum: 9, sb: 14 });
  glitch.goal({ t: 4 });
  glitch.scoreboardGlitch = (t) => (t >= 9 && t < 11.5 ? [0, 0] : null);

  // Neither poll is a multiple of the other, so both orders of arrival occur.
  await withApp(port, c.mock, w, { LEAGUES: 'eng.2', POLL_SUMMARY_MS: '1700' }, async (_app, v) => {
    await w.until(19);
    const flips = (x: Match, from: number, to: number) => {
      const s = v.between(from, to).map((b) => b.matches.get(x.id)?.score);
      return s.filter((y, i) => i > 0 && y !== s[i - 1]).length;
    };
    goalRow(c, 'scoreboard 6s ahead: one trigger', v, [sb]);
    goalRow(c, 'summary 6s ahead: one trigger', v, [sum]);
    const n1 = flips(sb, 3, 14);
    const n2 = flips(sum, 3, 14);
    const up = [sb, sum].map((x) => v.firstTime(x.id, 4, (y) => y.score === '1-0') ?? 99);
    c.row('score shows the goal and does not flicker', n1 === 1 && n2 === 1 && up.every((t) => t <= 4 + LAT), `score changed ${n1} and ${n2} times for one goal each; first shown ${f1(up[0] - 4)}s and ${f1(up[1] - 4)}s after the first feed had it`);
    goalRow(c, 'feeds disagree about a ruled-out goal: no extra trigger', v, [over]);
    const end = v.boards.at(-1)?.matches.get(over.id)?.score;
    c.row('ruled-out goal is gone once both agree', end === '0-0', `final ${end}`);
    goalRow(c, 'scoreboard drops a goal for 2.5s, then restores it', v, [glitch]);
  });
}

// ---------------- Feed faults ----------------

async function http500(c: Ctx, port: number) {
  const w = new World('http500');
  const m = w.addMatch('eng.1', { phases: LONG });
  const m2 = w.addMatch('eng.1', { phases: LONG });
  m.goal({ t: 10 });
  const outage = w.addFault({ name: 'ESPN 500s', from: 6, to: 14, match: (r) => r.kind === 'scoreboard' || r.kind === 'summary', action: { type: 'status', status: 500 } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (app, v) => {
    await w.until(6.5);
    const health = await watchHealth(app, 14);
    await w.until(27);
    const kept = v.between(6, 14).every((b) => b.matches.get(m.id)?.state === 'in' && b.matches.get(m2.id)?.state === 'in') && v.at(m.id, 14)?.state === 'in';
    faultRow(c, 'last good board is kept', outage, kept && health.every((h) => h.ok), `/healthz answered ${health.filter((h) => h.ok).length}/${health.length} times`);
    faultRow(c, 'outage is reported', outage, flagged(health, /ESPN/), 'ESPN feed health during the outage');
    const n = w.requests.filter((r) => r.kind === 'scoreboard' && r.t >= 6 && r.t < 14).length;
    faultRow(c, 'requests back off', outage, n <= 5, `${n} scoreboard requests in 8s (8 without backoff)`);
    const g = goalCheck(v, m, 4 + 12);
    faultRow(c, 'goal scored during the outage fires once after it', outage, g.ok, g.detail);
  });
}

async function rateLimit(c: Ctx, port: number) {
  const w = new World('ratelimit');
  const m = w.addMatch('eng.1', { phases: LONG });
  m.goal({ t: 10 });
  m.goal({ t: 25, side: 'away' });
  const isSb = (r: { kind: string }) => r.kind === 'scoreboard';
  const secs = w.addFault({ name: '429 with Retry-After: 8', from: 5, to: 9, once: true, match: isSb, action: { type: 'status', status: 429, headers: { 'retry-after': '8' }, body: '{"message":"Too Many Requests"}' } });
  let until = 0;
  const date = w.addFault({
    name: '429 with a Retry-After date',
    from: 19,
    to: 23,
    once: true,
    match: isSb,
    action: {
      type: 'status',
      status: 429,
      headers: () => {
        const at = Math.ceil((w.appNow() + 8000) / 1000) * 1000;
        until = w.t + (at - w.appNow()) / 1000;
        return { 'retry-after': new Date(at).toUTCString() };
      },
    },
  });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(32);
    const reqs = w.requests.filter(isSb);
    const quiet = (from: number, to: number) => reqs.filter((r) => r.t > from + 0.05 && r.t < to - 0.05).length;
    const t1 = secs.hits[0] ?? 0;
    const next1 = reqs.find((r) => r.t > t1 + 0.05)?.t;
    faultRow(c, 'Retry-After in seconds is respected', secs, quiet(t1, t1 + 8) === 0, `asked to wait 8s, next request after ${next1 ? f1(next1 - t1) : '-'}s`);
    faultRow(c, 'polling resumes soon after it expires', secs, next1 != null && next1 <= t1 + 8 + 3.5, `${next1 ? f1(next1 - t1 - 8) : '-'}s late`);
    const t2 = date.hits[0] ?? 0;
    const next2 = reqs.find((r) => r.t > t2 + 0.05)?.t;
    faultRow(c, 'Retry-After as an HTTP date is respected', date, quiet(t2, until) === 0, `asked to wait ${f1(until - t2)}s, next request after ${next2 ? f1(next2 - t2) : '-'}s`);
    // Goals keep coming from the summary feed while the scoreboard waits.
    goalRow(c, 'goals while rate-limited fire once', v, [m], 8 + LAT);
  });
}

async function malformed(c: Ctx, port: number) {
  const w = new World('malformed');
  const a = w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: LONG });
  const a2 = w.addMatch('eng.1', { phases: { ...LONG, ko: 21 } });
  b.goal({ t: 7 });
  a.goal({ t: 8 });
  const isA = (r: { kind: string; league?: string }) => r.kind === 'scoreboard' && (r.league === 'eng.1' || r.league === 'all');
  const cut = w.addFault({ name: 'truncated JSON', from: 5, to: 11, match: (r) => isA(r) || r.eventId === a.id, action: { type: 'truncate' } });
  const html = w.addFault({ name: 'HTML error page with HTTP 200', from: 11, to: 14, match: isA, action: { type: 'body', body: '<html><body>Bad gateway</body></html>', contentType: 'text/html' } });
  // One half-filled event next to good ones.
  w.extraEvents = (l, t) => (l === 'eng.1' && t >= 18 && t < 25 ? [{ id: '999', date: '2026-12-29T19:30Z', name: 'TBD at TBD', status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } }, competitions: [{ id: '999' }] }] : []);
  const empty = w.addFault({ name: '{} with HTTP 200', from: 26, to: 28.5, match: isA, action: { type: 'body', body: '{}' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (app, v) => {
    await w.until(6.5);
    const health = await watchHealth(app, 14);
    await w.until(31);
    const kept = v.between(5, 14).every((x) => x.matches.get(a.id)?.state === 'in') && v.at(a.id, 14) != null;
    faultRow(c, 'malformed JSON: last good data is kept', cut, kept && health.every((h) => h.ok) && html.hits.length > 0, `${cut.hits.length} truncated and ${html.hits.length} HTML responses`);
    faultRow(c, 'malformed JSON: other league unaffected', cut, goalCheck(v, b).ok, goalCheck(v, b).detail);
    faultRow(c, 'malformed JSON: goal fires once after recovery', cut, goalCheck(v, a, 9).ok, goalCheck(v, a, 9).detail);
    faultRow(c, 'malformed JSON: problem is reported', cut, flagged(health, /ESPN/), flagged(health, /ESPN/) ? 'feed health shows an error' : '/healthz and the header showed every ESPN feed healthy for 7.5s of broken responses');
    const live = v.firstTime(a2.id, 21, (x) => x.state === 'in');
    c.row('one incomplete event does not block its league', live != null && live <= 21 + LAT, `a match that kicked off at 21.0s went live ${live == null ? 'never' : `at ${f1(live)}s`} (bad event listed 18-25s)`);
    const gone = v.between(26, 31).filter((x) => !x.matches.has(a.id)).length;
    faultRow(c, 'empty 200 response does not wipe live matches', empty, gone === 0, `live match missing from ${gone} of ${v.between(26, 31).length} boards`);
  });
}

async function hangScoreboard(c: Ctx, port: number) {
  const w = new World('hang-scoreboard');
  w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: LONG });
  const b2 = w.addMatch('eng.2', { phases: { ...LONG, ko: 9 } });
  b.goal({ t: 8 });
  const hang = w.addFault({ name: 'hanging eng.1 scoreboard', from: 5, to: 40, match: (r) => r.kind === 'scoreboard' && r.league === 'eng.1', action: { type: 'hang' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (_app, v) => {
    await w.until(40);
    const live = v.firstTime(b2.id, 9, (x) => x.state === 'in');
    faultRow(c, 'one scoreboard hangs: other league still updates', hang, live != null && live <= 9 + LAT, `eng.2 match kicked off at 9.0s, live on the board ${live == null ? 'never (watched until 40s)' : `at ${f1(live)}s`}`);
    faultRow(c, 'one scoreboard hangs: other league goals fire', hang, goalCheck(v, b).ok, goalCheck(v, b).detail);
  });
}

async function hangSummary(c: Ctx, port: number) {
  const w = new World('hang-summary');
  const x = w.addMatch('eng.1', { phases: LONG });
  const y = w.addMatch('eng.1', { phases: LONG });
  y.redCard(9, 'home');
  y.redCard(16, 'away');
  const hang = w.addFault({ name: 'hanging summary', from: 5, to: 40, match: (r) => r.kind === 'summary' && r.eventId === x.id, action: { type: 'hang' } });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
    await w.until(34);
    const reds = v.of(y.id, 'red_card').map((r) => r.t);
    faultRow(c, 'one summary hangs: other gamecasts still update', hang, reds.length === 2 && reds[0] <= 9 + LAT && reds[1] <= 16 + LAT, `red cards at 9.0 and 16.0s in the other match, triggers at ${reds.map(f1).join(', ') || 'none'}s`);
  });
}

async function oneLeagueDown(c: Ctx, port: number) {
  const w = new World('one-league-down');
  const bad = w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.2', { phases: { ...LONG, ko: 8 } });
  const x = w.addMatch('eng.2', { phases: LONG });
  // More live matches than the summary poller's concurrency, with the one under test at the back.
  for (let i = 0; i < 8; i++) w.addMatch('eng.2', { phases: LONG });
  const cc = w.addMatch('eng.2', { phases: LONG });
  cc.redCard(12, 'home');
  b.goal({ t: 14 });
  cc.volumeAt(9, 777_000);
  const err = { type: 'status', status: 500 } as const;
  const sb = w.addFault({ name: 'eng.1 scoreboard 500', from: 5, to: 99, match: (r) => r.kind === 'scoreboard' && r.league === 'eng.1', action: err });
  const sm = w.addFault({ name: 'one summary 500', from: 5, to: 99, match: (r) => r.kind === 'summary' && (r.eventId === x.id || r.eventId === bad.id), action: err });
  const gm = w.addFault({ name: 'one Polymarket series 500', from: 5, to: 99, match: (r) => r.kind === 'events' && r.series === '10188', action: err });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1,eng.2' }, async (_app, v) => {
    await w.until(34);
    const live = v.firstTime(b.id, 8, (m) => m.state === 'in');
    faultRow(c, 'one league 500s: others still go live', sb, live != null && live <= 8 + LAT, `eng.2 match kicked off at 8.0s, live on the board ${live == null ? 'never (watched until 34s)' : `at ${f1(live)}s`}`);
    const g = goalCheck(v, b);
    faultRow(c, 'one league 500s: goals in others fire', sb, g.ok, g.detail);
    const reds = v.of(cc.id, 'red_card').map((r) => r.t);
    faultRow(c, 'one summary 500s: other gamecasts still update', sm, reds.length === 1 && reds[0] <= 12 + LAT, `red card at 12.0s in another match, trigger at ${reds.map(f1).join(', ') || 'none (watched until 34s)'}`);
    const vol = v.firstTime(cc.id, 9, (m) => (m.volume ?? 0) >= 777_000);
    faultRow(c, 'one Polymarket series 500s: other markets update', gm, vol != null && vol <= 9 + LAT, `volume changed at 9.0s, on the board ${vol == null ? 'never (watched until 34s)' : `at ${f1(vol)}s`}`);
  });
}

// ---------------- Restart ----------------

async function restart(c: Ctx, port: number) {
  const w = new World('restart');
  const a = w.addMatch('eng.1', { phases: LONG });
  const b = w.addMatch('eng.1', { phases: LONG });
  a.goal({ t: 3 });
  a.goal({ t: 5, side: 'away' });
  a.redCard(6, 'home');
  b.goal({ sb: 5, sum: 7 });
  b.penaltyAwarded(6, 'away');
  const fresh = a.goal({ t: 21, scorer: 'After Restart' });
  await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (app, v) => {
    await w.until(9);
    c.row('before the restart: 3 goals, 3 triggers', v.of(a.id, 'goal').length + v.of(b.id, 'goal').length === 3, `${v.of(a.id, 'goal').length} + ${v.of(b.id, 'goal').length}`);
    const t0 = w.t;
    await app.stop('SIGTERM');
    const stopSec = w.t - t0;
    await app.start();
    const up = w.t;
    const v2 = new Viewer(app, a.id);
    await v2.connect();
    await w.until(19);
    const old = [...v2.triggers.values()].map((x) => x.trigger).filter((x) => x.kind !== 'late_close' && x.kind !== 'chance');
    c.row('restart: no old goals, cards or penalties re-fired', old.length === 0, `back up at ${f1(up)}s (stopping took ${f1(stopSec)}s); ${old.length ? old.map((x) => x.label).join('; ') : 'none by 19s'}`);
    const s = [a, b].map((m) => v2.boards.at(-1)?.matches.get(m.id)?.score);
    c.row('restart: scores and gamecast restored', s[0] === '1-1' && s[1] === '1-0' && (await app.match(a.id)).detail.timeline.filter((e) => e.kind === 'goal').length === 2, s.join(' and '));
    await w.until(26);
    const g = goalCheck(v2, a, LAT, [fresh]);
    c.row('restart: next goal fires once', g.ok, g.detail);
    v2.disconnect();
  });
}

// ---------------- Midnight ----------------

async function midnight(c: Ctx, port: number) {
  for (const [label, hourUtc] of [['00:00 UTC', 0], ['midnight US Eastern (05:00 UTC)', 5]] as const) {
    // Shift the app's clock so that the boundary falls about 11s from now.
    const target = new Date();
    target.setUTCHours(24 + hourUtc, 0, 0, 0);
    const w = new World(`midnight-${hourUtc}`, target.getTime() - Date.now() - 11_000);
    const phases = { ...LONG, ko: 0, ht: 60 };
    const m = w.addMatch('eng.1', { phases, startMinute: 30, kickoffMs: target.getTime() - 35 * 60_000 });
    // Same US Eastern day for the UTC case, so it is on the default scoreboard throughout.
    const next = hourUtc === 0 ? w.addMatch('eng.1', { phases: { ...LONG, ko: 15 }, kickoffMs: target.getTime() }) : null;
    m.goal({ t: 3 });
    m.goal({ t: 16, side: 'away' });
    await withApp(port, c.mock, w, { LEAGUES: 'eng.1' }, async (_app, v) => {
      const cross = (target.getTime() - w.appNow()) / 1000;
      await w.until(22);
      const after = v.between(cross, 22);
      const gone = after.filter((b) => b.matches.get(m.id)?.state !== 'in').length;
      const unlinked = after.filter((b) => !b.matches.get(m.id)?.gameId).length;
      const crossed = cross > 3.5 && cross < 15.5;
      c.row(`${label}: live match stays on the board and linked`, !crossed ? 'n/a' : gone === 0 && unlinked === 0 && after.length > 0, `crossed at ${f1(cross)}s; missing from ${gone} and unlinked in ${unlinked} of ${after.length} boards after it`);
      const g = goalCheck(v, m);
      c.row(`${label}: goals either side fire once`, g.ok, g.detail);
      if (next) {
        const live = v.firstTime(next.id, 15, (x) => x.state === 'in');
        c.row(`${label}: match kicking off after it goes live`, live != null && live <= 15 + LAT, live == null ? 'never' : `${f1(live - 15)}s after kick-off`);
      }
    });
  }
}

// Longest first, so that a busy port delays the short ones.
export const GROUPS: Group[] = [
  { name: 'matchday', port: 3204, run: matchday },
  { name: 'payload', run: payload },
  { name: 'midnight', run: midnight },
  { name: 'hang-scoreboard', run: hangScoreboard },
  { name: 'var', run: varGroup },
  { name: 'one-league-down', run: oneLeagueDown },
  { name: 'hang-summary', run: hangSummary },
  { name: 'rate-limit', run: rateLimit },
  { name: 'malformed', run: malformed },
  { name: 'http-500', run: http500 },
  { name: 'restart', run: restart },
  { name: 'disagree', run: disagree },
];
