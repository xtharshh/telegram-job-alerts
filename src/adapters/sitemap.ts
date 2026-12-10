import { fetchText } from '../http.js';
import { robotsAllows } from '../robots.js';
import type { RawJob } from '../types.js';
import { jobsFromJsonLd, load } from './util.js';
import { heuristicJob } from './jsonld.js';
import { canonicalUrl } from '../normalize.js';

const MAX_DETAIL_PAGES = 30;
const CONCURRENCY = 5;

const JOB_PATH = /(job|career|position|opening|vacanc|opportunit|hiring)/i;

/**
 * Many career sites publish a job sitemap but hide the individual postings
 * behind JS. The sitemap gives us the URLs, then each page gives us JSON-LD.
 */
export async function fetchSitemapJobs(listingUrl: string): Promise<RawJob[]> {
  const origin = new URL(listingUrl).origin;
  const sitemapUrls = await discoverSitemaps(origin, listingUrl);
  if (sitemapUrls.length === 0) {
    throw new Error('no sitemap found (checked robots.txt and /sitemap.xml)');
  }

  const pageUrls = new Set<string>();
  for (const sm of sitemapUrls.slice(0, 8)) {
    const locs = await readSitemap(sm, 1);
    for (const loc of locs) {
      if (!/^https?:/i.test(loc)) continue;
      if (JOB_PATH.test(loc)) pageUrls.add(loc);
    }
    if (pageUrls.size >= MAX_DETAIL_PAGES) break;
  }

  if (pageUrls.size === 0) {
    throw new Error('sitemap had no job-like URLs');
  }

  const targets = [...pageUrls].slice(0, MAX_DETAIL_PAGES);
  const jobs: RawJob[] = [];

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const slice = targets.slice(i, i + CONCURRENCY);
    const batch = await Promise.all(
      slice.map(async (url) => {
        try {
          if (!(await robotsAllows(url))) return [];
          const res = await fetchText(url, { timeoutMs: 15000 });
          if (!res.ok) return [];
          const $ = load(res.body);
          const fromLd = jobsFromJsonLd($, canonicalUrl(url));
          if (fromLd.length > 0) return fromLd;
          return [heuristicJob($, canonicalUrl(url))];
        } catch {
          return [];
        }
      }),
    );
    jobs.push(...batch.flat());
  }

  return jobs;
}

async function discoverSitemaps(origin: string, listingUrl: string): Promise<string[]> {
  const found = new Set<string>();

  try {
    const robots = await fetchText(`${origin}/robots.txt`, { timeoutMs: 8000, maxBytes: 200_000 });
    if (robots.ok) {
      for (const line of robots.body.split(/\r?\n/)) {
        const m = /^\s*sitemap:\s*(\S+)/i.exec(line);
        if (m?.[1]) found.add(m[1].trim());
      }
    }
  } catch {
    /* no robots.txt is normal */
  }

  // Job-specific sitemaps first, then the generic ones.
  const sameOrigin = (p: string) => `${origin}${p}`;
  for (const p of ['/sitemap_jobs.xml', '/jobs/sitemap.xml', '/careers/sitemap.xml', '/sitemap-jobs.xml']) {
    found.add(sameOrigin(p));
  }
  found.add(sameOrigin('/sitemap.xml'));
  found.add(sameOrigin('/sitemap_index.xml'));
  found.add(sameOrigin('/sitemap-index.xml'));

  const existing: string[] = [];
  await Promise.all(
    [...found].map(async (u) => {
      try {
        const res = await fetchText(u, { timeoutMs: 8000, maxBytes: 2_000_000 });
        if (res.ok && /<(urlset|sitemapindex)[\s>]/i.test(res.body)) existing.push(u);
      } catch {
        /* ignore */
      }
    }),
  );

  // Rank: job-named sitemaps first so a capped crawl still finds the jobs.
  existing.sort((a, b) => score(b, listingUrl) - score(a, listingUrl));
  return existing;
}

function score(u: string, _listingUrl: string): number {
  let s = 0;
  if (JOB_PATH.test(u)) s += 10;
  if (/sitemap[-_]?index/i.test(u)) s += 1;
  return s;
}

async function readSitemap(url: string, depth: number): Promise<string[]> {
  if (depth < 0) return [];
  let body: string;
  try {
    const res = await fetchText(url, { timeoutMs: 12000, maxBytes: 8_000_000 });
    if (!res.ok) return [];
    body = res.body;
  } catch {
    return [];
  }

  const locs = [...body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decodeXml(m[1] ?? ''));
  const isIndex = /<sitemapindex[\s>]/i.test(body);

  if (!isIndex) return locs;

  // One level of nesting, preferring child sitemaps that mention jobs.
  const children = locs
    .filter((l) => /\.xml/i.test(l) || /sitemap/i.test(l))
    .sort((a, b) => (JOB_PATH.test(b) ? 1 : 0) - (JOB_PATH.test(a) ? 1 : 0))
    .slice(0, 6);

  const nested = await Promise.all(children.map((c) => readSitemap(c, depth - 1)));
  return [...locs.filter((l) => !children.includes(l)), ...nested.flat()];
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}
