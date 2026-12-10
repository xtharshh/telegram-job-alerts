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
npm test                       # 40 tests, no network needed

npm run add -- https://company.com/careers   # map a portal
npm run list                                 # see it
npm run once                                 # scrape once, send, exit
```

Then leave the worker running:

```bash
npm run worker        # or: npm run build && node dist/index.js
```

Status page: <http://localhost:8080> · health check: `/health`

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

## Deploy

Any always-on host — Railway, Fly.io, Render, or a VPS. Not Vercel: it cannot
run a long-lived worker, and its Hobby cron is once per day.

```bash
docker build -t job-alerts .
docker run -d --env-file .env -v jobalerts-data:/app/data -p 8080:8080 job-alerts
```

**Mount a volume on `/app/data`.** Without it, a redeploy loses the seen-set
and every portal re-baselines. Also mount or bake `config/`.

Resources: ~60 MB RAM idle, one small container handles hundreds of portals at
a 10-minute interval. Nothing to scale, no queue to babysit.

---

## Tests

```bash
npm test        # 40 tests
```

No network and no Telegram token required: a local fixture server stands in for
real career pages (JSON-LD listing, plain card list, sitemap-only site, JS
shell), and the notifier runs in dry-run mode. Covered: URL canonicalisation,
dedupe keys, every ATS payload mapper, the probe ladder, baseline → silence →
new → no-duplicate, restart persistence, backoff, and message escaping.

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
  scheduler.ts         poll loop, dedupe, backoff, alerting
  store.ts             the JSON seen-file (atomic writes, pruning)
  notify.ts            message formatting + Telegram delivery
  bot.ts               /add, /check, /pause, /resume, /portals
  health.ts            status page and /health
test/                  fixtures + 40 tests
scripts/demo.ts        end-to-end demonstration, no network
docs/BLUEPRINT.md      the original design and the reasoning behind it
```
