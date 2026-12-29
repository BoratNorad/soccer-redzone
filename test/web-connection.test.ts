import { describe, expect, it } from 'vitest';
import { type ConnInfo, STALE_BOARD_MS, connPhase, retryDelay, shouldResync } from '../web/src/lib/connection';

const T = 1_000_000;
const c = (o: Partial<ConnInfo>): ConnInfo => ({ connected: false, everConnected: true, downSince: T, boardAgeMs: 1000, online: true, ...o });

describe('connPhase', () => {
  it('first load: connecting, then waking', () => {
    expect(connPhase(c({ everConnected: false, boardAgeMs: null }), T + 1000)).toBe('connecting');
    expect(connPhase(c({ everConnected: false, boardAgeMs: null }), T + 30_000)).toBe('waking');
  });
  it('ignores a blip, then reconnecting, then waking', () => {
    expect(connPhase(c({}), T + 2000)).toBe('live');
    expect(connPhase(c({}), T + 8000)).toBe('reconnecting');
    expect(connPhase(c({}), T + 40_000)).toBe('waking');
  });
  it('never calls an old board live, even on an open connection or within the grace period', () => {
    expect(connPhase(c({ connected: true, boardAgeMs: STALE_BOARD_MS + 1 }), T)).toBe('reconnecting');
    expect(connPhase(c({ boardAgeMs: 10 * 60_000 }), T + 100)).toBe('reconnecting');
  });
  it('says offline only when not connected', () => {
    expect(connPhase(c({ online: false }), T + 100)).toBe('offline');
    expect(connPhase(c({ online: false, connected: true }), T)).toBe('live');
  });
});

describe('reconnect policy', () => {
  it('backs off to 10s', () => {
    expect([0, 1, 2, 3, 4, 9].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  });
  it('resyncs a tab that was away, disconnected or silent', () => {
    expect(shouldResync({ connected: true, hiddenMs: 2000, silenceMs: 2000 })).toBe(false);
    expect(shouldResync({ connected: true, hiddenMs: 60_000, silenceMs: 2000 })).toBe(true);
    expect(shouldResync({ connected: true, hiddenMs: 2000, silenceMs: 60_000 })).toBe(true);
    expect(shouldResync({ connected: false, hiddenMs: 0, silenceMs: 0 })).toBe(true);
  });
});
