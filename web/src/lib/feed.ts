// SSE client: one EventSource per page, auto-reconnecting.
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { BoardPayload, MatchDetail, Trigger } from '../../../shared/types';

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
  connected: boolean;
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

export function useFeed(opts: { match?: string | null } = {}): FeedState & { serverNow: () => number } {
  const [state, setState] = useState<FeedState>({ board: null, triggers: [], detail: null, settings: null, connected: false, clockOffset: 0 });
  const offsetRef = useRef(0);
  const sim = isSim();

  useEffect(() => {
    const params = new URLSearchParams();
    if (sim) params.set('sim', '1');
    if (opts.match) params.set('match', opts.match);
    const es = new EventSource(`/api/stream?${params}`);
    const on = <T,>(name: string, fn: (data: T) => void) =>
      es.addEventListener(name, (ev) => {
        try {
          fn(JSON.parse((ev as MessageEvent).data) as T);
        } catch (e) {
          console.warn('bad event', name, e);
        }
      });
    on<{ now: number; settings: { redzone: RzSettings } }>('hello', (h) => {
      offsetRef.current = h.now - Date.now();
      setState((s) => ({ ...s, connected: true, clockOffset: offsetRef.current, settings: h.settings.redzone }));
    });
    on<BoardPayload>('board', (board) => setState((s) => ({ ...s, board })));
    on<Trigger[]>('triggers', (list) => setState((s) => ({ ...s, triggers: mergeTriggers([], list) })));
    on<Trigger>('trigger', (t) => setState((s) => ({ ...s, triggers: mergeTriggers(s.triggers, [t]) })));
    on<MatchDetail | null>('detail', (detail) => setState((s) => ({ ...s, detail })));
    on('reset', () => setState((s) => ({ ...s, triggers: [], detail: null })));
    es.onerror = () => setState((s) => ({ ...s, connected: false }));
    return () => es.close();
  }, [sim, opts.match]);

  return { ...state, serverNow: () => Date.now() + offsetRef.current };
}

function mergeTriggers(prev: Trigger[], add: Trigger[]): Trigger[] {
  const byId = new Map(prev.map((t) => [t.id, t]));
  for (const t of add) byId.set(t.id, t); // relabels (goal scorer arrives later) replace
  const cutoff = Date.now() - 3 * 3600_000;
  return [...byId.values()].filter((t) => t.at > cutoff).sort((a, b) => a.at - b.at);
}

export type Feed = ReturnType<typeof useFeed>;
export const FeedContext = createContext<Feed | null>(null);
export function useFeedCtx(): Feed {
  const f = useContext(FeedContext);
  if (!f) throw new Error('FeedContext missing');
  return f;
}
