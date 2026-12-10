import { fetchJson } from '../http.js';
import type { AdapterName, RawJob, ResolvedConfig } from '../types.js';
import { host, firstSegment } from './util.js';
import { htmlToText, parsePostedAt } from '../normalize.js';

export interface DetectResult {
  adapter: AdapterName;
  token?: string;
  site?: string;
  listingUrl?: string;
}

/**
 * Hostname fingerprints. This is the cheapest, most reliable signal we have:
 * roughly two thirds of real career pages are one of these boards.
 */
export function detectAts(u: URL): DetectResult | null {
  const h = host(u);
  const seg0 = firstSegment(u);

  // Greenhouse
  if (/(^|\.)greenhouse\.io$/.test(h) && /^(job-)?boards?\./.test(h)) {
    if (seg0) return { adapter: 'greenhouse', token: seg0, listingUrl: `https://boards.greenhouse.io/${seg0}` };
  }
  // Lever
  if (/(^|\.)lever\.co$/.test(h) && h.startsWith('jobs.')) {
    if (seg0) return { adapter: 'lever', token: seg0, listingUrl: `https://jobs.lever.co/${seg0}` };
  }
  // Ashby
  if (/(^|\.)ashbyhq\.com$/.test(h) && h.startsWith('jobs.')) {
    if (seg0) return { adapter: 'ashby', token: seg0, listingUrl: `https://jobs.ashbyhq.com/${seg0}` };
  }
  // Workable (hosted page or apex-style tenant domain)
  if (h === 'apply.workable.com' && seg0) {
    return { adapter: 'workable', token: seg0, listingUrl: `https://apply.workable.com/${seg0}/` };
  }
  if (h.endsWith('.workable.com') && h !== 'www.workable.com' && !h.startsWith('apply.') && !h.startsWith('jobs.')) {
    const token = h.split('.')[0] as string;
    return { adapter: 'workable', token, listingUrl: `https://${token}.workable.com/` };
  }
  // SmartRecruiters
  if (/^(careers|jobs)\.smartrecruiters\.com$/.test(h) && seg0) {
    return { adapter: 'smartrecruiters', token: seg0, listingUrl: `https://careers.smartrecruiters.com/${seg0}` };
  }
  // Recruitee
  if (h.endsWith('.recruitee.com') && h !== 'www.recruitee.com') {
    const token = h.split('.')[0] as string;
    return { adapter: 'recruitee', token, listingUrl: `https://${token}.recruitee.com/` };
  }
  // Workday  ({tenant}.wd1.myworkdayjobs.com/{locale?}/{site}/...)
  const wd = /^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/i.exec(h);
  if (wd) {
    const tenant = wd[1] as string;
    const segs = u.pathname.split('/').filter(Boolean);
    let site = segs[0] ?? 'External';
    if (/^[a-z]{2}-[A-Z]{2}$/.test(site) && segs[1]) site = segs[1];
    if (/^job$/i.test(site) || /^login$/i.test(site)) site = segs[1] ?? 'External';
    return {
      adapter: 'workday',
      token: tenant,
      site,
      listingUrl: `https://${h}/${segs[0] && /^[a-z]{2}-[A-Z]{2}$/.test(segs[0]) ? `${segs[0]}/` : ''}${site}`,
    };
  }

  return null;
}

export async function fetchAts(r: ResolvedConfig): Promise<RawJob[]> {
  switch (r.adapter) {
    case 'greenhouse':
      return greenhouse(r);
    case 'lever':
      return lever(r);
    case 'ashby':
      return ashby(r);
    case 'workable':
      return workable(r);
    case 'smartrecruiters':
      return smartrecruiters(r);
    case 'recruitee':
      return recruitee(r);
    case 'workday':
      return workday(r);
    default:
      throw new Error(`Not an ATS adapter: ${r.adapter}`);
  }
}

/* ------------------------------- Mappers ---------------------------------- */
/* Pure functions over the ATS payloads. Kept separate from fetching so they
   can be tested without network access, and so a payload change is an
   obvious one-line fix instead of a mysterious empty scrape.               */

export interface GhJob {
  id: number;
  title: string;
  absolute_url: string;
  updated_at?: string;
  location?: { name?: string };
  offices?: Array<{ name?: string }>;
  departments?: Array<{ name?: string }>;
  content?: string;
}

