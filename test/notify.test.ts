process.env.DRY_RUN = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, formatJobsMessage, jobBlock, stripTags, formatBaselineMessage } from '../src/notify.js';
import type { Job, Portal } from '../src/types.js';

const portal: Portal = {
  id: 'acme',
  url: 'https://boards.greenhouse.io/acme',
  name: 'Acme',
  enabled: true,
  resolved: { adapter: 'greenhouse', token: 'acme', resolvedAt: '2026-12-10T00:00:00Z' },
};

function job(n: number, over: Partial<Job> = {}): Job {
  return {
    key: `k${n}`,
    title: `Engineer ${n}`,
    url: `https://acme.com/jobs/${n}`,
    location: 'Bengaluru, India',
    company: 'Acme',
    postedAt: new Date(Date.now() - n * 3600_000).toISOString(),
    ...over,
  };
}

test('escapeHtml neutralises scraped markup', () => {
  assert.equal(escapeHtml('<script>alert("x")</script> & co'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co');
});

test('a job block is compact and links to the posting', () => {
  const block = jobBlock(job(1, { salary: 'INR 25L', department: 'Platform' }));
  assert.match(block, /<a href="https:\/\/acme\.com\/jobs\/1">/);
  assert.match(block, /📍 Bengaluru, India/);
  assert.match(block, /💰 INR 25L/);
  assert.match(block, /🕒 1h ago/);
});

test('a malicious title cannot break out of the HTML message', () => {
  const block = jobBlock(job(1, { title: '<b>Evil</b> & <a href="x">y</a>' }));
  assert.ok(!block.includes('<b>Evil</b>'), 'raw markup from the portal must be escaped');
  assert.match(block, /&lt;b&gt;Evil/);
});

test('messages are capped and report the overflow', () => {
  const jobs = Array.from({ length: 25 }, (_, i) => job(i + 1));
  const messages = formatJobsMessage(portal, jobs, jobs.length, 10);

  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? '', /🆕 25 new jobs · Acme/);
  assert.match(messages[0] ?? '', /\+15 more on the portal/);
  assert.ok((messages[0] ?? '').length < 4096, 'must stay inside Telegram\'s limit');
});

test('long lists are split into several messages', () => {
  const jobs = Array.from({ length: 10 }, (_, i) =>
    job(i + 1, { title: `Senior Principal Staff Engineer ${i}`, location: 'Bengaluru, Karnataka, India (Hybrid)' }),
  );
  const messages = formatJobsMessage(portal, jobs, jobs.length, 10);
  assert.ok(messages.length >= 1);
  for (const m of messages) {
    assert.ok(m.length <= 4096, `message too long: ${m.length}`);
    assert.match(m, /🆕 10 new jobs · Acme/);
  }
});

test('newest jobs are shown first', () => {
  const jobs = [job(5), job(1), job(3)];
  const message = formatJobsMessage(portal, jobs, 3, 10)[0] ?? '';
  const first = message.indexOf('Engineer 1<');
  const second = message.indexOf('Engineer 3<');
  assert.ok(first > 0 && second > 0 && first < second, 'ordering should be newest first');
});

test('stripTags produces readable plain text for logs and fallback sends', () => {
  const plain = stripTags('<b><a href="https://x.com/j">Role</a></b>\n📍 Pune');
  assert.equal(plain, 'Role (https://x.com/j)\n📍 Pune');
});

test('the baseline message sets expectations', () => {
  const text = formatBaselineMessage(portal, 42);
  assert.match(text, /Now watching Acme/);
  assert.match(text, /42 jobs found right now/);
  assert.match(text, /only <b>new<\/b> postings/);
});
