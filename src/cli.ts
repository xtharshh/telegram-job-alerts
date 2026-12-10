// Loads .env before anything reads process.env at module scope.
import './env.js';

import { access, constants, stat } from 'node:fs/promises';
import {
  addPortal,
  checkPaths,
  loadPortals,
  portalsFile,
  settings,
  validateSettings,
  type ConfigProblem,
} from './config.js';
import { probe, portalFromProbe } from './probe.js';
import { SeenStore } from './store.js';
import { Outbox } from './outbox.js';
import { Dispatcher } from './dispatcher.js';
import { Scheduler } from './scheduler.js';
import { sendTest } from './notify.js';
import { InstanceLock } from './lock.js';
import { VERSION } from './version.js';
import { setUrlGuard } from './http.js';
import { assertPublicUrl } from './net-guard.js';
import type { Portal } from './types.js';

async function main(): Promise<void> {
  setUrlGuard(assertPublicUrl);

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
    case 'send-test':
    case 'test-message':
      return cmdTest();
    case 'doctor':
      return cmdDoctor();
    case 'version':
    case '--version':
    case '-v':
      console.log(VERSION);
      return;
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
telegram-job-alerts v${VERSION}

  npm run probe -- <url>        figure out how to scrape a site (no changes)
  npm run add   -- <url>        probe, then save it to ${portalsFile()}
  npm run list                  portals, health and delivery queue
  npm run once  -- [portal-id]  scrape once, deliver, exit
  npm run doctor                check configuration, files and Telegram access
  npm run send-test             send a test message to Telegram

Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, POLL_INTERVAL_SEC, DRY_RUN,
     ADMIN_USER_IDS, MAX_ALERTS_PER_PORTAL, MAX_PORTALS, HEALTH_PORT,
     STATE_FILE, OUTBOX_FILE, PORTALS_FILE, SEEN_RETENTION_DAYS,
     LOG_LEVEL, LOG_FORMAT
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
    console.log(JSON.stringify(result, null, 2));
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
  if (result.resolved.selectors) console.log(`  selectors: ${JSON.stringify(result.resolved.selectors)}`);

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
  const { added, portal: saved, reason } = await addPortal(portal);

  if (!added) {
    console.log(`ℹ not added: ${reason ?? 'already watching this URL'} (${saved.id})`);
    return;
  }
  console.log(`✓ added ${saved.id} via ${saved.resolved?.adapter} — ${result.jobs.length} jobs visible now`);
  console.log('  baseline runs on first poll; only newer postings will be alerted.');
}

async function cmdList(): Promise<void> {
  const cfg = settings();
  const portals = await loadPortals();
  const store = new SeenStore(cfg.stateFile);
  await store.load();
  const outbox = new Outbox(cfg.outboxFile);
  await outbox.load();

  if (portals.length === 0) {
    console.log(`No portals in ${portalsFile()}`);
    console.log('Add one:  npm run add -- https://company.com/careers');
    return;
  }

  const rows = portals.map((p: Portal) => {
    const s = store.portalState(p.id);
    return {
      id: p.id,
      name: p.name ?? '',
      adapter: p.resolved?.adapter ?? 'auto',
      state: p.pausedReason ? 'paused' : s.failures > 0 ? 'failing' : 'ok',
      lastRun: s.lastRunAt ? new Date(s.lastRunAt).toISOString().replace('T', ' ').slice(0, 16) : 'never',
      jobs: s.lastCount ?? 0,
      new: s.totalNew ?? 0,
      fails: s.failures,
    };
  });

  printTable(['id', 'name', 'adapter', 'state', 'last run', 'jobs', 'new', 'fails'], rows);

  const stats = outbox.stats();
  console.log(`\nstate:   ${cfg.stateFile} (${store.size} jobs)`);
  console.log(`outbox:  ${cfg.outboxFile} (${stats.pending} pending, ${stats.failing} retrying)`);
  console.log(`mode:    ${cfg.dryRun ? 'DRY RUN' : 'live'} · poll every ${cfg.pollIntervalSec}s`);
}

async function cmdOnce(portalId?: string): Promise<void> {
  const cfg = settings();

  const problems = [...validateSettings(), ...(await checkPaths(cfg))];
  for (const p of problems) {
    if (p.level === 'error') console.error(`✗ ${p.key}: ${p.message}`);
    else console.warn(`⚠ ${p.key}: ${p.message}`);
  }
  if (problems.some((p) => p.level === 'error')) {
    process.exitCode = 1;
    return;
  }

  console.log(cfg.dryRun ? 'DRY RUN: nothing will be sent\n' : 'live: alerts will be sent\n');

  const portals = await loadPortals();
  const targets = portalId ? portals.filter((p) => p.id === portalId) : portals;
  if (targets.length === 0) {
    console.error(portalId ? `No portal with id "${portalId}"` : 'No portals configured.');
    process.exitCode = 1;
    return;
  }

  const store = new SeenStore(cfg.stateFile);
  await store.load();
  const outbox = new Outbox(cfg.outboxFile);
  await outbox.load();
  const dispatcher = new Dispatcher(outbox);
  const scheduler = new Scheduler(targets, store, outbox);

  let failed = 0;
  for (const portal of targets) {
    const outcome = await scheduler.runPortal(portal);
    if (outcome.error) {
      console.error(`✗ ${portal.id}: ${outcome.error}`);
      failed++;
    }
  }

  const drained = await dispatcher.flushAll();
  console.log(`\ndelivered: ${drained.sent}, pending: ${drained.pending}, failed: ${drained.failed}`);

  await store.flush(true);
  await outbox.flush(true);
  if (failed > 0 || drained.failed > 0) process.exitCode = 1;
}

