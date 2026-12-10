import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

function isPrivateIpv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  const [a, b] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const s = ip.toLowerCase();
  if (s === '::1' || s === '::') return true;
  if (s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd')) return true;
  if (s.startsWith('::ffff:')) return isPrivateIpv4(s.slice(7));
  return false;
}

/**
 * A URL comes from a user, so it is untrusted input. Refuse anything that
 * points inside the network we run in — this is what stops
 * "add this portal" from becoming a request to 169.254.169.254.
 */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  // Test-only escape hatch: the fixture servers in test/ live on 127.0.0.1.
  if (process.env.ALLOW_PRIVATE_HOSTS === '1') {
    try {
      return new URL(rawUrl);
    } catch {
      throw new BlockedUrlError(`Not a valid URL: ${rawUrl}`);
    }
  }

  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new BlockedUrlError(`Not a valid URL: ${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BlockedUrlError(`Only http(s) URLs are supported (got ${u.protocol})`);
  }
  // new URL() keeps the brackets on IPv6 literals: [::1] -> ::1
  const host = u.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BlockedUrlError('Refusing to scrape local/internal hosts.');
  }
  if (host === 'metadata.google.internal') {
    throw new BlockedUrlError('Refusing to scrape cloud metadata endpoints.');
  }

  const literal = isIP(host);
  if (literal === 4 && isPrivateIpv4(host)) throw new BlockedUrlError('Refusing to scrape private IP ranges.');
  if (literal === 6 && isPrivateIpv6(host)) throw new BlockedUrlError('Refusing to scrape private IP ranges.');

  if (!literal) {
    try {
      const results = await lookup(host, { all: true, verbatim: true });
      for (const r of results) {
        if (r.family === 4 && isPrivateIpv4(r.address)) {
          throw new BlockedUrlError(`${host} resolves to a private address; refusing.`);
        }
        if (r.family === 6 && isPrivateIpv6(r.address)) {
          throw new BlockedUrlError(`${host} resolves to a private address; refusing.`);
        }
      }
    } catch (err) {
      if (err instanceof BlockedUrlError) throw err;
      // DNS failure is a scrape failure, not a security one — let fetch report it.
    }
  }
  return u;
}
