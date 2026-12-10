import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalUrl } from './normalize.js';

interface JobEntry {
  /** first seen, ISO */
  t: string;
  /** portal id */
  p: string;
  /** canonical url, used to spot the same job on two different portals */
  u: string;
}

interface PortalState {
  baselinedAt?: string;
  lastRunAt?: string;
  lastCount?: number;
  failures: number;
  lastError?: string;
  totalNew?: number;
}

interface StateFile {
  version: 1;
  jobs: Record<string, JobEntry>;
  portals: Record<string, PortalState>;
}

export interface PortalHealth {
  baselinedAt?: string;
  lastRunAt?: string;
  lastCount?: number;
  failures: number;
  lastError?: string;
  totalNew: number;
}

/**
 * The whole persistence layer: one JSON file. No database, no accounts.
 *
 * It exists for exactly one reason — without it the process cannot tell a
 * *new* job from a job it already sent, so every restart would re-post
 * everything. Delete data/seen.json to reset (you will get one burst of
 * alerts, then it settles again).
 */
export class SeenStore {
  private jobs = new Map<string, JobEntry>();
  private byUrl = new Map<string, string>();
  private portals = new Map<string, PortalState>();
  private dirty = false;
  private writing: Promise<void> | null = null;

  constructor(
    private readonly file = process.env.STATE_FILE ?? join(process.cwd(), 'data', 'seen.json'),
    private readonly maxAgeDays = Number(process.env.SEEN_RETENTION_DAYS ?? 120),
  ) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StateFile>;
      for (const [k, v] of Object.entries(parsed.jobs ?? {})) {
        if (!v || typeof v !== 'object') continue;
        this.jobs.set(k, v as JobEntry);
        const u = (v as JobEntry).u;
        if (u) this.byUrl.set(u, k);
      }
      for (const [k, v] of Object.entries(parsed.portals ?? {})) {
        const state = v as Partial<PortalState>;
        this.portals.set(k, { ...state, failures: state.failures ?? 0 });
      }
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'ENOENT') {
        console.warn(`[store] could not read ${this.file} (${e.message}); starting fresh`);
      }
    }
  }

  has(key: string): boolean {
    return this.jobs.has(key);
  }

  hasUrl(url: string): boolean {
    try {
      return this.byUrl.has(canonicalUrl(url));
    } catch {
      return false;
    }
  }

  add(key: string, portalId: string, url: string): void {
    const entry: JobEntry = { t: new Date().toISOString(), p: portalId, u: canonicalUrl(url) };
    this.jobs.set(key, entry);
    if (entry.u) this.byUrl.set(entry.u, key);
    this.dirty = true;
  }

  portalState(id: string): PortalHealth {
    const s = this.portals.get(id);
    return {
      failures: s?.failures ?? 0,
      totalNew: s?.totalNew ?? 0,
      ...(s?.baselinedAt ? { baselinedAt: s.baselinedAt } : {}),
      ...(s?.lastRunAt ? { lastRunAt: s.lastRunAt } : {}),
      ...(s?.lastCount !== undefined ? { lastCount: s.lastCount } : {}),
      ...(s?.lastError ? { lastError: s.lastError } : {}),
    };
  }

  isBaselined(id: string): boolean {
    return Boolean(this.portals.get(id)?.baselinedAt);
  }

  recordRun(
    id: string,
    outcome: { found: number; newCount: number; baselined: boolean; error?: string },
  ): void {
    const prev = this.portals.get(id) ?? { failures: 0 };
    const next: PortalState = {
      ...prev,
      lastRunAt: new Date().toISOString(),
      lastCount: outcome.found,
      totalNew: (prev.totalNew ?? 0) + outcome.newCount,
      failures: outcome.error ? prev.failures + 1 : 0,
    };
    if (outcome.baselined) next.baselinedAt = new Date().toISOString();
    if (outcome.error) next.lastError = outcome.error;
    else delete next.lastError;
    this.portals.set(id, next);
    this.dirty = true;
  }

  /** Drop entries older than the retention window so the file cannot grow forever. */
  prune(now = Date.now()): number {
    const cutoff = now - this.maxAgeDays * 86400_000;
    let removed = 0;
    for (const [key, entry] of this.jobs) {
      const t = Date.parse(entry.t);
      if (!isNaN(t) && t < cutoff) {
        this.jobs.delete(key);
        if (entry.u) this.byUrl.delete(entry.u);
        removed++;
      }
    }
    if (removed > 0) this.dirty = true;
    return removed;
  }

  get size(): number {
    return this.jobs.size;
  }

  /** Atomic write: temp file + rename, so a crash mid-write cannot corrupt state. */
  async flush(force = false): Promise<void> {
    if (!this.dirty && !force) return;
    if (this.writing) await this.writing;

    this.writing = (async () => {
      const payload: StateFile = {
        version: 1,
        jobs: Object.fromEntries(this.jobs),
        portals: Object.fromEntries(this.portals),
      };
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(payload), 'utf8');
      await rename(tmp, this.file);
      this.dirty = false;
    })();

    try {
      await this.writing;
    } finally {
      this.writing = null;
    }
  }
}
