import type { RegistryDO } from './registry.js';
import type { OutboxDO } from './outbox.js';

export interface Env {
  /** BotFather token. Set with `wrangler secret put`. */
  TELEGRAM_BOT_TOKEN: string;
  /** Comma-separated chat ids / @channels / -100 groups. */
  TELEGRAM_CHAT_ID: string;
  /** Telegram user ids allowed to run /add, /check, /pause, /resume. */
  ADMIN_USER_IDS?: string;

  /** Secret path segment + header value Telegram must present on the webhook. */
  WEBHOOK_SECRET: string;

  POLL_INTERVAL_SEC?: string;
  MAX_ALERTS_PER_PORTAL?: string;
  /** Optional override, used by the local end-to-end test. */
  TELEGRAM_API_BASE?: string;
  /** Comma-separated URLs watched from the first run, if the registry is empty. */
  SEED_PORTALS?: string;

  REGISTRY: DurableObjectNamespace<RegistryDO>;
  OUTBOX: DurableObjectNamespace<OutboxDO>;
  /** Optional: when bound, scrapes fan out instead of running inside the cron tick. */
  SCRAPE_QUEUE?: Queue<{ portalId: string }>;
}

export interface Settings {
  chats: string[];
  admins: string[];
  pollIntervalSec: number;
  maxAlertsPerPortal: number;
  seedPortals: string[];
}

export function settings(env: Env): Settings {
  const num = (raw: string | undefined, fallback: number, min: number, max: number): number => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
  };

  return {
    chats: (env.TELEGRAM_CHAT_ID ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    admins: (env.ADMIN_USER_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    pollIntervalSec: num(env.POLL_INTERVAL_SEC, 600, 60, 86_400),
    maxAlertsPerPortal: num(env.MAX_ALERTS_PER_PORTAL, 10, 1, 30),
    seedPortals: (env.SEED_PORTALS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s)),
  };
}

export function telegramBase(env: Env): string {
  return (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
}
