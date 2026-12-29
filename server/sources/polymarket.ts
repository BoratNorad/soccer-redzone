// Polymarket Gamma (events/markets) + CLOB (midpoints). Public, no key.
import type { Probs } from '../../shared/types';
import { Feed } from '../http';

// ---- Raw shapes (verified against live responses, Dec 2026) ----
interface GammaTeam {
  name: string;
  alias?: string | null;
  abbreviation?: string;
  logo?: string;
  ordering?: 'home' | 'away';
}
interface GammaMarket {
  slug: string;
  question: string;
  groupItemTitle?: string;
  outcomes: string; // JSON string '["Yes","No"]'
  outcomePrices?: string; // JSON string '["0.535","0.465"]'
  clobTokenIds?: string; // JSON string
  sportsMarketType?: string; // 'moneyline' | 'spreads' | ...
  volume24hr?: number;
  closed?: boolean;
}
interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  startTime?: string;
  endDate?: string;
  gameId?: number | null;
  volume24hr?: number;
  live?: boolean;
  ended?: boolean;
  closed?: boolean;
  teams?: GammaTeam[] | null;
  markets?: GammaMarket[];
}
interface GammaSport {
  sport: string;
  series: string;
}

// ---- Normalized ----
export interface PolyGame {
  gameId: string;
  sportCode: string;
  slug: string; // base event slug
  title: string;
  kickoff: number;
  homeNames: string[];
  awayNames: string[];
  homeLogo?: string;
  awayLogo?: string;
  volume24h: number; // summed over all events of the game
  probs: Probs | null;
  tokens: { home?: string; draw?: string; away?: string };
  url: string;
  ended: boolean;
}

const parseArr = (s?: string): string[] => {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/** "epl-mac-che-2026-12-12-more-markets" -> "epl-mac-che-2026-12-12" */
export function baseSlug(slug: string): string {
  const m = slug.match(/^(.*?-\d{4}-\d{2}-\d{2})(?:-.*)?$/);
  return m ? m[1] : slug;
}

function splitTitle(title: string): [string, string] | null {
  const m = title.replace(/\s+-\s+.*$/, '').match(/^(.*?)\s+vs\.?\s+(.*)$/i);
  return m ? [m[1].trim(), m[2].trim()] : null;
}

/** Group raw events into games and extract the moneyline 1X2 prices from the base event. */
export function eventsToGames(events: GammaEvent[], sportCode: string): PolyGame[] {
  const groups = new Map<string, GammaEvent[]>();
  for (const e of events) {
    const key = e.gameId ? `g${e.gameId}` : `s${baseSlug(e.slug)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(e);
  }
  // Events without a gameId (e.g. "-total-corners") join their base slug's group if it has one.
  for (const [key, evs] of [...groups]) {
    if (!key.startsWith('s')) continue;
    const slug = key.slice(1);
    const target = [...groups.entries()].find(([k, g]) => k.startsWith('g') && g.some((x) => baseSlug(x.slug) === slug));
    if (target) {
      target[1].push(...evs);
      groups.delete(key);
    }
  }

  const games: PolyGame[] = [];
  for (const [key, evs] of groups) {
    const base =
      evs.find((e) => e.slug === baseSlug(e.slug) && (e.markets ?? []).some((m) => m.sportsMarketType === 'moneyline')) ??
      evs.find((e) => (e.markets ?? []).filter((m) => m.sportsMarketType === 'moneyline').length === 3);
    if (!base) continue; // futures/outrights etc.
    const teams = base.teams ?? evs.find((e) => e.teams?.length)?.teams ?? [];
    let home = teams.find((t) => t.ordering === 'home');
    let away = teams.find((t) => t.ordering === 'away');
    const split = splitTitle(base.title);
    if ((!home || !away) && split) {
      home = home ?? teams.find((t) => t.name === split[0]) ?? { name: split[0] };
      away = away ?? teams.find((t) => t.name === split[1]) ?? { name: split[1] };
    }
    if (!home || !away) continue;

    // Moneyline markets: "<base>-<abbr>" for each team and "<base>-draw".
    const ml = (base.markets ?? []).filter((m) => m.sportsMarketType === 'moneyline' && !m.closed);
    const yes = (m?: GammaMarket) => {
      if (!m) return undefined;
      const outcomes = parseArr(m.outcomes);
      const prices = parseArr(m.outcomePrices).map(Number);
      const tokens = parseArr(m.clobTokenIds);
      const i = Math.max(0, outcomes.findIndex((o) => o.toLowerCase() === 'yes'));
      return { price: prices[i], token: tokens[i] };
    };
    const findTeamMarket = (t: GammaTeam) =>
      ml.find((m) => t.abbreviation && m.slug === `${base.slug}-${t.abbreviation}`) ??
      ml.find((m) => m.groupItemTitle === t.name) ??
      ml.find((m) => m.question.includes(t.name) && !/draw/i.test(m.question));
    const hm = yes(findTeamMarket(home));
    const am = yes(findTeamMarket(away));
    const dm = yes(ml.find((m) => m.slug.endsWith('-draw') || /draw/i.test(m.groupItemTitle ?? '')));
    const probs =
      hm?.price != null && am?.price != null && dm?.price != null && [hm.price, am.price, dm.price].every(Number.isFinite)
        ? { home: hm.price, draw: dm.price, away: am.price }
        : null;

    const kickoff = Date.parse(base.startTime ?? base.endDate ?? '');
    if (!Number.isFinite(kickoff)) continue;
    games.push({
      gameId: key,
      sportCode,
      slug: base.slug,
      title: base.title,
      kickoff,
      homeNames: [home.name, home.alias].filter((x): x is string => !!x),
      awayNames: [away.name, away.alias].filter((x): x is string => !!x),
      homeLogo: home.logo,
      awayLogo: away.logo,
      volume24h: evs.reduce((s, e) => s + (Number(e.volume24hr) || 0), 0),
      probs,
      tokens: { home: hm?.token, draw: dm?.token, away: am?.token },
      url: `https://polymarket.com/event/${base.slug}`,
      ended: !!base.ended || !!base.closed,
    });
  }
  return games;
}

