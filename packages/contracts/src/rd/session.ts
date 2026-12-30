import { z } from 'zod';
import { AgentCapability, intersectCapabilities } from './configuration';
import { AcceptanceCheck, ContentHash } from './evidence';
import { GateRuleId } from './gate-policy';
import { DeliveryKind, refineTaskSource, TaskKind } from './schemas';
import { AutonomyPolicies } from './states';
import { RunnerPreference, type RunnerKind } from './runner';
import { ChildSessionRequest } from './child-session';
import { ProjectEgress } from './release';
import { WorkKind, WorkTarget, taskKindOf, type SourceCategory } from './workitem';
import { ReviewTarget } from './review-target';
import type { SandboxView, SessionWorkOutput } from './sandbox';
import type { TeamMember } from './team';
export { RunnerKind, RunnerPreference } from './runner';

export const SourceKind = z.enum(['web', 'im_wps', 'schedule', 'gitlab_event', 'api', 'parent', 'derived', 'proposal', 'task_card', 'inbound']);
export type SourceKind = z.infer<typeof SourceKind>;
export const AutonomyPolicy = z.enum(AutonomyPolicies);
export type AutonomyPolicy = z.infer<typeof AutonomyPolicy>;

export const SessionBudget = z.object({
  maxWallMs: z.number().int().positive(), maxModelCostMilli: z.number().int().nonnegative(),
  maxRetries: z.number().int().min(0).max(10),
}).strict();
export type SessionBudget = z.infer<typeof SessionBudget>;
export const WRITE_CAPABILITIES = ['edit_code', 'run_tests', 'publish_branch', 'create_mr'] as const;
/** 对目标仓库/远端/流水线产生外部副作用的能力；只读降级时连同写入能力一起撤销。 */
export const EXTERNAL_EFFECT_CAPABILITIES = ['publish_branch', 'create_mr', 'comment_mr', 'trigger_pipeline'] as const;
const WRITE_AUTHORITY = new Set<AgentCapability>([...WRITE_CAPABILITIES, ...EXTERNAL_EFFECT_CAPABILITIES]);
const isWriteCapability = (capability: AgentCapability): boolean => (WRITE_CAPABILITIES as readonly AgentCapability[]).includes(capability);

export const AuthorizationSnapshot = z.object({
  schemaVersion: z.literal(1), taskKind: TaskKind, planHash: ContentHash, epoch: z.number().int().positive(),
  capabilities: z.array(AgentCapability), allowedPaths: z.array(z.string().min(1)).max(20),
  protectedPaths: z.array(z.string().min(1)), commands: z.array(z.string().min(1)),
  networkAllow: z.array(z.string().min(1)), budget: SessionBudget, gatePolicyVersion: z.string().min(1),
  approvedGateIds: z.array(z.string().min(1)), degraded: z.enum(['question_timeout']).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.taskKind === 'review' || value.degraded) && value.capabilities.some(isWriteCapability)) {
    ctx.addIssue({ code: 'custom', path: ['capabilities'], message: 'Read-only snapshot cannot include write capabilities' });
  }
  if (value.taskKind === 'review' && value.commands.length) {
    ctx.addIssue({ code: 'custom', path: ['commands'], message: 'Review cannot run commands' });
  }
  if (value.networkAllow.length) {
    ctx.addIssue({ code: 'custom', path: ['networkAllow'], message: 'networkAllow must be empty' });
  }
});
export type AuthorizationSnapshot = z.infer<typeof AuthorizationSnapshot>;
/**
 * v3 授权快照（schemaVersion 2）：允许项目配置的出网主机白名单，其余语义与 v2 相同。
 * v2 快照（schemaVersion 1）保持冻结，因为既有契约测试断言 `networkAllow` 非空被拒；
 * 这是与设计 3.1 的已知偏离，见交付说明。
 */
