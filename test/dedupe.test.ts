process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.DRY_RUN = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixtureServer, type Fixture } from './server.js';
import { SeenStore } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { Outbox } from '../src/outbox.js';
import { Dispatcher } from '../src/dispatcher.js';
import type { Portal } from '../src/types.js';

let fx: Fixture;

before(async () => {
  fx = await startFixtureServer();
});

after(async () => {
  await fx.close();
});

function portal(): Portal {
  return {
    id: 'fixture',
    url: `${fx.url}/plain-cards`,
    name: 'Fixture Co',
    enabled: true,
    resolved: {
      adapter: 'html',
      listingUrl: `${fx.url}/plain-cards`,
      resolvedAt: new Date().toISOString(),
      selectors: {
        item: 'li.job-card',
        title: 'h3',
        url: 'a[href]',
        location: '[class*="location" i]',
        department: '[class*="department" i]',
      },
    },
  };
}

/** The dry-run notifier prints; keep the test output readable. */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

test('first run baselines, second run is silent, new posting alerts once', async () => {
  fx.reset();
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const file = join(dir, 'seen.json');

  const store = new SeenStore(file);
  await store.load();
  const outbox = new Outbox(join(dir, 'outbox.json'));
  await outbox.load();
  const scheduler = new Scheduler([portal()], store, outbox);
  const p = portal();

  const first = await quiet(() => scheduler.runPortal(p));
  assert.equal(first.found, 5);
  assert.equal(first.baselined, true);
  assert.equal(first.newCount, 0, 'existing jobs must not be alerted on first run');

  const second = await quiet(() => scheduler.runPortal(p));
  assert.equal(second.newCount, 0, 'nothing changed, so nothing is sent');
  assert.equal(second.baselined, false);
  assert.equal(second.notModified, true, 'an unchanged page is answered with 304 and costs nothing');

  // A genuinely new posting appears on the portal.
  fx.addCard('Staff SRE', 'staff-sre');

  const third = await quiet(() => scheduler.runPortal(p));
  assert.equal(third.found, 6);
  assert.equal(third.newCount, 1);

  const fourth = await quiet(() => scheduler.runPortal(p));
  assert.equal(fourth.newCount, 0, 'the same job must never be sent twice');
});

test('state survives a restart, so a restart does not re-alert', async () => {
  fx.reset();
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const file = join(dir, 'seen.json');

  const p = portal();

  const store1 = new SeenStore(file);
  await store1.load();
  const sched1 = new Scheduler([p], store1, new Outbox(join(dir, 'outbox.json')));
  await quiet(() => sched1.runPortal(p));
  await store1.flush(true);
  const sizeAfterFirst = store1.size;

  // Simulate a process restart: brand new store reading the same file.
  const store2 = new SeenStore(file);
  await store2.load();
  assert.equal(store2.size, sizeAfterFirst, 'state was persisted');
  assert.equal(store2.isBaselined('fixture'), true, 'baseline flag survived');

  const sched2 = new Scheduler([portal()], store2, new Outbox(join(dir, 'outbox2.json')));
  const rerun = await quiet(() => sched2.runPortal(portal()));
  assert.equal(rerun.newCount, 0, 'restarting must not re-post everything');
  assert.equal(rerun.baselined, false);
});

test('the same job on two portals is only alerted once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const store = new SeenStore(join(dir, 'seen.json'));
  await store.load();

  store.add('portalA|1', 'portalA', 'https://acme.com/jobs/42?utm_source=linkedin');
  assert.equal(store.hasUrl('https://acme.com/jobs/42'), true, 'url index ignores tracking params');
  assert.equal(store.hasUrl('https://acme.com/jobs/43'), false);
});

test('old entries are pruned so the file cannot grow forever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const store = new SeenStore(join(dir, 'seen.json'), 30);
  await store.load();

  store.add('old', 'p', 'https://acme.com/jobs/old');
  // Rewrite the timestamp into the past by round-tripping through the file.
  await store.flush(true);

  const removed = store.prune(Date.now() + 40 * 86400_000);
  assert.equal(removed, 1);
  assert.equal(store.size, 0);
});

test('consecutive failures back off instead of hammering the site', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const store = new SeenStore(join(dir, 'seen.json'));
  await store.load();

  const broken: Portal = {
    id: 'broken',
    url: `${fx.url}/js-shell`,
    name: 'Broken',
    enabled: true,
    resolved: { adapter: 'jsonld', listingUrl: `${fx.url}/js-shell`, resolvedAt: new Date().toISOString() },
  };

  const scheduler = new Scheduler([broken], store, new Outbox(join(dir, 'outbox.json')));
  const outcome = await quiet(() => scheduler.runPortal(broken));

  assert.ok(outcome.error, 'a portal with no jobs is an error, not a silent success');
  assert.equal(store.portalState('broken').failures, 1);
  const status = scheduler.status().find((s) => s.id === 'broken');
  assert.ok((status?.nextRunIn ?? 0) >= 60, `expected backoff, got ${status?.nextRunIn}s`);
});

test('an alert survives a Telegram outage and is delivered exactly once', async () => {
  fx.reset();
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const store = new SeenStore(join(dir, 'seen.json'));
  await store.load();
  const outbox = new Outbox(join(dir, 'outbox.json'));
  await outbox.load();

  const scheduler = new Scheduler([portal()], store, outbox);
  const p = portal();

  // First poll: baseline message queued. Telegram is down.
  await quiet(() => scheduler.runPortal(p));
  const failing = new Dispatcher(outbox, async (chats) =>
    Object.fromEntries(chats.map((c) => [c, { ok: false, error: '502 bad gateway' }])),
  );
  await quiet(() => failing.drainOnce());
  assert.equal(outbox.size, 1, 'the message stays queued instead of being lost');

  // A real job arrives while Telegram is still down.
  fx.addCard('Incident Commander', 'incident-commander');
  const run = await quiet(() => scheduler.runPortal(p));
  assert.equal(run.newCount, 1);
  await quiet(() => failing.drainOnce());
  assert.equal(outbox.size, 2, 'both messages are waiting, neither is dropped');

  // Telegram recovers: everything queued is delivered, nothing twice.
  const delivered: string[] = [];
  const healthy = new Dispatcher(outbox, async (chats, messages) => {
    delivered.push(...messages);
    return Object.fromEntries(chats.map((c) => [c, { ok: true }]));
  });
  await quiet(() => healthy.flushAll());

  assert.equal(outbox.size, 0, 'queue drained');
  assert.equal(delivered.length, 2, 'baseline + the new job, each exactly once');
});

test('a job is not re-alerted just because delivery failed earlier', async () => {
  fx.reset();
  const dir = await mkdtemp(join(tmpdir(), 'tja-'));
  const store = new SeenStore(join(dir, 'seen.json'));
  await store.load();
  const outbox = new Outbox(join(dir, 'outbox.json'));
  await outbox.load();
  const scheduler = new Scheduler([portal()], store, outbox);

  await quiet(() => scheduler.runPortal(portal()));
  fx.addCard('Staff Engineer', 'staff-engineer');
  const first = await quiet(() => scheduler.runPortal(portal()));
  assert.equal(first.newCount, 1);

  // Nothing was delivered, but the job is still recorded as seen.
  const second = await quiet(() => scheduler.runPortal(portal()));
  assert.equal(second.newCount, 0, 'the outbox owns retries; the scraper must not re-queue');
  assert.equal(outbox.size, 2, 'exactly one baseline and one job message');
});
