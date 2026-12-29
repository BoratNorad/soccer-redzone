// A scripted match day. Each match has two views, the ESPN scoreboard and the ESPN summary, which
// can learn about the same event at different times. All times are seconds since World.start() on
// the app's clock, which runs RATE times faster than real time (see clock-shim.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;
export const espnFx: Json = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/espn.json'), 'utf8'));
export const polyFx: Json = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/polymarket.json'), 'utf8'));
const recordedNight: Json = JSON.parse(fs.readFileSync(path.join(here, '../../fixtures/sim/europa-league-night.json'), 'utf8'));

/** How much faster than real time the rehearsal runs. */
export const RATE = Number(process.argv.find((a) => a.startsWith('--rate='))?.slice(7)) || 10;

export type View = 'sb' | 'sum';
export type Side = 'home' | 'away';
export interface Team {
  id: string;
  abbreviation: string;
  displayName: string;
  shortDisplayName: string;
  [k: string]: unknown;
}

/**
 * The match clock: stretches of play that start at a given minute and then run at normal speed.
 * A half can have several stretches; the jumps between them stand in for the minutes left out.
 */
export interface Phases {
  first: [from: number, minute: number][]; // first[0][0] is kick-off
  ht?: number; // default: never
  second?: [from: number, minute: number][];
  ft?: number; // default: never
}

export interface Goal {
  id: string;
  side: Side;
  type: string;
  scorer: string;
  sb: number; // when each view first shows it
  sum: number;
  overturned?: { sb: number; sum: number };
}

export interface Play {
  id: string;
  type: string; // '' = a commentary line with no play attached
  text: string;
  pairText?: string; // second commentary line sharing the play id, as ESPN does for fouls
  side?: Side;
  who?: string;
  key: boolean;
  t: number; // when the summary shows it
  clock?: string;
  goal?: Goal;
}

export interface Price {
  home: number;
  draw: number;
  away: number;
}

export interface MatchOptions {
  phases: Phases;
  kickoffMs?: number; // app-clock kickoff time; default: now, to the minute
  volume?: number;
  price?: Price;
}

let recordedIdx = 0;

export class Match {
  readonly goals: Goal[] = [];
  readonly plays: Play[] = [];
  private readonly prices: { t: number; p: Price }[];
  private readonly volumes: { t: number; v: number }[];
  /** Overrides the scoreboard score while it returns a value (an ESPN glitch). */
  scoreboardGlitch: ((t: number) => [number, number] | null) | null = null;
  /** Amplitude of a small constant price movement, below the swing threshold. */
  wobble = 0;
  readonly phases: Phases;
  readonly kickoffMs: number;
  private nextId = 1;

  constructor(
    readonly world: World,
    readonly id: string,
    readonly league: string,
    readonly seasonSlug: string,
    readonly home: Team,
    readonly away: Team,
    o: MatchOptions,
  ) {
    this.phases = o.phases;
    this.kickoffMs = Math.floor((o.kickoffMs ?? world.appNow()) / 60_000) * 60_000;
    this.prices = [{ t: -1e9, p: o.price ?? { home: 0.45, draw: 0.28, away: 0.27 } }];
    this.volumes = [{ t: -1e9, v: o.volume ?? 10_000 }];
    this.addRecordedPlays();
  }

  get gameId() {
    return `g9${this.id}`; // the hub's key for Gamma gameId 9<espn id>
  }
  get title() {
    return `${this.home.shortDisplayName} v ${this.away.shortDisplayName}`;
  }

  // ---- script ----

  goal(o: { t?: number; sb?: number; sum?: number; side?: Side; type?: string; scorer?: string }): Goal {
    const g: Goal = {
      id: this.playId(),
      side: o.side ?? 'home',
      type: o.type ?? 'goal',
      scorer: o.scorer ?? `Scorer ${this.goals.length + 1}`,
      sb: o.sb ?? o.t ?? 0,
      sum: o.sum ?? o.t ?? 0,
    };
    this.goals.push(g);
    this.plays.push({ id: g.id, type: g.type, text: '', side: g.side, who: g.scorer, key: true, t: g.sum, goal: g });
    return g;
  }

