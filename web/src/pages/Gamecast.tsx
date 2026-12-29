import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { BoardMatch, MatchDetail } from '../../../shared/types';
import { Crest, FirstLoad, ProbBar } from '../components/common';
import { Commentary, Lineups, Stats, Timeline } from '../components/Panels';
import { ProbChart } from '../components/ProbChart';
import { StreamEmbed } from '../components/StreamEmbed';
import { countdown, dayLabel, goalFlash, hasScore, offStatus, scoresDelayed, serverStarting } from '../lib/board';
import { useFeedCtx, useNow, withSim } from '../lib/feed';
import { fmtVolume, kickoffTime, pct, statusText } from '../lib/format';

/** What an empty panel should say, given how much we can know about the match. */
function emptyTexts(m: BoardMatch, d: MatchDetail | null) {
  if (!d) return { events: 'Loading…', commentary: 'Loading…', stats: 'Loading…', lineups: 'Loading…' };
  if (!d.updatedAt && m.state === 'in') {
    const t = 'Waiting for the first update from ESPN…';
    return { events: t, commentary: t, stats: t, lineups: t };
  }
  if (!d.updatedAt) {
    const t = offStatus(m) ? 'No details: this match didn’t run to the end.' : 'No details: the server wasn’t running while this match was played.';
    return { events: t, commentary: t, stats: t, lineups: t };
  }
  return {
    events: m.state === 'post' ? 'No goals, cards or other key events were recorded.' : 'Nothing major yet. Goals, cards, VAR checks and subs show up here.',
    commentary: 'ESPN isn’t providing commentary for this match.',
    stats: 'ESPN isn’t providing stats for this match.',
    lineups: 'ESPN isn’t providing lineups for this match.',
  };
}

