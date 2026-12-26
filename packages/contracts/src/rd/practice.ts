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

// Public exercises can check one approved source revision. The response contains no prompts or answers.
const LocalRecall = z.strictObject({
  memoryId: z.string().trim().min(1).max(200),
  revision,
  cases: z.array(z.strictObject({
    caseNumber: revision.max(8), kind: z.enum(['positive', 'negative']), selected: z.boolean(),
  })).min(2).max(8)
    .refine(rows => new Set(rows.map(row => row.caseNumber)).size === rows.length)
    .refine(rows => rows.some(row => row.kind === 'positive') && rows.some(row => row.kind === 'negative')),
});

// The browser receives only slot metadata for held-out cases.
export const PracticePreparation = GrowthLearningQuery.extend({
  employeeId: GrowthLearningTarget.shape.id, proposalId: GrowthLearningTarget.shape.proposalId,
  version: revision, pairs: z.array(PracticePair).max(6),
  localRecall: LocalRecall.optional(),
  slots: z.array(z.strictObject({
    kind, revision: z.number().int().nonnegative(), sealed: z.boolean(), updatedAt: z.iso.datetime().nullable(),
  }).refine(row => (row.revision === 0 ? !row.sealed && row.updatedAt === null : row.updatedAt !== null))).length(3)
    .refine(rows => new Set(rows.map(row => row.kind)).size === 3),
});
export type PracticePreparation = z.infer<typeof PracticePreparation>;
