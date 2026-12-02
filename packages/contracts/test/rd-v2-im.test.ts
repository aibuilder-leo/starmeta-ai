import { describe, expect, it } from 'vitest';
import { WpsAction, WpsMessage, WpsSettings } from '../src/rd/browser';

const sender = { userId: 'owner', name: '所有者' };
const message = { messageId: 'm', chatId: 'c', chatType: 'group', sender, text: '@星伴 修复',
  mentions: [{ name: '星伴' }], context: [], sentAt: '2026-01-01T00:00:00.000Z' };
describe('node-free synthetic IM contracts', () => {
  it('bounds and strictly validates messages and context', () => {
    expect(WpsMessage.safeParse(message).success).toBe(true);
    expect(WpsMessage.safeParse({ ...message, extra: true }).success).toBe(false);
    expect(WpsMessage.safeParse({ ...message, text: 'x'.repeat(4001) }).success).toBe(false);
    expect(WpsMessage.safeParse({ ...message, context: Array.from({ length: 21 }, () => ({ sender: 's', text: 't' })) }).success).toBe(false);
    expect(WpsMessage.safeParse({ ...message, sender: { ...sender, extra: true } }).success).toBe(false);
  });
  it('validates strict actions, required rejection notes and secret-free settings', () => {
    const action = { actionId: 'a', sender, sessionId: 's', kind: 'gate_decision', gateId: 'g', decision: 'approve', expectedVersion: 1 };
    expect(WpsAction.safeParse(action).success).toBe(true);
    expect(WpsAction.safeParse({ ...action, decision: 'reject' }).success).toBe(false);
    expect(WpsAction.safeParse({ ...action, decision: 'reject', note: '原因' }).success).toBe(true);
    expect(WpsAction.safeParse({ ...action, answers: [] }).success).toBe(false);
    expect(WpsSettings.safeParse({ enabled: true, ownerUserIds: ['owner'], botName: '星伴', chatProjects: {}, secret: 'x' }).success).toBe(false);
  });
});
