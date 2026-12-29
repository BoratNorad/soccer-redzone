import type { BoardMatch } from '../../../shared/types';
import { calledOff, heldUp } from './board';

export function fmtVolume(v: number | null | undefined): string {
  if (v == null) return '—';
  if (v >= 1e6) return `$${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e3) return `$${Math.round(v / 1e3)}K`;
  return `$${Math.round(v)}`;
}

export const pct = (p: number | null | undefined) => (p == null ? '—' : `${Math.round(p * 100)}%`);

export function kickoffTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function statusText(m: BoardMatch): string {
  const special = calledOff(m) ?? heldUp(m);
  if (special) return special;
  if (m.state === 'pre') return kickoffTime(m.kickoff);
  if (m.state === 'post') return m.clock || 'FT';
  return m.clock || 'LIVE';
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

export function shortScore(m: BoardMatch): string {
  return `${m.home.abbr} ${m.home.score}-${m.away.score} ${m.away.abbr}`;
}
