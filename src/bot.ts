import { addPortal, loadPortals, settings, updatePortal } from './config.js';
import { probe, portalFromProbe } from './probe.js';
import { escapeHtml, reply } from './notify.js';
import { latest } from './recent.js';
import type { Scheduler } from './scheduler.js';
import type { SeenStore } from './store.js';

interface Update {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat: { id: number; type: string };
    from?: { id: number; username?: string; first_name?: string };
  };
}

const API = 'https://api.telegram.org';
let offset = 0;
let running = false;

export interface BotDeps {
  scheduler: Scheduler;
  store: SeenStore;
}

/**
 * Long-polling control bot. It writes to the same portals.json that the
 * worker reads, so `/add <url>` and editing the file by hand are equivalent.
 */
export async function startBot(deps: BotDeps): Promise<void> {
  const cfg = settings();
  if (!cfg.botToken) {
    console.log('[bot] no TELEGRAM_BOT_TOKEN — bot disabled');
    return;
  }
  if (cfg.adminIds.length === 0) {
    console.warn('[bot] ADMIN_USER_IDS is empty: anyone who can message this bot can add portals.');
  }

  running = true;
  console.log('[bot] listening for commands');
  void loop(deps);
}

export function stopBot(): void {
  running = false;
}

async function loop(deps: BotDeps): Promise<void> {
  while (running) {
    try {
      const updates = await getUpdates(30);
      for (const u of updates) {
        offset = Math.max(offset, u.update_id + 1);
        try {
          await handle(u, deps);
        } catch (err) {
          console.error('[bot] handler error', err);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/aborted|timeout/i.test(msg)) console.warn(`[bot] poll failed: ${msg}`);
      await sleep(3000);
    }
  }
}

async function getUpdates(timeout: number): Promise<Update[]> {
  const token = settings().botToken as string;
  const url = `${API}/bot${token}/getUpdates?timeout=${timeout}&offset=${offset}&allowed_updates=%5B%22message%22%5D`;
  const res = await fetch(url, { signal: AbortSignal.timeout((timeout + 15) * 1000) });
  const data = (await res.json()) as { ok?: boolean; result?: Update[]; description?: string };
  if (!data.ok) throw new Error(data.description ?? 'getUpdates failed');
  return data.result ?? [];
}

async function handle(update: Update, deps: BotDeps): Promise<void> {
  const msg = update.message;
  if (!msg?.text) return;

  const chatId = msg.chat.id;
  const userId = String(msg.from?.id ?? chatId);
  const text = msg.text.trim();
  if (!text.startsWith('/')) return;

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = (rawCmd ?? '').replace(/@\w+$/, '').toLowerCase();
  const cfg = settings();
  const isAdmin = cfg.adminIds.length === 0 || cfg.adminIds.includes(userId);

  const denied = async () => {
    await reply(chatId, '⛔ You are not an admin for this bot. Ask the owner to add your Telegram id.');
  };

  switch (cmd) {
    case '/start':
    case '/help':
      await reply(chatId, helpText(isAdmin));
      return;

    case '/add': {
      if (!isAdmin) return denied();
      const url = args[0];
      if (!url) {
        await reply(chatId, 'Usage: <code>/add https://company.com/careers</code>');
        return;
      }
      await reply(chatId, `🔎 Probing <code>${escapeHtml(url)}</code>… this can take ~20s.`);
      const result = await probe(url);
      if (!result.resolved) {
        await reply(
          chatId,
          [
            '❌ <b>Could not map that page.</b>',
            escapeHtml(result.reason ?? 'unknown reason'),
            '',
            '<b>What I tried:</b>',
            ...result.attempts.map(
              (a) => `• <code>${a.adapter}</code> — ${a.ok ? `${a.jobs} jobs` : escapeHtml(a.error ?? 'failed')}`,
            ),
          ].join('\n'),
        );
        return;
      }

      const portal = portalFromProbe(url, result);
      const { added, portal: saved } = await addPortal(portal);
      deps.scheduler.replacePortals(await loadPortals());

      if (!added) {
        await reply(chatId, `ℹ️ Already watching <b>${escapeHtml(saved.name ?? saved.id)}</b> (<code>${saved.id}</code>).`);
        return;
      }

      const sample = result.jobs.slice(0, 5).map((j) => `• ${escapeHtml(j.title)}`).join('\n');
      await reply(
        chatId,
        [
          `✅ <b>Now watching ${escapeHtml(saved.name ?? saved.id)}</b>`,
          `Adapter: <code>${saved.resolved?.adapter}</code> · ${result.jobs.length} jobs found`,
          '',
          sample,
          '',
          `<i>id:</i> <code>${saved.id}</code> — baseline runs on the next poll, new postings after that.`,
        ].join('\n'),
      );
      return;
    }

    case '/portals':
    case '/list': {
      const portals = await loadPortals();
      if (portals.length === 0) {
        await reply(chatId, 'No portals yet. Add one with <code>/add &lt;url&gt;</code>.');
        return;
      }
      const lines = portals.map((p) => {
        const s = deps.store.portalState(p.id);
        const state = p.pausedReason ? '⏸' : s.failures > 0 ? '⚠️' : '✅';
        const last = s.lastRunAt ? new Date(s.lastRunAt).toISOString().slice(11, 16) + 'Z' : 'never';
        return `${state} <code>${p.id}</code> — ${escapeHtml(p.name ?? '')} · ${s.lastCount ?? 0} jobs · last ${last} · +${s.totalNew ?? 0} new`;
      });
      await reply(chatId, `<b>${portals.length} portal(s)</b>\n${lines.join('\n')}`);
      return;
    }

    case '/check': {
      if (!isAdmin) return denied();
      const id = args[0];
      if (!id) {
        await reply(chatId, 'Usage: <code>/check &lt;portal-id&gt;</code>');
        return;
      }
      await reply(chatId, `⏳ Checking <code>${escapeHtml(id)}</code>…`);
      const outcome = await deps.scheduler.runNow(id);
      if (!outcome) {
        await reply(chatId, 'No portal with that id. See /portals.');
        return;
      }
      await reply(
        chatId,
        outcome.error
          ? `❌ <b>${escapeHtml(id)}</b> failed: <code>${escapeHtml(outcome.error)}</code>`
          : `✅ <b>${escapeHtml(id)}</b> — ${outcome.found} jobs, ${outcome.newCount} new, ${outcome.ms}ms`,
      );
      return;
    }

    case '/pause':
    case '/resume': {
      if (!isAdmin) return denied();
      const id = args[0];
      if (!id) {
        await reply(chatId, `Usage: <code>${cmd} &lt;portal-id&gt;</code>`);
        return;
      }
      const paused = cmd === '/pause';
      const updated = await updatePortal(id, paused ? { pausedReason: 'paused by admin' } : { pausedReason: undefined });
      if (!updated) {
        await reply(chatId, 'No portal with that id. See /portals.');
        return;
      }
      deps.scheduler.replacePortals(await loadPortals());
      await reply(chatId, `${paused ? '⏸ Paused' : '▶️ Resumed'} <code>${escapeHtml(id)}</code>`);
      return;
    }

    case '/latest': {
      const items = latest(Number(args[0] ?? 10) || 10);
      if (items.length === 0) {
        await reply(chatId, 'Nothing alerted yet in this process lifetime.');
        return;
      }
      const lines = items.map(
        (r) => `• <a href="${escapeHtml(r.job.url)}">${escapeHtml(r.job.title)}</a> — ${escapeHtml(r.portalName)}`,
      );
      await reply(chatId, `<b>Last ${items.length} alerts</b>\n${lines.join('\n')}`);
      return;
    }

    case '/stats': {
      const portals = await loadPortals();
      const resolved = portals.filter((p) => p.resolved).length;
      await reply(
        chatId,
        [
          '<b>Stats</b>',
          `portals: ${portals.length} (${resolved} mapped, ${portals.filter((p) => p.pausedReason).length} paused)`,
          `jobs remembered: ${deps.store.size}`,
          `poll interval: ${settings().pollIntervalSec}s`,
          `mode: ${settings().dryRun ? 'DRY RUN' : 'live'}`,
        ].join('\n'),
      );
      return;
    }

    default:
      await reply(chatId, 'Unknown command. Try /help.');
  }
}

function helpText(isAdmin: boolean): string {
  const admin = [
    '<b>Admin</b>',
    '/add &lt;url&gt; — map a new careers page and start watching it',
    '/check &lt;id&gt; — scrape one portal right now',
    '/pause &lt;id&gt; · /resume &lt;id&gt;',
  ].join('\n');

  return [
    '<b>Job alerts</b>',
    '/portals — what is being watched',
    '/latest [n] — the last alerts sent',
    '/stats',
    '',
    ...(isAdmin ? [admin, ''] : []),
    '<i>New postings are posted here automatically. No signup needed.</i>',
  ].join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
