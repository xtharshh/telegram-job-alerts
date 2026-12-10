import type { RawJob, SelectorConfig } from '../types.js';
import type { ListingResult } from './jsonld.js';
import { fetchText } from '../http.js';
import { robotsAllows } from '../robots.js';
import type { CheerioAPI } from 'cheerio/slim';
import { collapse, decodeEntities, load, looksLikeJobPageUrl, safeSlice } from './util.js';

type Sel = ReturnType<CheerioAPI>;
import { stripHtml } from '../normalize.js';

const NAV_WORDS = /^(home|about|contact|login|sign in|register|privacy|terms|blog|press|careers?|jobs?|all jobs|view all|see all|back|next|previous|menu|search|apply now)$/i;

const DEFAULT_LOCATION_SELECTORS = [
  '[class*="location" i]',
  '[class*="loc" i]',
  '[class*="city" i]',
  '[class*="place" i]',
  '[data-testid*="location" i]',
];
const DEFAULT_DEPT_SELECTORS = [
  '[class*="department" i]',
  '[class*="dept" i]',
  '[class*="team" i]',
  '[class*="category" i]',
  '[class*="function" i]',
];
const DEFAULT_TITLE_SELECTORS = ['h1', 'h2', 'h3', 'h4', '[class*="title" i]', '[class*="role" i]', '[class*="position" i]'];

/* ------------------------------ selector mode ------------------------------ */

export async function fetchWithSelectors(
  cfg: SelectorConfig,
  listingUrl: string,
  opts: { etag?: string } = {},
): Promise<ListingResult> {
  const jobs: RawJob[] = [];
  let url: string | undefined = listingUrl;
  const maxPages = Math.min(cfg.pagination?.maxPages ?? 1, 5);

  let etag: string | undefined;

  for (let page = 0; page < maxPages && url; page++) {
    if (!(await robotsAllows(url))) break;
    const res = await fetchText(url, {
      timeoutMs: 20000,
      ...(page === 0 && opts.etag ? { headers: { 'if-none-match': opts.etag } } : {}),
    });

    if (page === 0 && res.status === 304) {
      return { jobs: [], notModified: true, ...(opts.etag ? { etag: opts.etag } : {}) };
    }
    if (!res.ok) {
      if (page === 0) throw new Error(`HTTP ${res.status} from ${url}`);
      break;
    }
    if (page === 0 && res.etag) etag = res.etag;

    const found = extractFromHtml(res.body, res.url, cfg);
    if (found.length === 0 && page === 0) {
      throw new Error(`item selector matched nothing: ${cfg.item}`);
    }
    jobs.push(...found);

    url = nextPageUrl(load(res.body), cfg, res.url, page);
  }

  return { jobs: dedupe(jobs), notModified: false, ...(etag ? { etag } : {}) };
}

/** One page of a selector-driven scrape. Split out so `probe` can reuse a fetched page. */
export function extractFromHtml(html: string, baseUrl: string, cfg: SelectorConfig): RawJob[] {
  const $ = load(html);
  const jobs: RawJob[] = [];

  let cards;
  try {
    cards = $(cfg.item);
  } catch {
    throw new Error(`invalid item selector: ${cfg.item}`);
  }

  cards.each((_, el) => {
    const card = $(el);
    const title = pick(card, cfg.title);
    const href = card.find(cfg.url).first().attr('href') ?? card.attr('href');
    if (!title || !href) return;
    let abs: string;
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(abs)) return;

    jobs.push({
      title,
      url: abs,
      location: cfg.location
        ? pick(card, cfg.location)
        : pick(card, DEFAULT_LOCATION_SELECTORS.join(', ')),
      department: cfg.department
        ? pick(card, cfg.department)
        : pick(card, DEFAULT_DEPT_SELECTORS.join(', ')),
      postedAt: cfg.postedAt ? pick(card, cfg.postedAt) : dateFromElement(card),
    });
  });

  return jobs;
}

function pick(scope: Sel, selector: string): string | undefined {
  for (const sel of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
    try {
      const el = scope.find(sel).first();
      if (el.length > 0) {
        const t = collapse(decodeEntities(el.text()));
        if (t) return safeSlice(t, 140);
      }
      // The card itself can match (e.g. title selector "a" when card is the <a>).
      if (scope.is(sel)) {
        const t = collapse(decodeEntities(scope.text()));
        if (t) return safeSlice(t, 140);
      }
    } catch {
      /* selector from config might be invalid; skip it */
    }
  }
  return undefined;
}

function dateFromElement(card: Sel): string | undefined {
  const dt = card.find('time').first();
  if (dt.length > 0) {
    const attr = dt.attr('datetime');
    if (attr) return attr;
    const text = collapse(dt.text());
    if (text) return text;
  }
  const withDate = card.find('[class*="date" i], [class*="posted" i], [class*="ago" i]').first();
  if (withDate.length > 0) {
    const t = collapse(withDate.text());
    if (t) return t;
  }
  return undefined;
}

