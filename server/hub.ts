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
import { ParsedSummary, RawPlay, clockToMinute, triggerKind, triggerLabel } from './plays';
import { REVOKE_CONFIRM_MS, ScoreFeed, ScoreState, afterGap, newScoreState, readScore, unsettled } from './score';
import type { PolyGame } from './sources/polymarket';
import type { DataStore } from './store';

const HISTORY_MAX = 900; // 15s polling through extra time and penalties
const TRIGGER_TTL_MS = 3 * 3600_000;
const SWING_WINDOW_MS = 2 * 60_000;
const SWING_POINTS = 8;
const HOT_WINDOW_MS = 5 * 60_000;
const HOT_POINTS = 10;
const SPARK_POINTS = 32;
/** CLOB midpoints win over Gamma prices while they are this fresh. */
const MIDPOINT_FRESH_MS = 90_000;
/** 1X2 midpoints should add up to ~1; an empty book gives 0.5 for everything. */
const MIDPOINT_SUM = [0.85, 1.15];
/** A fixture missing from the feed is kept this long (live matches longer) in case it comes back. */
const MISSING_MS = 5 * 60_000;
const MISSING_LIVE_MS = 20 * 60_000;
/** Neither feed may move a match back a state (in -> pre, post -> in) this soon after it advanced. */
const STATE_HOLD_MS = 90_000;
/** After an outage, plays this many match minutes behind the clock are old news, not moments. */
const STALE_PLAY_MIN = 6;
const SUMMARY_GAP_MS = 150_000;
/** A goal play that no score change claims within this time belongs to a goal already counted. */
const UNCLAIMED_PLAY_MS = 60_000;
const GAME_KEEP_MS = 14 * 3600_000;
const BOARD_MIN_MS = { live: 3_000, sim: 1_000 };
const STATE_RANK = { pre: 0, in: 1, post: 2 } as const;

interface DetectorState {
  seen: Set<string>;
  unclaimed: Map<string, number>; // goal plays without a matching score change yet -> first seen
  playsInit: boolean; // first summary seen (its plays are history, not moments)
  score: ScoreState; // accepted score; what the board shows
  summaryAt: number; // last summary
  playGoals: number; // goals fired from a play before the score moved
  playGoalAt: number;
  lateCloseFired: boolean;
  lastSwingAt: number;
}

interface InternalTrigger extends Trigger {
  playId?: string;
  fromScore?: boolean;
  voided?: boolean; // the goal was disallowed: don't attach a later scorer to it
}

interface PriceState {
  probs: Probs;
  at: number;
  src: 'gamma' | 'clob' | 'sim';
}

export type SummaryUpdate = ParsedSummary & {
  scores?: { home: number; away: number };
  shootout?: { home: number; away: number };
  clock?: string;
  minute?: number;
  /** Status from the summary header, when it has one. */
  core?: Partial<Pick<MatchCore, 'state' | 'clock' | 'minute' | 'period' | 'phase' | 'statusDetail'>>;
};

