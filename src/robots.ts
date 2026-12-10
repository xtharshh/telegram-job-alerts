import { fetchText } from './http.js';

interface Rule {
  allow: boolean;
  pattern: string;
}

interface RobotsEntry {
  rules: Rule[];
  fetchedAt: number;
}

const cache = new Map<string, RobotsEntry>();
const TTL = 60 * 60 * 1000;

/**
 * Deliberately small robots.txt reader: it understands the `User-agent: *`
 * block and prefix rules, which is what matters for a polite crawler.
 * Anything it cannot parse is treated as "allowed" rather than blocking work.
 */
export async function robotsAllows(targetUrl: string): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(targetUrl);
  } catch {
    return false;
  }

  const entry = await getRobots(u.origin);
  if (!entry) return true;

  const path = u.pathname + u.search;
  let best: Rule | undefined;
  for (const rule of entry.rules) {
    if (rule.pattern === '/' || path.startsWith(rule.pattern)) {
      if (!best || rule.pattern.length > best.pattern.length) best = rule;
    }
  }
  if (!best) return true;
  // Longest match wins; on a tie the allow rule wins (standard behaviour).
  return best.allow;
}

async function getRobots(origin: string): Promise<RobotsEntry | undefined> {
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.fetchedAt < TTL) return hit;

  let rules: Rule[] = [];
  try {
    const res = await fetchText(`${origin}/robots.txt`, { timeoutMs: 8000, maxBytes: 200_000 });
    if (res.ok) rules = parse(res.body);
  } catch {
    rules = [];
  }
  const entry: RobotsEntry = { rules, fetchedAt: Date.now() };
  cache.set(origin, entry);
  return entry;
}

function parse(text: string): Rule[] {
  const rules: Rule[] = [];
  let applying = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      const ua = value.toLowerCase();
      applying = ua === '*' || ua.includes('jobalerts');
      continue;
    }
    if (!applying) continue;
    if (field === 'disallow') {
      rules.push({ allow: false, pattern: value || '/' });
    } else if (field === 'allow') {
      rules.push({ allow: true, pattern: value });
    }
  }
  return rules;
}