export function Gamecast() {
  const { id } = useParams();
  const feed = useFeedCtx();
  const now = useNow(5000) + feed.clockOffset;
  const [streamIdx, setStreamIdx] = useState(0);
  const [muted, setMuted] = useState(true);
  const m = feed.board?.matches.find((x) => x.id === id);
  const d = feed.detail?.id === id ? feed.detail : null;

  const title = m ? (hasScore(m) ? `${m.home.abbr} ${m.home.score}–${m.away.score} ${m.away.abbr} · ${statusText(m)}` : `${m.home.short} v ${m.away.short}`) : null;
  useEffect(() => {
    if (title) document.title = title;
    return () => {
      document.title = 'Soccer RedZone';
    };
  }, [title]);

  if (!feed.board) return <FirstLoad feed={feed} />;
  if (!m)
    return (
      <div className="page">
        <div className="empty">
          {serverStarting(feed.board) ? (
            'The server just started and is fetching matches…'
          ) : (
            <>
              This match isn’t on the board any more. <Link to={withSim('/')}>Back to the board</Link>
            </>
          )}
        </div>
      </div>
    );

  const stale = feed.phase !== 'live' || scoresDelayed(feed.board);
  const pre = m.state === 'pre';
  const off = offStatus(m);
  const kick = Date.parse(m.kickoff);
  const soon = pre && !off ? countdown(kick, now) : null;
  const flash = goalFlash(m.id, feed.scoreChanges, feed.triggers, now);
  const stream = m.streams[Math.min(streamIdx, m.streams.length - 1)];
  const p = m.market?.probs;
  const none = emptyTexts(m, d);
  // With no details at all, say so once instead of in every panel.
  const nothing = !pre && !!d && !d.updatedAt;
  const history = d?.history ?? [];

  const lineups = (
    <div className="panel lineups-panel">
      <h3>Lineups</h3>
      <Lineups lineups={d?.lineups ?? []} empty={pre ? 'Not announced yet. Teams usually name their lineups about an hour before kickoff.' : none.lineups} />
    </div>
  );

  return (
    <div className="page">
      <div className={`scorehead ${flash ? `flash ${flash.kind}` : ''}`}>
        <div className="side home">
          <Crest team={m.home} />
          <span>{m.home.name}</span>
        </div>
        <div className="center">
          <div className={`big tabular ${hasScore(m) ? '' : 'vs'}`} key={`${m.home.score}-${m.away.score}`}>
            {hasScore(m) ? `${m.home.score} – ${m.away.score}` : 'v'}
          </div>
          <div className={`clock ${m.state}`}>
            {m.state === 'in' && <span className="live-dot" />}
            {statusText(m)}
          </div>
          {pre && !off && (
            <div className="small muted">
              {dayLabel(kick, now)}
              {soon && <b className="countdown"> {soon === 'starting' ? 'about to start' : soon}</b>}
            </div>
          )}
          <div className="small muted">{m.leagueName}</div>
        </div>
        <div className="side away">
          <Crest team={m.away} />
          <span>{m.away.name}</span>
        </div>
        {(p || m.market) && (
          <div className="headline-odds small tabular">
            {p && (
              <>
                <span>
                  <i className="sw" style={{ background: 'var(--series-home)' }} />
                  {m.home.abbr} <b>{pct(p.home)}</b>
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--series-draw)' }} />
                  Draw <b>{pct(p.draw)}</b>
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--series-away)' }} />
                  {m.away.abbr} <b>{pct(p.away)}</b>
                </span>
              </>
            )}
            {m.market && !feed.board.sim && (
              <a href={m.market.url} target="_blank" rel="noreferrer">
                {fmtVolume(m.market.volume24h)} 24h volume on Polymarket ↗
              </a>
            )}
          </div>
        )}
        {flash && (
          <div className={`goal-strip ${flash.kind}`} role="status">
            {flash.label ?? (flash.kind === 'corrected' ? 'Score corrected' : flash.kind === 'missed' ? 'The score changed while you were away' : 'GOAL')}
          </div>
        )}
      </div>

      <div className={`gc-grid ${stale ? 'dim' : ''}`}>
        <div className="gc-col">
          {stream ? (
            <div>
              <div className="tabs">
                {m.streams.length > 1 &&
                  m.streams.map((s, i) => (
                    <button key={s.id} className={`tab ${s === stream ? 'active' : ''}`} aria-pressed={s === stream} onClick={() => setStreamIdx(i)}>
                      {s.label || `Stream ${i + 1}`}
                    </button>
                  ))}
                <button className="tab" onClick={() => setMuted((x) => !x)}>
                  {muted ? '🔇 Unmute' : '🔊 Mute'}
                </button>
              </div>
              <div className="player">
                <StreamEmbed url={stream.url} muted={muted} title={`${m.home.name} vs ${m.away.name}`} />
              </div>
            </div>
          ) : (
            m.state !== 'post' && (
              <div className="no-stream">
                <span>No stream added for this match.</span>
                <Link to={`/admin?find=${encodeURIComponent(m.id)}${feed.board.sim ? '&sim=1' : ''}`}>Add one in Admin</Link>
              </div>
            )
          )}
          <div className="panel">
            <h3>Win probability (Polymarket)</h3>
            {!m.market ? (
              <div className="panel-empty">Polymarket has no market for this match, so there are no odds to chart.</div>
            ) : history.length >= 2 ? (
              <ProbChart history={history} events={d?.timeline ?? []} homeAbbr={m.home.abbr} awayAbbr={m.away.abbr} homeTeamId={m.home.id} />
            ) : (
              <>
                {p && m.state !== 'post' && <ProbBar m={m} />}
                <div className="panel-empty">
                  {pre
                    ? 'The chart starts at kickoff.'
                    : m.state === 'post'
                      ? 'No chart: the server wasn’t tracking prices while this match was played.'
                      : 'The chart fills in as new prices arrive.'}
                </div>
              </>
            )}
          </div>
          {pre ? (
            lineups
          ) : nothing ? null : (
            <div className="panel pbp">
              <h3>Play-by-play</h3>
              <Commentary items={d?.commentary ?? []} empty={none.commentary} />
            </div>
          )}
        </div>
        <div className="gc-col">
          {pre ? (
            <div className="panel">
              <h3>{off ? 'Match status' : 'At kickoff'}</h3>
              <div className="panel-empty">
                {off ? (
                  <>
                    ESPN lists this match as <b>{off}</b>. It was due {dayLabel(kick, now).replace(/^(Today|Tomorrow|Yesterday)/, (w) => w.toLowerCase())} at {kickoffTime(m.kickoff)}.
                  </>
                ) : (
                  <>Key events, live stats and play-by-play appear here once the match starts. There’s no need to reload.</>
                )}
              </div>
            </div>
          ) : nothing ? (
            <div className="panel">
              <h3>Match details</h3>
              <div className="panel-empty">{none.events}</div>
            </div>
          ) : (
            <>
              <div className="panel">
                <h3>Key events</h3>
                <Timeline events={d?.timeline ?? []} match={m} empty={none.events} />
              </div>
              <div className="panel">
                <h3>Match stats</h3>
                <Stats stats={d?.stats ?? []} match={m} empty={none.stats} />
              </div>
              {lineups}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
