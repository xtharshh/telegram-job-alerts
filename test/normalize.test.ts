import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalUrl,
  cleanTitle,
  cleanLocation,
  detectRemote,
  jobKey,
  parsePostedAt,
  toJobs,
  formatSalary,
  slugify,
} from '../src/normalize.js';

test('canonicalUrl drops tracking params and normalises shape', () => {
  assert.equal(
    canonicalUrl('https://Boards.Greenhouse.io/acme/jobs/123/?utm_source=x&gh_src=y#top'),
    'https://boards.greenhouse.io/acme/jobs/123',
  );
  assert.equal(canonicalUrl('/job/abc/?ref=hn', 'https://acme.com/careers/'), 'https://acme.com/job/abc');
  assert.equal(canonicalUrl('https://acme.com'), 'https://acme.com/');
});

test('canonicalUrl keeps meaningful query params', () => {
  assert.equal(
    canonicalUrl('https://acme.com/jobs?department=eng&utm_medium=social'),
    'https://acme.com/jobs?department=eng',
  );
});

test('jobKey prefers the portal id, then the URL, then content', () => {
  const a = jobKey('acme', { title: 'Backend Engineer', url: 'https://acme.com/j/1', externalId: '99' });
  const b = jobKey('acme', { title: 'Backend Engineer (Remote)', url: 'https://acme.com/j/1?utm_source=x', externalId: '99' });
  assert.equal(a, b, 'same external id must produce the same key');

  const c = jobKey('acme', { title: 'Backend Engineer', url: 'https://acme.com/j/1' });
  const d = jobKey('other', { title: 'Backend Engineer', url: 'https://acme.com/j/1' });
  assert.notEqual(c, d, 'keys are scoped per portal');

  const e = jobKey('acme', { title: 'Backend Engineer', url: 'https://acme.com/j/1' });
  const f = jobKey('acme', { title: 'Backend Engineer', url: 'https://acme.com/j/2' });
  assert.notEqual(e, f, 'different postings get different keys');
});

test('jobKey survives a tracking-param change', () => {
  const a = jobKey('p', { title: 'X', url: 'https://a.com/j/1' });
  const b = jobKey('p', { title: 'X', url: 'https://a.com/j/1?utm_campaign=abc' });
  assert.equal(a, b);
});

test('cleanTitle removes the usual career-page furniture', () => {
  assert.equal(cleanTitle('  Backend   Engineer  '), 'Backend Engineer');
  assert.equal(cleanTitle('Backend Engineer | Careers'), 'Backend Engineer');
  assert.equal(cleanTitle('Backend Engineer (m/f/d)'), 'Backend Engineer');
  assert.equal(cleanTitle('Backend Engineer - Acme', 'Acme'), 'Backend Engineer');
  assert.equal(cleanTitle('Hiring now: DevOps Engineer'), 'DevOps Engineer');
});

test('cleanLocation rejects placeholders', () => {
  assert.equal(cleanLocation('N/A'), undefined);
  assert.equal(cleanLocation('  '), undefined);
  assert.equal(cleanLocation('Remote - India'), 'Remote - India');
});

test('detectRemote reads location, title, and description', () => {
  assert.equal(detectRemote('Remote, India'), true);
  assert.equal(detectRemote('Bengaluru'), false);
  assert.equal(detectRemote(undefined, 'Senior Engineer (Remote)'), true);
  assert.equal(detectRemote(undefined, 'Engineer', 'This is a fully remote role.'), true);
  assert.equal(detectRemote(undefined, 'Engineer', 'Hybrid role with some remote days.'), false);
});

test('parsePostedAt handles ISO, epoch, and relative dates', () => {
  assert.equal(parsePostedAt('2026-12-01T10:00:00Z'), '2026-12-01T10:00:00.000Z');
  assert.equal(parsePostedAt(1764576000000), new Date(1764576000000).toISOString());
  assert.equal(parsePostedAt(1764576000), new Date(1764576000000).toISOString());

  const twoDaysAgo = parsePostedAt('2 days ago');
  assert.ok(twoDaysAgo);
  const diff = Date.now() - Date.parse(twoDaysAgo);
  assert.ok(diff > 47 * 3600e3 && diff < 49 * 3600e3, `unexpected diff ${diff}`);

  assert.equal(parsePostedAt(''), undefined);
  assert.equal(parsePostedAt('sometime'), undefined);
});

test('formatSalary summarises schema.org monetary amounts', () => {
  assert.equal(
    formatSalary({ currency: 'INR', value: { minValue: 2500000, maxValue: 4000000, unitText: 'YEAR' } }),
    'INR 25,00,000–40,00,000 / year',
  );
  assert.equal(formatSalary({ currency: 'USD', value: 150000, unitText: 'YEAR' }), 'USD 1,50,000 / year');
  assert.equal(formatSalary({ currency: 'INR', minValue: 500000, maxValue: 800000 }), 'INR 5,00,000–8,00,000');
  assert.equal(formatSalary('Competitive'), 'Competitive');
  assert.equal(formatSalary(undefined), undefined);
});

test('toJobs cleans, resolves relative urls, dedupes within a batch', () => {
  const jobs = toJobs(
    'acme',
    'Acme',
    [
      { title: 'Backend Engineer', url: '/jobs/1', location: 'Bengaluru' },
      { title: 'Backend Engineer', url: '/jobs/1?utm_source=x', location: 'Bengaluru' },
      { title: '   ', url: '/jobs/2' },
      { title: 'Designer', url: 'mailto:jobs@acme.com' },
    ],
    'https://acme.com/careers',
  );

  assert.equal(jobs.length, 1, 'duplicate and junk rows are dropped');
  assert.equal(jobs[0]?.url, 'https://acme.com/jobs/1');
  assert.equal(jobs[0]?.company, 'Acme');
});

test('slugify produces url-safe ids', () => {
  assert.equal(slugify('Acme Corp!!'), 'acme-corp');
  assert.equal(slugify('---'), 'portal');
});

test('the portable SHA-1 matches node:crypto exactly (state files stay valid)', async () => {
  const { createHash } = await import('node:crypto');
  const { sha1Hex } = await import('../src/sha1.js');

  const inputs = [
    '',
    'a',
    'abc',
    'portal|url|https://acme.com/jobs/1',
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(64),
    'x'.repeat(1000),
    'üñïcødé 🎯 test',
  ];

  for (const input of inputs) {
    assert.equal(sha1Hex(input), createHash('sha1').update(input).digest('hex'), `mismatch for ${JSON.stringify(input.slice(0, 20))}`);
  }
});
