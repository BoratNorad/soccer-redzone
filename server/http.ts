// fetch wrapper with per-feed health tracking and exponential backoff on errors / rate limits.
import type { FeedHealth } from '../shared/types';

export class BackoffError extends Error {
  constructor(feed: string, until: number) {
    super(`${feed} backing off until ${new Date(until).toISOString()}`);
  }
}

export class Feed {
  lastOk: number | null = null;
  lastError: string | null = null;
  failures = 0;
  backoffUntil: number | null = null;

  constructor(
    public readonly name: string,
    public readonly expectedIntervalMs: number,
    private readonly maxBackoffMs = 5 * 60_000,
  ) {}

  health(now = Date.now()): FeedHealth {
    return {
      name: this.name,
      lastOk: this.lastOk,
      lastError: this.lastError,
      // Stale once we've missed ~3 polls (or never succeeded after the first minute).
      stale: this.lastOk == null ? this.lastError != null : now - this.lastOk > this.expectedIntervalMs * 3 + 5_000,
      backoffUntil: this.backoffUntil && this.backoffUntil > now ? this.backoffUntil : null,
    };
  }

  ok() {
    this.lastOk = Date.now();
    this.failures = 0;
    this.backoffUntil = null;
    this.lastError = null;
  }

  fail(err: string, retryAfterMs?: number) {
    this.failures++;
    this.lastError = err;
    const base = Math.min(this.maxBackoffMs, 2_000 * 2 ** Math.min(this.failures - 1, 8));
    const jitter = Math.random() * 1_000;
    this.backoffUntil = Date.now() + Math.max(retryAfterMs ?? 0, base) + jitter;
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const now = Date.now();
    if (this.backoffUntil && now < this.backoffUntil) throw new BackoffError(this.name, this.backoffUntil);
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          accept: 'application/json',
          // Polymarket's /events refuses limit>50 without gzip; fetch decompresses transparently.
          'accept-encoding': 'gzip, deflate',
          'user-agent': 'soccer-redzone/1.0',
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      this.fail(`network: ${(e as Error).message}`);
      throw e;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const retryAfter = Number(res.headers.get('retry-after'));
      const retryMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
      const msg = `HTTP ${res.status} ${body.slice(0, 160)}`;
      if (res.status === 429 || res.status >= 500) this.fail(msg, retryMs);
      else {
        // 4xx other than 429: don't hammer, but don't escalate the backoff curve either.
        this.lastError = msg;
      }
      throw new Error(`${this.name}: ${msg}`);
    }
    const data = (await res.json()) as T;
    this.ok();
    return data;
  }
}
