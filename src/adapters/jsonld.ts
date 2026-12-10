import { fetchText } from '../http.js';
import { robotsAllows } from '../robots.js';
import type { RawJob } from '../types.js';
import { collapse, jobsFromJsonLd, load, looksLikeJobPageUrl, pageTitle } from './util.js';

const MAX_DETAIL_PAGES = 8;

export interface ListingResult {
  jobs: RawJob[];
  etag?: string;
  notModified: boolean;
}

/**
 * Generic structured-data adapter. Tries the page itself, then (if it is a
 * listing that only links out) a handful of detail pages.
 */
export async function fetchJsonLdJobs(listingUrl: string, opts: { etag?: string } = {}): Promise<ListingResult> {
  if (!(await robotsAllows(listingUrl))) {
    throw new Error('robots.txt disallows this page');
  }

  const res = await fetchText(listingUrl, {
    timeoutMs: 20000,
    ...(opts.etag ? { headers: { 'if-none-match': opts.etag } } : {}),
  });

  // 304 means the listing has not changed since the last poll: cheapest
  // possible outcome, and proof that the portal is healthy.
  if (res.status === 304) return { jobs: [], notModified: true, ...(opts.etag ? { etag: opts.etag } : {}) };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!/html|xml/i.test(res.contentType) && res.body.trimStart().startsWith('{')) {
    throw new Error('looks like a JSON endpoint, not an HTML page');
  }

  const $ = load(res.body);
  const direct = jobsFromJsonLd($, res.url);
  if (direct.length > 0) return { jobs: direct, notModified: false, ...(res.etag ? { etag: res.etag } : {}) };

  // Listing page with no structured data: follow promising detail links.
  const links = new Map<string, string>();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let abs: string;
    try {
      abs = new URL(href, res.url).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(abs)) return;
    if (!looksLikeJobPageUrl(abs)) return;
    if (links.has(abs)) return;
    const text = collapse($(el).text());
    if (text.length < 3) return;
    links.set(abs, text);
  });

  if (links.size === 0) {
    throw new Error(`no JobPosting structured data and no job links on ${res.url}`);
  }

  const picked = [...links.entries()].slice(0, MAX_DETAIL_PAGES);
  const results = await Promise.all(
    picked.map(async ([url, text]) => {
      try {
        if (!(await robotsAllows(url))) return [];
        const detail = await fetchText(url, { timeoutMs: 15000 });
        if (!detail.ok) return [];
        const $$ = load(detail.body);
        const jobs = jobsFromJsonLd($$, url);
        if (jobs.length > 0) return jobs;
        return [heuristicJob($$, url, text)] as RawJob[];
      } catch {
        return [];
      }
    }),
  );

  return { jobs: results.flat(), notModified: false, ...(res.etag ? { etag: res.etag } : {}) };
}

/** Last resort per page: og:title/h1 plus the URL. Enough to alert on. */
export function heuristicJob($: ReturnType<typeof load>, url: string, linkText?: string): RawJob {
  const h1 = collapse($('h1').first().text());
  const og = collapse($('meta[property="og:title"]').attr('content') ?? '');
  const title = h1 || og || linkText || pageTitle($) || url;
  const companyFromMeta = collapse(
    $('meta[property="og:site_name"]').attr('content') ?? $('meta[name="author"]').attr('content') ?? '',
  );
  return {
    title,
    url,
    company: companyFromMeta || undefined,
    description: collapse($('main').text() || $('body').text()).slice(0, 800) || undefined,
  };
}
