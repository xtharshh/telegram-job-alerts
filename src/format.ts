import { humanAgo } from './normalize.js';
import type { Job, Portal } from './types.js';

/**
 * Message rendering only — no transport, no config, no Node APIs.
 * Shared verbatim by the Node worker and the Cloudflare Worker.
 */

export const MAX_MESSAGE = 3800; // Telegram's hard limit is 4096; leave room for the header.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function oneLine(s: string, max = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** One compact block per job — scannable on a phone, no walls of text. */
export function jobBlock(job: Job): string {
  const lines: string[] = [];
  lines.push(`<b><a href="${escapeHtml(job.url)}">${escapeHtml(oneLine(job.title, 110))}</a></b>`);

  const meta: string[] = [];
  if (job.location) meta.push(`📍 ${escapeHtml(oneLine(job.location, 60))}`);
  else if (job.remote) meta.push('📍 Remote');
  if (job.department) meta.push(`🧩 ${escapeHtml(oneLine(job.department, 40))}`);
  if (job.employmentType) meta.push(`⏱ ${escapeHtml(oneLine(job.employmentType, 30))}`);
  if (job.salary) meta.push(`💰 ${escapeHtml(oneLine(job.salary, 40))}`);
  if (job.postedAt) {
    const ago = humanAgo(job.postedAt);
    if (ago) meta.push(`🕒 ${ago}`);
  }
  if (meta.length > 0) lines.push(meta.join(' · '));

  return lines.join('\n');
}

/** Sorts newest-first when dates exist, then packs jobs into Telegram-sized messages. */
export function formatJobsMessage(portal: Portal, jobs: Job[], totalNew: number, maxJobs: number): string[] {
  const sorted = [...jobs].sort((a, b) => {
    const ta = a.postedAt ? Date.parse(a.postedAt) : 0;
    const tb = b.postedAt ? Date.parse(b.postedAt) : 0;
    return tb - ta;
  });

  const shown = sorted.slice(0, maxJobs);
  const hidden = totalNew - shown.length;

  const company = portal.name ?? 'New jobs';
  const header = `<b>🆕 ${totalNew} new job${totalNew === 1 ? '' : 's'} · ${escapeHtml(company)}</b>`;

  const footerParts = [new Date().toISOString().slice(11, 16) + ' UTC'];
  if (portal.resolved?.adapter) footerParts.unshift(portal.resolved.adapter);
  const footer = `<i>${escapeHtml(footerParts.join(' · '))}</i>`;

  const messages: string[] = [];
  let current = header;

  for (const job of shown) {
    const block = `\n\n${jobBlock(job)}`;
    if (current.length + block.length > MAX_MESSAGE && current !== header) {
      messages.push(current);
      current = header;
    }
    current += block;
  }

  if (hidden > 0) current += `\n\n<i>+${hidden} more on the portal</i>`;
  current += `\n\n${footer}`;
  messages.push(current);

  return messages;
}

export function formatBaselineMessage(portal: Portal, count: number): string {
  const label = escapeHtml(portal.name ?? portal.id);
  const via = portal.resolved?.adapter ? ` via <code>${escapeHtml(portal.resolved.adapter)}</code>` : '';
  return [
    `👀 <b>Now watching ${label}</b>${via}`,
    `${count} job${count === 1 ? '' : 's'} found right now — those are already live, so I won't spam you with them.`,
    `From here on, only <b>new</b> postings get sent.`,
  ].join('\n');
}

export function formatFailureMessage(portal: Portal, error: string): string {
  return [
    `⚠️ <b>${escapeHtml(portal.name ?? portal.id)}</b> failed to scrape.`,
    `<code>${escapeHtml(oneLine(error, 300))}</code>`,
    `I'll keep retrying with backoff. If it stays broken, the site probably changed its layout.`,
  ].join('\n');
}

export function stripTags(html: string): string {
  return html
    .replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, '$2 ($1)')
    .replace(/<\/?(b|i|u|s|code|pre)( [^>]*)?>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