  /** VAR rules the goal out: the score goes back down and a "No Goal" decision is posted. */
  overturn(g: Goal, o: { t?: number; sb?: number; sum?: number }) {
    g.overturned = { sb: o.sb ?? o.t ?? 0, sum: o.sum ?? o.t ?? 0 };
    this.play({ t: g.overturned.sum, type: 'var---referee-decision-cancelled', text: `VAR Decision: No Goal ${this.home.shortDisplayName}-${this.away.shortDisplayName}.`, side: g.side, who: g.scorer });
  }

  play(p: Omit<Play, 'id' | 'key'> & { key?: boolean }) {
    this.plays.push({ key: false, ...p, id: this.playId() });
  }

  penaltyAwarded(t: number, side: Side) {
    const [by, to] = side === 'home' ? [this.away, this.home] : [this.home, this.away];
    this.play({
      t,
      type: 'foul',
      side: side === 'home' ? 'away' : 'home',
      who: 'Clumsy Defender',
      text: `Penalty conceded by Clumsy Defender (${by.shortDisplayName}) after a foul in the penalty area.`,
      pairText: `Penalty ${to.shortDisplayName}. Quick Winger draws a foul in the penalty area.`,
    });
  }

  redCard(t: number, side: Side, secondYellow = false) {
    const team = this[side].shortDisplayName;
    this.play({ t, type: 'red-card', side, who: 'Hot Head', key: true, text: secondYellow ? `Second yellow card to Hot Head (${team}) for a bad foul.` : `Hot Head (${team}) is shown the red card.` });
  }

  priceAt(t: number, p: Price) {
    this.prices.push({ t, p });
  }
  volumeAt(t: number, v: number) {
    this.volumes.push({ t, v });
  }

  // ---- views ----

  price(t: number): Price {
    const p = this.prices.filter((x) => x.t <= t).at(-1)!.p;
    if (!this.wobble) return p;
    const d = Math.round(Math.sin(t + (Number(this.id) % 97)) * this.wobble * 1000) / 1000;
    return { home: p.home + d, draw: p.draw, away: p.away - d };
  }
  volume(t: number): number {
    return this.volumes.filter((x) => x.t <= t).at(-1)!.v;
  }

  score(view: View, t: number): [number, number] {
    if (view === 'sb') {
      const glitch = this.scoreboardGlitch?.(t);
      if (glitch) return glitch;
    }
    const on = this.goals.filter((g) => g[view] <= t && !(g.overturned && g.overturned[view] <= t));
    return [on.filter((g) => g.side === 'home').length, on.filter((g) => g.side === 'away').length];
  }

  /** Match clock at world time t. */
  clock(t: number): { phase: 'pre' | '1h' | 'ht' | '2h' | 'ft'; minute: number; sec: number; display: string } {
    const { first, ht = Infinity, second = [], ft = Infinity } = this.phases;
    const run = (half: '1h' | '2h', stretches: [number, number][], end: number) => {
      const [from, minute] = stretches.filter(([f]) => f <= t).at(-1)!;
      const sec = minute * 60 + (t - from);
      const m = Math.floor(sec / 60) + 1;
      return { phase: half, minute: m, sec, display: m > end ? `${end}'+${m - end}'` : `${m}'` };
    };
    if (t >= ft) return { phase: 'ft', minute: 90, sec: 5400, display: "90'+4'" };
    if (second.length && t >= second[0][0]) return run('2h', second, 90);
    if (t >= ht) return { phase: 'ht', minute: 45, sec: 2700, display: "45'+2'" };
    if (t >= first[0][0]) return run('1h', first, 45);
    return { phase: 'pre', minute: 0, sec: 0, display: "0'" };
  }

  private playId() {
    return `${this.id.slice(-6)}${String(this.nextId++).padStart(3, '0')}`;
  }

