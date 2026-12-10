import type { Job, Portal } from './types.js';

export interface RecentAlert {
  job: Job;
  portalId: string;
  portalName: string;
  at: string;
}

const LIMIT = 40;
const buffer: RecentAlert[] = [];

/** In-memory only: powers `/latest` in the bot. Losing it on restart is fine. */
export function remember(portal: Portal, jobs: Job[]): void {
  for (const job of jobs) {
    buffer.unshift({
      job,
      portalId: portal.id,
      portalName: portal.name ?? portal.id,
      at: new Date().toISOString(),
    });
  }
  buffer.length = Math.min(buffer.length, LIMIT);
}

export function latest(n = 10): RecentAlert[] {
  return buffer.slice(0, Math.max(1, Math.min(n, LIMIT)));
}

export function count(): number {
  return buffer.length;
}
