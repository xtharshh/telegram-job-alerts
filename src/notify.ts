import { settings } from './config.js';
import { log } from './log.js';
import { humanAgo } from './normalize.js';
import type { Job, Portal } from './types.js';

const API_BASE = 'https://api.telegram.org';
const MAX_MESSAGE = 3800; // Telegram's hard limit is 4096; leave room for the header.
const MIN_GAP_MS = 1100; // Telegram allows ~1 message/second per chat.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function oneLine(s: string, max = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** One compact block per job — scannable on a phone, no walls of text. */
export function jobBlock(job: Job): string {
  const lines: string[] = [];
  lines.push(`<b><a href="${escapeHtml(job.url)}">${escapeHtml(oneLine(job.title, 110))}</a></b>`);

  const meta: string[] = [];
  if (job.location) meta.push(`📍 ${escapeHtml(oneLine(job.location, 60))}`);
  else if (job.remote) meta.push('📍 Remote');
  if (job.department) meta.push(`🧩 ${escapeHtml(oneLine(job.department, 40))}`);
  if (job.employmentType) meta.push(`⏱ ${escapeHtml(oneLine(job.employmentType, 30))}`);
  if (job.salary) meta.push(`💰 ${escapeHtml(oneLine(job.salary, 40))}`);
  if (job.postedAt) {
    const ago = humanAgo(job.postedAt);
    if (ago) meta.push(`🕒 ${ago}`);
  }
  if (meta.length > 0) lines.push(meta.join(' · '));

  return lines.join('\n');
}

/** Sorts newest-first when dates exist, then packs jobs into Telegram-sized messages. */
export function formatJobsMessage(portal: Portal, jobs: Job[], totalNew: number, maxJobs: number): string[] {
  const sorted = [...jobs].sort((a, b) => {
    const ta = a.postedAt ? Date.parse(a.postedAt) : 0;
    const tb = b.postedAt ? Date.parse(b.postedAt) : 0;
    return tb - ta;
  });

  const shown = sorted.slice(0, maxJobs);
  const hidden = totalNew - shown.length;

  const company = portal.name ?? 'New jobs';
  const header =
    `<b>🆕 ${totalNew} new job${totalNew === 1 ? '' : 's'} · ${escapeHtml(company)}</b>`;

  const footerParts = [new Date().toISOString().slice(11, 16) + ' UTC'];
  if (portal.resolved?.adapter) footerParts.unshift(portal.resolved.adapter);
  const footer = `<i>${escapeHtml(footerParts.join(' · '))}</i>`;

  const messages: string[] = [];
  let current = header;

  for (const job of shown) {
    const block = `\n\n${jobBlock(job)}`;
    if (current.length + block.length > MAX_MESSAGE && current !== header) {
      messages.push(current);
      current = header;
    }
    current += block;
  }

  if (hidden > 0) current += `\n\n<i>+${hidden} more on the portal</i>`;
  current += `\n\n${footer}`;
  messages.push(current);

  return messages;
}

export function formatBaselineMessage(portal: Portal, count: number): string {
  const label = escapeHtml(portal.name ?? portal.id);
  const via = portal.resolved?.adapter ? ` via <code>${escapeHtml(portal.resolved.adapter)}</code>` : '';
  return [
    `👀 <b>Now watching ${label}</b>${via}`,
    `${count} job${count === 1 ? '' : 's'} found right now — those are already live, so I won't spam you with them.`,
    `From here on, only <b>new</b> postings get sent.`,
  ].join('\n');
}

export function formatFailureMessage(portal: Portal, error: string): string {
  return [
    `⚠️ <b>${escapeHtml(portal.name ?? portal.id)}</b> failed to scrape.`,
    `<code>${escapeHtml(oneLine(error, 300))}</code>`,
    `I'll keep retrying with backoff. If it stays broken, the site probably changed its layout.`,
  ].join('\n');
}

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

export function stripTags(html: string): string {
  return html
    .replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, '$2 ($1)')
    .replace(/<\/?(b|i|u|s|code|pre)( [^>]*)?>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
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
