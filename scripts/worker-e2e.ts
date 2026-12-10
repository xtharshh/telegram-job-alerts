/**
 * End-to-end proof that the Cloudflare Worker really works, offline:
 *
 *   1. a fake careers site (the test fixture) with a mutable job list
 *   2. a fake Telegram Bot API that records every sendMessage
 *   3. `wrangler dev` running the actual Worker, Durable Objects and all
 *
 * Then it walks the real lifecycle: baseline → dedupe → new posting alert.
 *
 *   npx tsx scripts/worker-e2e.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { startFixtureServer } from '../test/server.js';

const WORKER_PORT = Number(process.env.E2E_WORKER_PORT ?? 8792);
const SITE_PORT = Number(process.env.E2E_SITE_PORT ?? 8790);
const TG_PORT = Number(process.env.E2E_TG_PORT ?? 8791);
const ADMIN_TOKEN = 'e2e-admin-token';
const CONFIG_FILE = 'wrangler.e2e.jsonc';

interface Sent {
  chat_id: string;
  text: string;
}

const sent: Sent[] = [];
const failures: string[] = [];
const started = Date.now();

function log(step: string, detail = ''): void {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1).padStart(5);
  console.log(`${elapsed}s  ${step}${detail ? ` — ${detail}` : ''}`);
}

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    log(`✅ ${name}`, detail);
  } else {
    failures.push(`${name}${detail ? ` (${detail})` : ''}`);
    log(`❌ ${name}`, detail);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(400);
  }
  log(`⏱ timeout waiting for ${label}`);
  return false;
}

/** Just enough of api.telegram.org for the Worker to be happy. */
function startFakeTelegram(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reply = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname.endsWith('/getMe')) {
      return reply({ ok: true, result: { id: 1, is_bot: true, username: 'e2e_bot', first_name: 'E2E' } });
    }
    if (url.pathname.endsWith('/setWebhook')) {
      return reply({ ok: true, result: true, description: 'Webhook was set' });
    }
    if (url.pathname.endsWith('/sendMessage')) {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        try {
          const body = JSON.parse(raw) as { chat_id: string | number; text: string };
          sent.push({ chat_id: String(body.chat_id), text: body.text });
        } catch {
          sent.push({ chat_id: '?', text: raw });
        }
        reply({ ok: true, result: { message_id: sent.length } });
      });
      return;
    }
    reply({ ok: false, description: 'not found', error_code: 404 });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function workerConfig(siteUrl: string): string {
  return JSON.stringify(
    {
      $schema: 'node_modules/wrangler/config-schema.json',
      name: 'telegram-job-alerts-e2e',
      main: 'worker/index.ts',
      compatibility_date: '2026-12-01',
      compatibility_flags: ['nodejs_compat'],
      durable_objects: {
        bindings: [
          { name: 'REGISTRY', class_name: 'RegistryDO' },
          { name: 'OUTBOX', class_name: 'OutboxDO' },
        ],
      },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['RegistryDO', 'OutboxDO'] }],
      vars: {
        TELEGRAM_BOT_TOKEN: 'e2e-token',
        TELEGRAM_CHAT_ID: '4242',
        WEBHOOK_SECRET: ADMIN_TOKEN,
        TELEGRAM_API_BASE: `http://127.0.0.1:${TG_PORT}`,
        SEED_PORTALS: `${siteUrl}/plain-cards`,
        POLL_INTERVAL_SEC: '600',
      },
    },
    null,
    2,
  );
}

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${WORKER_PORT}${path}`, {
    ...init,
    headers: { 'x-admin-token': ADMIN_TOKEN, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* html or plain text */
  }
  return { status: res.status, body };
}

/** Removes only this test worker's Durable Object state, never the real one's. */
async function clearOwnDurableObjects(): Promise<void> {
  const dir = '.wrangler/state/v3/do';
  try {
    const entries = await readdir(dir);
    await Promise.all(
      entries
        .filter((name) => name.startsWith('telegram-job-alerts-e2e-'))
        .map((name) => rm(`${dir}/${name}`, { recursive: true, force: true })),
    );
  } catch {
    /* first run: nothing to clean */
  }
}

/** Refuses to run against a leftover server: a stale workerd would answer with old code. */
async function assertPortFree(port: number): Promise<void> {
  const busy = await new Promise<boolean>((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
  if (busy) {
    throw new Error(
      `port ${port} is already in use — a previous wrangler dev is still running. Kill it and try again.`,
    );
  }
}

async function main(): Promise<void> {
  await assertPortFree(WORKER_PORT);
  const fixture = await startFixtureServer({ port: SITE_PORT });
  const telegram = await startFakeTelegram(TG_PORT);
  log('fixtures up', `site ${fixture.url} · telegram 127.0.0.1:${TG_PORT}`);

  await writeFile(CONFIG_FILE, workerConfig(fixture.url), 'utf8');

  // Durable Object storage survives `wrangler dev`, so clear this worker's own
  // namespaces — otherwise the second run would replay a finished state.
  await clearOwnDurableObjects();

  const wrangler: ChildProcess = spawn(
    'npx',
    ['wrangler', 'dev', '-c', CONFIG_FILE, '--port', String(WORKER_PORT), '--ip', '127.0.0.1', '--local', '--test-scheduled'],
    {
      cwd: process.cwd(),
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group: killing wrangler alone leaves workerd holding the port.
      detached: true,
    },
  );

  let workerLog = '';
  wrangler.stdout?.on('data', (chunk) => (workerLog += chunk.toString()));
  wrangler.stderr?.on('data', (chunk) => (workerLog += chunk.toString()));

  const cleanup = async () => {
    const pid = wrangler.pid;
    if (pid) {
      try {
        process.kill(-pid, 'SIGTERM'); // whole group: wrangler + workerd
      } catch {
        wrangler.kill('SIGTERM');
      }
      await new Promise((r) => setTimeout(r, 1500));
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    await new Promise<void>((resolve) => telegram.close(() => resolve()));
    await fixture.close();
    await rm(CONFIG_FILE, { force: true });
  };

  const dumpLogs = () => {
    const tail = workerLog.split('\n').slice(-40).join('\n');
    console.log('\n──── wrangler dev (tail) ────\n' + tail + '\n────────────────────────────');
  };

  try {
    log('starting wrangler dev…');
    const up = await waitFor(async () => {
      try {
        const res = await api('/health');
        return res.status === 200;
      } catch {
        return false;
      }
    }, 90_000, 'worker /health');

    if (!up) {
      dumpLogs();
      throw new Error('the Worker never came up');
    }
    log('worker is up', `http://127.0.0.1:${WORKER_PORT}`);

    // ── 1. readiness: secrets + Durable Object reachable ────────────────────
    const ready = await api('/ready');
    check('/ready reports a configured worker', ready.status === 200 && ready.body.ok === true, JSON.stringify(ready.body));

    // ── 2. first poll is a baseline, not a flood ────────────────────────────
    const first = await api('/run?force=1', { method: 'POST' });
    check('first run polls the seeded portal', first.status === 200 && first.body.due === 1, JSON.stringify(first.body));

    const gotBaseline = await waitFor(() => sent.length >= 1, 20_000, 'baseline message');
    const baseline = sent[0]?.text ?? '';
    check('baseline message sent to the configured chat', gotBaseline && baseline.includes('Now watching'), baseline.split('\n')[0] ?? '');
    check('baseline went to TELEGRAM_CHAT_ID', sent[0]?.chat_id === '4242', sent[0]?.chat_id ?? 'none');
    check('baseline did not alert on existing jobs', !baseline.includes('New jobs') && !baseline.includes('🆕'), '');

    // ── 3. an unchanged page must not re-alert ──────────────────────────────
    const before = sent.length;
    await api('/run?force=1', { method: 'POST' });
    await sleep(2500);
    check('second run on an unchanged page sends nothing', sent.length === before, `${sent.length - before} extra message(s)`);

    // ── 4. a genuinely new posting alerts exactly once ──────────────────────
    fixture.addCard('Staff Platform Engineer', 'staff-platform-engineer');
    const third = await api('/run?force=1', { method: 'POST' });
    check('third run completes', third.status === 200, JSON.stringify(third.body));

    const gotAlert = await waitFor(() => sent.some((m) => m.text.includes('Staff Platform Engineer')), 25_000, 'alert message');
    const alert = sent.find((m) => m.text.includes('Staff Platform Engineer'))?.text ?? '';
    check('new posting is alerted', gotAlert, alert.split('\n').slice(0, 2).join(' / '));
    check('alert links to the job page', /https?:\/\/[^\s"]+\/job\/staff-platform-engineer/.test(alert), '');
    check('alert is HTML-formatted for Telegram', alert.includes('<b>'), '');

    // ── 5. and never twice ──────────────────────────────────────────────────
    const beforeDedupe = sent.length;
    await api('/run?force=1', { method: 'POST' });
    await sleep(2500);
    check('re-polling does not duplicate the alert', sent.length === beforeDedupe, `${sent.length - beforeDedupe} duplicate(s)`);

    // ── 6. state is queryable and durable ───────────────────────────────────
    const portals = await api('/portals.json');
    const portal = portals.body?.portals?.[0];
    check('registry exposes the portal', Boolean(portal) && portal.totalNew === 1, JSON.stringify(portal ?? {}));
    check('registry remembers the job', portal?.jobs === 6, `jobs=${portal?.jobs}`);
    check('portal is healthy (no failures)', portal?.failures === 0, `failures=${portal?.failures}`);

    const metrics = await api('/metrics');
    check('metrics report the alert', String(metrics.body).includes('jobalerts_alerts_total 1'), '');
    check('metrics report the polls', /jobalerts_polls_total\{result="ok"\} 2/.test(String(metrics.body)), String(metrics.body).match(/jobalerts_polls_total[^\n]*/g)?.join(' | ') ?? '');

    const page = await api('/');
    check('status page renders the portal', page.status === 200 && String(page.body).includes(portal?.id ?? '###'), '');

    // ── 7. the control bot answers through the webhook ──────────────────────
    const before2 = sent.length;
    const hook = await fetch(`http://127.0.0.1:${WORKER_PORT}/bot/${ADMIN_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': ADMIN_TOKEN },
      body: JSON.stringify({
        update_id: 1,
        message: { message_id: 1, text: '/list', chat: { id: 4242, type: 'private' }, from: { id: 4242 } },
      }),
    });
    check('webhook accepts a signed update', hook.status === 200, `status ${hook.status}`);
    const gotList = await waitFor(() => sent.length > before2, 15_000, '/list reply');
    check('/list replies with the portal', gotList && (sent[sent.length - 1]?.text.includes(portal?.id ?? '###') ?? false), (sent[sent.length - 1]?.text ?? '').split('\n')[0] ?? '');

    const forbidden = await fetch(`http://127.0.0.1:${WORKER_PORT}/bot/wrong-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 2 }),
    });
    check('webhook rejects a wrong secret', forbidden.status === 403, `status ${forbidden.status}`);

    // ── 8. pause / resume through the bot ───────────────────────────────────
    const before3 = sent.length;
    await fetch(`http://127.0.0.1:${WORKER_PORT}/bot/${ADMIN_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': ADMIN_TOKEN },
      body: JSON.stringify({
        update_id: 3,
        message: { message_id: 3, text: `/pause ${portal?.id}`, chat: { id: 4242, type: 'private' }, from: { id: 4242 } },
      }),
    });
    await waitFor(() => sent.length > before3, 15_000, '/pause reply');
    const paused = await api('/portals.json');
    check('/pause persists', paused.body?.portals?.[0]?.paused === true, JSON.stringify(paused.body?.portals?.[0]?.pausedReason ?? ''));

    // ── 9. the cron entry point runs too (no queue binding → inline) ────────
    const beforeCron = sent.length;
    const cron = await fetch(`http://127.0.0.1:${WORKER_PORT}/__scheduled?cron=${encodeURIComponent('*/5 * * * *')}`);
    await sleep(1500);
    check('scheduled handler runs cleanly', cron.status === 200, `status ${cron.status}`);
    check('cron does not re-alert for a paused portal', sent.length === beforeCron, `${sent.length - beforeCron} extra message(s)`);

    dumpLogs();
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    dumpLogs();
  } finally {
    await cleanup();
  }

  console.log(`\nmessages sent: ${sent.length}`);
  for (const m of sent) console.log(`  → [${m.chat_id}] ${m.text.replace(/\n/g, ' ⏎ ').slice(0, 110)}`);

  if (failures.length === 0) {
    console.log('\n🎉 Cloudflare Worker end-to-end: all checks passed');
    process.exit(0);
  }
  console.log(`\n❌ ${failures.length} check(s) failed:`);
  for (const f of failures) console.log(`   • ${f}`);
  process.exit(1);
}

void main();
