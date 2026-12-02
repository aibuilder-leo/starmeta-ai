import { describe, expect, it } from 'vitest';
import { inboundDedupeKey, outboxBackoffMs, transitionOutbox, OUTBOX_MAX_ATTEMPTS } from '../src/rd';

describe('inbound and outbox', () => {
  it('deduplicates by source and fences unknown outcomes', () => {
    expect(inboundDedupeKey('api', '123')).toBe('api:123');
    expect(() => inboundDedupeKey('api', '')).toThrow();
    expect(transitionOutbox('pending', 'claim')).toBe('sending');
    expect(transitionOutbox('sending', 'timeout')).toBe('unknown');
    expect(() => transitionOutbox('unknown', 'claim')).toThrow();
    expect(transitionOutbox('unknown', 'reconciled_missing')).toBe('failed_retryable');
    expect(transitionOutbox('unknown', 'reconciled_sent')).toBe('sent');
    expect(transitionOutbox('failed_retryable', 'claim')).toBe('sending');
    expect(transitionOutbox('sending', 'ack')).toBe('sent');
    expect(outboxBackoffMs(0)).toBe(1000);
    expect(outboxBackoffMs(20)).toBe(900000);
    expect(OUTBOX_MAX_ATTEMPTS).toBe(6);
  });
});
