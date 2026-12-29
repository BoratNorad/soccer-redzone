import type { BoardMatch, CommentaryItem, Lineup, StatRow, TimelineEvent, TimelineKind } from '../../../shared/types';

export const KIND_ICON: Record<TimelineKind, string> = {
  goal: '⚽',
  own_goal: '⚽',
  penalty_goal: '⚽',
  penalty_miss: '❌',
  yellow: '🟨',
  red: '🟥',
  sub: '🔁',
  var: '📺',
  penalty_awarded: '🎯',
  period: '⏱',
  other: '•',
};

const KIND_LABEL: Partial<Record<TimelineKind, string>> = {
  own_goal: 'Own goal',
  penalty_goal: 'Penalty scored',
  penalty_miss: 'Penalty missed',
  penalty_awarded: 'Penalty awarded',
  var: 'VAR',
};

const BIG = new Set<TimelineKind>(['goal', 'own_goal', 'penalty_goal', 'red', 'penalty_awarded', 'var', 'penalty_miss']);

export function Timeline({ events, match, empty = 'No key events yet.' }: { events: TimelineEvent[]; match: BoardMatch; empty?: string }) {
  if (!events.length) return <div className="panel-empty">{empty}</div>;
  return (
    <ul className="timeline" tabIndex={0} aria-label="Key events, newest first">
      {[...events].reverse().map((e) => {
        const side = e.teamId === match.home.id ? 'home' : e.teamId === match.away.id ? 'away' : '';
        return (
          <li key={e.id} className={`${side} ${BIG.has(e.kind) ? 'big' : ''}`}>
            <span className="min tabular">{e.clock}</span>
            <span className="ico" role="img" aria-label={e.kind.replace(/_/g, ' ')}>
              {KIND_ICON[e.kind]}
            </span>
            <span>
              {KIND_LABEL[e.kind] && <b>{KIND_LABEL[e.kind]}: </b>}
              {e.text || e.short || e.kind}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function Commentary({ items, empty = 'Commentary appears once the match is under way.' }: { items: CommentaryItem[]; empty?: string }) {
  if (!items.length) return <div className="panel-empty">{empty}</div>;
  return (
    <ul className="commentary" tabIndex={0} aria-label="Play-by-play, newest first">
      {items.map((c) => (
        <li key={c.seq} className={/^(goal|penalty|red-card|var)/.test(c.type ?? '') ? 'key' : ''}>
          <span className="min tabular">{c.clock}</span>
          <span>{c.text}</span>
        </li>
      ))}
    </ul>
  );
}

const num = (s: string) => {
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
};

export function Stats({ stats, match, empty = 'Stats appear once the match is under way.' }: { stats: StatRow[]; match: BoardMatch; empty?: string }) {
  if (!stats.length) return <div className="panel-empty">{empty}</div>;
  return (
    <div>
      <div className="stat-row small" style={{ marginBottom: 10 }}>
        <span style={{ color: 'var(--series-home)', fontWeight: 800 }}>{match.home.abbr}</span>
        <span />
        <span style={{ color: 'var(--series-away)', fontWeight: 800 }}>{match.away.abbr}</span>
      </div>
      {stats.map((s) => {
        const h = num(s.home);
        const a = num(s.away);
        const total = h + a || 1;
        return (
          <div className="stat" key={s.key}>
            <div className="stat-row tabular">
              <b>{s.home}</b>
              <span>{s.label}</span>
              <b>{s.away}</b>
            </div>
            <div className="stat-bars">
              {h > 0 && <div style={{ flexGrow: h / total, background: 'var(--series-home)' }} />}
              {a > 0 && <div style={{ flexGrow: a / total, background: 'var(--series-away)' }} />}
            </div>
          </div>
        );
      })}
      {!stats.some((s) => s.key === 'xg') && <div className="small muted">xG isn’t provided by ESPN for this match.</div>}
    </div>
  );
}

export function Lineups({ lineups, empty = 'Lineups not announced yet.' }: { lineups: Lineup[]; empty?: string }) {
  // ESPN sometimes lists the teams before it lists any players.
  if (!lineups.some((l) => l.players.length)) return <div className="panel-empty">{empty}</div>;
  return (
    <div className="lineups">
      {lineups.map((l) => (
        <div key={l.teamId}>
          <div>
            <b>{l.teamName}</b> {l.formation && <span className="formation">{l.formation}</span>}
          </div>
          <ul>
            {l.players.filter((p) => p.starter).map((p) => (
              <li key={p.name}>
                <span className="num tabular">{p.jersey}</span>
                <span className="pname">
                  {p.name} {p.subbedOut && <span role="img" aria-label="subbed off" title="Subbed off">🔻</span>}
                </span>
                <span className="pos">{p.position}</span>
              </li>
            ))}
          </ul>
          {l.players.length > 0 && !l.players.some((p) => p.starter) && <div className="panel-empty">Squad listed, starting lineup not confirmed.</div>}
          <ul className="subs">
            {l.players.filter((p) => !p.starter).map((p) => (
              <li key={p.name}>
                <span className="num tabular">{p.jersey}</span>
                <span className="pname">
                  {p.name} {p.subbedIn && <span role="img" aria-label="came on" title="Came on">🔺</span>}
                </span>
                <span className="pos">SUB</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
