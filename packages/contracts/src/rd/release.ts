import { z } from 'zod';
import { ErrorCodes, RdError } from './errors';
import { GitCommitSha } from './evidence';

/**
 * 发布环境清单条目。生产环境不提供发布，因此不能免确认；
 * 清单外的环境按生产处理（`assertReleasable`）。
 */
export const DeployTarget = z.object({
  id: z.string().min(1),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  class: z.enum(['nonprod', 'prod']),
  trigger: z.object({
    ref: z.string().min(1),
    variables: z.record(z.string(), z.string().max(200)).default({}),
  }).strict(),
  watch: z.object({
    systemIds: z.array(z.string().min(1)).max(4),
    minutes: z.number().int().min(0).max(120).default(15),
  }).strict(),
  autoApprove: z.boolean().default(false),
}).strict().refine((target) => target.class === 'nonprod' || !target.autoApprove, {
  path: ['autoApprove'], message: 'Production targets cannot auto-approve',
});
export type DeployTarget = z.infer<typeof DeployTarget>;

/** 清单外和生产环境一律拒绝；这是代码强制的边界，不依赖界面隐藏。 */
export function assertReleasable(targets: readonly DeployTarget[], targetId: string): DeployTarget {
  const target = targets.find((item) => item.id === targetId);
  if (!target) throw new RdError(ErrorCodes.unauthorized_action, '部署目标不在环境清单内', { targetId });
  if (target.class === 'prod') throw new RdError(ErrorCodes.unauthorized_action, '生产环境不允许发布', { targetId });
  return target;
}

export const PipelineStage = z.object({ name: z.string().min(1), state: z.string().min(1) }).strict();
export type PipelineStage = z.infer<typeof PipelineStage>;

/** 只读回读到的流水线状态；`none` 表示没有找到对应的触发记录。 */
export const PipelineObservation = z.object({
  state: z.enum(['none', 'pending', 'running', 'success', 'failed', 'canceled']),
  pipelineId: z.string().nullable(),
  sha: GitCommitSha.nullable(),
  stages: z.array(PipelineStage),
}).strict();
export type PipelineObservation = z.infer<typeof PipelineObservation>;

export type ReleaseReconcileResult = 'not_triggered' | 'in_progress' | 'succeeded' | 'failed' | 'conflict';

/**
 * 结果不明时的只读核对（技术方案 7.4）：已存在不同提交的流水线说明有人动过目标分支，
 * 属于冲突；`in_progress` / `succeeded` 都视为已触发，不重复触发。
 * `expected.ref` 由提供方在查询时绑定，观察里没有 ref，所以只按 sha 判冲突。
 */
export function decideReleaseReconcile(
  expected: { sha: string; ref: string },
  observed: PipelineObservation,
): ReleaseReconcileResult {
  if (observed.pipelineId !== null && observed.sha !== null && observed.sha !== expected.sha) return 'conflict';
  switch (observed.state) {
    case 'none':
      return 'not_triggered';
    case 'pending':
    case 'running':
      return 'in_progress';
    case 'success':
      return 'succeeded';
    case 'failed':
    case 'canceled':
      return 'failed';
  }
}

export const ReleaseRecord = z.object({
  targetId: z.string().min(1),
  targetName: z.string().min(1),
  sha: GitCommitSha,
  verifiedEvidenceId: z.string().min(1),
  pipelineId: z.string().min(1),
  stages: z.array(PipelineStage),
  watchObservationIds: z.array(z.string().min(1)),
  outcome: z.enum(['ok', 'anomaly']),
  note: z.string().max(1000),
}).strict();
export type ReleaseRecord = z.infer<typeof ReleaseRecord>;

/**
 * 项目出网白名单主机（`host` 或 `host:port`）。不允许通配符和 CIDR 段：
 * 白名单是按主机的显式授权，任何模式匹配都会扩大范围。
 */
export const ProjectEgress = z.array(z.string().regex(/^[a-z0-9.-]+(:\d+)?$/)).max(20);
export type ProjectEgress = z.infer<typeof ProjectEgress>;