export const AuthorizationSnapshotV3 = z.object({
  schemaVersion: z.literal(2), taskKind: TaskKind, planHash: ContentHash, epoch: z.number().int().positive(),
  capabilities: z.array(AgentCapability), allowedPaths: z.array(z.string().min(1)).max(20),
  protectedPaths: z.array(z.string().min(1)), commands: z.array(z.string().min(1)),
  networkAllow: ProjectEgress, budget: SessionBudget, gatePolicyVersion: z.string().min(1),
  approvedGateIds: z.array(z.string().min(1)), degraded: z.enum(['question_timeout']).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.taskKind === 'review' || value.degraded) && value.capabilities.some(isWriteCapability)) {
    ctx.addIssue({ code: 'custom', path: ['capabilities'], message: 'Read-only snapshot cannot include write capabilities' });
  }
  if (value.taskKind === 'review' && value.commands.length) {
    ctx.addIssue({ code: 'custom', path: ['commands'], message: 'Review cannot run commands' });
  }
});
export type AuthorizationSnapshotV3 = z.infer<typeof AuthorizationSnapshotV3>;
export function snapshotCapabilities(taskKind: TaskKind, ...ceilings: readonly (readonly AgentCapability[])[]): AgentCapability[] {
  const capabilities = intersectCapabilities(...ceilings);
  return taskKind === 'review' ? capabilities.filter((capability) => !isWriteCapability(capability)) : capabilities;
}
/** 只读降级：同时撤销写入能力与对外部系统的副作用能力（并集去重），命令清空。 */
export function degradeSnapshotReadOnly(snapshot: AuthorizationSnapshot, reason: 'question_timeout'): AuthorizationSnapshot;
export function degradeSnapshotReadOnly(snapshot: AuthorizationSnapshotV3, reason: 'question_timeout'): AuthorizationSnapshotV3;
export function degradeSnapshotReadOnly(
  snapshot: AuthorizationSnapshot | AuthorizationSnapshotV3, reason: 'question_timeout',
): AuthorizationSnapshot | AuthorizationSnapshotV3 {
  return { ...snapshot, capabilities: snapshot.capabilities.filter((capability) => !WRITE_AUTHORITY.has(capability)), commands: [], degraded: reason };
}
export function snapshotAllows(snapshot: AuthorizationSnapshot, capability: AgentCapability, currentEpoch: number): boolean {
  return snapshot.epoch === currentEpoch && snapshot.capabilities.includes(capability);
}
export const PublishedPlanInput = z.object({
  summary: z.string().min(1).max(500),
  stages: z.array(z.object({ title: z.string().min(1).max(200) }).strict()).min(1).max(12),
  allowedPaths: z.array(z.string().min(1)).min(1).max(20),
  acceptance: z.array(z.string().min(1)).min(1).max(8),
  acceptanceChecks: z.array(AcceptanceCheck).max(8).default([]),
  riskyActions: z.array(z.object({ ruleId: GateRuleId, detail: z.string().min(1).max(500) }).strict()).max(10).default([]),
  assumptions: z.array(z.string().min(1).max(300)).max(10).default([]),
  apiChanges: z.array(z.string().min(1).max(300)).max(10).default([]),
  children: z.array(ChildSessionRequest).max(4).default([]),
  delivery: DeliveryKind,
}).strict();
export type PublishedPlanInput = z.infer<typeof PublishedPlanInput>;

/** Default inference only; the caller may explicitly override the task kind. */
export function inferTaskKind(goal: string): TaskKind {
  const text = goal.toLowerCase();
  const review = ['评审', '审查', '代码审查', 'review', '只读', 'audit', '审计'].some((word) => text.includes(word)) ||
    /看一下.{0,100}有没有问题/.test(text);
  const write = ['修复', '实现', '新增', '添加', '修改', '重构', 'fix', 'implement', 'add', 'refactor'].some((word) => text.includes(word));
  return review && !write ? 'review' : 'coding';
}
export const CreateSessionBody = z.object({
  requestId: z.string().min(1), goal: z.string().min(1).max(4000), taskKind: TaskKind.optional(),
  workKind: WorkKind.optional(), target: WorkTarget.optional(),
  desktopMapRevision: ContentHash.optional(),
  /** v3 评审：只给 MR 编号，头提交由平台从代码托管回读并冻结（界面无法提供头提交）。 */
  mergeRequestIid: z.number().int().positive().optional(),
  reviewTarget: ReviewTarget.optional(),
  employeeId: z.string().min(1).optional(), projectId: z.string().min(1).optional(),
  memberEmployeeIds: z.array(z.string().min(1)).max(3).optional(),
  runnerPref: RunnerPreference.default('auto'), sourceTaskId: z.string().min(1).optional(),
  sourceDeliveryVersion: z.number().int().positive().optional(),
}).strict().superRefine((value, ctx) => {
  const workKind = value.workKind ?? (value.reviewTarget ? 'review' : undefined);
  const derivedTaskKind = value.taskKind ?? (workKind ? taskKindOf(workKind) : inferTaskKind(value.goal));
  if (value.desktopMapRevision && (!value.projectId || value.runnerPref !== 'local' || derivedTaskKind !== 'coding'
    || value.workKind || value.target || value.memberEmployeeIds || value.sourceTaskId || value.reviewTarget || value.mergeRequestIid)) {
    ctx.addIssue({ code: 'custom', path: ['desktopMapRevision'], message: '桌面地图仅适用于指定项目的本机单人开发任务' });
  }
  if (value.reviewTarget) {
    if ((value.workKind && value.workKind !== 'review') || derivedTaskKind !== 'review') {
      ctx.addIssue({ code: 'custom', path: ['reviewTarget'], message: 'Review targets require a review work item' });
    }
    if ((value.mergeRequestIid !== undefined && value.mergeRequestIid !== value.reviewTarget.iid) ||
      (value.target && (value.target.type !== 'merge_request' || value.target.iid !== value.reviewTarget.iid))) {
      ctx.addIssue({ code: 'custom', path: ['reviewTarget', 'iid'], message: 'Review target must agree with other target fields' });
    }
  }
  if (value.taskKind !== undefined && value.workKind !== undefined && value.taskKind !== taskKindOf(value.workKind)) {
    ctx.addIssue({ code: 'custom', path: ['taskKind'], message: 'taskKind must match workKind' });
  }
  refineTaskSource({ ...value, taskKind: derivedTaskKind }, ctx);
});
export type CreateSessionBody = z.infer<typeof CreateSessionBody>;

