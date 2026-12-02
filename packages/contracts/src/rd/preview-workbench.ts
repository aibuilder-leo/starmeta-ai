import { z } from 'zod';
import { GitCommitSha } from './evidence';

export const PREVIEW_RECENT_RESULT_LIMIT = 8;

export const PreviewRecentResult = z.strictObject({
  publicNumber: z.string().min(1),
  title: z.string(),
  projectId: z.string().min(1),
  version: z.number().int().positive(),
  kind: z.enum(['coding', 'report']),
  status: z.enum(['submitted', 'accepted', 'rejected', 'partial']),
  submittedAt: z.iso.datetime().nullable(),
});
export type PreviewRecentResult = z.infer<typeof PreviewRecentResult>;

export const PreviewWorkbenchInfo = z.strictObject({
  preparedAt: z.iso.datetime(),
  sourceModifiedAt: z.iso.datetime(),
  recentResults: z.array(PreviewRecentResult).max(PREVIEW_RECENT_RESULT_LIMIT).optional(),
});
export type PreviewWorkbenchInfo = z.infer<typeof PreviewWorkbenchInfo>;

export const PreviewDeliveryVerification = z.strictObject({
  status: z.enum(['passed', 'not_passed', 'unverified']),
  checks: z.array(z.object({ text: z.string(), result: z.enum(['pass', 'fail', 'unverified']) })),
  commitSha: GitCommitSha.nullable(),
});
export type PreviewDeliveryVerification = z.infer<typeof PreviewDeliveryVerification>;
