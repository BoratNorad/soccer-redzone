// Builds a RedZone simulation fixture from saved ESPN summary JSON files.
//
//   curl -s "https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.europa/summary?event=401915497" > /tmp/a.json
//   npm run build:fixture -- fixtures/sim/my-night.json "My night" /tmp/a.json /tmp/b.json ...
//
// Plays (commentary + key events), lineups and final stats are recorded as-is. Polymarket
// prices are NOT recorded (the CLOB history API is retired), so the simulator synthesizes
// win probabilities from the score/clock with a simple Poisson model.
import fs from 'node:fs';
import { parseSummary } from '../server/sources/espn';
import type { SimFixture } from '../server/sim';

const [out, name, ...files] = process.argv.slice(2);
if (!out || !name || !files.length) {
  console.error('usage: build-sim-fixture <out.json> <name> <summary1.json> [summary2.json ...]');
  process.exit(1);
}

const VOLUMES = [2_400_000, 1_650_000, 950_000, 520_000, 310_000, 180_000, 90_000, 40_000];
const DELAYS = [0, 8, 15, 0, 5, 10, 0, 0];
const OFFSETS = [0, 90, 200, 320, 420, 500, 560, 600];

function americanToProb(ml: unknown): number | null {
  const n = Number(ml);
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
}

const fixture: SimFixture = { name, recordedAt: new Date().toISOString(), matches: [] };
files.forEach((file, i) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw: any = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parsed = parseSummary(raw);
  const comp = raw.header.competitions[0];
  const side = (ha: string) => {
    const c = comp.competitors.find((x: { homeAway: string }) => x.homeAway === ha);
    return {
      id: String(c.team.id),
      name: c.team.displayName,
      short: c.team.shortDisplayName ?? c.team.displayName,
      abbr: c.team.abbreviation ?? c.team.displayName.slice(0, 3).toUpperCase(),
      logo: c.team.logos?.[0]?.href ?? c.team.logo,
    };
  };
  const pc = raw.pickcenter?.[0];
  let prematch = { home: 0.4, draw: 0.27, away: 0.33 };
  const h = americanToProb(pc?.homeTeamOdds?.moneyLine);
  const a = americanToProb(pc?.awayTeamOdds?.moneyLine);
  const d = americanToProb(pc?.drawOdds?.moneyLine);
  if (h && a && d) {
    const s = h + a + d;
    prematch = { home: h / s, draw: d / s, away: a / s };
  }
  fixture.matches.push({
    id: `sim-${raw.header.id}`,
    league: raw.header.league?.slug ?? 'sim',
    leagueName: `${raw.header.league?.name ?? 'Sim'} (replay)`,
    home: side('home'),
    away: side('away'),
    offsetSec: OFFSETS[i] ?? i * 60,
    delaySec: DELAYS[i] ?? 0,
    volume24h: VOLUMES[i] ?? 25_000,
    prematch,
    plays: parsed.plays.map(({ id, type, text, clock, sec, teamId, teamName, key, scorer }) => ({
      id, type, text, clock, sec: sec ?? 0, teamId, teamName, key, scorer,
    })),
    finalStats: parsed.stats,
    lineups: parsed.lineups,
  });
  console.log(`+ ${side('home').name} v ${side('away').name}: ${parsed.plays.length} plays`);
});
fs.writeFileSync(out, JSON.stringify(fixture));
console.log(`wrote ${out}`);
