import crypto from 'node:crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import { isValidStreamUrl } from '../../shared/embed';
import type { StreamRef } from '../../shared/types';
import type { AppConfig } from '../config';
import type { Hub } from '../hub';
import type { DataStore, Settings } from '../store';

export interface HubProvider {
  live: Hub;
  sim: () => Hub; // lazily starts the simulator
  simClient: (delta: 1 | -1) => void;
}

function pickHub(p: HubProvider, req: Request): Hub {
  return req.query.sim === '1' ? p.sim() : p.live;
}

// ---------------- Admin auth ----------------

function digest(s: string) {
  return crypto.createHash('sha256').update(s).digest();
}

export function adminAuth(cfg: AppConfig) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.adminPassword) {
      res.status(503).json({ error: 'ADMIN_PASSWORD is not set on the server; admin is disabled.' });
      return;
    }
    const given = String(req.header('x-admin-password') ?? '');
    if (!crypto.timingSafeEqual(digest(given), digest(cfg.adminPassword))) {
      await new Promise((r) => setTimeout(r, 400)); // slow down guessing
      res.status(401).json({ error: 'Wrong password' });
      return;
    }
    next();
  };
}

// ---------------- SSE ----------------

interface Client {
  res: Response;
  match: string | null;
}

class SseChannel {
  private clients = new Set<Client>();
  constructor(hub: Hub) {
    hub.on('board', () => this.broadcast('board', JSON.stringify(hub.board())));
    hub.on('trigger', (t) => this.broadcast('trigger', JSON.stringify(t)));
    hub.on('reset', () => this.broadcast('reset', '{}'));
    hub.on('detail', (id: string) => {
      let payload: string | null = null;
      for (const c of this.clients) {
        if (c.match !== id) continue;
        payload ??= JSON.stringify(hub.detail(id));
        send(c.res, 'detail', payload);
      }
    });
  }
  add(c: Client) {
    this.clients.add(c);
  }
  remove(c: Client) {
    this.clients.delete(c);
  }
  get size() {
    return this.clients.size;
  }
  private broadcast(event: string, data: string) {
    for (const c of this.clients) send(c.res, event, data);
  }
}

const SLOW_CLIENT_BYTES = 1_000_000;
const DEAD_CLIENT_BYTES = 4_000_000;

/** `event` null sends a comment (heartbeat). */
function send(res: Response, event: string | null, data: string) {
  // A stalled client would otherwise queue whole boards in our memory. Boards and details are
  // snapshots, so skipping some is harmless; triggers are never skipped.
  if (res.writableLength > DEAD_CLIENT_BYTES) {
    res.destroy(); // EventSource reconnects and gets a fresh snapshot
    return;
  }
  if (res.writableLength > SLOW_CLIENT_BYTES && (event === 'board' || event === 'detail')) return;
  res.write(event == null ? `: ${data}\n\n` : `event: ${event}\ndata: ${data}\n\n`);
}

// ---------------- Routes ----------------

