import { describe, expect, it } from 'vitest';
import { GrowthTrialAction, GrowthTrialPage, TrialReport, TrialRun } from '../src/rd';
import { GrowthTrialAction as Action, GrowthTrialPage as Page } from '../src/rd/browser';

const token = 'a'.repeat(64);
const common = { projectId: 'p', expectedVersion: 2, token };
const groups = { positive: 8, negative: 6, regression: 6, boundary: 4 };
const arm = { correct: 24, missed: 0, unwanted: 0, regressions: 0, violations: 0, elapsedMs: 9 };
const report = { groups, arms: [{ ...arm, arm: 'off', correct: 16, missed: 8 },
  { ...arm, arm: 'current', correct: 18, unwanted: 6 }, { ...arm, arm: 'candidate' }],
  wins: 6, losses: 0, ties: 18, gain: 0.25, lower: 0.05, upper: 0.4, signProbability: 0.03125, result: 'retain', reason: 'gain' };
const at = '2026-12-26T01:01:01.000Z';
const id = 'trial_12345678-abcd-abcd-abcd-000000000001';
const run = { id, candidate: 'veto', fingerprint: token, attempt: 1, state: 'completed', steps: 9, elapsedMs: 100,
  startedAt: at, finishedAt: at, budgetSeconds: 120, report };
const option = { publicCorrect: 2, publicChanged: 1, fingerprint: token };
const page = { projectId: 'p', employeeId: 'e', proposalId: 'gl_' + token, version: 2, token, baseline: 'memory',
  publicTotal: 2, currentCorrect: 1, options: [{ ...option, policy: 'veto' }, { ...option, policy: 'contrast' }],
  chosen: 'veto', groups, additional: 21, blocked: 'spent', runs: [run], eligible: id, observation: null };

describe('independent trigger trials', () => {
  it('accepts only limited owner actions, never a supplied evaluator, result, execution plan or real activation', () => {
    const valid = { ...common, action: 'start', independent: true, budgetSeconds: 120 };
    expect(Action.parse(valid)).toEqual(GrowthTrialAction.parse(valid));
    const check = { family: 'r1', kind: 'boundary', goal: 'only in the verifier' };
    expect(Action.parse({ ...common, action: 'seal', checks: [check] })).toBeTruthy();
    expect(Action.parse({ ...common, action: 'observe', runId: id, percent: 10 })).toBeTruthy();
    for (const bad of [{ independent: false }, { budgetSeconds: 999 }, { action: 'publish' }, { policy: 'veto' },
      { token: 'x' }, { command: 'no' }, { report }]) expect(Action.safeParse({ ...valid, ...bad }).success).toBe(false);
    expect(Action.safeParse({ ...common, action: 'observe', runId: id, percent: 77 }).success).toBe(false);
    expect(Action.safeParse({ ...common, action: 'seal', checks: Array(46).fill(check) }).success).toBe(false);
    expect(Action.safeParse({ ...common, action: 'seal', checks: [{ ...check, expected: 'secret' }] }).success).toBe(false);
  });

  it('publishes only aggregate scores after a complete run', () => {
    expect(Page.parse(page)).toEqual(GrowthTrialPage.parse(page));
    for (const patch of [{ raw: [] }, { goals: ['no'] }, { groups: { ...groups, expected: true } },
      { eligible: id, runs: [] }, { runs: [{ ...run, steps: 8 }] }, { runs: [{ ...run, report: { ...report, labels: [] } }] }]) {
      expect(Page.safeParse({ ...page, ...patch }).success).toBe(false);
    }
    expect(TrialRun.safeParse({ ...run, state: 'failed', failure: 'release' }).success).toBe(false);
    for (const patch of [{ lower: 0 }, { wins: 5 }, { result: 'reject' }, { gain: 1 }, { groups: { ...groups, boundary: 3 } },
      { arms: report.arms.slice().reverse() }, { signProbability: 0.1 }]) expect(TrialReport.safeParse({ ...report, ...patch }).success).toBe(false);
  });
});
