// Whip-around control bar. Mount once in the app shell, so it survives page changes.
import { useEffect, useMemo, useState } from 'react';
import { ServiceId, serviceName, watchOptions } from '../../../shared/watch';
import { MAX_DELAY_SEC, WhipScope, delayMs, describe, isCalibrated, logReason, matchName, nextCutIn, pressure, selectNote, visibleScore } from '../../../shared/whip';
import { useFeedCtx } from '../lib/feed';
import { everySecond, useWhip, whip } from '../lib/player';
import '../whip.css';

export function WhipBar() {
  const { board, triggers, serverNow } = useFeedCtx();
  const { whip: s, settings, now, player, phone, message } = useWhip();
  const [panel, setPanel] = useState(false);
  const w = whip();
  const matches = useMemo(() => board?.matches ?? [], [board]);

  // serverNow reads a ref, so any copy of it is current.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => w.feed(matches, triggers, serverNow), [w, matches, triggers]);
  useEffect(() => (s.on ? everySecond(() => w.tick()) : undefined), [s.on, w]);

  const input = { matches, triggers, settings };
  const cur = s.pick ? matches.find((m) => m.id === s.pick!.matchId) : undefined;
  const name = s.on && cur ? matchName(cur) : null;
  useEffect(() => {
    if (!name) return;
    const before = document.title;
    document.title = `▶ ${name} · Whip-around`;
    return () => {
      document.title = before;
    };
  }, [name]);

  const settingsButton = (
    <button type="button" className="whip-btn" aria-expanded={panel} onClick={() => setPanel((x) => !x)}>
      Settings{s.on ? ' and log' : ''}
    </button>
  );
  const alert = message && (
    <div className="whip-msg" role="alert">
      {message} <button type="button" className="whip-btn" onClick={() => w.dismiss()}>OK</button>
    </div>
  );

  if (!s.on) {
    return (
      <section className="whip" aria-label="Whip-around">
        <div className="whip-row">
          <button type="button" className="whip-btn go" onClick={() => w.start()}>▶ Start whip-around</button>
          <span className="whip-dim whip-grow">
            {phone ? 'Tells you which match to open. On a phone, you tap to switch.' : 'Opens one player window and moves it to the match that matters.'}
          </span>
          {settingsButton}
        </div>
        {alert}
        {panel && <Panel />}
      </section>
    );
  }

  const st = describe(s, input, now);
  const score = cur && visibleScore(cur, triggers, settings, now, s);
  const service = s.pick?.link.service;
  const ready = service ? isCalibrated(settings, service) : false;
  const nextIn = nextCutIn(s, input, now);
  const hot = pressure(input, now).filter((m) => m.id !== cur?.id).slice(0, 3);
  const needsClick = !!s.pick && (phone || player !== 'open');
  const stale = !!s.pick?.sameUrl && !needsClick; // the open window cannot show this switch by itself
  const note = s.pick && cur ? selectNote({ ...s.pick, sameUrl: stale }, cur) : null;

  return (
    <section className={`whip on ${st.tone}`} aria-label="Whip-around">
      <div className="whip-row">
        <span className="whip-tag">WHIP-AROUND</span>
        {cur && s.pick && (
          <span className="whip-match">
            <b className="tabular">
              {cur.home.short} {score && cur.state !== 'pre' ? `${score.home}–${score.away}` : 'v'} {cur.away.short}
            </b>
            <span className="whip-dim">{s.pick.link.name}{s.pick.link.confidence === 'usually' || s.pick.link.confidence === 'maybe' ? ' (not confirmed)' : ''}</span>
          </span>
        )}
        <span className="whip-status" role="status">
          <b>{s.pinned && st.tone === 'quiet' ? 'Pinned' : st.headline}</b> <span className="whip-dim">{st.detail && !(s.pinned && st.tone === 'quiet') ? st.detail : ''}</span>
        </span>
        <span className="whip-ctl">
          <button type="button" className="whip-btn" aria-pressed={s.pinned} disabled={!s.pick} onClick={() => w.pin()}>{s.pinned ? 'Unpin' : 'Pin'}</button>
          <button type="button" className="whip-btn" onClick={() => w.next()}>Next</button>
          {settingsButton}
          <button type="button" className="whip-btn" onClick={() => w.stop()}>Stop</button>
        </span>
      </div>

      {needsClick && (
        <div className="whip-msg">
          {phone ? (
            <a className="whip-btn go" href={s.pick!.link.url} target="_blank" rel="noopener">Open {cur ? matchName(cur) : 'match'} on {s.pick!.link.name}</a>
          ) : (
            <>
              The player window was closed, or {s.pick!.link.name} disconnected it from this page. Close it if it is still playing.{' '}
              <button type="button" className="whip-btn go" onClick={() => w.reopen()}>Open {cur ? matchName(cur) : 'match'}</button>
            </>
          )}
        </div>
      )}
      {note && <div className={`whip-note ${stale ? 'strong' : ''}`}>{note}</div>}
      {alert}

      <div className="whip-row sub">
        {service && (
          <span className={ready ? 'whip-dim' : 'whip-uncal'}>
            {ready
              ? `${s.pick!.link.name} runs ${settings.delays[service]}s behind our data.`
              : `${s.pick!.link.name} delay not set, so cuts will be late and scores may spoil goals. When you next see a goal, press:`}
          </span>
        )}
        {service && <button type="button" className="whip-btn" onClick={() => w.justSawIt()}>I just saw it</button>}
        {nextIn != null && <span className="whip-dim tabular">Another match has something coming: ready to switch in {nextIn}s.</span>}
        {hot.length > 0 && <span className="whip-dim">Pressure: {hot.map(matchName).join(', ')}</span>}
      </div>
      {panel && <Panel />}
    </section>
  );
}

