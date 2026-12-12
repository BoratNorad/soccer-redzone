import compression from 'compression';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TeamMatcher } from '../shared/teams';
import { config } from './config';
import { Hub } from './hub';
import { Poller } from './poller';
import { HubProvider, apiRouter } from './routes/api';
import { unmatchedPage } from './routes/debug';
import { SimDriver, loadFixtures } from './sim';
import { DataStore } from './store';

const here = path.dirname(fileURLToPath(import.meta.url));
// Works from both `tsx server/index.ts` and the bundled `dist/server/index.js`.
const root = [path.resolve(here, '..'), path.resolve(here, '../..')].find((p) => fs.existsSync(path.join(p, 'package.json'))) ?? process.cwd();

const data = new DataStore(config.dataDir);
const matcher = new TeamMatcher(data.getAliases());

const live: Hub = new Hub(false, data, matcher, () => poller.feeds());
const poller: Poller = new Poller(config, live);

data.onChange(() => {
  matcher.addAliases(data.getAliases());
  live.relink();
});

// ---- Simulation hub: started on demand, stopped 2 minutes after the last viewer leaves ----
let simDriver: SimDriver | null = null;
let simHub: Hub | null = null;
let simClients = 0;
let simStopTimer: NodeJS.Timeout | null = null;
const fixtures = loadFixtures(path.join(root, 'fixtures/sim'));

function ensureSim(): Hub {
  if (!simHub) {
    simHub = new Hub(true, data, new TeamMatcher(), () => [], (id) => simDriver?.delayFor(id));
    if (!fixtures.length) console.warn('[sim] no fixtures in fixtures/sim');
    else simDriver = new SimDriver(simHub, fixtures[0], config.simSpeed);
  }
  if (simDriver && !simDriver.running) {
    console.log(`[sim] starting "${fixtures[0].name}" at ${config.simSpeed}x`);
    simDriver.start();
  }
  if (simStopTimer) clearTimeout(simStopTimer);
  simStopTimer = setTimeout(maybeStopSim, 2 * 60_000);
  return simHub;
}
function maybeStopSim() {
  if (simClients > 0 || !simDriver?.running) return;
  console.log('[sim] no viewers, stopping');
  simDriver.stop();
}

const hubs: HubProvider = {
  live,
  sim: ensureSim,
  simClient: (d) => {
    simClients = Math.max(0, simClients + d);
    if (simClients === 0) {
      if (simStopTimer) clearTimeout(simStopTimer);
      simStopTimer = setTimeout(maybeStopSim, 2 * 60_000);
    }
  },
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// SSE must not be buffered by the compressor.
app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/stream') && compression.filter(req, res) }));

app.get('/healthz', (_req, res) => {
  const feeds = poller.feeds();
  res.json({ ok: true, uptimeSec: Math.round(process.uptime()), matches: live.cores.size, feeds });
});
app.use('/api', apiRouter(config, data, hubs));
app.get('/debug/unmatched', unmatchedPage(hubs));

const webDir = path.join(root, 'dist/web');
if (fs.existsSync(webDir)) {
  app.use(express.static(webDir, { index: false, maxAge: '1h' }));
  app.get('*', (_req, res) => {
    res.setHeader('cache-control', 'no-cache');
    res.sendFile(path.join(webDir, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text').send('API is running. In development open the Vite dev server (http://localhost:5173). Run `npm run build` to serve the UI from here.');
  });
}

const server = app.listen(config.port, () => {
  console.log(`Soccer RedZone listening on :${config.port}`);
  console.log(`  leagues: ${config.leagues.map((l) => `${l.espn}${l.polymarket ? `→${l.polymarket}` : ''}`).join(', ')}`);
  console.log(`  data dir: ${config.dataDir}${config.adminPassword ? '' : '  (ADMIN_PASSWORD not set: admin disabled)'}`);
  if (config.disableLive) console.log('  live polling disabled (DISABLE_LIVE_POLLING=1)');
  else poller.start();
});

function shutdown() {
  poller.stop();
  simDriver?.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
