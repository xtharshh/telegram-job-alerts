import { BlockedUrlError } from './errors.js';

/**
 * URL validation is injected rather than imported, so this module stays
 * runtime-agnostic:
 *   - Node installs the DNS-aware SSRF guard (src/net-guard.ts)
 *   - Cloudflare Workers installs nothing; the platform already refuses
 *     requests to private addresses
 */
export type UrlGuard = (url: string) => Promise<unknown>;

let urlGuard: UrlGuard | undefined;

export function setUrlGuard(guard: UrlGuard | undefined): void {
  urlGuard = guard;
}

/** Throws BlockedUrlError if the configured guard rejects this URL. */
export async function guardUrl(url: string): Promise<void> {
  if (urlGuard) await urlGuard(url);
}

const UA = process.env.USER_AGENT?.trim() || 'JobAlertsBot/0.1 (careers-page watcher; +https://github.com/xtharshh/telegram-job-alerts)';
const DEFAULT_TIMEOUT = Number(process.env.HTTP_TIMEOUT_MS ?? 20000);
const MAX_REDIRECTS = 5;

function isPermanent(err: unknown): boolean {
  const code = (err as { code?: string } | undefined)?.code ?? '';
  if (/^(ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CERT_|ERR_TLS|DEPTH_ZERO)/.test(code)) return true;
  const msg = err instanceof Error ? err.message : '';
  return /getaddrinfo|certificate|self.signed|SSL/i.test(msg);
}

export interface FetchResult {
  status: number;
  ok: boolean;
  url: string;
  body: string;
  contentType: string;
  etag?: string;
  lastModified?: string;
}

export interface FetchOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Only the generic adapters consult robots.txt; ATS API endpoints don't need it. */
  method?: 'GET' | 'POST';
  body?: string;
  /** Skip the SSRF guard (used for hardcoded, trusted API hosts). */
  trusted?: boolean;
  maxBytes?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Polite fetch: bounded redirects, timeout, retry on 429/5xx, size cap.
 * Redirects are followed manually so every hop gets the SSRF check.
 */
export async function fetchText(rawUrl: string, opts: FetchOptions = {}): Promise<FetchResult> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await followRedirects(rawUrl, opts);
    } catch (err) {
      // A blocked URL is a policy decision, not a transient fault: never retry.
      if (err instanceof BlockedUrlError) throw err;
      // A dead host or a bad domain will not fix itself in 800ms.
      if (isPermanent(err)) throw err;
      lastError = err;
      if (attempt === 2) break;
      await sleep(800 * 2 ** attempt + Math.random() * 300);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function followRedirects(startUrl: string, opts: FetchOptions): Promise<FetchResult> {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!opts.trusted) await guardUrl(url);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT);
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? 'GET',
        body: opts.body,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': UA,
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
          ...(opts.body ? { 'content-type': 'application/json' } : {}),
          ...opts.headers,
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return readBody(res, url, opts);
      url = new URL(loc, url).toString();
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after') ?? 0);
      if (hop < MAX_REDIRECTS && retryAfter > 0 && retryAfter <= 15) {
        await sleep(retryAfter * 1000);
        continue;
      }
    }
    return readBody(res, url, opts);
  }
  throw new Error(`Too many redirects starting at ${startUrl}`);
}

async function readBody(res: Response, url: string, opts: FetchOptions): Promise<FetchResult> {
  const cap = opts.maxBytes ?? 4_000_000;
  let body = '';
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        chunks.push(value);
        if (total >= cap) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
      }
    }
    body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  }
  return {
    status: res.status,
    ok: res.ok,
    url,
    body,
    contentType: res.headers.get('content-type') ?? '',
    etag: res.headers.get('etag') ?? undefined,
    lastModified: res.headers.get('last-modified') ?? undefined,
  };
}

/** JSON helper that never throws on a bad payload. */
export async function fetchJson<T = unknown>(url: string, opts: FetchOptions = {}): Promise<T> {
  const res = await fetchText(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new Error(`Response from ${url} was not JSON (content-type: ${res.contentType})`);
  }
}
