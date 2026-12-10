import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicUrl, BlockedUrlError } from '../src/net-guard.js';
import { escapeHtml } from '../src/notify.js';
import { redact } from '../src/log.js';

// No ALLOW_PRIVATE_HOSTS here on purpose: this file exercises the real guard.
delete process.env.ALLOW_PRIVATE_HOSTS;

test('loopback and private ranges are refused', async () => {
  for (const url of [
    'http://localhost/careers',
    'http://127.0.0.1:8080/careers',
    'http://10.0.0.5/careers',
    'http://192.168.1.10/careers',
    'http://172.20.0.1/careers',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/careers',
    'http://metadata.google.internal/computeMetadata/v1/',
  ]) {
    await assert.rejects(() => assertPublicUrl(url), BlockedUrlError, `${url} should be blocked`);
  }
});

test('non-http protocols are refused', async () => {
  for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'javascript:alert(1)']) {
    await assert.rejects(() => assertPublicUrl(url), BlockedUrlError);
  }
});

test('a normal public URL passes', async () => {
  const url = await assertPublicUrl('https://example.com/careers');
  assert.equal(url.hostname, 'example.com');
});

test('garbage input produces a typed error, not a crash', async () => {
  await assert.rejects(() => assertPublicUrl('not a url'), BlockedUrlError);
});

/* ------------------------------ HTML escaping ----------------------------- */

test('scraped text cannot inject markup into a Telegram message', () => {
  const hostile = '<a href="tg://resolve?domain=evil">click</a>';
  const escaped = escapeHtml(hostile);
  assert.ok(!escaped.includes('<a'));
  assert.match(escaped, /&lt;a href=&quot;/);
});

test('bot tokens are redacted from logs', () => {
  const token = '987654321:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawH';
  assert.ok(!redact(`failed with ${token}`).includes(token));
  assert.match(redact(`failed with ${token}`), /bot<redacted>/);
});
