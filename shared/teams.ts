// Team-name normalization and Polymarket <-> ESPN match linking.
import { BUILTIN_ALIASES } from './aliases';

// Tokens that carry no identity ("FC", "CF", club-founding years, ...).
const STOP_TOKENS = new Set([
  'fc', 'cf', 'afc', 'sc', 'ac', 'ssc', 'as', 'us', 'cd', 'ud', 'sd', 'rc', 'rcd', 'bv', 'vfb', 'vfl',
  'sv', 'fk', 'sk', 'nk', 'gnk', 'if', 'bk', 'cp', 'ca', 'club', 'calcio', 'de', 'del', 'la', 'le', 'the', 'and',
  'football', 'futbol', 'clube', 'sad', 'kv', 'krc', 'rsc', 'ss', 'aj', 'ogc', 'losc', 'tsv', 'spvgg',
]);

const SPECIAL_CHARS: Record<string, string> = {
  ø: 'o', Ø: 'o', æ: 'ae', Æ: 'ae', ß: 'ss', ł: 'l', Ł: 'l', đ: 'd', Đ: 'd', ı: 'i', œ: 'oe', þ: 'th',
};

/** Lowercase, strip accents/punctuation, collapse whitespace. Keeps every token. */
export function basicNormalize(name: string): string {
  return name
    .replace(/[øØæÆßłŁđĐıœþ]/g, (c) => SPECIAL_CHARS[c] ?? c)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`.]/g, '') // "Be'er" -> "beer", "St." -> "st"
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Normalized identity tokens: basicNormalize minus stop tokens and pure numbers. */
export function tokens(name: string): string[] {
  const all = basicNormalize(name).split(' ').filter(Boolean);
  const kept = all.filter((t) => !STOP_TOKENS.has(t) && !/^\d+$/.test(t));
  return kept.length ? kept : all; // never return empty (e.g. "AC" alone)
}

export function normalizeTeam(name: string): string {
  return tokens(name).join(' ');
}

export type AliasMap = Record<string, string[]>;

export class TeamMatcher {
  private canonical = new Map<string, string>(); // normalized variant -> normalized canonical
  private canonCache = new Map<string, string>(); // linking re-compares the same names constantly
  version = 0; // bumped when aliases change

  constructor(extra: AliasMap = {}) {
    this.addAliases(BUILTIN_ALIASES);
    this.addAliases(extra);
  }

  addAliases(map: AliasMap) {
    this.version++;
    this.canonCache.clear();
    for (const [canon, variants] of Object.entries(map)) {
      const c = normalizeTeam(canon);
      this.canonical.set(c, c);
      for (const v of variants) this.canonical.set(normalizeTeam(v), c);
    }
  }

  /** Normalized name with alias resolution applied. */
  canon(name: string): string {
    let c = this.canonCache.get(name);
    if (c === undefined) {
      const n = normalizeTeam(name);
      c = this.canonical.get(n) ?? n;
      if (this.canonCache.size > 5000) this.canonCache.clear();
      this.canonCache.set(name, c);
    }
    return c;
  }

  /** Similarity 0..1 between two team names. */
  similarity(a: string, b: string): number {
    const ca = this.canon(a);
    const cb = this.canon(b);
    if (!ca || !cb) return 0;
    if (ca === cb) return 1;
    const ta = new Set(ca.split(' '));
    const tb = new Set(cb.split(' '));
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    if (inter === 0) return 0;
    const small = Math.min(ta.size, tb.size);
    const large = Math.max(ta.size, tb.size);
    if (inter === small) return 0.75 + 0.25 * (small / large); // one is a subset of the other
    return inter / (ta.size + tb.size - inter); // Jaccard
  }

  /** Best similarity over several spellings of the same team (e.g. name + alias). */
  bestSimilarity(namesA: string[], namesB: string[]): number {
    let best = 0;
    for (const a of namesA) for (const b of namesB) best = Math.max(best, this.similarity(a, b));
    return best;
  }
}

export interface LinkCandidate {
  key: string;
  home: string[]; // name variants
  away: string[];
  kickoff: number; // epoch ms
}

export interface LinkResult {
  pairs: { a: string; b: string; score: number }[];
  unmatchedA: { key: string; reason: string }[];
  unmatchedB: { key: string; reason: string }[];
}

export const KICKOFF_WINDOW_MS = 3 * 60 * 60 * 1000;
export const SIDE_THRESHOLD = 0.6;

/**
 * Link two sets of fixtures (A = Polymarket, B = ESPN). A pair qualifies when kickoffs
 * are within ±3h and both home and away names are similar enough. Swapped home/away is
 * accepted with a small penalty (some feeds disagree on who is "home" at neutral venues).
 * Pairs are chosen greedily by score so each fixture is used at most once.
 */
export function linkFixtures(
  matcher: TeamMatcher,
  a: LinkCandidate[],
  b: LinkCandidate[],
  windowMs = KICKOFF_WINDOW_MS,
): LinkResult {
  const scored: { a: string; b: string; score: number }[] = [];
  const bestReason = new Map<string, string>();
  for (const x of a) {
    for (const y of b) {
      if (Math.abs(x.kickoff - y.kickoff) > windowMs) continue;
      const hh = matcher.bestSimilarity(x.home, y.home);
      const aa = matcher.bestSimilarity(x.away, y.away);
      const straight = Math.min(hh, aa) >= SIDE_THRESHOLD ? hh + aa : 0;
      const ha = matcher.bestSimilarity(x.home, y.away);
      const ah = matcher.bestSimilarity(x.away, y.home);
      const swapped = Math.min(ha, ah) >= SIDE_THRESHOLD ? ha + ah - 0.1 : 0;
      const score = Math.max(straight, swapped);
      if (score > 0) {
        // Small tie-breaker for closer kickoff times.
        const timeBonus = 0.05 * (1 - Math.abs(x.kickoff - y.kickoff) / windowMs);
        scored.push({ a: x.key, b: y.key, score: score + timeBonus });
      } else {
        const partial = Math.max(hh, aa, ha, ah);
        if (partial > 0 && !bestReason.has(x.key)) {
          bestReason.set(x.key, `partial name match with "${y.home[0]} vs ${y.away[0]}" (${partial.toFixed(2)})`);
        }
      }
    }
  }
  scored.sort((p, q) => q.score - p.score);
  const usedA = new Set<string>();
  const usedB = new Set<string>();
  const pairs: LinkResult['pairs'] = [];
  for (const p of scored) {
    if (usedA.has(p.a) || usedB.has(p.b)) continue;
    usedA.add(p.a);
    usedB.add(p.b);
    pairs.push(p);
  }
  return {
    pairs,
    unmatchedA: a
      .filter((x) => !usedA.has(x.key))
      .map((x) => ({ key: x.key, reason: bestReason.get(x.key) ?? 'no fixture with similar team names within ±3h' })),
    unmatchedB: b.filter((y) => !usedB.has(y.key)).map((y) => ({ key: y.key, reason: 'no Polymarket market found' })),
  };
}
