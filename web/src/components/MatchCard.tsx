import { Link } from 'react-router-dom';
import type { BoardMatch } from '../../../shared/types';
import { withSim } from '../lib/feed';
import { fmtVolume, statusText } from '../lib/format';
import { Crest, ProbBar, Sparkline } from './common';

export function MatchCard({ m }: { m: BoardMatch }) {
  return (
    <Link to={withSim(`/match/${m.id}`)} className={`card ${m.state} ${m.hot ? 'hot' : ''}`}>
      <div className="card-top">
        <span className={`status ${m.state}`}>
          {m.state === 'in' && <span className="live-dot" />}
          {statusText(m)}
        </span>
        {m.hot && (
          <span className="badge-hot" title={`Win probability moved ${m.swing5m} points in the last 5 minutes`}>
            🔥 HOT
          </span>
        )}
        <span className="league">{m.leagueName}</span>
        {m.streams.length > 0 && <span title={`${m.streams.length} stream(s) mapped`}>📺</span>}
        {m.volumeRank && <span className="rank">#{m.volumeRank}</span>}
      </div>
      <div className="teams">
        <div className="team">
          <Crest team={m.home} />
          <span>{m.home.name}</span>
        </div>
        <div className="score tabular">{m.state === 'pre' ? '' : m.home.score}</div>
        <div className="team">
          <Crest team={m.away} />
          <span>{m.away.name}</span>
        </div>
        <div className="score tabular">{m.state === 'pre' ? '' : m.away.score}</div>
      </div>
      <div className="card-bottom">
        <div className="volume tabular">
          {fmtVolume(m.market?.volume24h)}
          <small>24H VOL</small>
        </div>
        <ProbBar m={m} />
        {m.state === 'in' && m.market && <Sparkline points={m.spark} label={m.home.abbr} />}
      </div>
      {m.lastEvent && m.state !== 'pre' && <div className="lastevent">Latest: {m.lastEvent}</div>}
    </Link>
  );
}
