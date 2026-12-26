import { describe, expect, it } from 'vitest';
import { GrowthLearningEvidence, GrowthLearningDecision, GrowthLearningPage, GrowthLearningQuery, GrowthLearningTarget } from '../src/rd';
import { GrowthLearningPage as BrowserPage } from '../src/rd/browser';

const id = 'gl_' + 'a'.repeat(64);
const at = '2026-12-10T00:00:00.000Z';
const method = {
  trigger: '改动订单重试时', exclude: '仅改样式', stopWhen: '新订单无法正常写入时停止试验',
  steps: ['重复提交合成订单', '再提交新订单'], checks: ['核对持久化数量及订单内容'],
};
const cases = [
  { kind: 'positive', goal: '修复订单重复导入', expected: '重复提交不新增' },
  { kind: 'negative', goal: '改订单表头颜色', expected: '无须做写入专项检查' },
];
const decision = { action: 'edit', projectId: 'p', expectedVersion: 1, method, cases };
const evidence = { taskId: 'task', taskPublicNumber: 'T-001', kind: 'false_pass', sourceId: 'review', deliveryVersion: 2, at, summary: '遗漏边界' };
const item = { id, version: 1, state: 'draft', priority: 'urgent', changed: false, signal: 'false_pass',
  title: '重新核对边界条件', taskCount: 1, resolvedCount: 0, remediationMinutes: null, remediationTaskCount: 0, lastSeenAt: at, evidence: [evidence], method, cases };
const page = { projectId: 'p', employeeId: 'emp', templateId: 'dev', since: at, until: at, canManage: true, items: [item], truncated: false };

