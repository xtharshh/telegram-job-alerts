import { fetchFor } from './adapters/index.js';
import { probe } from './probe.js';
import { toJobs, guessCompanyFromUrl, titleCase } from './normalize.js';
import { settings, updatePortal } from './config.js';
import { formatBaselineMessage, formatFailureMessage, formatJobsMessage } from './notify.js';
import type { Job, Portal, ResolvedConfig } from './types.js';
import type { SeenStore } from './store.js';
import type { Outbox } from './outbox.js';
import { remember } from './recent.js';
import { metrics } from './metrics.js';
import { log } from './log.js';

export interface RunOutcome {
  portalId: string;
  found: number;
  newCount: number;
  baselined: boolean;
  notModified: boolean;
  ms: number;
  error?: string;
}

const TICK_MS = 5_000;
const MAX_CONCURRENT = 2;
const BACKOFF_SECONDS = [120, 300, 900, 1800, 3600, 10800];
const SHUTDOWN_WAIT_MS = 30_000;
const ZERO_STREAK_LIMIT = 2;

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
    private readonly outbox: Outbox,
  ) {
    for (const p of this.portals) {
      this.nextRunAt.set(p.id, Date.now() + Math.random() * 3000);
      this.failures.set(p.id, 0);
    }
  }

  start(): void {
    // Deliberately NOT unref'd: this interval is the heartbeat of the worker.
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);

    const deadline = Date.now() + SHUTDOWN_WAIT_MS;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.inFlight.size > 0) {
      log.warn('shutting down with scrapes still in flight', { count: this.inFlight.size });
    }
    await this.store.flush(true).catch(() => undefined);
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
        (p) =>
          p.enabled !== false &&
          !p.pausedReason &&
          !this.inFlight.has(p.id) &&
          (this.nextRunAt.get(p.id) ?? 0) <= now,
      );
      if (due.length === 0) return;

      const capacity = MAX_CONCURRENT - this.inFlight.size;
      for (const portal of due.slice(0, Math.max(capacity, 0))) {
        void this.runPortal(portal).catch((err) => {
          log.error('portal run crashed', { ...{ portal: portal.id }, ...{ err: String(err) } });
        });
      }
    } finally {
      this.running = false;
    }
  }

  async runNow(portalId: string): Promise<RunOutcome | undefined> {
    const portal = this.portals.find((p) => p.id === portalId);
    if (!portal) return undefined;
    return this.runPortal(portal);
  }

  async runPortal(portal: Portal): Promise<RunOutcome> {
    this.inFlight.add(portal.id);
    metrics.set('jobalerts_scrapes_in_flight', {}, this.inFlight.size);

    const started = Date.now();
    const cfg = settings();
    const logCtx = log.child({ portal: portal.id });
    let found = 0;
    let newCount = 0;
    let baselined = false;
    let notModified = false;
    let etag: string | undefined;
    let error: string | undefined;

    try {
      const resolved = await this.resolve(portal);
      const health = this.store.portalState(portal.id);

      const result = await fetchFor(resolved, portal.url, health.etag ? { etag: health.etag } : {});
      if (result.etag) etag = result.etag;

      if (result.notModified) {
        notModified = true;
        found = health.lastCount ?? 0;
        metrics.inc('jobalerts_polls_total', { portal: portal.id, result: 'not_modified' });
        logCtx.debug('not modified (304)', { jobs: found });
        this.failures.set(portal.id, 0);
        this.store.recordRun(portal.id, {
          found,
          newCount: 0,
          baselined: false,
          notModified: true,
          ...(etag ? { etag } : {}),
        });
        this.nextRunAt.set(portal.id, Date.now() + this.intervalFor(portal) * 1000);
        return { portalId: portal.id, found, newCount: 0, baselined: false, notModified: true, ms: Date.now() - started };
      }

      const company = portal.name ?? guessCompanyFromUrl(portal.url, resolved.token) ?? portal.id;
      const jobs = toJobs(portal.id, company, result.jobs, resolved.listingUrl ?? portal.url);
      found = jobs.length;

      if (found === 0) throw new Error('scrape returned 0 jobs (page layout may have changed)');

      const isFirstRun = !this.store.isBaselined(portal.id);
      if (isFirstRun) {
        // Seed the seen-set without alerting: the user should not get 40
        // messages about jobs that were already public before they added it.
        for (const job of jobs) this.store.add(job.key, portal.id, job.url);
        baselined = true;
        await this.enqueue(portal.id, 'baseline', [formatBaselineMessage(portal, found)]);
      } else {
        const fresh = this.pickNew(jobs);
        newCount = fresh.length;

        for (const job of jobs) {
          if (!this.store.has(job.key)) this.store.add(job.key, portal.id, job.url);
        }

        if (fresh.length > 0) {
          remember(portal, fresh);
          const messages = formatJobsMessage(portal, fresh, fresh.length, cfg.maxAlertsPerPortal);
          await this.enqueue(portal.id, 'jobs', messages);
          metrics.inc('jobalerts_alerts_total', { portal: portal.id }, fresh.length);
        }
      }

      // Persist before the next poll so a crash cannot duplicate an alert.
      await this.store.flush();

      this.failures.set(portal.id, 0);
      this.store.recordRun(portal.id, {
        found,
        newCount,
        baselined,
        ...(etag ? { etag } : {}),
      });
      this.nextRunAt.set(portal.id, Date.now() + this.intervalFor(portal) * 1000);
      metrics.inc('jobalerts_polls_total', { portal: portal.id, result: 'ok' });
      metrics.set('jobalerts_portal_jobs', { portal: portal.id }, found);
      metrics.set('jobalerts_portal_up', { portal: portal.id }, 1);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      const fails = (this.failures.get(portal.id) ?? 0) + 1;
      this.failures.set(portal.id, fails);
      this.store.recordRun(portal.id, { found, newCount, baselined, error });
      this.nextRunAt.set(portal.id, Date.now() + this.backoffMs(fails));

      metrics.inc('jobalerts_polls_total', { portal: portal.id, result: 'error' });
      metrics.set('jobalerts_portal_up', { portal: portal.id }, 0);
      logCtx.error('scrape failed', { fails, err: error });

      if (fails === 1 || fails === 5) {
        await this.enqueue(portal.id, 'failure', [formatFailureMessage(portal, error)]);
      }

      // Self-heal: a selector mapping that suddenly returns nothing is almost
      // always a site redesign. Drop it so the next run re-probes the ladder.
      const health = this.store.portalState(portal.id);
      if (health.zeroStreak >= ZERO_STREAK_LIMIT && portal.resolved?.selectors) {
        log.warn('selector mapping looks stale, re-probing next run', { zeroStreak: health.zeroStreak });
        metrics.inc('jobalerts_reprobes_total', { portal: portal.id });
        await updatePortal(portal.id, { resolved: undefined }).catch(() => undefined);
        const fresh = await this.loadPortalFromDisk(portal.id);
        if (fresh?.resolved) portal.resolved = fresh.resolved;
        else delete portal.resolved;
      }

      if (fails === 5) {
        await updatePortal(portal.id, {
          pausedReason: `5 consecutive failures: ${error.slice(0, 200)}`,
        }).catch(() => undefined);
      }
    } finally {
      this.inFlight.delete(portal.id);
      metrics.set('jobalerts_scrapes_in_flight', {}, this.inFlight.size);
      await this.store.flush().catch(() => undefined);
    }

    const ms = Date.now() - started;
    metrics.observe('jobalerts_scrape_duration_seconds', { portal: portal.id }, ms / 1000);

    if (!error) {
      log.info('poll ok', {
        jobs: found,
        new: newCount,
        ...(baselined ? { baseline: true } : {}),
        ms,
      });
    }

    return {
      portalId: portal.id,
      found,
      newCount,
      baselined,
      notModified,
      ms,
      ...(error ? { error } : {}),
    };
  }

  /**
   * Queue a message for delivery. Never sends inline: a Telegram outage must
   * not make a scrape look failed, and must not lose the alert.
   */
  private async enqueue(portalId: string, kind: 'jobs' | 'baseline' | 'failure', texts: string[]): Promise<void> {
    if (texts.length === 0) return;
    const chats = settings().chatIds;
    this.outbox.enqueue({
      portalId,
      kind,
      texts,
      chats: chats.length > 0 ? chats : ['dry-run'],
    });
    await this.outbox.flush();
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

    log.info('no adapter yet, probing', { url: portal.url });
    const result = await probe(portal.url, portal.name);
    if (!result.resolved) {
      throw new Error(result.reason ?? 'probe failed');
    }

    // Persist so we only probe once per portal, ever.
    await updatePortal(portal.id, { resolved: result.resolved }).catch((err: Error) => {
      log.warn('could not save resolved adapter', { err: err.message });
    });
    portal.resolved = result.resolved;
    portal.name = portal.name ?? titleCase(guessCompanyFromUrl(portal.url, result.resolved.token) ?? '');
    metrics.inc('jobalerts_probes_total', { portal: portal.id, result: 'ok' });
    return result.resolved;
  }

  private async loadPortalFromDisk(id: string): Promise<Portal | undefined> {
    const { loadPortals } = await import('./config.js');
    const portals = await loadPortals().catch(() => []);
    return portals.find((p) => p.id === id);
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

  get activeScrapes(): number {
    return this.inFlight.size;
  }
}
