import fs from 'node:fs';
import path from 'node:path';

// Load ./.env for local development (Render injects env vars directly).
if (fs.existsSync('.env')) process.loadEnvFile?.('.env');

function num(name: string, def: number, min = 1000): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.max(min, v) : def;
}

/**
 * ESPN league slug -> Polymarket sport code (the slug prefix, e.g. "epl-ars-che-2026-12-12").
 * Codes come from https://gamma-api.polymarket.com/sports. Leagues without a code still show,
 * they just never get a market.
 */
export const KNOWN_LEAGUE_CODES: Record<string, string> = {
  'eng.1': 'epl',
  'esp.1': 'lal',
  'ita.1': 'sea',
  'ger.1': 'bun',
  'fra.1': 'fl1',
  'usa.1': 'mls',
  'uefa.champions': 'ucl',
  'uefa.europa': 'uel',
  'uefa.europa.conf': 'col',
  'eng.2': 'elc',
  'ned.1': 'ere',
  'tur.1': 'tur',
  'mex.1': 'mex',
  'ksa.1': 'spl',
  'esp.2': 'es2',
  'ger.2': 'bl2',
  'ita.2': 'itsb',
  'fra.2': 'fr2',
  'bra.1': 'bra',
  'eng.fa': 'efa',
  'eng.league_cup': 'efl',
  'esp.copa_del_rey': 'cdr',
  'ger.dfb_pokal': 'dfb',
  'ita.coppa_italia': 'itc',
  'fra.coupe_de_france': 'cde',
  'conmebol.libertadores': 'lib',
  'fifa.world': 'fifwc',
};

const DEFAULT_LEAGUES = 'eng.1,esp.1,ita.1,ger.1,fra.1,usa.1,uefa.champions,uefa.europa';

export interface LeagueConfig {
  espn: string;
  polymarket: string | null;
}

/** Parses "eng.1,esp.1,por.1:por" — an optional ":code" sets/overrides the Polymarket code. */
export function parseLeagues(spec: string): LeagueConfig[] {
  const out: LeagueConfig[] = [];
  const seen = new Set<string>();
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [espn, code] = part.split(':').map((s) => s.trim());
    if (!espn || seen.has(espn)) continue;
    seen.add(espn);
    out.push({ espn, polymarket: code || KNOWN_LEAGUE_CODES[espn] || null });
  }
  return out;
}

const leagueSpec = [process.env.LEAGUES || DEFAULT_LEAGUES, process.env.EXTRA_LEAGUES || ''].filter(Boolean).join(',');

export const config = {
  port: Number(process.env.PORT) || 3000,
  adminPassword: process.env.ADMIN_PASSWORD || '',
  dataDir: path.resolve(process.env.DATA_DIR || './data'),
  leagues: parseLeagues(leagueSpec),
  pollPolymarketMs: num('POLL_POLYMARKET_MS', 60_000),
  pollPricesMs: num('POLL_PRICES_MS', 15_000),
  pollScoreboardMs: num('POLL_SCOREBOARD_MS', 30_000),
  pollSummaryMs: num('POLL_SUMMARY_MS', 12_000),
  simSpeed: num('SIM_SPEED', 15, 1),
  disableLive: process.env.DISABLE_LIVE_POLLING === '1',
  gammaBase: process.env.POLYMARKET_GAMMA_URL || 'https://gamma-api.polymarket.com',
  clobBase: process.env.POLYMARKET_CLOB_URL || 'https://clob.polymarket.com',
  espnBase: process.env.ESPN_BASE_URL || 'https://site.api.espn.com/apis/site/v2/sports/soccer',
};

export type AppConfig = typeof config;
