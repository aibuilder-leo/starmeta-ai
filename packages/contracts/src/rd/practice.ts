import { z } from 'zod';
import { GrowthLearningCase, GrowthLearningQuery, GrowthLearningTarget } from './learning';
import { GitCommitSha } from './evidence';

const revision = z.number().int().positive();
const text = z.string().trim().min(1).max(300);
const kind = GrowthLearningCase.shape.kind;
const control = GrowthLearningQuery.extend({ expectedVersion: revision, kind, expectedRevision: z.number().int().nonnegative() });
export const PracticeCheckDecision = z.discriminatedUnion('action', [
  control.extend({ action: z.literal('seal'), goal: text, expected: text }),
  control.extend({ action: z.literal('withdraw') }),
]);
export type PracticeCheckDecision = z.infer<typeof PracticeCheckDecision>;

export const PracticeLookup = GrowthLearningQuery.extend({
  expectedVersion: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(revision),
});

const candidate = z.strictObject({ evidenceId: text, commitSha: GitCommitSha });
export const PracticePair = z.strictObject({
  taskId: text, taskPublicNumber: text, planVersionId: text, baseSha: GitCommitSha,
  failed: candidate, repaired: candidate,
}).refine(row => row.failed.evidenceId !== row.repaired.evidenceId && row.failed.commitSha !== row.repaired.commitSha);
export type PracticePair = z.infer<typeof PracticePair>;

// The browser receives only slot metadata. Neither the task nor the answer belongs in a proposal.
export const PracticePreparation = GrowthLearningQuery.extend({
  employeeId: GrowthLearningTarget.shape.id, proposalId: GrowthLearningTarget.shape.proposalId,
  version: revision, pairs: z.array(PracticePair).max(6),
  slots: z.array(z.strictObject({
    kind, revision: z.number().int().nonnegative(), sealed: z.boolean(), updatedAt: z.iso.datetime().nullable(),
  }).refine(row => (row.revision === 0 ? !row.sealed && row.updatedAt === null : row.updatedAt !== null))).length(3)
    .refine(rows => new Set(rows.map(row => row.kind)).size === 3),
});
export type PracticePreparation = z.infer<typeof PracticePreparation>;
