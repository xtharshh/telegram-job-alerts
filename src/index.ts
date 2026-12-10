// Loads .env before anything reads process.env at module scope.
import './env.js';

import {
  checkPaths,
  loadPortals,
  portalsFile,
  settings,
  validateSettings,
  type ConfigProblem,
} from './config.js';
import { SeenStore } from './store.js';
import { Outbox } from './outbox.js';
import { Dispatcher } from './dispatcher.js';
import { Scheduler } from './scheduler.js';
import { startBot, stopBot } from './bot.js';
import { startHealthServer, type PortalRow } from './health.js';
import { InstanceLock } from './lock.js';
import { metrics } from './metrics.js';
import { log } from './log.js';
import { VERSION } from './version.js';
import { setUrlGuard } from './http.js';
import { assertPublicUrl } from './net-guard.js';

function reportProblems(problems: ConfigProblem[]): void {
  for (const p of problems) {
    const line = `${p.key}: ${p.message}`;
    if (p.level === 'error') log.error(`config ${line}`);
    else log.warn(`config ${line}`);
  }
}

async function main(): Promise<void> {
  // The Node runtime owns URL safety; Workers relies on the platform instead.
  setUrlGuard(assertPublicUrl);

  const cfg = settings();

  console.log(`\n  telegram-job-alerts v${VERSION}  ·  node ${process.version}\n`);

  // ── 1. configuration must be sane before anything else happens ────────────
  const problems = [...validateSettings(), ...(await checkPaths(cfg))];
  reportProblems(problems);

  const fatal = problems.filter((p) => p.level === 'error');
  if (fatal.length > 0) {
    log.error('refusing to start with an invalid configuration', { errors: fatal.length });
    process.exit(78); // EX_CONFIG
  }

  if (cfg.dryRun) {
    log.warn('DRY RUN: alerts are printed, not sent', { reason: !cfg.botToken ? 'no token' : 'no chat id' });
  }

  // ── 2. one worker per state directory, or alerts get doubled ─────────────
  const lock = new InstanceLock();
  const acquired = await lock.acquire();
  if (!acquired.ok) {
    log.error('another worker is already using this state directory', { reason: acquired.reason });
    process.exit(75); // EX_TEMPFAIL
  }

  // ── 3. state, queue, delivery ────────────────────────────────────────────
  const store = new SeenStore(cfg.stateFile);
  await store.load();
  const pruned = store.prune();
  log.info('state loaded', { jobs: store.size, pruned });

  const outbox = new Outbox(cfg.outboxFile);
  await outbox.load();
  if (outbox.size > 0) log.info('undelivered messages recovered', outbox.stats());

  const dispatcher = new Dispatcher(outbox);
  dispatcher.start();

  // ── 4. portals + scrape loop ─────────────────────────────────────────────
  const portals = await loadPortals();
  if (portals.length === 0) {
    log.warn('no portals configured', { file: portalsFile(), hint: 'npm run add -- https://company.com/careers' });
  } else {
    log.info('portals loaded', {
      total: portals.length,
      mapped: portals.filter((p) => p.resolved).length,
      paused: portals.filter((p) => p.pausedReason).length,
    });
    for (const p of portals) {
      const adapter = p.pausedReason ? 'paused' : (p.resolved?.adapter ?? 'probe on first run');
      console.log(`    · ${p.id.padEnd(26)} ${adapter}`);
    }
    console.log('');
  }

  const scheduler = new Scheduler(portals, store, outbox);
  scheduler.start();

  await startBot({ scheduler, store });

  let ready = true;
  const health = startHealthServer(() => {
    const live = scheduler.status();
    const rows: PortalRow[] = portals.map((p) => {
      const s = store.portalState(p.id);
      const l = live.find((x) => x.id === p.id);
      return {
        id: p.id,
        name: p.name ?? '',
        url: p.url,
        adapter: p.resolved?.adapter ?? 'auto',
        enabled: p.enabled !== false,
        failures: s.failures,
        ...(p.pausedReason ? { pausedReason: p.pausedReason } : {}),
        ...(s.lastRunAt ? { lastRunAt: s.lastRunAt } : {}),
        ...(s.lastCount !== undefined ? { lastCount: s.lastCount } : {}),
        ...(s.totalNew !== undefined ? { totalNew: s.totalNew } : {}),
        ...(s.lastError ? { lastError: s.lastError } : {}),
        ...(l ? { nextRunIn: l.nextRunIn } : {}),
      };
    });
    return {
      startedAt: new Date().toISOString(),
      dryRun: cfg.dryRun,
      pollIntervalSec: cfg.pollIntervalSec,
      jobsRemembered: store.size,
      outbox: outbox.stats(),
      activeScrapes: scheduler.activeScrapes,
      ready,
      portals: rows,
    };
  }, cfg.healthPort);

  metrics.set('jobalerts_portals_total', {}, portals.length);
  log.info('worker started', {
    version: VERSION,
    pollIntervalSec: cfg.pollIntervalSec,
    dryRun: cfg.dryRun,
    portals: portals.length,
  });

  // ── 5. shutdown ──────────────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async (signal: string, code = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    log.info('shutting down', { signal });

    const force = setTimeout(() => {
      log.error('shutdown timed out, exiting abruptly');
      process.exit(code === 0 ? 1 : code);
    }, 45_000);
    force.unref?.();

    try {
      stopBot();
      await scheduler.stop();
      const drained = await dispatcher.flushAll(3).catch(() => ({ sent: 0, failed: 0, pending: outbox.size }));
      if (drained.pending > 0) log.warn('exiting with undelivered messages', { pending: drained.pending });
      await dispatcher.stop().catch(() => undefined);
      health?.close();
      await store.flush(true).catch(() => undefined);
      await outbox.flush(true).catch(() => undefined);
      await lock.release();
      log.info('stopped cleanly', { sent: drained.sent });
    } catch (err) {
      log.error('error during shutdown', err);
      code = code === 0 ? 1 : code;
    }

    clearTimeout(force);
    process.exit(code);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // A throw that escapes every handler leaves the process in an unknown state:
  // flush what we have, then let the supervisor restart us.
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception', err);
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', reason instanceof Error ? reason : String(reason));
  });

  setInterval(() => {
    const removed = store.prune();
    if (removed > 0) log.debug('pruned old state', { removed });
    void store.flush();
  }, 30 * 60 * 1000).unref?.();
}

main().catch((err) => {
  log.error('fatal startup error', err);
  process.exit(1);
});
