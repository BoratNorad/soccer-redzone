import fs from 'node:fs';
import path from 'node:path';

// Load ./.env for local development (Render injects env vars directly).
if (fs.existsSync('.env')) process.loadEnvFile?.('.env');

function num(name: string, def: number, min = 1000): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.max(min, v) : def;
}

interface LeagueInfo {
  id: string; // numeric ESPN league id ("s:600~l:700~e:..." in event uids)
  name: string;
  code: string | null; // Polymarket sport code (the slug prefix, e.g. "epl-ars-che-2026-12-12")
}

/**
 * ESPN league slug -> ESPN numeric id + Polymarket sport code. Ids and names come from each
 * league's own ESPN scoreboard; codes from https://gamma-api.polymarket.com/sports, checked against
 * real events (Dec 2026). Leagues not listed here still work: the id is looked up at startup and
 * they show without a market unless a ":code" is given.
 */
export const LEAGUES: Record<string, LeagueInfo> = {
  'eng.1': { id: '700', name: 'English Premier League', code: 'epl' },
  'eng.2': { id: '3914', name: 'English League Championship', code: 'elc' },
  'eng.3': { id: '3915', name: 'English League One', code: 'el1' },
  'eng.4': { id: '3916', name: 'English League Two', code: 'el2' },
  'eng.5': { id: '3917', name: 'English National League', code: 'enl' },
  'eng.fa': { id: '3918', name: 'English FA Cup', code: 'efa' },
  'eng.league_cup': { id: '3920', name: 'English Carabao Cup', code: 'efl' },
  'sco.1': { id: '735', name: 'Scottish Premiership', code: 'scop' },
  'esp.1': { id: '740', name: 'Spanish LALIGA', code: 'lal' },
  'esp.2': { id: '3921', name: 'Spanish LALIGA 2', code: 'es2' },
  'esp.copa_del_rey': { id: '3951', name: 'Spanish Copa del Rey', code: 'cdr' },
  'ita.1': { id: '730', name: 'Italian Serie A', code: 'sea' },
  'ita.2': { id: '3931', name: 'Italian Serie B', code: 'itsb' },
  'ita.coppa_italia': { id: '3956', name: 'Coppa Italia', code: 'itc' },
  'ger.1': { id: '720', name: 'German Bundesliga', code: 'bun' },
  'ger.2': { id: '3927', name: 'German 2. Bundesliga', code: 'bl2' },
  'ger.dfb_pokal': { id: '3954', name: 'German Cup', code: 'dfb' },
  'fra.1': { id: '710', name: 'French Ligue 1', code: 'fl1' },
  'fra.2': { id: '3926', name: 'French Ligue 2', code: 'fr2' },
  'fra.coupe_de_france': { id: '3952', name: 'Coupe de France', code: 'cde' },
  'por.1': { id: '715', name: 'Portuguese Primeira Liga', code: 'por' },
  'ned.1': { id: '725', name: 'Dutch Eredivisie', code: 'ere' },
  'bel.1': { id: '3901', name: 'Belgian Pro League', code: 'bel1' },
  'tur.1': { id: '3946', name: 'Turkish Super Lig', code: 'tur' },
  'gre.1': { id: '3955', name: 'Greek Super League', code: 'gre1' },
  'aut.1': { id: '3907', name: 'Austrian Bundesliga', code: 'aut' },
  'den.1': { id: '3913', name: 'Danish Superliga', code: 'den' },
  'uefa.champions': { id: '775', name: 'UEFA Champions League', code: 'ucl' },
  'uefa.europa': { id: '776', name: 'UEFA Europa League', code: 'uel' },
  'uefa.europa.conf': { id: '20296', name: 'UEFA Conference League', code: 'col' },
  'usa.1': { id: '770', name: 'MLS', code: 'mls' },
  'mex.1': { id: '760', name: 'Mexican Liga BBVA MX', code: 'mex' },
  'bra.1': { id: '630', name: 'Brazilian Serie A', code: 'bra' },
  'arg.1': { id: '745', name: 'Argentine Liga Profesional de Fútbol', code: 'arg' },
  'conmebol.libertadores': { id: '783', name: 'CONMEBOL Libertadores', code: 'lib' },
  'ksa.1': { id: '21231', name: 'Saudi Pro League', code: 'spl' },
  'jpn.1': { id: '750', name: 'Japanese J.League', code: 'jap' },
  'aus.1': { id: '3906', name: 'Australian A-League Men', code: 'aus' },
  'fifa.world': { id: '606', name: 'FIFA World Cup', code: 'fifwc' },
};

export const KNOWN_LEAGUE_CODES: Record<string, string> = Object.fromEntries(
  Object.entries(LEAGUES).flatMap(([slug, l]) => (l.code ? [[slug, l.code]] : [])),
);

export const DEFAULT_LEAGUES =
  'eng.1,eng.2,eng.3,esp.1,ita.1,ger.1,fra.1,por.1,sco.1,usa.1,aus.1,uefa.champions,uefa.europa';

export interface LeagueConfig {
  espn: string;
  polymarket: string | null;
}

/** Parses "eng.1,esp.1,swe.1:swe" — an optional ":code" sets/overrides the Polymarket code. */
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
  pollScoreboardMs: num('POLL_SCOREBOARD_MS', 15_000, 5_000),
  pollSummaryMs: num('POLL_SUMMARY_MS', 12_000, 5_000),
  simSpeed: num('SIM_SPEED', 15, 1),
  disableLive: process.env.DISABLE_LIVE_POLLING === '1',
  gammaBase: process.env.POLYMARKET_GAMMA_URL || 'https://gamma-api.polymarket.com',
  clobBase: process.env.POLYMARKET_CLOB_URL || 'https://clob.polymarket.com',
  espnBase: process.env.ESPN_BASE_URL || 'https://site.api.espn.com/apis/site/v2/sports/soccer',
};

export type AppConfig = typeof config;
