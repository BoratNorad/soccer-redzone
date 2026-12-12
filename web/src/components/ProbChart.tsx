import { useMemo, useRef, useState } from 'react';
import type { ProbPoint, TimelineEvent } from '../../../shared/types';
import { pct } from '../lib/format';

const W = 720;
const H = 250;
const M = { l: 34, r: 78, t: 26, b: 26 };
const SERIES = [
  { key: 'home', color: 'var(--series-home)' },
  { key: 'draw', color: 'var(--series-draw)' },
  { key: 'away', color: 'var(--series-away)' },
] as const;

interface Props {
  history: ProbPoint[];
  events: TimelineEvent[];
  homeAbbr: string;
  awayAbbr: string;
  homeTeamId: string;
}

/** Spread points that share a minute evenly across that minute, so the line moves forward. */
function withX(history: ProbPoint[]) {
  const out: (ProbPoint & { x: number })[] = [];
  let i = 0;
  while (i < history.length) {
    const m = history[i].minute ?? 0;
    let j = i;
    while (j < history.length && (history[j].minute ?? 0) === m) j++;
    const n = j - i;
    for (let k = i; k < j; k++) out.push({ ...history[k], x: m - 1 + (k - i + 1) / n });
    i = j;
  }
  // Clock can't go backwards on screen (HT resets etc.)
  for (let k = 1; k < out.length; k++) if (out[k].x < out[k - 1].x) out[k].x = out[k - 1].x;
  return out;
}

