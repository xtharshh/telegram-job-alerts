import * as cheerio from 'cheerio/slim';
import type { RawJob } from '../types.js';
import { collapse, decodeEntities, formatSalary, stripHtml } from '../normalize.js';

export type Cheerio = cheerio.CheerioAPI;

export function load(html: string): Cheerio {
  return cheerio.load(html);
}

/** Detects the usual "this host is an ATS tenant" shapes from a URL. */
export function host(u: URL): string {
  return u.hostname.toLowerCase().replace(/^www\./, '');
}

export function firstSegment(u: URL): string | undefined {
  const seg = u.pathname.split('/').filter(Boolean)[0];
  return seg ? decodeURIComponent(seg) : undefined;
}

/** Pulls every schema.org/JobPosting out of a page's JSON-LD blocks. */
export function jobsFromJsonLd($: Cheerio, pageUrl: string): RawJob[] {
  const out: RawJob[] = [];

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text() || $(el).text();
    if (!raw || raw.trim() === '') return;
    const parsed = tryParseLoose(raw);
    for (const node of flatten(parsed)) {
      const job = jobFromNode(node, pageUrl);
      if (job) out.push(job);
    }
  });

  return out;
}

/** JSON.parse, but tolerant of trailing commas / stray HTML comments found in the wild. */
function tryParseLoose(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    /* fall through */
  }
  try {
    const cleaned = raw
      .replace(/^\s*<!--/, '')
      .replace(/-->\s*$/, '')
      .replace(/,\s*([}\]])/g, '$1')
      .trim();
    return JSON.parse(cleaned);
  } catch {
    return undefined;
  }
}

function flatten(node: unknown, depth = 0): any[] {
  if (depth > 6 || node === null || node === undefined) return [];
  if (Array.isArray(node)) return node.flatMap((n) => flatten(n, depth + 1));
  if (typeof node !== 'object') return [];
  const obj = node as Record<string, unknown>;
  const out: any[] = [obj];
  if (Array.isArray(obj['@graph'])) out.push(...flatten(obj['@graph'], depth + 1));
  if (Array.isArray(obj.itemListElement)) out.push(...flatten(obj.itemListElement, depth + 1));
  if (obj.item && typeof obj.item === 'object') out.push(...flatten(obj.item, depth + 1));
  return out;
}

function typesOf(node: any): string[] {
  const t = node?.['@type'];
  if (Array.isArray(t)) return t.map(String);
  return t ? [String(t)] : [];
}

export function jobFromNode(node: any, pageUrl: string): RawJob | undefined {
  if (!typesOf(node).some((t) => t.toLowerCase() === 'jobposting')) return undefined;

  const title = collapse(node.title ?? node.name ?? '');
  if (!title) return undefined;

  const loc = node.jobLocation;
  const locations = Array.isArray(loc) ? loc : loc ? [loc] : [];
  const parts: string[] = [];
  for (const l of locations) {
    const addr = l?.address ?? l;
    const bit = collapse(
      [addr?.addressLocality, addr?.addressRegion, addr?.addressCountry?.name ?? addr?.addressCountry]
        .filter(Boolean)
        .join(', '),
    );
    if (bit) parts.push(bit);
    else if (typeof l === 'string') parts.push(l);
  }
  const isRemote = String(node.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE';

  const org = node.hiringOrganization;
  const company = collapse(typeof org === 'string' ? org : org?.name ?? '');

  const salary = formatSalary(node.baseSalary);

  let url = '';
  if (typeof node.url === 'string') url = node.url;
  else if (typeof node.url === 'object' && node.url?.['@id']) url = String(node.url['@id']);
  else if (typeof node['@id'] === 'string' && /^https?:/.test(node['@id'])) url = node['@id'];
  if (!url) url = pageUrl;
  try {
    url = new URL(url, pageUrl).toString();
  } catch {
    /* keep whatever we got */
  }

  return {
    title,
    url,
    company: company || undefined,
    location: parts.length > 0 ? parts.join(' | ') : isRemote ? 'Remote' : undefined,
    remote: isRemote || undefined,
    department: collapse(node.occupationalCategory ?? node.industry ?? '') || undefined,
    employmentType: Array.isArray(node.employmentType)
      ? node.employmentType.join(', ')
      : node.employmentType
        ? String(node.employmentType)
        : undefined,
    salary,
    postedAt: node.datePosted ? String(node.datePosted) : undefined,
    description: typeof node.description === 'string' ? node.description : undefined,
  };
}

export function pageTitle($: Cheerio): string {
  return collapse($('meta[property="og:title"]').attr('content') ?? $('title').first().text() ?? '');
}

export function looksLikeJobPageUrl(href: string): boolean {
  return /(\/jobs?\/|\/careers?\/|\/positions?\/|\/openings?\/|\/vacanc|\/opportunit|\/job[-_]?detail|\/job\/)/i.test(
    href,
  );
}

export function safeSlice(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export { stripHtml, collapse, decodeEntities };