export function chooseRunner(input: {
  pref: RunnerPreference; projectCloudAllowed: boolean; cloudFirstApproved: boolean;
  local: { available: boolean; freeSlots: number }; cloud: { available: boolean; freeSlots: number };
  preferCloud?: boolean;
}): { kind: 'run'; runner: RunnerKind } | { kind: 'gate'; ruleId: 'first_cloud_run' } |
  { kind: 'queue'; reason: 'no_capacity' | 'runner_offline' } | { kind: 'reject'; reason: 'cloud_not_allowed' } {
  const ready = (runner: { available: boolean; freeSlots: number }) => runner.available && runner.freeSlots > 0;
  const queue = (available: boolean) => ({ kind: 'queue', reason: available ? 'no_capacity' : 'runner_offline' }) as const;
  const cloudRun = () => input.cloudFirstApproved ? { kind: 'run', runner: 'cloud' } as const : { kind: 'gate', ruleId: 'first_cloud_run' } as const;
  if (input.pref === 'local') return ready(input.local) ? { kind: 'run', runner: 'local' } : queue(input.local.available);
  if (input.pref === 'cloud') {
    if (!input.projectCloudAllowed) return { kind: 'reject', reason: 'cloud_not_allowed' };
    if (!input.cloudFirstApproved) return cloudRun();
    return ready(input.cloud) ? cloudRun() : queue(input.cloud.available);
  }
  if (input.preferCloud && input.projectCloudAllowed && input.cloudFirstApproved && ready(input.cloud)) return cloudRun();
  if (ready(input.local)) return { kind: 'run', runner: 'local' };
  if (input.projectCloudAllowed && ready(input.cloud)) return cloudRun();
  return queue(input.local.available || input.cloud.available);
}
export const SessionSource = z.object({
  kind: SourceKind, ref: z.record(z.string(), z.string().max(500)).default({}),
  inboundEventId: z.string().optional(), triggerId: z.string().optional(), trial: z.boolean().default(false),
}).strict();
export type SessionSource = z.infer<typeof SessionSource>;

/**
 * X8: coarse plan progress for the read-only session view. Plan stages cannot be mapped to
 * execution nodes (`checkpoint.stageIndex` counts internal nodes, not plan stage indexes), so the
 * platform exposes one coarse phase derived from the task state / current node instead of ticking
 * individual steps. Never model-reported.
 */
export const SessionPhase = z.enum(['understanding', 'executing', 'verifying', 'publishing']);
export type SessionPhase = z.infer<typeof SessionPhase>;
/** Read-only trace for one published plan. Counts exclude guesses and never carry answer text. */
export const PlanReplySummary = z.strictObject({
  planId: z.string().min(1),
  choices: z.number().int().nonnegative(),
  written: z.number().int().nonnegative(),
  askedAt: z.iso.datetime({ precision: 3 }),
  answeredAt: z.iso.datetime({ precision: 3 }),
  publishedAt: z.iso.datetime({ precision: 3 }),
}).refine(v => v.choices + v.written > 0 && v.askedAt <= v.answeredAt && v.answeredAt <= v.publishedAt);
export type PlanReplySummary = z.infer<typeof PlanReplySummary>;

export const PlanProgress = z.object({ phase: SessionPhase }).strict();
export type PlanProgress = z.infer<typeof PlanProgress>;

/**
 * X8: one-line "needs you" summary computed inside the session list query. `text` is built only
 * from platform-generated fields (gate rule label, question title prefix, fixed failure text,
 * fixed publish text); never model free text beyond the question title or external source text.
 */
export const SessionAttentionKind = z.enum(['gate', 'question', 'review', 'failed', 'publish']);
export type SessionAttentionKind = z.infer<typeof SessionAttentionKind>;
export const SessionAttention = z.object({ kind: SessionAttentionKind, text: z.string().min(1).max(120) }).strict();
export type SessionAttention = z.infer<typeof SessionAttention>;

/**
 * v3 只读视图：工作项类型、来源、目标与团队/沙箱实况。`team` 为 null 表示未组队，
 * `sandboxes` 为空表示没有拉取沙箱。仅类型：`team.ts` / `sandbox.ts` 的 schema 由服务端
 * 和界面分别校验，契约入口只用类型引用，避免 ESM 运行时循环依赖。
 */
export type SessionWorkView = {
  workKind: WorkKind;
  analysisMode?: AnalysisMode;
  sourceCategory: SourceCategory;
  target: WorkTarget;
  team: TeamMember[] | null;
  sandboxes: SandboxView[];
  /** null 表示本轮尚未接入工作沙箱。旧版本未提供此字段。 */
  workOutput?: SessionWorkOutput | null;
};

export const AnalysisMode = z.enum(['code_only', 'with_systems']);
export type AnalysisMode = z.infer<typeof AnalysisMode>;
