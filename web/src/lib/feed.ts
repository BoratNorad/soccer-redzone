// SSE client: one EventSource per page. We manage reconnects ourselves because the browser
// gives up for good on an HTTP error (what a sleeping server returns), and because a phone
// that suspended the tab can leave a dead connection that still looks open.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { BoardPayload, MatchDetail, Trigger } from '../../../shared/types';
import { type ScoreChanges, diffScores } from './board';
import { CONNECT_TIMEOUT_MS, type ConnPhase, SILENCE_RESYNC_MS, connPhase, retryDelay, shouldResync } from './connection';

export interface RzSettings {
  minDwellSec: number;
  switchThreshold: number;
  hotThreshold: number;
  halfLifeSec: number;
  goalFreshSec: number;
}

export interface FeedState {
  board: BoardPayload | null;
  triggers: Trigger[];
  detail: MatchDetail | null;
  settings: RzSettings | null;
  /** True only while the board on screen is current. */
  connected: boolean;
  phase: ConnPhase;
  /** Local time the current outage (or the first connection attempt) began. */
  downSince: number;
  /** Goes up every time a connection is (re)established. */
  epoch: number;
  /** Matches whose score changed recently. */
  scoreChanges: ScoreChanges;
  /** Matches with something the viewer's stream has not shown yet (see spoilers.ts). */
  spoiled?: ReadonlySet<string>;
  clockOffset: number; // server time - local time
}

export function isSim(): boolean {
  return new URLSearchParams(window.location.search).get('sim') === '1';
}

/** Keep ?sim=1 on internal links. */
export function withSim(path: string): string {
  if (!isSim()) return path;
  return path + (path.includes('?') ? '&' : '?') + 'sim=1';
}

export function useFeed(opts: { match?: string | null } = {}): FeedState & { serverNow: () => number; retry: () => void } {
  const [state, setState] = useState<FeedState>(() => ({
    board: null,
    triggers: [],
    detail: null,
    settings: null,
    connected: false,
    phase: 'connecting',
    downSince: Date.now(),
    epoch: 0,
    scoreChanges: {},
    clockOffset: 0,
  }));
  const offsetRef = useRef(0);
  // Survives a change of match, which opens a new connection.
  const conn = useRef({ connected: false, everConnected: false, downSince: Date.now(), lastMsgAt: 0, boardNow: null as number | null });
  const reopen = useRef<() => void>(() => {});
  const sim = isSim();

  useEffect(() => {
    const c = conn.current;
    const params = new URLSearchParams();
    if (sim) params.set('sim', '1');
    if (opts.match) params.set('match', opts.match);

    let es: EventSource | null = null;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;

    /** Recompute what we may claim about the data; re-render only if that changed. */
    const evaluate = () => {
      const now = Date.now();
      const phase = connPhase(
        {
          connected: c.connected,
          everConnected: c.everConnected,
          downSince: c.downSince,
          boardAgeMs: c.boardNow == null ? null : now + offsetRef.current - c.boardNow,
          online: navigator.onLine !== false,
        },
        now,
      );
      setState((s) => (s.phase === phase && s.downSince === c.downSince ? s : { ...s, phase, connected: phase === 'live', downSince: c.downSince }));
    };

    const markDown = () => {
      if (c.connected) c.downSince = Date.now();
      c.connected = false;
    };

    const fail = () => {
      es?.close();
      es = null;
      clearTimeout(connectTimer);
      clearTimeout(retryTimer);
      markDown();
      retryTimer = setTimeout(open, retryDelay(attempt++));
      evaluate();
    };

    const open = () => {
      clearTimeout(connectTimer);
      clearTimeout(retryTimer);
      es?.close();
      markDown();
      const cur = new EventSource(`/api/stream?${params}`);
      es = cur;
      connectTimer = setTimeout(fail, CONNECT_TIMEOUT_MS);
      const on = <T,>(name: string, fn: (data: T) => void) =>
        cur.addEventListener(name, (ev) => {
          if (es !== cur) return;
          c.lastMsgAt = Date.now();
          try {
            fn(JSON.parse((ev as MessageEvent).data) as T);
          } catch (e) {
            console.warn('bad event', name, e);
          }
        });
      on<{ now: number; settings: { redzone: RzSettings } }>('hello', (h) => {
        clearTimeout(connectTimer);
        attempt = 0;
        c.connected = true;
        c.everConnected = true;
        offsetRef.current = h.now - Date.now();
        setState((s) => ({ ...s, clockOffset: offsetRef.current, settings: h.settings.redzone, epoch: s.epoch + 1 }));
        // The phase is settled by the board that follows right behind.
      });
      on<BoardPayload>('board', (board) => {
        c.boardNow = board.now;
        setState((s) => ({ ...s, board, scoreChanges: diffScores(s.board, board, s.scoreChanges) }));
        evaluate();
      });
      on<Trigger[]>('triggers', (list) => setState((s) => ({ ...s, triggers: mergeTriggers([], list, offsetRef.current) })));
      on<Trigger>('trigger', (t) => setState((s) => ({ ...s, triggers: mergeTriggers(s.triggers, [t], offsetRef.current) })));
      on<MatchDetail | null>('detail', (detail) => setState((s) => ({ ...s, detail })));
      on('reset', () => setState((s) => ({ ...s, triggers: [], detail: null, scoreChanges: {} })));
      cur.onerror = () => {
        if (es === cur) fail();
      };
      evaluate();
    };

    const openNow = () => {
      attempt = 0;
      open();
    };
    reopen.current = openNow;

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      const now = Date.now();
      const resync = shouldResync({ connected: c.connected, hiddenMs: hiddenAt == null ? 0 : now - hiddenAt, silenceMs: now - c.lastMsgAt });
      hiddenAt = null;
      evaluate(); // old numbers must stop looking live before the new ones arrive
      if (resync) openNow();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) openNow();
    };

    const tick = setInterval(() => {
      if (c.connected && Date.now() - c.lastMsgAt > SILENCE_RESYNC_MS) openNow();
      else evaluate();
    }, 1000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', openNow);
    window.addEventListener('offline', evaluate);
    openNow();

    return () => {
      const old = es;
      es = null;
      old?.close();
      clearTimeout(retryTimer);
      clearTimeout(connectTimer);
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', openNow);
      window.removeEventListener('offline', evaluate);
    };
  }, [sim, opts.match]);

  const retry = useCallback(() => reopen.current(), []);
  return { ...state, serverNow: () => Date.now() + offsetRef.current, retry };
}

function mergeTriggers(prev: Trigger[], add: Trigger[], offset: number): Trigger[] {
  const byId = new Map(prev.map((t) => [t.id, t]));
  for (const t of add) byId.set(t.id, t); // relabels (goal scorer arrives later) replace
  const cutoff = Date.now() + offset - 3 * 3600_000;
  return [...byId.values()].filter((t) => t.at > cutoff).sort((a, b) => a.at - b.at);
}

/** Re-render every `ms`, for countdowns and "x ago" labels. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(iv);
  }, [ms]);
  return now;
}

export type Feed = ReturnType<typeof useFeed>;
export const FeedContext = createContext<Feed | null>(null);
export function useFeedCtx(): Feed {
  const f = useContext(FeedContext);
  if (!f) throw new Error('FeedContext missing');
  return f;
}
