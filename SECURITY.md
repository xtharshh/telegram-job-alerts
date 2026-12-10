# Security

## Reporting

Open a private security advisory on this repository, or contact the maintainer
directly. Please do not file a public issue for anything exploitable.
Expect an acknowledgement within a few days.

## Threat model

This service has an unusual shape: **it fetches URLs that users supply** and
**it posts attacker-influenced text into Telegram**. Both are handled
explicitly.

### 1. SSRF — a user-supplied URL reaches our network

`/add` accepts any URL. Without a guard, `http://169.254.169.254/latest/meta-data/`
would turn "add a portal" into cloud-credential theft.

`src/net-guard.ts` resolves the hostname and refuses:

| Blocked | Why |
|---|---|
| `localhost`, `*.local`, `*.internal` | obvious internal targets |
| `127.0.0.0/8`, `::1` | loopback |
| `10/8`, `172.16/12`, `192.168/16`, `100.64/10` | private / CGNAT ranges |
| `169.254/16`, `fd00::/8`, `fe80::/10` | link-local and cloud metadata |
| `file:`, `ftp:`, `javascript:` | non-HTTP schemes |

**Redirects are followed manually** (`src/http.ts`), and every hop is
re-checked — otherwise a public URL could redirect into the private network
after the first check passed. DNS is re-resolved per request, so a
rebinding host cannot pass the check and then resolve somewhere else.

`ALLOW_PRIVATE_HOSTS=1` disables the guard. It exists for the test fixtures
only; **do not set it in production**.

### 2. Prompt-free scraping, but hostile content

Scraped titles and descriptions are attacker-controlled text. They are
HTML-escaped before reaching Telegram (`escapeHtml`), and a message that
Telegram still rejects with a parse error is re-sent as plain text. A title
cannot forge a link to `tg://` or break out of the message body.

The status page renders portal names and error strings; those are escaped too,
with `nosniff` and `referrer-policy: no-referrer` headers.

### 3. Who can add portals

`/add`, `/check`, `/pause` and `/resume` are admin-only via `ADMIN_USER_IDS`.
If that list is empty the bot trusts anyone who can message it — acceptable for
a private bot, **not** for a public one. The worker warns at boot and `doctor`
flags it.

### 4. Secrets

- `TELEGRAM_BOT_TOKEN` lives only in `.env` (gitignored) or the platform's
  secret store.
- The logger redacts token-shaped strings (`bot<redacted>`) before writing, so
  a token cannot leak through an error message or stack trace.
- The repository contains no credentials. `.env.example` has empty values.

### 5. Resource exhaustion

Caps exist for every unbounded input: `MAX_PORTALS` (200), `SEEN_MAX_ENTRIES`
(200k), `OUTBOX_MAX_ITEMS` (500), response bodies (4 MB), 5 redirects, 3
retries, 20 s timeouts, 2 concurrent scrapes, one request per host at a time.

### 6. What this service deliberately does not do

- No login-walled scraping, no CAPTCHA solving, no proxy rotation to evade
  blocking. Portals behind auth walls (LinkedIn, Naukri, Indeed, Glassdoor,
  Internshala) are rejected at add-time.
- `robots.txt` is honoured for page-level scraping; sitemap and ATS endpoints
  are public APIs intended for exactly this use.

## Supported versions

The `main` branch and the latest tagged release receive fixes. Deployments are
single containers; upgrade by pulling the new image (state is forward
compatible — new fields are additive).
