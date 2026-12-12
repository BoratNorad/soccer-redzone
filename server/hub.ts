// In-memory match state: ESPN fixtures linked to Polymarket games, probability history,
// gamecast details and the RedZone trigger stream. One Hub for live data, one for ?sim=1.
import { EventEmitter } from 'node:events';
import { isLateClose, maxSwing } from '../shared/moments';
import { TeamMatcher, linkFixtures, normalizeTeam } from '../shared/teams';
import type {
  BoardMatch,
  BoardPayload,
  FeedHealth,
  MatchCore,
  MatchDetail,
  ProbPoint,
  Probs,
  Trigger,
  TriggerKind,
  UnmatchedEntry,
} from '../shared/types';
import { ParsedSummary, RawPlay, triggerKind, triggerLabel } from './plays';
import type { PolyGame } from './sources/polymarket';
import type { DataStore } from './store';

const HISTORY_MAX = 600;
const TRIGGER_TTL_MS = 3 * 3600_000;
const SWING_WINDOW_MS = 2 * 60_000;
const SWING_POINTS = 8;
const HOT_WINDOW_MS = 5 * 60_000;
const HOT_POINTS = 10;

interface DetectorState {
  seen: Set<string>;
  playsInit: boolean; // first summary seen (its plays are history, not moments)
  goalsAccounted: number;
  lateCloseFired: boolean;
  lastSwingAt: number;
}

interface InternalTrigger extends Trigger {
  playId?: string;
  fromScore?: boolean;
}

export class Hub extends EventEmitter {
  readonly cores = new Map<string, MatchCore>();
  private leagueOf = new Map<string, Set<string>>(); // league -> match ids
  readonly games = new Map<string, PolyGame>(); // gameId -> game
  private gamesByCode = new Map<string, Set<string>>();
  private link = new Map<string, string>(); // espn id -> gameId
  private gameProbs = new Map<string, Probs>(); // gameId -> latest probs (midpoints override gamma)
  private history = new Map<string, ProbPoint[]>(); // espn id -> history
  private details = new Map<string, MatchDetail>();
  private detector = new Map<string, DetectorState>();
  private triggers: InternalTrigger[] = [];
  private unmatched: UnmatchedEntry[] = [];
  private unmatchedLogged = new Set<string>();
  private boardTimer: NodeJS.Timeout | null = null;
  private seq = 0;

  constructor(
    readonly sim: boolean,
    private readonly data: DataStore,
    readonly matcher: TeamMatcher,
    private readonly feeds: () => FeedHealth[] = () => [],
    private readonly streamDelayOverride?: (id: string) => number | undefined,
  ) {
    super();
    this.setMaxListeners(0);
    data.onChange(() => this.boardChanged());
  }

  // ---------------- ESPN ----------------

  /** Replace all fixtures of one league with a fresh scoreboard. */
  setScoreboard(league: string, cores: MatchCore[], now = Date.now()) {
    const ids = new Set(cores.map((c) => c.id));
    for (const old of this.leagueOf.get(league) ?? []) if (!ids.has(old)) this.cores.delete(old);
    this.leagueOf.set(league, ids);
    for (const c of cores) {
      const prev = this.cores.get(c.id);
      // The summary poll is faster; don't let a slightly older scoreboard roll the clock back.
      const merged = prev && prev.state === 'in' && c.state === 'in' && prev.minute > c.minute ? { ...c, clock: prev.clock, minute: prev.minute } : c;
      this.cores.set(c.id, merged);
      this.onScore(merged, now);
    }
    this.relink();
    this.boardChanged();
  }

  setSummary(id: string, s: ParsedSummary & { status?: unknown; scores?: { home: number; away: number }; clock?: string; minute?: number }, now = Date.now()) {
    const core = this.cores.get(id);
    this.detectPlays(id, s.plays, now);
    if (core && s.scores) {
      const updated: MatchCore = {
        ...core,
        home: { ...core.home, score: s.scores.home },
        away: { ...core.away, score: s.scores.away },
        ...(s.clock ? { clock: s.clock, minute: s.minute ?? core.minute } : {}),
      };
      this.cores.set(id, updated);
      this.onScore(updated, now);
    }
    this.details.set(id, {
      id,
      timeline: s.timeline,
      commentary: s.commentary,
      stats: s.stats,
      lineups: s.lineups,
      history: this.history.get(id) ?? [],
      updatedAt: now,
    });
    this.emit('detail', id);
    this.boardChanged();
  }

  // ---------------- Polymarket ----------------

