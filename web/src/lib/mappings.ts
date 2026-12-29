// Export/import file for stream mappings. The free hosting plan has no disk, so this file is
// the only copy that survives a server restart.
import { isValidStreamUrl } from '../../../shared/embed';
import type { BoardMatch, StreamRef } from '../../../shared/types';
import { calledOff } from './board';

export type StreamMap = Record<string, StreamRef[]>;

export interface MappingEntry {
  id: string;
  match?: string; // "Arsenal vs Chelsea", for people reading the file
  league?: string;
  kickoff?: string;
  streams: StreamRef[];
}

export interface MappingFile {
  app: 'soccer-redzone';
  kind: 'stream-mappings';
  version: 1;
  exportedAt: string;
  matches: MappingEntry[];
}

export const MAX_STREAMS = 8; // same limit as the server

export function buildExport(streams: StreamMap, matches: BoardMatch[], now = Date.now()): MappingFile {
  const byId = new Map(matches.map((m) => [m.id, m]));
  return {
    app: 'soccer-redzone',
    kind: 'stream-mappings',
    version: 1,
    exportedAt: new Date(now).toISOString(),
    matches: Object.entries(streams)
      .filter(([, list]) => list.length)
      .map(([id, list]) => {
        const m = byId.get(id);
        return { id, ...(m ? { match: `${m.home.name} vs ${m.away.name}`, league: m.leagueName, kickoff: m.kickoff } : {}), streams: list };
      }),
  };
}

export interface ImportPlan {
  entries: MappingEntry[];
  problems: string[]; // things skipped, in plain words
}

/** Accepts our export file, or the bare { matchId: [streams] } object the admin API returns. */
export function parseImport(text: string): ImportPlan {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('That file isn’t valid JSON.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('That file doesn’t contain stream mappings.');
  const obj = raw as Record<string, unknown>;
  let list: unknown[];
  if (Array.isArray(obj.matches)) list = obj.matches;
  else if (Object.values(obj).length && Object.values(obj).every(Array.isArray)) list = Object.entries(obj).map(([id, streams]) => ({ id, streams }));
  else throw new Error('That file doesn’t contain stream mappings.');

  const problems: string[] = [];
  const entries = new Map<string, MappingEntry>();
  for (const item of list) {
    const e = (item ?? {}) as Partial<MappingEntry>;
    const id = String(e.id ?? '');
    const name = typeof e.match === 'string' && e.match ? e.match : `match ${id || '(no id)'}`;
    if (!/^[A-Za-z0-9][\w.-]{0,39}$/.test(id) || !Array.isArray(e.streams)) {
      problems.push(`${name}: not a valid entry`);
      continue;
    }
    const good: StreamRef[] = [];
    for (const s of e.streams as Partial<StreamRef>[]) {
      const url = String(s?.url ?? '').trim();
      if (!isValidStreamUrl(url)) {
        problems.push(`${name}: “${url.slice(0, 60) || 'empty'}” isn’t a web address`);
        continue;
      }
      const delay = Number(s.delaySec ?? 0);
      good.push({
        id: typeof s.id === 'string' && s.id ? s.id : newStreamId(),
        url,
        ...(s.label ? { label: String(s.label) } : {}),
        delaySec: Number.isFinite(delay) ? Math.min(600, Math.max(0, Math.round(delay))) : 0,
      });
    }
    if (good.length > MAX_STREAMS) {
      problems.push(`${name}: only the first ${MAX_STREAMS} streams are kept`);
      good.length = MAX_STREAMS;
    }
    if (good.length) entries.set(id, { id, match: typeof e.match === 'string' ? e.match : undefined, streams: good });
  }
  return { entries: [...entries.values()], problems };
}

export function newStreamId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Drops blank rows and compares only what gets saved. */
export function sameStreams(a: StreamRef[], b: StreamRef[]): boolean {
  const norm = (l: StreamRef[]) => JSON.stringify(l.filter((s) => s.url.trim()).map((s) => [s.url.trim(), s.label?.trim() || '', s.delaySec || 0]));
  return norm(a) === norm(b);
}

// ---------------- Admin list ----------------

export type AdminView = 'all' | 'live' | 'todo' | 'mapped';

/** Live first, then by kickoff, finished last. Every word of the search must match. */
export function adminList(matches: BoardMatch[], streams: StreamMap, view: AdminView, query: string): BoardMatch[] {
  const strip = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = strip(query).split(/\s+/).filter(Boolean);
  const order = { in: 0, pre: 1, post: 2 } as const;
  const v = (m: BoardMatch) => m.market?.volume24h ?? -1;
  return matches
    .filter((m) => {
      const mapped = (streams[m.id]?.length ?? 0) > 0;
      if (view === 'live' && m.state !== 'in') return false;
      if (view === 'mapped' && !mapped) return false;
      if (view === 'todo' && (mapped || m.state === 'post' || calledOff(m))) return false;
      const hay = strip(`${m.home.name} ${m.home.abbr} ${m.away.name} ${m.away.abbr} ${m.leagueName} ${m.id}`);
      return words.every((w) => hay.includes(w));
    })
    .sort(
      (a, b) =>
        order[a.state] - order[b.state] ||
        (a.state === 'in' ? v(b) - v(a) : 0) ||
        Date.parse(a.kickoff) - Date.parse(b.kickoff) ||
        v(b) - v(a) ||
        a.home.name.localeCompare(b.home.name),
    );
}
