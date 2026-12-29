import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { RZState } from '../../../shared/redzone';
import type { BoardMatch, Trigger } from '../../../shared/types';
import { withSim } from '../lib/feed';
import { kickoffTime, shortScore, statusText } from '../lib/format';
import { MomentTag, recentBig, seenAt } from './RzMoment';

/** Every live match (busiest first) and the switch log. Built to stay readable with ~30 matches. */
export function RzSide({ matches, rz, triggers, now, onJump }: { matches: BoardMatch[]; rz: RZState; triggers: Trigger[]; now: number; onJump: (id: string) => void }) {
  const [tab, setTab] = useState<'live' | 'log'>('live');
  const byId = new Map(matches.map((m) => [m.id, m]));
  const score = (m: BoardMatch) => rz.scores[m.id] ?? 0;
  const live = matches.filter((m) => m.state === 'in').sort((a, b) => score(b) - score(a));
  const next = matches.filter((m) => m.state === 'pre').sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  const pending = triggers.filter((t) => {
    const m = byId.get(t.matchId);
    return m?.state === 'in' && seenAt(t, m) > now && t.kind !== 'late_close';
  });
  return (
    <>
      <div className="rzp-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'live'} onClick={() => setTab('live')}>
          Live ({live.length})
        </button>
        <button role="tab" aria-selected={tab === 'log'} onClick={() => setTab('log')}>
          Switches
        </button>
      </div>
      {pending.slice(-2).map((t) => (
        <div className="rzp-pending" key={t.id}>
          ⏳ {t.label}, on stream in {Math.ceil((seenAt(t, byId.get(t.matchId)!) - now) / 1000)}s
        </div>
      ))}
      <div className="rzp-list">
        {tab === 'live' ? (
          <>
            {live.length === 0 && <div className="muted small pad">No live matches.</div>}
            {live.map((m) => {
              const big = recentBig(m, triggers, now);
              return (
                <button key={m.id} className={`rzp-row ${m.id === rz.current ? 'current' : ''}`} onClick={() => onJump(m.id)} title={`${m.home.name} vs ${m.away.name} · ${m.leagueName}`}>
                  <span className="clk tabular">{statusText(m)}</span>
                  <span className="h">{m.home.short}</span>
                  <b className="tabular">
                    {m.home.score}–{m.away.score}
                  </b>
                  <span className="a">{m.away.short}</span>
                  <span className="end">{big ? <MomentTag t={big} /> : m.streams.length > 0 ? <span title="Has a stream">📺</span> : null}</span>
                  <span className="meter" style={{ width: `${Math.min(100, (score(m) / 120) * 100)}%` }} />
                </button>
              );
            })}
            {next.length > 0 && <h4>Up next</h4>}
            {next.slice(0, 8).map((m) => (
              <div key={m.id} className="rzp-row next">
                <span className="clk tabular">{kickoffTime(m.kickoff)}</span>
                <span className="h">{m.home.short}</span>
                <b>v</b>
                <span className="a">{m.away.short}</span>
              </div>
            ))}
          </>
        ) : (
          <>
            {rz.history.length === 0 && <div className="muted small pad">Switches will appear here.</div>}
            {rz.history.map((h) => {
              const m = byId.get(h.matchId);
              const cause = h.triggerId && triggers.find((t) => t.id === h.triggerId);
              return (
                <button key={`${h.at}-${h.matchId}`} className="rzp-hist" disabled={m?.state !== 'in'} onClick={() => onJump(h.matchId)} title={m?.state === 'in' ? 'Jump back to this match' : 'Finished'}>
                  <span className="t tabular">{new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                  <span>
                    <b>{m ? shortScore(m) : 'Finished match'}</b>
                    <span className="r">{cause ? cause.label : h.reason}</span>
                  </span>
                </button>
              );
            })}
          </>
        )}
        <div className="rzp-keys small muted pad">
          Keys: P pin · S skip · Q quad · A alert sound · M mute. <Link to={withSim('/')}>Board</Link>
        </div>
      </div>
    </>
  );
}