async function cmdTest(): Promise<void> {
  const cfg = settings();
  if (cfg.dryRun) {
    console.log('DRY RUN: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not both set.');
    console.log(`token: ${cfg.botToken ? 'set' : 'missing'} · chats: ${cfg.chatIds.join(', ') || 'none'}`);
  }
  const res = await sendTest();
  console.log(`sent: ${res.sent}, failed: ${res.failed}${res.errors.length ? ` (${res.errors.join('; ')})` : ''}`);
  if (res.failed > 0) process.exitCode = 1;
}

/** Everything that tends to be wrong at 3am, checked in one command. */
async function cmdDoctor(): Promise<void> {
  const cfg = settings();
  const problems: ConfigProblem[] = [];
  let failures = 0;

  const ok = (msg: string) => console.log(`  ✅ ${msg}`);
  const warn = (msg: string) => console.log(`  ⚠️  ${msg}`);
  const bad = (msg: string) => {
    console.log(`  ❌ ${msg}`);
    failures++;
  };

  console.log(`\ntelegram-job-alerts doctor — v${VERSION}\n`);

  console.log('runtime');
  const major = Number(process.version.replace(/^v/, '').split('.')[0]);
  if (major >= 20) ok(`node ${process.version}`);
  else bad(`node ${process.version} is too old; need >= 20`);

  console.log('\nconfiguration');
  const cfgProblems = validateSettings();
  problems.push(...cfgProblems);
  if (cfgProblems.length === 0) ok('environment variables look valid');
  for (const p of cfgProblems) {
    if (p.level === 'error') bad(`${p.key}: ${p.message}`);
    else warn(`${p.key}: ${p.message}`);
  }

  console.log('\nfiles');
  const pathProblems = await checkPaths(cfg);
  for (const p of pathProblems) {
    if (p.level === 'error') bad(`${p.key}: ${p.message}`);
    else warn(`${p.key}: ${p.message}`);
  }
  if (pathProblems.every((p) => p.level !== 'error')) ok('state and outbox directories are writable');

  for (const [label, file] of [
    ['state', cfg.stateFile],
    ['outbox', cfg.outboxFile],
  ] as const) {
    try {
      const s = await stat(file);
      ok(`${label} file exists (${(s.size / 1024).toFixed(0)} KB)`);
    } catch {
      console.log(`  ·  ${label} file not created yet (normal before the first run)`);
    }
  }

  console.log('\nportals');
  try {
    await access(portalsFile(), constants.R_OK);
    const portals = await loadPortals();
    if (portals.length === 0) warn(`${portalsFile()} is empty — add one with npm run add -- <url>`);
    else {
      ok(`${portals.length} portal(s) configured, ${portals.filter((p) => p.resolved).length} already mapped`);
      const paused = portals.filter((p) => p.pausedReason);
      for (const p of paused) warn(`${p.id} is paused: ${p.pausedReason}`);
    }
  } catch {
    warn(`${portalsFile()} does not exist yet`);
  }

  console.log('\nlock');
  const lock = new InstanceLock();
  const holder = await lock.describe();
  if (holder) {
    const age = Date.now() - Date.parse(holder.heartbeatAt);
    warn(`a lock file exists (pid ${holder.pid} on ${holder.host}, heartbeat ${Math.round(age / 1000)}s ago)`);
  } else {
    ok('no other worker is running');
  }

  if (cfg.botToken) {
    console.log('\ntelegram');
    try {
      const me = await tg(cfg.botToken, 'getMe');
      if (me.ok) ok(`bot @${String((me.result as { username?: string })?.username ?? '?')} is reachable`);
      else bad(`getMe failed: ${me.description ?? 'unknown'}`);
    } catch (err) {
      bad(`cannot reach api.telegram.org (${(err as Error).message})`);
    }

    for (const chat of cfg.chatIds) {
      try {
        const res = await tg(cfg.botToken, 'getChat', { chat_id: chat });
        if (res.ok) {
          const title = (res.result as { title?: string; username?: string }) ?? {};
          ok(`chat ${chat} reachable (${title.title ?? title.username ?? 'ok'})`);
        } else {
          bad(`chat ${chat}: ${res.description ?? 'unreachable'} — is the bot a member/admin?`);
        }
      } catch (err) {
        bad(`chat ${chat}: ${(err as Error).message}`);
      }
    }
  } else {
    console.log('\ntelegram');
    warn('no bot token set — delivery cannot be checked');
  }

  console.log('');
  if (failures === 0) {
    console.log('Everything checks out. Start the worker with: npm run worker\n');
  } else {
    console.log(`${failures} problem(s) need fixing before this will run reliably.\n`);
    process.exitCode = 1;
  }
}

async function tg(
  token: string,
  method: string,
  payload?: Record<string, unknown>,
): Promise<{ ok?: boolean; description?: string; result?: unknown }> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(10_000),
  });
  return (await res.json()) as { ok?: boolean; description?: string; result?: unknown };
}

function printTable(headers: string[], rows: Array<Record<string, string | number>>): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(Object.values(r)[i]).length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ');
  console.log(line(headers));
  console.log(line(widths.map((w) => '─'.repeat(w))));
  for (const r of rows) console.log(line(Object.values(r).map(String)));
}

void main();
