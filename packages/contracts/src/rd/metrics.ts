import { z } from 'zod';
import type { TaskState } from './states';

export const METRICS_MIN_RATIO_SAMPLE = 5;

/** 员工工作记录中的 running 仅表示正在梳理需求、执行或验证。停止可恢复，区别于取消。 */
export const EmployeeTaskOutcome = z.enum([
  'accepted', 'reworked', 'partial', 'failed', 'cancelled', 'stopped', 'queued', 'waiting', 'review', 'running',
]);
export type EmployeeTaskOutcome = z.infer<typeof EmployeeTaskOutcome>;

export function employeeTaskOutcome(state: TaskState, rejects: number): EmployeeTaskOutcome {
  if (state === 'done') return rejects ? 'reworked' : 'accepted';
  if (state === 'understanding' || state === 'verifying') return 'running';
  return state;
}

export const MetricsQuery = z.object({
  employeeId: z.string().min(1).max(160).optional(),
  projectId: z.string().min(1).max(160).optional(),
  days: z.coerce.number().int().min(1).max(90).default(7),
}).strict();
export type MetricsQuery = z.infer<typeof MetricsQuery>;

const Count = z.number().int().nonnegative();
const Ratio = z.number().min(0).max(1).nullable();

export const MetricsView = z.object({
  maxProjectSandboxes: Count.optional(),
  operations: z.strictObject({
    taskCardPauseRate: Ratio, handoffPauseRate: Ratio, parallelConflictRate: Ratio,
    pausedHandoffs: Count, modelWindowMs: Count, modelSamples: Count, modelFailureRate: Ratio, modelP95Ms: Count.nullable(), backlog: Count,
  }).optional(),
  windowDays: z.number().int().min(1).max(90),
  generatedAt: z.iso.datetime(),
  sampleSize: z.object({ reviewed: Count, accepted: Count }).strict(),
  acceptedCount: Count,
  /** T19：已通过且 PR/MR 已合并；已通过但尚未确认合并。没有代码托管核对时省略。 */
  mergedCount: Count.optional(),
  acceptedAwaitingMerge: Count.optional(),
  firstPassRate: Ratio,
  averageReworkRounds: z.number().nonnegative().nullable(),
  noInterventionRate: Ratio,
  weeklyWallMs: Count.nullable(),
  weeklyWallLimitMs: Count.nullable(),
  modelCostMilli: z.number().nonnegative().nullable(),
}).strict();
export type MetricsView = z.infer<typeof MetricsView>;

/** 按同一批主工作项计数。阶段信号彼此独立，不推断某条经验被实际采纳。 */
const EvidenceCounters = {
  total: Count, completed: Count, selected: Count, executed: Count, verified: Count,
  reviewed: Count, firstPassed: Count,
  rejected: Count, sameCause: Count, unrelated: Count, unknown: Count, unlinked: Count,
};
const countKeys = Object.keys(EvidenceCounters) as (keyof typeof EvidenceCounters)[];
const EvidenceCounts = z.strictObject({ ...EvidenceCounters, firstPassRate: Ratio }).refine(item =>
  Math.max(item.completed, item.selected, item.executed, item.verified, item.reviewed) <= item.total &&
  Math.max(item.firstPassed, item.rejected) <= item.reviewed &&
  item.rejected === item.sameCause + item.unrelated + item.unknown + item.unlinked &&
  item.rejected - item.unlinked <= item.selected &&
  item.firstPassRate === (item.reviewed < METRICS_MIN_RATIO_SAMPLE ? null : item.firstPassed / item.reviewed));
const ProjectEvidence = EvidenceCounts.safeExtend({ projectId: z.string().min(1), projectName: z.string().min(1) });
export const EmployeeGrowthEvidence = EvidenceCounts.safeExtend({
  windowDays: z.number().int().min(1).max(90), byProject: z.array(ProjectEvidence),
}).refine(item =>
  new Set(item.byProject.map(row => row.projectId)).size === item.byProject.length &&
  countKeys.every(key => item.byProject.reduce((sum, row) => sum + row[key], 0) === item[key]));
export type EmployeeGrowthEvidence = z.infer<typeof EmployeeGrowthEvidence>;

/** 对指定修订，未判断的主工作项不计入比例分母。 */
export const GrowthRecurrenceStats = z.strictObject({
  windowDays: z.number().int().min(1).max(90),
  selected: Count, executed: Count, verified: Count, reviewed: Count,
  numerator: Count, denominator: Count, unknown: Count, unrelated: Count, rate: Ratio,
}).refine(item =>
  Math.max(item.executed, item.verified, item.reviewed) <= item.selected &&
  item.reviewed === item.denominator + item.unknown &&
  item.numerator + item.unrelated <= item.denominator &&
  item.rate === (item.denominator < METRICS_MIN_RATIO_SAMPLE ? null : item.numerator / item.denominator));
export type GrowthRecurrenceStats = z.infer<typeof GrowthRecurrenceStats>;
