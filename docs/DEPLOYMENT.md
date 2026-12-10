# Deployment

Two runtimes, pick one: a Node process with a volume (options A–D), or
Cloudflare Workers with no server at all (option E, at the end).

One Node process, one volume, one bot. There is no database to provision and no
queue to babysit — `data/seen.json` and `data/outbox.json` are the entire state.

**The one rule that matters: mount `/app/data` on a persistent volume.** Without
it, every deploy forgets which jobs were already sent and re-baselines every
portal.

---

## Before you deploy

```bash
npm run doctor          # config, permissions, Telegram reachability
npm test                # 84 tests, no network needed
npm run demo            # full pipeline against local fake pages
```

`doctor` is the fastest way to find the thing that would otherwise bite you at
3am: a wrong token, a non-writable volume, a chat the bot was never added to.

Required secrets:

| Variable | Example | Notes |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | `123456789:AAH…` | from @BotFather |
| `TELEGRAM_CHAT_ID` | `-1001234567890` | group id, `@channel`, or your user id |
| `ADMIN_USER_IDS` | `12345678` | who may `/add`; empty = anyone |

---

## Option A — Docker Compose on a VPS (recommended default)

```bash
git clone <repo> && cd telegram-job-alerts
cp .env.example .env && $EDITOR .env        # token + chat id
docker compose up -d --build
docker compose logs -f

curl -s localhost:8080/health | jq
```

`docker-compose.yml` already sets `restart: unless-stopped`, an init process
for correct signal handling, a 512 MB memory cap, log rotation, a healthcheck
against `/ready`, and mounts both the data volume and `./config` (so
`npm run add` on the host updates the running container's portal list).

Adding a portal without shelling into the container:

```bash
npm run add -- https://company.com/careers    # writes ./config/portals.json
docker compose restart job-alerts             # or use the bot's /add
```

## Option B — Fly.io

```bash
fly launch --no-deploy --copy-config        # uses fly.toml
fly volumes create job_alerts_data --size 1
fly secrets set TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=… ADMIN_USER_IDS=…
fly deploy
fly logs
```

`fly.toml` pins **exactly one machine** (`min_machines_running = 1`,
autoscaling off). Two machines sharing one volume would double every alert —
the instance lock would stop the second one, but it is better not to create it.

## Option C — Render

Point Render at `render.yaml` (New → Blueprint). It provisions a Docker web
service with a 1 GB disk at `/app/data`, health checks on `/ready`, and asks for
the three secrets.

## Option D — any host with systemd

```ini
# /etc/systemd/system/job-alerts.service
[Unit]
Description=telegram-job-alerts
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=jobalerts
WorkingDirectory=/opt/telegram-job-alerts
EnvironmentFile=/opt/telegram-job-alerts/.env
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=45

# hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/telegram-job-alerts/data /opt/telegram-job-alerts/config
AmbientCapabilities=
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now job-alerts
journalctl -u job-alerts -f
```

Set `LOG_FORMAT=json` when a log shipper is reading stdout.

---

## Option E — Cloudflare Workers (no server at all)

A second runtime for the same pipeline. No container, no volume, no lock file:
a Cron Trigger polls, Durable Objects hold the seen-set and the outbox, and the
bot is a webhook. The Node deployment above is unaffected — pick one.

```bash
npx wrangler login
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put WEBHOOK_SECRET      # also the admin token for /run and /setup
npx wrangler deploy
curl -X POST https://<worker>.workers.dev/setup -H "x-admin-token: <secret>"
```

Then `POST /run` (same header) forces a poll instead of waiting for cron, and
`/add <url>` in Telegram works with no redeploy.

| | |
|---|---|
| Needs | Workers **Paid** plan ($5/mo) — a free cron invocation gets 10 ms CPU |
| State | Durable Object SQLite (`Registry`, `Outbox`); nothing to back up or migrate |
| Cadence | cron `*/5 * * * *`; per-portal `POLL_INTERVAL_SEC`, default 600 |
| Secrets | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `WEBHOOK_SECRET`; optional `ADMIN_USER_IDS`, `SEED_PORTALS` |
| Limits | 6 concurrent sockets, 15 min cron wall clock, sitemap fan-out capped at 4 |
| Health | `/health`, `/ready`, `/metrics`, `/` and `/portals.json` |
| Proof | `npm run e2e:worker` — real `workerd`, fake Telegram, 23 assertions |

Design notes, the module map and the trade-offs:
[docs/CLOUDFLARE.md](CLOUDFLARE.md#7-what-actually-shipped).

---

## The status page

`HEALTH_PORT` (default `8080`) serves:

| Path | Use |
|---|---|
| `/` | human status page: portals, adapters, last run, errors, delivery queue |
| `/health` | liveness — the process is up |
| `/ready` | readiness — the worker holds its lock and state is writable (503 if not) |
| `/metrics` | Prometheus text |

Keep it off the public internet, or put it behind the same auth as your other
internal tools. It exposes portal names and error strings (escaped, but still
operational detail). `HEALTH_PORT=0` disables it entirely if your platform
probes something else.

---

## Backups

Everything that must survive is in `data/`:

```bash
tar czf job-alerts-$(date +%F).tar.gz data/ config/
```

Restore is the reverse: stop the worker, unpack over `data/` and `config/`,
start it. `data/seen.json.bak` (rewritten hourly) is used automatically if the
main file is ever unreadable.

The worst case of losing `data/` is not corruption — it is one round of
"already live" baseline messages per portal instead of new-job alerts. Nothing
breaks; you just do not get re-alerted for jobs you already saw.

---

## Upgrading

```bash
git pull
docker compose up -d --build      # or: fly deploy
```

State format changes are additive, so a new version reads an old `seen.json`
without migration. Downgrading is also safe for the same reason.

## Resource expectations

| Portals | Poll interval | RAM | Outbound requests/min |
|---|---|---|---|
| 10 | 10 min | ~55 MB | ~1 |
| 100 | 10 min | ~70 MB | ~10 |
| 500 | 10 min | ~120 MB | ~50 |

One shared-CPU instance handles a few hundred portals. The limit you will hit
first is politeness (one request per host), not CPU.
