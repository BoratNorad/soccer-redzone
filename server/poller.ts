// Drives the live Hub: polls ESPN scoreboards/summaries and Polymarket games/prices.
import type { AppConfig } from './config';
import { BackoffError } from './http';
import type { Hub } from './hub';
import { EspnSource, statusClock } from './sources/espn';
import { PolymarketSource } from './sources/polymarket';

function logErr(where: string, e: unknown) {
  if (e instanceof BackoffError) return; // expected while backing off
  console.warn(`[poll] ${where}: ${(e as Error).message}`);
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
  private summaryInFlight = new Set<string>();

  constructor(
    private readonly cfg: AppConfig,
    private readonly hub: Hub,
  ) {
    this.espn = new EspnSource(cfg.espnBase, cfg.pollScoreboardMs, cfg.pollSummaryMs);
    this.poly = new PolymarketSource(cfg.gammaBase, cfg.clobBase, cfg.pollPolymarketMs, cfg.pollPricesMs);
  }

  feeds() {
    return [this.espn.scoreboardFeed.health(), this.espn.summaryFeed.health(), this.poly.gamma.health(), this.poly.clob.health()];
  }

  start() {
    this.stops.push(loop(this.cfg.pollScoreboardMs, () => this.pollScoreboards()));
    this.stops.push(loop(this.cfg.pollPolymarketMs, () => this.pollPolymarket()));
    this.stops.push(loop(this.cfg.pollSummaryMs, () => this.pollSummaries()));
    this.stops.push(loop(this.cfg.pollPricesMs, () => this.pollPrices()));
  }

  stop() {
    this.stops.forEach((s) => s());
    this.stops = [];
  }

  async pollScoreboards() {
    // Sequential to stay polite; ~8 small requests every 30s.
    for (const l of this.cfg.leagues) {
      try {
        this.hub.setScoreboard(l.espn, await this.espn.scoreboard(l.espn));
      } catch (e) {
        logErr(`scoreboard ${l.espn}`, e);
      }
    }
  }

  async pollPolymarket() {
    for (const l of this.cfg.leagues) {
      if (!l.polymarket) continue;
      try {
        this.hub.setGames(l.polymarket, await this.poly.gamesFor(l.polymarket));
      } catch (e) {
        logErr(`polymarket ${l.polymarket}`, e);
      }
    }
  }

  async pollSummaries() {
    const live = this.hub.liveMatchIds();
    // Small concurrency cap so a busy Saturday doesn't burst ESPN.
    const queue = live.filter((m) => !this.summaryInFlight.has(m.id));
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        this.summaryInFlight.add(m.id);
        try {
          const s = await this.espn.summary(m.league, m.id);
          const clock = s.status ? statusClock(s.status) : undefined;
          this.hub.setSummary(m.id, { ...s, clock: clock?.clock, minute: clock?.minute });
        } catch (e) {
          logErr(`summary ${m.id}`, e);
        } finally {
          this.summaryInFlight.delete(m.id);
        }
      }
    });
    await Promise.all(workers);
  }

  async pollPrices() {
    const tokens = this.hub.priceTokens();
    if (!tokens.length) return;
    try {
      this.hub.setMidpoints(await this.poly.midpoints(tokens));
    } catch (e) {
      logErr('midpoints', e);
    }
  }
}
