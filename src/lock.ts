import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

interface LockFile {
  instanceId: string;
  pid: number;
  host: string;
  startedAt: string;
  heartbeatAt: string;
}

const HEARTBEAT_MS = 30_000;
const STALE_MS = 120_000;

/**
 * Prevents two workers from sharing one state volume, which would double every
 * alert. Uses a heartbeat rather than a pid check so it also works when the
 * two processes are in different containers.
 */
export class InstanceLock {
  private readonly instanceId = randomUUID();
  private heartbeat?: NodeJS.Timeout;
  private held = false;

  constructor(
    private readonly file = process.env.LOCK_FILE ?? join(process.cwd(), 'data', 'worker.lock'),
    private readonly now: () => number = Date.now,
  ) {}

  async acquire(): Promise<{ ok: boolean; reason?: string }> {
    const existing = await this.read();

    if (existing && existing.instanceId !== this.instanceId) {
      const age = this.now() - Date.parse(existing.heartbeatAt);
      if (!Number.isNaN(age) && age < STALE_MS) {
        return {
          ok: false,
          reason: `another worker is running (pid ${existing.pid} on ${existing.host}, heartbeat ${Math.round(age / 1000)}s ago)`,
        };
      }
    }

    await mkdir(dirname(this.file), { recursive: true });
    await this.write();
    this.held = true;

    this.heartbeat = setInterval(() => {
      void this.write().catch(() => undefined);
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();

    return { ok: true };
  }

  async release(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (!this.held) return;
    this.held = false;
    try {
      const current = await this.read();
      // Only remove the lock if it is still ours.
      if (!current || current.instanceId === this.instanceId) await unlink(this.file);
    } catch {
      /* already gone */
    }
  }

  /** Exposed for the status page. */
  async describe(): Promise<LockFile | undefined> {
    return this.read();
  }

  private async write(): Promise<void> {
    const existing = this.held ? undefined : await this.read();
    const startedAt = existing?.instanceId === this.instanceId ? existing.startedAt : new Date(this.now()).toISOString();
    const payload: LockFile = {
      instanceId: this.instanceId,
      pid: process.pid,
      host: hostname(),
      startedAt,
      heartbeatAt: new Date(this.now()).toISOString(),
    };
    await writeFile(this.file, JSON.stringify(payload), 'utf8');
  }

  private async read(): Promise<LockFile | undefined> {
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as LockFile;
      if (!parsed || typeof parsed.instanceId !== 'string') return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }
}
