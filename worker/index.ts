/**
 * Cloudflare Workers entry point.
 *
 *   Cron Trigger ─→ find due portals ─→ (Queue) ─→ scrape one portal
 *                                                    │
 *                                      Registry DO ←─┤ dedupe + run bookkeeping
 *                                      Outbox DO   ←─┘ queue the alert, retry via alarm
 *   Telegram webhook ─→ control bot (same commands as the Node worker)
 *
 * There is no file system, no lock file and no long-running loop: the platform
 * owns the clock, the Durable Objects own the state.
 */
import { VERSION } from '../src/version.js';
import { handleUpdate } from './bot.js';
import { settings, type Env } from './env.js';
import { runPortal, registryStub } from './pipeline.js';
import { RegistryDO, type PortalRow } from './registry.js';
import { OutboxDO } from './outbox.js';
import { renderStatus } from './status.js';
import { reply, setWebhook } from './telegram.js';

export { RegistryDO, OutboxDO };

const started = Date.now();
const DUE_LIMIT = 25;
const INLINE_CONCURRENCY = 3;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

    // ── Telegram webhook ────────────────────────────────────────────────────
    if (path.startsWith('/bot/')) {
      const secret = path.slice('/bot/'.length);
      const header = request.headers.get('x-telegram-bot-api-secret-token');
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET || (header && header !== env.WEBHOOK_SECRET)) {
        return json({ ok: false, error: 'forbidden' }, 403);
      }
      if (request.method !== 'POST') return json({ ok: false }, 405);

      const update = (await request.json().catch(() => null)) as Parameters<typeof handleUpdate>[1] | null;
      if (update) {
        try {
          await handleUpdate(env, update);
        } catch (err) {
          console.error('bot handler failed', err);
        }
      }
      // Telegram retries anything that is not a fast 200.
      return json({ ok: true });
    }

    // ── ops ─────────────────────────────────────────────────────────────────
    if (path === '/health') return json({ ok: true, version: VERSION, uptime: secondsUptime() });

    if (path === '/ready') {
      const problems: string[] = [];
      if (!env.TELEGRAM_BOT_TOKEN) problems.push('TELEGRAM_BOT_TOKEN');
      if (!settings(env).chats.length) problems.push('TELEGRAM_CHAT_ID');
      if (!env.WEBHOOK_SECRET) problems.push('WEBHOOK_SECRET');
      const registry = registryStub(env);
      await registry.list(); // throws if the Durable Object is unreachable
      return problems.length ? json({ ok: false, problems }, 503) : json({ ok: true, version: VERSION });
    }

    if (path === '/metrics') {
      const registry = registryStub(env);
      const stats = await registry.stats();
      const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));
      const queue = await outbox.stats();
      const c = (name: string): number => stats.counters.find((x) => x.name === name)?.value ?? 0;
      const lines = [
        '# HELP jobalerts_build_info Build metadata.',
        '# TYPE jobalerts_build_info gauge',
        `jobalerts_build_info{version="${VERSION}",runtime="workers"} 1`,
        '# TYPE jobalerts_portals gauge',
        `jobalerts_portals ${stats.portals}`,
        '# TYPE jobalerts_portals_paused gauge',
        `jobalerts_portals_paused ${stats.paused}`,
        '# TYPE jobalerts_seen_entries gauge',
        `jobalerts_seen_entries ${stats.seen}`,
        '# TYPE jobalerts_outbox_pending gauge',
        `jobalerts_outbox_pending ${queue.pending}`,
        '# TYPE jobalerts_outbox_sent_total counter',
        `jobalerts_outbox_sent_total ${queue.sent}`,
        '# TYPE jobalerts_outbox_dropped_total counter',
        `jobalerts_outbox_dropped_total ${queue.dropped}`,
        '# TYPE jobalerts_alerts_total counter',
        `jobalerts_alerts_total ${c('alerts')}`,
        '# TYPE jobalerts_polls_total counter',
        `jobalerts_polls_total{result="ok"} ${c('polls_ok')}`,
        `jobalerts_polls_total{result="error"} ${c('polls_error')}`,
        `jobalerts_polls_total{result="not_modified"} ${c('polls_not_modified')}`,
        '# TYPE jobalerts_uptime_seconds gauge',
        `jobalerts_uptime_seconds ${secondsUptime()}`,
        '',
      ];
      return new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain; version=0.0.4' } });
    }

    // Manual trigger, e.g. right after deploy instead of waiting for cron.
    if (path === '/run' && request.method === 'POST') {
      if (request.headers.get('x-admin-token') !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
      const result = await pollDue(env, { force: url.searchParams.get('force') === '1' });
      // Deliver synchronously so a manual run (and the e2e test) sees the
      // alert before the response comes back; the alarm is the retry path.
      await drainOutbox(env);
      return json({ ok: true, ...result });
    }

    if (path === '/portals.json') {
      const rows = await registryStub(env).list();
      return json({
        version: VERSION,
        portals: rows.map((r) => ({
          id: r.id,
          url: r.url,
          name: r.name,
          adapter: r.adapter,
          paused: Boolean(r.paused_reason),
          pausedReason: r.paused_reason,
          failures: r.failures,
          jobs: r.last_count,
          totalNew: r.total_new,
          lastRunAt: r.last_run_at,
        })),
      });
    }

    // ── setup helper: register the webhook once the secret is in place ───────
    if (path === '/setup' && request.method === 'POST') {
      if (request.headers.get('x-admin-token') !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
      if (!env.TELEGRAM_BOT_TOKEN) return json({ ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' }, 400);
      const me = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`).then((r) => r.json());
      if (!env.WEBHOOK_SECRET) return json({ ok: false, error: 'WEBHOOK_SECRET is not set' }, 400);
      const hook = await setWebhook(env, url.origin);
      return json({ ok: true, me, hook, webhook: `${url.origin}/bot/<secret>` });
    }

    if (path === '/test') {
      if (request.headers.get('x-admin-token') !== env.WEBHOOK_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
      const chats = settings(env).chats;
      if (chats.length === 0) return json({ ok: false, error: 'TELEGRAM_CHAT_ID is not set' }, 400);
      for (const chat of chats) await reply(env, chat, `✅ ${VERSION} on Cloudflare Workers is reachable.`);
      return json({ ok: true, chats });
    }

    if (path === '/') {
      const registry = registryStub(env);
      const stats = await registry.stats();
      const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));
      const html = renderStatus({
        portals: await registry.list(),
        stats,
        outbox: await outbox.stats(),
        recent: await registry.recent(10),
        pollIntervalSec: settings(env).pollIntervalSec,
        uptimeSec: secondsUptime(),
      });
      return new Response(html, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const work = pollDue(env, {});
    ctx.waitUntil(
      work
        .then(() => drainOutbox(env))
        .catch((err) => console.error('cron failed', err)),
    );
  },

  async queue(batch: MessageBatch<{ portalId: string }>, env: Env): Promise<void> {
    const registry = registryStub(env);
    for (const message of batch.messages) {
      const row = await registry.get(message.body.portalId);
      if (!row) {
        message.ack();
        continue;
      }
      try {
        const outcome = await runPortal(env, row);
        if (outcome.error) message.retry({ delaySeconds: 120 });
        else message.ack();
      } catch (err) {
        console.error('queue scrape failed', message.body.portalId, err);
        message.retry({ delaySeconds: 120 });
      }
    }
    await drainOutbox(env);
  },
} satisfies ExportedHandler<Env, { portalId: string }>;

/** Seeds the registry, then dispatches every portal that is due right now. */
async function pollDue(env: Env, opts: { force?: boolean }): Promise<{ due: number; ran: number; queued: number }> {
  const registry = registryStub(env);
  const cfg = settings(env);
  await registry.ensureSeeded(cfg.seedPortals);

  const rows = opts.force
    ? (await registry.list()).filter((r) => !r.paused_reason)
    : await registry.due(Date.now(), DUE_LIMIT);
  if (rows.length === 0) return { due: 0, ran: 0, queued: 0 };

  // Lease the rows so a slow run cannot be picked up twice by the next tick.
  for (const row of rows) {
    await registry.patch(row.id, { nextRunAt: Date.now() + 60_000 });
  }

  if (env.SCRAPE_QUEUE) {
    await Promise.all(rows.map((row) => env.SCRAPE_QUEUE!.send({ portalId: row.id })));
    return { due: rows.length, ran: 0, queued: rows.length };
  }

  let ran = 0;
  await pool(rows, INLINE_CONCURRENCY, async (row) => {
    try {
      await runPortal(env, row);
      ran++;
    } catch (err) {
      console.error('scrape failed', row.id, err);
    }
  });
  return { due: rows.length, ran, queued: 0 };
}

async function drainOutbox(env: Env): Promise<void> {
  try {
    const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));
    await outbox.drain();
  } catch (err) {
    console.error('outbox drain failed', err);
  }
}

/** Runs `fn` over `items` with at most `limit` in flight (Workers caps at 6 sockets). */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function secondsUptime(): number {
  return Math.round((Date.now() - started) / 1000);
}

export type { PortalRow };
