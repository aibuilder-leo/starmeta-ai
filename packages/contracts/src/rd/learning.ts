import { z } from 'zod';
import { GitCommitSha } from './evidence';

const id = z.string().trim().min(1).max(200);
const revision = z.number().int().positive();
const shortText = z.string().trim().min(1).max(200);
const description = z.string().trim().min(1).max(300);
const proposalId = z.string().regex(/^gl_[a-f0-9]{64}$/);

export const GrowthLearningQuery = z.strictObject({ projectId: id });
export const GrowthLearningTarget = z.strictObject({ id, proposalId });
export const GrowthLearningMethod = z.strictObject({
  trigger: description, exclude: description, stopWhen: description,
  steps: z.array(shortText).min(1).max(6),
  checks: z.array(shortText).min(1).max(6),
});
export type GrowthLearningMethod = z.infer<typeof GrowthLearningMethod>;

export const GrowthLearningCase = z.strictObject({
  kind: z.enum(['positive', 'negative', 'regression']), goal: description, expected: description,
});
export type GrowthLearningCase = z.infer<typeof GrowthLearningCase>;
const cases = z.array(GrowthLearningCase).min(2).max(8)
  .refine(list => list.some(row => row.kind === 'positive') && list.some(row => row.kind === 'negative'),
    '请同时保留适用与不适用的样例')
  .refine(list => new Set(list.map(row => row.goal.normalize('NFKC').replace(/\s+/g, '').toLowerCase())).size === list.length,
    '请使用不同的任务描述');

export const GrowthLearningEvidence = z.strictObject({
  taskId: id, taskPublicNumber: id, sourceId: id, at: z.iso.datetime(),
  kind: z.enum(['rejected', 'failed', 'false_pass', 'accepted', 'passed', 'control']),
  deliveryVersion: revision.nullable(), summary: shortText,
  employeeRevisionId: id.optional(), memoryId: id.optional(), memoryRevision: revision.optional(),
  baseSha: GitCommitSha.optional(), commitSha: GitCommitSha.optional(), planVersionId: id.optional(),
}).refine(row => Boolean(row.memoryId) === Boolean(row.memoryRevision), '记忆来源须包含修订号')
  .refine(row => Boolean(row.baseSha) === Boolean(row.commitSha) && Boolean(row.baseSha) === Boolean(row.planVersionId),
    '保留基线、候选提交和计划版本')
  .refine(row => row.kind !== 'control' || Boolean(row.planVersionId), '正常对照须保留验证候选和基线');
export type GrowthLearningEvidence = z.infer<typeof GrowthLearningEvidence>;

// 仅供评审与练习准备，不含可执行代码、权限或发布指令。证据有变时原提案不能继续流转。
export const GrowthLearningDraft = z.strictObject({ method: GrowthLearningMethod, cases });
export type GrowthLearningDraft = z.infer<typeof GrowthLearningDraft>;
export const GrowthLearningProposal = GrowthLearningDraft.extend({
  id: proposalId, version: revision, state: z.enum(['draft', 'ready', 'dismissed']),
  priority: z.enum(['urgent', 'high', 'normal']), changed: z.boolean(),
  signal: z.enum(['recurrence', 'verification', 'false_pass', 'review']),
  title: shortText, lastSeenAt: z.iso.datetime(), taskCount: revision, resolvedCount: z.number().int().nonnegative(),
  // One human estimate per distinct matching rejection. No estimate is different from a recorded zero.
  remediationMinutes: z.number().int().nonnegative().nullable(), remediationTaskCount: z.number().int().nonnegative(),
  evidence: z.array(GrowthLearningEvidence).min(1).max(12),
}).refine(item => item.resolvedCount <= item.taskCount && item.remediationTaskCount <= item.taskCount)
  .refine(item => (item.remediationMinutes === null) === (item.remediationTaskCount === 0), '有补救记录时须注明覆盖的主任务数')
  .refine(item => item.evidence.some(row => ['rejected', 'failed', 'false_pass'].includes(row.kind)))
  .refine(item => {
    if (item.signal !== 'recurrence') return true;
    const rejected = item.evidence.filter(row => row.kind === 'rejected');
    const first = rejected[0];
    if (!first?.memoryId || !first.memoryRevision) return false;
    const roots = new Set(rejected.map(row => row.taskId));
    return roots.size >= 2 && roots.size <= item.taskCount && rejected.every(row =>
      row.memoryId === first.memoryId && row.memoryRevision === first.memoryRevision);
  }, '同因提案至少需要两个主任务对同一经验修订的退回证据')
  .refine(item => item.evidence.every(row => row.kind !== 'control' || (item.signal === 'verification'
    && !item.evidence.some(other => other.kind !== 'control' && other.taskId === row.taskId))),
  '对照须来自其他主任务');
export type GrowthLearningProposal = z.infer<typeof GrowthLearningProposal>;

export const GrowthLearningPage = GrowthLearningQuery.extend({
  employeeId: id, templateId: id, since: z.iso.datetime(), until: z.iso.datetime(), canManage: z.boolean(),
  items: z.array(GrowthLearningProposal).max(30), truncated: z.boolean(),
});
export type GrowthLearningPage = z.infer<typeof GrowthLearningPage>;

const control = GrowthLearningQuery.extend({ expectedVersion: revision });
export const GrowthLearningDecision = z.discriminatedUnion('action', [
  control.extend({ action: z.literal('edit'), ...GrowthLearningDraft.shape }),
  control.extend({ action: z.enum(['ready', 'dismiss', 'reopen']) }),
]);
export type GrowthLearningDecision = z.infer<typeof GrowthLearningDecision>;
