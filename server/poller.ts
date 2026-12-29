// Drives the live Hub: polls ESPN scoreboards/summaries and Polymarket games/prices.
import type { AppConfig } from './config';
import { BackoffError } from './http';
import type { Hub } from './hub';
import type { MatchCore } from '../shared/types';
import { LEAGUES } from './config';
import { EspnSource, LeagueRef, statusFields } from './sources/espn';
import { PolymarketSource } from './sources/polymarket';
import { boardDays, espnDay, inWindow, needsFastPoll } from './window';

function logErr(where: string, e: unknown) {
  if (e instanceof BackoffError) return; // expected while backing off
  console.warn(`[poll] ${where}: ${(e as Error).message}`);
}

const IDLE_TODAY_MS = 60_000; // today's scoreboard when nothing is on
const OTHER_DAY_MS = 5 * 60_000; // yesterday / tomorrow
const IDLE_LEAGUE_MS = 10 * 60_000; // Polymarket leagues with no fixture on the board
const ALL_FEED_FAILS = 2; // failures of the all-leagues feed before asking league by league
const FALLBACK_MS = 30_000;
const SUMMARY_TICK_MS = 2_000;
const SUMMARY_WORKERS = 4;
const TOP_MATCHES = 10; // by volume: polled at full speed
const SLOW_SUMMARY_MS = 30_000;

/**
 * How often a match's summary (~450 KB of JSON) is worth fetching; null = not now. With 30 live
 * matches this keeps us near 1.5 requests/s; scores and clocks come from the scoreboard anyway.
 */
export function summaryInterval(
  m: Pick<MatchCore, 'state' | 'clock'>,
  ctx: { viewed: boolean; hasDetail: boolean; needsDetail: boolean; rank: number; endedMsAgo: number | null },
  fastMs: number,
): number | null {
  if (m.state === 'in') {
    if (ctx.needsDetail) return fastMs;
    if (m.clock === 'HT') return Math.max(fastMs, SLOW_SUMMARY_MS);
    return ctx.viewed || ctx.rank < TOP_MATCHES ? fastMs : Math.max(fastMs, SLOW_SUMMARY_MS);
  }
  // Just finished: pick up late corrections and final stats.
  if (m.state === 'post' && ctx.endedMsAgo != null && ctx.endedMsAgo < 4 * 60_000) return 60_000;
  if (!ctx.viewed) return null;
  if (!ctx.hasDetail) return fastMs;
  return m.state === 'pre' ? 2 * 60_000 : 30 * 60_000; // lineups appear about an hour before kickoff
}

