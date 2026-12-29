import { describe, expect, it } from 'vitest';
import type { BoardMatch } from '../shared/types';
import { adminList, buildExport, parseImport, sameStreams } from '../web/src/lib/mappings';

const m = (id: string, home: string, state: 'pre' | 'in' | 'post', kickoff: string, vol?: number) =>
  ({
    id,
    leagueName: 'English League One',
    state,
    kickoff,
    home: { name: home, abbr: home.slice(0, 3) },
    away: { name: 'Opponent', abbr: 'OPP' },
    market: vol ? { volume24h: vol } : null,
  }) as unknown as BoardMatch;
const S = { id: 's1', url: 'https://example.com/embed', delaySec: 5 };

describe('mappings export/import', () => {
  it('round-trips, keeping matches that left the board', () => {
    const file = buildExport({ '1': [S], '2': [{ ...S, label: 'Main' }], '3': [] }, [m('1', 'Wrexham', 'in', '2026-12-29T18:00Z')], 0);
    expect(file.matches.map((e) => [e.id, e.match])).toEqual([
      ['1', 'Wrexham vs Opponent'],
      ['2', undefined],
    ]);
    const plan = parseImport(JSON.stringify(file));
    expect(plan.problems).toEqual([]);
    expect(plan.entries.map((e) => [e.id, e.streams])).toEqual([
      ['1', [S]],
      ['2', [{ ...S, label: 'Main' }]],
    ]);
  });
  it('accepts the raw admin API shape', () => {
    expect(parseImport(JSON.stringify({ '1': [S] })).entries).toHaveLength(1);
  });
  it('skips bad entries and says why, and clamps delays', () => {
    const plan = parseImport(
      JSON.stringify({
        matches: [
          { id: '1', match: 'A vs B', streams: [{ url: 'javascript:alert(1)' }, { url: 'https://ok.example', delaySec: 9999 }] },
          { id: '__proto__', streams: [S] },
          null,
          { id: '4', streams: 'x' },
        ],
      }),
    );
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0].streams).toMatchObject([{ url: 'https://ok.example', delaySec: 600 }]);
    expect(plan.problems).toHaveLength(4);
  });
  it('rejects other files', () => {
    for (const t of ['nope', '[]', '{}', '{"a":1}', 'null']) expect(() => parseImport(t)).toThrow();
  });
  it('compares only what gets saved', () => {
    expect(sameStreams([S], [S, { id: 'x', url: ' ', delaySec: 0 }])).toBe(true);
    expect(sameStreams([S], [{ ...S, delaySec: 6 }])).toBe(false);
  });
});

describe('adminList', () => {
  const list = [
    m('p2', 'Bromley', 'pre', '2026-12-29T20:00Z'),
    m('done', 'Porto', 'post', '2026-12-28T20:00Z'),
    m('p1', 'Atlético', 'pre', '2026-12-29T18:00Z'),
    m('l1', 'Barnsley', 'in', '2026-12-29T17:00Z', 5),
    m('l2', 'Everton', 'in', '2026-12-29T17:30Z', 50),
  ];
  const ids = (v: Parameters<typeof adminList>[2], q = '') => adminList(list, { l1: [S] }, v, q).map((x) => x.id);
  it('puts live first, then by kickoff, finished last', () => expect(ids('all')).toEqual(['l2', 'l1', 'p1', 'p2', 'done']));
  it('filters by what still needs a stream', () => {
    expect(ids('todo')).toEqual(['l2', 'p1', 'p2']);
    expect(ids('mapped')).toEqual(['l1']);
  });
  it('searches without accents, matching every word', () => {
    expect(ids('all', 'atletico')).toEqual(['p1']);
    expect(ids('all', 'league one brom')).toEqual(['p2']);
  });
});
