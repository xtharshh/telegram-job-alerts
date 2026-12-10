import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstanceLock } from '../src/lock.js';

async function lockFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tja-lock-'));
  return join(dir, 'worker.lock');
}

test('a fresh lock is acquired and released', async () => {
  const file = await lockFile();
  const lock = new InstanceLock(file);

  const result = await lock.acquire();
  assert.equal(result.ok, true);
  await access(file);

  await lock.release();
  await assert.rejects(() => access(file), 'lock file is removed on release');
});

test('a second worker is refused while the first is alive', async () => {
  const file = await lockFile();
  const first = new InstanceLock(file);
  assert.equal((await first.acquire()).ok, true);

  const second = new InstanceLock(file);
  const result = await second.acquire();
  assert.equal(result.ok, false);
  assert.match(result.reason ?? '', /another worker is running/);

  await first.release();
});

test('a stale heartbeat allows takeover after a crash', async () => {
  const file = await lockFile();
  const dead = new InstanceLock(file);
  await dead.acquire();

  // Simulate a container that died 5 minutes ago.
  const payload = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  payload.heartbeatAt = new Date(Date.now() - 5 * 60_000).toISOString();
  await writeFile(file, JSON.stringify(payload), 'utf8');

  const takeover = new InstanceLock(file);
  const result = await takeover.acquire();
  assert.equal(result.ok, true, 'a dead worker must not block a restart');
  await takeover.release();
});

test('releasing does not delete a lock owned by someone else', async () => {
  const file = await lockFile();
  const first = new InstanceLock(file);
  await first.acquire();
  const firstId = (JSON.parse(await readFile(file, 'utf8')) as { instanceId: string }).instanceId;

  // Pretend ownership moved on (e.g. after a takeover).
  const payload = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  payload.instanceId = 'someone-else';
  await writeFile(file, JSON.stringify(payload), 'utf8');

  await first.release();
  const current = JSON.parse(await readFile(file, 'utf8')) as { instanceId: string };
  assert.equal(current.instanceId, 'someone-else');
  assert.notEqual(firstId, current.instanceId);
});

test('a corrupt lock file is treated as free', async () => {
  const file = await lockFile();
  await writeFile(file, 'garbage', 'utf8');
  const lock = new InstanceLock(file);
  assert.equal((await lock.acquire()).ok, true);
  await lock.release();
});
