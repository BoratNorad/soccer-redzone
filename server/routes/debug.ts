// /debug/unmatched — a plain server-rendered page listing fixtures that didn't link.
import type { Request, Response } from 'express';
import type { HubProvider } from './api';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function unmatchedPage(hubs: HubProvider) {
  return (req: Request, res: Response) => {
    const hub = req.query.sim === '1' ? hubs.sim() : hubs.live;
    const all = hub.getUnmatched();
    const poly = all.filter((u) => u.source === 'polymarket');
    const espn = all.filter((u) => u.source === 'espn');
    const row = (u: (typeof all)[number]) => `<tr>
      <td>${esc(u.league)}</td>
      <td><b>${esc(u.title)}</b><br><small>${esc(u.key)}</small></td>
      <td>${esc(u.home)}<br><code>${esc(u.normalized.home)}</code></td>
      <td>${esc(u.away)}<br><code>${esc(u.normalized.away)}</code></td>
      <td>${esc(new Date(u.kickoff).toUTCString())}</td>
      <td>${esc(u.reason)}</td></tr>`;
    const table = (rows: typeof all) =>
      rows.length
        ? `<table><tr><th>League</th><th>Fixture</th><th>Home (normalized)</th><th>Away (normalized)</th><th>Kickoff</th><th>Why</th></tr>${rows.map(row).join('')}</table>`
        : '<p class="ok">Nothing here 🎉</p>';
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Unmatched fixtures — Soccer RedZone</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:14px system-ui,sans-serif;background:#0b0e14;color:#e6e9ef;margin:24px}a{color:#ff4d4d}
table{border-collapse:collapse;width:100%;margin:8px 0 24px}td,th{border-bottom:1px solid #222a38;padding:8px;text-align:left;vertical-align:top}
th{color:#8a93a6;font-weight:600}code{color:#ffcf5c}small{color:#8a93a6}.ok{color:#5fd38d}</style></head><body>
<h1>Unmatched fixtures</h1>
<p>Polymarket games and ESPN fixtures are linked by normalized team names plus kickoff time (±3h).
When a Polymarket game below is a real fixture with a differently spelled team, add an alias on the
<a href="/admin">admin page</a> (or in <code>data/aliases.json</code>), e.g. canonical <code>racing santander</code> ⇐ variant <code>real racing club</code>.
The normalized names are what the matcher compares. <a href="/api/debug/unmatched${req.query.sim === '1' ? '?sim=1' : ''}">JSON</a></p>
<h2>Polymarket games without an ESPN fixture (${poly.length})</h2>${table(poly)}
<h2>ESPN fixtures without a Polymarket market (${espn.length})</h2>
<p><small>Usually fine: Polymarket doesn't list every match. They still show on the board, sorted to the bottom.</small></p>${table(espn)}
</body></html>`);
  };
}
