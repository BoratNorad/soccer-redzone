import { Link } from 'react-router-dom';
import type { BoardMatch, TeamSide } from '../../../shared/types';
import { type GoalFlash, countdown, dayPrefix, hasScore, offShort, offStatus } from '../lib/board';
import { withSim } from '../lib/feed';
import { fmtVolume, statusText } from '../lib/format';
import { Crest, ProbBar, Sparkline } from './common';

const FLASH_TAG = { goal: 'GOAL', missed: 'NEW SCORE', corrected: 'SCORE CORRECTED' } as const;

export function MatchCard({ m, now, flash, stale }: { m: BoardMatch; now: number; flash?: GoalFlash | null; stale?: boolean }) {
  const off = offStatus(m);
  const kick = Date.parse(m.kickoff);
  const soon = m.state === 'pre' && !off ? countdown(kick, now) : null;
  const day = m.state === 'pre' && !off ? dayPrefix(kick, now) : '';
  const live = m.state === 'in';
  const side = (team: TeamSide, which: 'home' | 'away') => {
    const hit = flash && flash.kind !== 'corrected' && flash.side === which;
    return (
      <>
        <div className={`team ${hit ? 'scored' : ''}`}>
          <Crest team={team} />
          <span>{team.name}</span>
        </div>
        {/* Keyed by score so the pop animation runs once per change. */}
        <div key={team.score} className={`score tabular ${hit ? 'scored' : ''}`}>
          {hasScore(m) ? team.score : ''}
        </div>
      </>
    );
  };
  return (
    <Link
      to={withSim(`/match/${m.id}`)}
      className={`card ${m.state} ${m.hot && !stale ? 'hot' : ''} ${flash ? `flash ${flash.kind}` : ''} ${off ? 'off' : ''}`}
    >
      <div className="card-top">
        <span className={`status ${m.state}`}>
          {live && <span className="live-dot" />}
          {day && `${day} `}
          {statusText(m)}
        </span>
        {soon && <span className="countdown">{soon}</span>}
        {flash && <span className={`badge-goal ${flash.kind}`}>{FLASH_TAG[flash.kind]}</span>}
        {m.hot && !stale && (
          <span className="badge-hot" title={`Win probability moved ${m.swing5m} points in the last 5 minutes`}>
            🔥 HOT
          </span>
        )}
        <span className="league">{m.leagueName}</span>
        {m.streams.length > 0 && (
          <span role="img" aria-label="Stream available" title={`${m.streams.length} stream(s) mapped`}>
            📺
          </span>
        )}
        {m.volumeRank && (
          <span className="rank" title="Rank by Polymarket 24h volume">
            #{m.volumeRank}
          </span>
        )}
      </div>
      <div className="teams">
        {side(m.home, 'home')}
        {side(m.away, 'away')}
      </div>
      {m.market ? (
        <div className="card-bottom">
          <div className="volume tabular">
            {fmtVolume(m.market.volume24h)}
            <small>24H VOL</small>
          </div>
          <ProbBar m={m} />
          {live && <Sparkline points={m.spark} label={m.home.abbr} />}
        </div>
      ) : (
        <div className="card-bottom">
          <span className="no-market">No Polymarket market</span>
        </div>
      )}
      {m.state !== 'pre' && (flash?.label || m.lastEvent) && (
        <div className={`lastevent ${flash?.label ? 'goal' : ''}`}>{flash?.label ?? `Latest: ${m.lastEvent}`}</div>
      )}
    </Link>
  );
}

/** One-line card for finished matches. */
export function ResultRow({ m }: { m: BoardMatch }) {
  const h = m.home.score;
  const a = m.away.score;
  const off = offStatus(m);
  return (
    <Link to={withSim(`/match/${m.id}`)} className="result">
      <span className="result-status">
        {off ? (
          <>
            <span className="long">{off}</span>
            <span className="short">{offShort(off)}</span>
          </>
        ) : (
          statusText(m)
        )}
      </span>
      <span className={`result-team home ${h > a ? 'won' : ''}`}>{m.home.name}</span>
      <b className="tabular">{hasScore(m) ? `${h}–${a}` : 'v'}</b>
      <span className={`result-team ${a > h ? 'won' : ''}`}>{m.away.name}</span>
      <span className="result-league">{m.leagueName}</span>
    </Link>
  );
}
