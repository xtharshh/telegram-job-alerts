process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.DRY_RUN = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer, type Fixture } from './server.js';
import { probe, portalFromProbe } from '../src/probe.js';

let fx: Fixture;
/** Same pages, but no sitemap and no robots.txt — the true "unscrapable" case. */
let bare: Fixture;

before(async () => {
  fx = await startFixtureServer();
  bare = await startFixtureServer({ sitemaps: false });
});

after(async () => {
  await fx.close();
  await bare.close();
});

test('JSON-LD listing is detected and mapped', async () => {
  const result = await probe(`${fx.url}/jsonld-listing`);

  assert.equal(result.resolved?.adapter, 'jsonld');
  assert.equal(result.jobs.length, 2);

  const platform = result.jobs.find((j) => j.title === 'Senior Platform Engineer');
  assert.ok(platform, 'platform job missing');
  assert.equal(platform.company, 'Fixture Co');
  assert.equal(platform.location, 'Gurugram, HR, IN');
  assert.equal(platform.salary, 'INR 25,00,000–40,00,000 / year');
  assert.ok(platform.url.startsWith(fx.url), 'relative JSON-LD url must be resolved');

  const writer = result.jobs.find((j) => j.title === 'Technical Writer');
  assert.equal(writer?.remote, true);
});

test('plain card list falls through to the HTML adapter', async () => {
  const result = await probe(`${fx.url}/plain-cards`);

  assert.equal(result.resolved?.adapter, 'html');
  assert.equal(result.jobs.length, 5);
  assert.ok(result.resolved?.selectors?.item, 'selectors must be stored for later polls');

  const first = result.jobs[0];
  assert.equal(first?.title, 'Backend Engineer');
  assert.equal(first?.url, `${fx.url}/job/backend-engineer`);
  assert.equal(first?.location, 'Bengaluru, India');
  assert.equal(first?.department, 'Engineering');

  const attempts = result.attempts.map((a) => a.adapter);
  assert.deepEqual(attempts, ['jsonld', 'html'], 'the cheap page-level strategy wins before the sitemap crawl');
});

test('sitemap-only sites still produce jobs', async () => {
  const result = await probe(`${fx.url}/about`);
  assert.equal(result.resolved?.adapter, 'sitemap');
  assert.equal(result.jobs.length, 3);
  assert.ok(result.jobs.every((j) => /sitemap-\d+$/.test(j.url)));
});

test('a JavaScript shell fails with an explanation, not a crash', async () => {
  const result = await probe(`${bare.url}/js-shell`);

  assert.equal(result.resolved, undefined);
  assert.equal(result.jobs.length, 0);
  assert.ok(result.reason && result.reason.length > 20, 'a human-readable reason is required');
  assert.equal(result.attempts.length >= 3, true, 'every strategy is recorded');
});

test('portalFromProbe produces a saveable portal', async () => {
  const result = await probe(`${fx.url}/plain-cards`);
  const portal = portalFromProbe(`${fx.url}/plain-cards`, result);

  assert.ok(portal.id.length > 0);
  assert.equal(portal.enabled, true);
  assert.equal(portal.resolved?.adapter, 'html');
});

test('an unreachable host is reported, not thrown', async () => {
  const result = await probe('http://127.0.0.1:1/careers');
  assert.equal(result.resolved, undefined);
  assert.ok(result.reason);
});
