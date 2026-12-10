import { escapeHtml } from '../src/format.js';
import { VERSION } from '../src/version.js';
import type { PortalRow } from './registry.js';

export interface StatusData {
  portals: PortalRow[];
  stats: { portals: number; paused: number; failing: number; seen: number; counters: Array<{ name: string; value: number }>; oldestSeen: string | null };
  outbox: { pending: number; sent: number; dropped: number };
  recent: Array<{ portal: string; title: string; url: string; at: string }>;
  pollIntervalSec: number;
  uptimeSec: number;
}

const counter = (list: Array<{ name: string; value: number }>, name: string): number =>
  list.find((c) => c.name === name)?.value ?? 0;

const ago = (iso: string | null): string => {
  if (!iso) return 'never';
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return 'never';
  const min = Math.round(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

/** One self-contained page: no assets, no fetch calls, works behind any proxy. */
export function renderStatus(data: StatusData): string {
  const rows = data.portals
    .map((p) => {
      const state = p.paused_reason ? '<span class="paused">paused</span>' : p.failures > 0 ? '<span class="warn">failing</span>' : '<span class="ok">ok</span>';
      return `<tr>
        <td>${state}</td>
        <td><code>${escapeHtml(p.id)}</code><br><span class="muted">${escapeHtml(p.name)}</span></td>
        <td><a href="${escapeHtml(p.url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(p.url.replace(/^https?:\/\//, '').slice(0, 48))}</a></td>
        <td>${escapeHtml(p.adapter ?? '—')}</td>
        <td class="num">${p.last_count}</td>
        <td class="num">+${p.total_new}</td>
        <td class="muted">${ago(p.last_run_at)}</td>
      </tr>`;
    })
    .join('\n');

  const recent = data.recent
    .map((r) => `<li><a href="${escapeHtml(r.url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(r.title)}</a> <span class="muted">· ${escapeHtml(r.portal)} · ${ago(r.at)}</span></li>`)
    .join('\n');

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Job alerts</title>
<style>
  :root { color-scheme: light dark; --bg:#fbfbfd; --fg:#16181d; --muted:#6b7280; --line:#e5e7eb; --card:#fff; --ok:#15803d; --warn:#b45309; --paused:#6b7280; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b0c0f; --fg:#e8eaf0; --muted:#9aa3b2; --line:#23262d; --card:#14161b; --ok:#4ade80; --warn:#fbbf24; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 20px 64px; background:var(--bg); color:var(--fg); font:15px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  .wrap { max-width:960px; margin:0 auto; }
  h1 { font-size:22px; margin:0 0 4px; letter-spacing:-.01em; }
  .sub { color:var(--muted); margin:0 0 24px; font-size:13px; }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px; margin-bottom:24px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .card .k { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.06em; }
  .card .v { font-size:24px; font-weight:600; margin-top:2px; font-variant-numeric:tabular-nums; }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:12px; overflow:hidden; font-size:14px; }
  th,td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); font-weight:600; }
  tr:last-child td { border-bottom:0; }
  td.num { text-align:right; font-variant-numeric:tabular-nums; }
  code { font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace; }
  a { color:inherit; }
  .muted { color:var(--muted); }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .paused { color:var(--paused); }
  h2 { font-size:14px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:28px 0 10px; }
  ul { padding-left:18px; margin:0; } li { margin:4px 0; }
  .empty { color:var(--muted); font-style:italic; }
</style>
</head><body><div class="wrap">
  <h1>Job alerts</h1>
  <p class="sub">v${escapeHtml(VERSION)} · Cloudflare Workers · polls every ${data.pollIntervalSec}s · every ${data.uptimeSec}s of uptime in this isolate</p>

  <div class="cards">
    <div class="card"><div class="k">Portals</div><div class="v">${data.stats.portals}</div></div>
    <div class="card"><div class="k">Jobs remembered</div><div class="v">${data.stats.seen.toLocaleString('en-US')}</div></div>
    <div class="card"><div class="k">Alerts sent</div><div class="v">${counter(data.stats.counters, 'alerts')}</div></div>
    <div class="card"><div class="k">Outbox pending</div><div class="v">${data.outbox.pending}</div></div>
    <div class="card"><div class="k">Paused</div><div class="v">${data.stats.paused}</div></div>
  </div>

  <table>
    <thead><tr><th>State</th><th>Portal</th><th>URL</th><th>Adapter</th><th class="num">Jobs</th><th class="num">New</th><th>Last poll</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="empty">No portals yet. Message the bot with <code>/add https://company.com/careers</code>.</td></tr>'}</tbody>
  </table>

  <h2>Recent alerts</h2>
  ${recent ? `<ul>${recent}</ul>` : '<p class="empty">Nothing alerted yet.</p>'}
</div></body></html>`;
}
