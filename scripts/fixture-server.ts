/**
 * Dev only. Serves fake career pages so you can watch the pipeline work without
 * touching a real company's site.
 *
 *   npm run fixture                       # http://127.0.0.1:8788/plain-cards
 *   PORTALS_FILE=/tmp/p.json DRY_RUN=1 ALLOW_PRIVATE_HOSTS=1 npm run worker
 */
import { startFixtureServer } from '../test/server.js';

async function main(): Promise<void> {
  const fx = await startFixtureServer({ port: Number(process.env.FIXTURE_PORT ?? 8788) });
  console.log(`fixture careers page: ${fx.url}/plain-cards`);
  console.log('other pages: /jsonld-listing, /about (sitemap), /js-shell (unscrapable)');
  setInterval(() => {}, 1000);
}

void main();
