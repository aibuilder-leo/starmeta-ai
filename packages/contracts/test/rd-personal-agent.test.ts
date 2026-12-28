import { expect, it } from 'vitest';
import { PersonalAvailability, PersonalCommand, PersonalCreate, PersonalDiscovery, PersonalUnread, PersonalWatchSummary } from '../src/rd/browser';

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

it('只选工作项时无须虚构会议材料，空白请求仍须校验', () => {
  const request = { requestId: 'check', title: '核对工作项', task: { id: 'a', projectId: 'p' } };
  expect(PersonalCreate.parse(request)).toEqual({ ...request, text: '' });
  expect(PersonalCreate.parse({ ...request, text: '  ' }).text).toBe('');
  expect(PersonalCreate.safeParse({ ...request, task: undefined }).success).toBe(false);
  expect(PersonalCreate.safeParse({ ...request, task: { id: 'a' } }).success).toBe(false);
});

it('长期读取必须有截止，提醒点早于截止，变更必须指明事项版本', () => {
  const watch = { action: 'watch', expectedVersion: 1, dueAt: '2026-12-18T03:00:00Z' };
  expect(PersonalCommand.parse(watch)).toEqual(watch);
  for (const extra of [{ dueAt: undefined }, { remindAt: watch.dueAt }, { expectedVersion: undefined }, { action: 'send' }])
    expect(PersonalCommand.safeParse({ ...watch, ...extra }).success).toBe(false);
});

it('从工作项开启跟进必须明确关联任务和时限，工作页只读跟进状态', () => {
  const dueAt='2026-12-28T12:00:00Z';
  const request={requestId:'n1',title:'等复测',text:'核对修复',task:{id:'a',projectId:'p'},watch:{dueAt}};
  expect(PersonalCreate.parse(request)).toEqual(request);
  for (const extra of [{task:undefined},{watch:{}},{watch:{dueAt,remindAt:dueAt}},{watch:{dueAt,owner:'bob'}}])
    expect(PersonalCreate.safeParse({...request,...extra}).success).toBe(false);
  const summary={id:'12345678-1234-4567-9123-123456789123',version:1,dueAt,nextCheckAt:dueAt};
  expect(PersonalWatchSummary.parse(summary)).toEqual(summary);
  expect(PersonalWatchSummary.safeParse({...summary,source:request.text}).success).toBe(false);
});