  setGames(code: string, games: PolyGame[], now = Date.now()) {
    for (const old of this.gamesByCode.get(code) ?? []) this.games.delete(old);
    this.gamesByCode.set(code, new Set(games.map((g) => g.gameId)));
    for (const g of games) {
      this.games.set(g.gameId, g);
      // Gamma prices are the fallback; CLOB midpoints (more frequent) override.
      if (g.probs && !this.gameProbs.has(g.gameId)) this.gameProbs.set(g.gameId, g.probs);
    }
    this.relink();
    for (const [espnId, gameId] of this.link) {
      const g = this.games.get(gameId);
      if (g?.probs) this.recordProbs(espnId, this.gameProbs.get(gameId) ?? g.probs, now);
    }
    this.boardChanged();
  }

  /** Token ids worth polling midpoints for: linked games that are live or kicking off within 30 min. */
  priceTokens(now = Date.now()): string[] {
    const out: string[] = [];
    for (const [espnId, gameId] of this.link) {
      const c = this.cores.get(espnId);
      const g = this.games.get(gameId);
      if (!c || !g) continue;
      const soon = c.state === 'pre' && Date.parse(c.kickoff) - now < 30 * 60_000;
      if (c.state !== 'in' && !soon) continue;
      for (const t of [g.tokens.home, g.tokens.draw, g.tokens.away]) if (t) out.push(t);
    }
    return out;
  }

  setMidpoints(mids: Record<string, number>, now = Date.now()) {
    for (const [espnId, gameId] of this.link) {
      const g = this.games.get(gameId);
      if (!g) continue;
      const h = g.tokens.home ? mids[g.tokens.home] : undefined;
      const d = g.tokens.draw ? mids[g.tokens.draw] : undefined;
      const a = g.tokens.away ? mids[g.tokens.away] : undefined;
      if (h == null || d == null || a == null) continue;
      const probs = { home: h, draw: d, away: a };
      this.gameProbs.set(gameId, probs);
      this.recordProbs(espnId, probs, now);
    }
    this.boardChanged();
  }

  /** Directly set probabilities for a match (simulator). */
  setMatchProbs(espnId: string, probs: Probs, now = Date.now()) {
    const gameId = this.link.get(espnId);
    if (gameId) this.gameProbs.set(gameId, probs);
    this.recordProbs(espnId, probs, now);
  }

  private recordProbs(espnId: string, p: Probs, now: number) {
    const core = this.cores.get(espnId);
    if (!core || core.state !== 'in') return; // history is "during the match"
    const hist = this.history.get(espnId) ?? [];
    const last = hist[hist.length - 1];
    const point: ProbPoint = { t: now, minute: core.minute, home: p.home, draw: p.draw, away: p.away };
    // Keep points >=5s apart, but always let the newest point carry the latest price.
    const anchor = hist.length >= 2 ? hist[hist.length - 2].t : -Infinity;
    if (last && now - anchor < 5_000) hist[hist.length - 1] = point;
    else hist.push(point);
    if (hist.length > HISTORY_MAX) hist.splice(0, hist.length - HISTORY_MAX);
    this.history.set(espnId, hist);

    // Swing trigger: >8 points within 2 minutes, at most once per 3 minutes per match.
    const det = this.det(espnId, core);
    const swing = maxSwing(hist, SWING_WINDOW_MS, now);
    if (swing.points > SWING_POINTS && now - det.lastSwingAt > 3 * 60_000) {
      det.lastSwingAt = now;
      const team = swing.outcome === 'home' ? core.home.short : core.away.short;
      this.addTrigger(espnId, 'swing', `Market swing — ${team} ${Math.round(swing.from * 100)}%→${Math.round(swing.to * 100)}%`, now);
    }
  }

  // ---------------- Triggers ----------------

  private det(id: string, core?: MatchCore): DetectorState {
    let d = this.detector.get(id);
    if (!d) {
      d = { seen: new Set(), playsInit: false, goalsAccounted: core ? core.home.score + core.away.score : 0, lateCloseFired: false, lastSwingAt: 0 };
      this.detector.set(id, d);
    }
    return d;
  }

  private addTrigger(matchId: string, kind: TriggerKind, label: string, now: number, extra: Partial<InternalTrigger> = {}) {
    const core = this.cores.get(matchId);
    const t: InternalTrigger = { id: `${this.sim ? 's' : 'l'}${now.toString(36)}-${++this.seq}`, matchId, kind, at: now, minute: core?.minute ?? null, label, ...extra };
    this.triggers.push(t);
    this.triggers = this.triggers.filter((x) => now - x.at < TRIGGER_TTL_MS).slice(-2000);
    this.emit('trigger', publicTrigger(t));
    return t;
  }

