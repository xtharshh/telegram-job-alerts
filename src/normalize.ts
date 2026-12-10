import { createHash } from 'node:crypto';
import type { Job, RawJob } from './types.js';

const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'gclid', 'fbclid', 'msclkid', 'yclid', 'igshid', 'ref', 'referrer', 'source',
  'gh_src', 'gh_jid', 'lever-source', 'lever-origin', 'lever-via', 'ashby_jid',
  'trk', 'trackingId', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'spm', 'from',
];

export function collapse(s: string | undefined | null): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

export function stripHtml(html: string | undefined | null): string {
  if (!html) return '';
  return collapse(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6])>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

export function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘',
    ldquo: '“', rdquo: '”', bull: '•', middot: '·',
  };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeFromCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCode(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => named[String(n).toLowerCase()] ?? m);
}

function safeFromCode(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** Absolute, de-tracked, stable form of a job URL. Used for dedupe. */
export function canonicalUrl(raw: string, base?: string): string {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return raw.trim();
  }
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) {
    u.port = '';
  }
  for (const p of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.includes(p) || p.toLowerCase().startsWith('utm_')) u.searchParams.delete(p);
  }
  // A trailing slash on a path with no query is not meaningful.
  let path = u.pathname.replace(/\/+$/, '');
  if (path === '') path = '/';
  u.pathname = path;
  const q = u.searchParams.toString();
  return `${u.protocol}//${u.host}${u.pathname}${q ? `?${q}` : ''}`;
}

export function hashKey(parts: Array<string | undefined>): string {
  const material = parts.map((p) => normalizeForHash(p)).join('|');
  return createHash('sha1').update(material).digest('hex').slice(0, 20);
}

function normalizeForHash(s: string | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Dedupe key. Prefers the portal's own id (stable across wording changes),
 * then the canonical URL, then a content fingerprint.
 */
export function jobKey(portalId: string, job: RawJob): string {
  if (job.externalId && job.externalId.trim() !== '') {
    return hashKey([portalId, 'ext', job.externalId]);
  }
  if (job.url) {
    return hashKey([portalId, 'url', canonicalUrl(job.url)]);
  }
  return hashKey([portalId, 'fp', job.title, job.company, job.location]);
}

const REMOTE_RE = /\b(remote|fully remote|work from home|wfh|anywhere|distributed|telecommut\w*|virtual)\b/i;
const HYBRID_RE = /\bhybrid\b/i;

export function detectRemote(location?: string, title?: string, description?: string): boolean {
  if (location && REMOTE_RE.test(location)) return true;
  if (title && REMOTE_RE.test(title)) return true;
  if (!location && description) {
    const head = description.slice(0, 400);
    if (REMOTE_RE.test(head) && !HYBRID_RE.test(head)) return true;
  }
  return false;
}

/** Boilerplate that shows up in scraped titles and looks like garbage in Telegram. */
export function cleanTitle(raw: string, company?: string): string {
  let t = collapse(decodeEntities(stripHtml(raw)));
  t = t.replace(/^(new|hot|urgent|apply now|hiring now)\s*[!:•\-–]\s*/i, '');
  // Strip job-board furniture that adds nothing: "| Careers", "- Job Board", ...
  t = t.replace(/\s*[|·•\-–]\s*(careers?|jobs?|job board|apply now|hiring|openings?)\s*$/i, '');
  if (company) {
    t = t.replace(new RegExp(`\\s*[-–|]\\s*${escapeRe(company)}\\s*$`, 'i'), '');
  }
  t = t.replace(/\s*\((m\/f\/d|m\/w\/d|all genders)\)\s*$/i, '');
  t = t.replace(/\s*[-–]\s*$/, '');
  return collapse(t);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanLocation(raw?: string): string | undefined {
  if (!raw) return undefined;
  const l = collapse(decodeEntities(stripHtml(raw)))
    .replace(/^(location|office)\s*[:|-]\s*/i, '')
    .trim();
  if (l === '' || /^(n\/a|na|none|unknown|-)$/i.test(l)) return undefined;
  return l.length > 80 ? `${l.slice(0, 77)}…` : l;
}

/** Turn whatever the portal gave us into an ISO date. */
export function parsePostedAt(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') {
    // Heuristic: seconds vs milliseconds.
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const s = String(raw).trim();
  if (/^\d{10}$/.test(s)) return parsePostedAt(parseInt(s, 10));
  if (/^\d{13}$/.test(s)) return parsePostedAt(parseInt(s, 10));

  const rel = /(\d+)\s*(minute|hour|day|week|month)s?\s+ago/i.exec(s);
  if (rel) {
    const n = parseInt(rel[1] ?? '0', 10);
    const unit = (rel[2] ?? '').toLowerCase();
    const mult: Record<string, number> = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 604800e3, month: 2592e6 };
    return new Date(Date.now() - n * (mult[unit] ?? 0)).toISOString();
  }
  if (/^(just now|today|moments ago)$/i.test(s)) return new Date().toISOString();
  if (/^yesterday$/i.test(s)) return new Date(Date.now() - 86400e3).toISOString();

  const d = new Date(s);
  if (!isNaN(d.getTime()) && d.getFullYear() > 1990 && d.getFullYear() < 2100) return d.toISOString();
  return undefined;
}

/** Feeds that hand us HTML-escaped markup (Greenhouse does) need decoding first. */
export function htmlToText(raw: string | undefined | null): string {
  if (!raw) return '';
  return stripHtml(decodeEntities(raw));
}

function money(n: number): string {
  if (!isFinite(n)) return '';
  // en-IN grouping reads correctly for ₹ and is still unambiguous for $/€.
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(n);
}

/**
 * schema.org MonetaryAmount appears in several shapes in the wild:
 *   {currency, value: 100}
 *   {currency, value: {minValue, maxValue, unitText}}
 *   {currency, minValue, maxValue}
 */
export function formatSalary(amount: unknown): string | undefined {
  if (amount === undefined || amount === null || amount === '') return undefined;
  if (typeof amount === 'string') return collapse(amount) || undefined;
  if (typeof amount !== 'object') return undefined;

  const a = amount as Record<string, unknown>;
  const currency = typeof a.currency === 'string' ? a.currency.toUpperCase() : '';
  let unit = typeof a.unitText === 'string' ? a.unitText.toLowerCase() : '';

  let min: number | undefined;
  let max: number | undefined;

  const value = a.value;
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    min = toNumber(v.minValue ?? v.value);
    max = toNumber(v.maxValue);
    if (typeof v.unitText === 'string') unit = v.unitText.toLowerCase();
  } else {
    min = toNumber(value ?? a.minValue);
    max = toNumber(a.maxValue);
  }

  if (min === undefined && max === undefined) return undefined;

  const suffix = unit ? ` / ${unit}` : '';
  const prefix = currency ? `${currency} ` : '';
  if (min !== undefined && max !== undefined && max !== min) {
    return `${prefix}${money(min)}–${money(max)}${suffix}`;
  }
  return `${prefix}${money(min ?? max ?? 0)}${suffix}`;
}

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[^0-9.]/g, ''));
    if (isFinite(n) && n > 0) return n;
  }
  return undefined;
}

