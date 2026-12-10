import { createServer, type Server } from 'node:http';
import { escapeHtml } from './notify.js';
import { metrics } from './metrics.js';
import { VERSION } from './version.js';
import { log } from './log.js';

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
  outbox: { pending: number; failing: number; oldest?: string };
  activeScrapes: number;
  ready: boolean;
  portals: PortalRow[];
}

/**
 * The whole dashboard for v1: no database, no login, just "are my portals
 * alive and what did they find". Deliberately plain HTML so there is nothing
 * to build, bundle or patch.
 */
export function startHealthServer(
  getSnapshot: () => Snapshot,
  port = Number(process.env.HEALTH_PORT ?? 8080),
): Server | undefined {
  if (!port || port <= 0) return undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    // Liveness: the process is up and the event loop is turning.
    if (url.pathname === '/health' || url.pathname === '/healthz') {
      const snap = getSnapshot();
      const unhealthy = snap.portals.filter((p) => p.pausedReason || p.failures > 0).length;
      return json(res, 200, {
        status: snap.portals.length === 0 ? 'idle' : unhealthy > 0 ? 'degraded' : 'ok',
        version: VERSION,
        uptimeSec: Math.round(process.uptime()),
        dryRun: snap.dryRun,
        portals: snap.portals.length,
        failing: unhealthy,
        jobsRemembered: snap.jobsRemembered,
        outboxPending: snap.outbox.pending,
      });
    }

    // Readiness: can this instance actually do its job right now?
    if (url.pathname === '/ready' || url.pathname === '/readyz') {
      const snap = getSnapshot();
      const ready = snap.ready;
      return json(res, ready ? 200 : 503, {
        ready,
        activeScrapes: snap.activeScrapes,
        outboxPending: snap.outbox.pending,
        ...(ready ? {} : { reason: 'worker is not holding its lock or state is unwritable' }),
      });
    }

    if (url.pathname === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(metrics.render());
      return;
    }

    if (url.pathname !== '/') {
      return json(res, 404, { error: 'not found' });
    }

    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(render(getSnapshot()));
  });

  // A busy port must never take the worker down — the status page is optional,
  // the scraping is not.
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') log.warn('health port is busy, status page disabled', { port });
    else log.warn('health server error', { err: err.message });
    try {
      server.close();
    } catch {
      /* already closed */
    }
  });

  server.listen(port, '0.0.0.0', () => {
    log.info('status page listening', { port });
  });
  server.unref?.();
  return server;
}

function json(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function ago(iso?: string): string {
  if (!iso) return 'never';
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return 'never';
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return `${Math.floor(diff / 86400_000)}d ago`;
}

function render(snap: Snapshot): string {
  const healthy = snap.portals.filter((p) => !p.pausedReason && p.failures === 0).length;
  const alerts = snap.portals.reduce((n, p) => n + (p.totalNew ?? 0), 0);

  const rows = snap.portals
    .map((p) => {
      const state = p.pausedReason
        ? '<span class="bad">⏸ paused</span>'
        : p.failures > 0
          ? `<span class="bad">⚠️ failing ×${p.failures}</span>`
          : '<span class="ok">✅ ok</span>';
      return `<tr>
      <td><code>${escapeHtml(p.id)}</code><br><span class="muted">${escapeHtml(p.name || p.url)}</span></td>
      <td><code>${escapeHtml(p.adapter)}</code></td>
      <td>${state}</td>
      <td class="num">${p.lastCount ?? 0}</td>
      <td class="num">+${p.totalNew ?? 0}</td>
      <td class="num">${p.nextRunIn !== undefined ? `${p.nextRunIn}s` : '—'}</td>
      <td class="muted">${ago(p.lastRunAt)}${p.lastError ? `<br><span class="bad">${escapeHtml(p.lastError)}</span>` : ''}</td>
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
         margin: 0; padding: 32px; max-width: 1080px; }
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
  .ok { color: #2e9e5b; }
  .bad { color: #d9534f; }
  .empty { padding: 40px; text-align: center; border: 1px dashed #8884; border-radius: 12px; color: #888; }
  code { background: #8881; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
</style></head>
<body>
  <h1>telegram-job-alerts <span class="muted">v${VERSION}</span></h1>
  <div class="sub">
    ${snap.dryRun ? '<b>DRY RUN</b> — messages are printed, not sent · ' : ''}
    ${snap.ready ? '<span class="ok">ready</span>' : '<span class="bad">not ready</span>'} ·
    polling every ${snap.pollIntervalSec}s ·
    up ${Math.round(process.uptime())}s ·
    reloads every 15s
  </div>

  <div class="cards">
    <div class="card"><b>${snap.portals.length}</b><span>portals</span></div>
    <div class="card"><b>${healthy}</b><span>healthy</span></div>
    <div class="card"><b>${alerts}</b><span>new jobs seen</span></div>
    <div class="card"><b>${snap.jobsRemembered}</b><span>jobs remembered</span></div>
    <div class="card"><b>${snap.outbox.pending}</b><span>queued messages</span></div>
    <div class="card"><b>${snap.activeScrapes}</b><span>scraping now</span></div>
  </div>

  ${
    snap.outbox.pending > 0
      ? `<p class="bad">${snap.outbox.pending} message(s) waiting for delivery${snap.outbox.failing > 0 ? ` · ${snap.outbox.failing} retrying after a failure` : ''}. Oldest: ${ago(snap.outbox.oldest)}.</p>`
      : ''
  }

  ${
    snap.portals.length === 0
      ? `<div class="empty">No portals yet.<br><br>Run <code>npm run add -- https://company.com/careers</code><br>or message the bot <code>/add https://company.com/careers</code></div>`
      : `<table>
    <tr><th>portal</th><th>adapter</th><th>state</th><th class="num">jobs</th><th class="num">new</th><th class="num">next</th><th>last run</th></tr>
    ${rows}
  </table>`
  }

  <p class="muted" style="margin-top:28px">
    /health · /ready · /metrics
  </p>
</body></html>`;
}
