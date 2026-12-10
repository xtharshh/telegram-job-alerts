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

/** Single entry point: run whatever adapter a portal resolved to. */
export async function fetchFor(resolved: ResolvedConfig, pageUrl: string): Promise<RawJob[]> {
  const listing = resolved.listingUrl ?? pageUrl;

  if (isAts(resolved.adapter)) return fetchAts(resolved);

  switch (resolved.adapter) {
    case 'jsonld':
      return fetchJsonLdJobs(listing);
    case 'sitemap':
      return fetchSitemapJobs(listing);
    case 'html': {
      if (!resolved.selectors) throw new Error('html adapter has no selectors; re-probe this portal');
      return fetchWithSelectors(resolved.selectors, listing);
    }
    default:
      throw new Error(`unknown adapter: ${resolved.adapter as string}`);
  }
}

export { detectAts, fetchAts } from './ats.js';