export function mapGreenhouse(data: { jobs?: GhJob[] }): RawJob[] {
  return (data.jobs ?? []).map((j) => ({
    title: j.title,
    url: j.absolute_url,
    location: j.location?.name || j.offices?.map((o) => o.name).filter(Boolean).join(' | ') || undefined,
    department: j.departments?.map((d) => d.name).filter(Boolean).join(', ') || undefined,
    description: j.content ? htmlToText(j.content) : undefined,
    postedAt: j.updated_at ? parsePostedAt(j.updated_at) : undefined,
    externalId: String(j.id),
  }));
}

export interface LeverJob {
  id: string;
  text: string;
  hostedUrl: string;
  createdAt?: number;
  descriptionPlain?: string;
  workplaceType?: string;
  categories?: { location?: string; team?: string; commitment?: string; department?: string };
}

export function mapLever(data: LeverJob[] | { data?: LeverJob[] }): RawJob[] {
  const jobs = Array.isArray(data) ? data : (data.data ?? []);
  return jobs.map((j) => ({
    title: j.text,
    url: j.hostedUrl,
    location: j.categories?.location,
    department: j.categories?.team || j.categories?.department,
    employmentType: j.categories?.commitment,
    remote: (j.workplaceType ?? '').toLowerCase() === 'remote' || undefined,
    description: j.descriptionPlain,
    postedAt: j.createdAt ? parsePostedAt(j.createdAt) : undefined,
    externalId: j.id,
  }));
}

export interface AshbyJob {
  id: string;
  title: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string }>;
  jobUrl: string;
  department?: string;
  team?: string;
  employmentType?: string;
  publishedAt?: string;
  isRemote?: boolean;
  descriptionPlain?: string;
  descriptionHtml?: string;
  compensation?: { compensationTierSummary?: string; scrapeableCompensationSalarySummary?: string };
}

export function mapAshby(data: { jobs?: AshbyJob[] }): RawJob[] {
  return (data.jobs ?? []).map((j) => {
    const extra = (j.secondaryLocations ?? []).map((x) => x.location).filter(Boolean) as string[];
    const loc = [j.location, ...extra].filter(Boolean).join(' | ');
    return {
      title: j.title,
      url: j.jobUrl,
      location: loc || undefined,
      department: j.department || j.team,
      employmentType: j.employmentType,
      remote: j.isRemote || undefined,
      salary: j.compensation?.compensationTierSummary || j.compensation?.scrapeableCompensationSalarySummary,
      description: j.descriptionPlain || (j.descriptionHtml ? htmlToText(j.descriptionHtml) : undefined),
      postedAt: j.publishedAt ? parsePostedAt(j.publishedAt) : undefined,
      externalId: j.id,
    };
  });
}

export interface WorkableJob {
  shortcode: string;
  title: string;
  url?: string;
  shortlink?: string;
  department?: string;
  created_at?: string;
  telecommuting?: boolean;
  location?: { city?: string; region?: string; country?: string; location_str?: string };
  description?: string;
}

export function mapWorkable(data: { jobs?: WorkableJob[] }, token: string): RawJob[] {
  return (data.jobs ?? []).map((j) => {
    const l = j.location;
    const loc = l?.location_str || [l?.city, l?.region, l?.country].filter(Boolean).join(', ');
    return {
      title: j.title,
      url: j.url || j.shortlink || `https://apply.workable.com/${token}/j/${j.shortcode}/`,
      location: loc || undefined,
      department: j.department,
      remote: j.telecommuting || undefined,
      description: j.description ? htmlToText(j.description) : undefined,
      postedAt: j.created_at ? parsePostedAt(j.created_at) : undefined,
      externalId: j.shortcode,
    };
  });
}

export interface SrPosting {
  id: string;
  name: string;
  ref?: string;
  releasedDate?: string;
  location?: { city?: string; region?: string; country?: string; remote?: boolean };
  department?: { label?: string };
  typeOfEmployment?: { label?: string };
}

export function mapSmartRecruiters(data: { content?: SrPosting[] }, token: string): RawJob[] {
  return (data.content ?? []).map((p) => {
    const loc = [p.location?.city, p.location?.region, p.location?.country].filter(Boolean).join(', ');
    return {
      title: p.name,
      url: p.ref || `https://jobs.smartrecruiters.com/${token}/${p.id}`,
      location: loc || undefined,
      department: p.department?.label,
      employmentType: p.typeOfEmployment?.label,
      remote: p.location?.remote || undefined,
      postedAt: p.releasedDate ? parsePostedAt(p.releasedDate) : undefined,
      externalId: p.id,
    };
  });
}

