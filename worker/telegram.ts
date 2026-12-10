import { stripTags } from '../src/format.js';
import { telegramBase, type Env } from './env.js';

export interface ChatOutcome {
  ok: boolean;
  error?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One sendMessage call. Retries once as plain text when Telegram rejects the
 * HTML (a scraped title with an unbalanced tag is the usual cause).
 */
export async function sendToChat(env: Env, chat: string, text: string, attempt = 0): Promise<ChatOutcome> {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };

  try {
    const res = await fetch(`${telegramBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chat,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      parameters?: { retry_after?: number };
    };

    if (res.ok && data.ok) return { ok: true };

    const retryAfter = data.parameters?.retry_after;
    if (res.status === 429 && retryAfter && attempt < 2) {
      await sleep(Math.min(retryAfter, 30) * 1000);
      return sendToChat(env, chat, text, attempt + 1);
    }
    if (res.status === 400 && attempt === 0) {
      return sendToChat(env, chat, stripTags(text), attempt + 1);
    }
    return { ok: false, error: `${res.status} ${data.description ?? 'unknown error'}` };
  } catch (err) {
    if (attempt < 2) {
      await sleep(1500 * (attempt + 1));
      return sendToChat(env, chat, text, attempt + 1);
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Sends one message to several chats, reporting per chat so retries are exact. */
export async function sendToChats(env: Env, chats: string[], text: string): Promise<Record<string, ChatOutcome>> {
  const out: Record<string, ChatOutcome> = {};
  for (const chat of chats) {
    out[chat] = await sendToChat(env, chat, text);
    await sleep(1100); // Telegram allows ~1 message/second per chat
  }
  return out;
}

/** Direct reply for bot commands (never queued). */
export async function reply(env: Env, chatId: number | string, text: string): Promise<void> {
  await sendToChat(env, String(chatId), text.slice(0, 4000));
}

export async function setWebhook(env: Env, workerUrl: string): Promise<unknown> {
  const res = await fetch(`${telegramBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `${workerUrl.replace(/\/+$/, '')}/bot/${env.WEBHOOK_SECRET}`,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ['message'],
      drop_pending_updates: true,
    }),
  });
  return res.json();
}
