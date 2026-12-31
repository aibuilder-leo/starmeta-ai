import { describe, expect, it } from 'vitest';
import { DEFAULT_PERSONAL_LIMITS, initialBudget, inheritBudget, PersonalBudgetChange, TaskBudgetChange } from '../src/rd';

describe('个人执行预算', () => {
  const limits = { ...DEFAULT_PERSONAL_LIMITS, attemptTimeoutMs: 24 * 60_000 };
  const change = { expectedVersion: 0, confirmed: true, limits };
  it('requires confirmation, all four dimensions and a version, never an account identifier', () => {
    expect(PersonalBudgetChange.parse(change)).toEqual(change);
    for (const field of [{ confirmed: false }, { expectedVersion: undefined }, { owner: 'someone' }])
      expect(PersonalBudgetChange.safeParse({ ...change, ...field }).success).toBe(false);
    for (const field of [{ maxWallMs: 1 }, { weeklyWallMs: 0 }, { maxConcurrentWorkItems: 21 },
      { attemptTimeoutMs: 61 * 60_000 }, { attemptTimeoutMs: 1.5 * 60_000 }, { spentMs: 0 }])
      expect(PersonalBudgetChange.safeParse({ ...change, limits: { ...limits, ...field } }).success).toBe(false);
  });
  it('limits task changes to duration, without resetting usage, retry counts or model costs', () => {
    const update = { ...change, expectedVersion: 12, limits: { maxWallMs: 7_200_000, attemptTimeoutMs: null } };
    expect(TaskBudgetChange.parse(update)).toEqual(update);
    expect(TaskBudgetChange.safeParse({ ...update, limits }).success).toBe(false);
    expect(TaskBudgetChange.safeParse({ ...update, limits: { ...update.limits, humanRetries: 0 } }).success).toBe(false);
    const usage = { attemptTimeoutMs: 60_000, spentMs: 90_000, humanRetries: 2, spentModelCostMilli: 3 };
    expect(inheritBudget(initialBudget(usage))).toMatchObject(usage);
    expect(initialBudget().attemptTimeoutMs).toBeUndefined();
  });
});
