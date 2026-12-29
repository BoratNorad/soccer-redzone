import { type ReactNode, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BoardMatch } from '../../../shared/types';
import { FirstLoad } from '../components/common';
import { MatchCard, ResultRow } from '../components/MatchCard';
import { WatchButton } from '../components/WatchButton';
import { type UpcomingSort, filterByLeague, goalFlash, groupBoard, leagueOptions, scoresDelayed, serverStarting } from '../lib/board';
import { isSim, useFeedCtx, useNow } from '../lib/feed';
import { isStringArray, usePref } from '../lib/prefs';

/** More finished matches than this start collapsed (while there is something else to see). */
const COLLAPSE_RESULTS_OVER = 6;

const isSort = (v: unknown): v is UpcomingSort => v === 'volume' || v === 'kickoff';

export function Home() {
  const feed = useFeedCtx();
  const local = useNow(5000);
  const now = local + feed.clockOffset;
  const [picked, setPicked] = usePref<string[]>('srz-leagues', [], isStringArray);
  const [sort, setSort] = usePref<UpcomingSort>('srz-upcoming-sort', 'volume', isSort);
  const [showResults, setShowResults] = useState<boolean | null>(null);
  const board = feed.board;
  if (!board) return <FirstLoad feed={feed} />;

  if (serverStarting(board)) {
    const err = board.feeds.find((f) => f.name === 'ESPN scores')?.lastError;
    return (
      <div className="page">
        <div className="first-load" role="status">
          <span className="spinner big" aria-hidden />
          <b>{err ? 'The scores service isn’t answering' : 'Fetching today’s matches'}</b>
          <span className="muted">
            {err ? 'The server is up and keeps retrying ESPN. Matches appear here as soon as it answers.' : 'The server just started. The board fills in within a few seconds.'}
          </span>
        </div>
      </div>
    );
  }

  const stale = feed.phase !== 'live' || scoresDelayed(board);
  const options = leagueOptions(board.matches);
  // Leagues with no matches today stay remembered but don't filter anything out.
  const active = picked.filter((l) => options.some((o) => o.league === l));
  const matches = filterByLeague(board.matches, active);
  const hiddenLive = board.matches.filter((m) => m.state === 'in').length - matches.filter((m) => m.state === 'in').length;
  const g = groupBoard(matches, now, sort);
  const doneCount = g.results.reduce((n, d) => n + d.matches.length, 0);
  const upcomingCount = g.soon.length + g.later.reduce((n, d) => n + d.matches.length, 0);
  const resultsOpen = showResults ?? (doneCount <= COLLAPSE_RESULTS_OVER || !(g.live.length || upcomingCount));

  const toggle = (league: string) => {
    const next = active.includes(league) ? active.filter((l) => l !== league) : [...active, league];
    setPicked(next.length === options.length ? [] : next);
  };
  const cards = (list: BoardMatch[]) => (
    <div className="grid">
      {list.map((m) => (
        <div key={m.id} className="card-cell">
          <MatchCard m={m} now={now} stale={stale} flash={goalFlash(m.id, feed.scoreChanges, feed.triggers, now)} />
          <WatchButton m={m} />
        </div>
      ))}
    </div>
  );
  const flashes = g.live.map((m) => [m, goalFlash(m.id, feed.scoreChanges, feed.triggers, now)] as const).filter(([, f]) => f?.kind === 'goal');

  return (
    <div className="page board">
      <h1 className="sr-only">Match board</h1>
      <div className="sr-only" aria-live="polite">
        {!stale && flashes.map(([m]) => `Goal. ${m.home.name} ${m.home.score}, ${m.away.name} ${m.away.score}. `)}
      </div>
      {options.length > 1 && (
        <div className="league-bar" role="group" aria-label="Filter by league">
          <button className="chip" aria-pressed={!active.length} onClick={() => setPicked([])}>
            All <span className="count">{board.matches.length}</span>
          </button>
          {options.map((o) => (
            <button key={o.league} className="chip" aria-pressed={active.includes(o.league)} onClick={() => toggle(o.league)}>
              {o.live > 0 && <span className="live-dot" />}
              {o.label} <span className="count">{o.total}</span>
            </button>
          ))}
        </div>
      )}

      <Section
        title={stale && g.live.length ? 'In play at last update' : 'Live now'}
        count={g.live.length}
        dot={g.live.length > 0}
        aside={
          hiddenLive > 0 ? (
            <button className="link" onClick={() => setPicked([])}>
              {hiddenLive} more live in other leagues
            </button>
          ) : (
            !stale && g.live.length > 1 && 'Biggest Polymarket volume first'
          )
        }
      >
        {g.live.length ? (
          cards(g.live)
        ) : (
          <div className="empty slim">
            {active.length && hiddenLive ? 'No live matches in the leagues you picked.' : 'No live matches right now.'}
            {!isSim() && !hiddenLive && !upcomingCount && (
              <>
                {' '}
                Try the <a href="/?sim=1">simulation replay</a> or <Link to="/redzone?sim=1">RedZone sim</Link>.
              </>
            )}
          </div>
        )}
      </Section>

      {g.soon.length > 0 && (
        <Section title="Starting soon" count={g.soon.length}>
          {cards(g.soon)}
        </Section>
      )}

      {g.later.map((d, i) => (
        <Section
          key={d.key}
          title={d.label === 'Today' ? (g.live.length || g.soon.length ? 'Later today' : 'Today') : d.label}
          count={d.matches.length}
          aside={
            i === 0 && (
              <span className="sort" role="group" aria-label="Sort upcoming matches">
                {(['volume', 'kickoff'] as const).map((s) => (
                  <button key={s} aria-pressed={sort === s} onClick={() => setSort(s)}>
                    {s === 'volume' ? 'Volume' : 'Kickoff'}
                  </button>
                ))}
              </span>
            )
          }
        >
          {cards(d.matches)}
        </Section>
      ))}
      {upcomingCount === 0 && <div className="empty slim">Nothing else scheduled{active.length ? ' in the leagues you picked' : ''}.</div>}

      {g.off.length > 0 && (
        <Section title="Called off" count={g.off.length}>
          <div className="results">
            {g.off.map((m) => (
              <ResultRow key={m.id} m={m} />
            ))}
          </div>
        </Section>
      )}

      {doneCount > 0 && (
        <Section
          title="Results"
          count={doneCount}
          aside={
            doneCount > COLLAPSE_RESULTS_OVER && (
              <button className="link" aria-expanded={resultsOpen} onClick={() => setShowResults(!resultsOpen)}>
                {resultsOpen ? 'Hide results' : `Show all ${doneCount}`}
              </button>
            )
          }
        >
          {resultsOpen &&
            g.results.map((d) => (
              <div key={d.key} className="result-day">
                <h3>{d.label}</h3>
                <div className="results">
                  {d.matches.map((m) => (
                    <ResultRow key={m.id} m={m} />
                  ))}
                </div>
              </div>
            ))}
        </Section>
      )}
    </div>
  );
}

function Section({ title, count, dot, aside, children }: { title: string; count: number; dot?: boolean; aside?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="section-title">
        {dot && <span className="live-dot" />}
        <h2>
          {title} <span className="count">{count}</span>
        </h2>
        {aside && <span className="aside">{aside}</span>}
      </div>
      {children}
    </section>
  );
}