export interface RecruiteeOffer {
  id: number;
  title: string;
  careers_url?: string;
  careers_apply_url?: string;
  city?: string;
  country_code?: string;
  department?: string;
  employment_type_code?: string;
  created_at?: string;
  remote?: boolean;
  description?: string;
}

export function mapRecruitee(data: { offers?: RecruiteeOffer[] }, token: string): RawJob[] {
  return (data.offers ?? []).map((o) => ({
    title: o.title,
    url: o.careers_url || o.careers_apply_url || `https://${token}.recruitee.com/`,
    location: [o.city, o.country_code].filter(Boolean).join(', ') || undefined,
    department: o.department,
    employmentType: o.employment_type_code,
    remote: o.remote || undefined,
    description: o.description ? htmlToText(o.description) : undefined,
    postedAt: o.created_at ? parsePostedAt(o.created_at) : undefined,
    externalId: String(o.id),
  }));
}

export interface WdPosting {
  title: string;
  externalPath: string;
  locationsText?: string;
  postedOn?: string;
  bulletFields?: string[];
}

export function mapWorkday(data: { jobPostings?: WdPosting[] }, origin: string): RawJob[] {
  return (data.jobPostings ?? []).map((p) => {
    const idPart = p.externalPath.split('/').filter(Boolean).pop() ?? p.externalPath;
    return {
      title: p.title,
      url: `${origin}${p.externalPath.startsWith('/') ? '' : '/'}${p.externalPath}`,
      location: p.locationsText,
      postedAt: p.postedOn ? parsePostedAt(p.postedOn.replace(/^posted\s+/i, '')) : undefined,
      externalId: idPart,
    };
  });
}

/* -------------------------------- Fetchers -------------------------------- */

async function greenhouse(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('greenhouse: missing board token');
  const api = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(r.token)}/jobs?content=true`;
  return mapGreenhouse(await fetchJson<{ jobs?: GhJob[] }>(api, { timeoutMs: 25000 }));
}

async function lever(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('lever: missing board token');
  const api = `https://api.lever.co/v0/postings/${encodeURIComponent(r.token)}?mode=json`;
  return mapLever(await fetchJson<LeverJob[] | { data?: LeverJob[] }>(api, { timeoutMs: 25000 }));
}

async function ashby(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('ashby: missing board token');
  const api = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(r.token)}?includeCompensation=true`;
  return mapAshby(await fetchJson<{ jobs?: AshbyJob[] }>(api, { timeoutMs: 25000 }));
}

async function workable(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('workable: missing account token');
  const api = `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(r.token)}?details=true`;
  return mapWorkable(await fetchJson<{ jobs?: WorkableJob[] }>(api, { timeoutMs: 25000 }), r.token);
}

async function smartrecruiters(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('smartrecruiters: missing company id');
  const out: RawJob[] = [];
  for (let offset = 0; offset < 300; offset += 100) {
    const api = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(r.token)}/postings?limit=100&offset=${offset}`;
    const data = await fetchJson<{ content?: SrPosting[]; totalFound?: number }>(api, { timeoutMs: 25000 });
    out.push(...mapSmartRecruiters(data, r.token as string));
    const batch = data.content ?? [];
    if (batch.length < 100) break;
    if (data.totalFound !== undefined && offset + 100 >= data.totalFound) break;
  }
  return out;
}

async function recruitee(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token) throw new Error('recruitee: missing company token');
  const api = `https://${encodeURIComponent(r.token)}.recruitee.com/api/offers/`;
  return mapRecruitee(await fetchJson<{ offers?: RecruiteeOffer[] }>(api, { timeoutMs: 25000 }), r.token);
}

async function workday(r: ResolvedConfig): Promise<RawJob[]> {
  if (!r.token || !r.site) throw new Error('workday: missing tenant/site');
  const origin = new URL(r.listingUrl ?? `https://${r.token}.wd1.myworkdayjobs.com/`).origin;
  const h = new URL(origin).hostname.toLowerCase();
  const api = `https://${h}/wday/cxs/${encodeURIComponent(r.token)}/${encodeURIComponent(r.site)}/jobs`;
  const out: RawJob[] = [];

  for (let page = 0; page < 5; page++) {
    const offset = page * 20;
    const data = await fetchJson<{ total?: number; jobPostings?: WdPosting[] }>(api, {
      method: 'POST',
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: '' }),
      timeoutMs: 25000,
      headers: { accept: 'application/json' },
    });
    out.push(...mapWorkday(data, origin));
    const batch = data.jobPostings ?? [];
    if (batch.length < 20) break;
    if (data.total !== undefined && offset + 20 >= data.total) break;
  }
  return out;
}
