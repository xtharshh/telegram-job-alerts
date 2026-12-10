import { addPortal, loadPortals, PORTALS_FILE, settings } from './config.js';
import { probe, portalFromProbe } from './probe.js';
import { SeenStore } from './store.js';
import { Scheduler } from './scheduler.js';
import { sendTest } from './notify.js';
import type { Portal } from './types.js';

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = rest.filter((a) => !a.startsWith('--'));
  const flags = new Set(rest.filter((a) => a.startsWith('--')));

  switch (cmd) {
    case 'probe':
      return cmdProbe(args[0], flags);
    case 'add':
      return cmdAdd(args[0]);
    case 'list':
      return cmdList();
    case 'once':
      return cmdOnce(args[0]);
    case 'test':
      return cmdTest();
    case 'help':
    case undefined:
      return usage();
    default:
      console.error(`Unknown command: ${cmd}\n`);
      usage();
      process.exitCode = 1;
  }
}

function usage(): void {
  console.log(`
telegram-job-alerts

  npm run probe -- <url>        figure out how to scrape a site (no changes)
  npm run add   -- <url>        probe, then save it to ${PORTALS_FILE}
  npm run list                  show portals and their health
  npm run once  -- [portal-id]  scrape once, send alerts, exit
  npm run send-test             send a test message to Telegram

Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (comma separated), POLL_INTERVAL_SEC,
     DRY_RUN=1, ADMIN_USER_IDS, MAX_ALERTS_PER_PORTAL, STATE_FILE
`);
}

async function cmdProbe(url: string | undefined, flags: Set<string>): Promise<void> {
  if (!url) {
    console.error('Usage: npm run probe -- https://company.com/careers');
    process.exitCode = 1;
    return;
  }

  console.log(`Probing ${url}\n`);
  const result = await probe(url);

  console.log('attempts:');
  for (const a of result.attempts) {
    const mark = a.ok ? '✓' : '✗';
    const detail = a.ok ? `${a.jobs} jobs` : (a.error ?? 'failed');
    console.log(`  ${mark} ${a.adapter.padEnd(16)} ${String(a.ms).padStart(6)}ms  ${detail}`);
  }

  if (flags.has('--json')) {
    console.log(json(result));
    return;
  }

  if (!result.resolved) {
    console.log(`\n✗ could not map this page\n  ${result.reason ?? ''}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n✓ adapter: ${result.resolved.adapter}`);
  if (result.resolved.token) console.log(`  token: ${result.resolved.token}`);
  if (result.resolved.site) console.log(`  site: ${result.resolved.site}`);
  if (result.resolved.selectors) console.log(`  selectors: ${json(result.resolved.selectors)}`);

  console.log(`\nfirst ${Math.min(5, result.jobs.length)} jobs:`);
  for (const j of result.jobs.slice(0, 5)) {
    console.log(`  • ${j.title}`);
    console.log(`    ${j.location ?? 'location unknown'}${j.postedAt ? ` · ${j.postedAt.slice(0, 10)}` : ''}`);
    console.log(`    ${j.url}`);
  }
}

async function cmdAdd(url: string | undefined): Promise<void> {
  if (!url) {
    console.error('Usage: npm run add -- https://company.com/careers');
    process.exitCode = 1;
    return;
  }

  const result = await probe(url);
  if (!result.resolved) {
    console.error(`✗ could not map ${url}\n  ${result.reason ?? ''}`);
    for (const a of result.attempts) {
      console.error(`  ${a.ok ? '✓' : '✗'} ${a.adapter}: ${a.ok ? `${a.jobs} jobs` : a.error}`);
    }
    process.exitCode = 1;
    return;
  }

  const portal = portalFromProbe(url, result);
  const { added, portal: saved } = await addPortal(portal);

  if (!added) {
    console.log(`ℹ already watching ${saved.id} (${saved.url})`);
    return;
  }
  console.log(`✓ added ${saved.id} via ${saved.resolved?.adapter} — ${result.jobs.length} jobs visible now`);
  console.log('  baseline runs on first poll; only newer postings will be alerted.');
}

async function cmdList(): Promise<void> {
  const portals = await loadPortals();
  const store = new SeenStore();
  await store.load();

  if (portals.length === 0) {
    console.log(`No portals in ${PORTALS_FILE}`);
    return;
  }

  const rows = portals.map((p: Portal) => {
    const s = store.portalState(p.id);
    return {
      id: p.id,
      name: p.name ?? '',
      adapter: p.resolved?.adapter ?? 'auto',
      enabled: p.pausedReason ? 'paused' : 'yes',
      lastRun: s.lastRunAt ? new Date(s.lastRunAt).toISOString().replace('T', ' ').slice(0, 16) : 'never',
      jobs: s.lastCount ?? 0,
      new: s.totalNew ?? 0,
      fails: s.failures,
    };
  });

  const headers = ['id', 'name', 'adapter', 'on', 'last run', 'jobs', 'new', 'fails'];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(Object.values(r)[i]).length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ');

  console.log(line(headers));
  console.log(line(widths.map((w) => '─'.repeat(w))));
  for (const r of rows) console.log(line(Object.values(r).map(String)));
  console.log(`\nstate file: ${process.env.STATE_FILE ?? 'data/seen.json'} (${store.size} jobs)`);
}

async function cmdOnce(portalId?: string): Promise<void> {
  const cfg = settings();
  console.log(cfg.dryRun ? 'DRY RUN: nothing will be sent\n' : 'live: alerts will be sent\n');

  const portals = await loadPortals();
  const targets = portalId ? portals.filter((p) => p.id === portalId) : portals;
  if (targets.length === 0) {
    console.error(portalId ? `No portal with id "${portalId}"` : 'No portals configured.');
    process.exitCode = 1;
    return;
  }

  const store = new SeenStore();
  await store.load();
  const scheduler = new Scheduler(targets, store);

  for (const portal of targets) {
    const outcome = await scheduler.runPortal(portal);
    if (outcome.error) {
      console.error(`✗ ${portal.id}: ${outcome.error}`);
      process.exitCode = 1;
    }
  }
  await store.flush(true);
}

async function cmdTest(): Promise<void> {
  const cfg = settings();
  if (cfg.dryRun) {
    console.log('DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not both set.');
    console.log(`token: ${cfg.botToken ? 'set' : 'missing'} · chats: ${cfg.chatIds.join(', ') || 'none'}`);
  }
  const res = await sendTest();
  console.log(`sent: ${res.sent}, failed: ${res.failed}${res.errors.length ? ` (${res.errors.join('; ')})` : ''}`);
  if (res.failed > 0) process.exitCode = 1;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

void main();
