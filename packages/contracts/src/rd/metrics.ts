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
