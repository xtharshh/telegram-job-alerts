import { loadPortals, settings, PORTALS_FILE } from './config.js';
import { SeenStore } from './store.js';
import { Scheduler } from './scheduler.js';
import { startBot, stopBot } from './bot.js';
import { startHealthServer, type PortalRow } from './health.js';

async function main(): Promise<void> {
  const cfg = settings();

  console.log('┌────────────────────────────────────────────┐');
  console.log('│  telegram-job-alerts                       │');
  console.log('└────────────────────────────────────────────┘');

  if (cfg.dryRun) {
    console.log('⚠  DRY RUN: messages will be printed, not sent.');
    console.log('   Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to go live.\n');
  }

  const store = new SeenStore();
  await store.load();
  const pruned = store.prune();
  console.log(`state: ${store.size} remembered jobs${pruned > 0 ? ` (pruned ${pruned})` : ''}`);

  const portals = await loadPortals();
  if (portals.length === 0) {
    console.warn(`\nNo portals configured in ${PORTALS_FILE}`);
    console.warn('Add one:  npm run add -- https://company.com/careers\n');
  } else {
    console.log(`portals: ${portals.length} (${portals.filter((p) => p.resolved).length} mapped)`);
    for (const p of portals) {
      const state = p.pausedReason ? 'paused' : p.resolved ? p.resolved.adapter : 'will probe on first run';
      console.log(`  · ${p.id.padEnd(24)} ${state}`);
    }
  }
  console.log(`poll interval: ${cfg.pollIntervalSec}s\n`);

  const scheduler = new Scheduler(portals, store);
  scheduler.start();

  await startBot({ scheduler, store });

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
      portals: rows,
    };
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} — flushing state and stopping`);
    stopBot();
    health?.close();
    await scheduler.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // Anything that escapes a handler should not take the whole watcher down.
  process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
  process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));

  setInterval(() => {
    void store.prune();
    void store.flush();
  }, 30 * 60 * 1000).unref?.();
}

main().catch((err) => {
  console.error('Fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
