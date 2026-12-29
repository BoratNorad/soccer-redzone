// Runs the built app (dist/server/index.js) as a child process and watches it the way a browser
// does, over /api/stream.
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BoardPayload, MatchDetail, MatchState, Trigger } from '../../shared/types';
import type { MockServer } from './mock';
import type { World } from './world';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../..');
const entry = path.join(repoRoot, 'dist/server/index.js');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class App {
  private child: ChildProcess | null = null;
  private readonly dir: string;
  readonly logFile: string;
  exited: { code: number | null; signal: string | null } | null = null;

  constructor(
    readonly port: number,
    private readonly mock: MockServer,
    readonly world: World,
    private readonly env: Record<string, string>,
    private readonly nodeArgs: string[] = [],
  ) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `rehearsal-${world.name}-`));
    this.logFile = path.join(this.dir, 'app.log');
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start() {
    this.exited = null;
    const log = fs.openSync(this.logFile, 'a');
    // A clean environment and an empty cwd: no .env, no proxy settings, no real hosts.
    this.child = spawn(process.execPath, [...this.nodeArgs, '--import', pathToFileURL(path.join(here, 'clock-shim.mjs')).href, entry], {
      cwd: this.dir,
      stdio: ['ignore', log, log, 'ipc'],
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        PORT: String(this.port),
        DATA_DIR: path.join(this.dir, 'data'),
        ADMIN_PASSWORD: 'rehearsal',
        POLL_SCOREBOARD_MS: '1000',
        POLL_SUMMARY_MS: '1300', // not in step with the scoreboard, as in production
        POLL_PRICES_MS: '1000',
        POLL_POLYMARKET_MS: '1000',
        REHEARSAL_CLOCK_OFFSET_MS: String(this.world.clockOffsetMs),
        ...this.mock.env(this.world),
        ...this.env,
      },
    });
    fs.closeSync(log);
    this.child.once('exit', (code, signal) => (this.exited = { code, signal }));
    for (let i = 0; i < 100; i++) {
      if (this.exited) throw new Error(`app exited at startup (${JSON.stringify(this.exited)}), see ${this.logFile}`);
      if ((await this.get('/healthz').then(() => true, () => false)) && !this.exited) return;
      await sleep(100);
    }
    throw new Error(`app did not become healthy, see ${this.logFile}`);
  }

  /** Wait until the board lists `n` matches, then start the world's clock. */
  async startWorld(n = this.world.matches.length) {
    for (let i = 0; i < 80 && (await this.board()).matches.length < n; i++) await sleep(100);
    this.world.start();
  }

  async stop(signal: NodeJS.Signals = 'SIGTERM') {
    const c = this.child;
    if (!c || this.exited) return;
    const done = new Promise<void>((r) => c.once('exit', () => r()));
    c.kill(signal);
    const t = setTimeout(() => c.kill('SIGKILL'), 6000);
    await done;
    clearTimeout(t);
  }

  /** Move the app's wall clock (and the world's idea of it) forward. */
  skipClock(ms: number) {
    this.world.clockOffsetMs += ms;
    this.child?.send({ clockAddMs: ms });
  }

  async get<T>(url: string): Promise<T> {
    const res = await fetch(this.base + url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  board() {
    return this.get<BoardPayload>('/api/board');
  }
  match(id: string) {
    return this.get<{ detail: MatchDetail }>(`/api/match/${id}`);
  }

  /** Current and peak resident memory in MB (Linux only). */
  memory(): { rssMb: number; peakMb: number } | null {
    try {
      const s = fs.readFileSync(`/proc/${this.child?.pid}/status`, 'utf8');
      const mb = (k: string) => Math.round(Number(s.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1]) / 1024);
      return { rssMb: mb('VmRSS'), peakMb: mb('VmHWM') };
    } catch {
      return null;
    }
  }
  logs() {
    return fs.readFileSync(this.logFile, 'utf8');
  }
  cleanup() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Incremental text/event-stream parser. */
export class SseParser {
  private buf = '';
  constructor(private readonly on: (event: string, data: string) => void) {}
  push(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) this.on(event, data.join('\n'));
    }
  }
}

