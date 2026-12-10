import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The Cloudflare Worker imports the same domain code as the Node worker, so a
 * stray `node:fs` anywhere in that graph breaks `wrangler deploy` instead of a
 * test. This walks the real import graph from the Worker entry point and pins
 * exactly what it is allowed to reach.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY = 'worker/index.ts';

/** Bare specifiers the Workers runtime (or the bundler) provides. */
const ALLOWED_BARE = new Set(['cheerio', 'cheerio/slim', 'cloudflare:workers']);

// Deep enough for the adapters, shallow enough to stay fast.
const MAX_FILES = 80;

function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /(?:^|\n)\s*import\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?:[^'"]*?\sfrom\s*)['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) found.push(match[1]);
    }
  }
  return found;
}

async function walk(entry: string): Promise<{ files: Set<string>; bare: Set<string>; node: Map<string, string[]> }> {
  const files = new Set<string>();
  const bare = new Set<string>();
  const node = new Map<string, string[]>();
  const queue = [entry];

  while (queue.length > 0 && files.size < MAX_FILES) {
    const file = queue.shift() as string;
    if (files.has(file)) continue;
    files.add(file);

    const source = await readFile(path.join(ROOT, file), 'utf8');
    for (const spec of specifiers(source)) {
      if (spec.startsWith('node:') || spec === 'fs' || spec === 'path' || spec === 'http') {
        node.set(file, [...(node.get(file) ?? []), spec]);
        continue;
      }
      if (spec.startsWith('.')) {
        const resolved = path
          .relative(ROOT, path.resolve(ROOT, path.dirname(file), spec))
          .replace(/\.js$/, '.ts');
        if (!resolved.includes('node_modules')) queue.push(resolved);
        continue;
      }
      bare.add(spec);
    }
  }

  return { files, bare, node: node as Map<string, string[]> };
}

test('the Worker import graph contains no Node built-ins', async () => {
  const { node } = await walk(ENTRY);
  const offenders = [...node.entries()].map(([file, specs]) => `${file}: ${specs.join(', ')}`);
  assert.deepEqual(offenders, [], `cloudflare:workers has no ${[...node.values()].flat().join(', ')}`);
});

test('the Worker import graph only uses dependencies that exist on Workers', async () => {
  const { bare } = await walk(ENTRY);
  const unexpected = [...bare].filter((spec) => !ALLOWED_BARE.has(spec));
  assert.deepEqual(unexpected, [], 'unexpected bare imports');
});

test('the Worker really reuses the domain layer', async () => {
  const { files } = await walk(ENTRY);
  for (const shared of ['src/format.ts', 'src/normalize.ts', 'src/adapters/index.ts', 'src/probe.ts', 'src/sha1.ts']) {
    assert.ok(files.has(shared), `${shared} should be reachable from ${ENTRY}`);
  }
});

test('Node-only modules stay out of the Worker graph', async () => {
  const { files } = await walk(ENTRY);
  for (const nodeOnly of ['src/store.ts', 'src/outbox.ts', 'src/lock.ts', 'src/health.ts', 'src/config.ts', 'src/index.ts']) {
    assert.ok(!files.has(nodeOnly), `${nodeOnly} must not be reachable from ${ENTRY}`);
  }
});
