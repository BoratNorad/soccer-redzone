// Play classification shared by the ESPN parser, the trigger detector and the simulator.
import type { CommentaryItem, Lineup, StatRow, TimelineEvent, TimelineKind, TriggerKind } from '../shared/types';

/** A normalized play from ESPN keyEvents/commentary (or a sim fixture). */
export interface RawPlay {
  id: string;
  seq: number; // ordering
  type: string; // ESPN play.type.type, e.g. "goal---header", "" if none
  text: string;
  clock: string; // "63'", "45'+2'"
  sec: number | null; // clock.value in seconds (resets to 2700 at the start of the 2nd half)
  period?: number;
  teamId?: string;
  teamName?: string;
  key: boolean; // appeared in keyEvents
  scorer?: string; // first athlete involved (keyEvents), if any
}

export interface ParsedSummary {
  plays: RawPlay[];
  timeline: TimelineEvent[];
  commentary: CommentaryItem[];
  stats: StatRow[];
  lineups: Lineup[];
}

/** "45'+5'" -> 50, "63'" -> 63, "" -> null */
export function clockToMinute(clock: string | undefined | null): number | null {
  if (!clock) return null;
  const m = clock.match(/(\d+)'?(?:\s*\+\s*(\d+))?/);
  if (!m) return null;
  return Number(m[1]) + (m[2] ? Number(m[2]) : 0);
}

const PEN_AWARDED = /^Penalty (conceded by|[A-Z][^.]*\.\s.*draws a foul in the penalty area)/;
const VAR_TEXT = /\bVAR\b.*\b(check|checking|review|reviewing)\b|^VAR Decision|GOAL OVERTURNED BY VAR/i;

export function timelineKind(p: RawPlay): TimelineKind | null {
  const t = p.type;
  if (t === 'own-goal') return 'own_goal';
  if (t === 'penalty---scored') return 'penalty_goal';
  if (t.startsWith('goal')) return 'goal';
  if (t === 'penalty---missed' || t === 'penalty---saved') return 'penalty_miss';
  if (t === 'red-card' || t === 'yellow-red-card' || t === 'second-yellow-card') return 'red';
  if (t === 'yellow-card') return /second yellow/i.test(p.text) ? 'red' : 'yellow';
  if (t === 'substitution') return 'sub';
  if (t.startsWith('var') || t === 'deleted-after-review' || VAR_TEXT.test(p.text)) return 'var';
  if (PEN_AWARDED.test(p.text)) return 'penalty_awarded';
  if (['kickoff', 'halftime', 'start-2nd-half', 'end-regular-time', 'full-time', 'start-extra-time', 'end-extra-time'].includes(t))
    return 'period';
  return null;
}

/** Which RedZone trigger (if any) a new play fires. */
export function triggerKind(p: RawPlay): TriggerKind | null {
  // Shootout kicks use the same play types as in-game penalties but don't change the score.
  if (p.period === 5) return p.type.startsWith('penalty---') ? 'penalty' : null;
  const k = timelineKind(p);
  if (k === 'goal' || k === 'own_goal' || k === 'penalty_goal') return 'goal';
  if (k === 'penalty_awarded') return 'penalty';
  if (k === 'var') return 'var';
  if (k === 'red') return 'red_card';
  if (p.type === 'shot-on-target' || p.type === 'shot-hit-woodwork' || /big chance/i.test(p.text)) return 'chance';
  return null;
}

/** Player name from commentary like "Goal! A 1, B 0. Bukayo Saka (Arsenal) right footed..." */
export function playerFromText(text: string): string | null {
  const own = text.match(/Own Goal by ([^,]+),/i);
  if (own) return own[1].trim();
  const m = text.match(/(?:^|\.\s+)([A-ZÀ-Ý][^().!]+?)\s+\([^)]+\)/);
  return m ? m[1].trim() : null;
}

/** "Bukayo Saka" -> "Saka"; single names stay. */
export function shortName(full: string): string {
  const parts = full.trim().split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ') : full;
}

