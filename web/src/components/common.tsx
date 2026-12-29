import { useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import type { BoardMatch, BoardPayload, ProbPoint, TeamSide } from '../../../shared/types';
import { dayPrefix, scoresDelayed, serverStarting, tickerItems } from '../lib/board';
import type { ConnPhase } from '../lib/connection';
import { type Feed, useNow, withSim } from '../lib/feed';
import { ago, kickoffTime, pct, shortScore, statusText } from '../lib/format';

export function Crest({ team, size }: { team: Pick<TeamSide, 'logo' | 'abbr' | 'name'>; size?: number }) {
  const [broken, setBroken] = useState(false);
  const style = size ? { width: size, height: size } : undefined;
  if (!team.logo || broken)
    return (
      <span className="crest fallback" style={style} aria-hidden>
        {team.abbr.slice(0, 3)}
      </span>
    );
  return <img className="crest" style={style} src={team.logo} alt="" loading="lazy" onError={() => setBroken(true)} />;
}

/** Segmented 1X2 bar: home | draw | away, 2px gaps, with labels in text color. */
export function ProbBar({ m }: { m: BoardMatch }) {
  const p = m.market?.probs;
  if (!p) return <div className="no-market">{!m.market ? 'No Polymarket market' : m.state === 'post' ? 'Market closed' : 'No price right now'}</div>;
  const total = p.home + p.draw + p.away || 1;
  return (
    <div className="probbar" role="img" aria-label={`Win probability: ${m.home.short} ${pct(p.home)}, draw ${pct(p.draw)}, ${m.away.short} ${pct(p.away)}`}>
      <div className="probbar-track">
        <div style={{ flexGrow: p.home / total, background: 'var(--series-home)' }} />
        <div style={{ flexGrow: p.draw / total, background: 'var(--series-draw)' }} />
        <div style={{ flexGrow: p.away / total, background: 'var(--series-away)' }} />
      </div>
      <div className="probbar-labels tabular">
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
      </div>
    </div>
  );
}

/** Home-win probability during the match. Single series: no legend, end value labelled. */
export function Sparkline({ points, width = 92, height = 30, label }: { points: ProbPoint[]; width?: number; height?: number; label: string }) {
  if (points.length < 2) return <div className="spark" style={{ width }}>{points.length ? pct(points[0].home) : ''}</div>;
  const xs = points.map((_, i) => (i / (points.length - 1)) * width);
  const ys = points.map((p) => height - p.home * height);
  const d = xs.map((x, i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${ys[i].toFixed(1)}`).join('');
  const first = points[0].home;
  const last = points[points.length - 1].home;
  const delta = Math.round((last - first) * 100);
  return (
    <div className="spark" title={`${label} win probability during the match: ${pct(first)} → ${pct(last)}`}>
      <svg width={width} height={height} role="img" aria-label={`${label} win probability trend`}>
        <line x1={0} x2={width} y1={height / 2} y2={height / 2} stroke="var(--line)" strokeDasharray="2 3" />
        <path d={d} fill="none" stroke="var(--series-home)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={xs[xs.length - 1]} cy={ys[ys.length - 1]} r={3} fill="var(--series-home)" stroke="var(--surface-1)" strokeWidth={2} />
      </svg>
      <span className="tabular">
        {label} {pct(last)} {delta !== 0 && <span style={{ color: 'var(--text-secondary)' }}>({delta > 0 ? '+' : ''}{delta})</span>}
      </span>
    </div>
  );
}

/** Live first, then kicking off soon, then today's results. */
export function Ticker({ board, stale, now }: { board: BoardPayload | null; stale: boolean; now: number }) {
  const items = tickerItems(board?.matches ?? [], now);
  if (!items.length) {
    return (
      <div className="ticker">
        <div className="ticker-label quiet">SCORES</div>
        <div className="ticker-viewport ticker-empty">{!board ? 'Connecting…' : serverStarting(board) ? 'Fetching today’s matches…' : 'No matches today'}</div>
      </div>
    );
  }
  const anyLive = items.some((m) => m.state === 'in');
  const label = !anyLive ? (items[0].state === 'pre' ? 'NEXT' : 'RESULTS') : stale ? 'DELAYED' : 'LIVE';
  const row = (copy: boolean) => (
    <div className="ticker-half" aria-hidden={copy || undefined}>
      {items.map((m) => (
        <NavLink key={m.id} to={withSim(`/match/${m.id}`)} className={`ticker-item ${m.state}`} tabIndex={copy ? -1 : undefined}>
          <span className="clock">{m.state === 'pre' ? `${dayPrefix(Date.parse(m.kickoff), now)} ${kickoffTime(m.kickoff)}`.trim() : statusText(m)}</span>
          <span>{m.home.abbr}</span>
          {m.state === 'pre' ? (
            <span className="muted">v</span>
          ) : (
            <b className="tabular">
              {m.home.score}-{m.away.score}
              {m.shootout && ` (${m.shootout.home}-${m.shootout.away}p)`}
            </b>
          )}
          <span>{m.away.abbr}</span>
        </NavLink>
      ))}
    </div>
  );
  return (
    <nav className="ticker" aria-label="Scores ticker">
      <div className={`ticker-label ${anyLive && !stale ? '' : 'quiet'}`}>{label}</div>
      <div className="ticker-viewport">
        <div className="ticker-track" style={{ ['--ticker-duration' as string]: `${Math.max(30, items.length * 6)}s` }}>
          {row(false)}
          {row(true)}
        </div>
      </div>
    </nav>
  );
}

const FEED_LABEL: Record<string, string> = {
  'ESPN scores': 'Scores (ESPN)',
  'ESPN gamecast': 'Match details (ESPN)',
  Polymarket: 'Markets (Polymarket)',
  'Polymarket prices': 'Live odds (Polymarket)',
};

export function TopBar({ board, phase }: { board: BoardPayload | null; phase: ConnPhase }) {
  const loc = useLocation();
  const staleFeeds = (board?.feeds ?? []).filter((f) => f.stale);
  const scores = scoresDelayed(board);
  const starting = serverStarting(board);
  return (
    <header className="topbar">
      <NavLink to={withSim('/')} className="brand" aria-label="Soccer RedZone, home">
        <span className="brand-mark">
          <svg width="16" height="16" viewBox="0 0 32 32" aria-hidden>
            <circle cx="16" cy="16" r="11" fill="none" stroke="#fff" strokeWidth="3.5" />
            <circle cx="16" cy="16" r="4" fill="#fff" />
          </svg>
        </span>
        <span className="brand-name">
          SOCCER <em>REDZONE</em>
        </span>
      </NavLink>
      <nav className="nav" aria-label="Main">
        <NavLink to={withSim('/')} end className={({ isActive }) => (isActive ? 'active' : '')}>
          Board
        </NavLink>
        <NavLink to={withSim('/redzone')} className={({ isActive }) => `nav-rz ${isActive ? 'active' : ''}`}>
          RedZone
        </NavLink>
        <NavLink to="/admin" className={({ isActive }) => (isActive ? 'active' : '')}>
          Admin
        </NavLink>
      </nav>
      <div className="spacer" />
      {board?.sim && (
        <a className="pill sim" href={loc.pathname} title="Leave simulation mode" aria-label="Simulation replay. Leave simulation mode">
          SIM ✕
        </a>
      )}
      {phase !== 'live' ? (
        <span className="pill delayed">
          <span className="spinner" aria-hidden /> {PHASE_PILL[phase]}
        </span>
      ) : staleFeeds.length > 0 ? (
        <details className="feed-status">
          <summary className="pill delayed">
            <span className="dot" /> {scores ? 'SCORES DELAYED' : staleFeeds.every((f) => f.name.startsWith('Polymarket')) ? 'ODDS DELAYED' : 'DATA DELAYED'}
          </summary>
          <div className="feed-pop">
            {(board?.feeds ?? []).map((f) => (
              <div key={f.name}>
                <b>{FEED_LABEL[f.name] ?? f.name}</b>
                <span className={f.stale ? 'warn' : 'muted'}>{f.lastOk ? `updated ${ago(board!.now - f.lastOk)}` : f.stale ? 'no data yet' : 'idle until a match is live'}</span>
              </div>
            ))}
            <p className="muted">Showing the last good data. The server keeps retrying.</p>
          </div>
        </details>
      ) : (
        board &&
        !board.sim && (
          <span className={`pill ${starting ? '' : 'ok'}`} title={starting ? undefined : 'Connected, all feeds fresh'}>
            <span className="dot" /> {starting ? 'STARTING' : 'CONNECTED'}
          </span>
        )
      )}
    </header>
  );
}

const PHASE_PILL: Record<Exclude<ConnPhase, 'live'>, string> = {
  connecting: 'CONNECTING',
  waking: 'WAKING UP',
  reconnecting: 'RECONNECTING',
  offline: 'OFFLINE',
};

/** Says plainly that what is on screen is old, and how old. */
export function ConnectionBanner({ feed }: { feed: Feed }) {
  const now = useNow(1000);
  if (feed.phase === 'live') {
    if (!scoresDelayed(feed.board)) return null;
    const last = feed.board!.feeds.find((f) => f.name === 'ESPN scores')?.lastOk;
    return (
      <div className="conn-banner" role="status">
        <span>
          <b>Scores are delayed.</b> {last ? `ESPN last answered ${ago(feed.serverNow() - last)}; these scores and clocks may be out of date.` : 'ESPN isn’t answering yet.'}
        </span>
      </div>
    );
  }
  const seen = feed.board ? `Showing scores from ${ago(now + feed.clockOffset - feed.board.now)}, not live.` : '';
  const text = {
    connecting: ['Connecting…', ''],
    waking: ['Waking the server…', 'It sleeps when nobody is watching and can take about a minute to start.'],
    reconnecting: ['Reconnecting…', ''],
    offline: ['You’re offline.', 'This page updates by itself when your connection is back.'],
  }[feed.phase];
  return (
    <div className="conn-banner" role="status">
      <span className="spinner" aria-hidden />
      <span>
        <b>{text[0]}</b> {seen} {text[1]}
      </span>
      {feed.phase !== 'connecting' && (
        <button className="btn" onClick={feed.retry}>
          Try now
        </button>
      )}
    </div>
  );
}

/** Full-page state while there is no board at all. */
export function FirstLoad({ feed }: { feed: Feed }) {
  const now = useNow(1000);
  const sec = Math.max(0, Math.round((now - feed.downSince) / 1000));
  const slow = sec > 90;
  return (
    <div className="page">
      <div className="first-load" role="status">
        <span className="spinner big" aria-hidden />
        <b>{feed.phase === 'offline' ? 'You’re offline' : feed.phase === 'waking' ? 'Waking the server' : 'Loading matches'}</b>
        {feed.phase === 'waking' && (
          <>
            <span className="muted">
              {slow ? 'This is taking longer than usual. Still trying.' : 'It sleeps when nobody is watching and takes about a minute to start. The board appears by itself.'}
            </span>
            <span className="wake-bar" aria-hidden>
              <i style={{ width: `${Math.min(96, (sec / 60) * 100)}%` }} />
            </span>
            <span className="muted tabular" aria-hidden>
              {sec}s
            </span>
          </>
        )}
        {feed.phase === 'offline' && <span className="muted">The board loads by itself when your connection is back.</span>}
        {(slow || feed.phase === 'offline') && (
          <button className="btn" onClick={feed.retry}>
            Try now
          </button>
        )}
      </div>
      <div className="grid" aria-hidden>
        {[0, 1, 2].map((i) => (
          <div className="card skeleton" key={i} />
        ))}
      </div>
    </div>
  );
}

export function matchTitle(m: BoardMatch) {
  return shortScore(m);
}
