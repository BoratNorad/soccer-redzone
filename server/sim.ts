// Simulation mode (?sim=1): replays recorded ESPN plays through a separate Hub on a
// compressed clock, so the board, gamecast and RedZone can be tested with no live games.
import fs from 'node:fs';
import path from 'node:path';
import type { Lineup, MatchCore, Probs, StatRow } from '../shared/types';
import type { Hub } from './hub';
import { RawPlay, buildCommentary, buildStats, buildTimeline, timelineKind } from './plays';
import type { PolyGame } from './sources/polymarket';

export interface SimTeam {
  id: string;
  name: string;
  short: string;
  abbr: string;
  logo?: string;
}

export interface SimPlay {
  id: string;
  type: string;
  text: string;
  clock: string;
  sec: number;
  period?: number;
  teamId?: string;
  teamName?: string;
  key: boolean;
  scorer?: string;
}

export interface SimMatch {
  id: string;
  league: string;
  leagueName: string;
  home: SimTeam;
  away: SimTeam;
  offsetSec: number; // kickoff, in match-seconds after the sim starts
  delaySec: number; // pretend stream delay, to exercise RedZone's cut timing
  volume24h: number;
  prematch: Probs;
  plays: SimPlay[];
  finalStats: StatRow[];
  lineups: Lineup[];
}

export interface SimFixture {
  name: string;
  recordedAt: string;
  matches: SimMatch[];
}

const PERIOD_BASE: Record<number, number> = { 1: 0, 2: 2700, 3: 5400, 4: 6300 };
const SCORING = new Set(['goal', 'own_goal', 'penalty_goal']);

interface Prepared {
  m: SimMatch;
  plays: (RawPlay & { t: number; score: [number, number] })[];
  endT: number;
}

/** Elapsed match-seconds for each play (monotonic across periods) and the running score. */
export function prepare(m: SimMatch): Prepared {
  let lastT = 0;
  let periodStart = 0; // elapsed seconds when the current period began
  let curPeriod = 1;
  let score: [number, number] = [0, 0];
  const plays = m.plays.map((p, i) => {
    let period = p.period ?? curPeriod;
    if (p.type === 'start-2nd-half') period = 2;
    if (period !== curPeriod) {
      curPeriod = period;
      periodStart = lastT;
    }
    const t = Math.max(lastT, periodStart + Math.max(0, p.sec - (PERIOD_BASE[period] ?? 0)));
    lastT = t;
    const kind = timelineKind({ ...p, seq: i, sec: p.sec } as RawPlay);
    if (kind && (SCORING.has(kind) || kind === 'period' || kind === 'var')) {
      // Commentary carries the score after the event: "Goal! Ipswich Town 0, Newcastle United 3."
      const m2 = p.text.match(/([A-Za-zÀ-ÿ'’.\- ]+?) (\d+), ([A-Za-zÀ-ÿ'’.\- ]+?) (\d+)/);
      if (m2) score = [Number(m2[2]), Number(m2[4])];
    }
    return { ...p, seq: i, period, t, score: [...score] as [number, number] };
  });
  return { m, plays, endT: lastT + 30 };
}

function clockFor(period: number, sec: number): { clock: string; minute: number } {
  const minute = Math.floor(sec / 60) + 1;
  const cap = period === 1 ? 45 : period === 2 ? 90 : period === 3 ? 105 : 120;
  if (minute > cap) return { clock: `${cap}'+${minute - cap}'`, minute };
  return { clock: `${minute}'`, minute };
}

function poisson(lambda: number, k: number): number {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}

/** 1X2 probabilities from current score, minute, red cards and a pending penalty. */
export function modelProbs(pre: Probs, minute: number, score: [number, number], reds: [number, number], penaltyFor: 0 | 1 | null): Probs {
  const rem = Math.max(0, 94 - minute) / 90;
  let lh = (0.55 + 1.6 * pre.home) * rem;
  let la = (0.45 + 1.6 * pre.away) * rem;
  lh *= Math.pow(0.65, reds[0]) * Math.pow(1.25, reds[1]);
  la *= Math.pow(0.65, reds[1]) * Math.pow(1.25, reds[0]);
  const outcome = (base: [number, number]) => {
    let h = 0, d = 0, a = 0;
    for (let i = 0; i <= 8; i++) {
      for (let j = 0; j <= 8; j++) {
        const p = poisson(lh, i) * poisson(la, j);
        const diff = base[0] + i - (base[1] + j);
        if (diff > 0) h += p;
        else if (diff < 0) a += p;
        else d += p;
      }
    }
    const s = h + d + a;
    return { home: h / s, draw: d / s, away: a / s };
  };
  const now = outcome(score);
  if (penaltyFor == null) return now;
  const scored: [number, number] = penaltyFor === 0 ? [score[0] + 1, score[1]] : [score[0], score[1] + 1];
  const ifGoal = outcome(scored);
  const pg = 0.76;
  return { home: pg * ifGoal.home + (1 - pg) * now.home, draw: pg * ifGoal.draw + (1 - pg) * now.draw, away: pg * ifGoal.away + (1 - pg) * now.away };
}

