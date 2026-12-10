# Could this run on Cloudflare?

**Status: implemented.** This started as the assessment below and is now a
working deployment: `worker/` + `wrangler.jsonc` run the same probe → dedupe →
Telegram pipeline on Workers, with Durable Objects replacing every file the Node
worker needed. Sections 1–6 are the analysis that led there (still accurate);
[section 7](#7-what-actually-shipped) is what exists now and how to run it.

Try it locally in one command — it starts a fake careers site, a fake Telegram
API, and the real Worker under `workerd`:

```bash
npm run e2e:worker
```

Short answer to the title: **yes, and it is a better fit than it looks.** The
problem is that this codebase is built around two things Workers does not have:
**a filesystem** and **a process that stays alive**. Both have a purpose-built
replacement.

---

## 1. What the code looks like today

Measured from the repo, not estimated:

| Layer | Files | LOC | Runs on Workers? |
|---|---|---|---|
| Domain logic — adapters, probe ladder, normalisation, message rendering, dedupe keys | `adapters/*`, `normalize`, `probe`, `notify`, `robots`, `metrics`, `types` | ~2,400 | **Yes**, essentially unchanged |
| Runtime — state file, outbox file, lock file, env, HTTP server, entry point | `store`, `outbox`, `lock`, `config`, `env`, `health`, `index`, `cli` | ~1,300 | **No**, all built on `node:fs` / `node:http` / `setInterval` |

So roughly **65% of the code is portable**. The part that isn't is exactly the
part that makes it a *service* rather than a *script*.

Concretely, these imports are the blockers:

```
node:fs/promises  → store.ts, outbox.ts, lock.ts, config.ts, env.ts
node:http         → health.ts (status page, /health, /metrics)
node:dns/promises → net-guard.ts (SSRF check)
node:path         → config.ts, store.ts, outbox.ts, lock.ts
node:os           → lock.ts (hostname)
setInterval       → scheduler.ts, dispatcher.ts
process.env       → config.ts, log.ts, everywhere
```

And two behavioural assumptions that no import list shows:

- **The scheduler is a loop.** `setInterval` every 5s deciding which portals are
  due. A Worker has no life beyond the request that invoked it.
- **The bot long-polls Telegram.** `getUpdates?timeout=30` in an endless loop.
  That is impossible in Workers; it must become a webhook.

---

## 2. Why Workers is actually a *good* fit here

This is not a forced port. The workload is: poll N sites on a schedule, keep a
strongly-consistent set of "already seen" keys, and retry deliveries. Cloudflare
has a purpose-built primitive for each:

| This project needs | Node equivalent today | Workers primitive |
|---|---|---|
| A schedule | `setInterval` | **Cron Trigger** (min 1 min) |
| Single instance, no double alerts | `worker.lock` + heartbeat, 99 LOC | **Durable Object** — one instance by construction, so the lock *deletes itself* |
| Strongly-consistent dedupe set | `seen.json`, atomic rename | **DO SQLite storage** (10 GB/object, GA) |
| Retry with backoff | `outbox.json` + dispatcher timer | **DO alarms** — a scheduled callback per object |
| Fan out over many portals | `MAX_CONCURRENT = 2` | **Queues** — one message per portal, one invocation each |
| Status page / metrics | `node:http` server | ordinary Worker routes |
| Backups | `seen.json.bak` | SQLite point-in-time recovery |

The irony worth naming: Cloudflare's own answer to "I need state" is a database.
So "no database" becomes "a managed SQLite per Durable Object". You still have no
migrations to write, no server to run, no connection pool — which is what you
actually wanted — but a *file on disk you can `cat`* is gone.

**KV is the trap.** It is eventually consistent (changes can take up to ~60s to
propagate globally). Using KV for the seen-set would produce duplicate alerts —
the one bug this entire design exists to prevent. Durable Object storage or
nothing.

---

## 3. What it costs

| Constraint | Free | Paid ($5/mo minimum) |
|---|---|---|
| CPU per Cron invocation | **10 ms** | 30 s (interval < 1h) |
| CPU per HTTP request | 10 ms | 5 min |
| Wall time per Cron | 15 min | 15 min |
| Subrequests per invocation | 50 | 10,000 |
| Simultaneous open connections | **6** | 6 |
| Cron triggers per account | 5 | 1,000 |

Two of these matter immediately:

- **10 ms of CPU cannot parse an HTML career page.** Cheerio + selectors on a
  300 KB listing is tens of milliseconds. Workers **Paid** is effectively
  required, so budget ~$5/month. For this workload the included allowances are
  never approached — a few thousand invocations and seconds of CPU per month.
- **6 simultaneous connections**, not 6 requests. `sitemap.ts` currently fetches
  5 detail pages at once, which fits, but there is no headroom. Concurrency
  there must drop to 4.

Cheerio also needs care: it depends on `undici` for `fromURL`, which does not
exist in Workers. Use **`cheerio/slim`** (or `linkedom`), which omits it. The
existing selector-based adapters then work unchanged.

The SSRF guard becomes a no-op rather than an obstacle: Workers cannot reach
RFC1918 / loopback addresses in the first place — the platform refuses before
your code runs. The guard stays in the Node build, gets deleted from the Worker
build.

---

## 4. The three real options

### Option A — Cloudflare Containers (run the image you already have)

Cloudflare Containers run a Docker image in a Linux VM, backed by a Durable
Object. `wrangler` builds the existing `Dockerfile`; the container exposes port
8080 and answers `/ready` exactly as it does now.

```
your image  →  Cloudflare Container  →  DO holds identity + storage
```

**The catch:** *container disk is ephemeral*. There is no persistent volume.
Every restart or eviction starts from a fresh filesystem, so `seen.json`
disappears and every portal re-baselines. Filesystem snapshots exist but are in
public beta and tied to image versions.

Practical fix: on a timer (and on shutdown) push `data/` to R2 or DO storage, and
restore it on boot. That is ~100 lines of sync code plus a new failure mode
("state is stale by N minutes") that the current design does not have.

- Effort: **a day**, mostly state sync and wrangler wiring.
- Keeps: 100% of existing code and tests.
- Loses: the simplicity that made this easy to reason about.

### Option B — Native Workers: Cron → Queue → Worker → Durable Object

The architecture Cloudflare would design for this, and honestly the cleanest
version of this product.

```
Cron (every 10 min)
  └─ reads portals, sends one Queue message per portal
       └─ Queue consumer (one invocation per portal)
            ├─ runs the existing probe/adapters  (portable, unchanged)
            ├─ DO "Registry" — seen-set + portal health  (SQLite)
            └─ DO "Outbox"  — alarms for retry/backoff
Bot: webhook route → command handler (portable)
Status: /, /health, /ready, /metrics as Worker routes
```

What has to be written:

| Piece | Size | Notes |
|---|---|---|
| `Registry` DO: seen-set + dedupe by URL + portal health | ~150 LOC | replaces `store.ts` |
| `Outbox` DO: queue + `alarm()` retry/backoff + per-chat tracking | ~150 LOC | replaces `outbox.ts` + `dispatcher.ts` |
| Cron producer + Queue consumer | ~100 LOC | replaces `scheduler.ts` loop |
| Webhook bot | ~120 LOC | replaces long-polling `bot.ts` |
| Health/metrics routes | ~80 LOC | replaces `health.ts` |
| `wrangler.toml`, env bindings, build | ~60 LOC | |
| Delete `lock.ts` entirely | −99 LOC | DO is the lock |

- Effort: **2–3 focused sessions**, plus a second test setup
  (`@cloudflare/vitest-pool-workers`) because the current tests use `node:test`
  and touch the filesystem.
- Keeps: adapters, probe ladder, normalisation, message formatting, dedupe-key
  strategy, `demo`, and the domain tests — the parts that took the longest.
- Loses: the ability to `cat data/seen.json`, `docker compose up` debugging, and
  one-process mental model. Gains: no lock file, no backup file, no dispatcher,
  no restart re-baselining, and zero servers.

### Option C — Leave the worker where it is, put the edge on Cloudflare

Run the existing container on Fly/Railway/Render (already configured), and put a
Worker in front for the status page, a `/add` API, or a friendly domain. The
worker keeps its filesystem; Cloudflare handles what it is good at.

- Effort: **an hour**.
- Cost: $0–5/mo for the worker + $0 for the Worker.

---

## 5. Recommendation

> Taken: **Option B**, because the goal was a native Cloudflare deployment.
> It is built — see [section 7](#7-what-actually-shipped). Option C remains the
> right call if you would rather keep the filesystem.

**If the goal is "cheap, boring, always-on": Option C.** It is an hour of work,
keeps every guarantee we just built and tested, and changes nothing that can
break.

**If the goal is "run natively on Cloudflare": Option B, and do it deliberately.**
It is a genuine improvement — the lock, the backup file, the dispatcher and the
"don't run two instances" operational hazard all disappear, replaced by
primitives that cannot get them wrong. But it is a rewrite of the runtime layer,
not a deployment change, and it needs its own test harness before you trust it.

**Option A is the one to avoid** unless the container needs are already familiar.
Ephemeral disk plus a bespoke state-sync is strictly more moving parts than
either alternative, in exchange for reusing code you could reuse anyway.

---

## 6. What does *not* change, whichever you pick

- The probe ladder and every adapter — the actual hard part.
- Dedupe keys, baseline-on-first-poll, and the "never alert twice" rule.
- Message formatting, escaping and rate limiting.
- Telegram Bot API, the two env vars, and the operator commands.

If you go to Option B, the migration is: move three files to Durable Objects,
delete one (`lock.ts`), turn the loop into a cron + queue, and turn the bot into
a webhook. The domain layer does not move.

---

## 7. What actually shipped

Option B, built. The Node worker on Fly/Railway/Render is untouched and still the
recommended option if you want a filesystem you can `cat`; the Cloudflare build is
an alternative runtime for the same pipeline, sharing the same domain code.

```
src/                          shared, runtime-agnostic
  adapters/*  probe  normalize  format  sha1  errors  robots  metrics  types
worker/                       Cloudflare-only runtime
  index.ts     fetch routes · scheduled() · queue() · exports the DO classes
  registry.ts  Registry DO  — portals, seen-set, counters, recent alerts (SQLite)
  outbox.ts    Outbox DO    — message queue + alarm() retry with backoff
  pipeline.ts  one portal poll: probe → scrape → dedupe → enqueue → record
  bot.ts       Telegram webhook command handler (/add /list /check /pause …)
  telegram.ts  Bot API client with 429 + parse-error handling
  status.ts    the status page at /
  env.ts       bindings → settings
wrangler.jsonc                cron, DO migrations, bindings
```

### How the pieces map

| Node worker | Workers | Why it is simpler |
|---|---|---|
| `data/seen.json` | `Registry` DO, SQLite `seen` table | one writer, so no lost-update window |
| `data/worker.lock` + heartbeat, exit 75 | *nothing* | a DO is a singleton by construction |
| `data/outbox.json` + dispatcher timer | `Outbox` DO + `alarm()` | per-chat delivery, retried while pending |
| `setInterval` scheduler | Cron Trigger (`*/5 * * * *`) + `next_run_at` per portal | the platform owns the clock |
| `MAX_CONCURRENT = 2` | inline pool of 3, or a Queue | Workers allows 6 open sockets |
| `node:http` health server | `/`, `/health`, `/ready`, `/metrics` routes | nothing to keep alive |
| long-poll `getUpdates` | `POST /bot/<secret>` webhook | Telegram pushes, we answer 200 |

### Deploy

```bash
npx wrangler login
npx wrangler secret put TELEGRAM_BOT_TOKEN     # from @BotFather
npx wrangler secret put TELEGRAM_CHAT_ID       # 123456789 or -100…, comma-separated
npx wrangler secret put WEBHOOK_SECRET         # any random string; also the admin token
npx wrangler deploy
curl -X POST https://<worker>.workers.dev/setup -H "x-admin-token: <secret>"
```

`/setup` calls `setWebhook` for you, so the bot starts answering commands
immediately. Forgetting it is the one silent failure mode: the cron keeps
alerting, but `/add` does nothing until the webhook is registered.

Optional, in the dashboard or `wrangler.jsonc`:

| Var | Default | Meaning |
|---|---|---|
| `POLL_INTERVAL_SEC` | `600` | per-portal cadence; cron granularity is 5 min |
| `MAX_ALERTS_PER_PORTAL` | `10` | jobs per message batch |
| `ADMIN_USER_IDS` | *empty* | who may `/add`; empty means anyone who can message the bot |
| `SEED_PORTALS` | *empty* | comma-separated URLs to watch on first boot |

Adding a portal needs no deploy: `/add https://company.com/careers` probes the
page, stores the mapping in the registry, and the next cron tick baselines it.

### Verification

`npm run e2e:worker` boots the real thing — `wrangler dev` (workerd), the two
Durable Objects, a fake Telegram API that records `sendMessage` calls, and the
test fixture careers site whose job list the script mutates. 23 assertions cover
the lifecycle:

- `/ready` reflects a configured worker
- first poll sends a **baseline** message, not a flood of 5
- an unchanged page (ETag → 304) sends **nothing**
- adding a job sends **one** correctly formatted, correctly linked alert
- re-polling sends **no duplicate**
- `totalNew`, `jobs`, `failures`, counters and the status page agree with what was sent
- `/metrics` reports the alert and the poll outcomes
- the webhook accepts a signed update, rejects a wrong secret, and `/list` + `/pause` work
- the cron entry point runs and does not re-alert a paused portal

It also proves portability from the other side: `test/portability.test.ts` walks
the Worker's real import graph and fails if any file in it reaches for
`node:fs`, `node:http`, or a dependency that does not exist on Workers.

### What you give up

- **Paid plan ($5/mo).** The free tier gives a cron invocation 10 ms of CPU;
  parsing a careers page is more than that. There is no way around this one.
- **`cat data/seen.json`.** State lives in Durable Object SQLite. Point
  `wrangler d1`/the dashboard at it, or read `/portals.json`.
- **A 6-connection socket cap** and a 15-minute cron wall clock — the sitemap
  adapter's page fan-out is capped at 4 rather than 5.
- **The SSRF guard is a no-op.** Workers cannot resolve arbitrary hostnames and
  refuses private addresses itself, so `setUrlGuard` is only installed on Node.
  `ALLOW_PRIVATE_HOSTS` does nothing here.

### Deliberate choices

- **Durable Objects are not a database you operate.** No migrations to run, no
  connection string, no backup job — but it *is* durable storage, which is worth
  saying plainly given the "no database" constraint on this project. The thing
  that constraint was protecting you from (operating Postgres) is still absent.
- **Queues are optional.** Inline polling of up to 25 portals per tick is fine
  for a personal deployment and needs no extra resource; the `queues` block in
  `wrangler.jsonc` is commented out and turns on fan-out when you want it.
- **One Registry object, not one per portal.** Dedupe keys are global (the same
  posting on two portals alerts once), so a single writer is the simplest correct
  design. Portals are rows, not objects.
