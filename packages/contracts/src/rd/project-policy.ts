import { z } from 'zod';

export const TaskCardRules = z.strictObject({
  designSignals: z.array(z.string().trim().min(1).max(20).regex(/^[\p{L}\p{N} ._+/-]+$/u)).min(1).max(20),
});
export const ParallelRules = z.strictObject({
  enabled: z.boolean(), minLanes: z.number().int().min(2).max(3), maxLanes: z.number().int().min(2).max(3),
}).refine(v => v.minLanes <= v.maxLanes, '最少路数不能高于最多路数');
export type TaskCardRules = z.infer<typeof TaskCardRules>;
export type ParallelRules = z.infer<typeof ParallelRules>;
export const defaultParallelRules: ParallelRules = { enabled: true, minLanes: 2, maxLanes: 3 };
export const defaultTaskCardRules: TaskCardRules = { designSignals: ['数据库', '数据表', '迁移', '前后端', '跨服务', '接口变更', '对外接口'] };

export function projectRules(settings: string) {
  const values = JSON.parse(settings || '{}') as Record<string, unknown>;
  return { taskCard: TaskCardRules.parse(values.taskCard ?? defaultTaskCardRules),
    parallel: ParallelRules.parse(values.parallel ?? defaultParallelRules) };
}
