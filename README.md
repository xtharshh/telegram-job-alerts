# telegram-job-alerts

Paste a careers URL → get new job postings in Telegram.

No database. No signup. No login. One process, one JSON state file, one bot.

```
/add https://boards.greenhouse.io/somecompany
→ ✅ Now watching Somecompany · 42 jobs found
→ ... 10 minutes later, a new posting appears ...
→ 🆕 1 new job · Somecompany
     Backend Engineer
     📍 Bengaluru, India · 🧩 Engineering · 🕒 12m ago
```

---

## Why it works on arbitrary careers pages

There is no per-site code to write. When a portal is added, the backend
fingerprints the page and picks the cheapest strategy that works:

| # | Strategy | Cost | Covers |
|---|---|---|---|
| 1 | **ATS fingerprint** — the URL alone identifies Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Recruitee or Workday, then we call that ATS's own public JSON API | 1 request, no HTML parsing | ~65% of real career pages |
| 2 | **`schema.org/JobPosting` JSON-LD** on the page | 1 request | most modern custom career pages |
| 3 | **CSS selectors derived from the page structure** — finds the repeating "job card" pattern and writes a config for it | 1 request | hand-rolled career pages |
| 4 | **Job sitemap** — `/sitemap_jobs.xml`, `robots.txt` sitemaps, JSON-LD per detail page | up to 30 requests | sites that hide postings from the listing page |

The winning strategy is **saved back into `config/portals.json`**, so probing
happens exactly once per portal. Every later poll is one cheap request.

If all four fail, the portal is rejected with a reason listing what each
strategy saw — never a silent empty portal that looks like it's working.

**Not supported, by design:** LinkedIn, Naukri, Indeed, Glassdoor, Internshala,
and anything behind a login or CAPTCHA. These are rejected at add-time. Their
terms forbid it, and the jobs appear on company career pages first anyway.

---

## Quickstart

```bash
npm install
cp .env.example .env          # add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
npm test                     # 84 tests, no network needed

npm run add -- https://company.com/careers   # map a portal
npm run list                                 # see it
npm run once                                 # scrape once, send, exit
```

### Check it before trusting it

```bash
npm run doctor
```

Verifies node, env, file permissions, portal config, the worker lock, and live
Telegram access (`getMe`, plus `getChat` for every chat id — the usual reason
alerts never arrive is that the bot was never added to the channel).

Now leave the worker running:

```bash
npm run worker        # or: npm run build && node dist/index.js
```

Status page <http://localhost:8080> · `/health` · `/ready` · `/metrics`

---

## Production behaviour

What separates this from a cron script:

| Concern | How it is handled |
|---|---|
| **Telegram is down when a job appears** | The alert is queued in `data/outbox.json` *before* the job is marked handled, then retried with backoff (30s → 30min, 8 attempts). Delivery is tracked per chat, so a chat that already got the message is never sent it twice. Restart-safe. |
| **Two containers share a volume** | `data/worker.lock` with a 30s heartbeat. The second worker refuses to start (exit 75); a crashed worker's lock is taken over after 2 minutes. |
| **A portal is unchanged** | Conditional request → `304 Not Modified`. One request, no parsing, no cost. |
| **A site is redesigned** | Two consecutive zero-job scrapes drop the stale selector mapping and re-probe the ladder automatically. |
| **Bad configuration** | Validated at boot: exit 78 with a specific message, before anything is scraped or sent. |
| **SIGTERM during a scrape** | In-flight work finishes, state and outbox flush, queue gets a last delivery attempt, lock releases. 45s hard limit. |
| **Something crashes** | `uncaughtException` logs, flushes, exits 1 — the supervisor restarts into a known-good state instead of continuing in an unknown one. |
| **You cannot see what it is doing** | Structured JSON logs with token redaction, Prometheus `/metrics`, and a status page showing per-portal state, last error, and delivery backlog. |
| **Disk grows forever** | `seen.json` pruned by age (120d) and count (200k), `outbox.json` capped at 500, hourly `.bak` rotation, automatic recovery from a truncated file. |
| **Unbounded inputs** | `MAX_PORTALS` 200, 4 MB response cap, 5 redirects, 20s timeouts, 2 concurrent scrapes, 1 request per host. |

### Endpoints