export function loadFixtures(dir: string): SimFixture[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as SimFixture);
}

export class SimDriver {
  private timer: NodeJS.Timeout | null = null;
  private t0 = 0;
  private prepared: Prepared[];
  private lastRevealed = new Map<string, number>();
  private noise = new Map<string, number>();
  private doneAt: number | null = null;

  constructor(
    private readonly hub: Hub,
    fixture: SimFixture,
    readonly speed: number,
  ) {
    this.prepared = fixture.matches.map(prepare);
  }

  delayFor(id: string): number | undefined {
    return this.prepared.find((p) => p.m.id === id)?.m.delaySec;
  }

  get running() {
    return this.timer != null;
  }

  start() {
    if (this.timer) return;
    this.restart();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private restart() {
    // Start ~5 match-minutes before the first kickoff so the board shows "upcoming" first.
    this.t0 = Date.now() + (300 / this.speed) * 1000;
    this.lastRevealed.clear();
    this.noise.clear();
    this.doneAt = null;
    this.hub.reset();
    const games: PolyGame[] = this.prepared.map(({ m }) => ({
      gameId: `g-${m.id}`,
      sportCode: 'sim',
      slug: `sim-${m.id}`,
      title: `${m.home.name} vs. ${m.away.name}`,
      kickoff: this.kickoffMs(m),
      homeNames: [m.home.name],
      awayNames: [m.away.name],
      volume24h: m.volume24h,
      probs: m.prematch,
      tokens: {},
      url: '#sim',
      ended: false,
    }));
    this.tick();
    this.hub.setGames('sim', games);
  }

  private kickoffMs(m: SimMatch) {
    return this.t0 + (m.offsetSec / this.speed) * 1000;
  }

  tick(now = Date.now()) {
    const simSec = ((now - this.t0) / 1000) * this.speed;
    const byLeague = new Map<string, MatchCore[]>();
    const summaries: (() => void)[] = [];
    let allDone = true;

    for (const prep of this.prepared) {
      const { m, plays, endT } = prep;
      const e = simSec - m.offsetSec;
      const revealed = e < 0 ? [] : plays.filter((p) => p.t <= e);
      const last = revealed[revealed.length - 1];
      const state: MatchCore['state'] = e < 0 ? 'pre' : e > endT ? 'post' : 'in';
      if (state !== 'post') allDone = false;
      const score: [number, number] = last ? last.score : [0, 0];

      let clock = '';
      let minute = 0;
      let period = last?.period ?? 1;
      if (state === 'in' && last) {
        const periodBase = PERIOD_BASE[period] ?? 0;
        const sec = Math.max(0, (last.sec ?? periodBase) + (e - last.t));
        ({ clock, minute } = clockFor(period, sec));
        const lastPeriodEvent = [...revealed].reverse().find((p) => timelineKind(p) === 'period');
        if (lastPeriodEvent?.type === 'halftime') ({ clock, minute } = { clock: 'HT', minute: 45 });
      } else if (state === 'in') {
        ({ clock, minute } = clockFor(1, e));
      } else if (state === 'post') {
        clock = 'FT';
        minute = 90;
        period = 2;
      }

      const core: MatchCore = {
        id: m.id,
        league: m.league,
        leagueName: m.leagueName,
        kickoff: new Date(this.kickoffMs(m)).toISOString(),
        state,
        clock,
        minute,
        period,
        statusDetail: state === 'pre' ? 'Scheduled' : clock,
        home: { ...m.home, score: score[0] },
        away: { ...m.away, score: score[1] },
      };
      if (!byLeague.has(m.league)) byLeague.set(m.league, []);
      byLeague.get(m.league)!.push(core);

      if (state === 'pre') continue;
      const count = revealed.length;
      if (count !== this.lastRevealed.get(m.id)) {
        this.lastRevealed.set(m.id, count);
        summaries.push(() =>
          this.hub.setSummary(
            m.id,
            {
              plays: revealed,
              timeline: buildTimeline(revealed),
              commentary: buildCommentary(revealed),
              stats: this.stats(m, revealed, e / Math.max(1, endT)),
              lineups: m.lineups,
              scores: { home: score[0], away: score[1] },
              clock,
              minute,
            },
            now,
          ),
        );
      }
      if (state === 'in') {
        const reds: [number, number] = [0, 0];
        let pen: 0 | 1 | null = null;
        for (const p of revealed) {
          const k = timelineKind(p);
          const side = this.sideOf(m, p);
          if (k === 'red' && side != null) reds[side]++;
          if (k === 'penalty_awarded') {
            // "Penalty Celtic. X draws a foul" names the attacking team.
            const team = p.text.match(/^Penalty ([^.]+)\.\s/)?.[1];
            if (team && !/^conceded/.test(team)) pen = team === m.home.name ? 0 : team === m.away.name ? 1 : pen;
            else if (side != null) pen = side === 0 ? 1 : 0; // "conceded by X (Team)" -> other side
          }
          if (k === 'penalty_goal' || k === 'penalty_miss') pen = null;
        }
        if (pen != null && last && e - last.t > 120) pen = null;
        const base = modelProbs(m.prematch, minute, score, reds, pen);
        const n = (this.noise.get(m.id) ?? 0) * 0.9 + (Math.random() - 0.5) * 0.01;
        this.noise.set(m.id, n);
        const home = clamp(base.home + n);
        const away = clamp(base.away - n);
        const draw = clamp(1 - home - away);
        const s = home + draw + away;
        summaries.push(() => this.hub.setMatchProbs(m.id, { home: home / s, draw: draw / s, away: away / s }, now));
      }
    }
    for (const [league, cores] of byLeague) this.hub.setScoreboard(league, cores, now);
    for (const fn of summaries) fn();

    if (allDone) {
      this.doneAt ??= now;
      if (now - this.doneAt > 60_000) this.restart();
    }
  }

  private sideOf(m: SimMatch, p: RawPlay): 0 | 1 | null {
    if (p.teamId === m.home.id || p.teamName === m.home.name) return 0;
    if (p.teamId === m.away.id || p.teamName === m.away.name) return 1;
    const inText = p.text.match(/\(([^)]+)\)/)?.[1];
    if (inText === m.home.name) return 0;
    if (inText === m.away.name) return 1;
    return null;
  }

