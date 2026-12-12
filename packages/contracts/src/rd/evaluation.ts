import { z } from 'zod';

export const evaluationDimensions = {
  correctness: '正确性', readability: '可读性', conventions: '规范遵守', testing: '测试充分性', scope: '范围控制',
} as const;
export function evaluationLabel(key: string): string {
  return Object.hasOwn(evaluationDimensions, key) ? evaluationDimensions[key as keyof typeof evaluationDimensions] : key;
}

/** 外部评测结果（T6 评测接入点）：只存储与展示，与平台自动计算的质量分并列，不影响权限。 */
export const EvaluationBody = z.strictObject({
  requestId: z.string().min(1).max(120),
  projectId: z.string().min(1).max(200),
  source: z.string().trim().min(1).max(80),
  taskId: z.string().min(1).max(200).optional(),
  score: z.number().min(0).max(1),
  dimensions: z.record(z.string().trim().min(1).max(40), z.number().min(0).max(1)).refine((value) => Object.keys(value).length <= 20, '评测维度最多 20 个').default({}),
  note: z.string().max(500).default(''),
});
export type EvaluationBody = z.infer<typeof EvaluationBody>;
