import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { log } from './log.js';

export type MessageKind = 'jobs' | 'baseline' | 'failure' | 'system';

export interface OutboxItem {
  id: string;
  portalId: string;
  kind: MessageKind;
  /** Rendered HTML, ready to send. */
  text: string;
  /** Every chat that must receive it. */
  chats: string[];
  /** Chats already delivered. */
  delivered: string[];
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
}

interface OutboxFile {
  version: 1;
  items: OutboxItem[];
}

const MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;
const KEEP_DELIVERED_REASON = 'max attempts reached';

export interface EnqueueInput {
  portalId: string;
  kind: MessageKind;
  texts: string[];
  chats: string[];
}

/**
 * Alerts are queued here *before* the job is considered handled, so a Telegram
 * outage cannot silently swallow a posting. Anything undelivered survives a
 * restart because it is written to disk.
 */
export class Outbox {
  private items: OutboxItem[] = [];
  private dirty = false;

  constructor(
    private readonly file = process.env.OUTBOX_FILE ?? join(process.cwd(), 'data', 'outbox.json'),
    private readonly maxItems = Number(process.env.OUTBOX_MAX_ITEMS ?? 500),
  ) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<OutboxFile>;
      this.items = (parsed.items ?? []).filter(
        (i): i is OutboxItem => Boolean(i && typeof i.text === 'string' && Array.isArray(i.chats)),
      );
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'ENOENT') {
        log.warn('could not read outbox', { file: this.file, err: e.message });
      }
    }
  }

  /** One alert batch can be several Telegram messages; they are kept in order. */
  enqueue(input: EnqueueInput): OutboxItem[] {
    const now = Date.now();
    const created: OutboxItem[] = input.texts.map((text) => ({
      id: randomUUID(),
      portalId: input.portalId,
      kind: input.kind,
      text,
      chats: [...input.chats],
      delivered: [],
      createdAt: new Date(now).toISOString(),
      attempts: 0,
      nextAttemptAt: now,
    }));

    this.items.push(...created);
    this.trim();
    this.dirty = true;
    return created;
  }

  due(now = Date.now(), limit = 20): OutboxItem[] {
    return this.items
      .filter((i) => i.nextAttemptAt <= now && pendingChats(i).length > 0)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
  }

  markDelivered(id: string, chats: string[]): void {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    for (const chat of chats) {
      if (!item.delivered.includes(chat)) item.delivered.push(chat);
    }
    if (pendingChats(item).length === 0) this.remove(id);
    else this.dirty = true;
  }

  fail(id: string, error: string, now = Date.now()): 'retry' | 'dropped' {
    const item = this.items.find((i) => i.id === id);
    if (!item) return 'dropped';

    item.attempts += 1;
    item.lastError = error.slice(0, 300);

    if (item.attempts >= MAX_ATTEMPTS) {
      this.remove(id);
      return 'dropped';
    }

    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (item.attempts - 1), BACKOFF_MAX_MS);
    item.nextAttemptAt = now + delay;
    this.dirty = true;
    return 'retry';
  }

  remove(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== before) this.dirty = true;
  }

  list(): readonly OutboxItem[] {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }

  stats(): { pending: number; messages: number; failing: number; oldest?: string } {
    const failing = this.items.filter((i) => i.attempts > 0).length;
    const oldest = this.items.map((i) => i.createdAt).sort()[0];
    return {
      pending: this.items.filter((i) => pendingChats(i).length > 0).length,
      messages: this.items.reduce((n, i) => n + pendingChats(i).length, 0),
      failing,
      ...(oldest ? { oldest } : {}),
    };
  }

  async flush(force = false): Promise<void> {
    if (!this.dirty && !force) return;
    const payload: OutboxFile = { version: 1, items: this.items };
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(payload), 'utf8');
    await rename(tmp, this.file);
    this.dirty = false;
  }

  /** Bounded memory: if Telegram has been down for hours, drop the oldest. */
  private trim(): void {
    if (this.items.length <= this.maxItems) return;
    const overflow = this.items.length - this.maxItems;
    const removed = this.items.splice(0, overflow);
    for (const item of removed) {
      log.error('dropped undeliverable alert', { portal: item.portalId, reason: KEEP_DELIVERED_REASON });
    }
  }
}

export function pendingChats(item: OutboxItem): string[] {
  return item.chats.filter((c) => !item.delivered.includes(c));
}

export { MAX_ATTEMPTS };
