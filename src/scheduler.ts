import { fetchFor } from './adapters/index.js';
import { probe } from './probe.js';
import { toJobs, guessCompanyFromUrl, titleCase } from './normalize.js';
import { settings, updatePortal } from './config.js';
import {
  formatBaselineMessage,
  formatFailureMessage,
  formatJobsMessage,
  sendTelegram,
} from './notify.js';
import type { Job, Portal, ResolvedConfig } from './types.js';
import type { SeenStore } from './store.js';
import { remember } from './recent.js';

export interface RunOutcome {
  portalId: string;
  found: number;
  newCount: number;
  baselined: boolean;
  ms: number;
  error?: string;
}

const TICK_MS = 5_000;
const MAX_CONCURRENT = 2;
const BACKOFF_SECONDS = [120, 300, 900, 1800, 3600, 10800];

export class Scheduler {
  private nextRunAt = new Map<string, number>();
  private inFlight = new Set<string>();
  private failures = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private running = false;

  constructor(
    private portals: Portal[],
    private readonly store: SeenStore,
  ) {
    for (const p of this.portals) {
      this.nextRunAt.set(p.id, Date.now() + Math.random() * 3000);
      this.failures.set(p.id, 0);
    }
  }

  start(): void {
    // Deliberately NOT unref'd: this interval is the heartbeat of the worker.
    // Without it, a process with no bot token and no health port would exit
    // the moment startup finished.
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    while (this.inFlight.size > 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.store.flush(true);
  }

  replacePortals(portals: Portal[]): void {
    this.portals = portals;
    for (const p of portals) {
      if (!this.nextRunAt.has(p.id)) {
        this.nextRunAt.set(p.id, Date.now() + Math.random() * 2000);
        this.failures.set(p.id, 0);
      }
    }
    for (const id of [...this.nextRunAt.keys()]) {
      if (!portals.some((p) => p.id === id)) {
        this.nextRunAt.delete(id);
        this.failures.delete(id);
      }
    }
  }

  async tick(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      const due = this.portals.filter(
        (p) => p.enabled !== false && !p.pausedReason && !this.inFlight.has(p.id) && (this.nextRunAt.get(p.id) ?? 0) <= now,
      );
      if (due.length === 0) return;

      for (const portal of due.slice(0, MAX_CONCURRENT)) {
        void this.runPortal(portal).catch((err) => {
          console.error(`[${portal.id}] unexpected error`, err);
        });
      }
    } finally {
      this.running = false;
    }
  }

  /** Force an immediate run, ignoring the schedule. Used by the bot and the CLI. */
  async runNow(portalId: string): Promise<RunOutcome | undefined> {
    const portal = this.portals.find((p) => p.id === portalId);
    if (!portal) return undefined;
    return this.runPortal(portal);
  }

