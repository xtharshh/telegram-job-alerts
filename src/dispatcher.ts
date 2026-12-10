import { sendTelegramTo, type ChatOutcome } from './notify.js';
import { pendingChats, type Outbox } from './outbox.js';
import { metrics } from './metrics.js';
import { log } from './log.js';

export interface DrainResult {
  sent: number;
  failed: number;
  pending: number;
}

const TICK_MS = 5_000;

/**
 * Drains the outbox. Runs on its own timer so a slow or failing Telegram never
 * blocks scraping — the queue absorbs the outage and retries with backoff.
 */
export class Dispatcher {
  private timer?: NodeJS.Timeout;
  private draining = false;
  private stopped = false;

  constructor(
    private readonly outbox: Outbox,
    /** Injectable so delivery failure handling can be tested without Telegram. */
    private readonly send: (chats: string[], messages: string[]) => Promise<Record<string, ChatOutcome>> = sendTelegramTo,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.drainOnce(), TICK_MS);
    void this.drainOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    // Best effort: one last attempt for anything already due.
    await this.drainOnce().catch(() => undefined);
  }

  async drainOnce(): Promise<DrainResult> {
    const result: DrainResult = { sent: 0, failed: 0, pending: this.outbox.size };
    if (this.draining) return result;
    this.draining = true;

    try {
      const due = this.outbox.due();
      if (due.length === 0) {
        metrics.set('jobalerts_outbox_pending', {}, this.outbox.size);
        return result;
      }

      for (const item of due) {
        const chats = pendingChats(item);
        if (chats.length === 0) {
          this.outbox.remove(item.id);
          continue;
        }

        const outcomes = await this.send(chats, [item.text]);
        const delivered: string[] = [];
        let error: string | undefined;

        for (const [chat, outcome] of Object.entries(outcomes)) {
          if (outcome.ok) delivered.push(chat);
          else error = outcome.error ?? 'send failed';
        }

        if (delivered.length > 0) {
          this.outbox.markDelivered(item.id, delivered);
          result.sent += delivered.length;
          metrics.inc('jobalerts_messages_sent_total', { kind: item.kind });
        }

        if (error) {
          const status = this.outbox.fail(item.id, error);
          result.failed++;
          metrics.inc('jobalerts_delivery_failures_total', { kind: item.kind });
          if (status === 'dropped') {
            metrics.inc('jobalerts_alerts_dropped_total', {});
            log.error('dropping alert after repeated delivery failure', {
              portal: item.portalId,
              kind: item.kind,
              err: error,
            });
          } else {
            log.warn('delivery failed, will retry', { portal: item.portalId, kind: item.kind, err: error });
          }
        }
      }

      await this.outbox.flush();
    } catch (err) {
      log.error('outbox drain crashed', err);
    } finally {
      this.draining = false;
      result.pending = this.outbox.size;
      metrics.set('jobalerts_outbox_pending', {}, this.outbox.size);
    }

    return result;
  }

  /** Flush everything now, ignoring backoff. Used by the CLI before it exits. */
  async flushAll(maxRounds = 5): Promise<DrainResult> {
    const total: DrainResult = { sent: 0, failed: 0, pending: 0 };
    for (let i = 0; i < maxRounds; i++) {
      const now = Date.now();
      for (const item of this.outbox.list()) {
        if (pendingChats(item).length > 0) item.nextAttemptAt = now;
      }
      const round = await this.drainOnce();
      total.sent += round.sent;
      total.failed += round.failed;
      total.pending = round.pending;
      if (round.pending === 0 || round.failed === 0) break;
      if (this.stopped) break;
    }
    return total;
  }
}