export interface Snap {
  t: number;
  matches: Map<string, { state: MatchState; score: string; clock: string; minute: number; gameId: string | null; volume: number | null }>;
}
export interface SeenTrigger {
  t: number; // when this client first saw it, in world time
  live: boolean; // pushed as it happened, rather than replayed on connect
  trigger: Trigger; // latest version (labels may be updated)
}

export class Viewer {
  readonly boards: Snap[] = [];
  readonly triggers = new Map<string, SeenTrigger>();
  /** Trigger ids in each on-connect replay. */
  readonly replays: string[][] = [];
  hellos = 0;
  bytes = 0;
  lastBoardBytes = 0;
  maxBoardBytes = 0;
  private req: http.ClientRequest | null = null;

  constructor(
    private readonly app: App,
    private readonly match?: string,
  ) {}

  connect() {
    const parser = new SseParser((event, data) => {
      if (event === 'hello') this.hellos++;
      else if (event === 'board') this.onBoard(data);
      else if (event === 'triggers') {
        const list = JSON.parse(data) as Trigger[];
        this.replays.push(list.map((x) => x.id));
        for (const x of list) this.onTrigger(x, false);
      } else if (event === 'trigger') this.onTrigger(JSON.parse(data) as Trigger, true);
    });
    return new Promise<void>((ok, fail) => {
      this.req = http.get(`${this.app.base}/api/stream${this.match ? `?match=${this.match}` : ''}`, (res) => {
        res.setEncoding('utf8');
        res.on('data', (s: string) => {
          this.bytes += Buffer.byteLength(s);
          parser.push(s);
        });
        res.on('error', () => {}); // the app going away is part of some scenarios
        ok();
      });
      this.req.on('error', (e) => fail(e));
    });
  }

  /** Drop the TCP connection without a goodbye, like a phone losing signal. */
  disconnect() {
    this.req?.destroy();
    this.req = null;
  }

  private onBoard(data: string) {
    this.lastBoardBytes = Buffer.byteLength(data);
    this.maxBoardBytes = Math.max(this.maxBoardBytes, this.lastBoardBytes);
    const b = JSON.parse(data) as BoardPayload;
    this.boards.push({
      t: this.app.world.t,
      matches: new Map(
        b.matches.map((m) => [m.id, { state: m.state, score: `${m.home.score}-${m.away.score}`, clock: m.clock, minute: m.minute, gameId: m.market?.gameId ?? null, volume: m.market?.volume24h ?? null }]),
      ),
    });
  }
  private onTrigger(trigger: Trigger, live: boolean) {
    const seen = this.triggers.get(trigger.id);
    if (seen) seen.trigger = trigger;
    else this.triggers.set(trigger.id, { t: this.app.world.t, live, trigger });
  }

  of(matchId: string, kind: Trigger['kind']): SeenTrigger[] {
    return [...this.triggers.values()].filter((x) => x.trigger.matchId === matchId && x.trigger.kind === kind);
  }
  /** Board state of a match at world time t (the last snapshot before it). */
  at(matchId: string, t: number) {
    return this.boards.filter((b) => b.t <= t).at(-1)?.matches.get(matchId);
  }
  between(from: number, to: number) {
    return this.boards.filter((b) => b.t >= from && b.t <= to);
  }
  /** First time after `from` at which the match satisfies `ok`, or null. */
  firstTime(matchId: string, from: number, ok: (m: NonNullable<ReturnType<Viewer['at']>>) => boolean): number | null {
    const b = this.boards.find((x) => x.t >= from && x.matches.has(matchId) && ok(x.matches.get(matchId)!));
    return b ? b.t : null;
  }
}