function nextPageUrl($: ReturnType<typeof load>, cfg: SelectorConfig, base: string, page: number): string | undefined {
  const p = cfg.pagination;
  if (!p) return undefined;

  if (p.type === 'next') {
    const sel = p.selector ?? 'a[rel="next"], a[class*="next" i], a[aria-label*="next" i]';
    const href = $(sel).first().attr('href');
    if (!href) return undefined;
    try {
      const abs = new URL(href, base).toString();
      return abs === base ? undefined : abs;
    } catch {
      return undefined;
    }
  }

  const param = p.param ?? 'page';
  const u = new URL(base);
  u.searchParams.set(param, String(page + 2));
  return u.toString();
}

/* --------------------------- auto-detect mode ----------------------------- */

interface Group {
  count: number;
  tag: string;
  token: string;
  sample: string[];
  jobish: number;
}

/**
 * Finds the repeating structure that looks like a job list, and writes a
 * selectors config for it. Works on a surprising share of hand-rolled
 * career pages, and the result is stored so this only runs once per portal.
 */
export function autoDetectSelectors($: ReturnType<typeof load>, pageUrl: string): SelectorConfig | null {
  const groups = new Map<string, Group>();

  $('a[href]').each((_, el) => {
    const $a = $(el);
    const href = $a.attr('href') ?? '';
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) return;

    const text = collapse($a.text());
    if (text.length < 4 || text.length > 140) return;
    if (NAV_WORDS.test(text)) return;

    let abs: string;
    try {
      abs = new URL(href, pageUrl).toString();
    } catch {
      return;
    }
    // A link that points back at its own listing page is navigation, not a job.
    if (stripQuery(abs) === stripQuery(pageUrl)) return;

    const container = findContainer($a);
    if (!container) return;

    const sig = signatureOf(container);
    if (!sig) return;

    const key = `${sig.tag}|${sig.token}`;
    const g = groups.get(key) ?? { count: 0, tag: sig.tag, token: sig.token, sample: [], jobish: 0 };
    g.count += 1;
    if (g.sample.length < 6) g.sample.push(text);
    if (looksLikeJobPageUrl(abs)) g.jobish += 1;
    groups.set(key, g);
  });

  let best: Group | undefined;
  let bestScore = 0;
  for (const g of groups.values()) {
    if (g.count < 3) continue;
    const avgLen = g.sample.reduce((n, s) => n + s.length, 0) / Math.max(g.sample.length, 1);
    if (avgLen < 6 || avgLen > 90) continue;
    // Repetition is the signal; job-looking URLs are a strong bonus.
    const score = g.count * (1 + g.jobish / Math.max(g.count, 1));
    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  if (!best) return null;

  const item = best.token ? `${best.tag}[class*="${best.token}"]` : best.tag === 'div' ? null : best.tag;
  if (!item) return null;

  const pagination = detectPagination($);

  return {
    item,
    title: DEFAULT_TITLE_SELECTORS.join(', '),
    url: 'a[href]',
    ...(pagination ? { pagination } : {}),
  };
}

function detectPagination($: ReturnType<typeof load>): SelectorConfig['pagination'] | undefined {
  const nextSelectors = ['a[rel="next"]', 'a[class*="next" i]', 'a[aria-label*="next" i]', 'li.next a'];
  for (const sel of nextSelectors) {
    const href = $(sel).first().attr('href');
    if (href && /^https?:|^\//.test(href)) return { type: 'next', selector: sel, maxPages: 3 };
  }
  const pageLinks = $('a[href*="page="]').length;
  if (pageLinks > 0) return { type: 'page', param: 'page', maxPages: 3 };
  return undefined;
}

function findContainer($a: Sel): Sel | null {
  const preferred = $a.closest('li, article, tr, section');
  if (preferred.length > 0) return preferred.first();
  const priced = $a.closest('div, dd, p');
  if (priced.length > 0) {
    // Walk up while the parent holds only this one child (wrapper soup).
    let node = priced.first();
    for (let i = 0; i < 3 && node.parent().children().length === 1; i++) {
      const parent = node.parent();
      if (!parent || parent.is('body, html')) break;
      node = parent;
    }
    return node;
  }
  return $a.parent().length > 0 ? $a.parent() : null;
}

function signatureOf(node: Sel): { tag: string; token: string } | null {
  const tag = String(node.prop('tagName') ?? '').toLowerCase();
  if (!tag) return null;
  const className = String(node.attr('class') ?? '');
  const tokens = className
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !/^(col|row|d-|text-|mb-|mt-|p-|m-|flex|grid|w-|h-|justify|items|gap)/.test(t))
    .filter((t) => !/^[a-z]{1,2}\d+$/i.test(t));

  if (tokens.length === 0) {
    return ['li', 'article', 'tr', 'section'].includes(tag) ? { tag, token: '' } : null;
  }

  // Strip css-module / styled-components hashes: JobCard_root__a1B2c -> JobCard_root
  const stable = tokens
    .map((t) => t.replace(/__[A-Za-z0-9-]{4,}$/, '').replace(/_[A-Za-z0-9]{5,}$/, ''))
    .filter((t) => t.length >= 3)[0];

  if (!stable) return null;
  return { tag, token: stable };
}

function stripQuery(u: string): string {
  try {
    const url = new URL(u);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return u;
  }
}

function dedupe(jobs: RawJob[]): RawJob[] {
  const seen = new Set<string>();
  return jobs.filter((j) => {
    if (seen.has(j.url)) return false;
    seen.add(j.url);
    return true;
  });
}

export { stripHtml };
