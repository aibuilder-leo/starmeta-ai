import { describe, expect, it } from 'vitest';
import { EmployeeTaskOutcome, employeeTaskOutcome, MetricsQuery, MetricsView, SessionListMetadata, SessionListQuery, TaskStates } from '../src/rd';

describe('RD metrics and session list contracts', () => {
  it('distinguishes stopped, pending and finished employee work from active execution', () => {
    const outcomes = TaskStates.map(state => [state, EmployeeTaskOutcome.parse(employeeTaskOutcome(state, 0))]);
    expect(Object.fromEntries(outcomes)).toEqual({
      queued: 'queued', understanding: 'running', running: 'running', verifying: 'running',
      waiting: 'waiting', review: 'review', stopped: 'stopped', failed: 'failed',
      cancelled: 'cancelled', partial: 'partial', done: 'accepted',
    });
    expect(employeeTaskOutcome('done', 1)).toBe('reworked');
    expect(employeeTaskOutcome('stopped', 1)).toBe('stopped');
  });

  it('uses bounded lookback windows and explicit sample sizes', () => {
    expect(MetricsQuery.parse({})).toEqual({ days: 7 });
    expect(MetricsQuery.parse({ days: '90', employeeId: 'emp_1' })).toEqual({ days: 90, employeeId: 'emp_1' });
    for (const days of ['0', '91', '1.5', '']) expect(MetricsQuery.safeParse({ days }).success).toBe(false);
    const unavailable = {
      windowDays: 7, generatedAt: '2026-12-01T00:00:00.000Z', sampleSize: { reviewed: 4, accepted: 2 },
      acceptedCount: 2, firstPassRate: null, averageReworkRounds: 1.5, noInterventionRate: null,
      weeklyWallMs: 100, weeklyWallLimitMs: 1000, modelCostMilli: null,
    };
    expect(MetricsView.parse(unavailable)).toEqual(unavailable);
    expect(MetricsView.safeParse({ ...unavailable, firstPassRate: 1.01 }).success).toBe(false);
  });

  it('validates a composite cursor and preserves old list parameters', () => {
    const cursor = { updatedAt: '2026-12-01T00:00:00.000Z', id: 'task_1' };
    const before = JSON.stringify(cursor);
    expect(SessionListQuery.parse({ view: 'active' })).toEqual({ view: 'active' });
    expect(SessionListQuery.parse({ view: 'all', before, limit: '30' })).toMatchObject({ before: cursor, limit: 30 });
    expect(SessionListMetadata.parse({ view: 'all', nextBefore: before })).toEqual({ view: 'all', nextBefore: before });
    for (const limit of ['0', '101', 'x']) expect(SessionListQuery.safeParse({ view: 'recent', limit }).success).toBe(false);
    for (const value of ['now', '"now"', JSON.stringify({ updatedAt: cursor.updatedAt }), JSON.stringify({ ...cursor, updatedAt: 'today' })]) {
      expect(SessionListQuery.safeParse({ view: 'all', before: value }).success).toBe(false);
    }
  });
});
