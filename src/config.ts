import { access, constants, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Portal, PortalsFile } from './types.js';

/**
 * Resolved per call rather than at import: tests (and `doctor`) point this at
 * a different file, and a constant captured at module load cannot follow.
 */
export function portalsFile(): string {
  return resolve(process.env.PORTALS_FILE ?? join(process.cwd(), 'config', 'portals.json'));
}

export interface Settings {
  botToken?: string;
  chatIds: string[];
  pollIntervalSec: number;
  dryRun: boolean;
  adminIds: string[];
  maxAlertsPerPortal: number;
  maxPortals: number;
  healthPort: number;
  stateFile: string;
  outboxFile: string;
}

export function settings(): Settings {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatIds = (process.env.TELEGRAM_CHAT_ID ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const dryRun = process.env.DRY_RUN === '1' || !token || chatIds.length === 0;

  return {
    ...(token ? { botToken: token } : {}),
    chatIds,
    pollIntervalSec: clampInt(process.env.POLL_INTERVAL_SEC, 60, 86400, 600),
    dryRun,
    adminIds: (process.env.ADMIN_USER_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    maxAlertsPerPortal: clampInt(process.env.MAX_ALERTS_PER_PORTAL, 1, 30, 10),
    maxPortals: clampInt(process.env.MAX_PORTALS, 1, 5000, 200),
    healthPort: clampInt(process.env.HEALTH_PORT, 0, 65535, 8080),
    stateFile: process.env.STATE_FILE ?? join(process.cwd(), 'data', 'seen.json'),
    outboxFile: process.env.OUTBOX_FILE ?? join(process.cwd(), 'data', 'outbox.json'),
  };
}

export interface ConfigProblem {
  level: 'error' | 'warn';
  key: string;
  message: string;
}

/**
 * Catch misconfiguration at boot rather than at 3am when the first alert
 * silently fails. Anything returned as an `error` should stop the process.
 */
export function validateSettings(env: NodeJS.ProcessEnv = process.env): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chats = (env.TELEGRAM_CHAT_ID ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const dryRun = env.DRY_RUN === '1';

  if (token && !/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    problems.push({
      level: 'error',
      key: 'TELEGRAM_BOT_TOKEN',
      message: 'does not look like a bot token (expected "<digits>:<35 chars>") — copy it from @BotFather',
    });
  }

  if (!token && !dryRun) {
    problems.push({
      level: 'error',
      key: 'TELEGRAM_BOT_TOKEN',
      message: 'is not set. Set it, or set DRY_RUN=1 to run without sending',
    });
  }

  for (const chat of chats) {
    if (!/^(-?\d{5,}|@[A-Za-z0-9_]{4,})$/.test(chat)) {
      problems.push({
        level: 'error',
        key: 'TELEGRAM_CHAT_ID',
        message: `"${chat}" is not a chat id, @channel or -100… group id`,
      });
    }
  }

  if (token && chats.length === 0 && !dryRun) {
    problems.push({
      level: 'error',
      key: 'TELEGRAM_CHAT_ID',
      message: 'is not set, so there is nowhere to send alerts',
    });
  }

  if (dryRun && token && chats.length > 0) {
    problems.push({
      level: 'warn',
      key: 'DRY_RUN',
      message: 'is 1 while a token and chat id are present — messages will NOT be sent',
    });
  }

  const interval = Number(env.POLL_INTERVAL_SEC ?? 600);
  if (Number.isFinite(interval) && interval < 60) {
    problems.push({ level: 'warn', key: 'POLL_INTERVAL_SEC', message: `${interval}s is too aggressive; using 60s` });
  }
  if (Number.isFinite(interval) && interval > 86400) {
    problems.push({ level: 'warn', key: 'POLL_INTERVAL_SEC', message: 'is over a day; new jobs will arrive late' });
  }

  const admins = (env.ADMIN_USER_IDS ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  for (const admin of admins) {
    if (!/^\d{3,}$/.test(admin)) {
      problems.push({ level: 'error', key: 'ADMIN_USER_IDS', message: `"${admin}" is not a numeric Telegram user id` });
    }
  }
  if (token && admins.length === 0) {
    problems.push({
      level: 'warn',
      key: 'ADMIN_USER_IDS',
      message: 'is empty: anyone who can message the bot may add portals. Set it if the bot is not private',
    });
  }

  const healthPort = Number(env.HEALTH_PORT ?? 8080);
  if (healthPort === 0) {
    problems.push({ level: 'warn', key: 'HEALTH_PORT', message: 'is 0: no status page and no /health for the container probe' });
  }

  if (env.SEEN_RETENTION_DAYS && !Number.isFinite(Number(env.SEEN_RETENTION_DAYS))) {
    problems.push({ level: 'error', key: 'SEEN_RETENTION_DAYS', message: 'is not a number' });
  }

  return problems;
}

/** Filesystem checks that need await; used by `doctor` and at boot. */
export async function checkPaths(settings: Settings): Promise<ConfigProblem[]> {
  const problems: ConfigProblem[] = [];
  for (const [key, file] of [
    ['STATE_FILE', settings.stateFile],
    ['OUTBOX_FILE', settings.outboxFile],
  ] as const) {
    try {
      await mkdir(dirname(resolve(file)), { recursive: true });
      await access(dirname(resolve(file)), constants.W_OK);
    } catch (err) {
      problems.push({
        level: 'error',
        key,
        message: `directory ${dirname(resolve(file))} is not writable (${(err as Error).message})`,
      });
    }
  }
  try {
    await access(portalsFile(), constants.R_OK);
  } catch {
    problems.push({
      level: 'warn',
      key: 'PORTALS_FILE',
      message: `${portalsFile()} does not exist yet — create it with npm run add -- <url>`,
    });
  }
  return problems;
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function loadPortals(): Promise<Portal[]> {
  try {
    const raw = await readFile(portalsFile(), 'utf8');
    const parsed = JSON.parse(raw) as PortalsFile;
    if (!Array.isArray(parsed.portals)) return [];
    return parsed.portals
      .filter((p) => p && typeof p.url === 'string' && p.url.length > 0)
      .map((p) => ({ ...p, id: p.id ?? slug(p.url), enabled: p.enabled !== false }));
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return [];
    throw new Error(`Could not read ${portalsFile()}: ${e.message}`);
  }
}

export async function savePortals(portals: Portal[]): Promise<void> {
  const payload: PortalsFile = { version: 1, portals };
  await mkdir(dirname(portalsFile()), { recursive: true });
  const tmp = `${portalsFile()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmp, portalsFile());
}

export async function addPortal(portal: Portal): Promise<{ added: boolean; portal: Portal; reason?: string }> {
  const portals = await loadPortals();
  const existing = portals.find((p) => p.id === portal.id || sameUrl(p.url, portal.url));
  if (existing) return { added: false, portal: existing, reason: 'already watching this URL' };

  const cap = settings().maxPortals;
  if (portals.length >= cap) {
    return { added: false, portal, reason: `portal limit reached (${cap}); raise MAX_PORTALS to add more` };
  }

  // ids must be unique — suffix on collision.
  let id = portal.id;
  let n = 2;
  while (portals.some((p) => p.id === id)) {
    id = `${portal.id}-${n++}`;
  }
  const withId = { ...portal, id };
  portals.push(withId);
  await savePortals(portals);
  return { added: true, portal: withId };
}

export async function updatePortal(id: string, patch: Partial<Portal>): Promise<Portal | undefined> {
  const portals = await loadPortals();
  const idx = portals.findIndex((p) => p.id === id);
  if (idx === -1) return undefined;
  const updated = { ...portals[idx], ...patch, id } as Portal;
  portals[idx] = updated;
  await savePortals(portals);
  return updated;
}

export async function removePortal(id: string): Promise<boolean> {
  const portals = await loadPortals();
  const next = portals.filter((p) => p.id !== id);
  if (next.length === portals.length) return false;
  await savePortals(next);
  return true;
}

export function slug(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'portal'
  );
}

function sameUrl(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.host === ub.host && ua.pathname.replace(/\/+$/, '') === ub.pathname.replace(/\/+$/, '');
  } catch {
    return a === b;
  }
}
