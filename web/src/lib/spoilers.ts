// One filter between the feed and every page. While whip-around runs behind live, the pages must
// not show a goal before the viewer's stream does. The whip bar itself gets the unfiltered feed.
import { useMemo, useRef } from 'react';
import type { BoardMatch, MatchDetail } from '../../../shared/types';
import type { Feed } from './feed';
import { type SpoilerView, useSpoilerGuard } from './player';

export interface SafeMemory {
  matches: Map<string, BoardMatch>; // each match as it last looked with nothing to hide
  detail: MatchDetail | null;
}

export const newMemory = (): SafeMemory => ({ matches: new Map(), detail: null });

type FeedData = Pick<Feed, 'board' | 'triggers' | 'detail' | 'scoreChanges'>;

export function hideSpoilers<F extends FeedData>(feed: F, view: (m: BoardMatch) => SpoilerView, memory: SafeMemory): F & { spoiled: ReadonlySet<string> } {
  const spoiled = new Set<string>();
  const hidden = new Set<string>();
  const matches = (feed.board?.matches ?? []).map((m) => {
    const v = view(m);
    if (!v.spoiled) {
      // The score can still lag the feed when no trigger explains the change.
      const score = v.score;
      const same = !score || (score.home === m.home.score && score.away === m.away.score);
      const out = same ? m : { ...m, home: { ...m.home, score: score.home }, away: { ...m.away, score: score.away } };
      memory.matches.set(m.id, out);
      return out;
    }
    spoiled.add(m.id);
    for (const t of v.hidden) hidden.add(t.id);
    const old = memory.matches.get(m.id);
    const score = v.score ?? { home: old?.home.score ?? m.home.score, away: old?.away.score ?? m.away.score };
    return {
      ...m,
      home: { ...m.home, score: score.home },
      away: { ...m.away, score: score.away },
      // Odds, the chart and the last event give a goal away as surely as the score does.
      market: m.market && { ...m.market, probs: old?.market?.probs ?? null },
      spark: old?.spark ?? [],
      hot: false,
      swing5m: 0,
      lastEvent: old?.lastEvent,
    };
  });
  const detailSpoiled = !!feed.detail && spoiled.has(feed.detail.id);
  if (!detailSpoiled) memory.detail = feed.detail;
  const detail = detailSpoiled ? (memory.detail?.id === feed.detail!.id ? memory.detail : null) : feed.detail;
  if (!spoiled.size) return { ...feed, board: feed.board && { ...feed.board, matches }, spoiled };
  return {
    ...feed,
    board: feed.board && { ...feed.board, matches },
    triggers: feed.triggers.filter((t) => !hidden.has(t.id)),
    detail,
    scoreChanges: Object.fromEntries(Object.entries(feed.scoreChanges).filter(([id]) => !spoiled.has(id))),
    spoiled,
  };
}

export function useSafeFeed(feed: Feed): Feed {
  const guard = useSpoilerGuard();
  const memory = useRef(newMemory());
  // `guard` is a new function on every whip-around tick, so hidden events appear on time.
  return useMemo(() => hideSpoilers(feed, (m) => guard(m, feed.triggers), memory.current), [feed, guard]);
}
