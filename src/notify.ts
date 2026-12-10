import { settings } from './config.js';
import { log } from './log.js';
import {
  MAX_MESSAGE,
  escapeHtml,
  formatBaselineMessage,
  formatFailureMessage,
  formatJobsMessage,
  jobBlock,
  stripTags,
} from './format.js';
import type { Job, Portal } from './types.js';

// Rendering lives in format.ts so the Cloudflare Worker can share it without
// pulling in Node-only config. Re-exported here so existing imports keep working.
export { escapeHtml, formatBaselineMessage, formatFailureMessage, formatJobsMessage, jobBlock, stripTags, MAX_MESSAGE };
export type { Job, Portal };

const API_BASE = process.env.TELEGRAM_API_BASE?.replace(/\/$/, '') || 'https://api.telegram.org';

/** Telegram allows ~1 message/second per chat. */
const MIN_GAP_MS = 1100;

export interface SendResult {
  sent: number;
  failed: number;
  errors: string[];
}

export interface ChatOutcome {
  ok: boolean;
  error?: string;
}

const lastSend = new Map<string, number>();

/**
 * Sends messages to specific chats and reports per chat, so the outbox can
 * retry exactly the chats that failed instead of duplicating to the ones that
 * worked.
 */
export async function sendTelegramTo(chats: string[], messages: string[]): Promise<Record<string, ChatOutcome>> {
  const cfg = settings();
  const outcomes: Record<string, ChatOutcome> = {};

  if (cfg.dryRun) {
    for (const m of messages) {
      console.log('\n────── DRY RUN (not sent) ──────');
      console.log(stripTags(m));
      console.log('───────────────────────────────\n');
    }
    for (const chat of chats) outcomes[chat] = { ok: true };
    return outcomes;
  }

  if (!cfg.botToken) {
    for (const chat of chats) outcomes[chat] = { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
    return outcomes;
  }

  for (const chatId of chats) {
    let failure: ChatOutcome = { ok: true };
    for (const text of messages) {
      const prev = lastSend.get(chatId) ?? 0;
      const wait = prev + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);

      const outcome = await sendOne(cfg.botToken, chatId, text);
      lastSend.set(chatId, Date.now());
      if (!outcome.ok) {
        failure = outcome;
        log.warn('telegram send failed', { chat: chatId, err: outcome.error });
        break;
      }
    }
    outcomes[chatId] = failure;
  }

  return outcomes;
}

/** Broadcast to every configured chat. Used by the CLI and tests. */
export async function sendTelegram(messages: string[]): Promise<SendResult> {
  const cfg = settings();
  const outcomes = await sendTelegramTo(cfg.chatIds, messages);
  const result: SendResult = { sent: 0, failed: 0, errors: [] };
  for (const [chat, outcome] of Object.entries(outcomes)) {
    if (outcome.ok) result.sent++;
    else {
      result.failed++;
      result.errors.push(`${chat}: ${outcome.error ?? 'unknown'}`);
    }
  }
  return result;
}

async function sendOne(
  token: string,
  chatId: string,
  text: string,
  attempt = 0,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(15000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      parameters?: { retry_after?: number };
    };

    if (res.ok && data.ok) return { ok: true };

    const retryAfter = data.parameters?.retry_after;
    if (res.status === 429 && retryAfter && attempt < 2) {
      await sleep((retryAfter + 1) * 1000);
      return sendOne(token, chatId, text, attempt + 1);
    }
    // A parse error usually means an unbalanced tag in a scraped title.
    if (res.status === 400 && attempt === 0) {
      return sendOne(token, chatId, stripTags(text), attempt + 1);
    }
    return { ok: false, error: `${res.status} ${data.description ?? 'unknown error'}` };
  } catch (err) {
    if (attempt < 2) {
      await sleep(1500 * (attempt + 1));
      return sendOne(token, chatId, text, attempt + 1);
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendTest(): Promise<SendResult> {
  return sendTelegram([
    `✅ <b>Job alerts are wired up.</b>\n${new Date().toISOString()}\nIf you can read this, delivery works.`,
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Direct reply used by the bot (not a broadcast). */
export async function reply(chatId: string | number, text: string): Promise<boolean> {
  const cfg = settings();
  if (cfg.dryRun || !cfg.botToken) {
    console.log(`\n── bot reply (dry run) ──\n${stripTags(text)}\n`);
    return true;
  }
  const chunks = chunk(text, MAX_MESSAGE);
  for (const chunkText of chunks) {
    const res = await sendOne(cfg.botToken, String(chatId), chunkText);
    if (!res.ok) {
      log.warn('telegram reply failed', { chat: chatId, err: res.error });
      return false;
    }
    await sleep(120);
  }
  return true;
}

function chunk(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const cut = rest.lastIndexOf('\n', size);
    const at = cut > size * 0.5 ? cut : size;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}