  async runPortal(portal: Portal): Promise<RunOutcome> {
    this.inFlight.add(portal.id);
    const started = Date.now();
    const cfg = settings();
    let found = 0;
    let newCount = 0;
    let baselined = false;
    let error: string | undefined;

    try {
      const resolved = await this.resolve(portal);
      const raws = await fetchFor(resolved, portal.url);

      const company = portal.name ?? guessCompanyFromUrl(portal.url, resolved.token) ?? portal.id;
      const jobs = toJobs(portal.id, company, raws, resolved.listingUrl ?? portal.url);
      found = jobs.length;

      if (found === 0) throw new Error('scrape returned 0 jobs (page layout may have changed)');

      const isFirstRun = !this.store.isBaselined(portal.id);
      if (isFirstRun) {
        // Seed the seen-set without alerting: the user should not get 40
        // messages about jobs that were already public before they added it.
        for (const job of jobs) this.store.add(job.key, portal.id, job.url);
        baselined = true;
        await this.store.flush();
        await sendTelegram([formatBaselineMessage(portal, found)]);
      } else {
        const fresh = this.pickNew(jobs);
        newCount = fresh.length;

        for (const job of jobs) {
          if (!this.store.has(job.key)) this.store.add(job.key, portal.id, job.url);
        }
        await this.store.flush();

        if (fresh.length > 0) {
          remember(portal, fresh);
          const messages = formatJobsMessage(portal, fresh, fresh.length, cfg.maxAlertsPerPortal);
          const sent = await sendTelegram(messages);
          if (sent.failed > 0) error = `telegram delivery failed (${sent.errors.join('; ')})`;
        }
      }

      this.failures.set(portal.id, 0);
      this.store.recordRun(portal.id, { found, newCount, baselined });
      this.nextRunAt.set(portal.id, Date.now() + this.intervalFor(portal) * 1000);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      const fails = (this.failures.get(portal.id) ?? 0) + 1;
      this.failures.set(portal.id, fails);
      this.store.recordRun(portal.id, { found, newCount, baselined, error });
      this.nextRunAt.set(portal.id, Date.now() + this.backoffMs(fails));

      console.error(`[${portal.id}] failed (${fails}×): ${error}`);
      if (fails === 1 || fails === 5) {
        await sendTelegram([formatFailureMessage(portal, error)]);
      }
      if (fails === 5) {
        await updatePortal(portal.id, {
          pausedReason: `5 consecutive failures: ${error.slice(0, 200)}`,
        }).catch(() => undefined);
      }
    } finally {
      this.inFlight.delete(portal.id);
      await this.store.flush().catch(() => undefined);
    }

    const ms = Date.now() - started;
    if (!error) {
      console.log(
        `[${portal.id}] ${found} found · ${newCount} new${baselined ? ' (baseline)' : ''} · ${ms}ms`,
      );
    }
    return { portalId: portal.id, found, newCount, baselined, ms, ...(error ? { error } : {}) };
  }

  /** Jobs this portal has never reported before, by key or by canonical URL. */
  private pickNew(jobs: Job[]): Job[] {
    const fresh: Job[] = [];
    const seenThisRun = new Set<string>();

    for (const job of jobs) {
      if (this.store.has(job.key)) continue;
      if (this.store.hasUrl(job.url)) continue;
      // The same posting can appear twice on one page (mobile + desktop markup).
      if (seenThisRun.has(job.key)) continue;
      seenThisRun.add(job.key);
      fresh.push(job);
    }
    return fresh;
  }

  private async resolve(portal: Portal): Promise<ResolvedConfig> {
    if (portal.resolved) return portal.resolved;

    console.log(`[${portal.id}] no adapter yet — probing ${portal.url}`);
    const result = await probe(portal.url, portal.name);
    if (!result.resolved) {
      throw new Error(result.reason ?? 'probe failed');
    }

    // Persist so we only probe once per portal, ever.
    await updatePortal(portal.id, { resolved: result.resolved }).catch((err) => {
      console.warn(`[${portal.id}] could not save resolved adapter: ${err.message}`);
    });
    portal.resolved = result.resolved;
    portal.name = portal.name ?? titleCase(guessCompanyFromUrl(portal.url, result.resolved.token) ?? '');
    return result.resolved;
  }

  private intervalFor(portal: Portal): number {
    return portal.intervalSec ?? settings().pollIntervalSec;
  }

  private backoffMs(fails: number): number {
    const idx = Math.min(fails - 1, BACKOFF_SECONDS.length - 1);
    return (BACKOFF_SECONDS[idx] ?? 300) * 1000;
  }

  status(): Array<{ id: string; nextRunIn: number; failures: number; resolved: boolean }> {
    return this.portals.map((p) => ({
      id: p.id,
      nextRunIn: Math.max(0, Math.round(((this.nextRunAt.get(p.id) ?? 0) - Date.now()) / 1000)),
      failures: this.failures.get(p.id) ?? 0,
      resolved: Boolean(p.resolved),
    }));
  }
}
