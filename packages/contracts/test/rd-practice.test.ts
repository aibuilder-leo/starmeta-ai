import { describe, expect, it } from 'vitest';
import { PracticeCheckDecision, PracticePair, PracticePreparation } from '../src/rd';
import { PracticePreparation as BrowserPreparation } from '../src/rd/browser';

const query = { projectId: 'p', employeeId: 'e', proposalId: 'gl_' + 'a'.repeat(64), version: 2 };
const row = { kind: 'positive', revision: 1, updatedAt: '2026-12-24T00:00:00.000Z', sealed: true };
const slots = [row, ...['negative','regression'].map(kind => ({ kind, revision: 0, sealed: false, updatedAt: null }))];
const pair = { taskId: 'task', taskPublicNumber: 'T-1', planVersionId: 'plan', baseSha: '0'.repeat(40),
  failed: { evidenceId: 'f', commitSha: '1'.repeat(40) }, repaired: { evidenceId: 'p', commitSha: '2'.repeat(40) } };

describe('held-out practice preparation', () => {
  it('exposes paired evidence and slot status but never the held-out content', () => {
    const view = { ...query, pairs: [pair], slots };
    expect(PracticePreparation.parse(view)).toEqual(BrowserPreparation.parse(view));
    expect(PracticePreparation.safeParse({ ...view, slots: [row, row, row] }).success).toBe(false);
    expect(BrowserPreparation.safeParse({ ...view, slots: [{ ...row, expected: 'hidden' }, ...slots.slice(1)] }).success).toBe(false);
    expect(PracticePair.safeParse({ ...pair, failed: { ...pair.failed, commitSha: pair.repaired.commitSha } }).success).toBe(false);
  });
  it('limits local recall to distinct numbered positive and negative public cases for one revision', () => {
    const positive = { caseNumber: 1, kind: 'positive', selected: true };
    const negative = { caseNumber: 3, kind: 'negative', selected: false };
    const localRecall = { memoryId: 'm', revision: 2, cases: [positive, negative] };
    const view = { ...query, pairs: [], slots, localRecall };
    expect(BrowserPreparation.parse(view)).toEqual(view);
    for (const invalid of [{ revision: 0 }, { cases: [positive] }, { cases: [positive, { ...negative, caseNumber: 1 }] },
      { cases: [positive, { ...negative, caseNumber: 9 }] }, { cases: [positive, { ...negative, kind: 'regression' }] },
      { cases: [positive, { ...negative, goal: 'hidden' }] }, { expected: 'hidden' }]) {
      expect(PracticePreparation.safeParse({ ...view, localRecall: { ...localRecall, ...invalid } }).success).toBe(false);
    }
  });

  it('requires a versioned, data-only check and rejects attempts to submit a runner, script or answer on withdrawal', () => {
    const decision = { projectId: 'p', expectedVersion: 2, kind: 'negative', expectedRevision: 0, action: 'seal',
      goal: '只读导出', expected: '没有写入' };
    expect(PracticeCheckDecision.parse(decision)).toEqual(decision);
    for (const invalid of [{ command: 'test' }, { goal: ' ' }, { expected: 'x'.repeat(301) }, { action: 'withdraw' },
      { expectedVersion: 0 }, { expectedRevision: -1 }]) {
      expect(PracticeCheckDecision.safeParse({ ...decision, ...invalid }).success).toBe(false);
    }
  });
});
