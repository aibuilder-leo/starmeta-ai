import { expect, it } from 'vitest';
import { kstaffBeijingDay, KstaffAction, KstaffPreview, KstaffQuery, KstaffReceipt, KstaffScheduleInfo, KstaffScheduleUpdate,
  KstaffUpload, kstaffNextAction, previousKstaffPeriod } from '../src/rd';

it('preselects closed periods across Beijing midnight, week and month boundaries', () => {
  const monday = new Date('2024-03-31T16:00:00Z');
  expect(kstaffBeijingDay(new Date('2024-12-31T15:59:59Z'))).toBe('2024-12-31');
  expect(kstaffBeijingDay(new Date('2024-12-31T16:00:00Z'))).toBe('2025-01-01');
  expect(previousKstaffPeriod('daily', monday)).toBe('2024-03-31');
  expect(previousKstaffPeriod('weekly', monday)).toBe('2024-03-25');
  expect(previousKstaffPeriod('monthly', monday)).toBe('2024-03-31');
  expect(previousKstaffPeriod('monthly', new Date('2024-03-31T15:59:59Z'))).toBe('2024-02-29');
});

it('only sends the allowed report shape for that period, never a caller-supplied payload', () => {
  const base = { employee_code: 'sample', period_type: 'weekly', period: '2026-12-07' };
  const sections = [{ title: '知识拓宽｜验收经验', content: '以前：待确认\n现在：已确认\n预期：供后续工作参考' }];
  const metrics = [{ metric_id: 1, data: '85%' }];
  for (const data of [{ kind: 'metric', metrics }, { kind: 'growth', sections }]) {
    expect(KstaffUpload.safeParse({ ...base, ...data }).success).toBe(true);
    expect(KstaffUpload.safeParse({ ...base, ...data, period_type: 'daily' }).success).toBe(false);
  }
  expect(KstaffUpload.safeParse({ ...base, kind: 'work-report', period_type: 'daily', sections }).success).toBe(true);
  for (const data of [{ kind: 'metric', metrics: [...metrics, ...metrics] }, { kind: 'metric', metrics: [] },
    { kind: 'work-report', sections: [{ title: '日报', content: '字'.repeat(501) }] },
    { kind: 'growth', sections: [{ title: '有进步', content: '好多了' }] }, { kind: 'work-report', period: '2026-02-29', sections }]) {
    expect(KstaffUpload.safeParse({ ...base, ...data }).success).toBe(false);
  }
  const action = { periodType: 'weekly', period: base.period, kind: 'metric',
    action: 'submit', confirmation: 'sha256:' + 'a'.repeat(64) };
  expect(KstaffAction.safeParse(action).success).toBe(true);
  expect(KstaffAction.safeParse({ ...action, action: 'replace' }).success).toBe(true);
  expect(KstaffAction.safeParse({ ...action, action: 'replace', periodType: 'daily' }).success).toBe(false);
  expect(KstaffAction.safeParse({ ...action, action: 'receipt', recordId: '12' }).success).toBe(false);
  expect(KstaffAction.safeParse({ ...action, employee_code: 'other', metrics }).success).toBe(false);
});

it('only allows a StarMate-wide report with no project or child agent override', () => {
  const query = { periodType: 'daily', period: '2026-12-23' };
  expect(KstaffQuery.parse(query)).toEqual(query);
  const action = { ...query, kind: 'work-report', action: 'submit', confirmation: 'sha256:' + '1'.repeat(64) };
  for (const override of [{ employeeId: 'emp' }, { projectId: 'p' }, { employeeCode: 'v1' }, { subject: 'child' }]) {
    expect(KstaffQuery.safeParse({ ...query, ...override }).success).toBe(false);
    expect(KstaffAction.safeParse({ ...action, ...override }).success).toBe(false);
  }
  const summary = { projects: 0, received: 0, children: 0, verified: 0, reviewed: 0, accepted: 0, firstPassRate: null, activity: [] };
  const preview = { start: query.period, end: query.period, dataStart: query.period, employeeCode: null, blocked: null, reports: [], summary };
  expect(KstaffPreview.safeParse({ ...preview, subject: '星伴' }).success).toBe(true);
  expect(KstaffPreview.safeParse({ ...preview, subject: '子员工' }).success).toBe(false);
});

it('accepts only explicit on/off times for all product cycles and never accepts routing or credential overrides', () => {
  const times = { daily: '00:10', weekly: '09:00', monthly: null };
  const update = { times, expectedVersion: 'sha256:' + '1'.repeat(64) };
  expect(KstaffScheduleUpdate.parse(update)).toEqual(update);
  for (const invalid of [{ daily: null }, { ...times, daily: '24:00' }, { ...times, weekly: '9:30' },
    { ...times, daily: '12:60' }, { ...times, employeeId: 'emp' }])
    expect(KstaffScheduleUpdate.safeParse({ ...update, times: invalid }).success).toBe(false);
  for (const extra of [{ employeeCode: 'child' }, { projectId: 'p' }, { token: 'fake' }, { expectedVersion: '' }])
    expect(KstaffScheduleUpdate.safeParse({ ...update, ...extra }).success).toBe(false);
});

it('keeps schedule controls available without preview data and excludes administrator identity and credentials', () => {
  const empty = { daily: null, weekly: null, monthly: null };
  const schedule = { version: 'sha256:' + '1'.repeat(64), paused: null, times: { ...empty, daily: '00:10' },
    next: { ...empty, daily: '2024-01-01T16:10:00Z' }, last: empty };
  const stopped = { employeeCode: 'star', stopped: true, schedule };
  expect(KstaffScheduleInfo.parse(stopped)).toEqual(stopped);
  expect(KstaffScheduleInfo.safeParse({ employeeCode: null, stopped: false, schedule: null }).success).toBe(true);
  expect(KstaffScheduleInfo.safeParse({ ...stopped, token: 'fake' }).success).toBe(false);
  expect(KstaffScheduleInfo.safeParse({ ...stopped, schedule: { ...schedule, owner: 'private' } }).success).toBe(false);
});

it('does not conflate an unknown POST outcome with a verifiable receipt', () => {
  const receipt = { at: '2026-01-01T01:02:03.000Z', recordId: '12345' };
  for (const status of ['pending', 'success', 'failed']) {
    expect(KstaffReceipt.safeParse({ ...receipt, status }).success).toBe(true);
    expect(KstaffReceipt.safeParse({ ...receipt, status, recordId: null }).success).toBe(status === 'failed');
    expect(KstaffReceipt.safeParse({ ...receipt, status, recordId: '0' }).success).toBe(false);
  }
  expect(KstaffReceipt.safeParse({ ...receipt, status: 'unknown' }).success).toBe(false);
  expect(KstaffReceipt.safeParse({ ...receipt, status: 'unknown', recordId: null }).success).toBe(true);
});

it('allows only receipt checks while pending and prevents resubmitting an unchanged success', () => {
  const receipt = { status: 'success' as const, at: '2026-01-01T01:02:03.000Z', recordId: '12' };
  const report = { receipt, changed: false, requiresOverwrite: true, blocked: null };
  expect(kstaffNextAction(report, null)).toBeNull();
  expect(kstaffNextAction({ ...report, changed: true }, null)).toBe('replace');
  expect(kstaffNextAction({ ...report, changed: true, blocked: '样本不足' }, null)).toBeNull();
  expect(kstaffNextAction({ ...report, receipt: { ...receipt, status: 'pending' } }, '仅可预览')).toBe('receipt');
  expect(kstaffNextAction({ ...report, receipt: null, requiresOverwrite: false }, null)).toBe('submit');
});
