# Changelog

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
