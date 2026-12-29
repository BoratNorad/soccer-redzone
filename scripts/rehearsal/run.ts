// Match-day rehearsal: runs the built app against a mock ESPN + Polymarket.
//
//   npx tsx scripts/rehearsal/run.ts [--no-build] [--only=var,restart] [--rate=10]
//
// Uses ports 3204 (app, 27-match scenario), 3205 (mock) and whichever of 3206-3215 are free (one
// app per other group; groups wait for a port when there are too few).
// The app runs at its production poll intervals on a clock --rate times faster than real time; times
// in the output are on that clock. --rate=1 is a real-time run (about 10 minutes).
// Exits 1 if any check fails. Set REHEARSAL_KEEP_LOGS=1 to keep every app log.
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { repoRoot } from './app';
import { MockServer } from './mock';
import { GROUPS, Row } from './scenarios';
import { RATE } from './world';

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const unknown = only?.filter((n) => !GROUPS.some((g) => g.name === n)) ?? [];
if (unknown.length) {
  console.error(`unknown group: ${unknown.join(', ')} (have ${GROUPS.map((g) => g.name).join(', ')})`);
  process.exit(2);
}

if (!args.includes('--no-build')) {
  console.log('building...');
  execFileSync('npm', ['run', 'build'], { cwd: path.resolve(repoRoot), stdio: ['ignore', 'ignore', 'inherit'] });
}

/** True if nothing listens on the port, on any interface. */
const isFree = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = net.createServer();
    s.once('error', () => ok(false));
    s.listen(port, () => s.close(() => ok(true)));
  });
const held = new Set<number>();
async function takePort(fixed?: number): Promise<number> {
  for (;;) {
    for (const p of fixed ? [fixed] : Array.from({ length: 10 }, (_, i) => 3206 + i)) {
      if (held.has(p)) continue;
      held.add(p); // reserve before the async probe
      if (await isFree(p)) return p;
      held.delete(p);
    }
    if (fixed) throw new Error(`port ${fixed} is in use by another process`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const mock = new MockServer(3205);
await mock.listen();
const started = Date.now();
const groups = GROUPS.filter((g) => !only || only.includes(g.name));
console.log(`running ${groups.length} scenario groups at ${RATE}x...`);

const results = await Promise.all(
  groups.map(async (g) => {
    const rows: Row[] = [];
    const row = (check: string, ok: boolean | Row['verdict'], detail = '') => rows.push({ group: g.name, check, verdict: ok === true ? 'pass' : ok === false ? 'fail' : ok, detail });
    let port: number | undefined;
    try {
      port = await takePort(g.port);
      await g.run({ mock, row }, port);
    } catch (e) {
      row('scenario ran to the end', false, (e as Error).stack?.split('\n').slice(0, 3).join(' ') ?? String(e));
    } finally {
      if (port) held.delete(port);
    }
    return rows;
  }),
);
await mock.close();

const TAG: Record<Row['verdict'], string> = { pass: 'PASS', fail: 'FAIL', 'n/a': 'N/A ', info: 'INFO' };
const all = results.flat();
for (const rows of results) {
  if (!rows.length) continue;
  console.log(`\n${rows[0].group}`);
  for (const r of rows) console.log(`  ${TAG[r.verdict]}  ${r.check}${r.detail ? `\n          ${r.detail}` : ''}`);
}
const n = (v: Row['verdict']) => all.filter((r) => r.verdict === v).length;
console.log(`\n${n('pass')} passed, ${n('fail')} failed, ${n('n/a')} not exercised, in ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(n('fail') ? 1 : 0);