| Path | Purpose |
|---|---|
| `/` | status page: portals, adapters, last run, errors, queue depth |
| `/health` | liveness — process is up |
| `/ready` | readiness — lock held, state writable (503 otherwise) |
| `/metrics` | Prometheus text |

### See it work without Telegram

```bash
npm run demo
```

Stands up a fake careers page, probes it, then runs four polls: baseline
(no spam), unchanged (silence), one new posting (one alert), repeated poll
(no duplicate). You see the exact messages that would be sent.

---

## Getting the two Telegram values

1. Message [@BotFather](https://t.me/BotFather) → `/newbot` → copy the token into
   `TELEGRAM_BOT_TOKEN`.
2. Create a channel/group, add the bot as an admin, and put its id in
   `TELEGRAM_CHAT_ID` (`@mychannel`, or `-100…` for groups).
   For a private DM: message the bot, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id`.
3. `npm run send-test` → you should get a confirmation message.

Multiple destinations: `TELEGRAM_CHAT_ID=-100111,@mychannel`.

---

## Commands

### CLI

| Command | What it does |
|---|---|
| `npm run probe -- <url>` | show what the backend would do with a URL. `--json` for the raw result |
| `npm run add -- <url>` | probe + save to `config/portals.json` |
| `npm run list` | portals, adapter, last run, jobs, alerts sent, failures |
| `npm run once -- [id]` | scrape once and send, then exit (cron-friendly) |
| `npm run doctor` | check config, files, lock and Telegram reachability |
| `npm run send-test` | send a test message |
| `npm run demo` | full pipeline against local fake pages |

### Telegram bot

| Command | Who | What |
|---|---|---|
| `/portals` | anyone | what is being watched, with health |
| `/latest [n]` | anyone | the last alerts |
| `/stats` | anyone | counters and mode |
| `/add <url>` | admin | probe and start watching |
| `/check <id>` | admin | scrape that portal right now |
| `/pause <id>` · `/resume <id>` | admin | stop/start a portal |

`ADMIN_USER_IDS` restricts the write commands. If it is empty, anyone who can
message the bot can add portals — fine for a private bot, not for a public one.

---

## Configuration

Everything lives in two files:

```jsonc
// config/portals.json
{
  "version": 1,
  "portals": [
    {
      "id": "acme",
      "url": "https://acme.com/careers",
      "name": "Acme",              // optional, used in messages
      "intervalSec": 900,          // optional, overrides POLL_INTERVAL_SEC
      "enabled": true,
      "resolved": { /* written automatically on first poll — don't hand-edit */ }
    }
  ]
}
```

```jsonc
// data/seen.json  (gitignored, created on first run)
{ "version": 1, "jobs": { "<hash>": { "t": "...", "p": "acme", "u": "..." } },
  "portals": { "acme": { "baselinedAt": "...", "lastCount": 42, "failures": 0 } } }
```

`data/seen.json` is the only persistence, and it exists for one reason: telling
a **new** job from one already sent. Delete it and every portal re-baselines
(one burst of "already live" silence, then normal again — no flood).

See [`.env.example`](.env.example) for every knob.

---

## How "new" is decided, exactly

1. **First poll of a portal = baseline.** Everything currently live is recorded
   quietly, and you get one "now watching, 42 jobs found" message. Otherwise
   adding a portal would fire 42 alerts about jobs that are months old.
2. After that, a job is new if its key is unknown **and** its canonical URL is
   unknown. Keys are derived from the ATS's own id when available, else from
   the de-tracked URL, else from a title+company+location fingerprint.
3. Jobs are recorded before the message is sent, so a crash mid-send cannot
   cause a duplicate on the next poll.
4. The same posting syndicated on two portals is only alerted once.

---

## Behaviour under failure

- **Backoff:** 2m → 5m → 15m → 30m → 1h → 3h. Failed runs are reported once,
  then again if they reach five in a row.
- **Auto re-probe:** a portal with no saved adapter is probed on first run.
  If a saved selector config starts returning zero jobs twice, delete the
  `resolved` block (or `/add` it again) to re-derive it.
- **Rate limits:** 1 request per domain at a time, ≥1.1s between Telegram
  messages per chat, 429s are respected and retried.
- **robots.txt** is honoured for page-level scraping.

---

## Layout

```
src/
  adapters/ats.ts      Greenhouse, Lever, Ashby, Workable, SmartRecruiters,
                       Recruitee, Workday — detection + payload mappers
  adapters/jsonld.ts   schema.org/JobPosting, with detail-page fallback
  adapters/html.ts     selector-driven scraping + structural auto-detect
  adapters/sitemap.ts  sitemap discovery, JSON-LD per posting
  probe.ts             the strategy ladder and its validation rules
  scheduler.ts         poll loop, dedupe, backoff, self-healing, metrics
  store.ts             seen-file (atomic writes, .bak, pruning, caps)
  outbox.ts            durable delivery queue with per-chat tracking
  dispatcher.ts        outbox drain loop, independent of scraping
  notify.ts            message formatting + Telegram transport
  bot.ts               /add, /check, /pause, /resume, /portals
  health.ts            status page, /health, /ready, /metrics
  lock.ts              single-instance guard with heartbeat
  config.ts            env parsing, validation, portals file
  log.ts / metrics.ts  structured logging, Prometheus counters
  net-guard.ts         SSRF protection for user-supplied URLs
  format.ts            all Telegram message rendering (shared with the Worker)
  sha1.ts / errors.ts  portable SHA-1 and error types (shared with the Worker)
worker/                Cloudflare Workers runtime (same domain code)
  index.ts             routes, cron entry, queue consumer, DO exports
  registry.ts          Registry DO: portals + seen-set + counters (SQLite)
  outbox.ts            Outbox DO: delivery queue, alarm() retries
  pipeline.ts          one portal poll, shared by cron/queue/bot
  bot.ts / status.ts   webhook commands, status page
test/                  95 tests + fixtures, no network needed
scripts/demo.ts        end-to-end demonstration
scripts/fixture-server.ts  fake career pages for local dev
docs/DEPLOYMENT.md     Docker, Fly, Render, systemd, backups, sizing
docs/OPERATIONS.md     runbook: health checks, failures, incidents
docs/BLUEPRINT.md      design reasoning and trade-offs
docs/CLOUDFLARE.md     Cloudflare assessment + the Workers deployment that shipped
wrangler.jsonc         cron triggers, Durable Object bindings, migrations
SECURITY.md            threat model: SSRF, injection, secrets, limits
```

## Deploy

```bash
docker compose up -d --build          # VPS, with volume + healthcheck
fly deploy                            # fly.toml, single machine
```

Both are configured to mount persistent storage at `/app/data`. **That mount is
the one thing you must not skip** — without it a redeploy re-baselines every
portal. Full instructions for Docker, Fly, Render and systemd (including a
hardened unit file) are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

Not Vercel: no long-lived worker, and Hobby cron is once per day.

### Or on Cloudflare Workers

This repo also ships a native Workers build of the same pipeline — no container,
no filesystem, no lock file. Cron Trigger → `Registry` Durable Object (portals +
seen-set) → `Outbox` Durable Object (alarm-driven retries) → Telegram, with the
bot as a webhook. The adapters, probe ladder, dedupe keys and message formatting
are literally the same files.

```bash
npm run worker:dev      # http://localhost:8787, real workerd, local state
npm run e2e:worker      # 23-assertion end-to-end proof, fully offline
npx wrangler secret put TELEGRAM_BOT_TOKEN   # then CHAT_ID + WEBHOOK_SECRET
npm run worker:deploy
```

Requires the Workers **Paid** plan ($5/mo): a free cron invocation gets 10 ms of
CPU, which is not enough to parse a careers page. Setup, limits and the design
notes: [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md#7-what-actually-shipped).

## Tests

```bash
npm test        # 95 tests
```

No network and no Telegram token required: a local fixture server stands in for
real career pages (JSON-LD listing, plain card list, sitemap-only site, JS
shell), and the notifier runs in dry-run mode. Covered: URL canonicalisation,
dedupe keys, every ATS payload mapper, the probe ladder, baseline → silence →
new → no-duplicate, `304` handling, restart persistence, outbox retry and
per-chat delivery, the instance lock, config validation, SSRF blocking,
robots.txt rules, HTML escaping, token redaction, backoff, and the health
endpoints.

The Cloudflare build is tested twice: `test/portability.test.ts` walks the
Worker's real import graph and fails if anything in it reaches for `node:fs` or a
package that does not exist on Workers, and `npm run e2e:worker` runs the actual
Worker under `workerd` against a fake Telegram API and a mutable careers page —
baseline, dedupe, new-job alert, no duplicates, webhook commands, cron.
