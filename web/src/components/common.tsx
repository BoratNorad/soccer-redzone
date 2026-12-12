import { useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import type { BoardMatch, BoardPayload, ProbPoint, TeamSide } from '../../../shared/types';
import { withSim } from '../lib/feed';
import { ago, pct, shortScore } from '../lib/format';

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
  if (!p) return <div className="no-market">{m.market ? 'Market closed' : 'No Polymarket market'}</div>;
  const total = p.home + p.draw + p.away || 1;
  return (
    <div className="probbar" aria-label={`Win probability: ${m.home.short} ${pct(p.home)}, draw ${pct(p.draw)}, ${m.away.short} ${pct(p.away)}`}>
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

export function Ticker({ board }: { board: BoardPayload | null }) {
  const items = (board?.matches ?? []).filter((m) => m.state !== 'pre').slice(0, 40);
  if (!items.length) {
    return (
      <div className="ticker">
        <div className="ticker-label">SCORES</div>
        <div className="ticker-viewport" style={{ display: 'flex', alignItems: 'center', paddingLeft: 14, color: 'var(--text-muted)' }}>
          {board ? 'No live or finished matches yet today' : 'Connecting…'}
        </div>
      </div>
    );
  }
  const row = (suffix: string) => items.map((m) => (
    <NavLink key={m.id + suffix} to={withSim(`/match/${m.id}`)} className={`ticker-item ${m.state}`}>
      <span className="clock">{m.state === 'in' ? m.clock : 'FT'}</span>
      <span>{m.home.abbr}</span>
      <b className="tabular">
        {m.home.score}-{m.away.score}
      </b>
      <span>{m.away.abbr}</span>
    </NavLink>
  ));
  return (
    <div className="ticker" aria-label="Live scores">
      <div className="ticker-label">{items.some((m) => m.state === 'in') ? 'LIVE' : 'SCORES'}</div>
      <div className="ticker-viewport">
        <div className="ticker-track" style={{ ['--ticker-duration' as string]: `${Math.max(25, items.length * 6)}s` }}>
          {row('')}
          {row('-dup')}
        </div>
      </div>
    </div>
  );
}

export function TopBar({ board, connected }: { board: BoardPayload | null; connected: boolean }) {
  const loc = useLocation();
  const stale = (board?.feeds ?? []).filter((f) => f.stale);
  return (
    <header className="topbar">
      <NavLink to={withSim('/')} className="brand">
        <span className="brand-mark">
          <svg width="16" height="16" viewBox="0 0 32 32" aria-hidden>
            <circle cx="16" cy="16" r="11" fill="none" stroke="#fff" strokeWidth="3.5" />
            <circle cx="16" cy="16" r="4" fill="#fff" />
          </svg>
        </span>
        SOCCER <em>REDZONE</em>
      </NavLink>
      <nav className="nav">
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
        <a className="pill sim" href={loc.pathname} title="Leave simulation mode">
          SIM REPLAY ✕
        </a>
      )}
      {!connected && <span className="pill delayed">RECONNECTING…</span>}
      {stale.length > 0 && (
        <span
          className="pill delayed"
          title={stale.map((f) => `${f.name}: ${f.lastOk ? `last update ${ago(Date.now() - f.lastOk)}` : 'no data yet'}${f.lastError ? ` (${f.lastError})` : ''}`).join('\n')}
        >
          <span className="dot" /> DATA DELAYED
        </span>
      )}
      {connected && stale.length === 0 && board && !board.sim && (
        <span className="pill ok" title="All feeds fresh">
          <span className="dot" /> LIVE DATA
        </span>
      )}
    </header>
  );
}

export function matchTitle(m: BoardMatch) {
  return shortScore(m);
}
