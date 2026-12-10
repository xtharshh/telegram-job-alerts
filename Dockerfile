# ── build ────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production \
    HEALTH_PORT=8080 \
    STATE_FILE=/app/data/seen.json \
    OUTBOX_FILE=/app/data/outbox.json \
    PORTALS_FILE=/app/config/portals.json \
    LOCK_FILE=/app/data/worker.lock

# Run unprivileged: nothing here needs root, and a scraped page must never be
# able to run as one.
RUN addgroup -S app && adduser -S -G app -u 10001 app \
 && mkdir -p /app/data /app/config \
 && chown -R app:app /app

COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./
COPY --chown=app:app config ./config

USER app

# Everything the worker remembers lives here. Mount a volume or a redeploy
# re-baselines every portal.
VOLUME ["/app/data"]

EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8080)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# node handles SIGTERM itself: index.ts flushes state and drains the outbox.
CMD ["node", "dist/index.js"]
