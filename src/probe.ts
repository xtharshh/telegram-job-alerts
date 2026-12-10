import { guardUrl } from './http.js';
import { fetchText } from './http.js';
import { detectAts, fetchAts, isAts } from './adapters/index.js';
import { fetchJsonLdJobs } from './adapters/jsonld.js';
import { fetchSitemapJobs } from './adapters/sitemap.js';
import { autoDetectSelectors, extractFromHtml } from './adapters/html.js';
import { load } from './adapters/util.js';
import { toJobs, guessCompanyFromUrl, titleCase } from './normalize.js';
import type { Job, Portal, ProbeAttempt, ProbeResult, RawJob, ResolvedConfig } from './types.js';

const MAX_PROBE_JOBS = 20;

/**
 * The "can you scrape this?" engine.
 *
 * Tries strategies cheapest-first and stops at the first one that returns
 * real jobs. Every attempt is recorded, so a portal that fails can be
 * debugged instead of guessed at.
 */
export async function probe(url: string, company?: string): Promise<ProbeResult> {
  const attempts: ProbeAttempt[] = [];
  await guardUrl(url.trim());
  const target = new URL(url.trim());

  // Step 1 — is this a known ATS? Then we never touch HTML at all.
  const ats = detectAts(target);
  if (ats) {
    const resolved: ResolvedConfig = {
      adapter: ats.adapter,
      token: ats.token,
      site: ats.site,
      listingUrl: ats.listingUrl,
      resolvedAt: new Date().toISOString(),
    };
    const r = await attempt(ats.adapter, () => fetchAts(resolved), url, company);
    attempts.push(r.attempt);
    if (r.jobs.length > 0) return finish(url, target.toString(), attempts, resolved, r.jobs);
  }

  // Step 2 — schema.org/JobPosting on the page (the most common custom setup).
  const ld = await attempt('jsonld', () => fetchJsonLdJobs(target.toString()).then((r) => r.jobs), url, company);
  attempts.push(ld.attempt);
  if (ld.jobs.length > 0) {
    return finish(url, target.toString(), attempts, {
      adapter: 'jsonld',
      listingUrl: target.toString(),
      resolvedAt: new Date().toISOString(),
    }, ld.jobs);
  }

  // Step 3 — CSS selectors derived from the page structure.
  // Before the sitemap: one request beats up to thirty. Politeness and cost
  // both matter more than an extra field or two on the alert.
  const htmlOutcome = await tryHtml(target.toString(), company);
  attempts.push(htmlOutcome.attempt);
  if (htmlOutcome.resolved && htmlOutcome.jobs.length > 0) {
    return finish(url, htmlOutcome.finalUrl, attempts, htmlOutcome.resolved, htmlOutcome.jobs);
  }

  // Step 4 — job sitemap. Last resort: it finds postings that the listing page
  // hides, but costs a crawl of detail pages to do it.
  const sm = await attempt('sitemap', () => fetchSitemapJobs(target.toString()), url, company);
  attempts.push(sm.attempt);
  if (sm.jobs.length > 0) {
    return finish(url, target.toString(), attempts, {
      adapter: 'sitemap',
      listingUrl: target.toString(),
      resolvedAt: new Date().toISOString(),
    }, sm.jobs);
  }

  return {
    url,
    finalUrl: target.toString(),
    attempts,
    jobs: [],
    reason: explain(attempts),
  };
}

interface HtmlOutcome {
  attempt: ProbeAttempt;
  jobs: Job[];
  finalUrl: string;
  resolved?: ResolvedConfig;
}

async function tryHtml(pageUrl: string, company?: string): Promise<HtmlOutcome> {
  const started = Date.now();
  try {
    const res = await fetchText(pageUrl, { timeoutMs: 20000 });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const $ = load(res.body);
    const selectors = autoDetectSelectors($, res.url);
    if (!selectors) throw new Error('page does not look like a job listing (no repeating job cards found)');

    const jobs = normalise(extractFromHtml(res.body, res.url, selectors), company, res.url);
    return {
      attempt: {
        adapter: 'html',
        ok: jobs.length > 0,
        jobs: jobs.length,
        ms: Date.now() - started,
        detail: `item: ${selectors.item}`,
        ...(jobs.length === 0 ? { error: 'selectors matched but extracted nothing' } : {}),
      },
      jobs,
      finalUrl: res.url,
      ...(jobs.length > 0
        ? { resolved: { adapter: 'html' as const, selectors, listingUrl: res.url, resolvedAt: new Date().toISOString() } }
        : {}),
    };
  } catch (err) {
    return {
      attempt: {
        adapter: 'html',
        ok: false,
        jobs: 0,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      },
      jobs: [],
      finalUrl: pageUrl,
    };
  }
}

interface AttemptOutcome {
  attempt: ProbeAttempt;
  jobs: Job[];
}

async function attempt(
  adapter: ProbeAttempt['adapter'],
  run: () => Promise<RawJob[]>,
  baseUrl: string,
  company?: string,
): Promise<AttemptOutcome> {
  const started = Date.now();
  try {
    const raws = await run();
    const jobs = normalise(raws, company, baseUrl);
    return {
      attempt: {
        adapter,
        ok: jobs.length > 0,
        jobs: jobs.length,
        ms: Date.now() - started,
        ...(jobs.length === 0 ? { error: 'returned no usable jobs' } : {}),
      },
      jobs,
    };
  } catch (err) {
    return {
      attempt: {
        adapter,
        ok: false,
        jobs: 0,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      },
      jobs: [],
    };
  }
}

function normalise(raws: RawJob[], company: string | undefined, baseUrl: string): Job[] {
  return toJobs('probe', company, raws, baseUrl).slice(0, MAX_PROBE_JOBS);
}

function finish(
  inputUrl: string,
  finalUrl: string,
  attempts: ProbeAttempt[],
  resolved: ResolvedConfig,
  jobs: Job[],
): ProbeResult {
  resolved.sampleCount = jobs.length;
  return { url: inputUrl, finalUrl, attempts, resolved, jobs };
}

function explain(attempts: ProbeAttempt[]): string {
  const last = attempts.filter((a) => a.error).map((a) => `${a.adapter}: ${a.error}`);
  const joined = last.join(' · ');
  if (/search page|signin|login|403|401|429|captcha/i.test(joined)) {
    return `This page looks like it needs a login or blocks bots. ${joined}`;
  }
  if (/no JobPosting structured data and no job links|does not look like a job listing/i.test(joined)) {
    return `Page loaded, but no job list was found. Either the jobs are rendered by JavaScript (needs a browser), or this is not the careers listing page. Tried: ${joined}`;
  }
  return `No adapter worked. Tried: ${joined}`;
}

/** Build a ready-to-save portal entry from a URL. */
export function portalFromProbe(portalUrl: string, result: ProbeResult, id?: string): Portal {
  const company =
    result.jobs.find((j) => j.company)?.company ??
    guessCompanyFromUrl(portalUrl, result.resolved?.token);

  const slug = slugFor(id ?? company ?? new URL(portalUrl).hostname);
  return {
    id: slug,
    url: portalUrl,
    name: company ? titleCase(company) : undefined,
    enabled: true,
    resolved: result.resolved,
  };
}

function slugFor(s: string): string {
  const base = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'portal';
}

export { isAts };
