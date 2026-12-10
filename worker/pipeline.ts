import { fetchFor } from '../src/adapters/index.js';
import { formatBaselineMessage, formatFailureMessage, formatJobsMessage } from '../src/format.js';
import { guessCompanyFromUrl, toJobs } from '../src/normalize.js';
import { probe } from '../src/probe.js';
import type { Portal, ResolvedConfig } from '../src/types.js';
import { settings, type Env } from './env.js';
import type { PortalRow, RegistryDO } from './registry.js';

export interface RunOutcome {
  portalId: string;
  found: number;
  newCount: number;
  baselined: boolean;
  notModified: boolean;
  ms: number;
  error?: string;
}

const ZERO_STREAK_LIMIT = 2;
const PAUSE_AFTER_FAILURES = 5;

/** How long to wait before trying a portal again after `failures` errors. */
function backoffMs(intervalSec: number, failures: number): number {
  const base = intervalSec * 1000;
  return Math.min(base * 2 ** Math.max(failures - 1, 0), 6 * 3600_000);
}

export function portalFromRow(row: PortalRow): Portal {
  const portal: Portal = {
    id: row.id,
    url: row.url,
    name: row.name || undefined,
    enabled: row.enabled === 1,
  };
  if (row.adapter) portal.adapter = row.adapter as Portal['adapter'];
  if (row.interval_sec) portal.intervalSec = row.interval_sec;
  if (row.paused_reason) portal.pausedReason = row.paused_reason;
  if (row.config) {
    try {
      portal.resolved = JSON.parse(row.config) as ResolvedConfig;
    } catch {
      delete portal.resolved;
    }
  }
  return portal;
}

function hostIsIp(url: string): boolean {
  try {
    return /^[\d.]+$|\[[0-9a-f:]+\]$|^localhost$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function registryStub(env: Env): DurableObjectStub<RegistryDO> {
  return env.REGISTRY.get(env.REGISTRY.idFromName('global')) as DurableObjectStub<RegistryDO>;
}

/**
 * One full poll of one portal: probe if needed, scrape, dedupe against the
 * registry, queue the alert, then record the run. Mirrors the Node scheduler
 * exactly — baseline the first time, alert on everything new after that.
 */
export async function runPortal(env: Env, row: PortalRow): Promise<RunOutcome> {
  const started = Date.now();
  const cfg = settings(env);
  const registry = registryStub(env);
  const portal = portalFromRow(row);
  const intervalSec = row.interval_sec ?? cfg.pollIntervalSec;

  let found = 0;
  let newCount = 0;
  let baselined = false;
  let notModified = false;
  let etag: string | undefined;
  let error: string | undefined;

  try {
    let resolved = portal.resolved;
    if (!resolved) {
      const result = await probe(portal.url, portal.name);
      if (!result.resolved) throw new Error(result.reason ?? 'could not resolve this portal');
      resolved = result.resolved;
      await registry.patch(portal.id, { config: JSON.stringify(resolved) });

      // Keep a readable label for messages and the status page.
      if (!portal.name) {
        const name = hostIsIp(portal.url) ? undefined : guessCompanyFromUrl(portal.url, resolved.token);
        if (name) {
          portal.name = name;
          await registry.upsert({ id: portal.id, url: portal.url, name, config: JSON.stringify(resolved), nextRunAt: Date.now() });
        }
      }
    }

    const known = row.etag ? { etag: row.etag } : {};
    const result = await fetchFor(resolved, portal.url, known);
    if (result.etag) etag = result.etag;

    if (result.notModified) {
      notModified = true;
      found = row.last_count;
      await registry.bump('polls_not_modified');
      await registry.recordRun({
        id: portal.id,
        found,
        newCount: 0,
        baselined: row.baselined === 1,
        etag,
        nextRunAt: Date.now() + intervalSec * 1000,
        pauseAfterFailures: PAUSE_AFTER_FAILURES,
      });
      return { portalId: portal.id, found, newCount: 0, baselined: false, notModified: true, ms: Date.now() - started };
    }

    const company = portal.name ?? guessCompanyFromUrl(portal.url, resolved.token) ?? portal.id;
    const jobs = toJobs(portal.id, company, result.jobs, resolved.listingUrl ?? portal.url);
    found = jobs.length;
    if (found === 0) throw new Error('scrape returned 0 jobs (page layout may have changed)');

    const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));

    if (row.baselined !== 1) {
      // Prime the seen-set without alerting: nobody wants 40 messages about
      // jobs that were already public before they added the portal.
      await registry.markSeen(
        jobs.map((job) => ({ key: job.key, url: job.url })),
        portal.id,
      );
      baselined = true;
      await outbox.enqueue(portal.id, [{ kind: 'baseline', text: formatBaselineMessage(portal, found) }], cfg.chats);
      await registry.bump('portals_baselined');
    } else {
      const fresh = await registry.filterNew(jobs.map((job) => ({ key: job.key, url: job.url })));
      newCount = fresh.length;

      const freshKeys = new Set(fresh.map((item) => item.key));
      const freshJobs = jobs.filter((job) => freshKeys.has(job.key));

      // Remember every job on the page, not only the reported ones, so the
      // next poll does not rediscover them.
      await registry.markSeen(
        jobs.map((job) => ({ key: job.key, url: job.url })),
        portal.id,
      );

      if (freshJobs.length > 0) {
        const messages = formatJobsMessage(portal, freshJobs, freshJobs.length, cfg.maxAlertsPerPortal);
        await outbox.enqueue(
          portal.id,
          messages.map((text) => ({ kind: 'jobs', text })),
          cfg.chats,
        );
        for (const job of freshJobs.slice(0, 10)) await registry.rememberAlert(portal.id, job.title, job.url);
        await registry.bump('alerts', freshJobs.length);
      }
    }

    await registry.recordRun({
      id: portal.id,
      found,
      newCount,
      baselined: true,
      etag,
      nextRunAt: Date.now() + intervalSec * 1000,
      pauseAfterFailures: PAUSE_AFTER_FAILURES,
    });
    await registry.bump('polls_ok');
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    const failures = row.failures + 1;

    await registry.bump('polls_error');
    await registry.recordRun({
      id: portal.id,
      found,
      newCount,
      baselined: row.baselined === 1,
      error,
      nextRunAt: Date.now() + backoffMs(intervalSec, failures),
      pauseAfterFailures: PAUSE_AFTER_FAILURES,
    });

    if (failures === 1 || failures === PAUSE_AFTER_FAILURES) {
      const outbox = env.OUTBOX.get(env.OUTBOX.idFromName('global'));
      await outbox.enqueue(portal.id, [{ kind: 'failure', text: formatFailureMessage(portal, error) }], cfg.chats);
    }

    // Self-heal: a selector mapping that suddenly returns nothing is almost
    // always a redesign. Drop it so the next run re-probes the ladder.
    const after = await registry.get(portal.id);
    if (after && after.zero_streak >= ZERO_STREAK_LIMIT && after.config) {
      const parsed = JSON.parse(after.config) as ResolvedConfig;
      if (parsed.selectors || parsed.adapter === 'html') {
        await registry.patch(portal.id, { config: null });
        await registry.bump('reprobes');
      }
    }

    console.warn(`[portal ${portal.id}] ${error}`);
  }

  return {
    portalId: portal.id,
    found,
    newCount,
    baselined,
    notModified,
    ms: Date.now() - started,
    ...(error ? { error } : {}),
  };
}
