import { z } from 'zod';
import { AcceptanceCheck, ProjectCommand } from './evidence';
import { AgentCapability } from './configuration';
import type { WorkKind } from './workitem';

export const TaskKind = z.enum(['coding', 'review']);
export type TaskKind = z.infer<typeof TaskKind>;

export const DeliveryKind = z.enum(['diff', 'push', 'merge_request', 'report', 'analysis_report', 'release_record', 'proposal']);
export type DeliveryKind = z.infer<typeof DeliveryKind>;

export function isDeliveryAllowed(taskKind: TaskKind, delivery: DeliveryKind): boolean {
  return taskKind === 'review' ? delivery === 'report' : delivery !== 'report';
}

/** v3 按工作项类型判断成果形态；v1/v2 仍用 `isDeliveryAllowed`。 */
export function isDeliveryAllowedFor(workKind: WorkKind, delivery: DeliveryKind): boolean {
  switch (workKind) {
    case 'code':
      return delivery === 'diff' || delivery === 'push' || delivery === 'merge_request';
    case 'review':
      return delivery === 'report';
    case 'analysis':
      return delivery === 'analysis_report';
    case 'release':
      return delivery === 'release_record';
    case 'proposal':
      return delivery === 'proposal';
  }
}

export const CreateEmployeeBody = z.object({
  requestId: z.string().min(1),
  name: z.string().min(1).max(40),
  templateId: z.string().min(1),
  templateVersion: z.string().min(1).optional(),
  scopeText: z.string().max(200).optional(),
  projectId: z.string().min(1),
  environmentId: z.string().min(1),
}).strict();

export const EmployeeStateBody = z.object({
  expectedVersion: z.number().int().positive(),
  state: z.enum(['paused', 'disabled', 'ready']),
}).strict();

export const UpdateEmployeeConfigurationBody = z.object({
  expectedVersion: z.number().int().positive(),
  name: z.string().min(1).max(40).optional(),
  scopeText: z.string().max(200).optional(),
  templateVersion: z.string().min(1).max(100).optional(),
}).strict();

export const UpdateEnvironmentBody = z.object({
  expectedVersion: z.number().int().positive(),
  dependencyPolicy: z.enum(['none', 'approved_commands']).optional(),
  capabilities: z.array(AgentCapability).optional(),
  protectedPaths: z.array(z.string().min(1)).optional(),
}).strict();

export const CreateProjectBody = z.object({
  requestId: z.string().min(1),
  name: z.string().min(1).max(80),
  repoPath: z.string().min(1).max(2000),
  displayHttpUrl: z.string().min(1).max(2000).optional(),
  baseBranch: z.string().min(1).max(120).default('main'),
  commands: z.array(ProjectCommand).max(20).optional(),
  protectedPaths: z.array(z.string().min(1)).max(40).default(['.git/**']),
  conventionsRef: z.string().min(1).max(200).default('README.md'),
  conventionsText: z.string().max(8000).default(''),
  codeHostKind: z.enum(['fake', 'gitlab', 'github']).optional(),
  remoteProjectRef: z.string().min(1).max(200).optional(),
}).strict().superRefine((value, context) => {
  if (value.commands && new Set(value.commands.map((command) => command.id)).size !== value.commands.length) {
    context.addIssue({ code: 'custom', path: ['commands'], message: 'Project command IDs must be unique' });
  }
});
export type CreateProjectBody = z.infer<typeof CreateProjectBody>;

/** Pod NetworkPolicy accepts explicit IPv4 addresses/CIDRs with optional TCP ports. */
export const SandboxEgressEntry = z.string().trim().refine((value) => {
  const match = /^((?:\d{1,3}\.){3}\d{1,3})(?:\/(\d{1,2}))?(?::(\d{1,5}))?$/.exec(value);
  if (!match) return false;
  const [, ip, prefix, port] = match;
  return ip!.split('.').every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet) &&
    (prefix === undefined || (Number(prefix) > 0 && Number(prefix) <= 32)) &&
    (port === undefined || (Number(port) > 0 && Number(port) <= 65535));
}, 'Expected an explicit IPv4 address or CIDR with an optional TCP port');

import { TaskCardRules, ParallelRules } from './project-policy';
export const UpdateProjectBody = z.object({
  taskCard: TaskCardRules.optional(),
  parallel: ParallelRules.optional(),
  expectedVersion: z.number().int().positive(),
  name: z.string().min(1).max(80).optional(),
  baseBranch: z.string().min(1).optional(),
  commands: z.array(ProjectCommand).optional(),
  egress: z.array(SandboxEgressEntry).max(20).optional(),
  protectedPaths: z.array(z.string().min(1)).optional(),
  conventionsText: z.string().max(8000).optional(),
  codeHostKind: z.enum(['fake', 'gitlab', 'github']).optional(),
  remoteProjectRef: z.string().min(1).max(200).nullable().optional(),
}).strict().superRefine((value, context) => {
  if (value.commands && new Set(value.commands.map((command) => command.id)).size !== value.commands.length) {
    context.addIssue({ code: 'custom', path: ['commands'], message: 'Project command IDs must be unique' });
  }
});

