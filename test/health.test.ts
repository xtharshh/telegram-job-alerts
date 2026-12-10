process.env.DRY_RUN = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { Server } from 'node:http';
import { startHealthServer, type Snapshot } from '../src/health.js';
import { metrics } from '../src/metrics.js';

let server: Server | undefined;
let base = '';
let ready = true;

function snapshot(): Snapshot {
  return {
    startedAt: new Date().toISOString(),
    dryRun: true,
    pollIntervalSec: 600,
    jobsRemembered: 42,
    outbox: { pending: 2, failing: 1, oldest: new Date(Date.now() - 300_000).toISOString() },
    activeScrapes: 1,
    ready,
    portals: [
      {
        id: 'acme',
        name: 'Acme',
        url: 'https://acme.com/careers',
        adapter: 'greenhouse',
        enabled: true,
        lastCount: 12,
        totalNew: 3,
        failures: 0,
        nextRunIn: 120,
      },
      {
        id: 'broken',
        name: 'Broken',
        url: 'https://broken.com/careers',
        adapter: 'html',
        enabled: true,
        failures: 2,
        lastError: 'HTTP 500',
        nextRunIn: 900,
      },
    ],
  };
}

/** The server refuses port 0, so find a free port and hand it over. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  const port = await freePort();
  server = startHealthServer(snapshot, port);
  base = `http://127.0.0.1:${port}`;
  await new Promise((r) => setTimeout(r, 150));
});

after(() => {
  server?.close();
});

test('/health reports liveness and counter basics', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);

  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, 'degraded', 'one failing portal makes the service degraded, not dead');
  assert.equal(body.portals, 2);
  assert.equal(body.failing, 1);
  assert.equal(body.jobsRemembered, 42);
  assert.equal(body.outboxPending, 2);
  assert.ok(typeof body.version === 'string');
});

test('/ready is 503 until the worker holds its lock', async () => {
  ready = false;
  const down = await fetch(`${base}/ready`);
  assert.equal(down.status, 503);
  assert.equal(((await down.json()) as { ready: boolean }).ready, false);

  ready = true;
  const up = await fetch(`${base}/ready`);
  assert.equal(up.status, 200);
  assert.equal(((await up.json()) as { ready: boolean }).ready, true);
});

test('/metrics exposes Prometheus text', async () => {
  metrics.inc('jobalerts_polls_total', { portal: 'acme', result: 'ok' }, 5);
  metrics.set('jobalerts_outbox_pending', {}, 2);

  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/plain/);

  const text = await res.text();
  assert.match(text, /jobalerts_polls_total\{portal="acme",result="ok"\} 5/);
  assert.match(text, /jobalerts_outbox_pending 2/);
  assert.match(text, /# TYPE jobalerts_uptime_seconds gauge/);
});

test('the status page renders portals, errors and the queue', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const html = await res.text();
  assert.match(html, /acme/);
  assert.match(html, /greenhouse/);
  assert.match(html, /HTTP 500/, 'the last error is visible without reading logs');
  assert.match(html, /2 message\(s\) waiting for delivery/);
  assert.match(html, /DRY RUN/);
});

test('the status page escapes anything that came from a portal', async () => {
  const evil = snapshot();
  evil.portals[0]!.name = '<script>alert(1)</script>';
  evil.portals[0]!.id = '<img src=x onerror=alert(1)>';

  const port = await freePort();
  const s = startHealthServer(() => evil, port);
  await new Promise((r) => setTimeout(r, 150));

  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(html, /&lt;script&gt;/);

  s?.close();
});

test('unknown paths are 404, not a stack trace', async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not found' });
});

test('a busy port degrades to no status page instead of crashing', async () => {
  const port = await freePort();
  const first = startHealthServer(snapshot, port);
  await new Promise((r) => setTimeout(r, 100));

  const second = startHealthServer(snapshot, port);
  await new Promise((r) => setTimeout(r, 150));

  // Still alive and serving from the first instance.
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);

  second?.close();
  first?.close();
});