export function ProbChart({ history, events, homeAbbr, awayAbbr, homeTeamId }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const pts = useMemo(() => withX(history), [history]);
  const names = { home: homeAbbr, draw: 'Draw', away: awayAbbr };
  const maxMin = Math.max(95, ...pts.map((p) => p.x + 2), ...events.map((e) => (e.minute ?? 0) + 2));
  const x = (m: number) => M.l + (Math.max(0, m) / maxMin) * (W - M.l - M.r);
  const y = (p: number) => M.t + (1 - p) * (H - M.t - M.b);

  const markers = events.filter((e) => e.minute != null && ['goal', 'own_goal', 'penalty_goal', 'red'].includes(e.kind));

  if (pts.length < 2) {
    return (
      <div className="empty" style={{ padding: 18 }}>
        The probability chart starts when the match kicks off and Polymarket prices come in.
        {pts.length === 1 && ` Now: ${homeAbbr} ${pct(pts[0].home)} · Draw ${pct(pts[0].draw)} · ${awayAbbr} ${pct(pts[0].away)}`}
      </div>
    );
  }

  // End labels, nudged apart so they never collide.
  const last = pts[pts.length - 1];
  const labels = SERIES.map((s) => ({ ...s, y: y(last[s.key]), v: last[s.key] })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 14) labels[i].y = labels[i - 1].y + 14;

  const onMove = (ev: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const mx = ((ev.clientX - r.left) / r.width) * W;
    let best = 0;
    let bd = Infinity;
    pts.forEach((p, i) => {
      const d = Math.abs(x(p.x) - mx);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    setHover(best);
  };
  const hp = hover != null ? pts[hover] : null;

  return (
    <div>
      <div className="chart-legend">
        {SERIES.map((s) => (
          <span key={s.key}>
            <i className="sw" style={{ background: s.color }} />
            {names[s.key]} win{s.key === 'draw' ? '' : ''}
          </span>
        ))}
        <span>⚽ goal · 🟥 red card</span>
      </div>
      <div className="chart-wrap">
        <svg ref={ref} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Polymarket win probability over match time" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
          {[0, 0.25, 0.5, 0.75, 1].map((g) => (
            <g key={g}>
              <line x1={M.l} x2={W - M.r} y1={y(g)} y2={y(g)} stroke="var(--line)" strokeWidth={1} strokeDasharray={g === 0 || g === 1 ? undefined : '2 4'} />
              <text x={M.l - 6} y={y(g) + 4} textAnchor="end" fontSize={10} fill="var(--text-muted)">
                {g * 100}%
              </text>
            </g>
          ))}
          {[0, 15, 30, 45, 60, 75, 90].filter((t) => t <= maxMin).map((t) => (
            <text key={t} x={x(t)} y={H - 8} textAnchor="middle" fontSize={10} fill="var(--text-muted)">
              {t}'
            </text>
          ))}
          <line x1={x(45)} x2={x(45)} y1={M.t} y2={H - M.b} stroke="var(--line)" />

          {markers.map((e) => (
            <g key={e.id}>
              <title>{`${e.clock} ${e.text}`}</title>
              <line x1={x(e.minute!)} x2={x(e.minute!)} y1={M.t - 4} y2={H - M.b} stroke={e.kind === 'red' ? '#ec4647' : 'var(--text-secondary)'} strokeDasharray="3 3" strokeWidth={1} />
              <text x={x(e.minute!)} y={M.t - 9} textAnchor="middle" fontSize={13}>
                {e.kind === 'red' ? '🟥' : '⚽'}
              </text>
              <text x={x(e.minute!)} y={M.t - 9} dx={9} fontSize={9} fill={e.teamId === homeTeamId ? 'var(--series-home)' : 'var(--series-away)'}>
                {e.teamId === homeTeamId ? homeAbbr : e.teamId ? awayAbbr : ''}
              </text>
            </g>
          ))}

          {SERIES.map((s) => (
            <path
              key={s.key}
              d={pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.x).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join('')}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {labels.map((l) => (
            <g key={l.key}>
              <circle cx={x(last.x)} cy={y(last[l.key])} r={4} fill={l.color} stroke="var(--surface-1)" strokeWidth={2} />
              <rect x={W - M.r + 8} y={l.y - 5} width={8} height={8} rx={2} fill={l.color} />
              <text x={W - M.r + 20} y={l.y + 3} fontSize={11} fill="var(--text-primary)" fontWeight={700}>
                {names[l.key]} {pct(l.v)}
              </text>
            </g>
          ))}

          {hp && (
            <g pointerEvents="none">
              <line x1={x(hp.x)} x2={x(hp.x)} y1={M.t} y2={H - M.b} stroke="var(--text-secondary)" strokeWidth={1} />
              {SERIES.map((s) => (
                <circle key={s.key} cx={x(hp.x)} cy={y(hp[s.key])} r={4.5} fill={s.color} stroke="var(--surface-1)" strokeWidth={2} />
              ))}
            </g>
          )}
          {/* Transparent hit area larger than the marks */}
          <rect x={M.l} y={M.t} width={W - M.l - M.r} height={H - M.t - M.b} fill="transparent" />
        </svg>
        {hp && (
          <div className="chart-tip tabular" style={{ left: `${Math.min(70, (x(hp.x) / W) * 100)}%`, top: 8 }}>
            <div>
              <b>{hp.minute != null ? `${hp.minute}'` : '—'}</b>
              <span className="muted">{new Date(hp.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            {SERIES.map((s) => (
              <div key={s.key}>
                <span>
                  <i className="sw" style={{ background: s.color }} />
                  {names[s.key]}
                </span>
                <b>{pct(hp[s.key])}</b>
              </div>
            ))}
          </div>
        )}
      </div>
      <details className="datatable">
        <summary>Show data table</summary>
        <table>
          <thead>
            <tr>
              <th>Min</th>
              <th>{homeAbbr}</th>
              <th>Draw</th>
              <th>{awayAbbr}</th>
            </tr>
          </thead>
          <tbody>
            {pts.filter((_, i) => i % Math.max(1, Math.floor(pts.length / 40)) === 0 || i === pts.length - 1).map((p) => (
              <tr key={p.t}>
                <td>{p.minute}'</td>
                <td>{pct(p.home)}</td>
                <td>{pct(p.draw)}</td>
                <td>{pct(p.away)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
