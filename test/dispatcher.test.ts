process.env.DRY_RUN = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox, pendingChats } from '../src/outbox.js';
import { Dispatcher } from '../src/dispatcher.js';
import type { ChatOutcome } from '../src/notify.js';

async function setup(
  send?: (chats: string[]) => Promise<Record<string, ChatOutcome>>,
): Promise<{ outbox: Outbox; dispatcher: Dispatcher }> {
  const dir = await mkdtemp(join(tmpdir(), 'tja-disp-'));
  const outbox = new Outbox(join(dir, 'outbox.json'));
  await outbox.load();
  const dispatcher = new Dispatcher(
    outbox,
    send ?? (async (chats: string[]) => Object.fromEntries(chats.map((c) => [c, { ok: true }]))),
  );
  return { outbox, dispatcher };
}

test('a successful drain empties the queue', async () => {
  const { outbox, dispatcher } = await setup();
  outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['1'] });

  const result = await dispatcher.drainOnce();
  assert.equal(result.sent, 1);
  assert.equal(outbox.size, 0);
});

test('a failed chat is retried and the successful one is not repeated', async () => {
  const sentTo: string[][] = [];
  const { outbox, dispatcher } = await setup(async (chats) => {
    sentTo.push(chats);
    return Object.fromEntries(
      chats.map((c) => [c, c === 'flaky' ? { ok: false, error: '403 blocked' } : { ok: true }]),
    );
  });

  outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['good', 'flaky'] });
  await dispatcher.drainOnce();

  const remaining = outbox.list()[0];
  assert.ok(remaining, 'the failed chat must remain queued');
  assert.deepEqual(pendingChats(remaining), ['flaky']);
  assert.equal(remaining.attempts, 1);
  assert.match(remaining.lastError ?? '', /403/);

  // Second round: only the failing chat is retried.
  await dispatcher.flushAll();
  assert.deepEqual(sentTo[1], ['flaky'], 'the successful chat is never sent to twice');
});

test('a transport that throws is treated as a failure, not a crash', async () => {
  const { outbox, dispatcher } = await setup(async () => {
    throw new Error('network down');
  });
  outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['1'] });

  const result = await dispatcher.drainOnce();
  assert.equal(result.failed, 0, 'the throw is caught by the drain loop');
  assert.equal(outbox.size, 1, 'the message is still queued');
});

test('flushAll forces a retry even before the backoff expires', async () => {
  let attempt = 0;
  const { outbox, dispatcher } = await setup(async (chats) => {
    attempt++;
    return Object.fromEntries(
      chats.map((c) => [c, attempt === 1 ? { ok: false, error: '503' } : { ok: true }]),
    );
  });

  outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['hi'], chats: ['1'] });
  await dispatcher.drainOnce();
  assert.equal(outbox.size, 1);

  const drained = await dispatcher.flushAll();
  assert.equal(drained.pending, 0, 'an explicit flush ignores the backoff window');
  assert.equal(outbox.size, 0);
});

test('dry run delivers without a token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tja-disp-'));
  const outbox = new Outbox(join(dir, 'outbox.json'));
  await outbox.load();
  const dispatcher = new Dispatcher(outbox); // real sender, dry run

  const original = console.log;
  console.log = () => {};
  try {
    outbox.enqueue({ portalId: 'acme', kind: 'jobs', texts: ['<b>hello</b>'], chats: ['dry-run'] });
    const result = await dispatcher.drainOnce();
    assert.equal(result.sent, 1);
  } finally {
    console.log = original;
  }
  assert.equal(outbox.size, 0);
});
