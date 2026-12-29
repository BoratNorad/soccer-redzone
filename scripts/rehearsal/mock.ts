// Mock HTTP server for ESPN, Polymarket Gamma and the Polymarket CLOB. One server hosts many
// independent worlds: /<world>/espn/..., /<world>/gamma/..., /<world>/clob/...
import http from 'node:http';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { classify, events, midpoints, scoreboard, sports, summary } from './payloads';
import type { World } from './world';

const gzip = promisify(zlib.gzip) as (b: string, o: zlib.ZlibOptions) => Promise<Buffer>;

export class MockServer {
  private readonly worlds = new Map<string, World>();
  private readonly server = http.createServer((req, res) => {
    this.handle(req, res).catch((e) => {
      console.error('[mock]', e);
      if (!res.headersSent) res.writeHead(599);
      res.end();
    });
  });

  constructor(readonly port: number) {}

  add(w: World) {
    this.worlds.set(w.name, w);
  }
  /** Environment that points the app at one world. */
  env(w: World): Record<string, string> {
    const base = `http://127.0.0.1:${this.port}/${w.name}`;
    return { ESPN_BASE_URL: `${base}/espn`, POLYMARKET_GAMMA_URL: `${base}/gamma`, POLYMARKET_CLOB_URL: `${base}/clob` };
  }
  listen() {
    return new Promise<void>((ok, fail) => {
      this.server.once('error', fail);
      this.server.listen(this.port, '127.0.0.1', ok);
    });
  }
  close() {
    this.server.closeAllConnections();
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://mock');
    const [, name, service, ...rest] = url.pathname.split('/');
    const w = this.worlds.get(name);
    if (!w) {
      res.writeHead(404).end();
      return;
    }
    const path = `/${rest.join('/')}`;
    const q = url.searchParams;
    const r = classify(service, path, q);
    const wantsGzip = /gzip/.test(String(req.headers['accept-encoding'] ?? ''));
    let body = '';
    for await (const chunk of req) body += chunk;

    const fault = w.faultFor(r);
    fault?.hits.push(w.t);
    const entry = { ...r, t: w.t, url: req.url ?? '', status: 0 };
    w.requests.push(entry);
    if (fault?.action.type === 'hang') return; // left open until the client gives up or we close

    let out: { status: number; body: string; headers?: Record<string, string> };
    if (fault?.action.type === 'status') {
      const h = fault.action.headers;
      out = { status: fault.action.status, body: fault.action.body ?? '{"code":500,"message":"Internal Server Error"}', headers: typeof h === 'function' ? h() : h };
    } else if (fault?.action.type === 'body') {
      out = { status: 200, body: fault.action.body, headers: { 'content-type': fault.action.contentType ?? 'application/json;charset=UTF-8' } };
    } else {
      if (r.kind === 'scoreboard') out = scoreboard(w, r.league!, q);
      else if (r.kind === 'summary') out = summary(w, r.eventId ?? '');
      else if (r.kind === 'sports') out = { status: 200, body: JSON.stringify(sports()) };
      else if (r.kind === 'events') out = events(w, q, wantsGzip);
      else if (r.kind === 'midpoints') out = { status: 200, body: JSON.stringify(midpoints(w, JSON.parse(body || '[]'))) };
      else out = { status: 404, body: '{"error":"not mocked"}' };
      if (fault?.action.type === 'truncate') out.body = out.body.slice(0, Math.floor(out.body.length / 2));
    }
    entry.status = out.status;
    const headers: Record<string, string> = { 'content-type': 'application/json;charset=UTF-8', ...out.headers };
    if (wantsGzip) {
      const z = await gzip(out.body, { level: 1 });
      res.writeHead(out.status, { ...headers, 'content-encoding': 'gzip' }).end(z);
    } else res.writeHead(out.status, headers).end(out.body);
  }
}