export function apiRouter(cfg: AppConfig, data: DataStore, hubs: HubProvider): Router {
  const r = express.Router();
  r.use(express.json({ limit: '100kb' }));
  const channels = new WeakMap<Hub, SseChannel>();
  const channelFor = (hub: Hub) => {
    let ch = channels.get(hub);
    if (!ch) channels.set(hub, (ch = new SseChannel(hub)));
    return ch;
  };

  r.get('/board', (req, res) => {
    res.json(pickHub(hubs, req).board());
  });

  r.get('/match/:id', (req, res) => {
    const hub = pickHub(hubs, req);
    hub.view(req.params.id);
    const match = hub.board().matches.find((m) => m.id === req.params.id);
    if (!match) {
      res.status(404).json({ error: 'match not found (it may have dropped off today’s scoreboard)' });
      return;
    }
    res.json({ match, detail: hub.detail(req.params.id) });
  });

  r.get('/triggers', (req, res) => {
    const since = Math.min(Number(req.query.since) || 20 * 60_000, 3 * 3600_000);
    res.json(pickHub(hubs, req).recentTriggers(since));
  });

  r.get('/settings', (_req, res) => {
    res.json(data.getSettings());
  });

  r.get('/stream', (req, res) => {
    const sim = req.query.sim === '1';
    const hub = pickHub(hubs, req);
    const match = typeof req.query.match === 'string' ? req.query.match : null;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 3000\n\n`);
    send(res, 'hello', JSON.stringify({ now: Date.now(), sim, settings: data.getSettings() }));
    send(res, 'board', JSON.stringify(hub.board()));
    send(res, 'triggers', JSON.stringify(hub.recentTriggers(20 * 60_000)));
    if (match) hub.view(match);
    if (match) send(res, 'detail', JSON.stringify(hub.detail(match)));

    const client: Client = { res, match };
    const ch = channelFor(hub);
    ch.add(client);
    if (sim) hubs.simClient(1);
    const hb = setInterval(() => {
      if (match) hub.view(match); // still open: keep its details fresh
      send(res, null, `hb ${Date.now()}`);
    }, 15_000);
    req.on('close', () => {
      clearInterval(hb);
      ch.remove(client);
      if (sim) hubs.simClient(-1);
    });
  });

  // ---- admin ----
  const admin = express.Router();
  admin.use(adminAuth(cfg));
  admin.get('/check', (_req, res) => {
    res.json({ ok: true });
  });
  admin.get('/streams', (_req, res) => {
    res.json(data.allStreams());
  });
  admin.put('/streams/:matchId', (req, res) => {
    const body = req.body as { streams?: Partial<StreamRef>[] };
    if (!Array.isArray(body?.streams) || body.streams.length > 8) {
      res.status(400).json({ error: 'body must be { streams: [...] } with at most 8 entries' });
      return;
    }
    const clean: StreamRef[] = [];
    for (const s of body.streams) {
      const url = String(s.url ?? '').trim();
      if (!isValidStreamUrl(url)) {
        res.status(400).json({ error: `invalid URL: ${url || '(empty)'}` });
        return;
      }
      const delay = Number(s.delaySec ?? 0);
      clean.push({
        id: typeof s.id === 'string' && s.id ? s.id.slice(0, 40) : crypto.randomUUID().slice(0, 8),
        url,
        label: s.label ? String(s.label).slice(0, 60) : undefined,
        delaySec: Number.isFinite(delay) ? Math.min(600, Math.max(0, Math.round(delay))) : 0,
      });
    }
    data.setStreams(req.params.matchId, clean);
    res.json({ ok: true, streams: clean });
  });
  admin.put('/settings', (req, res) => {
    const rz = (req.body as Partial<Settings>)?.redzone;
    if (!rz) {
      res.status(400).json({ error: 'body must be { redzone: {...} }' });
      return;
    }
    const cur = data.getSettings().redzone;
    const n = (v: unknown, def: number, lo: number, hi: number) => {
      const x = Number(v);
      return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : def;
    };
    const next: Settings = {
      redzone: {
        minDwellSec: n(rz.minDwellSec, cur.minDwellSec, 5, 600),
        switchThreshold: n(rz.switchThreshold, cur.switchThreshold, 1, 500),
        hotThreshold: n(rz.hotThreshold, cur.hotThreshold, 1, 500),
        halfLifeSec: n(rz.halfLifeSec, cur.halfLifeSec, 5, 1800),
        goalFreshSec: n(rz.goalFreshSec, cur.goalFreshSec, 5, 600),
      },
    };
    data.setSettings(next);
    res.json(next);
  });
  admin.get('/aliases', (_req, res) => {
    res.json(data.getAliases());
  });
  admin.post('/aliases', (req, res) => {
    const { canonical, variant } = req.body as { canonical?: string; variant?: string };
    if (!canonical?.trim() || !variant?.trim()) {
      res.status(400).json({ error: 'canonical and variant are required' });
      return;
    }
    data.addAlias(canonical.trim().slice(0, 80), variant.trim().slice(0, 80));
    res.json({ ok: true, aliases: data.getAliases() });
  });
  r.use('/admin', admin);

  r.get('/debug/unmatched', (req, res) => {
    res.json(pickHub(hubs, req).getUnmatched());
  });

  r.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  return r;
}
