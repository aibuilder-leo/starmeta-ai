import { expect, it } from 'vitest';
import { ChatCreate, ChatSummary } from '../src/rd/chat';

it('keeps employee conversations independent from project chats without breaking old summaries', () => {
  for (const input of [{}, { employeeId: 'e' }, { projectId: 'p' }]) expect(ChatCreate.parse(input)).toEqual(input);
  const mixed = { employeeId: 'e', projectId: 'p' };
  expect(ChatCreate.safeParse(mixed).success).toBe(false);
  const now = new Date().toISOString();
  const old = { ...mixed, id: '00000000-0000-4000-8000-000000000001', title: '已有对话', createdAt: now, updatedAt: now };
  expect(ChatSummary.parse(old)).toEqual(old);
});