export function triggerLabel(kind: TriggerKind, p: RawPlay): string {
  const min = p.clock || '';
  const who = p.scorer ?? playerFromText(p.text);
  const name = who ? shortName(who) : p.teamName ?? '';
  switch (kind) {
    case 'goal':
      if (p.type === 'own-goal') return `OWN GOAL — ${name} ${min}`.trim();
      return `GOAL — ${name} ${min}${p.type === 'penalty---scored' ? ' (pen)' : ''}`.trim();
    case 'penalty': {
      if (p.period === 5) return `Penalty shootout — ${name} ${p.type === 'penalty---scored' ? 'scores' : 'misses'}`;
      const team = p.text.match(/^Penalty ([^.]+)\.\s/)?.[1];
      return `Penalty awarded${team && !/^conceded/.test(team) ? ` — ${team}` : ''} ${min}`.trim();
    }
    case 'var':
      if (/OVERTURNED|No Goal/i.test(p.text)) return `VAR — goal ruled out ${min}`.trim();
      return `VAR review ${min}`.trim();
    case 'red_card':
      return `Red card — ${name} ${min}`.trim();
    case 'chance':
      if (p.type === 'shot-hit-woodwork') return `Off the woodwork — ${name} ${min}`.trim();
      return `Big chance — ${name} ${min}`.trim();
    default:
      return p.text.slice(0, 60);
  }
}

const PERIOD_TEXT: Record<string, string> = {
  kickoff: 'Kick-off',
  halftime: 'Half-time',
  'start-2nd-half': 'Second half begins',
  'end-regular-time': 'End of regular time',
  'full-time': 'Full time',
  'start-extra-time': 'Extra time begins',
  'end-extra-time': 'End of extra time',
};

export function buildTimeline(plays: RawPlay[]): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  let lastPenMinute = -10;
  for (const p of plays) {
    const kind = timelineKind(p);
    if (!kind) continue;
    // Only keyEvents (and penalty awards / VAR from commentary) make the timeline.
    if (!p.key && kind !== 'penalty_awarded' && kind !== 'var') continue;
    const minute = clockToMinute(p.clock);
    if (kind === 'penalty_awarded') {
      // ESPN posts "Penalty conceded by X" and "Penalty Team. Y draws a foul" as a pair.
      if (minute != null && Math.abs(minute - lastPenMinute) <= 1) continue;
      lastPenMinute = minute ?? lastPenMinute;
    }
    if (kind === 'var' && out.some((e) => e.kind === 'var' && e.minute === minute)) continue;
    const text = p.text || PERIOD_TEXT[p.type] || p.type.replace(/-+/g, ' ');
    out.push({ id: p.id, kind, minute, clock: p.clock, teamId: p.teamId, text, short: p.scorer });
  }
  return out;
}

export function buildCommentary(plays: RawPlay[], max = 200): CommentaryItem[] {
  return plays
    .filter((p) => p.text)
    .slice(-max)
    .reverse()
    .map((p) => ({ seq: p.seq, clock: p.clock, text: p.text, type: p.type || undefined }));
}

// ---- Stats ----
const STAT_ROWS: { key: string; label: string; match: RegExp; pct?: boolean }[] = [
  { key: 'possession', label: 'Possession', match: /^possessionPct$/, pct: true },
  { key: 'xg', label: 'xG', match: /^(expectedGoals|xG|totalXG)$/i },
  { key: 'shots', label: 'Shots', match: /^totalShots$/ },
  { key: 'sot', label: 'On target', match: /^shotsOnTarget$/ },
  { key: 'corners', label: 'Corners', match: /^wonCorners$/ },
  { key: 'fouls', label: 'Fouls', match: /^foulsCommitted$/ },
  { key: 'yellow', label: 'Yellow cards', match: /^yellowCards$/ },
  { key: 'red', label: 'Red cards', match: /^redCards$/ },
  { key: 'offsides', label: 'Offsides', match: /^offsides$/ },
  { key: 'saves', label: 'Saves', match: /^saves$/ },
  { key: 'passPct', label: 'Pass accuracy', match: /^passPct$/, pct: true },
];

export function buildStats(home: Record<string, string>, away: Record<string, string>): StatRow[] {
  const rows: StatRow[] = [];
  for (const def of STAT_ROWS) {
    const key = Object.keys(home).find((k) => def.match.test(k)) ?? Object.keys(away).find((k) => def.match.test(k));
    if (!key) continue;
    const fmt = (v?: string) => {
      if (v == null || v === '') return '–';
      if (!def.pct) return v;
      const n = Number(v);
      if (!Number.isFinite(n)) return v;
      return `${Math.round(n <= 1 ? n * 100 : n)}%`;
    };
    rows.push({ key: def.key, label: def.label, home: fmt(home[key]), away: fmt(away[key]) });
  }
  return rows;
}
