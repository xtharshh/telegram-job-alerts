import { createServer, type Server } from 'node:http';
import { escapeHtml } from './notify.js';

export interface PortalRow {
  id: string;
  name: string;
  url: string;
  adapter: string;
  enabled: boolean;
  pausedReason?: string;
  lastRunAt?: string;
  lastCount?: number;
  totalNew?: number;
  failures: number;
  lastError?: string;
  nextRunIn?: number;
}

export interface Snapshot {
  startedAt: string;
  dryRun: boolean;
  pollIntervalSec: number;
  jobsRemembered: number;
  portals: PortalRow[];
}

/**
 * A status page is the whole dashboard for v1: no database, no login, just
 * "are my portals alive and what did they find".
 */
export function startHealthServer(getSnapshot: () => Snapshot, port = Number(process.env.HEALTH_PORT ?? 8080)): Server | undefined {
  if (!port || port <= 0) return undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/health') {
      const snap = getSnapshot();
      const unhealthy = snap.portals.filter((p) => p.pausedReason || p.failures > 0).length;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: snap.portals.length === 0 ? 'idle' : unhealthy > 0 ? 'degraded' : 'ok',
          uptimeSec: Math.round(process.uptime()),
          dryRun: snap.dryRun,
          portals: snap.portals.length,
          failing: unhealthy,
          jobsRemembered: snap.jobsRemembered,
        }),
      );
      return;
    }

    if (url.pathname !== '/') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(render(getSnapshot()));
  });

  // A busy port must never take the worker down — the status page is optional,
  // the scraping is not.
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') console.warn(`[health] port ${port} is busy; status page disabled`);
    else console.warn(`[health] ${err.message}`);
    try {
      server.close();
    } catch {
      /* already closed */
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`status page: http://localhost:${port}`);
  });
  server.unref?.();
  return server;
}

function render(snap: Snapshot): string {
  const rows = snap.portals
    .map((p) => {
      const state = p.pausedReason ? '⏸ paused' : p.failures > 0 ? '⚠️ failing' : '✅ ok';
      const next = p.nextRunIn !== undefined ? `${p.nextRunIn}s` : '—';
      return `<tr>
      <td><code>${escapeHtml(p.id)}</code><br><span class="muted">${escapeHtml(p.name)}</span></td>
      <td><code>${escapeHtml(p.adapter)}</code></td>
      <td>${state}</td>
      <td class="num">${p.lastCount ?? 0}</td>
      <td class="num">+${p.totalNew ?? 0}</td>
      <td class="num">${next}</td>
      <td class="muted">${p.lastError ? escapeHtml(p.lastError) : ''}</td>
    </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>telegram-job-alerts</title>
<meta http-equiv="refresh" content="15">
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         margin: 0; padding: 32px; max-width: 1000px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: #888; margin-bottom: 24px; font-size: 13px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 28px; }
  .card { border: 1px solid #8883; border-radius: 10px; padding: 12px 16px; min-width: 110px; }
  .card b { display: block; font-size: 22px; }
  .card span { color: #888; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #8883; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #888; font-weight: 600; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .muted { color: #888; font-size: 12px; }
  .empty { padding: 40px; text-align: center; border: 1px dashed #8884; border-radius: 12px; color: #888; }
  code { background: #8881; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
</style></head>
<body>
  <h1>telegram-job-alerts</h1>
  <div class="sub">
    ${snap.dryRun ? '<b>DRY RUN</b> — messages are printed, not sent · ' : ''}
    polling every ${snap.pollIntervalSec}s · up ${Math.round(process.uptime())}s · reloads every 15s
  </div>

  <div class="cards">
    <div class="card"><b>${snap.portals.length}</b><span>portals</span></div>
    <div class="card"><b>${snap.portals.filter((p) => !p.pausedReason && p.failures === 0).length}</b><span>healthy</span></div>
    <div class="card"><b>${snap.portals.reduce((n, p) => n + (p.totalNew ?? 0), 0)}</b><span>alerts sent</span></div>
    <div class="card"><b>${snap.jobsRemembered}</b><span>jobs remembered</span></div>
  </div>

  ${
    snap.portals.length === 0
      ? `<div class="empty">No portals yet.<br><br>Run <code>npm run add -- https://company.com/careers</code><br>or message the bot <code>/add https://company.com/careers</code></div>`
      : `<table>
    <tr><th>portal</th><th>adapter</th><th>state</th><th class="num">jobs</th><th class="num">new</th><th class="num">next</th><th>last error</th></tr>
    ${rows}
  </table>`
  }
</body></html>`;
}
