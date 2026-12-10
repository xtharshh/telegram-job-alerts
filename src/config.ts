import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Portal, PortalsFile } from './types.js';

export const PORTALS_FILE = resolve(process.env.PORTALS_FILE ?? join(process.cwd(), 'config', 'portals.json'));

export interface Settings {
  botToken?: string;
  chatIds: string[];
  pollIntervalSec: number;
  dryRun: boolean;
  adminIds: string[];
  maxAlertsPerPortal: number;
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
  };
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function loadPortals(): Promise<Portal[]> {
  try {
    const raw = await readFile(PORTALS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as PortalsFile;
    if (!Array.isArray(parsed.portals)) return [];
    return parsed.portals
      .filter((p) => p && typeof p.url === 'string' && p.url.length > 0)
      .map((p) => ({ ...p, id: p.id ?? slug(p.url), enabled: p.enabled !== false }));
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return [];
    throw new Error(`Could not read ${PORTALS_FILE}: ${e.message}`);
  }
}

export async function savePortals(portals: Portal[]): Promise<void> {
  const payload: PortalsFile = { version: 1, portals };
  await mkdir(dirname(PORTALS_FILE), { recursive: true });
  const tmp = `${PORTALS_FILE}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmp, PORTALS_FILE);
}

export async function addPortal(portal: Portal): Promise<{ added: boolean; portal: Portal }> {
  const portals = await loadPortals();
  const existing = portals.find((p) => p.id === portal.id || sameUrl(p.url, portal.url));
  if (existing) return { added: false, portal: existing };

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
