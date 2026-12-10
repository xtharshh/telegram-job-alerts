import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.js';

/**
 * The single source of truth for "what have we already alerted on".
 *
 * One Durable Object, so one writer: strong consistency by construction. That
 * is what replaces `seen.json` + `worker.lock` — there is no second instance to
 * double-alert and no file to corrupt.
 */

export interface PortalRow {
  id: string;
  url: string;
  name: string;
  enabled: number;
  adapter: string | null;
  /** JSON ResolvedConfig, or null until the first probe. */
  config: string | null;
  interval_sec: number | null;
  paused_reason: string | null;
  baselined: number;
  last_run_at: string | null;
  last_count: number;
  total_new: number;
  failures: number;
  zero_streak: number;
  etag: string | null;
  next_run_at: number;
}

export interface NewItem {
  key: string;
  url: string;
}

export interface RecordRunInput {
  id: string;
  found: number;
  newCount: number;
  baselined: boolean;
  error?: string;
  etag?: string;
  nextRunAt: number;
  pauseAfterFailures?: number;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS portals (
     id TEXT PRIMARY KEY,
     url TEXT NOT NULL,
     name TEXT NOT NULL DEFAULT '',
     enabled INTEGER NOT NULL DEFAULT 1,
     adapter TEXT,
     config TEXT,
     interval_sec INTEGER,
     paused_reason TEXT,
     baselined INTEGER NOT NULL DEFAULT 0,
     last_run_at TEXT,
     last_count INTEGER NOT NULL DEFAULT 0,
     total_new INTEGER NOT NULL DEFAULT 0,
     failures INTEGER NOT NULL DEFAULT 0,
     zero_streak INTEGER NOT NULL DEFAULT 0,
     etag TEXT,
     next_run_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS seen (
     k TEXT PRIMARY KEY,
     portal TEXT NOT NULL,
     url TEXT NOT NULL,
     seen_at TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS seen_url_idx ON seen (url)`,
  `CREATE INDEX IF NOT EXISTS seen_at_idx ON seen (seen_at)`,
  `CREATE TABLE IF NOT EXISTS counters (
     name TEXT PRIMARY KEY,
     value INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS recent (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     portal TEXT NOT NULL,
     title TEXT NOT NULL,
     url TEXT NOT NULL,
     at TEXT NOT NULL
   )`,
];

export class RegistryDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.sql.exec(statement);
    });
  }

  /** Insert seed portals the very first time the registry is used. */
  ensureSeeded(urls: string[]): number {
    if (urls.length === 0) return 0;
    const existing = this.sql.exec('SELECT COUNT(*) AS n FROM portals').one() as { n: number };
    if (existing.n > 0) return 0;

    let added = 0;
    for (const url of urls) {
      const id = slugFor(url);
      this.sql.exec(
        `INSERT OR IGNORE INTO portals (id, url, name, enabled, next_run_at) VALUES (?, ?, ?, 1, 0)`,
        id,
        url,
        '',
      );
      added++;
    }
    return added;
  }

  list(): PortalRow[] {
    return this.sql.exec('SELECT * FROM portals ORDER BY id').toArray() as unknown as PortalRow[];
  }

  get(id: string): PortalRow | undefined {
    const rows = this.sql.exec('SELECT * FROM portals WHERE id = ?', id).toArray() as unknown as PortalRow[];
    return rows[0];
  }

  due(now: number, limit: number): PortalRow[] {
    return this.sql
      .exec(
        `SELECT * FROM portals
          WHERE enabled = 1 AND paused_reason IS NULL AND next_run_at <= ?
          ORDER BY next_run_at ASC LIMIT ?`,
        now,
        limit,
      )
      .toArray() as unknown as PortalRow[];
  }

  upsert(portal: {
    id: string;
    url: string;
    name?: string;
    adapter?: string;
    config?: string;
    intervalSec?: number;
    nextRunAt?: number;
  }): PortalRow {
    this.sql.exec(
      `INSERT INTO portals (id, url, name, enabled, adapter, config, interval_sec, next_run_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         url = excluded.url,
         name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE portals.name END,
         adapter = COALESCE(excluded.adapter, portals.adapter),
         config = COALESCE(excluded.config, portals.config),
         interval_sec = COALESCE(excluded.interval_sec, portals.interval_sec),
         enabled = 1,
         paused_reason = NULL,
         failures = 0,
         next_run_at = excluded.next_run_at`,
      portal.id,
      portal.url,
      portal.name ?? '',
      portal.adapter ?? null,
      portal.config ?? null,
      portal.intervalSec ?? null,
      portal.nextRunAt ?? Date.now(),
    );
    return this.get(portal.id) as PortalRow;
  }

  patch(id: string, patch: { pausedReason?: string | null; enabled?: number; config?: string | null; failures?: number; nextRunAt?: number }): boolean {
    const current = this.get(id);
    if (!current) return false;

    this.sql.exec(
      `UPDATE portals SET
         paused_reason = ?,
         enabled = ?,
         config = ?,
         failures = ?,
         next_run_at = ?
       WHERE id = ?`,
      patch.pausedReason === undefined ? current.paused_reason : patch.pausedReason,
      patch.enabled ?? current.enabled,
      patch.config === undefined ? current.config : patch.config,
      patch.failures ?? current.failures,
      patch.nextRunAt ?? current.next_run_at,
      id,
    );
    return true;
  }

  remove(id: string): boolean {
    const before = this.get(id);
    if (!before) return false;
    this.sql.exec('DELETE FROM portals WHERE id = ?', id);
    return true;
  }

  /**
   * Which of these jobs have never been reported? Matched on the dedupe key
   * *and* on the canonical URL, so the same posting on two portals alerts once.
   */
  filterNew(items: NewItem[]): NewItem[] {
    if (items.length === 0) return [];
    const fresh: NewItem[] = [];

    for (let i = 0; i < items.length; i += 40) {
      const chunk = items.slice(i, i + 40);
      const placeholders = chunk.map(() => '?').join(',');
      const keys = chunk.map((c) => c.key);
      const urls = chunk.map((c) => c.url);

      const known = this.sql
        .exec(
          `SELECT k, url FROM seen WHERE k IN (${placeholders}) OR url IN (${placeholders})`,
          ...keys,
          ...urls,
        )
        .toArray() as Array<{ k: string; url: string }>;

      const knownKeys = new Set(known.map((r) => r.k));
      const knownUrls = new Set(known.map((r) => r.url));

      for (const item of chunk) {
        if (knownKeys.has(item.key) || knownUrls.has(item.url)) continue;
        fresh.push(item);
      }
    }
    return fresh;
  }

  markSeen(items: NewItem[], portalId: string): number {
    const now = new Date().toISOString();
    let added = 0;
    for (const item of items) {
      this.sql.exec(
        'INSERT OR IGNORE INTO seen (k, portal, url, seen_at) VALUES (?, ?, ?, ?)',
        item.key,
        portalId,
        item.url,
        now,
      );
      added++;
    }
    return added;
  }

  recordRun(input: RecordRunInput): PortalRow | undefined {
    const current = this.get(input.id);
    if (!current) return undefined;

    const failures = input.error ? current.failures + 1 : 0;
    const zeroStreak = input.error || input.found === 0 ? current.zero_streak + 1 : 0;
    const pauseAfter = input.pauseAfterFailures ?? 0;

    const pausedReason =
      pauseAfter > 0 && failures >= pauseAfter
        ? `${failures} consecutive failures: ${(input.error ?? '').slice(0, 160)}`
        : current.paused_reason;

    this.sql.exec(
      `UPDATE portals SET
         last_run_at = ?,
         last_count = ?,
         total_new = total_new + ?,
         failures = ?,
         zero_streak = ?,
         etag = COALESCE(?, etag),
         baselined = CASE WHEN ? = 1 THEN 1 ELSE baselined END,
         paused_reason = ?,
         config = CASE WHEN ? >= 2 THEN NULL ELSE config END,
         next_run_at = ?
       WHERE id = ?`,
      new Date().toISOString(),
      input.found,
      input.newCount,
      failures,
      zeroStreak,
      input.etag ?? null,
      input.baselined ? 1 : 0,
      pausedReason,
      // Two empty scrapes in a row means the stored selector mapping is stale:
      // drop it so the next run re-probes the ladder.
      zeroStreak,
      input.nextRunAt,
      input.id,
    );

    return this.get(input.id);
  }

  rememberAlert(portalId: string, title: string, url: string): void {
    this.sql.exec('INSERT INTO recent (portal, title, url, at) VALUES (?, ?, ?, ?)', portalId, title, url, new Date().toISOString());
    this.sql.exec('DELETE FROM recent WHERE id <= (SELECT MAX(id) - 40 FROM recent)');
  }

  recent(limit = 10): Array<{ portal: string; title: string; url: string; at: string }> {
    return this.sql
      .exec('SELECT portal, title, url, at FROM recent ORDER BY id DESC LIMIT ?', limit)
      .toArray() as Array<{ portal: string; title: string; url: string; at: string }>;
  }

  bump(counter: string, by = 1): void {
    this.sql.exec(
      `INSERT INTO counters (name, value) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET value = value + excluded.value`,
      counter,
      by,
    );
  }

  /**
   * Counters are returned as an array, not a nested object: workerd's RPC wraps
   * values inside nested objects and they arrive as lazy property handles.
   */
  counters(): Array<{ name: string; value: number }> {
    return this.sql.exec('SELECT name, value FROM counters ORDER BY name').toArray() as Array<{ name: string; value: number }>;
  }

  stats(): {
    portals: number;
    paused: number;
    failing: number;
    seen: number;
    counters: Array<{ name: string; value: number }>;
    oldestSeen: string | null;
  } {
    const one = (sql: string): number => {
      const row = this.sql.exec(sql).one() as { n: number };
      return row.n;
    };

    const oldest = this.sql.exec('SELECT MIN(seen_at) AS at FROM seen').toArray() as Array<{ at: string | null }>;

    return {
      portals: one('SELECT COUNT(*) AS n FROM portals'),
      paused: one('SELECT COUNT(*) AS n FROM portals WHERE paused_reason IS NOT NULL'),
      failing: one('SELECT COUNT(*) AS n FROM portals WHERE failures > 0'),
      seen: one('SELECT COUNT(*) AS n FROM seen'),
      counters: this.counters(),
      oldestSeen: oldest[0]?.at ?? null,
    };
  }

  /** Forget jobs nobody has seen for a while, so the table cannot grow forever. */
  prune(days = 120): number {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const before = this.sql.exec('SELECT COUNT(*) AS n FROM seen').one() as { n: number };
    this.sql.exec('DELETE FROM seen WHERE seen_at < ?', cutoff);
    this.sql.exec('DELETE FROM recent WHERE at < ?', cutoff);
    const after = this.sql.exec('SELECT COUNT(*) AS n FROM seen').one() as { n: number };
    return before.n - after.n;
  }
}

export function slugFor(input: string): string {
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/^www\./, '').replace(/\./g, '-');
    const path = url.pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
    const slug = `${host}${path ? `-${path}` : ''}`.toLowerCase().slice(0, 48);
    return slug.replace(/[^a-z0-9-]/g, '') || 'portal';
  } catch {
    return 'portal';
  }
}