describe('employee learning contracts', () => {
  it('uses the same strict, evidence-bound page in the browser and server', () => {
    expect(BrowserPage.parse(GrowthLearningPage.parse(page))).toEqual(page);
    for (const invalid of [{ evidence: [] }, { resolvedCount: 2 }, { taskCount: 0 }, { state: 'active' },
      { evidence: [{ ...evidence, rawLog: 'private' }] }, { requiredCapabilities: ['write'] }]) {
      expect(GrowthLearningPage.safeParse({ ...page, items: [{ ...item, ...invalid }] }).success).toBe(false);
    }
    expect(GrowthLearningTarget.parse({ id: 'emp', proposalId: id }).id).toBe('emp');
    expect(GrowthLearningTarget.safeParse({ id: 'emp', proposalId: 'random' }).success).toBe(false);
    expect(GrowthLearningQuery.safeParse({ projectId: 'p', employeeId: 'spoofed' }).success).toBe(false);
  });

  it('keeps unknown remediation costs distinct from known zero and constrains coverage to the group', () => {
    const check = (remediationMinutes: number | null, remediationTaskCount: number) =>
      BrowserPage.safeParse({ ...page, items: [{ ...item, remediationMinutes, remediationTaskCount }] }).success;
    expect(check(null, 0)).toBe(true);
    expect(check(0, 1)).toBe(true);
    expect(check(14, 1)).toBe(true);
    for (const [minutes, tasks] of [[null, 1], [0, 0], [1, 2], [-1, 1], [1.5, 1], [1, -1]] as const) {
      expect(check(minutes, tasks)).toBe(false);
    }
  });

  it('pairs source identities with exact revisions and commits', () => {
    const source = { memoryId: 'm', memoryRevision: 2, employeeRevisionId: 'rev' };
    const candidate = { baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), planVersionId: 'v2' };
    expect(GrowthLearningEvidence.parse({ ...evidence, ...source, ...candidate })).toMatchObject({ ...source, ...candidate });
    for (const partial of [{ memoryId: 'm' }, { memoryRevision: 1 }, { commitSha: candidate.commitSha },
      { ...candidate, planVersionId: '' }, { ...candidate, baseSha: 'branch' }]) {
      expect(GrowthLearningEvidence.safeParse({ ...evidence, ...partial }).success).toBe(false);
    }
  });

  it('requires separate rejected roots tied to one memory revision for confirmed recurrences', () => {
    const a = { ...evidence, kind: 'rejected', memoryId: 'rule', memoryRevision: 1, summary: '网络超时后重复写入订单' };
    const b = { ...a, taskId: 'other', taskPublicNumber: 'T-002', sourceId: 'another-review' };
    const accepted = { ...evidence, kind: 'accepted', sourceId: 'fixed', deliveryVersion: 3 };
    const check = (rows: unknown[], taskCount = 2) => ({
      ...page, items: [{ ...item, taskCount, signal: 'recurrence', evidence: rows }],
    });
    expect(BrowserPage.parse(GrowthLearningPage.parse(check([a, b, accepted])))).toEqual(check([a, b, accepted]));
    for (const invalid of [
      check([a, accepted]), check([a, { ...b, taskId: a.taskId }]), check([a, b], 1),
      check([a, { ...b, memoryId: 'other' }]), check([a, { ...b, memoryRevision: 2 }]),
      check([a, { ...b, memoryId: undefined, memoryRevision: undefined }]),
    ]) {
      expect(GrowthLearningPage.safeParse(invalid).success).toBe(false);
      expect(BrowserPage.safeParse(invalid).success).toBe(false);
    }
  });

  it('distinguishes independently verified controls from later passes on the original task', () => {
    const identity = { baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), planVersionId: 'v2' };
    const control = { ...evidence, ...identity, kind: 'control', taskId: 'other' };
    const failed = { ...evidence, ...identity, kind: 'failed' };
    const check = (rows: object[]) => GrowthLearningPage.safeParse({
      ...page, items: [{ ...item, signal: 'verification', evidence: rows }],
    }).success;
    expect(check([failed, control])).toBe(true);
    expect(check([control])).toBe(false);
    expect(check([failed, { ...control, taskId: failed.taskId }])).toBe(false);
    expect(check([failed, { ...evidence, kind: 'control', taskId: 'other' }])).toBe(false);
  });

  it('requires distinct applicable and excluded exercises with bounded actions and independent checks', () => {
    expect(GrowthLearningDecision.parse(decision)).toEqual(decision);
    const health = { kind: 'regression', goal: '新文件首次导入', expected: '允许正常新增' };
    expect(GrowthLearningDecision.safeParse({ ...decision, cases: [...cases, health] }).success).toBe(true);
    for (const invalid of [{ cases: [cases[0], health] }, { cases: [cases[1], health] },
      { cases: [cases[0]] }, { cases: [cases[0], { ...cases[1], kind: 'positive' }] },
      { cases: [cases[0], { ...cases[1], goal: '修复 订单重复导入 ' }] }, { cases: Array(9).fill(cases[0]) },
      { method: { ...method, stopWhen: undefined } }, { method: { ...method, stopWhen: '  ' } },
      { method: { ...method, stopWhen: '字'.repeat(301) } }, { remediationMinutes: 999 },
      { method: { ...method, trigger: '   ' } }, { method: { ...method, checks: [] } },
      { method: { ...method, steps: ['字'.repeat(201)] } }, { method: { ...method, commands: ['run'] } }]) {
      expect(GrowthLearningDecision.safeParse({ ...decision, ...invalid }).success).toBe(false);
    }
  });

  it('does not allow changing evidence, authority, scope or status through a review action', () => {
    const control = { projectId: 'p', expectedVersion: 1 };
    for (const action of ['ready', 'dismiss', 'reopen']) expect(GrowthLearningDecision.parse({ ...control, action }).action).toBe(action);
    for (const invalid of [{ expectedVersion: 0 }, { action: 'accept' }, { action: 'apply' }, { method }, { taskId: 't' },
      { evidence: [evidence] }, { reviewer: 'admin' }, { employeeId: 'other' }]) {
      expect(GrowthLearningDecision.safeParse({ ...control, action: 'ready', ...invalid }).success).toBe(false);
    }
  });
});
