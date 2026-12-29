import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_MOMENT_CONFIG, isBigMoment, momentCopy } from '../../../shared/moments';
import { DEFAULT_RZ_OPTIONS, RZMatch, RZOptions, RZState, initialState, jump, pin, skip, step } from '../../../shared/redzone';
import type { BoardMatch } from '../../../shared/types';
import { Crest } from '../components/common';
import { WatchButton } from '../components/WatchButton';
import { RzMatchView, RzTile, useMatchDetail } from '../components/RzMatchView';
import { MomentBanner, bannerFor, recentBig, useAlertSound } from '../components/RzMoment';
import { RzSide } from '../components/RzSide';
import { StreamEmbed } from '../components/StreamEmbed';
import { useFeedCtx } from '../lib/feed';
import { kickoffTime, shortScore, statusText } from '../lib/format';
import '../redzone.css';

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
    paused: m.clock === 'HT' || /half.?time|delay|suspend/i.test(m.statusDetail),
    name: shortScore(m),
  };
}

/** Keep the screen on: with no video playing, phones and laptops would dim after a minute. */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let gone = false;
    const get = async () => {
      if (document.hidden || !navigator.wakeLock) return;
      try {
        const l = await navigator.wakeLock.request('screen');
        if (gone) void l.release();
        else lock = l;
      } catch {
        // Low battery or not allowed.
      }
    };
    void get();
    document.addEventListener('visibilitychange', get);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', get);
      void lock?.release();
    };
  }, []);
}

