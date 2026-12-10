import { escapeHtml } from '../src/format.js';
import { guessCompanyFromUrl } from '../src/normalize.js';
import { probe } from '../src/probe.js';
import type { Portal } from '../src/types.js';
import { settings, type Env } from './env.js';
import { portalFromRow, registryStub, runPortal } from './pipeline.js';
import { slugFor } from './registry.js';
import { reply } from './telegram.js';

interface Update {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat: { id: number; type: string };
    from?: { id: number; username?: string; first_name?: string };
  };
}

function helpText(isAdmin: boolean): string {
  const lines = [
    '<b>Job alert bot</b>',
    '',
    '/add &lt;url&gt; — watch a careers page',
    '/list — what you are watching',
    '/latest — the last alerts',
    '/stats — counters',
  ];
  if (isAdmin) lines.push('/check &lt;id&gt; · /pause &lt;id&gt; · /resume &lt;id&gt;');
  if (!isAdmin) lines.push('', '<i>Read-only: you are not in ADMIN_USER_IDS.</i>');
  return lines.join('\n');
}

/** Telegram webhook entry point. Must answer 200 fast, so errors are caught. */
export async function handleUpdate(env: Env, update: Update): Promise<void> {
  const msg = update.message;
  if (!msg?.text) return;

  const chatId = msg.chat.id;
  const userId = String(msg.from?.id ?? chatId);
  const text = msg.text.trim();
  if (!text.startsWith('/')) return;

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = (rawCmd ?? '').replace(/@\w+$/, '').toLowerCase();
  const cfg = settings(env);
  const isAdmin = cfg.admins.length === 0 || cfg.admins.includes(userId);
  const registry = registryStub(env);

  const denied = () => reply(env, chatId, '⛔ You are not an admin for this bot. Ask the owner to add your Telegram id.');

  switch (cmd) {
    case '/start':
    case '/help':
      return reply(env, chatId, helpText(isAdmin));

    case '/add': {
      if (!isAdmin) return denied();
      const url = args[0];
      if (!url) return reply(env, chatId, 'Usage: <code>/add https://company.com/careers</code>');

      await reply(env, chatId, `🔎 Probing <code>${escapeHtml(url)}</code>… this can take ~20s.`);
      const result = await probe(url);
      if (!result.resolved) {
        return reply(
          env,
          chatId,
          [
            '❌ <b>Could not map that page.</b>',
            escapeHtml(result.reason ?? 'unknown reason'),
            '',
            '<b>What I tried:</b>',
            ...result.attempts.map((a) => `• <code>${a.adapter}</code> — ${a.ok ? `${a.jobs} jobs` : escapeHtml(a.error ?? 'failed')}`),
          ].join('\n'),
        );
      }

      const id = slugFor(url);
      const exists = await registry.get(id);
      const portal: Portal = {
        id,
        url,
        name: guessCompanyFromUrl(url, result.resolved.token) ?? id,
        enabled: true,
        resolved: result.resolved,
      };

      await registry.upsert({
        id,
        url,
        name: portal.name ?? '',
        adapter: result.resolved.adapter,
        config: JSON.stringify(result.resolved),
        nextRunAt: Date.now(),
      });

      if (exists) {
        return reply(env, chatId, `ℹ️ Already watching <b>${escapeHtml(portal.name ?? id)}</b> (<code>${id}</code>) — re-mapped.`);
      }

      const sample = result.jobs.slice(0, 5).map((j) => `• ${escapeHtml(j.title)}`).join('\n');
      return reply(
        env,
        chatId,
        [
          `✅ <b>Now watching ${escapeHtml(portal.name ?? id)}</b>`,
          `Adapter: <code>${result.resolved.adapter}</code> · ${result.jobs.length} jobs found`,
          '',
          sample,
          '',
          `<i>id:</i> <code>${id}</code> — baseline runs on the next poll, new postings after that.`,
        ].join('\n'),
      );
    }

    case '/portals':
    case '/list': {
      const rows = await registry.list();
      if (rows.length === 0) return reply(env, chatId, 'No portals yet. Add one with <code>/add &lt;url&gt;</code>.');
      const lines = rows.map((row) => {
        const state = row.paused_reason ? '⏸' : row.failures > 0 ? '⚠️' : '✅';
        const last = row.last_run_at ? `${row.last_run_at.slice(11, 16)}Z` : 'never';
        return `${state} <code>${row.id}</code> — ${escapeHtml(row.name)} · ${row.last_count} jobs · last ${last} · +${row.total_new} new`;
      });
      return reply(env, chatId, `<b>${rows.length} portal(s)</b>\n${lines.join('\n')}`);
    }

    case '/check': {
      if (!isAdmin) return denied();
      const id = args[0];
      if (!id) return reply(env, chatId, 'Usage: <code>/check &lt;portal-id&gt;</code>');
      const row = await registry.get(id);
      if (!row) return reply(env, chatId, 'No portal with that id. See /list.');

      await reply(env, chatId, `⏳ Checking <code>${escapeHtml(id)}</code>…`);
      const outcome = await runPortal(env, row);
      return reply(
        env,
        chatId,
        outcome.error
          ? `❌ <b>${escapeHtml(id)}</b> failed: <code>${escapeHtml(outcome.error)}</code>`
          : `✅ <b>${escapeHtml(id)}</b> — ${outcome.found} jobs, ${outcome.newCount} new, ${outcome.ms}ms`,
      );
    }

    case '/pause':
    case '/resume': {
      if (!isAdmin) return denied();
      const id = args[0];
      if (!id) return reply(env, chatId, `Usage: <code>${cmd} &lt;portal-id&gt;</code>`);
      const paused = cmd === '/pause';
      const ok = await registry.patch(id, { pausedReason: paused ? 'paused by admin' : null, failures: 0, nextRunAt: Date.now() });
      if (!ok) return reply(env, chatId, 'No portal with that id. See /list.');
      return reply(env, chatId, `${paused ? '⏸ Paused' : '▶️ Resumed'} <code>${escapeHtml(id)}</code>`);
    }

    case '/latest': {
      const items = await registry.recent(Number(args[0] ?? 10) || 10);
      if (items.length === 0) return reply(env, chatId, 'Nothing alerted yet.');
      const lines = items.map((r) => `• <a href="${escapeHtml(r.url)}">${escapeHtml(r.title)}</a> — <code>${escapeHtml(r.portal)}</code>`);
      return reply(env, chatId, `<b>Last ${items.length} alerts</b>\n${lines.join('\n')}`);
    }

    case '/stats': {
      const stats = await registry.stats();
      const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));
      const queue = await outbox.stats();
      return reply(
        env,
        chatId,
        [
          '<b>Stats</b>',
          `portals: ${stats.portals} (${stats.paused} paused, ${stats.failing} failing)`,
          `jobs remembered: ${stats.seen}`,
          `outbox: ${queue.pending} pending · ${queue.sent} sent`,
          `poll interval: ${cfg.pollIntervalSec}s`,
          `cron: ${(env as unknown as { __cron?: string }).__cron ?? 'every 10 min'}`,
        ].join('\n'),
      );
    }

    case '/test': {
      return reply(env, chatId, `✅ Bot is reachable.\n${new Date().toISOString()}`);
    }

    default:
      return reply(env, chatId, `Unknown command <code>${escapeHtml(cmd)}</code>. Try /help.`);
  }
}

export { portalFromRow };