export class Hub extends EventEmitter {
  readonly cores = new Map<string, MatchCore>();
  private leagueOf = new Map<string, Set<string>>(); // league -> match ids
  readonly games = new Map<string, PolyGame>(); // gameId -> game
  private gamesByCode = new Map<string, Set<string>>();
  private link = new Map<string, string>(); // espn id -> gameId
  private prices = new Map<string, PriceState>(); // gameId -> latest probs (fresh midpoints override gamma)
  private priceSrc = new Map<string, { src: string; since: number }>(); // espn id -> source of its history
  private history = new Map<string, ProbPoint[]>(); // espn id -> history
  private details = new Map<string, MatchDetail>();
  private detector = new Map<string, DetectorState>();
  private triggers: InternalTrigger[] = [];
  private unmatched: UnmatchedEntry[] = [];
  private unmatchedLogged = new Set<string>();
  private boardTimer: NodeJS.Timeout | null = null;
  private boardDue = 0;
  private boardSentAt = 0;
  private missingSince = new Map<string, number>();
  private stateAt = new Map<string, number>(); // espn id -> when it last advanced pre -> in -> post
  private summaryClockAt = new Map<string, number>();
  private viewedAt = new Map<string, number>();
  private linkSig = '';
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
    data.onChange(() => this.boardChanged(true));
  }

  // ---------------- ESPN ----------------

  /** Replace all fixtures of one league with a fresh scoreboard. */
  setScoreboard(league: string, cores: MatchCore[], now = Date.now()) {
    const ids = new Set(cores.map((c) => c.id));
    for (const old of this.leagueOf.get(league) ?? []) if (!ids.has(old)) this.forget(old);
    this.leagueOf.set(league, ids);
    for (const c of cores) this.applyCore(c, now);
    this.relink(now);
    this.boardChanged();
  }

  /**
   * Replace the whole board (live polling). A fixture that is missing from the feed is dropped only
   * after a grace period, so one bad response can't make a match vanish.
   */
  /** `old`: rows handed over before. Those matches stay on the board, but that is no new reading. */
  setFixtures(cores: MatchCore[], now = Date.now(), old?: { has(c: MatchCore): boolean }) {
    const ids = new Set(cores.map((c) => c.id));
    for (const [id, c] of [...this.cores]) {
      if (ids.has(id)) {
        this.missingSince.delete(id);
        continue;
      }
      const since = this.missingSince.get(id) ?? now;
      this.missingSince.set(id, since);
      if (now - since > (c.state === 'in' ? MISSING_LIVE_MS : MISSING_MS)) this.forget(id);
    }
    for (const c of cores) if (!old?.has(c) || !this.cores.has(c.id)) this.applyCore(c, now);
    this.relink(now);
    this.boardChanged();
  }

  private forget(id: string) {
    for (const m of [this.cores, this.missingSince, this.stateAt, this.summaryClockAt, this.viewedAt, this.priceSrc, this.history, this.details, this.detector]) m.delete(id);
  }

  /** Merge a scoreboard row into what we know (the summary poll may be ahead of it). */
  private applyCore(c: MatchCore, now: number) {
    const prev = this.cores.get(c.id);
    let next = c;
    if (prev) {
      const heldBack = STATE_RANK[c.state] < STATE_RANK[prev.state] && now - (this.stateAt.get(c.id) ?? -Infinity) < STATE_HOLD_MS;
      // Don't let a slightly older scoreboard roll the clock back. The clock legitimately goes back
      // at the break (45'+5' -> HT -> 46'), so only compare inside one half.
      const summaryFresh = this.sim || now - (this.summaryClockAt.get(c.id) ?? -Infinity) < 45_000;
      const olderClock = prev.state === 'in' && c.state === 'in' && prev.period === c.period && c.clock !== 'HT' && prev.clock !== 'HT' && prev.minute > c.minute && summaryFresh;
      if (heldBack) next = { ...prev, home: c.home, away: c.away, kickoff: c.kickoff };
      else if (olderClock) next = { ...c, clock: prev.clock, minute: prev.minute };
    }
    this.commit(next, prev, now, 'board');
  }

  /** Store a match after running its score through the goal detector. */
  private commit(next: MatchCore, prev: MatchCore | undefined, now: number, feed: ScoreFeed, hasScore = true) {
    if (prev && STATE_RANK[next.state] > STATE_RANK[prev.state]) this.stateAt.set(next.id, now);
    const fresh = !this.detector.has(next.id);
    const d = this.det(next.id, next, now);
    const result = fresh || !hasScore ? { goals: 0, revoked: false } : readScore(d.score, { home: next.home.score, away: next.away.score }, now, feed, this.sim ? 0 : REVOKE_CONFIRM_MS);
    // The board shows the accepted score, not the raw reading.
    const core: MatchCore = {
      ...next,
      home: { ...next.home, score: d.score.home },
      away: { ...next.away, score: d.score.away },
    };
    this.cores.set(core.id, core);
    if (!fresh) this.onScore(core, prev, d, result, now);
    if (prev && (prev.state !== core.state || prev.home.score !== core.home.score || prev.away.score !== core.away.score)) this.boardChanged(true);
  }

  setSummary(id: string, s: SummaryUpdate, now = Date.now()) {
    const core = this.cores.get(id);
    if (!core) return; // dropped off the board while the request was in flight
    // Before kick-off there is no score, whatever the header says.
    const scores = (s.core?.state ?? core.state) === 'pre' ? undefined : s.scores;
    this.detectPlays(id, s.plays, now, scores, s.core?.minute ?? s.minute);
    const u = s.core ?? { clock: s.clock, minute: s.minute };
    // The summary may start or finish a match, but a lagging one can't reopen it.
    const behind = u.state != null && STATE_RANK[u.state] < STATE_RANK[core.state];
    const status = behind ? {} : Object.fromEntries(Object.entries(u).filter(([, v]) => v != null && v !== ''));
    if (Object.keys(status).length) this.summaryClockAt.set(id, now);
    this.commit(
      {
        ...core,
        ...status,
        ...(s.shootout ? { shootout: s.shootout } : {}),
        home: { ...core.home, score: scores?.home ?? core.home.score },
        away: { ...core.away, score: scores?.away ?? core.away.score },
      },
      core,
      now,
      'summary',
      !!scores,
    );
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
    const ids = new Set(games.map((g) => g.gameId));
    for (const old of this.gamesByCode.get(code) ?? []) {
      if (ids.has(old)) continue;
      // Gamma stops listing a game once its markets close; keep its volume and last price on the board.
      const g = this.games.get(old);
      if (!this.sim && g && now > g.kickoff && now - g.kickoff < GAME_KEEP_MS) ids.add(old);
      else {
        this.games.delete(old);
        this.prices.delete(old);
      }
    }
    this.gamesByCode.set(code, ids);
    for (const g of games) {
      this.games.set(g.gameId, g);
      // Gamma prices are refreshed on every poll, unless a recent CLOB midpoint is available.
      const cur = this.prices.get(g.gameId);
      const better = cur && cur.src !== 'gamma' && now - cur.at < MIDPOINT_FRESH_MS;
      if (g.probs && !better) this.prices.set(g.gameId, { probs: g.probs, at: now, src: 'gamma' });
    }
    this.relink(now);
    for (const [espnId, gameId] of this.link) {
      const p = this.prices.get(gameId);
      if (p && this.games.get(gameId)?.sportCode === code) this.recordProbs(espnId, p.probs, now, p.src);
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
      if (h + d + a < MIDPOINT_SUM[0] || h + d + a > MIDPOINT_SUM[1]) continue;
      const probs = { home: h, draw: d, away: a };
      this.prices.set(gameId, { probs, at: now, src: 'clob' });
      this.recordProbs(espnId, probs, now, 'clob');
    }
    this.boardChanged();
  }

  /** Directly set probabilities for a match (simulator). */
  setMatchProbs(espnId: string, probs: Probs, now = Date.now()) {
    const gameId = this.link.get(espnId);
    if (gameId) this.prices.set(gameId, { probs, at: now, src: 'sim' });
    this.recordProbs(espnId, probs, now, 'sim');
  }

  private recordProbs(espnId: string, p: Probs, now: number, src: PriceState['src']) {
    const core = this.cores.get(espnId);
    if (!core || core.state !== 'in') return; // history is "during the match"
    // Gamma and CLOB can quote a thin market differently; switching source is not a market swing.
    if (this.priceSrc.get(espnId)?.src !== src) this.priceSrc.set(espnId, { src, since: now });
    const hist = this.history.get(espnId) ?? [];
    const last = hist[hist.length - 1];
    const point: ProbPoint = { t: now, minute: core.minute, home: round4(p.home), draw: round4(p.draw), away: round4(p.away) };
    // Keep points >=5s apart, but always let the newest point carry the latest price.
    const anchor = hist.length >= 2 ? hist[hist.length - 2].t : -Infinity;
    if (last && now - anchor < 5_000) hist[hist.length - 1] = point;
    else hist.push(point);
    if (hist.length > HISTORY_MAX) hist.splice(0, hist.length - HISTORY_MAX);
    this.history.set(espnId, hist);

    // Swing trigger: >8 points within 2 minutes, at most once per 3 minutes per match.
    const det = this.det(espnId, core, now);
    const swing = this.swing(espnId, SWING_WINDOW_MS, now);
    if (swing.points > SWING_POINTS && now - det.lastSwingAt > 3 * 60_000) {
      det.lastSwingAt = now;
      const team = swing.outcome === 'home' ? core.home.short : core.away.short;
      this.addTrigger(espnId, 'swing', `Market swing — ${team} ${Math.round(swing.from * 100)}%→${Math.round(swing.to * 100)}%`, now);
    }
  }

  private swing(espnId: string, windowMs: number, now: number) {
    const since = this.priceSrc.get(espnId)?.since ?? 0;
    return maxSwing(this.history.get(espnId) ?? [], Math.min(windowMs, now - since), now);
  }

  // ---------------- Triggers ----------------

  private det(id: string, core: MatchCore, now: number): DetectorState {
    let d = this.detector.get(id);
    if (!d) {
      // First sight of a match (new, or the server restarted): goals so far are history.
      d = {
        seen: new Set(),
        unclaimed: new Map(),
        playsInit: false,
        score: newScoreState({ home: core.home.score, away: core.away.score }, now),
        summaryAt: now,
        playGoals: 0,
        playGoalAt: 0,
        lateCloseFired: isLateClose(core.minute, core.home.score, core.away.score, core.state === 'in'),
        lastSwingAt: 0,
      };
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
    this.boardChanged(true);
    return t;
  }

  private recent(matchId: string, kind: TriggerKind, withinMs: number, now: number) {
    return this.triggers.filter((t) => t.matchId === matchId && t.kind === kind && now - t.at <= withinMs);
  }

  private detectPlays(id: string, plays: RawPlay[], now: number, header?: { home: number; away: number }, headerMinute?: number) {
    const core = this.cores.get(id)!;
    const known = this.det(id, core, now);
    const gap = now - known.summaryAt > SUMMARY_GAP_MS;
    known.summaryAt = now;
    // Our own minute is as old as the outage; the summary's is current.
    const minuteNow = Math.max(core.minute, headerMinute ?? 0);
    // The score rule after a long silence, applied here too: goals from that time are old news.
    const oldGoals = afterGap(known.score, now);
    if (!known.playsInit) {
      // First summary of this match: everything so far is history, not a "moment".
      known.playsInit = true;
      for (const p of plays) known.seen.add(p.id);
      return;
    }
    if (now - known.playGoalAt > 60_000) known.playGoals = 0;
    // How many goals still need a play: announced ones without a name, plus what the header adds.
    // The newest plays belong to them; older leftovers must not lend their scorer to a new goal.
    const goalPlays = plays.filter((p) => !known.seen.has(p.id) && triggerKind(p) === 'goal');
    const unnamed = this.recent(id, 'goal', 5 * 60_000, now).filter((t) => t.fromScore && !t.playId && !t.voided).length;
    const fresh = header ? Math.max(0, header.home + header.away - known.score.home - known.score.away - known.playGoals) : goalPlays.length;
    const leftover = new Set(goalPlays.slice(0, Math.max(0, goalPlays.length - unnamed - fresh)).map((p) => p.id));
    for (const p of plays) {
      if (known.seen.has(p.id)) continue;
      if (leftover.has(p.id)) {
        const since = known.unclaimed.get(p.id) ?? now;
        known.unclaimed.set(p.id, since);
        if (now - since < UNCLAIMED_PLAY_MS) continue; // the score may still catch up with it
        known.unclaimed.delete(p.id);
        known.seen.add(p.id);
        continue;
      }
      const kind = triggerKind(p);
      const minute = clockToMinute(p.clock);
      const backfill = (oldGoals && kind === 'goal') || (gap && core.state !== 'pre' && core.clock !== 'HT' && minute != null && minuteNow - minute > STALE_PLAY_MIN);
      if (!kind || backfill) {
        known.seen.add(p.id);
        continue;
      }
      const label = triggerLabel(kind, p);
      if (kind === 'goal') {
        // A scoreboard-detected goal may already be waiting for its details: relabel it.
        const pending = this.recent(id, 'goal', 5 * 60_000, now).find(
          (t) => t.fromScore && !t.playId && !t.voided && (minute == null || t.minute == null || t.minute - minute <= STALE_PLAY_MIN),
        );
        if (pending) {
          pending.label = label;
          pending.playId = p.id;
          this.emit('trigger', publicTrigger(pending));
        } else if (header && header.home + header.away <= known.score.home + known.score.away + known.playGoals) {
          // More goal plays than goals: ESPN re-issued the play, or the score hasn't moved yet.
          // Leave it unseen; if the score does move, the play is matched to it on the next poll.
          continue;
        } else {
          known.playGoals++;
          known.playGoalAt = now;
          this.addTrigger(id, 'goal', label, now, { playId: p.id });
        }
        known.seen.add(p.id);
        continue;
      }
      known.seen.add(p.id);
      // ESPN posts penalty awards and VAR checks as pairs of lines; keep one per 90s.
      if ((kind === 'penalty' || kind === 'var') && this.recent(id, kind, 90_000, now).length) continue;
      this.addTrigger(id, kind, label, now, { playId: p.id });
    }
  }

  /** Score changes (from scoreboard or summary header) and the 85'+ close-game state. */
  private onScore(core: MatchCore, prev: MatchCore | undefined, d: DetectorState, r: { goals: number; revoked: boolean }, now: number) {
    const line = `${core.home.abbr} ${core.home.score}-${core.away.score} ${core.away.abbr}`;
    // A last-gasp goal can arrive in the same poll as the final whistle.
    const playing = core.state === 'in' || (core.state === 'post' && (prev?.state === 'in' || now - (this.stateAt.get(core.id) ?? -Infinity) < 3 * 60_000));
    if (r.goals > 0) {
      const already = now - d.playGoalAt <= 60_000 ? Math.min(d.playGoals, r.goals) : 0;
      d.playGoals -= already;
      if (playing) for (let i = already; i < r.goals; i++) this.addTrigger(core.id, 'goal', `GOAL — ${line}`, now, { fromScore: true });
    }
    if (r.revoked) {
      d.playGoals = 0;
      for (const t of this.recent(core.id, 'goal', 10 * 60_000, now)) if (!t.playId) t.voided = true;
      if (playing && !this.recent(core.id, 'var', 3 * 60_000, now).length) this.addTrigger(core.id, 'var', `Goal ruled out — ${line}`, now);
    }
    if (!d.lateCloseFired && isLateClose(core.minute, core.home.score, core.away.score, core.state === 'in')) {
      d.lateCloseFired = true;
      this.addTrigger(core.id, 'late_close', `Tight finish — ${line} ${core.minute}'`, now);
    }
  }

  recentTriggers(sinceMs: number, now = Date.now()): Trigger[] {
    return this.triggers.filter((t) => now - t.at <= sinceMs).map(publicTrigger);
  }

  // ---------------- Linking ----------------

  relink(now = Date.now()) {
    const games = [...this.games.values()];
    const cores = [...this.cores.values()];
    // Comparing every game with every fixture is expensive; skip it when nothing relevant changed.
    const sig = JSON.stringify([
      this.matcher.version,
      games.map((g) => [g.gameId, g.kickoff, g.ended, g.homeNames, g.awayNames]),
      cores.map((c) => [c.id, c.kickoff, c.home.name, c.away.name]),
    ]);
    if (sig === this.linkSig) return;
    this.linkSig = sig;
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

  /**
   * Announce a new board. Goals and state changes go out within 300ms; routine updates (prices,
   * clocks) are batched, because every viewer gets the full board each time.
   */
  private boardChanged(urgent = false) {
    const now = Date.now();
    const due = urgent ? now + 300 : Math.max(now + 300, this.boardSentAt + (this.sim ? BOARD_MIN_MS.sim : BOARD_MIN_MS.live));
    if (this.boardTimer) {
      if (due >= this.boardDue) return;
      clearTimeout(this.boardTimer);
    }
    this.boardDue = due;
    this.boardTimer = setTimeout(() => {
      this.boardTimer = null;
      this.boardSentAt = Date.now();
      this.emit('board');
    }, due - now);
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
      const hot5 = this.swing(c.id, HOT_WINDOW_MS, now);
      const lastKey = this.details.get(c.id)?.timeline.filter((e) => e.kind !== 'period').at(-1);
      matches.push({
        ...c,
        market: g
          ? {
              gameId: g.gameId,
              slug: g.slug,
              title: g.title,
              volume24h: g.volume24h,
              probs: this.prices.get(g.gameId)?.probs ?? g.probs,
              url: g.url,
              updatedAt: this.prices.get(g.gameId)?.at ?? now,
            }
          : null,
        volumeRank: null,
        spark: downsample(hist, SPARK_POINTS),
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

  // ---- Poll scheduling hints ----

  /** Someone is looking at this match: fetch its details, and often. */
  view(id: string, now = Date.now()) {
    if (this.cores.has(id)) this.viewedAt.set(id, now);
  }
  isViewed(id: string, now = Date.now()) {
    return now - (this.viewedAt.get(id) ?? -Infinity) < 40_000;
  }
  /** When the match kicked off or ended, if we saw it happen. */
  stateChangedAt(id: string) {
    return this.stateAt.get(id) ?? null;
  }
  /** A goal is waiting for its scorer, or a lower score for confirmation. */
  needsDetail(id: string, now = Date.now()) {
    const d = this.detector.get(id);
    return (!!d && unsettled(d.score)) || this.recent(id, 'goal', 3 * 60_000, now).some((t) => t.fromScore && !t.playId && !t.voided);
  }
  volumeOf(id: string) {
    return this.games.get(this.link.get(id) ?? '')?.volume24h ?? -1;
  }

  reset() {
    this.cores.clear();
    this.leagueOf.clear();
    this.games.clear();
    this.gamesByCode.clear();
    this.link.clear();
    this.prices.clear();
    for (const m of [this.priceSrc, this.missingSince, this.stateAt, this.summaryClockAt, this.viewedAt]) m.clear();
    this.linkSig = '';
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

function round4(x: number) {
  return Math.round(x * 1e4) / 1e4;
}

function downsample(points: ProbPoint[], n: number): ProbPoint[] {
  if (points.length <= n) return points;
  const out: ProbPoint[] = [];
  const step = (points.length - 1) / (n - 1);
  for (let i = 0; i < n; i++) out.push(points[Math.round(i * step)]);
  return out;
}
