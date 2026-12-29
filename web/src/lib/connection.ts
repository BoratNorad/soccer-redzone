// Pure connection logic for the live feed (no browser APIs, so it can be unit-tested).

/**
 * connecting    first load, just started
 * waking        no answer for a while: the server is probably asleep (free hosting plan)
 * live          connected and the board is fresh
 * reconnecting  we have a board, but it can no longer be trusted as current
 * offline       the browser says there is no network
 */
export type ConnPhase = 'connecting' | 'waking' | 'live' | 'reconnecting' | 'offline';

/** A dropped connection shorter than this isn't worth telling the viewer about. */
export const GRACE_MS = 4_000;
/** Down this long after having worked: the server has most likely gone to sleep. */
export const ASLEEP_AFTER_MS = 20_000;
/** The server normally pushes a board every ~30s. After this much silence, open a new connection. */
export const SILENCE_RESYNC_MS = 75_000;
/** A board older than this is never shown as live. */
export const STALE_BOARD_MS = 110_000;
/** Give up on a connection attempt that gets no answer, and start another. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** Tab hidden longer than this: always resync when it comes back. */
export const HIDDEN_RESYNC_MS = 10_000;

export interface ConnInfo {
  connected: boolean; // the current connection has said hello
  everConnected: boolean;
  downSince: number; // local time the current outage (or first attempt) began
  boardAgeMs: number | null; // age of the newest board by the server's clock
  online: boolean;
}

export function connPhase(c: ConnInfo, now: number): ConnPhase {
  const down = c.connected ? 0 : Math.max(0, now - c.downSince);
  if (!c.connected && !c.online) return 'offline';
  if (!c.everConnected) return down < GRACE_MS ? 'connecting' : 'waking';
  const fresh = c.boardAgeMs == null || c.boardAgeMs <= STALE_BOARD_MS;
  if (fresh && down < GRACE_MS) return 'live';
  return down > ASLEEP_AFTER_MS ? 'waking' : 'reconnecting';
}

/** 1s, 2s, 4s, 8s, then every 10s. */
export function retryDelay(attempt: number): number {
  return Math.min(10_000, 1000 * 2 ** Math.max(0, attempt));
}

/** Should a tab that just became visible throw its connection away and resync? */
export function shouldResync(o: { connected: boolean; hiddenMs: number; silenceMs: number }): boolean {
  return !o.connected || o.hiddenMs >= HIDDEN_RESYNC_MS || o.silenceMs >= 35_000;
}
