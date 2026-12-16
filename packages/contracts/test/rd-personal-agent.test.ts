import { expect, it } from 'vitest';
import { PersonalAvailability, PersonalCommand, PersonalCreate, PersonalDiscovery, PersonalUnread } from '../src/rd/browser';

it('概览仅声明入口，私人提醒计数不带原文', () => {
  expect(PersonalAvailability.safeParse({}).success).toBe(true);
  expect(PersonalAvailability.safeParse({ personalAgent: true, unread: 1 }).success).toBe(false);
  expect(PersonalUnread.safeParse({ unread: 0 }).success).toBe(true);
  expect(PersonalUnread.safeParse({ unread: 1, text: '原话' }).success).toBe(false);
});

it('个人摘录不能指定其他所有者或扩大读取范围', () => {
  const note = { title: '周会', text: '待核对', requestId: 'x' };
  expect(PersonalCreate.parse(note)).toEqual(note);
  for (const extra of [{ owner: 'a' }, { text: ' ' }, { task: { id: 'a' } }, { projectId: 'p' }])
    expect(PersonalCreate.safeParse({ ...note, ...extra }).success).toBe(false);
  expect(PersonalDiscovery.safeParse({ summary: 'x', findings: [{ issue: '没引用' }], checklist: [], replyDraft: 'x' }).success).toBe(false);
});

it('长期读取必须有截止，提醒点早于截止，变更必须指明事项版本', () => {
  const watch = { action: 'watch', expectedVersion: 1, dueAt: '2026-12-18T03:00:00Z' };
  expect(PersonalCommand.parse(watch)).toEqual(watch);
  for (const extra of [{ dueAt: undefined }, { remindAt: watch.dueAt }, { expectedVersion: undefined }, { action: 'send' }])
    expect(PersonalCommand.safeParse({ ...watch, ...extra }).success).toBe(false);
});