/** setInterval that never overlaps itself and runs once immediately. */
function loop(ms: number, fn: () => Promise<void>): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const tick = async () => {
    try {
      await fn();
    } catch (e) {
      logErr('loop', e);
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export class Poller {
  readonly espn: EspnSource;
  readonly poly: PolymarketSource;
  private stops: (() => void)[] = [];
  private summaryAt = new Map<string, number>(); // match -> last request
  private summaryBusy = new Set<string>();
  private days = new Map<string, { cores: MatchCore[]; at: number }>();
  private leagueRefs = new Map<string, LeagueRef>(); // ESPN numeric id -> league
  private unresolved: string[] = [];
  private codeAt = new Map<string, number>(); // Polymarket code -> last poll
  private handedOver = new WeakSet<MatchCore>(); // rows the hub already has
  private allFeedFails = 0;
  private fallbackAt = 0;

  constructor(
    private readonly cfg: AppConfig,
    private readonly hub: Hub,
  ) {
    this.espn = new EspnSource(cfg.espnBase, cfg.pollScoreboardMs, cfg.pollSummaryMs);
    this.poly = new PolymarketSource(cfg.gammaBase, cfg.clobBase, cfg.pollPolymarketMs, cfg.pollPricesMs);
    for (const { espn } of cfg.leagues) {
      const l = LEAGUES[espn];
      if (l) this.leagueRefs.set(l.id, { slug: espn, name: l.name });
      else this.unresolved.push(espn);
    }
  }

  feeds() {
    return [this.espn.scoreboardFeed.health(), this.espn.summaryFeed.health(), this.poly.gamma.health(), this.poly.clob.health()];
  }

  start() {
    this.espn.summaryFeed.expect(null); // nothing to poll until a match is live
    this.poly.clob.expect(null);
    this.stops.push(loop(this.cfg.pollScoreboardMs, () => this.pollScoreboards()));
    this.stops.push(
      loop(this.cfg.pollPolymarketMs, async () => {
        for (let i = 0; i < 20 && !this.days.size; i++) await new Promise((r) => setTimeout(r, 500)); // fixtures first
        await this.pollPolymarket();
      }),
    );
    this.stops.push(loop(SUMMARY_TICK_MS, () => this.pollSummaries()));
    this.stops.push(loop(this.cfg.pollPricesMs, () => this.pollPrices()));
  }

  stop() {
    this.stops.forEach((s) => s());
    this.stops = [];
  }

  async pollScoreboards(now = Date.now()) {
    await this.resolveLeagues();
    const window = boardDays(now);
    for (const d of [...this.days.keys()]) if (!window.includes(d)) this.days.delete(d);
    const today = espnDay(now);
    let changed = false;
    let fast = false;
    for (const day of window) {
      const have = this.days.get(day);
      // A match that runs past midnight stays on the day it kicked off, so look at the matches, not the date.
      const hot = !!have?.cores.some((c) => needsFastPoll(this.hub.cores.get(c.id) ?? c, now) || needsFastPoll(c, now));
      fast ||= hot;
      const every = hot ? 0 : day === today ? IDLE_TODAY_MS : OTHER_DAY_MS;
      if (have && now - have.at < every - 1_000) continue;
      const cores = await this.fetchDay(day, have?.cores ?? [], now);
      if (!cores) continue;
      this.days.set(day, { cores, at: now });
      changed = true;
    }
    this.espn.scoreboardFeed.expect(fast ? this.cfg.pollScoreboardMs : IDLE_TODAY_MS);
    if (!changed) return;
    const byId = new Map<string, MatchCore>();
    for (const { cores } of this.days.values()) for (const c of cores) if (inWindow(c, now)) byId.set(c.id, c);
    // One day (or league) can be fresh while another still holds rows from before an outage.
    this.hub.setFixtures([...byId.values()], Date.now(), this.handedOver);
    for (const c of byId.values()) this.handedOver.add(c);
    for (const id of [...this.summaryAt.keys()]) if (!this.hub.cores.has(id)) this.summaryAt.delete(id);
  }

  /** One day from the all-leagues feed, or league by league while that feed keeps failing. */
  private async fetchDay(day: string, have: MatchCore[], now: number): Promise<MatchCore[] | null> {
    try {
      const cores = await this.espn.day(day, this.leagueRefs);
      this.allFeedFails = 0;
      // An empty answer for a day that had matches is a glitch, not a cancelled day.
      if (!cores.length && have.length) console.warn(`[poll] ESPN returned no matches for ${day}; keeping ${have.length}`);
      return cores.length || !have.length ? cores : null;
    } catch (e) {
      if (!(e instanceof BackoffError)) this.allFeedFails++;
      logErr(`scoreboard ${day}`, e);
    }
    // Told to slow down: asking the same host league by league would ignore that.
    if (this.espn.scoreboardFeed.rateLimited()) return null;
    if (this.allFeedFails < ALL_FEED_FAILS || (now - this.fallbackAt < FALLBACK_MS && this.fallbackAt !== now)) return null;
    this.fallbackAt = now;
    const out = new Map(have.map((c) => [c.id, c]));
    let ok = 0;
    for (const { slug } of this.leagueRefs.values()) {
      try {
        for (const c of await this.espn.leagueDay(slug, day)) out.set(c.id, c);
        ok++;
      } catch (e) {
        logErr(`scoreboard ${slug} ${day}`, e); // other leagues carry on
      }
    }
    if (ok) this.espn.scoreboardFeed.lastOk = Date.now(); // the board is fresh, whichever way it came
    return ok ? [...out.values()] : null;
  }

  /** Look up the numeric ESPN id of configured leagues that aren't built in. */
  private async resolveLeagues() {
    for (const slug of [...this.unresolved]) {
      try {
        const l = await this.espn.league(slug);
        if (!l) throw new Error('no league id in response');
        this.leagueRefs.set(l.id, { slug, name: l.name });
        this.unresolved = this.unresolved.filter((s) => s !== slug);
        this.days.clear(); // refetch with the new league included
      } catch (e) {
        logErr(`league ${slug}`, e);
      }
    }
  }

  async pollPolymarket(now = Date.now()) {
    const onBoard = new Set([...this.hub.cores.values()].map((c) => c.league));
    // Leagues with a fixture on the board first; the others are only checked now and then.
    const leagues = this.cfg.leagues.filter((l) => l.polymarket).sort((a, b) => Number(onBoard.has(b.espn)) - Number(onBoard.has(a.espn)));
    for (const l of leagues) {
      const code = l.polymarket!;
      if (!onBoard.has(l.espn) && now - (this.codeAt.get(code) ?? 0) < IDLE_LEAGUE_MS) continue;
      try {
        this.hub.setGames(code, await this.poly.gamesFor(code));
        this.codeAt.set(code, now);
      } catch (e) {
        logErr(`polymarket ${code}`, e);
      }
    }
  }

  async pollSummaries(now = Date.now()) {
    const cores = [...this.hub.cores.values()];
    const rank = new Map(
      cores
        .filter((c) => c.state === 'in')
        .sort((a, b) => this.hub.volumeOf(b.id) - this.hub.volumeOf(a.id))
        .map((c, i) => [c.id, i]),
    );
    let fastest: number | null = null;
    const due: { m: MatchCore; late: number }[] = [];
    for (const m of cores) {
      const ended = m.state === 'post' ? this.hub.stateChangedAt(m.id) : null;
      const every = summaryInterval(
        m,
        {
          viewed: this.hub.isViewed(m.id, now),
          hasDetail: this.summaryAt.has(m.id),
          needsDetail: this.hub.needsDetail(m.id, now),
          rank: rank.get(m.id) ?? Infinity,
          endedMsAgo: ended == null ? null : now - ended,
        },
        this.cfg.pollSummaryMs,
      );
      if (every == null) continue;
      if (m.state === 'in') fastest = Math.min(fastest ?? Infinity, every);
      const late = now - (this.summaryAt.get(m.id) ?? 0) - every;
      if (late >= 0 && !this.summaryBusy.has(m.id)) due.push({ m, late: late / every });
    }
    this.espn.summaryFeed.expect(fastest);
    due.sort((a, b) => b.late - a.late);
    // Small concurrency cap so a busy evening doesn't burst ESPN.
    const worker = async () => {
      for (let d = due.shift(); d; d = due.shift()) {
        const { m } = d;
        this.summaryBusy.add(m.id);
        this.summaryAt.set(m.id, Date.now());
        try {
          const s = await this.espn.summary(m.league, m.id);
          this.hub.setSummary(m.id, { ...s, core: s.status ? statusFields(s.status) : undefined });
        } catch (e) {
          logErr(`summary ${m.id}`, e);
        } finally {
          this.summaryBusy.delete(m.id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SUMMARY_WORKERS, due.length) }, worker));
  }

  async pollPrices() {
    const tokens = this.hub.priceTokens();
    this.poly.clob.expect(tokens.length ? this.cfg.pollPricesMs : null);
    if (!tokens.length) return;
    try {
      this.hub.setMidpoints(await this.poly.midpoints(tokens));
    } catch (e) {
      logErr('midpoints', e);
    }
  }
}
