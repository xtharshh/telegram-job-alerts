import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSettings, loadPortals, savePortals, addPortal, removePortal, updatePortal, slug } from '../src/config.js';

const VALID_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawH';
const VALID_CHAT = '-1001234567890';

test('a complete configuration produces no problems', () => {
  const problems = validateSettings({
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_CHAT_ID: VALID_CHAT,
    ADMIN_USER_IDS: '12345678',
    POLL_INTERVAL_SEC: '600',
  } as NodeJS.ProcessEnv);

  assert.deepEqual(problems, []);
});

test('a malformed token is an error, not a silent failure', () => {
  const problems = validateSettings({ TELEGRAM_BOT_TOKEN: 'not-a-token', TELEGRAM_CHAT_ID: VALID_CHAT } as NodeJS.ProcessEnv);
  const error = problems.find((p) => p.key === 'TELEGRAM_BOT_TOKEN');
  assert.equal(error?.level, 'error');
});

test('missing token without DRY_RUN stops the boot', () => {
  const problems = validateSettings({ TELEGRAM_CHAT_ID: VALID_CHAT } as NodeJS.ProcessEnv);
  assert.ok(problems.some((p) => p.key === 'TELEGRAM_BOT_TOKEN' && p.level === 'error'));

  const dry = validateSettings({ TELEGRAM_CHAT_ID: VALID_CHAT, DRY_RUN: '1' } as NodeJS.ProcessEnv);
  assert.equal(dry.filter((p) => p.level === 'error').length, 0);
});

test('a token with nowhere to send is an error', () => {
  const problems = validateSettings({ TELEGRAM_BOT_TOKEN: VALID_TOKEN } as NodeJS.ProcessEnv);
  assert.ok(problems.some((p) => p.key === 'TELEGRAM_CHAT_ID' && p.level === 'error'));
});

test('chat ids are validated in every accepted form', () => {
  const good = validateSettings({
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_CHAT_ID: '-1001234567890,@my_channel,987654321',
    ADMIN_USER_IDS: '111',
  } as NodeJS.ProcessEnv);
  assert.equal(good.filter((p) => p.level === 'error').length, 0);

  const bad = validateSettings({
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_CHAT_ID: 'my channel',
  } as NodeJS.ProcessEnv);
  assert.ok(bad.some((p) => p.key === 'TELEGRAM_CHAT_ID' && p.level === 'error'));
});

test('an empty admin list is a warning, not a blocker', () => {
  const problems = validateSettings({
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_CHAT_ID: VALID_CHAT,
  } as NodeJS.ProcessEnv);
  const warn = problems.find((p) => p.key === 'ADMIN_USER_IDS');
  assert.equal(warn?.level, 'warn');
  assert.equal(problems.filter((p) => p.level === 'error').length, 0);
});

test('DRY_RUN alongside a real token is flagged', () => {
  const problems = validateSettings({
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
    TELEGRAM_CHAT_ID: VALID_CHAT,
    DRY_RUN: '1',
  } as NodeJS.ProcessEnv);
  assert.ok(problems.some((p) => p.key === 'DRY_RUN' && p.level === 'warn'));
});

test('portals file round-trips and rejects duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-cfg-'));
  process.env.PORTALS_FILE = join(dir, 'portals.json');
  const cfg = await import('../src/config.js');

  assert.deepEqual(await cfg.loadPortals(), [], 'missing file means no portals');

  const first = await cfg.addPortal({ id: 'acme', url: 'https://acme.com/careers', enabled: true });
  assert.equal(first.added, true);

  const duplicate = await cfg.addPortal({ id: 'acme-2', url: 'https://acme.com/careers/', enabled: true });
  assert.equal(duplicate.added, false, 'the same page with a trailing slash is a duplicate');

  const loaded = await cfg.loadPortals();
  assert.equal(loaded.length, 1);

  const updated = await cfg.updatePortal('acme', { name: 'Acme Corp' });
  assert.equal(updated?.name, 'Acme Corp');
  assert.equal((await cfg.loadPortals())[0]?.name, 'Acme Corp');

  assert.equal(await cfg.removePortal('acme'), true);
  assert.equal((await cfg.loadPortals()).length, 0);
});

test('a corrupted portals file fails loudly instead of silently emptying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-cfg-'));
  const file = join(dir, 'broken.json');
  await writeFile(file, '{ this is not json', 'utf8');
  process.env.PORTALS_FILE = file;

  await assert.rejects(() => loadPortals(), /Could not read/);
});

test('portal ids are urlsafe and stable', () => {
  assert.equal(slug('Acme Corp!!'), 'acme-corp');
  assert.equal(slug('---'), 'portal');
});

void loadPortals;
void savePortals;
void addPortal;
void updatePortal;
void removePortal;