export function refineTaskSource(value: { sourceTaskId?: string | undefined; sourceDeliveryVersion?: number | undefined; taskKind?: TaskKind | undefined }, context: z.RefinementCtx): void {
  if (Boolean(value.sourceTaskId) !== (value.sourceDeliveryVersion !== undefined)) {
    context.addIssue({ code: 'custom', path: ['sourceDeliveryVersion'], message: 'Source task and delivery version must be supplied together' });
  }
  if (value.sourceTaskId && value.taskKind !== 'coding') {
    context.addIssue({ code: 'custom', path: ['taskKind'], message: 'Only a separate coding task can reference a review delivery' });
  }
}

export const CreateTaskBody = z.object({
  taskKind: TaskKind.default('coding'),
  goal: z.string().min(1).max(4000),
  employeeId: z.string().min(1),
  projectId: z.string().min(1),
  requestId: z.string().min(1),
  sourceTaskId: z.string().min(1).optional(),
  sourceDeliveryVersion: z.number().int().positive().optional(),
}).strict().superRefine(refineTaskSource);

export const OptionAnswer = z.object({ questionId: z.string().min(1), optionId: z.string().min(1) }).strict();
export const TextAnswer = z.object({ questionId: z.string().min(1), text: z.string().trim().min(1).max(500) }).strict();
export const QuestionAnswer = z.union([OptionAnswer, TextAnswer]);
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

export const AnswersBody = z.object({
  expectedVersion: z.number().int().positive(),
  answers: z.array(QuestionAnswer).min(1).max(3),
}).strict();
export type AnswersBody = z.infer<typeof AnswersBody>;

/** v3 FR-5.4：创建后 1 分钟内改正工作项类型；评审需要绑定 MR。 */
export const ChangeWorkKindBody = z.object({
  expectedVersion: z.number().int().positive(),
  workKind: z.enum(['code', 'review', 'analysis']),
  /** 评审工作项的目标 MR；不传时沿用已冻结的目标。 */
  mergeRequestIid: z.number().int().positive().optional(),
}).strict();

export const SavePlanBody = z.object({
  expectedVersion: z.number().int().positive(),
  acceptance: z.array(z.string().min(1)).min(1).max(8).optional(),
  acceptanceChecks: z.array(AcceptanceCheck).max(8).optional(),
  allowedPaths: z.array(z.string().min(1)).max(20).optional(),
  delivery: DeliveryKind.optional(),
}).strict();

export const StartBody = z.object({
  expectedVersion: z.number().int().positive(),
  planVersionId: z.string().min(1),
}).strict();

/** A task-group message is never an approval to run, expand scope or restart work. */
export const TaskNoteBody = z.strictObject({
  expectedVersion: z.int().positive(),
  text: z.string().trim().min(1).max(2000),
});
export type TaskNoteBody = z.infer<typeof TaskNoteBody>;
export type TaskNoteReceipt = { recorded: 'note' | 'pending_scope'; requires?: 'plan_upgrade' };
export function requestsScopeChange(text: string) {
  // This only labels a suggestion for review. A missed match must never authorize execution.
  return /补(?:充|上)?(?:一下)?\s*(?:一[条个项])?\s*(?:要求|需求|条件)|顺便|另外再|再加一个|另外做|补(?:充|一下|上)?(?:一条)?验收|新增(?:范围|条件)|(?:调整|修改|变更)(?:一下)?(?:要求|范围|计划|验收)|(?:按|根据).{0,24}(?:重出|重做|重写|重新(?:生成|提交|出))|(?:请|需要)(?:重出|返工|重做)/u.test(text);
}

export const MessageBody = z.object({
  expectedVersion: z.number().int().positive(),
  text: z.string().min(1).max(2000),
  clientHint: z.string().optional(),
  upgrade: z.boolean().optional(),
  openRelated: z.boolean().optional(),
  forceContinue: z.boolean().optional(),
}).strict();

export const StopBody = z.object({
  expectedVersion: z.number().int().positive(),
  intent: z.enum(['pause', 'cancel']),
}).strict();

export const ResumeBody = z.object({
  expectedVersion: z.number().int().positive(),
}).strict();

export const RetryBody = z.object({
  expectedVersion: z.number().int().positive(),
}).strict();

/** Zero-based indices in the immutable evidence, in the order shown to the reviewer. */
export const ManualConfirmation = z.strictObject({
  evidenceId: z.string().trim().min(1).max(160),
  checkIndexes: z.array(z.number().int().nonnegative()).min(1).max(256)
    .refine(rows => rows.every((row, i) => i === 0 || rows[i - 1]! < row)),
});
export type ManualConfirmation = z.infer<typeof ManualConfirmation>;

