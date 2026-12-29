import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProbPoint, TimelineEvent } from '../../../shared/types';
import { pct } from '../lib/format';

const M = { l: 32, r: 8, t: 18, b: 18 };
const SERIES = [
  { key: 'home', color: 'var(--series-home)' },
  { key: 'draw', color: 'var(--series-draw)' },
  { key: 'away', color: 'var(--series-away)' },
] as const;

/** Points that share a minute are spread across it, and the clock never runs backwards (half-time). */
function withX(history: ProbPoint[]) {
  const out: (ProbPoint & { x: number })[] = [];
  for (let i = 0; i < history.length; ) {
    const min = history[i].minute ?? 0;
    let j = i;
    while (j < history.length && (history[j].minute ?? 0) === min) j++;
    for (let k = i; k < j; k++) out.push({ ...history[k], x: Math.max(out.at(-1)?.x ?? 0, min - 1 + (k - i + 1) / (j - i)) });
    i = j;
  }
  return out;
}

/** Win probability over match time, drawn at its real pixel size so text stays readable on a phone. */
export function RzProbChart({ history, events, homeAbbr, awayAbbr }: { history: ProbPoint[]; events: TimelineEvent[]; homeAbbr: string; awayAbbr: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(ref.current!);
    return () => ro.disconnect();
  }, []);
  const pts = useMemo(() => withX(history), [history]);
  const { w, h } = size;
  const maxMin = Math.max(95, (pts.at(-1)?.x ?? 0) + 1);
  const x = (m: number) => M.l + (Math.max(0, m) / maxMin) * (w - M.l - M.r);
  const y = (p: number) => M.t + (1 - p) * (h - M.t - M.b);
  const marks = events.filter((e) => e.minute != null && ['goal', 'own_goal', 'penalty_goal', 'red'].includes(e.kind));
  const names = { home: homeAbbr, draw: 'Draw', away: awayAbbr };
  const hp = hover != null ? pts[Math.min(hover, pts.length - 1)] : null;

  return (
    <div
      className="rzp-chart"
      ref={ref}
      onPointerLeave={() => setHover(null)}
      onPointerMove={(ev) => {
        const mx = ev.clientX - ref.current!.getBoundingClientRect().left;
        let best = 0;
        pts.forEach((p, i) => {
          if (Math.abs(x(p.x) - mx) < Math.abs(x(pts[best].x) - mx)) best = i;
        });
        setHover(pts.length ? best : null);
      }}
    >
      {w > 60 && h > 60 && (
        <svg width={w} height={h} role="img" aria-label={`Win probability over match time: ${homeAbbr}, draw, ${awayAbbr}`}>
          {[0, 0.5, 1].map((g) => (
            <g key={g}>
              <line x1={M.l} x2={w - M.r} y1={y(g)} y2={y(g)} stroke="var(--line)" />
              <text x={M.l - 6} y={y(g) + 4} textAnchor="end" fontSize={10} fill="var(--text-secondary)">
                {g * 100}%
              </text>
            </g>
          ))}
          {[0, 45, 90].map((t) => (
            <text key={t} x={x(t)} y={h - 4} textAnchor={t ? 'middle' : 'start'} fontSize={10} fill="var(--text-secondary)">
              {t}'
            </text>
          ))}
          {marks.map((e) => (
            <g key={e.id}>
              <title>{`${e.clock} ${e.text}`}</title>
              <line x1={x(e.minute!)} x2={x(e.minute!)} y1={M.t} y2={h - M.b} stroke="var(--text-muted)" strokeDasharray="2 3" />
              <text x={x(e.minute!)} y={M.t - 5} textAnchor="middle" fontSize={11}>
                {e.kind === 'red' ? '🟥' : '⚽'}
              </text>
            </g>
          ))}
          {SERIES.map((s) => (
            <path key={s.key} d={pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.x).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join('')} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {pts.length > 0 &&
            SERIES.map((s) => <circle key={s.key} cx={x((hp ?? pts.at(-1)!).x)} cy={y((hp ?? pts.at(-1)!)[s.key])} r={4} fill={s.color} stroke="var(--surface-1)" strokeWidth={2} />)}
          {hp && <line x1={x(hp.x)} x2={x(hp.x)} y1={M.t} y2={h - M.b} stroke="var(--text-secondary)" />}
        </svg>
      )}
      {hp && (
        <div className="rzp-tip tabular" style={x(hp.x) > w / 2 ? { right: w - x(hp.x) + 10 } : { left: x(hp.x) + 10 }}>
          <b>{hp.minute}'</b>
          {SERIES.map((s) => (
            <div key={s.key}>
              <i className="rzp-sw" style={{ background: s.color }} />
              {names[s.key]} <b>{pct(hp[s.key])}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