const SCOPES: { id: WhipScope; label: string }[] = [
  { id: 'services', label: 'My services' },
  { id: 'top10', label: 'Top 10 by volume, on my services' },
  { id: 'all', label: 'Every match with a link' },
];

function Panel() {
  const { board, triggers } = useFeedCtx();
  const { whip: s, settings, now } = useWhip();
  const w = whip();

  const services = useMemo(() => {
    const ids = new Set<ServiceId>();
    for (const m of board?.matches ?? []) for (const l of watchOptions(m, settings)) ids.add(l.service);
    if (s.pick) ids.add(s.pick.link.service);
    return [...ids];
  }, [board, settings, s.pick]);

  const toggle = (id: ServiceId) => w.update({ off: settings.off.includes(id) ? settings.off.filter((x) => x !== id) : [...settings.off, id] });

  return (
    <div className="whip-panel">
      <div>
        <h4>Follow</h4>
        <select value={settings.scope} aria-label="Which matches to follow" onChange={(e) => w.update({ scope: e.target.value as WhipScope })}>
          {SCOPES.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        <label className="whip-check">
          <input type="checkbox" checked={settings.includeMaybe} onChange={(e) => w.update({ includeMaybe: e.target.checked })} />
          Include matches that may not be on the service (League One and Two)
        </label>
        <label className="whip-check">
          Arrive
          <input type="number" min={0} max={60} value={settings.leadSec} onChange={(e) => w.update({ leadSec: Math.min(60, Math.max(0, Number(e.target.value) || 0)) })} />
          seconds early
        </label>
      </div>
      <div>
        <h4>My services and how far behind they run</h4>
        {services.length === 0 && <p className="whip-dim">No services listed for today’s matches yet.</p>}
        {services.map((id) => {
          const sec = delayMs(settings, id) / 1000;
          return (
            <div className="whip-svc" key={id}>
              {id === 'custom' ? <span>Your own links</span> : (
                <label className="whip-check">
                  <input type="checkbox" checked={!settings.off.includes(id)} onChange={() => toggle(id)} /> {serviceName(id)}
                </label>
              )}
              <input type="range" min={0} max={MAX_DELAY_SEC} value={sec} aria-label={`${serviceName(id)} delay in seconds`}
                onChange={(e) => w.update({ delays: { ...settings.delays, [id]: Number(e.target.value) } })} />
              <span className={sec ? 'tabular' : 'whip-uncal'}>{sec ? `${sec}s behind` : 'not set'}</span>
            </div>
          );
        })}
        <p className="whip-dim">
          We can switch before a goal only because your stream runs behind our data. This is not a prediction. Reloading a stream can change its delay.
        </p>
      </div>
      {s.on && (
        <div>
          <h4>Recent switches</h4>
          <ul className="whip-log">
            {s.log.map((e) => (
              <li key={e.seq}>
                <span className="whip-dim tabular">{new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                <span><b>{e.match}</b>: {logReason(e, triggers, now)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
