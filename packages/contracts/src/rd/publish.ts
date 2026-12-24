import { z } from 'zod';

export const PublisherMode = z.enum(['fake', 'gitlab', 'github', 'ezone']);
export type PublisherMode = z.infer<typeof PublisherMode>;

export const CodeHostMode = z.enum(['fake', 'gitlab', 'github']);
export type CodeHostMode = z.infer<typeof CodeHostMode>;

/**
 * R2 发布结果核对：只读观察到的远端状态。
 * branchSha 为远端任务分支当前 SHA（不存在为 null）；mr 为任务 MR（不存在为 null）。
 */
export const PublishObservation = z.object({
  branchSha: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
  mr: z.object({
    iid: z.number().int().positive(),
    url: z.string().url().optional(),
    sha: z.string().nullable(),
    description: z.string().nullable(),
    state: z.enum(['opened', 'closed', 'merged', 'locked']),
  }).strict().nullable(),
  multipleOpenMrs: z.boolean().default(false),
}).strict();
export type PublishObservation = z.infer<typeof PublishObservation>;

export type PublishVerdict = 'published' | 'absent' | 'partial' | 'conflict';

/**
 * 发布结果判定（设计 §3.2，规则按顺序求值）：
 * 1. 多个打开的 MR，或任务 MR 已关闭/合并/锁定 → conflict（不覆盖远端）。
 * 2. 远端分支不存在 → absent。
 * 3. 远端 SHA 不是期望 SHA：属于本会话此前确认推送过的版本 → absent（可安全补发新版）；否则 → conflict（他人改动）。
 * 4. 远端 SHA 等于期望 SHA：push 交付 → published；MR 交付且 MR 存在、SHA 与描述都一致 → published；否则 → partial。
 */
export function classifyPublish(input: {
  delivery: 'push' | 'merge_request';
  expectedSha: string;
  expectedDescription: string;
  priorShas: string[];
  observed: PublishObservation;
}): PublishVerdict {
  const { observed } = input;
  const conflictState = observed.mr !== null && (observed.mr.state === 'closed' || observed.mr.state === 'merged' || observed.mr.state === 'locked');
  if (observed.multipleOpenMrs || conflictState) return 'conflict';
  if (observed.branchSha === null) return 'absent';
  if (observed.branchSha !== input.expectedSha) {
    return input.priorShas.includes(observed.branchSha) ? 'absent' : 'conflict';
  }
  if (input.delivery === 'push') return 'published';
  const mr = observed.mr;
  if (mr !== null && mr.sha === input.expectedSha && mr.description === input.expectedDescription) return 'published';
  return 'partial';
}

/** POST /api/sessions/:id/publish/reconcile 请求体。 */
export const ReconcilePublishBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export type ReconcilePublishBody = z.infer<typeof ReconcilePublishBody>;