  /** Routine commentary from the recorded Europa League night, so payloads carry real text. */
  private addRecordedPlays() {
    const src = recordedNight.matches[recordedIdx++ % recordedNight.matches.length];
    const routine = new Set(['foul', 'offside', 'corner-awarded', 'shot-off-target', 'shot-blocked', 'shot-on-target', 'substitution', 'yellow-card']);
    const { first, ht, second = [], ft } = this.phases;
    const halves: [1 | 2, [number, number][], number | undefined][] = [[1, first, ht], [2, second, ft]];
    for (const [half, stretches, end] of halves) {
      let playHalf: 1 | 2 = 1;
      const plays = src.plays.filter((p: Json) => {
        if (p.type === 'start-2nd-half') playHalf = 2;
        return playHalf === half && routine.has(p.type) && !/penalty|VAR\b|second yellow/i.test(p.text);
      });
      stretches.forEach(([from, minute], i) => {
        const until = stretches[i + 1]?.[0] ?? end ?? from + 900;
        // Everything up to the jump appears at once; the rest as the clock reaches it.
        const prevMax = i ? stretches[i - 1][1] + (from - stretches[i - 1][0]) / 60 : 0;
        for (const p of plays) {
          const m = Number(p.clock.match(/\d+/)?.[0] ?? 0);
          const t = m <= minute ? from : from + (m - minute) * 60;
          if (m > prevMax && t < until) this.play({ t, type: p.type, text: p.text, who: p.scorer, key: !!p.key, clock: p.clock });
        }
      });
    }
    this.play({ t: first[0][0], type: 'kickoff', text: '', key: true, clock: '' });
    if (ht != null) this.play({ t: ht, type: 'halftime', text: 'First Half ends.', key: true, clock: "45'+2'" });
    if (second.length) this.play({ t: second[0][0], type: 'start-2nd-half', text: 'Second Half begins.', key: true, clock: "45'" });
    if (ft != null) this.play({ t: ft, type: 'end-regular-time', text: 'Second Half ends.', key: true, clock: "90'+4'" });
  }
}

// ---- Faults ----

export interface MockRequest {
  kind: 'scoreboard' | 'summary' | 'sports' | 'events' | 'midpoints' | 'other';
  league?: string; // ESPN league slug, or 'all'
  eventId?: string;
  series?: string;
  dates?: string;
}

export interface Fault {
  name: string;
  from: number;
  to: number;
  match: (r: MockRequest) => boolean;
  action:
    | { type: 'status'; status: number; headers?: Record<string, string> | (() => Record<string, string>); body?: string }
    | { type: 'body'; body: string; contentType?: string } // HTTP 200 with a broken body
    | { type: 'truncate' } // the real body, cut in half
    | { type: 'hang' }; // accept the request, never answer
  once?: boolean;
  hits: number[]; // world times at which it was applied
}

export interface LoggedRequest extends MockRequest {
  t: number;
  url: string;
  status: number; // 0 = hung
}

export class World {
  readonly matches: Match[] = [];
  readonly faults: Fault[] = [];
  readonly requests: LoggedRequest[] = [];
  /** Extra raw events appended to a league's scoreboard. */
  extraEvents: ((league: string, t: number) => Json[]) | null = null;
  /** Realistic payload sizes (about 450 KB per summary, 770 KB per Polymarket game). */
  heavy = false;
  private startedAt: number | null = null;
  private readonly realEpoch = Date.now();

  constructor(
    readonly name: string,
    /** What the app's clock says now. */
    private readonly appEpoch = Date.now(),
  ) {}

  /** For clock-shim.mjs. */
  get clockEnv() {
    return `${this.realEpoch},${this.appEpoch},${RATE}`;
  }

  start() {
    this.startedAt = performance.now();
  }
  get t(): number {
    return this.startedAt == null ? 0 : ((performance.now() - this.startedAt) / 1000) * RATE;
  }
  appNow() {
    return this.appEpoch + (Date.now() - this.realEpoch) * RATE;
  }
  async until(t: number) {
    const ms = ((t - this.t) * 1000) / RATE;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  /** Add the next unused real fixture of a league. */
  addMatch(league: string, o: MatchOptions): Match {
    const used = new Set(this.matches.map((m) => m.id));
    const f = espnFx.fixtures.find((x: Json) => x.league === league && !used.has(x.id));
    if (!f) throw new Error(`no fixture left for ${league}`);
    const m = new Match(this, f.id, league, f.seasonSlug, f.home, f.away, o);
    this.matches.push(m);
    return m;
  }

  addFault(f: Omit<Fault, 'hits'>): Fault {
    const x = { ...f, hits: [] };
    this.faults.push(x);
    return x;
  }

  faultFor(r: MockRequest): Fault | undefined {
    const t = this.t;
    return this.faults.find((f) => t >= f.from && t < f.to && !(f.once && f.hits.length) && f.match(r));
  }
}

/** ESPN buckets fixtures by US Eastern day, not UTC (checked on 2026-12-06: 05:00Z to 02:07Z next day). */
const etFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const espnDay = (ms: number) => etFmt.format(ms).replace(/-/g, '');
