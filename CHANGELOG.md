# Changelog

## 0.3.0 — Cloudflare Workers runtime

The same pipeline now runs natively on Cloudflare, sharing the domain code with
the Node worker. Nothing about the Node deployment changed.

Added
- **`worker/`** — Workers entry point (`fetch`, `scheduled`, `queue`), the
  `Registry` Durable Object (portals, seen-set, counters, recent alerts in
  SQLite) and the `Outbox` Durable Object (per-chat delivery with `alarm()`
  retries and exponential backoff).
- **`wrangler.jsonc`** — cron trigger (`*/5 * * * *`), DO migrations, optional
  queue bindings, documented secret list.
- **Webhook control bot** — the same `/add`, `/list`, `/check`, `/pause`,
  `/resume`, `/latest`, `/stats` commands, minus long-polling.
- **Routes** — `/` (status page), `/health`, `/ready`, `/metrics`,
  `/portals.json`, `/run` (manual poll), `/setup` (registers the webhook),
  `/test` (send a message to the configured chats).
- **`npm run e2e:worker`** — offline end-to-end test: real `workerd` via
  `wrangler dev`, a fake Telegram API that records messages, and a mutable
  fixture careers site. 23 assertions cover baseline → dedupe → new alert →
  no duplicates, plus webhook auth, `/list`, `/pause` and the cron entry point.
- **`test/portability.test.ts`** — walks the Worker's import graph and fails if
  any file in it reaches for a Node built-in or a package Workers lacks, so the
  two runtimes cannot silently drift apart.

Changed
- Message formatting moved from `notify.ts` to `format.ts`; `notify.ts`
  re-exports it, so existing imports and behaviour are unchanged.
- Dedupe keys use `src/sha1.ts` (byte-identical to `node:crypto`), and URL
  validation is injected via `setUrlGuard` instead of imported, so the domain
  layer has no Node-only dependencies. Adapters import `cheerio/slim`.
- `npm run typecheck` now checks both the Node and the Worker TypeScript
  projects. 95 tests, `npm run demo` output unchanged.

Notes
- The Wrangler deployment needs the Workers Paid plan ($5/mo): a free cron
  invocation gets 10 ms of CPU, which cannot parse a careers page.
- "No database" still holds in the operate-nothing sense: state lives in
  Durable Object SQLite — no server, no connection string, no migrations to
  run — but it *is* durable storage, stated plainly in
  [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md#7-what-actually-shipped).

## 0.2.0 — production hardening

Reliability
- **Durable outbox** (`data/outbox.json`): alerts are queued before a job is
  considered handled, so a Telegram outage retries with exponential backoff
  instead of losing postings. Delivery is tracked per chat, so a chat that
  already received a message is never sent it twice.
- **Instance lock** (`data/worker.lock`) with a 30s heartbeat: a second worker
  on the same state volume (the classic way to double every alert) refuses to
  start, and a crashed worker's lock is taken over automatically.
- **Conditional requests**: an unchanged listing answers `304 Not Modified`,
  so an idle portal costs one empty request per poll.
- **Self-healing** selector mappings: two consecutive zero-job scrapes drop the
  stale mapping and re-probe the ladder on the next run.
- **Graceful shutdown** on SIGTERM: in-flight scrapes finish, state and outbox
  are flushed, the queue gets one last delivery attempt, lock released.
  `uncaughtException` now flushes and exits instead of continuing in an
  unknown state.

Observability
- Structured logs (`LOG_FORMAT=json`) with levels and token redaction.
- Prometheus metrics at `/metrics`.
- `/health` (liveness) and `/ready` (readiness) split, so a container probe
  reflects reality.
- Status page shows the delivery queue and the oldest stuck message.

Operations
- `npm run doctor`: checks node, env, file permissions, portal config, the
  worker lock, and live Telegram access (`getMe`, `getChat` per chat).
- Config validation at boot, with exit code 78 on invalid config and 75 when
  another worker holds the lock.
- `MAX_PORTALS`, `SEEN_MAX_ENTRIES`, `OUTBOX_MAX_ITEMS` caps to bound memory
  and blast radius.
- Hourly `seen.json.bak`, used automatically if the main file is unreadable.

Delivery
- Dockerfile runs unprivileged with a real healthcheck; `docker-compose.yml`,
  `fly.toml`, `render.yaml`, GitHub Actions CI (typecheck + 84 tests + an
  image smoke test) and a tagged release workflow to GHCR.
- MIT licence, security policy, deployment and operations runbooks.

Tests: 40 → 84.

## 0.1.0 — initial release
Probe ladder (ATS APIs, JSON-LD, structural selectors, sitemaps), scheduler,
dedupe, baseline-on-first-poll, Telegram delivery, control bot, status page.
No database, no signup, no login.
