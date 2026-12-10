import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

export interface Fixture {
  url: string;
  /** Add a job card to the plain-HTML listing, to simulate a new posting. */
  addCard(title: string, slug: string): void;
  reset(): void;
  close(): Promise<void>;
}

/**
 * A tiny stand-in for the real web. The sandbox has no outbound access to
 * job boards, so adapters are exercised against pages shaped like the real
 * thing: a JSON-LD listing, a plain card list, a sitemap-only site, and a
 * JS shell that legitimately cannot be scraped without a browser.
 */
export async function startFixtureServer(opts: { sitemaps?: boolean; port?: number } = {}): Promise<Fixture> {
  const withSitemaps = opts.sitemaps !== false;
  let cards = initialCards();

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };

    if (withSitemaps && path === '/robots.txt') {
      const port = (server.address() as AddressInfo).port;
      return send(
        200,
        'text/plain',
        `User-agent: *\nAllow: /\nSitemap: http://127.0.0.1:${port}/sitemap.xml\n`,
      );
    }

    if (withSitemaps && path === '/sitemap.xml') {
      const port = (server.address() as AddressInfo).port;
      return send(
        200,
        'application/xml',
        `<?xml version="1.0"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>http://127.0.0.1:${port}/jobs-sitemap.xml</loc></sitemap>
</sitemapindex>`,
      );
    }

    if (withSitemaps && path === '/jobs-sitemap.xml') {
      const port = (server.address() as AddressInfo).port;
      const locs = [1, 2, 3]
        .map((i) => `<url><loc>http://127.0.0.1:${port}/job/sitemap-${i}</loc></url>`)
        .join('\n  ');
      return send(
        200,
        'application/xml',
        `<?xml version="1.0"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  ${locs}
  <url><loc>http://127.0.0.1:${port}/about</loc></url>
</urlset>`,
      );
    }

    if (withSitemaps && /^\/job\/sitemap-\d+$/.test(path)) {
      const n = path.split('-').pop();
      return send(200, 'text/html', jobDetailPage(`Sitemap Job ${n}`, `sitemap-${n}`));
    }

    if (path === '/jsonld-listing') {
      return send(200, 'text/html', jsonLdListing());
    }

    if (path === '/plain-cards') {
      // Real career pages advertise an ETag; supporting it lets tests prove
      // that an unchanged page costs one conditional request and nothing else.
      const body = plainCardsPage(cards);
      const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html', etag });
      res.end(body);
      return;
    }

    if (path === '/js-shell') {
      return send(
        200,
        'text/html',
        `<!doctype html><html><head><title>Careers</title></head>
<body><div id="root"></div><script src="/app.js"></script></body></html>`,
      );
    }

    if (path === '/__add-card') {
      const title = url.searchParams.get('title') ?? 'New Role';
      const slug = url.searchParams.get('slug') ?? `new-${cards.length + 1}`;
      cards.push({ title, slug });
      return send(200, 'application/json', JSON.stringify({ ok: true, cards: cards.length }));
    }

    return send(404, 'text/html', '<html><body>not found</body></html>');
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    addCard(title: string, slug: string) {
      cards.push({ title, slug });
    },
    reset() {
      cards = initialCards();
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function initialCards(): Array<{ title: string; slug: string }> {
  return [
    { title: 'Backend Engineer', slug: 'backend-engineer' },
    { title: 'Frontend Engineer', slug: 'frontend-engineer' },
    { title: 'Product Designer', slug: 'product-designer' },
    { title: 'Data Analyst', slug: 'data-analyst' },
    { title: 'Engineering Manager', slug: 'engineering-manager' },
  ];
}

function plainCardsPage(cards: Array<{ title: string; slug: string }>): string {
  const items = cards
    .map(
      (c) => `    <li class="job-card">
      <h3 class="job-title">${c.title}</h3>
      <a class="job-link" href="/job/${c.slug}">View opening</a>
      <span class="job-location">Bengaluru, India</span>
      <span class="job-department">Engineering</span>
      <time datetime="2026-11-20">20 Nov</time>
    </li>`,
    )
    .join('\n');

  return `<!doctype html>
<html><head><title>Careers at Fixture Co</title>
<meta property="og:site_name" content="Fixture Co"></head>
<body>
  <nav><a href="/">Home</a><a href="/about">About</a><a href="/careers">Careers</a></nav>
  <h1>Open roles</h1>
  <ul class="job-list">
${items}
  </ul>
</body></html>`;
}

function jsonLdListing(): string {
  const jobs = [
    {
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Senior Platform Engineer',
      datePosted: '2026-12-01',
      employmentType: 'FULL_TIME',
      hiringOrganization: { '@type': 'Organization', name: 'Fixture Co' },
      jobLocation: {
        '@type': 'Place',
        address: { '@type': 'PostalAddress', addressLocality: 'Gurugram', addressRegion: 'HR', addressCountry: 'IN' },
      },
      baseSalary: { '@type': 'MonetaryAmount', currency: 'INR', value: { minValue: 2500000, maxValue: 4000000, unitText: 'YEAR' } },
      url: '/job/senior-platform-engineer',
      description: '<p>Own the platform.</p>',
    },
    {
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Technical Writer',
      datePosted: '2026-11-28',
      hiringOrganization: { '@type': 'Organization', name: 'Fixture Co' },
      jobLocationType: 'TELECOMMUTE',
      jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressCountry: 'IN' } },
      url: '/job/technical-writer',
    },
  ];

  return `<!doctype html><html><head><title>Careers</title>
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': jobs })}</script>
</head><body><h1>Careers</h1></body></html>`;
}

function jobDetailPage(title: string, slug: string): string {
  return `<!doctype html><html><head>
<meta property="og:title" content="${title}">
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"JobPosting","title":"${title}",
 "datePosted":"2026-12-02","hiringOrganization":{"@type":"Organization","name":"Fixture Co"},
 "jobLocation":{"@type":"Place","address":{"@type":"PostalAddress","addressLocality":"Pune","addressCountry":"IN"}},
 "url":"/job/${slug}"}
</script></head><body><h1>${title}</h1></body></html>`;
}