export function humanAgo(iso?: string): string {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (isNaN(then)) return '';
  const diff = Date.now() - then;
  if (diff < 0) return 'just now';
  const mins = Math.floor(diff / 60e3);
  if (mins < 60) return mins <= 1 ? 'just now' : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

/** Final pass: normalise, clean, drop junk, dedupe within the batch. */
export function toJobs(portalId: string, company: string | undefined, raws: RawJob[], baseUrl?: string): Job[] {
  const out: Job[] = [];
  const seen = new Set<string>();

  for (const raw of raws) {
    const title = cleanTitle(raw.title ?? '');
    if (title.length < 2) continue;

    let url: string;
    try {
      url = canonicalUrl(raw.url, baseUrl);
      // Reject non-http(s) and bare fragments.
      if (!/^https?:\/\//i.test(url)) continue;
    } catch {
      continue;
    }

    const job: Job = {
      key: jobKey(portalId, { ...raw, url, title }),
      title,
      url,
      company: collapse(raw.company) || company,
      location: cleanLocation(raw.location),
      remote: raw.remote ?? detectRemote(raw.location ?? '', title, raw.description ?? ''),
      department: collapse(raw.department) || undefined,
      employmentType: collapse(raw.employmentType) || undefined,
      salary: raw.salary ? collapse(raw.salary) || undefined : undefined,
      description: raw.description ? htmlToText(raw.description).slice(0, 4000) : undefined,
      postedAt: parsePostedAt(raw.postedAt),
      externalId: raw.externalId,
    };

    if (seen.has(job.key)) continue;
    seen.add(job.key);
    out.push(job);
  }

  return out;
}

/** Company name guess from a domain, e.g. boards.greenhouse.io/acme -> Acme. */
export function guessCompanyFromUrl(url: string, token?: string): string | undefined {
  if (token && token.trim() !== '') return titleCase(token);
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|jobs|careers|job-boards|boards|apply)\./i, '');
    const first = host.split('.')[0] ?? '';
    if (!first || first === 'localhost') return undefined;
    if (/^(greenhouse|lever|ashbyhq|workable|smartrecruiters|recruitee|myworkdayjobs)$/i.test(first)) {
      return undefined;
    }
    return titleCase(first);
  } catch {
    return undefined;
  }
}

export function titleCase(s: string): string {
  return s
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'portal';
}