/** A task's leading member labels address the reviewer’s feedback. They are not the feedback itself. */
export function reworkComment(text = '', memberNames: readonly string[] = []): string {
  let body = text.replace(/^[\s\p{Cf}]+/u, '').trimEnd();
  const names = memberNames.filter(Boolean).sort((a, b) => b.length - a.length);
  // Check the whole message independently of what we trim for display. A separator
  // can be part of a real path or expression, so never discard it to discover a label.
  const separators = /^[\s\p{Cf}\p{P}\p{S}]*$/u;
  // Normalize list markers only for validation. Keep the original feedback for review.
  const labels = body.replace(/^[\t ]*(?:[-*+•·‣▪–—]|\d+[.)、])[\t ]*(?=[@＠])/gmu, '');
  const parts = labels.split(/[@＠]/u);
  if (/^[@＠]/u.test(labels) && !body.includes('`') && parts.every((part, index) => separators.test(part) ||
      (index > 0 && names.some(name => part.startsWith(name) && separators.test(part.slice(name.length)))))) return '';
  while (/^[@＠]/u.test(body)) {
    const name = names.find(value => body.startsWith(value, 1) && !/\w/u.test(body[value.length + 1] ?? ''));
    if (!name) break;
    // An exact member name can itself contain a slash. A prefix of a path, package
    // or handle is not an address, even when its first part matches a member.
    const tail = body.slice(name.length + 1);
    if (/^[./-]\w/u.test(tail) || (name.includes('/') && tail.startsWith('@'))) break;
    // A spaced slash separates labels. Keep /@vite/client, .env and !flag intact.
    body = tail.replace(/^[\s\p{Cf},，、:：;；。.!！?？…]+(?:\/\s+)?(?=[@＠])/u, '')
      .replace(/^[\s\p{Cf},，、:：;；]+/u, '');
  }
  return /[^\s\p{Cf}@＠,，、:：;；。.!！?？…]/u.test(body) ? body : '';
}

const RevisionRef = z.strictObject({ memoryId: z.string().trim().min(1).max(160), revision: z.number().int().positive() });
export const GrowthFeedbackItem = RevisionRef.extend({ outcome: z.enum(['same_cause', 'unrelated', 'unknown']) });
export type GrowthFeedbackItem = z.infer<typeof GrowthFeedbackItem>;
export const REMEDIATION_MAX_MINUTES = 10_080;
export const RemediationMinutes = z.number().int().min(0).max(REMEDIATION_MAX_MINUTES);

export const DecisionBody = z.object({
  manualConfirmation: ManualConfirmation.optional(),
  expectedVersion: z.number().int().positive(),
  decision: z.enum(['accept', 'reject', 'partial']),
  comment: z.string().max(2000).optional(),
  commentIds: z.array(z.string().min(1).max(160)).max(100).optional(),
  /** 兼容旧客户端，仅表示已明确关联同因的经验。 */
  recurringMemoryRevisionIds: z.array(RevisionRef).max(20).optional(),
  memoryFeedback: z.array(GrowthFeedbackItem).min(1).max(20).optional(),
  /** 本次退回的人工补救分钟数。未填写不代表零。 */
  remediationMinutes: RemediationMinutes.optional(),
  scopeChange: z.enum(['none', 'expand']).optional(),
}).strict().refine(value => !value.manualConfirmation || value.decision === 'accept',
  { message: '只有验收通过时可提交人工核对结果' })
  .refine(value => value.decision !== 'reject' || !!reworkComment(value.comment),
    { message: '请填写具体退回意见', path: ['comment'] })
  .refine(value => value.remediationMinutes === undefined || value.decision === 'reject',
    { message: '只有退回时可记录人工补救时间', path: ['remediationMinutes'] })
  .refine(value => {
    if (value.memoryFeedback && value.recurringMemoryRevisionIds) return false;
    const items = value.memoryFeedback ?? value.recurringMemoryRevisionIds;
    if (!items?.length) return true;
    return value.decision === 'reject' && new Set(items.map(item => item.memoryId)).size === items.length;
  }, { message: '只在退回时用一种格式提交经验判断，每条经验限一个修订' });

export const KillSwitchBody = z.object({
  enabled: z.boolean(),
}).strict();

/** 禁止携带 token。strict 会拒绝未知字段。 */
export const GitlabConnectionBody = z.object({
  acknowledge: z.literal(true).optional(),
}).strict();

export const SINGLE_WORKFLOW = 'starmate-single-v1';

/** 单兵主链。边的方向：后者 dependsOn 前者。无 parallel_with / integrates_into。 */
export const SINGLE_NODE_TYPES = [
  'understand',
  'await_plan_approval',
  'prepare_workspace',
  'execute',
  'verify',
  'publish',
  'await_review',
] as const;
export type SingleNodeType = (typeof SINGLE_NODE_TYPES)[number];
export const TREE_NODE_TYPES = [
  'understand', 'await_plan_approval', 'prepare_workspace', 'await_children',
  'integrate', 'verify', 'publish', 'await_review',
] as const;
export type TreeNodeType = (typeof TREE_NODE_TYPES)[number];
