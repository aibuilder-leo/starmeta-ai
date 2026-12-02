import { randomUUID } from 'node:crypto';
import { OutboxRetryableError, OutboxUnknownError, type OutboxChannel } from './outbox';
import type { OutboxRow } from './automation-store';

export interface WpsCard {
  kind: string;
  summary: string;
  dedupeKey: string;
  [key: string]: unknown;
}
export interface WpsClient {
  sendCard(chatId: string, card: WpsCard): Promise<{ messageId: string }>;
  updateCard(chatId: string, messageId: string, card: WpsCard): Promise<void>;
  findCardByDedupeKey(chatId: string, dedupeKey: string): Promise<{ messageId: string } | null>;
}

export class FakeWpsClient implements WpsClient {
  readonly cards = new Map<string, { chatId: string; card: WpsCard }>();
  private readonly keys = new Map<string, string>();
  retryNext = false;
  unknownNext = false;

  async sendCard(chatId: string, card: WpsCard): Promise<{ messageId: string }> {
    if (this.retryNext) { this.retryNext = false; throw new OutboxRetryableError('synthetic_retry'); }
    const key = JSON.stringify([chatId, card.dedupeKey]);
    const messageId = this.keys.get(key) ?? `wps_${randomUUID()}`;
    this.keys.set(key, messageId); this.cards.set(messageId, { chatId, card });
    if (this.unknownNext) { this.unknownNext = false; throw new OutboxUnknownError('synthetic_unknown'); }
    return { messageId };
  }
  async updateCard(chatId: string, messageId: string, card: WpsCard): Promise<void> {
    if (this.retryNext) { this.retryNext = false; throw new OutboxRetryableError('synthetic_retry'); }
    const existing = this.cards.get(messageId);
    if (!existing || existing.chatId !== chatId) throw new OutboxRetryableError('card_missing');
    this.cards.set(messageId, { chatId, card });
    this.keys.set(JSON.stringify([chatId, card.dedupeKey]), messageId);
    if (this.unknownNext) { this.unknownNext = false; throw new OutboxUnknownError('synthetic_unknown'); }
  }
  async findCardByDedupeKey(chatId: string, dedupeKey: string): Promise<{ messageId: string } | null> {
    const messageId = this.keys.get(JSON.stringify([chatId, dedupeKey]));
    return messageId ? { messageId } : null;
  }
}

export class WpsOutboxChannel implements OutboxChannel {
  readonly name = 'im_wps';
  constructor(readonly client: WpsClient) {}
  async send(row: OutboxRow): Promise<{ externalRef: string }> {
    const target = JSON.parse(row.target_json) as { chatId?: string; messageId?: string; cardKey?: string };
    if (!target.chatId) throw new OutboxRetryableError('missing_chat');
    const card = { ...JSON.parse(row.payload_json) as WpsCard, dedupeKey: row.dedupe_key };
    if (row.kind === 'card.update') {
      const messageId = target.messageId ?? (target.cardKey ? (await this.client.findCardByDedupeKey(target.chatId, target.cardKey))?.messageId : undefined);
      if (!messageId) throw new OutboxRetryableError('card_missing');
      await this.client.updateCard(target.chatId, messageId, card);
      return { externalRef: messageId };
    }
    return { externalRef: (await this.client.sendCard(target.chatId, card)).messageId };
  }
  async reconcile(row: OutboxRow): Promise<'sent' | 'missing'> {
    const target = JSON.parse(row.target_json) as { chatId?: string };
    if (!target.chatId) return 'missing';
    return await this.client.findCardByDedupeKey(target.chatId, row.dedupe_key) ? 'sent' : 'missing';
  }
}