export function RedZone() {
  const feed = useFeedCtx();
  const [rz, setRz] = useState<RZState>(initialState);
  const [started, setStarted] = useState(false); // the viewer clicked, so streams may play sound
  const [muted, setMuted] = useState(false);
  const [quadOn, setQuadOn] = useState(true);
  const [now, setNow] = useState(() => feed.serverNow());
  const root = useRef<HTMLDivElement>(null);
  useWakeLock();

  // Fill whatever the page header leaves, however tall it is.
  useLayoutEffect(() => {
    const el = root.current!;
    const measure = () => el.style.setProperty('--rzp-top', `${Math.round(el.getBoundingClientRect().top + window.scrollY)}px`);
    measure();
    const ro = new ResizeObserver(measure);
    // The header, connection banner and whip-around bar sit before <main> and come and go in height.
    ro.observe(document.body);
    for (let s = el.closest('main')?.previousElementSibling; s; s = s.previousElementSibling) ro.observe(s);
    return () => ro.disconnect();
  }, []);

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

  const all = useMemo(() => feed.board?.matches ?? [], [feed.board]);
  const matches = useMemo(() => all.map(toRz), [all]);
  const byId = useMemo(() => new Map(all.map((m) => [m.id, m])), [all]);

  // Engine tick (1 Hz). Refs keep the interval stable while data streams in.
  const live = useRef({ matches, triggers: feed.triggers, opts });
  live.current = { matches, triggers: feed.triggers, opts };
  useEffect(() => {
    const tick = () => {
      const t = feed.serverNow();
      setNow(t);
      const { matches: ms, triggers, opts: o } = live.current;
      setRz((s) => step(s, ms, triggers, t, o));
    };
    tick();
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doPin = useCallback(() => {
    const t = feed.serverNow();
    setRz((s) => pin(s, s.pinned ? null : s.current, t));
  }, [feed]);
  const doSkip = useCallback(() => {
    const t = feed.serverNow();
    const { matches: ms, opts: o } = live.current;
    setRz((s) => skip(s, ms, t, o));
  }, [feed]);
  const doJump = useCallback(
    (id: string) => {
      const t = feed.serverNow();
      setRz((s) => (s.current === id ? s : jump(s, id, t)));
      setNow(t);
      // On a phone the list sits below the stage: bring the picked match into view.
      if (window.scrollY > 0) window.scrollTo({ top: 0 });
    },
    [feed],
  );
  // Until the first click the stream is silent whatever the button says, so that click means "sound on".
  const doMute = useCallback(() => {
    setMuted((x) => (started ? !x : false));
    setStarted(true);
  }, [started]);

  const current = rz.current ? byId.get(rz.current) : undefined;
  const last = rz.history[0];
  const banner = current ? bannerFor(current, feed.triggers, now, rz.since, !!last?.triggerKind && isBigMoment(last.triggerKind)) : null;
  const [alerts, toggleAlerts] = useAlertSound(banner);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'p') doPin();
      else if (key === 's' || key === 'arrowright') doSkip();
      else if (key === 'm') doMute();
      else if (key === 'q') setQuadOn((x) => !x);
      else if (key === 'a') toggleAlerts();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doPin, doSkip, doMute, toggleAlerts]);

  const quad = rz.quad.map((id) => byId.get(id)).filter((m): m is BoardMatch => !!m);
  const isQuad = quad.length >= 2 && quad[0].id === current?.id;
  const shown = isQuad ? quad : current ? [current] : [];
  const dataView = !!current && !isQuad && !current.streams.length;
  const lastForCurrent = current ? feed.triggers.filter((t) => t.matchId === current.id).at(-1) : undefined;
  const detail = useMatchDetail(dataView ? current.id : null, `${current?.home.score}-${current?.away.score}-${lastForCurrent?.id}`, !!current && !!feed.spoiled?.has(current.id));
  const silent = muted || !started;
  const anyStream = all.some((m) => m.state === 'in' && m.streams.length > 0);

  // Why we are on this match. Labels improve after the fact (the scorer's name arrives late), so look them up.
  const cause = feed.triggers.find((t) => t.id === last?.triggerId);
  const copy = cause && momentCopy(cause.kind, cause.label);
  const tagKind = rz.pinned ? 'pin' : cause?.kind ?? 'none';
  const tag = rz.pinned ? 'PINNED' : copy ? copy.word : 'REDZONE';
  const why = rz.pinned ? 'Staying here until you unpin' : copy ? copy.detail || cause.label : rz.lastReason;

  return (
    <div className="rzp" ref={root}>
      <div className={`rzp-stage ${banner ? `alert k-${banner.kind}` : ''}`}>
        {!current && <Empty matches={all} loading={!feed.board} sim={!!feed.board?.sim} />}
        {current && (
          // Tiles are ordered by id in the DOM and placed with CSS: moving an iframe would reload it.
          <div className={`rzp-grid n${shown.length} ${dataView ? 'data' : ''}`}>
            {[...shown]
              .sort((a, b) => (a.id < b.id ? -1 : 1))
              .map((m) => {
                const main = m.id === current.id;
                const stream = m.streams[0];
                const big = isQuad ? recentBig(m, feed.triggers, now) : null;
                return (
                  <div key={m.id} className={`rzp-tile ${isQuad && main ? 'main' : ''} ${big ? `hit k-${big.kind}` : ''}`} style={{ order: shown.indexOf(m) }}>
                    {stream ? (
                      <StreamEmbed url={stream.url} muted={silent || !main} title={`${m.home.name} vs ${m.away.name}`} />
                    ) : isQuad ? (
                      <RzTile m={m} triggers={feed.triggers} now={now} />
                    ) : (
                      <RzMatchView m={m} detail={detail} triggers={feed.triggers} matches={all} now={now} pulse={banner?.kind === 'goal'} />
                    )}
                    {isQuad && stream && (
                      <div className="rzp-label tabular">
                        {main && (silent ? '🔇' : '🔊')} {shortScore(m)} <span>{statusText(m)}</span>
                      </div>
                    )}
                    {/* On top of the player, which would otherwise swallow the click. */}
                    {!main && <button className="rzp-pick" onClick={() => doJump(m.id)} aria-label={`Make ${m.home.short} v ${m.away.short} the main match`} />}
                  </div>
                );
              })}
          </div>
        )}
        {current && (
          <div className="rzp-bar" key={rz.since}>
            <span className={`tag k-${tagKind}`}>{tag}</span>
            <div className="body">
              {!dataView && (
                <span className="match tabular">
                  <Crest team={current.home} size={22} />
                  <b>
                    {current.home.short} {current.home.score}–{current.away.score} {current.away.short}
                  </b>
                  <Crest team={current.away} size={22} />
                  <span className="clk">{statusText(current)}</span>
                </span>
              )}
              <span className="why">{dataView ? why : `${why} · ${current.leagueName}`}</span>
            </div>
            {rz.rotateAt != null && <span className="next tabular">Next match in {Math.max(0, Math.ceil((rz.rotateAt - now) / 1000))}s</span>}
          </div>
        )}
        {current && banner && <MomentBanner key={banner.id} t={banner} m={current} />}
        {!started && shown.some((m) => m.streams.length > 0) && (
          <button
            className="rzp-start"
            onClick={() => {
              setStarted(true);
              setMuted(false);
            }}
          >
            ▶ START REDZONE <span>turns the sound on</span>
          </button>
        )}
      </div>

      <aside className="rzp-side">
        <div className="rzp-controls">
          <button className={rz.pinned ? 'on' : ''} aria-pressed={!!rz.pinned} onClick={doPin} disabled={!current} title="Stay on this match (P)">
            <span aria-hidden>📌</span>
            {rz.pinned ? 'Unpin' : 'Pin'}
          </button>
          <button onClick={doSkip} disabled={!current} title="Next match, and leave this one alone for 2 minutes (S / →)">
            <span aria-hidden>⏭</span>Skip
          </button>
          <button className={quadOn ? 'on' : ''} aria-pressed={quadOn} onClick={() => setQuadOn((x) => !x)} title="Show four matches when two or more have a big moment (Q)">
            <span aria-hidden>⊞</span>Quad
          </button>
          <button className={alerts ? 'on' : ''} aria-pressed={alerts} onClick={toggleAlerts} title="Play a sound for goals, penalties, VAR and red cards (A)">
            <span aria-hidden>{alerts ? '🔔' : '🔕'}</span>Alerts
          </button>
          {anyStream && (
            <button aria-pressed={silent} onClick={doMute} title="Stream sound (M)">
              <span aria-hidden>{silent ? '🔇' : '🔊'}</span>
              {silent ? 'Unmute' : 'Mute'}
            </button>
          )}
        </div>
        {current && (
          <div className="rzp-watch">
            <WatchButton m={current} />
          </div>
        )}
        <RzSide matches={all} rz={rz} triggers={feed.triggers} now={now} onJump={doJump} />
      </aside>
    </div>
  );
}

function Empty({ matches, loading, sim }: { matches: BoardMatch[]; loading: boolean; sim: boolean }) {
  const next = matches.filter((m) => m.state === 'pre').sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  if (loading) return <div className="rzp-empty">Connecting…</div>;
  return (
    <div className="rzp-empty">
      <b>No live matches right now</b>
      <p>{next.length ? 'RedZone starts by itself at the next kick-off.' : 'RedZone starts by itself when a match kicks off.'}</p>
      {next.slice(0, 6).map((m) => (
        <div key={m.id} className="nx tabular">
          <span className="clk">{kickoffTime(m.kickoff)}</span> {m.home.short} v {m.away.short}
        </div>
      ))}
      {!sim && <a href="/redzone?sim=1">Watch the simulation replay instead →</a>}
    </div>
  );
}