export class PolymarketSource {
  readonly gamma: Feed;
  readonly clob: Feed;
  private seriesByCode = new Map<string, string[]>();
  private seriesFetchedAt = 0;

  constructor(
    private readonly gammaBase: string,
    private readonly clobBase: string,
    pollMs: number,
    pricePollMs: number,
  ) {
    this.gamma = new Feed('Polymarket', pollMs);
    this.clob = new Feed('Polymarket prices', pricePollMs);
  }

  async seriesFor(code: string): Promise<string[]> {
    if (Date.now() - this.seriesFetchedAt > 6 * 3600_000 || !this.seriesByCode.size) {
      let sports: GammaSport[];
      try {
        sports = await this.gamma.json<GammaSport[]>(`${this.gammaBase}/sports`, {}, 'sports');
      } catch (e) {
        if (this.seriesByCode.size) return this.seriesByCode.get(code) ?? []; // keep using the old list
        throw e;
      }
      this.seriesByCode.clear();
      for (const s of sports) {
        const ids = String(s.series ?? '').split(',').map((x) => x.trim()).filter(Boolean);
        if (ids.length) this.seriesByCode.set(s.sport, ids);
      }
      this.seriesFetchedAt = Date.now();
    }
    return this.seriesByCode.get(code) ?? [];
  }

  /** Games for one Polymarket sport code kicking off between now-14h and now+30h (endDate = kickoff). */
  async gamesFor(code: string): Promise<PolyGame[]> {
    const series = await this.seriesFor(code);
    const now = Date.now();
    const min = new Date(now - 14 * 3600_000).toISOString();
    const max = new Date(now + 30 * 3600_000).toISOString();
    const events = new Map<string, GammaEvent>(); // by id: pages can shift between requests
    for (const id of series) {
      // Gamma caps a page at 100 events whatever the limit (verified), so a full page means more.
      for (let offset = 0; offset < 1000; offset += 100) {
        const url = `${this.gammaBase}/events?series_id=${id}&closed=false&end_date_min=${min}&end_date_max=${max}&limit=100&offset=${offset}`;
        const page = await this.gamma.json<GammaEvent[]>(url, {}, code);
        if (!Array.isArray(page)) throw new Error(`Polymarket ${code}: unexpected response`);
        for (const e of page) events.set(e.id, e);
        if (page.length < 100) break;
      }
    }
    return eventsToGames([...events.values()], code);
  }

  /** Batch midpoints from the CLOB: token id -> price. */
  async midpoints(tokenIds: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (let i = 0; i < tokenIds.length; i += 400) {
      const chunk = tokenIds.slice(i, i + 400);
      const res = await this.clob.json<Record<string, string>>(`${this.clobBase}/midpoints`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chunk.map((token_id) => ({ token_id }))),
      });
      for (const [k, v] of Object.entries(res)) {
        const n = Number(v);
        if (Number.isFinite(n)) out[k] = n;
      }
    }
    return out;
  }
}