  private recent(matchId: string, kind: TriggerKind, withinMs: number, now: number) {
    return this.triggers.filter((t) => t.matchId === matchId && t.kind === kind && now - t.at <= withinMs);
  }

  private detectPlays(id: string, plays: RawPlay[], now: number) {
    const known = this.det(id, this.cores.get(id));
    if (!known.playsInit) {
      // First summary of this match: everything so far is history, not a "moment".
      known.playsInit = true;
      for (const p of plays) known.seen.add(p.id);
      return;
    }
    for (const p of plays) {
      if (known.seen.has(p.id)) continue;
      known.seen.add(p.id);
      const kind = triggerKind(p);
      if (!kind) continue;
      const label = triggerLabel(kind, p);
      if (kind === 'goal') {
        // A scoreboard-detected goal may already be waiting for its details: relabel it.
        const pending = this.recent(id, 'goal', 5 * 60_000, now).find((t) => t.fromScore && !t.playId);
        if (pending) {
          pending.label = label;
          pending.playId = p.id;
          this.emit('trigger', publicTrigger(pending));
        } else {
          known.goalsAccounted++;
          this.addTrigger(id, 'goal', label, now, { playId: p.id });
        }
        continue;
      }
      // ESPN posts penalty awards and VAR checks as pairs of lines; keep one per 90s.
      if ((kind === 'penalty' || kind === 'var') && this.recent(id, kind, 90_000, now).length) continue;
      this.addTrigger(id, kind, label, now, { playId: p.id });
    }
  }

  /** Score changes (from scoreboard or summary header) and the 85'+ close-game state. */
  private onScore(core: MatchCore, now: number) {
    const fresh = !this.detector.has(core.id);
    const d = this.det(core.id, core);
    if (fresh) return;
    const total = core.home.score + core.away.score;
    if (total > d.goalsAccounted && core.state === 'in') {
      for (let i = d.goalsAccounted; i < total; i++) {
        this.addTrigger(core.id, 'goal', `GOAL — ${core.home.abbr} ${core.home.score}-${core.away.score} ${core.away.abbr}`, now, { fromScore: true });
      }
    }
    d.goalsAccounted = Math.max(d.goalsAccounted, total);
    if (!d.lateCloseFired && isLateClose(core.minute, core.home.score, core.away.score, core.state === 'in')) {
      d.lateCloseFired = true;
      this.addTrigger(core.id, 'late_close', `Tight finish — ${core.home.abbr} ${core.home.score}-${core.away.score} ${core.away.abbr} ${core.minute}'`, now);
    }
  }

  recentTriggers(sinceMs: number, now = Date.now()): Trigger[] {
    return this.triggers.filter((t) => now - t.at <= sinceMs).map(publicTrigger);
  }

  // ---------------- Linking ----------------

  relink(now = Date.now()) {
    const games = [...this.games.values()];
    const cores = [...this.cores.values()];
    const res = linkFixtures(
      this.matcher,
      games.map((g) => ({ key: g.gameId, home: g.homeNames, away: g.awayNames, kickoff: g.kickoff })),
      cores.map((c) => ({ key: c.id, home: [c.home.name, c.home.short], away: [c.away.name, c.away.short], kickoff: Date.parse(c.kickoff) })),
    );
    this.link = new Map(res.pairs.map((p) => [p.b, p.a]));

    const unmatched: UnmatchedEntry[] = [];
    // ESPN scoreboards only cover "today", so only report Polymarket games inside that window.
    const kicks = cores.map((c) => Date.parse(c.kickoff)).filter(Number.isFinite);
    const lo = kicks.length ? Math.min(...kicks) - 3 * 3600_000 : Infinity;
    const hi = kicks.length ? Math.max(...kicks) + 3 * 3600_000 : -Infinity;
    for (const u of res.unmatchedA) {
      const g = this.games.get(u.key)!;
      if (g.ended || g.kickoff < lo || g.kickoff > hi) continue;
      unmatched.push({
        source: 'polymarket',
        key: g.slug,
        title: g.title,
        home: g.homeNames.join(' / '),
        away: g.awayNames.join(' / '),
        kickoff: new Date(g.kickoff).toISOString(),
        league: g.sportCode,
        reason: u.reason,
        normalized: { home: this.matcher.canon(g.homeNames[0]), away: this.matcher.canon(g.awayNames[0]) },
        seenAt: now,
      });
    }
    for (const u of res.unmatchedB) {
      const c = this.cores.get(u.key)!;
      unmatched.push({
        source: 'espn',
        key: c.id,
        title: `${c.home.name} vs ${c.away.name}`,
        home: c.home.name,
        away: c.away.name,
        kickoff: c.kickoff,
        league: c.league,
        reason: u.reason,
        normalized: { home: normalizeTeam(c.home.name), away: normalizeTeam(c.away.name) },
        seenAt: now,
      });
    }
    this.unmatched = unmatched;
    if (!this.sim) {
      for (const u of unmatched) {
        if (u.source !== 'polymarket' || this.unmatchedLogged.has(u.key)) continue;
        this.unmatchedLogged.add(u.key);
        console.warn(`[link] unmatched Polymarket game ${u.key} "${u.title}" — ${u.reason}`);
      }
    }
  }

