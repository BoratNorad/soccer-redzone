import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { DEFAULT_MOMENT_CONFIG } from '../../../shared/moments';
import { DEFAULT_RZ_OPTIONS, RZMatch, RZOptions, RZState, initialState, jump, pin, skip, step } from '../../../shared/redzone';
import type { BoardMatch, Trigger } from '../../../shared/types';
import { Crest } from '../components/common';
import { KIND_ICON } from '../components/Panels';
import { StreamEmbed } from '../components/StreamEmbed';
import { useFeedCtx, withSim } from '../lib/feed';
import { shortScore, statusText } from '../lib/format';

function toRz(m: BoardMatch): RZMatch {
  return {
    id: m.id,
    live: m.state === 'in',
    rank: m.volumeRank,
    minute: m.minute,
    homeScore: m.home.score,
    awayScore: m.away.score,
    delaySec: m.delaySec,
    hasStream: m.streams.length > 0,
    name: shortScore(m),
  };
}

const TAG: Record<string, string> = { goal: 'GOAL', baseline: 'REDZONE', auto: 'REDZONE', manual: 'SWITCH', pin: 'PINNED', skip: 'SKIP', ended: 'FULL TIME' };

export function RedZone() {
  const feed = useFeedCtx();
  const [rz, setRz] = useState<RZState>(initialState);
  const [started, setStarted] = useState(false);
  const [muted, setMuted] = useState(false);
  const [quadOn, setQuadOn] = useState(true);
  const [now, setNow] = useState(() => feed.serverNow());

  const opts: RZOptions = useMemo(() => {
    const s = feed.settings;
    if (!s) return { ...DEFAULT_RZ_OPTIONS, quadEnabled: quadOn };
    return {
      ...DEFAULT_RZ_OPTIONS,
      minDwellMs: s.minDwellSec * 1000,
      switchThreshold: s.switchThreshold,
      hotThreshold: s.hotThreshold,
      goalFreshMs: s.goalFreshSec * 1000,
      quadEnabled: quadOn,
      moment: { ...DEFAULT_MOMENT_CONFIG, halfLifeSec: s.halfLifeSec },
    };
  }, [feed.settings, quadOn]);

  const matches = useMemo(() => (feed.board?.matches ?? []).map(toRz), [feed.board]);
  const byId = useMemo(() => new Map((feed.board?.matches ?? []).map((m) => [m.id, m])), [feed.board]);

  // Engine tick (1 Hz). Refs keep the interval stable while data streams in.
  const live = useRef({ matches, triggers: feed.triggers, opts });
  live.current = { matches, triggers: feed.triggers, opts };
  useEffect(() => {
    const tick = () => {
      const t = feed.serverNow();
      setNow(t);
      setRz((s) => step(s, live.current.matches, live.current.triggers, t, live.current.opts));
    };
    tick();
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doPin = useCallback(() => setRz((s) => pin(s, s.pinned ? null : s.current, feed.serverNow())), [feed]);
  const doSkip = useCallback(() => setRz((s) => skip(s, live.current.matches, feed.serverNow(), live.current.opts)), [feed]);
  const doJump = useCallback((id: string) => setRz((s) => jump(s, id, feed.serverNow(), `Manual — ${byId.get(id) ? shortScore(byId.get(id)!) : id}`)), [feed, byId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === 'p') doPin();
      else if (e.key === 's' || e.key === 'ArrowRight') doSkip();
      else if (e.key === 'm') setMuted((x) => !x);
      else if (e.key === 'q') setQuadOn((x) => !x);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doPin, doSkip]);

  const current = rz.current ? byId.get(rz.current) : undefined;
  const lastSwitch = rz.history[0];
  const liveMatches = (feed.board?.matches ?? []).filter((m) => m.state === 'in').sort((a, b) => (rz.scores[b.id] ?? 0) - (rz.scores[a.id] ?? 0));
  const quad = rz.quad.map((id) => byId.get(id)).filter((m): m is BoardMatch => !!m);
  const showLowerThird = lastSwitch && now - lastSwitch.at < 12_000;
  const pending = feed.triggers.filter((t) => {
    const m = byId.get(t.matchId);
    return m && m.state === 'in' && t.at + m.delaySec * 1000 > now && t.kind !== 'late_close';
  });

  return (
    <div className="rz">
      <div className="rz-stage">
        {!current && (
          <div className="player-empty">
            <div>
              <div style={{ fontSize: 34 }}>📡</div>
              <b>No live matches right now.</b>
              <div className="muted" style={{ marginTop: 6 }}>
                RedZone switches automatically as soon as a match kicks off.
                <br />
                {!feed.board?.sim && (
                  <a href="/redzone?sim=1" style={{ color: 'var(--accent-2)' }}>
                    Run the simulation replay →
                  </a>
                )}
              </div>
            </div>
          </div>
        )}
        {current && quad.length >= 2 ? (
          <div className="rz-quad">
            {quad.map((m, i) => (
              <div key={m.id} className={`rz-tile ${i === 0 ? 'main' : ''}`} onClick={() => i !== 0 && doJump(m.id)} title={i === 0 ? 'Main (audio)' : 'Click to make main'}>
                <Tile m={m} muted={muted || i !== 0 || !started} compact triggers={feed.triggers} />
                <div className="tile-label">
                  {i === 0 && <span className="audio">{muted ? '🔇' : '🔊'}</span>}
                  {shortScore(m)} <span className="muted">{statusText(m)}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          current && (
            <div className="rz-main">
              <div className="rz-tile" style={{ position: 'absolute', inset: 0, cursor: 'default' }}>
                <Tile m={current} muted={muted || !started} triggers={feed.triggers} />
              </div>
            </div>
          )
        )}
        {current && lastSwitch?.kind === 'goal' && now - lastSwitch.at < 1500 && <div className="rz-flash" key={lastSwitch.at} />}
        {current && (
          <div className="lower-third" key={rz.since} style={{ opacity: showLowerThird ? 1 : 0.92 }}>
            <div className="lt-tag">{rz.pinned ? 'PINNED' : TAG[lastSwitch?.kind ?? 'auto'] ?? 'REDZONE'}</div>
            <div className="lt-body">
              <div className="lt-match tabular">
                <Crest team={current.home} size={22} />
                {current.home.short} {current.home.score}–{current.away.score} {current.away.short}
                <Crest team={current.away} size={22} />
                <span className="clock">{statusText(current)}</span>
                <span className="muted small">{current.leagueName}</span>
              </div>
              {showLowerThird && <div className="lt-reason">{rz.lastReason}</div>}
            </div>
          </div>
        )}
        {current && !started && (
          <div className="rz-start">
            <div style={{ textAlign: 'center' }}>
              <button onClick={() => setStarted(true)}>▶ START REDZONE</button>
              <div className="muted small" style={{ marginTop: 10 }}>
                Browsers need one click before streams may play with sound.
              </div>
            </div>
          </div>
        )}
      </div>

      <aside className="rz-side">
        <div className="rz-controls">
          <button className={`ctl ${rz.pinned ? 'on' : ''}`} onClick={doPin} disabled={!current} title="Pin current match (P)">
            <span className="ico">📌</span>
            {rz.pinned ? 'Unpin' : 'Pin'}
          </button>
          <button className="ctl" onClick={doSkip} disabled={!current} title="Skip (S / →)">
            <span className="ico">⏭</span>Skip
          </button>
          <button className={`ctl ${muted ? 'on' : ''}`} onClick={() => setMuted((x) => !x)} title="Mute (M)">
            <span className="ico">{muted ? '🔇' : '🔊'}</span>
            {muted ? 'Unmute' : 'Mute'}
          </button>
          <button className={`ctl ${quadOn ? 'on' : ''}`} onClick={() => setQuadOn((x) => !x)} title="Quad-box when 2+ matches are hot (Q)">
            <span className="ico">⊞</span>Quad
          </button>
        </div>
        <div className="rz-scroll">
          {pending.length > 0 && (
            <>
              <h4>Cut pending (stream delay)</h4>
              {pending.slice(-3).map((t) => (
                <div className="pending" key={t.id}>
                  ⏳ {t.label} — in {Math.ceil((t.at + (byId.get(t.matchId)?.delaySec ?? 0) * 1000 - now) / 1000)}s
                </div>
              ))}
            </>
          )}
          <h4>Live — moment score</h4>
          {liveMatches.length === 0 && <div className="muted small">No live matches.</div>}
          {liveMatches.map((m) => (
            <button key={m.id} className={`rz-match ${m.id === rz.current ? 'current' : ''}`} onClick={() => doJump(m.id)}>
              <span className="nm">
                {m.hot && '🔥 '}
                {shortScore(m)}
              </span>
              <span className="mt tabular">
                {statusText(m)} · {Math.round(rz.scores[m.id] ?? 0)}
              </span>
              <span className="meter">
                <div style={{ width: `${Math.min(100, ((rz.scores[m.id] ?? 0) / 120) * 100)}%` }} />
              </span>
            </button>
          ))}
          <h4>Recent switches</h4>
          {rz.history.length === 0 && <div className="muted small">Switches will appear here.</div>}
          {rz.history.map((h) => {
            const m = byId.get(h.matchId);
            return (
              <button key={`${h.at}-${h.matchId}`} className="rz-hist" onClick={() => doJump(h.matchId)} title="Jump back to this match">
                <span className="t tabular">{new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                <span>
                  <span className="r">{h.reason}</span>
                  <br />
                  <span className="muted">{m ? shortScore(m) : h.matchId}</span>
                </span>
              </button>
            );
          })}
          <div className="small muted" style={{ marginTop: 14 }}>
            Keys: P pin · S skip · M mute · Q quad. <Link to={withSim('/')}>Board</Link>
          </div>
        </div>
      </aside>
    </div>
  );
}

function Tile({ m, muted, compact, triggers }: { m: BoardMatch; muted: boolean; compact?: boolean; triggers: Trigger[] }) {
  const stream = m.streams[0];
  if (stream) return <StreamEmbed url={stream.url} muted={muted} title={`${m.home.name} vs ${m.away.name}`} />;
  const recent = triggers.filter((t) => t.matchId === m.id).slice(-4).reverse();
  return (
    <div className={`datafeed ${compact ? 'compact' : ''}`}>
      <div className="df-score tabular">
        <Crest team={m.home} />
        <span>
          {m.home.score} – {m.away.score}
        </span>
        <Crest team={m.away} />
      </div>
      <div className="df-team">
        {m.home.name} vs {m.away.name}
      </div>
      <div className="df-clock">{statusText(m)}</div>
      <ul className="df-events">
        {recent.map((t) => (
          <li key={t.id}>
            {t.kind === 'goal' ? KIND_ICON.goal : t.kind === 'red_card' ? KIND_ICON.red : t.kind === 'var' ? KIND_ICON.var : t.kind === 'penalty' ? KIND_ICON.penalty_awarded : '•'} {t.label}
          </li>
        ))}
      </ul>
      <div className="df-note">Data feed — no stream mapped for this match</div>
    </div>
  );
}
