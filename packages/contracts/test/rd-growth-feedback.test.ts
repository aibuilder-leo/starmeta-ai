import { expect, it } from 'vitest';
import { DecisionBody, EmployeeGrowthEvidence, GrowthRecurrenceStats } from '../src/rd/browser';
import { LocalMemoryList, LocalMemoryListQuery } from '../src/rd';

it('requires an explicit employee and matching scope for local profile counters without changing standard lists', () => {
  const query = { scope: 'employee', scopeRef: 'a', selectionEmployeeId: 'a' };
  expect(LocalMemoryListQuery.parse(query)).toEqual(query);
  expect(LocalMemoryListQuery.parse({ scope: 'global' })).toEqual({ scope: 'global' });
  expect(LocalMemoryListQuery.safeParse({ ...query, scope: 'project', scopeRef: 'p' }).success).toBe(true);
  for (const invalid of [{ scope: 'global' }, { scopeRef: 'b' }, { scopeRef: '' }, { selectionEmployeeId: '' }]) {
    expect(LocalMemoryListQuery.safeParse({ ...query, ...invalid }).success).toBe(false);
  }
  expect(LocalMemoryList.parse({ memories: [] })).toEqual({ memories: [] });
  expect(LocalMemoryList.safeParse({ memories: [], selection: { employeeId: 'a', windowDays: 30 } }).success).toBe(true);
  expect(LocalMemoryList.safeParse({ memories: [], selection: { employeeId: 'a', windowDays: 7 } }).success).toBe(false);
});

it('accepts explicit minutes only on a rejection, including zero, without guessing missing effort', () => {
  const reject = { expectedVersion: 1, decision: 'reject', comment: '补充空结果检查' };
  expect(DecisionBody.parse(reject)).not.toHaveProperty('remediationMinutes');
  for (const remediationMinutes of [0, 25, 10_080]) {
    expect(DecisionBody.parse({ ...reject, remediationMinutes }).remediationMinutes).toBe(remediationMinutes);
  }
  for (const remediationMinutes of [null, '', '10', false, -1, 1.5, 10_081, Infinity]) {
    expect(DecisionBody.safeParse({ ...reject, remediationMinutes }).success).toBe(false);
  }
  for (const decision of ['accept', 'partial']) {
    expect(DecisionBody.safeParse({ ...reject, decision, remediationMinutes: 0 }).success).toBe(false);
  }
});

it('accepts explicit three-way feedback only for rejected deliveries and retains legacy positive labels', () => {
  const reject = { expectedVersion: 3, decision: 'reject', comment: '修复超时重试' };
  const item = { memoryId: 'a', revision: 2, outcome: 'same_cause' };
  const legacy = { recurringMemoryRevisionIds: [{ memoryId: 'a', revision: 2 }] };
  for (const extra of [{}, legacy, { memoryFeedback: [item, { ...item, memoryId: 'b', outcome: 'unrelated' },
    { ...item, memoryId: 'c', outcome: 'unknown' }] }]) {
    expect(DecisionBody.parse({ ...reject, ...extra })).toEqual({ ...reject, ...extra });
  }
  for (const extra of [
    { ...legacy, memoryFeedback: [item] }, { decision: 'accept', memoryFeedback: [item] },
    { decision: 'partial', ...legacy }, { memoryFeedback: [item, { ...item, outcome: 'unknown', revision: 3 }] },
    { memoryFeedback: [{ ...item, outcome: 'other' }] }, { memoryFeedback: [{ ...item, actor: 'caller' }] },
    { memoryFeedback: [] }, { memoryFeedback: [{ ...item, revision: 0 }] },
    { memoryFeedback: Array.from({ length: 21 }, (_, index) => ({ ...item, memoryId: String(index) })) },
  ]) expect(DecisionBody.safeParse({ ...reject, ...extra }).success).toBe(false);
});

it('keeps missing rework judgements outside the denominator and suppresses sparse ratios', () => {
  const stats = { windowDays: 30, selected: 8, executed: 3, verified: 1, reviewed: 6, numerator: 1,
    denominator: 4, unrelated: 2, unknown: 2, rate: null };
  expect(GrowthRecurrenceStats.parse(stats)).toEqual(stats);
  expect(GrowthRecurrenceStats.safeParse({ ...stats, rate: 0.25 }).success).toBe(false);
  expect(GrowthRecurrenceStats.safeParse({ ...stats, denominator: 6, rate: 1 / 6 }).success).toBe(false);
  expect(GrowthRecurrenceStats.safeParse({ ...stats, denominator: 5, unknown: 1, rate: 0.2 }).success).toBe(true);
});

it('requires project totals to agree with the employee cohort', () => {
  const counts = { total: 7, completed: 6, selected: 4, executed: 3, verified: 1, reviewed: 6,
    firstPassed: 2, firstPassRate: 2 / 6, rejected: 4, sameCause: 1, unrelated: 1, unknown: 1, unlinked: 1 };
  const byProject = [{ ...counts, projectId: 'p', projectName: '项目' }];
  const value = { ...counts, windowDays: 30, byProject };
  expect(EmployeeGrowthEvidence.parse(value)).toEqual(value);
  for (const change of [{ unknown: 0 }, { firstPassRate: null }, { completed: 7 }, { byProject: [...byProject, ...byProject] }]) {
    expect(EmployeeGrowthEvidence.safeParse({ ...value, ...change }).success).toBe(false);
  }
});
