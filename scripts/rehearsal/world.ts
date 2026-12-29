// A scripted match day. Each match has two views, the ESPN scoreboard and the ESPN summary, which
// can learn about the same event at different times. All times are seconds since World.start().
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;
export const espnFx: Json = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/espn.json'), 'utf8'));
export const polyFx: Json = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/polymarket.json'), 'utf8'));
const recordedNight: Json = JSON.parse(fs.readFileSync(path.join(here, '../../fixtures/sim/europa-league-night.json'), 'utf8'));

export type View = 'sb' | 'sum';
export type Side = 'home' | 'away';
export interface Team {
  id: string;
  abbreviation: string;
  displayName: string;
  shortDisplayName: string;
  [k: string]: unknown;
}

/** Kick-off, half-time, second-half start and full-time, in seconds since the world started. */
export interface Phases {
  ko: number;
  ht: number;
  sh: number;
  ft: number;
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
  startMinute?: number; // match minute at phases.ko (default 0)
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
  private readonly startMinute: number;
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
    this.startMinute = o.startMinute ?? 0;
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
  clock(t: number): { phase: 'pre' | '1h' | 'ht' | '2h' | 'ft'; minute: number; sec: number } {
    const { ko, ht, sh, ft } = this.phases;
    if (t < ko) return { phase: 'pre', minute: 0, sec: 0 };
    if (t < ht) {
      const sec = this.startMinute * 60 + ((t - ko) / (ht - ko)) * (45 - this.startMinute) * 60;
      return { phase: '1h', minute: Math.min(45, Math.floor(sec / 60) + 1), sec };
    }
    if (t < sh) return { phase: 'ht', minute: 45, sec: 2700 };
    if (t < ft) {
      const sec = 2700 + ((t - sh) / (ft - sh)) * 2700;
      return { phase: '2h', minute: Math.min(90, Math.floor(sec / 60) + 1), sec };
    }
    return { phase: 'ft', minute: 90, sec: 5400 };
  }

  /** World time at which the match clock shows `minute` (inverse of clock()). */
  timeOf(minute: number, half: 1 | 2): number {
    const { ko, ht, sh, ft } = this.phases;
    if (half === 1) return ko + (Math.max(0, minute - this.startMinute) / (45 - this.startMinute)) * (ht - ko);
    return sh + (Math.max(0, minute - 45) / 45) * (ft - sh);
  }

  private playId() {
    return `${this.id.slice(-6)}${String(this.nextId++).padStart(3, '0')}`;
  }

  /** Routine commentary from the recorded Europa League night, so payloads carry real text. */
  private addRecordedPlays() {
    const src = recordedNight.matches[recordedIdx++ % recordedNight.matches.length];
    const routine = new Set(['foul', 'offside', 'corner-awarded', 'shot-off-target', 'shot-blocked', 'shot-on-target', 'substitution', 'yellow-card']);
    let half: 1 | 2 = 1;
    for (const p of src.plays) {
      if (p.type === 'start-2nd-half') half = 2;
      if (!routine.has(p.type) || /penalty|VAR\b|second yellow/i.test(p.text)) continue;
      const m = Number(p.clock.match(/\d+/)?.[0] ?? 0);
      if (half === 1 && m < this.startMinute) continue;
      this.play({ t: Math.min(this.timeOf(m, half), (half === 1 ? this.phases.ht : this.phases.ft) - 0.05), type: p.type, text: p.text, who: p.scorer, key: !!p.key, clock: p.clock });
    }
    const { ko, ht, sh, ft } = this.phases;
    this.play({ t: ko, type: 'kickoff', text: '', key: true, clock: '' });
    this.play({ t: ht, type: 'halftime', text: 'First Half ends.', key: true, clock: "45'+2'" });
    this.play({ t: sh, type: 'start-2nd-half', text: 'Second Half begins.', key: true, clock: "45'" });
    this.play({ t: ft, type: 'end-regular-time', text: 'Second Half ends.', key: true, clock: "90'+4'" });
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

  constructor(
    readonly name: string,
    /** How far the app's clock runs ahead of real time (see clock-shim.mjs). */
    public clockOffsetMs = 0,
  ) {}

  start() {
    this.startedAt = performance.now();
  }
  get t(): number {
    return this.startedAt == null ? 0 : (performance.now() - this.startedAt) / 1000;
  }
  appNow() {
    return Date.now() + this.clockOffsetMs;
  }
  async until(t: number) {
    const ms = (t - this.t) * 1000;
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
