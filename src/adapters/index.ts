import type { AdapterName, RawJob, ResolvedConfig } from '../types.js';
import { fetchAts } from './ats.js';
import { fetchJsonLdJobs } from './jsonld.js';
import { fetchWithSelectors } from './html.js';
import { fetchSitemapJobs } from './sitemap.js';

const ATS_SET = new Set<AdapterName>([
  'greenhouse',
  'lever',
  'ashby',
  'workable',
  'smartrecruiters',
  'recruitee',
  'workday',
]);

export function isAts(a: AdapterName): boolean {
  return ATS_SET.has(a);
}

export interface AdapterResult {
  jobs: RawJob[];
  /** HTTP validator to replay on the next poll, when the adapter supports it. */
  etag?: string;
  /** true when the server answered 304 and there is nothing to do */
  notModified: boolean;
}

/** Single entry point: run whatever adapter a portal resolved to. */
export async function fetchFor(
  resolved: ResolvedConfig,
  pageUrl: string,
  opts: { etag?: string } = {},
): Promise<AdapterResult> {
  const listing = resolved.listingUrl ?? pageUrl;

  if (isAts(resolved.adapter)) {
    return { jobs: await fetchAts(resolved), notModified: false };
  }

  switch (resolved.adapter) {
    case 'jsonld':
      return fetchJsonLdJobs(listing, opts);
    case 'html': {
      if (!resolved.selectors) throw new Error('html adapter has no selectors; re-probe this portal');
      return fetchWithSelectors(resolved.selectors, listing, opts);
    }
    case 'sitemap':
      return { jobs: await fetchSitemapJobs(listing), notModified: false };
    default:
      throw new Error(`unknown adapter: ${resolved.adapter as string}`);
  }
}

export { detectAts, fetchAts } from './ats.js';
