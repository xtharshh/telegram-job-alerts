# Blueprint — "Add any career portal, get fresh jobs, get alerted"

**Status: v1 built and working.** See the README for usage. This document keeps
the reasoning behind the design, and records where the shipped version differs
from the original plan.

---

## 0. What changed from the first draft (and why)

The first plan had Postgres, user accounts, subscriptions, a Next.js dashboard on
Vercel and a Playwright worker. The instruction was: **no DB, no signup, no
login — scrape, transform, send to Telegram.** So:

| Planned | Built | Why it's fine |
|---|---|---|
| Postgres + `SELECT … FOR UPDATE SKIP LOCKED` queue | one process, in-memory schedule | a single worker claiming due portals never needed row locking |
| `users`, `subscriptions`, `alerts` tables | `TELEGRAM_CHAT_ID` env var | there are no users to store if there is no signup |
| `jobs` table | **`data/seen.json`** — dedupe keys + timestamps | the only thing "no DB" cannot remove: knowing what was already sent |
| Next.js dashboard on Vercel | server-rendered status page in `src/health.ts` | 5 KB of HTML instead of a framework + a second deploy target |
| Per-user filters, digests, quiet hours | not built | meaningless with a broadcast channel; add later if accounts ever appear |
| Playwright headless adapter | not built in v1 | deferred; ~5–10% of sites need it, everything else works without |

What survived untouched: the adapter design, the probe ladder, the dedupe key
strategy, baseline-on-first-poll, backoff, and the "fail loudly with a reason"
rule. Those were the load-bearing decisions.

---

## 1. The core promise, stated honestly

> "Anyone can add a job/career website, and the backend figures out how to scrape it."

That is achievable for the large majority of career pages, not for all of them.

| Tier | Share of real career pages | How we handle it |
|---|---|---|
| A. Known ATS (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee) | ~65% | Decoded from the URL → hit the ATS's **own public JSON API**. No HTML parsing. Rock solid. |
| B. Custom page with `schema.org/JobPosting` JSON-LD | ~15–20% | Generic structured-data adapter. |
| C. Custom page, HTML only | ~15% | Repeating-structure detection generates a CSS selector config **once**; stored in `portals.json`. |
| D. JS-only SPA | ~5–10% | Handled **only if** the site also publishes a job sitemap (sitemap adapter). Otherwise rejected with a clear reason. A headless-browser adapter is the obvious next step. |
| E. Login wall / CAPTCHA / anti-bot (LinkedIn, Naukri, Indeed, Glassdoor, Internshala) | — | **Out of scope.** Rejected at add-time with an explanation. |

Design rule that makes this affordable: **the LLM/derivation step runs once at
add-time, never per poll.** After a portal is mapped, every poll is a single
cheap HTTP request.

---

## 2. The end-to-end flow

```
A. ADD A PORTAL      (bot: /add <url> | CLI: npm run add -- <url> | hand-edit portals.json)
        │
        ▼
   assertPublicUrl()  ── blocks localhost, private ranges, cloud metadata (SSRF)
        │
        ▼
   probe ladder, cheapest first:
     1. ATS fingerprint        URL → tenant token → public JSON API
     2. JSON-LD                schema.org/JobPosting on the page
     3. HTML structure         derive CSS selectors from repeating cards
     4. Job sitemap            robots.txt sitemaps → JSON-LD per detail page
        │
        ├─ acceptance test: ≥1 job, every item has a title + absolute URL
        │
        ▼
   resolved config saved into config/portals.json   ← probed exactly once, ever
        │
B. POLL LOOP  (in-process scheduler, 5s tick)
        │
        ├─ due portals, max 2 concurrent, 1 request per host
        ├─ run the saved adapter → normalise → canonicalise URLs
        ├─ baseline?  → record quietly + one "now watching" message
        ├─ otherwise  → diff by dedupe key AND canonical URL
        │                  new       → alert
        │                  known     → silence
        ├─ record state → flush (atomic write)
        └─ failures → 2m → 5m → 15m → 30m → 1h → 3h, alert on 1st and 5th
        │
C. ALERT
        ├─ one message per portal per poll, max 10 jobs, "+N more"
        ├─ HTML-escaped, links disabled previews, 1.1s gap per chat
        ├─ 429 → honour retry_after; parse error → resend as plain text
        └─ in-memory ring buffer → /latest
```

---

## 3. Scrapers, as shipped

