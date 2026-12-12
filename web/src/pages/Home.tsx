import { Link } from 'react-router-dom';
import type { BoardPayload } from '../../../shared/types';
import { MatchCard } from '../components/MatchCard';
import { isSim } from '../lib/feed';

export function Home({ board }: { board: BoardPayload | null }) {
  if (!board) return <div className="page"><div className="empty">Loading today’s matches…</div></div>;
  const live = board.matches.filter((m) => m.state === 'in');
  const upcoming = board.matches.filter((m) => m.state === 'pre');
  const done = board.matches.filter((m) => m.state === 'post');
  return (
    <div className="page">
      <div className="section-title">
        <span className="live-dot" /> Live now <span className="count">{live.length}</span>
        <span className="muted small" style={{ marginLeft: 'auto', textTransform: 'none', letterSpacing: 0 }}>
          Sorted by Polymarket 24h volume
        </span>
      </div>
      {live.length ? (
        <div className="grid">{live.map((m) => <MatchCard key={m.id} m={m} />)}</div>
      ) : (
        <div className="empty">
          No live matches right now.{' '}
          {!isSim() && (
            <>
              Try the <a href="/?sim=1" style={{ color: 'var(--accent-2)' }}>simulation replay</a> or{' '}
              <Link to="/redzone?sim=1" style={{ color: 'var(--accent-2)' }}>RedZone sim</Link>.
            </>
          )}
        </div>
      )}
      <div className="section-title">
        Upcoming today <span className="count">{upcoming.length}</span>
      </div>
      {upcoming.length ? <div className="grid">{upcoming.map((m) => <MatchCard key={m.id} m={m} />)}</div> : <div className="empty">Nothing else scheduled today.</div>}
      {done.length > 0 && (
        <>
          <div className="section-title">
            Full time <span className="count">{done.length}</span>
          </div>
          <div className="grid">{done.map((m) => <MatchCard key={m.id} m={m} />)}</div>
        </>
      )}
    </div>
  );
}
