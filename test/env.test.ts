import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from '../src/env.js';

async function envFile(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tja-env-'));
  const file = join(dir, '.env');
  await writeFile(file, content, 'utf8');
  return file;
}

test('a .env file is loaded into the environment', async () => {
  const file = await envFile('TJA_TEST_TOKEN=abc123\nTJA_TEST_CHAT=-100999\n');
  loadEnvFile(file);

  assert.equal(process.env.TJA_TEST_TOKEN, 'abc123');
  assert.equal(process.env.TJA_TEST_CHAT, '-100999');
});

test('quotes, export prefixes and inline comments are handled', async () => {
  const file = await envFile(
    ['TJA_Q1="quoted value"', "TJA_Q2='single'", 'export TJA_Q3=plain', 'TJA_Q4=value   # a comment', ''].join('\n'),
  );
  loadEnvFile(file);

  assert.equal(process.env.TJA_Q1, 'quoted value');
  assert.equal(process.env.TJA_Q2, 'single');
  assert.equal(process.env.TJA_Q3, 'plain');
  assert.equal(process.env.TJA_Q4, 'value');
});

test('real environment variables win over the file', async () => {
  process.env.TJA_PRESET = 'from-env';
  const file = await envFile('TJA_PRESET=from-file\n');
  loadEnvFile(file);

  assert.equal(process.env.TJA_PRESET, 'from-env');
  delete process.env.TJA_PRESET;
});

test('a missing .env is not an error', () => {
  const result = loadEnvFile('/nonexistent/path/.env');
  assert.equal(result.loaded, 0);
});

test('malformed lines are ignored without throwing', async () => {
  const file = await envFile('this is not an assignment\n=== \n\nTJA_GOOD=yes\n');
  loadEnvFile(file);
  assert.equal(process.env.TJA_GOOD, 'yes');
});

test('an empty value is preserved as empty, not "undefined"', async () => {
  const file = await envFile('TJA_EMPTY=\n');
  loadEnvFile(file);
  assert.equal(process.env.TJA_EMPTY, '');
});
