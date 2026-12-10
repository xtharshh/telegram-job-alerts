# Operations runbook

Everything an on-call person needs, in the order they usually need it.

---

## 1. Is it healthy?

```bash
curl -s localhost:8080/health   # {"status":"ok|degraded|idle", ...}
curl -s localhost:8080/ready    # 200 = working, 503 = not
npm run doctor                  # config, files, Telegram reachability
npm run list                    # portals, adapters, last run, queue depth
```

Open `http://<host>:8080/` for the status page. It reloads itself every 15s and
shows, per portal: adapter, state, jobs last seen, new alerts, next run, and the
last error. The delivery queue and the oldest stuck message are at the top.

**Reading the states**

| State | Meaning | Action |
|---|---|---|
| `ok` | last poll succeeded | none |
| `degraded` | at least one portal is failing | see §4 |
| `idle` | no portals configured yet | §2 |
| `not ready` on `/ready` | lock not held or state unwritable | check logs, disk, permissions |

---

## 2. Adding a portal

Three equivalent ways — pick one:

```bash
npm run add -- https://company.com/careers     # CLI
# or in Telegram:
/add https://company.com/careers               # bot, admin only
# or edit config/portals.json and restart
```

Check it mapped before trusting it:

```bash
npm run probe -- https://company.com/careers
```

You will see each strategy and why it failed, e.g.

```
  ✗ jsonld    412ms  no JobPosting structured data and no job links
  ✓ html       88ms  5 jobs
```

**The first poll is a baseline.** It records what is already live and sends a
single "now watching, 42 jobs found" message. This is intentional — otherwise
adding a portal would fire dozens of alerts for months-old postings.

---

## 3. "No alerts are arriving"

Work down this list; each step narrows it to one layer.

```bash
npm run send-test        # 1. can we talk to Telegram at all?
npm run doctor           # 2. is the chat reachable / is the bot an admin?
curl -s localhost:8080/health   # 3. is the worker alive?
```

4. **Is anything queued?** `npm run list` → `outbox: N pending`. A growing queue
   means delivery is failing, not scraping. Look for `[telegram] …` lines in
   the logs; the status page shows the oldest stuck message and its age.
5. **Is the portal actually scraping?** Run it by hand:
   ```bash
   npm run once -- <portal-id>
   ```
   This prints found/new counts per portal and then drains the queue, with real
   errors instead of guesses.
6. **Has anything actually been posted?** A portal that posts once a month will
   be silent for a month. `/portals` on the bot shows `last 14:03Z · 42 jobs ·
   +3 new` — if `jobs` is stable and `new` is 0, the pipeline is fine and the
   site is simply quiet.
7. **Is the job already known?** Dedupe is by ATS id, then canonical URL, then
   title+company+location. If a company re-posts the same role at the same URL,
   it is correctly treated as the same job.

---

## 4. "A portal is failing"

```bash
npm run once -- <portal-id>
```

**`HTTP 403` / `HTTP 429`** — the site is rate-limiting or blocking. Increase
that portal's `intervalSec` (e.g. 3600) in `config/portals.json`. Do not add a
proxy or try to evade the block; if the site does not want to be read, use its
job feed instead. If it persists, pause the portal.

**`scrape returned 0 jobs (page layout may have changed)`** — the site was
redesigned. The worker self-heals: after two consecutive zero-job scrapes it
drops the stale mapping and re-probes on the next run. To force it:

```bash
# remove the "resolved" block for that portal, then let the scheduler re-probe
npm run probe -- <portal-url>     # confirm the ladder still finds jobs
```

**`robots.txt disallows this page`** — working as intended. Do not work around
it.

**`5 consecutive failures`** — the portal was auto-paused with a `pausedReason`.
Fix the cause, then resume with `/resume <id>` (or delete `pausedReason` from
`config/portals.json`).

**Backoff schedule:** 2m → 5m → 15m → 30m → 1h → 3h. Failures are reported
once, then again if they reach five. A flapping site will not spam the channel.

---

## 5. "The bot is not responding"

The bot is long-polling, so it needs no webhook URL and no open inbound port.
Check:

```bash
docker logs job-alerts | grep -i bot
# [bot] listening for commands
# [bot] no TELEGRAM_BOT_TOKEN — bot disabled
```

- No token → the bot is disabled but scraping still works.
- `409 Conflict: terminated by other getUpdates` → **two workers are polling
  the same bot token.** The instance lock should have caught this; look for a
  second container or a stale deployment.
- Commands to a group only work if the bot is a member (privacy mode may need
  disabling for it to see `/commands`).

---

## 6. Disk and memory

| File | Growth | Bound |
|---|---|---|
| `data/seen.json` | ~110 bytes per job | pruned at `SEEN_RETENTION_DAYS` (120) + `SEEN_MAX_ENTRIES` (200k) |
| `data/outbox.json` | one entry per undelivered batch | `OUTBOX_MAX_ITEMS` (500) |
| `data/worker.lock` | fixed | — |

Steady state for 100 portals at 10-minute polling with ~2 new jobs/day each
is a `seen.json` of roughly 20 MB after a year.

If `seen.json` is unexpectedly huge, something is minting new keys every poll —
usually a URL parameter that changes per request. Reproduce with
`npm run probe -- <url>` and compare the URLs it prints.

---

## 7. Restarting safely

```bash
docker compose restart job-alerts   # or: fly apps restart / systemctl restart
```

SIGTERM is handled properly: in-flight scrapes finish, state and outbox are
flushed, the queue gets one last delivery attempt, the lock is released. The
force-exit timer is 45s.

Verify a clean stop in the logs:

```
INFO shutting down signal=SIGTERM
INFO stopped cleanly sent=0
```

If you see `exiting with undelivered messages`, Telegram was unreachable during
shutdown — the queue is persisted and will retry on the next start. Nothing is
lost.

---

## 8. Rotating the bot token

1. @BotFather → `/token` (or `/revoke`) → copy the new token.
2. Update the secret in the platform (`fly secrets set …`, `.env` + restart).
3. `npm run doctor` → confirm `getMe` and `getChat` still pass.

Rotating a token does **not** affect the seen-set; no re-baseline occurs.

---

## 9. Growing beyond one box

This design is deliberately single-instance: one lock, one state file, one
queue. That is correct up to a few hundred portals at a 10-minute interval.

If you outgrow it, the changes in order of value are:

1. **Section the work** — run a second worker with a disjoint `PORTALS_FILE` and
   a different bot, rather than parallelising one worker.
2. **Move state to Postgres** — `seen.json` becomes a table, the lock becomes an
   advisory lock, the outbox a queue. `src/store.ts` and `src/outbox.ts` are the
   only two files that would change; the adapters and scheduler stay as they are.
3. **Then** raise `MAX_CONCURRENT` and add per-host rate limiting.

Do not reach for Redis or a job framework before step 2 is actually needed.

---

## 10. Incident checklist

- [ ] `curl /health` — is the process up?
- [ ] `npm run doctor` — config and Telegram, in one shot
- [ ] `npm run list` — queue depth, per-portal failures
- [ ] logs: `docker logs --since 30m job-alerts | grep -E "ERROR|WARN"`
- [ ] is the volume mounted? (`docker exec job-alerts ls /app/data`)
- [ ] did someone deploy two instances? (lock file, `409 Conflict` in bot logs)
- [ ] was the bot removed from the channel? (`doctor` → `getChat`)

Most incidents in this service are one of: **volume not mounted**,
**bot not in the channel**, **a portal redesigned itself**, or **a token typo**.
All four are caught by `npm run doctor`.
