import { z } from 'zod';
import { MemoryStates } from './states';

export const GROWTH_SUMMARY_LIMIT = 200;
const taskNumber = z.string().min(1).nullable();
const growthId = z.string().min(1).max(200);
const revisionNumber = z.number().int().positive();
export const ProjectMemorySuggestion = z.strictObject({
  projectId: growthId, text: z.string().trim().min(1).max(500),
});
export type ProjectMemorySuggestion = z.infer<typeof ProjectMemorySuggestion>;
export const ProjectMemoryReceipt = z.strictObject({
  id: growthId, version: revisionNumber, revision: revisionNumber, state: z.literal('proposed'),
});
export type ProjectMemoryReceipt = z.infer<typeof ProjectMemoryReceipt>;

export const GrowthDecisionReceipt = z.strictObject({
  id: z.string().min(1), version: revisionNumber, revision: revisionNumber,
  state: z.enum(MemoryStates),
  // Receipt acknowledges extraction submission only. A remote purge is never inferred.
  agentkit: z.enum(['pending', 'submitted', 'removal_requested', 'unverified']).optional(),
});
export type GrowthDecisionReceipt = z.infer<typeof GrowthDecisionReceipt>;

// A read-back proves that the current revision marker was found at this time.
// It does not attest to deletion of earlier revisions.
export const GrowthCloudSync = z.strictObject({
  status: GrowthDecisionReceipt.shape.agentkit.unwrap().or(z.literal('recalled')),
  at: z.iso.datetime(),
  canVerify: z.boolean(),
});
export type GrowthCloudSync = z.infer<typeof GrowthCloudSync>;
export const GrowthCloudCheck = z.strictObject({
  id: growthId, version: revisionNumber, revision: revisionNumber,
  result: z.enum(['recalled', 'not_found', 'unavailable']),
});

export const GrowthMemoryQuery = z.strictObject({
  projectId: growthId, employeeId: growthId.optional(),
  revision: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(revisionNumber).optional(),
});
export const GrowthRevisionContent = z.strictObject({ revision: revisionNumber, text: z.string().max(500).nullable() });
export type GrowthRevisionContent = z.infer<typeof GrowthRevisionContent>;
// 确认前读取的最小详情。历史修订、统计、写回等字段不参与本次决定。
export const GrowthMemoryReview = z.object({
  id: growthId, version: revisionNumber, revision: revisionNumber, state: z.enum(MemoryStates),
  text: z.string().nullable(), scope: z.enum(['employee', 'project']), purgePending: z.boolean(),
  sourceTaskId: growthId.nullable(), currentActorId: growthId,
  canConfirm: z.boolean(), canForget: z.boolean(), requiresConflictReview: z.boolean(),
  cloudSync: GrowthCloudSync.optional(),
});
export type GrowthMemoryReview = z.infer<typeof GrowthMemoryReview>;

export const GrowthTimelineItem = z.strictObject({
  id: z.string().min(1), at: z.iso.datetime(), kind: z.string().min(1), memoryId: z.string().min(1),
  revision: z.number().int().positive(), taskId: z.string().min(1).nullable(),
  summary: z.string().refine((text) => Array.from(text).length <= GROWTH_SUMMARY_LIMIT).nullable(),
  state: z.enum(MemoryStates), useCount: z.number().int().nonnegative(),
  sourceTaskPublicNumber: taskNumber, lastUsedTaskPublicNumber: taskNumber, taskPublicNumber: taskNumber.optional(),
  version: z.number().int().positive(), canConfirm: z.boolean(), canForget: z.boolean(),
}).refine((entry) => entry.state !== 'purged' || entry.summary === null, { path: ['summary'] });
export type GrowthTimelineItem = z.infer<typeof GrowthTimelineItem>;
export const GrowthTimelinePage = z.strictObject({
  items: z.array(GrowthTimelineItem).max(100), nextBefore: z.string().min(1).max(1024).nullable(),
});
export type GrowthTimelinePage = z.infer<typeof GrowthTimelinePage>;