| Adapter | Endpoint / method | Notes |
|---|---|---|
| `greenhouse` | `boards-api.greenhouse.io/v1/boards/{t}/jobs?content=true` | payload is HTML-escaped; decoded then stripped |
| `lever` | `api.lever.co/v0/postings/{t}?mode=json` | handles both array and `{data}` shapes |
| `ashby` | `api.ashbyhq.com/posting-api/job-board/{t}` | joins secondary locations, keeps compensation |
| `workday` | `POST /wday/cxs/{tenant}/{site}/jobs` | paged, 5 pages max |
| `smartrecruiters` | `api.smartrecruiters.com/v1/companies/{t}/postings` | paged |
| `workable` | `apply.workable.com/api/v1/widget/accounts/{t}` | builds a URL when the API omits one |
| `recruitee` | `{t}.recruitee.com/api/offers/` | |
| `jsonld` | any page | `@graph` flattening, relative URL resolution, `TELECOMMUTE` → remote |
| `html` | any page | structural detection → `[class*="..."]` selectors, which survive CSS-module hash suffixes |
| `sitemap` | robots.txt + `/sitemap*.xml` | one level of nesting, job paths prioritised, 30 pages max |

Probe order is **jsonld → html → sitemap**, not the draft's
sitemap-before-html: the first two cost one request, the sitemap costs up to
thirty. This came out of a test failure — a site with a job sitemap was being
crawled 30 times per poll when one request would have done.

---

## 4. Data model, as shipped

```
config/portals.json   portals[]: id, url, name, enabled, intervalSec, resolved{adapter, token, site,
                                  selectors, listingUrl, resolvedAt, sampleCount}
data/seen.json        jobs{}:   <key> -> { t: firstSeen, p: portalId, u: canonicalUrl }
                      portals{}: <id> -> { baselinedAt, lastRunAt, lastCount, failures, lastError, totalNew }
```

`key` = hash(portalId + ATS id) → else hash(portalId + canonical URL) → else
hash(portalId + title + company + location). `u` is stored separately so the
same posting on two portals still alerts once.

Both files are written atomically (temp + rename), so a crash mid-write cannot
corrupt state. Entries older than `SEEN_RETENTION_DAYS` (120) are pruned.

**What this cannot do:** track a job going *closed*, or keep history beyond the
retention window. Both need a real store; neither was asked for.

---

## 5. Surfaces

**Telegram bot** (primary, long-polling, no webhook needed)
```
/portals  /latest  /stats                 anyone
/add <url>  /check <id>  /pause  /resume  ADMIN_USER_IDS only
```

**Status page** (`src/health.ts`, port `HEALTH_PORT`, default 8080)
Portals, adapter, state, jobs found, alerts sent, next run, last error. Plain
HTML, auto-refresh, no build step. `/health` returns JSON for uptime monitors
and container health checks.

**CLI** — `probe`, `add`, `list`, `once`, `test`, `demo`.

---

## 6. Deployment, as shipped

One Node container. No Postgres, no Redis, no second service.

```
docker build -t job-alerts .
docker run -d --env-file .env -v jobalerts-data:/app/data -p 8080:8080 job-alerts
```

Railway / Fly / Render / any VPS. **Not Vercel** — no long-lived worker, and
Hobby cron is once per day.

The one operational rule that matters: **mount `/app/data`**. Without it a
redeploy loses the seen-set and every portal re-baselines.

---

## 7. Build order — what's done, what's next

| Phase | Status | Verified by |
|---|---|---|
| Skeleton, config, state store | **done** | 40 tests |
| ATS adapters (7) + mappers | **done** | mapper tests against real payload shapes |
| JSON-LD / HTML / sitemap adapters | **done** | fixture server |
| Probe ladder + SSRF guard | **done** | probe tests, incl. the unscrapable case |
| Scheduler, dedupe, baseline, backoff | **done** | baseline → silence → new → no-duplicate, restart persistence |
| Telegram delivery | **done** | formatting + escaping tested; live send needs your token |
| `/add` bot command writing to config | **done** | code path shared with CLI `add` |
| Status page + `/health` | **done** | served and checked locally |
| Headless (Playwright) adapter | *not built* | next, if you hit a JS-only site without a sitemap |
| Per-user filters / digests | *not built* | needs accounts, which you ruled out |
| Closed-job tracking | *not built* | needs a real store |

---

## 8. Things it will not do, so there are no surprises
- No login-walled scraping, no CAPTCHA solving, no proxy rotation to evade blocking.
- robots.txt honoured for page-level scraping; 1 request per host at a time.
- LinkedIn / Naukri / Indeed / Glassdoor / Internshala are rejected at add-time.
- Adding a portal stores its URL in `config/portals.json`; `/add` is restricted
  to `ADMIN_USER_IDS` for that reason.