  /** Stats counted from revealed plays; possession drifts around the recorded final value. */
  private stats(m: SimMatch, plays: RawPlay[], progress: number): StatRow[] {
    const c = { shots: [0, 0], sot: [0, 0], corners: [0, 0], fouls: [0, 0], yellow: [0, 0], red: [0, 0] };
    for (const p of plays) {
      const side = this.sideOf(m, p);
      if (side == null) continue;
      const k = timelineKind(p);
      if (p.type.startsWith('shot') || k === 'goal' || k === 'penalty_goal' || k === 'penalty_miss') c.shots[side]++;
      if (p.type === 'shot-on-target' || k === 'goal' || k === 'penalty_goal' || p.type === 'penalty---saved') c.sot[side]++;
      if (p.type === 'corner-awarded') c.corners[side]++;
      if (p.type === 'foul' && /^Foul by/.test(p.text)) c.fouls[side]++;
      if (k === 'yellow') c.yellow[side]++;
      if (k === 'red') c.red[side]++;
    }
    const finalPoss = Number(m.finalStats.find((s) => s.key === 'possession')?.home.replace('%', '')) || 50;
    const poss = Math.round(50 + (finalPoss - 50) * Math.min(1, progress * 1.5) + Math.sin(progress * 20) * 3);
    const h: Record<string, string> = { possessionPct: String(poss) };
    const a: Record<string, string> = { possessionPct: String(100 - poss) };
    const names = { shots: 'totalShots', sot: 'shotsOnTarget', corners: 'wonCorners', fouls: 'foulsCommitted', yellow: 'yellowCards', red: 'redCards' } as const;
    for (const [k, name] of Object.entries(names)) {
      h[name] = String(c[k as keyof typeof c][0]);
      a[name] = String(c[k as keyof typeof c][1]);
    }
    return buildStats(h, a);
  }
}

function clamp(x: number) {
  return Math.min(0.995, Math.max(0.005, x));
}