  getUnmatched() {
    return this.unmatched;
  }

  // ---------------- Read model ----------------

  private boardChanged() {
    if (this.boardTimer) return;
    this.boardTimer = setTimeout(() => {
      this.boardTimer = null;
      this.emit('board');
    }, 300);
  }

  delayFor(id: string): number {
    const o = this.streamDelayOverride?.(id);
    if (o != null) return o;
    return this.data.streamsFor(id)[0]?.delaySec ?? 0;
  }

  board(now = Date.now()): BoardPayload {
    const matches: BoardMatch[] = [];
    for (const c of this.cores.values()) {
      const gameId = this.link.get(c.id);
      const g = gameId ? this.games.get(gameId) : undefined;
      const hist = this.history.get(c.id) ?? [];
      const hot5 = maxSwing(hist, HOT_WINDOW_MS, now);
      const lastKey = this.details.get(c.id)?.timeline.filter((e) => e.kind !== 'period').at(-1);
      matches.push({
        ...c,
        market: g
          ? {
              gameId: g.gameId,
              slug: g.slug,
              title: g.title,
              volume24h: g.volume24h,
              probs: this.gameProbs.get(g.gameId) ?? g.probs,
              url: g.url,
              updatedAt: now,
            }
          : null,
        volumeRank: null,
        spark: downsample(hist, 48),
        hot: c.state === 'in' && hot5.points > HOT_POINTS,
        swing5m: Math.round(hot5.points * 10) / 10,
        streams: this.data.streamsFor(c.id),
        delaySec: this.delayFor(c.id),
        lastEvent: lastKey ? `${lastKey.clock} ${lastKey.short ?? lastKey.kind.replace('_', ' ')}` : undefined,
      });
    }
    // Volume rank across every match with a market.
    [...matches]
      .filter((m) => m.market)
      .sort((a, b) => b.market!.volume24h - a.market!.volume24h)
      .forEach((m, i) => (m.volumeRank = i + 1));

    const stateOrder = { in: 0, pre: 1, post: 2 } as const;
    matches.sort((a, b) => {
      if (a.state !== b.state) return stateOrder[a.state] - stateOrder[b.state];
      const va = a.market?.volume24h ?? -1;
      const vb = b.market?.volume24h ?? -1;
      if (va !== vb) return vb - va;
      return Date.parse(a.kickoff) - Date.parse(b.kickoff);
    });
    return { now, sim: this.sim, matches, feeds: this.feeds() };
  }

  detail(id: string): MatchDetail | null {
    const d = this.details.get(id);
    const history = this.history.get(id) ?? [];
    if (!d) return this.cores.has(id) ? { id, timeline: [], commentary: [], stats: [], lineups: [], history, updatedAt: 0 } : null;
    return { ...d, history };
  }

  liveMatchIds(): { id: string; league: string }[] {
    return [...this.cores.values()].filter((c) => c.state === 'in').map((c) => ({ id: c.id, league: c.league }));
  }

  reset() {
    this.cores.clear();
    this.leagueOf.clear();
    this.games.clear();
    this.gamesByCode.clear();
    this.link.clear();
    this.gameProbs.clear();
    this.history.clear();
    this.details.clear();
    this.detector.clear();
    this.triggers = [];
    this.emit('reset');
    this.boardChanged();
  }
}

function publicTrigger(t: InternalTrigger): Trigger {
  return { id: t.id, matchId: t.matchId, kind: t.kind, at: t.at, minute: t.minute, label: t.label };
}

function downsample(points: ProbPoint[], n: number): ProbPoint[] {
  if (points.length <= n) return points;
  const out: ProbPoint[] = [];
  const step = (points.length - 1) / (n - 1);
  for (let i = 0; i < n; i++) out.push(points[Math.round(i * step)]);
  return out;
}
