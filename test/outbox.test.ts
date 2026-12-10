import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox, pendingChats, MAX_ATTEMPTS } from '../src/outbox.js';

async function makeOutbox(maxItems?: number): Promise<{ outbox: Outbox; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'tja-outbox-'));
  const outbox = new Outbox(join(dir, 'outbox.json'), maxItems);
  await outbox.load();
  return { outbox, dir };
}

test('an enqueued message is due immediately and covers every chat', async () => {
  const { outbox } = await makeOutbox();
  const [item] = outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hello'], chats: ['1', '2'] });

  assert.ok(item);
  assert.deepEqual(pendingChats(item), ['1', '2']);
  assert.equal(outbox.due().length, 1);
});

test('delivery is tracked per chat, so a partial failure does not duplicate', async () => {
  const { outbox } = await makeOutbox();
  const [item] = outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['good', 'bad'] });
  assert.ok(item);

  outbox.markDelivered(item.id, ['good']);

  const remaining = outbox.list()[0];
  assert.ok(remaining, 'item must stay queued for the chat that failed');
  assert.deepEqual(pendingChats(remaining), ['bad']);

  outbox.markDelivered(item.id, ['bad']);
  assert.equal(outbox.size, 0, 'item is removed once every chat has it');
});

test('failures back off exponentially and eventually drop', async () => {
  const { outbox } = await makeOutbox();
  const [item] = outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['1'] });
  assert.ok(item);

  const now = Date.now();
  const first = outbox.fail(item.id, 'telegram 502', now);
  assert.equal(first, 'retry');

  const afterOne = outbox.list()[0];
  assert.ok(afterOne);
  assert.equal(afterOne.attempts, 1);
  assert.ok(afterOne.nextAttemptAt - now >= 29_000, 'first retry waits ~30s');
  assert.equal(outbox.due(now + 1000).length, 0, 'not due again immediately');
  assert.equal(outbox.due(now + 31_000).length, 1, 'due after the backoff');

  for (let i = 1; i < MAX_ATTEMPTS; i++) outbox.fail(item.id, 'telegram 502', now);
  assert.equal(outbox.size, 0, 'dropped after max attempts instead of retrying forever');
});

test('queued messages survive a restart', async () => {
  const { outbox, dir } = await makeOutbox();
  const [item] = outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['persist me'], chats: ['1'] });
  assert.ok(item);
  await outbox.flush(true);

  const reloaded = new Outbox(join(dir, 'outbox.json'));
  await reloaded.load();
  assert.equal(reloaded.size, 1);
  assert.equal(reloaded.list()[0]?.text, 'persist me');
});

test('the queue is bounded so a long outage cannot exhaust memory', async () => {
  const { outbox } = await makeOutbox(5);
  for (let i = 0; i < 12; i++) {
    outbox.enqueue({ portalId: `p${i}`, kind: 'jobs', texts: [`msg ${i}`], chats: ['1'] });
  }
  assert.equal(outbox.size, 5, 'oldest messages are dropped past the cap');
  assert.ok(outbox.list().every((i) => i.text !== 'msg 0'));
});

test('a multi-message batch keeps its order', async () => {
  const { outbox } = await makeOutbox();
  outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['part 1', 'part 2', 'part 3'], chats: ['1'] });
  const texts = outbox.list().map((i) => i.text);
  assert.deepEqual(texts, ['part 1', 'part 2', 'part 3']);
});
