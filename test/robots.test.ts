process.env.ALLOW_PRIVATE_HOSTS = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { robotsAllows } from '../src/robots.js';

/* ------------------------------- robots.txt ------------------------------- */

let server: Server;
let origin = '';

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /private\nAllow: /private/public-job\nDisallow: /tmp\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('robots.txt disallow rules are respected', async () => {
  assert.equal(await robotsAllows(`${origin}/private/secret`), false);
  assert.equal(await robotsAllows(`${origin}/tmp/anything`), false);
});

test('the longest matching rule wins, so an allow can override a disallow', async () => {
  assert.equal(await robotsAllows(`${origin}/private/public-job`), true);
});

test('pages outside the disallowed prefixes are allowed', async () => {
  assert.equal(await robotsAllows(`${origin}/careers`), true);
});

