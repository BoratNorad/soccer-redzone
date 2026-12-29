// fetch wrapper with per-feed health tracking and exponential backoff on errors / rate limits.
// Backoff is per key (a league, a match, ...) so one broken league or match can't stop the others;
// rate limits, blocks and several failures in a row back off the whole feed.
import type { FeedHealth } from '../shared/types';

export class BackoffError extends Error {
  constructor(feed: string, until: number) {
    super(`${feed} backing off until ${new Date(until).toISOString()}`);
  }
}

interface KeyState {
  failures: number;
  until: number;
  error: string;
}

const FEED_WIDE_AFTER = 3; // different keys failing with no success in between pause the whole feed

/** Retry-After is either seconds or an HTTP date. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const sec = Number(header);
  const ms = Number.isFinite(sec) ? sec * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export class Feed {
  lastOk: number | null = null;
  failures = 0; // consecutive failures over all keys
  private failedKeys = new Set<string>(); // since the last success
  private wideFailures = 0;
  backoffUntil: number | null = null; // whole feed
  private limitedUntil = 0;
  private feedError: string | null = null;
  private keys = new Map<string, KeyState>();
  private activeSince: number | null = Date.now();

  constructor(
    public readonly name: string,
    public expectedIntervalMs: number,
    private readonly maxBackoffMs = 5 * 60_000,
  ) {}

  get lastError(): string | null {
    return this.feedError ?? [...this.keys.values()].at(-1)?.error ?? null;
  }

  /** Were we told to slow down (429), and is that wait still running? */
  rateLimited(now = Date.now()): boolean {
    return now < this.limitedUntil;
  }

  /** Tell the feed how often it is being polled right now; null = nothing to poll, so it can't be stale. */
  expect(intervalMs: number | null, now = Date.now()) {
    if (intervalMs == null) this.activeSince = null;
    else {
      this.activeSince ??= now;
      this.expectedIntervalMs = intervalMs;
    }
  }

  health(now = Date.now()): FeedHealth {
    const waits = [...this.keys.values()].map((k) => k.until);
    const until = Math.max(this.backoffUntil ?? 0, this.failures > 0 && waits.length ? Math.max(...waits) : 0);
    // Stale once we've missed ~3 polls (or never succeeded and something failed).
    const since = Math.max(this.lastOk ?? 0, this.activeSince ?? 0);
    const late = now - since > this.expectedIntervalMs * 3 + 5_000;
    return {
      name: this.name,
      lastOk: this.lastOk,
      lastError: this.lastError,
      stale: this.activeSince == null ? false : this.lastOk == null ? this.lastError != null || late : late,
      backoffUntil: until > now ? until : null,
    };
  }

  ok(key = '') {
    this.lastOk = Date.now();
    this.failures = 0;
    this.failedKeys.clear();
    this.wideFailures = 0;
    this.backoffUntil = null;
    this.feedError = null;
    this.keys.delete(key);
  }

  private delay(failures: number, retryMs = 0) {
    const base = Math.min(this.maxBackoffMs, 2_000 * 2 ** Math.min(failures - 1, 8));
    return Date.now() + Math.max(retryMs, base) + Math.random() * 1_000;
  }

  fail(err: string, key = '', opts: { wide?: boolean; retryMs?: number } = {}) {
    this.failures++;
    const k = this.keys.get(key) ?? { failures: 0, until: 0, error: '' };
    k.failures++;
    k.error = err;
    k.until = this.delay(k.failures, opts.retryMs);
    this.keys.delete(key); // re-insert last: lastError reports the newest
    this.keys.set(key, k);
    if (this.keys.size > 200) this.keys.delete(this.keys.keys().next().value!);
    this.failedKeys.add(key);
    if (opts.wide || this.failedKeys.size >= FEED_WIDE_AFTER) {
      this.feedError = err;
      this.backoffUntil = this.delay(++this.wideFailures, opts.retryMs);
    }
  }

  async json<T>(url: string, init: RequestInit = {}, key = ''): Promise<T> {
    const now = Date.now();
    const until = Math.max(this.backoffUntil ?? 0, this.keys.get(key)?.until ?? 0);
    if (now < until) throw new BackoffError(this.name, until);
    let res: Response;
    let text: string;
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
      text = await res.text(); // the body can time out too
    } catch (e) {
      this.fail(`network: ${(e as Error).message}`, key);
      throw e;
    }
    if (!res.ok) {
      const msg = `HTTP ${res.status} ${text.slice(0, 160)}`;
      // 429 and 403 are about us, not about this URL: pause everything. Other 4xx/5xx only pause
      // this key, with growing delays, so a wrong league slug isn't requested forever.
      this.fail(msg, key, { wide: res.status === 429 || res.status === 403, retryMs: retryAfterMs(res.headers.get('retry-after')) });
      if (res.status === 429) this.limitedUntil = this.backoffUntil ?? 0;
      throw new Error(`${this.name}: ${msg}`);
    }
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      this.fail(`not JSON: ${text.slice(0, 80)}`, key);
      throw new Error(`${this.name}: response is not JSON`);
    }
    this.ok(key);
    return data;
  }
}
