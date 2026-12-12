import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Crest } from '../components/common';
import { Commentary, Lineups, Stats, Timeline } from '../components/Panels';
import { ProbChart } from '../components/ProbChart';
import { StreamEmbed } from '../components/StreamEmbed';
import { useFeedCtx, withSim } from '../lib/feed';
import { fmtVolume, pct, statusText } from '../lib/format';

export function Gamecast() {
  const { id } = useParams();
  const feed = useFeedCtx();
  const [streamIdx, setStreamIdx] = useState(0);
  const [muted, setMuted] = useState(true);
  const m = feed.board?.matches.find((x) => x.id === id);
  const d = feed.detail?.id === id ? feed.detail : null;

  if (!feed.board) return <div className="page"><div className="empty">Loading…</div></div>;
  if (!m)
    return (
      <div className="page">
        <div className="empty">
          Match not found — it may have dropped off today’s scoreboard. <Link to={withSim('/')}>Back to the board</Link>
        </div>
      </div>
    );

  const stream = m.streams[Math.min(streamIdx, m.streams.length - 1)];
  const p = m.market?.probs;
  return (
    <div className="page">
      <div className="scorehead">
        <div className="side home">
          <Crest team={m.home} />
          <span>{m.home.name}</span>
        </div>
        <div className="center">
          <div className="big tabular">{m.state === 'pre' ? 'vs' : `${m.home.score} – ${m.away.score}`}</div>
          <div className={`clock ${m.state}`}>
            {m.state === 'in' && <span className="live-dot" style={{ background: '#fff' }} />}
            {statusText(m)}
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            {m.leagueName}
            {m.market && (
              <>
                {' · '}
                <a href={m.market.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>
                  {fmtVolume(m.market.volume24h)} 24h on Polymarket
                </a>
              </>
            )}
          </div>
          {p && (
            <div className="small tabular" style={{ marginTop: 4 }}>
              <span style={{ color: 'var(--series-home)' }}>■</span> {m.home.abbr} {pct(p.home)} · <span style={{ color: 'var(--series-draw)' }}>■</span> Draw {pct(p.draw)} ·{' '}
              <span style={{ color: 'var(--series-away)' }}>■</span> {m.away.abbr} {pct(p.away)}
            </div>
          )}
        </div>
        <div className="side away">
          <Crest team={m.away} />
          <span>{m.away.name}</span>
        </div>
      </div>

      <div className="gc-grid">
        <div className="gc-col">
          <div>
            {m.streams.length > 0 && (
              <div className="tabs">
                {m.streams.map((s, i) => (
                  <button key={s.id} className={`tab ${s === stream ? 'active' : ''}`} onClick={() => setStreamIdx(i)}>
                    {s.label || `Stream ${i + 1}`}
                  </button>
                ))}
                <button className="tab" onClick={() => setMuted((x) => !x)}>
                  {muted ? '🔇 Unmute' : '🔊 Mute'}
                </button>
              </div>
            )}
            <div className="player">
              {stream ? (
                <StreamEmbed url={stream.url} muted={muted} title={`${m.home.name} vs ${m.away.name}`} />
              ) : (
                <div className="player-empty">
                  <div>
                    <div style={{ fontSize: 28 }}>📺</div>
                    No stream mapped for this match.
                    <br />
                    <Link to="/admin" style={{ color: 'var(--accent-2)' }}>
                      Add one on the admin page
                    </Link>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="panel">
            <h3>Win probability (Polymarket)</h3>
            {m.market ? (
              <ProbChart history={d?.history ?? []} events={d?.timeline ?? []} homeAbbr={m.home.abbr} awayAbbr={m.away.abbr} homeTeamId={m.home.id} />
            ) : (
              <div className="muted">No Polymarket market linked to this match.</div>
            )}
          </div>
          <div className="panel">
            <h3>Play-by-play</h3>
            <Commentary items={d?.commentary ?? []} />
          </div>
        </div>
        <div className="gc-col">
          <div className="panel">
            <h3>Key events</h3>
            <Timeline events={d?.timeline ?? []} match={m} />
          </div>
          <div className="panel">
            <h3>Match stats</h3>
            <Stats stats={d?.stats ?? []} match={m} />
          </div>
          <div className="panel">
            <h3>Lineups</h3>
            <Lineups lineups={d?.lineups ?? []} />
          </div>
        </div>
      </div>
    </div>
  );
}
