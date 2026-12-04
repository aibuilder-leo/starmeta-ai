import { z } from 'zod';
import { MemoryStates } from './states';

export const GROWTH_SUMMARY_LIMIT = 200;
const taskNumber = z.string().min(1).nullable();
export const GrowthTimelineItem = z.strictObject({
  id: z.string().min(1), at: z.iso.datetime(), kind: z.string().min(1), memoryId: z.string().min(1),
  revision: z.number().int().positive(), taskId: z.string().min(1).nullable(),
  summary: z.string().refine((text) => Array.from(text).length <= GROWTH_SUMMARY_LIMIT).nullable(),
  state: z.enum(MemoryStates), useCount: z.number().int().nonnegative(),
  sourceTaskPublicNumber: taskNumber, lastUsedTaskPublicNumber: taskNumber,
  version: z.number().int().positive(), canConfirm: z.boolean(), canForget: z.boolean(),
}).refine((entry) => entry.state !== 'purged' || entry.summary === null, { path: ['summary'] });
export type GrowthTimelineItem = z.infer<typeof GrowthTimelineItem>;
export const GrowthTimelinePage = z.strictObject({
  items: z.array(GrowthTimelineItem).max(100), nextBefore: z.string().min(1).max(1024).nullable(),
});
export type GrowthTimelinePage = z.infer<typeof GrowthTimelinePage>;
