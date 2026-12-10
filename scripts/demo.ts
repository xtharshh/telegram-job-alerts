/**
 * End-to-end demo that needs no internet and no Telegram token.
 *
 *   npm run demo
 *
 * It stands up a fake company careers page, probes it (the same code path as
 * `/add <url>`), then does three polls: baseline, unchanged, and one with a
 * brand-new posting. You see the exact messages that would hit your channel.
 */
process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.DRY_RUN = '1';

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixtureServer } from '../test/server.js';
import { probe, portalFromProbe } from '../src/probe.js';
import { SeenStore } from '../src/store.js';
import { Outbox } from '../src/outbox.js';
import { Dispatcher } from '../src/dispatcher.js';
import { Scheduler } from '../src/scheduler.js';
import type { Portal } from '../src/types.js';

const rule = (label: string) =>
  console.log(`\n${'─'.repeat(72)}\n${label}\n${'─'.repeat(72)}`);

async function main(): Promise<void> {
  const fx = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'tja-demo-'));
  const stateFile = join(dir, 'seen.json');
  const outboxFile = join(dir, 'outbox.json');

  const careersUrl = `${fx.url}/plain-cards`;
  rule('1. A user pastes a careers URL: ' + careersUrl);

  const result = await probe(careersUrl, 'Fixture Co');
  console.log('\nprobe ladder:');
  for (const a of result.attempts) {
    console.log(`  ${a.ok ? '✓' : '✗'} ${a.adapter.padEnd(10)} ${String(a.jobs).padStart(3)} jobs  ${a.error ?? ''}`);
  }
  console.log(`\nresolved to: ${result.resolved?.adapter}`);
  console.log(`selectors:   ${JSON.stringify(result.resolved?.selectors)}`);

  const portal: Portal = portalFromProbe(careersUrl, result);
  portal.name = 'Fixture Co';
  console.log(`portal id:   ${portal.id}`);

  const store = new SeenStore(stateFile);
  await store.load();
  const outbox = new Outbox(outboxFile);
  await outbox.load();
  const dispatcher = new Dispatcher(outbox);
  const scheduler = new Scheduler([portal], store, outbox);

  const deliver = async () => {
    const drained = await dispatcher.flushAll();
    if (drained.pending > 0) console.log(`\n(${drained.pending} message(s) still queued)`);
  };

  rule('2. First poll — baseline (no spam about jobs that already exist)');
  const first = await scheduler.runPortal(portal);
  await deliver();
  console.log(`\n→ found ${first.found}, alerted ${first.newCount}`);

  rule('3. Second poll — nothing changed');
  const second = await scheduler.runPortal(portal);
  await deliver();
  console.log(`\n→ found ${second.found}, alerted ${second.newCount}`);

  rule('4. The portal publishes one new job');
  fx.addCard('Staff Site Reliability Engineer', 'staff-sre');
  const third = await scheduler.runPortal(portal);
  await deliver();
  console.log(`\n→ found ${third.found}, alerted ${third.newCount}`);

  rule('5. Fourth poll — the same job must not be sent again');
  const fourth = await scheduler.runPortal(portal);
  await deliver();
  console.log(`\n→ found ${fourth.found}, alerted ${fourth.newCount}`);

  rule('6. Summary');
  console.log(`jobs remembered:      ${store.size}`);
  console.log(`alerts actually sent: ${first.newCount + second.newCount + third.newCount + fourth.newCount}`);
  console.log(`state file:           ${stateFile}`);
  console.log('\nEverything above was real scraping, real parsing, real dedupe.');
  console.log('Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID and the same output goes to Telegram.\n');

  await store.flush(true);
  await outbox.flush(true);
  await fx.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
