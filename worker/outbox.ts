import { DurableObject } from 'cloudflare:workers';
import { sendToChat } from './telegram.js';
import type { Env } from './env.js';

/**
 * Durable outbox: an alert is written here *before* the registry marks the job
 * as seen. If Telegram is down, the alarm keeps retrying and nothing is lost
 * or double-posted (per-chat delivery is tracked, so a half-failed broadcast
 * only resends to the chats that missed it).
 */

const MAX_ATTEMPTS = 8;
const BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 1_800_000];

interface MessageRow {
  id: string;
  portal: string;
  kind: string;
  text: string;
  chats: string;
  delivered: string;
  attempts: number;
  next_at: number;
  created_at: number;
  last_error: string | null;
}

export class OutboxDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        portal TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        chats TEXT NOT NULL,
        delivered TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_error TEXT
      )`);
      this.sql.exec('CREATE INDEX IF NOT EXISTS messages_next_idx ON messages (next_at)');
      this.sql.exec(`CREATE TABLE IF NOT EXISTS delivered_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        chats INTEGER NOT NULL,
        at TEXT NOT NULL
      )`);
    });
  }

  enqueue(portal: string, messages: Array<{ kind: string; text: string }>, chats: string[]): number {
    if (chats.length === 0) return 0;
    const now = Date.now();
    for (const message of messages) {
      const id = crypto.randomUUID();
      this.sql.exec(
        `INSERT INTO messages (id, portal, kind, text, chats, delivered, attempts, next_at, created_at)
         VALUES (?, ?, ?, ?, ?, '{}', 0, ?, ?)`,
        id,
        portal,
        message.kind,
        message.text,
        JSON.stringify(chats),
        now,
        now,
      );
    }
    void this.ensureAlarm();
    return messages.length;
  }

  pending(): number {
    const row = this.sql.exec('SELECT COUNT(*) AS n FROM messages').one() as { n: number };
    return row.n;
  }

  list(limit = 20): Array<Pick<MessageRow, 'id' | 'portal' | 'kind' | 'attempts' | 'last_error'>> {
    return this.sql
      .exec('SELECT id, portal, kind, attempts, last_error FROM messages ORDER BY created_at LIMIT ?', limit)
      .toArray() as unknown as Array<Pick<MessageRow, 'id' | 'portal' | 'kind' | 'attempts' | 'last_error'>>;
  }

  stats(): { pending: number; sent: number; dropped: number } {
    const count = (sql: string): number => (this.sql.exec(sql).one() as { n: number }).n;
    return {
      pending: count('SELECT COUNT(*) AS n FROM messages'),
      sent: count('SELECT COUNT(*) AS n FROM delivered_log'),
      dropped: count("SELECT COUNT(*) AS n FROM delivered_log WHERE chats = 0"),
    };
  }

  async alarm(): Promise<void> {
    await this.drain();
  }

  /** Delivers everything that is due; safe to call from the cron tick too. */
  async drain(): Promise<{ sent: number; failed: number; pending: number }> {
    const now = Date.now();
    const due = this.sql
      .exec('SELECT * FROM messages WHERE next_at <= ? ORDER BY created_at LIMIT 15', now)
      .toArray() as unknown as MessageRow[];

    let sent = 0;
    let failed = 0;

    for (const message of due) {
      const chats = safeJson<string[]>(message.chats, []);
      const delivered = safeJson<Record<string, boolean>>(message.delivered, {});
      const remaining = chats.filter((chat) => !delivered[chat]);

      for (const chat of remaining) {
        const outcome = await sendToChat(this.env, chat, message.text);
        if (outcome.ok) {
          delivered[chat] = true;
          sent++;
        } else {
          failed++;
          this.sql.exec('UPDATE messages SET last_error = ? WHERE id = ?', outcome.error ?? 'unknown', message.id);
        }
      }

      const stillMissing = chats.filter((chat) => !delivered[chat]);
      const attempts = message.attempts + 1;

      if (stillMissing.length === 0) {
        this.sql.exec('DELETE FROM messages WHERE id = ?', message.id);
        this.sql.exec(
          'INSERT INTO delivered_log (kind, chats, at) VALUES (?, ?, ?)',
          message.kind,
          chats.length,
          new Date().toISOString(),
        );
      } else if (attempts >= MAX_ATTEMPTS) {
        this.sql.exec('DELETE FROM messages WHERE id = ?', message.id);
        this.sql.exec('INSERT INTO delivered_log (kind, chats, at) VALUES (?, 0, ?)', message.kind, new Date().toISOString());
        console.warn(`[outbox] dropping ${message.id} after ${attempts} attempts (${message.last_error ?? 'no error'})`);
      } else {
        const backoff = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
        this.sql.exec('UPDATE messages SET delivered = ?, attempts = ?, next_at = ? WHERE id = ?', JSON.stringify(delivered), attempts, Date.now() + backoff, message.id);
      }
    }

    await this.ensureAlarm();
    return { sent, failed, pending: this.pending() };
  }

  private async ensureAlarm(): Promise<void> {
    const next = this.sql.exec('SELECT MIN(next_at) AS at FROM messages').toArray() as Array<{ at: number | null }>;
    const at = next[0]?.at;
    if (at === null || at === undefined) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const existing = await this.ctx.storage.getAlarm();
    const target = Math.max(Date.now() + 500, Number(at));
    if (existing === null || existing > target) await this.ctx.storage.setAlarm(target);
  }
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
