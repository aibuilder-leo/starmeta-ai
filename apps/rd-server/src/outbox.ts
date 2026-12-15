import { OUTBOX_MAX_ATTEMPTS, outboxBackoffMs } from '@starmeta-ai/contracts/rd';
import type { AutomationStore, OutboxRow } from './automation-store';

export interface OutboxChannel {
  name: string;
  send(row: OutboxRow): Promise<{ externalRef: string }>;
  reconcile(row: OutboxRow): Promise<'sent' | 'missing'>;
}
export class OutboxRetryableError extends Error {}
export class OutboxUnknownError extends Error {}
/** The send never started and the recipient or request is no longer eligible. */
export class OutboxCancelledError extends Error {}

export class FakeOutboxChannel implements OutboxChannel {
  readonly sent = new Map<string, string>();
  constructor(readonly name: string) {}
  async send(row: OutboxRow): Promise<{ externalRef: string }> {
    const externalRef = this.sent.get(row.dedupe_key) ?? `fake:${row.id}`;
    this.sent.set(row.dedupe_key, externalRef);
    return { externalRef };
  }
  async reconcile(row: OutboxRow): Promise<'sent' | 'missing'> {
    return this.sent.has(row.dedupe_key) ? 'sent' : 'missing';
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new OutboxUnknownError('timeout')), timeoutMs);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export class OutboxWorker {
  private readonly channels: Map<string, OutboxChannel>;
  constructor(private readonly store: AutomationStore, channels: OutboxChannel[] = [], private readonly timeoutMs = 15_000) {
    this.channels = new Map(channels.map((channel) => [channel.name, channel]));
  }

  async tick(now: Date): Promise<void> {
    for (const row of this.store.dueOutbox(now.toISOString())) {
      const channel = this.channels.get(row.channel);
      if (!channel) {
        this.store.patchOutbox(row.id, row.state, { state: 'failed_final', last_error: 'channel_not_connected', next_attempt_at: null });
        continue;
      }
      if (row.state === 'unknown') {
        try {
          const result = await withTimeout(channel.reconcile(row), this.timeoutMs);
          if (result === 'sent') this.store.patchOutbox(row.id, 'unknown', { state: 'sent', last_error: null, next_attempt_at: null });
          else if (result === 'missing') this.store.patchOutbox(row.id, 'unknown', {
            state: row.attempts >= OUTBOX_MAX_ATTEMPTS ? 'failed_final' : 'failed_retryable', last_error: 'reconciled_missing',
            next_attempt_at: row.attempts >= OUTBOX_MAX_ATTEMPTS ? null : new Date(now.getTime() + outboxBackoffMs(row.attempts)).toISOString(),
          });
        } catch { /* Outcome remains unknown until reconciliation succeeds. */ }
        continue;
      }
      const attempts = row.attempts + 1;
      if (!this.store.patchOutbox(row.id, row.state, { state: 'sending', attempts, next_attempt_at: null })) continue;
      try {
        const result = await withTimeout(channel.send({ ...row, state: 'sending', attempts }), this.timeoutMs);
        if (!result || typeof result.externalRef !== 'string' || !result.externalRef) throw new OutboxUnknownError('invalid result');
        this.store.patchOutbox(row.id, 'sending', { state: 'sent', external_ref: result.externalRef, last_error: null });
      } catch (error) {
        if (error instanceof OutboxCancelledError) {
          this.store.patchOutbox(row.id, 'sending', { state: 'failed_final', last_error: 'no_longer_applicable', next_attempt_at: null });
          continue;
        }
        const retryable = error instanceof OutboxRetryableError;
        const final = retryable && attempts >= OUTBOX_MAX_ATTEMPTS;
        this.store.patchOutbox(row.id, 'sending', {
          state: final ? 'failed_final' : retryable ? 'failed_retryable' : 'unknown',
          last_error: final ? 'attempt_limit' : retryable ? 'retryable' : 'unknown',
          next_attempt_at: retryable && !final ? new Date(now.getTime() + outboxBackoffMs(attempts)).toISOString() : null,
        });
      }
    }
  }
}
