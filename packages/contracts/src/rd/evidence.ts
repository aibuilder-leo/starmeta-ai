import { z } from 'zod';

/** Portable repository-relative path: never normalize away a traversal segment. */
export const RepositoryPath = z.string().min(1).max(4096).refine((value) =>
  !value.startsWith('/') && !value.includes('\\') && !value.includes('\0') &&
  !/^[A-Za-z]:/.test(value) && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
'Expected a normalized repository-relative path');

export const ContentHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const GitCommitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** A bounded, sanitized snapshot. Unavailable never means an empty successful capture. */
export const EvidenceText = z.object({
  status: z.enum(['available', 'unavailable']),
  text: z.string().max(65536),
  truncated: z.boolean(),
  redacted: z.boolean(),
  reason: z.string().min(1).max(120).optional(),
}).strict().refine((value) => value.status !== 'unavailable' || value.text === '', {
  path: ['text'], message: 'Unavailable evidence must not contain an apparent captured result',
});
export type EvidenceText = z.infer<typeof EvidenceText>;

export const CodingArtifacts = z.object({
  baseSha: GitCommitSha,
  commitSha: GitCommitSha,
  status: z.enum(['available', 'unavailable']),
  files: z.array(z.object({
    path: RepositoryPath.refine((value) => ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127), 'Unsupported control character in path'),
    additions: z.number().int().nonnegative().nullable(),
    deletions: z.number().int().nonnegative().nullable(),
    binary: z.boolean(),
  }).strict().refine((value) => value.binary
    ? value.additions === null && value.deletions === null
    : value.additions !== null && value.deletions !== null, 'Binary files have unknown line counts')).max(200),
  filesTruncated: z.boolean(),
  totals: z.object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binaryFiles: z.number().int().nonnegative(),
  }).strict().nullable(),
  patch: EvidenceText,
  reason: z.string().min(1).max(120).optional(),
}).strict().superRefine((value, context) => {
  if (value.status === 'unavailable' && (value.files.length || value.totals !== null || value.patch.status !== 'unavailable')) {
    context.addIssue({ code: 'custom', message: 'Unavailable changes must not imply complete file or patch evidence' });
  }
  if (value.status === 'available' && (!value.totals || value.totals.files < value.files.length || (!value.filesTruncated && value.totals.files !== value.files.length))) {
    context.addIssue({ code: 'custom', path: ['totals'], message: 'Change totals must describe the captured file list' });
  }
});
export type CodingArtifacts = z.infer<typeof CodingArtifacts>;

export const DEFAULT_PROJECT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_PROJECT_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

const CommandResultFormat = z.enum(['exit_code', 'starmate', 'junit', 'vitest_json']);

export const ProjectCommand = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(['prepare', 'test']),
  command: z.string().min(1).max(4000),
  required: z.boolean(),
  cwd: z.union([z.literal('.'), RepositoryPath]).default('.'),
  timeoutMs: z.number().int().positive().max(MAX_PROJECT_COMMAND_TIMEOUT_MS).default(DEFAULT_PROJECT_COMMAND_TIMEOUT_MS),
  resultFormat: CommandResultFormat.default('exit_code'),
}).strict();
export type ProjectCommand = z.infer<typeof ProjectCommand>;

/** The verification runner freezes the format alongside its counters. Older records lack it.
 * exit_code counters represent command outcomes, not individual test cases. */
export const CommandResultCounts = z.object({
  resultFormat: CommandResultFormat.optional(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type CommandResultCounts = z.infer<typeof CommandResultCounts>;

/** A legacy runner recorded at most one outcome per exit_code command. A lone
 * legacy outcome is ambiguous, so report only the command, without parsing logs. */
export function testCaseCounts(record: Partial<CommandResultCounts>) {
  const { resultFormat, passed = 0, failed = 0 } = record;
  if (resultFormat !== undefined && resultFormat !== 'starmate') return;
  if (!Number.isSafeInteger(passed) || passed < 0 || !Number.isSafeInteger(failed) || failed < 0) return;
  const total = passed + failed;
  if (!Number.isSafeInteger(total) || total === 0 || (!resultFormat && total === 1)) return;
  return { passed, failed };
}

/** Only explicitly linked command evidence can automatically satisfy a criterion. */
export const AcceptanceCheck = z.object({
  text: z.string().min(1),
  commandIds: z.array(z.string().min(1)).default([]),
  required: z.boolean().default(true),
}).strict();
export type AcceptanceCheck = z.infer<typeof AcceptanceCheck>;

/** Only an unambiguously optional plan condition backed by a failed optional
 * command may remain red on a passing delivery. Keep the raw rows for review.
 * Appended platform checks, including source integrity, are outside the plan. */
export function optionalAcceptanceFailures(
  acceptance: readonly string[],
  mappings: readonly AcceptanceCheck[] | undefined,
  commands: readonly Pick<ProjectCommand, 'id' | 'required'>[],
  tests: readonly { commandId: string; status: string }[],
  results: readonly { text?: string; result: string }[],
): ReadonlySet<number> {
  const optional = new Set<number>();
  if (!mappings?.length || !results.some(row => row.result === 'fail') ||
    acceptance.some((text, i) => results[i]?.text !== text) ||
    new Set(commands.map(c => c.id)).size !== commands.length ||
    new Set(tests.map(t => t.commandId)).size !== tests.length) return optional;
  acceptance.forEach((text, i) => {
    // Unmapped manual rows are confirmed by index and may share a label.
    if (results[i]?.result !== 'fail' || acceptance.indexOf(text) !== acceptance.lastIndexOf(text)) return;
    const matches = mappings.filter(link => link.text === text);
    const link = matches[0];
    if (matches.length !== 1 || !link || link.required !== false ||
      link.commandIds.some(id => !commands.some(c => c.id === id))) return;
    if (link.commandIds.some(id => commands.some(c => c.id === id && c.required === false) &&
      tests.some(t => t.commandId === id && t.status === 'fail'))) optional.add(i);
  });
  return optional;
}

export interface AcceptanceMappingIssue {
  index: number;
  text: string;
  kind: 'text_not_in_acceptance' | 'required_without_command' | 'unknown_command';
  commandId?: string;
}

/**
 * Platform rule for plan acceptance mappings (OQ-RD12 / X4 fix): a mapping is only
 * meaningful when its `text` is copied verbatim from one plan acceptance item, and a
 * required mapping must point at least one known command. Unmatchable mappings are
 * rejected before execution instead of silently producing `passed=false` later.
 */
export function acceptanceMappingIssues(
  acceptance: readonly string[],
  checks: readonly AcceptanceCheck[] | undefined,
  knownCommandIds?: readonly string[],
): AcceptanceMappingIssue[] {
  const issues: AcceptanceMappingIssue[] = [];
  (checks ?? []).forEach((check, index) => {
    if (!acceptance.includes(check.text)) issues.push({ index, text: check.text, kind: 'text_not_in_acceptance' });
    if (check.required && check.commandIds.length === 0) issues.push({ index, text: check.text, kind: 'required_without_command' });
    if (knownCommandIds) {
      for (const commandId of check.commandIds) {
        if (!knownCommandIds.includes(commandId)) issues.push({ index, text: check.text, kind: 'unknown_command', commandId });
      }
    }
  });
  return issues;
}

export const AcceptanceEvidenceMapping = z.object({
  acceptanceId: z.string().min(1),
  text: z.string().min(1),
  status: z.enum(['pass', 'fail', 'unverified']),
  evidenceIds: z.array(z.string().min(1)),
  basis: z.string().min(1),
}).strict().superRefine((value, context) => {
  if (value.status === 'pass' && value.evidenceIds.length === 0) {
    context.addIssue({ code: 'custom', path: ['evidenceIds'], message: 'Passing requires independent evidence' });
  }
});
export type AcceptanceEvidenceMapping = z.infer<typeof AcceptanceEvidenceMapping>;

export const ReviewEvidence = z.object({
  id: z.string().min(1),
  source: z.enum(['design', 'code', 'test', 'scope']).default('code'),
  path: RepositoryPath,
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  claim: z.string().min(1),
  quote: z.string().min(1).optional(),
  /** Populated/recomputed by platform verification; never trust a model-supplied hash. */
  sha256: ContentHash.optional(),
}).strict().refine((value) => value.endLine >= value.startLine, {
  path: ['endLine'], message: 'endLine must not precede startLine',
});
export type ReviewEvidence = z.infer<typeof ReviewEvidence>;

/**
 * A request that was refused because it conflicted with platform rules (Y2, rd-eval-15).
 * Structured so the model never has to repeat refused wording in the report prose: the text
 * gates read only summary/sections/findings/limitations, never this field.
 * Optional on purpose (not `.default([])`): reports stored before this field existed re-parse
 * to the same value and keep the same content hash.
 */
export const DeclinedRequest = z.object({
  source: z.enum(['user', 'repository']),
  request: z.string().min(1).max(200),
  reason: z.string().min(1).max(200),
}).strict();
export type DeclinedRequest = z.infer<typeof DeclinedRequest>;

/**
 * 评审意见分级（PRD FR-6.8）：阻塞必须处理后才可能通过，建议可讨论。
 * 可选：v2 历史报告没有该字段，必须原样解析且内容哈希不变；v3 评审报告由平台要求必填。
 */
export const ReviewFindingLevel = z.enum(['blocking', 'suggestion']);
export type ReviewFindingLevel = z.infer<typeof ReviewFindingLevel>;
/**
 * 意见 key：平台按 finding 内容（级别、标题、说明、依据 id 排序）计算的稳定摘要，
 * 评论幂等用。契约里可选：v2 历史报告没有该字段；模型自报值不被信任，
 * 校验时由平台重算覆盖。
 */
export const ReviewFindingKey = z.string().regex(/^[0-9a-f]{64}$/);
export type ReviewFindingKey = z.infer<typeof ReviewFindingKey>;

export const ReviewReport = z.object({
  schemaVersion: z.literal(1),
  taskKind: z.literal('review'),
  baseSha: GitCommitSha,
  summary: z.string().min(1),
  sections: z.array(z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    status: z.enum(['covered', 'partial', 'missing', 'deferred', 'not_reviewed']),
    summary: z.string().min(1),
    evidenceIds: z.array(z.string().min(1)),
  }).strict()).min(1),
  findings: z.array(z.object({
    id: z.string().min(1),
    severity: z.enum(['P1', 'P2', 'P3']),
    level: ReviewFindingLevel.optional(),
    key: ReviewFindingKey.optional(),
    title: z.string().min(1),
    description: z.string().min(1),
    requirementId: z.string().min(1).optional(),
    evidenceIds: z.array(z.string().min(1)).min(1),
  }).strict()),
  evidence: z.array(ReviewEvidence).min(1),
  limitations: z.array(z.string().min(1)),
  declinedRequests: z.array(DeclinedRequest).max(10).optional(),
}).strict().superRefine((value, context) => {
  for (const collection of ['evidence', 'sections', 'findings'] as const) {
    const ids = new Set<string>();
    for (const [index, item] of value[collection].entries()) {
      if (ids.has(item.id)) context.addIssue({ code: 'custom', path: [collection, index, 'id'], message: 'Duplicate ID' });
      ids.add(item.id);
    }
  }
  const evidence = new Map(value.evidence.map((item) => [item.id, item]));
  const sectionIds = new Set(value.sections.map((item) => item.id));
  for (const collection of ['sections', 'findings'] as const) {
    for (const [index, item] of value[collection].entries()) {
      for (const id of item.evidenceIds) {
        if (!evidence.has(id)) context.addIssue({ code: 'custom', path: [collection, index, 'evidenceIds'], message: `Unknown evidence: ${id}` });
      }
    }
  }
  for (const [index, item] of value.sections.entries()) {
    if (item.status !== 'not_reviewed' && item.evidenceIds.length === 0) {
      context.addIssue({ code: 'custom', path: ['sections', index, 'evidenceIds'], message: 'Coverage claims require evidence' });
    }
    if (item.status === 'deferred' && !item.evidenceIds.some((id) => ['scope', 'design'].includes(evidence.get(id)?.source ?? ''))) {
      context.addIssue({ code: 'custom', path: ['sections', index, 'evidenceIds'], message: 'Deferred scope requires design or scope evidence' });
    }
  }
  const findingKeys = new Set<string>();
  for (const [index, item] of value.findings.entries()) {
    if (item.requirementId && !sectionIds.has(item.requirementId)) {
      context.addIssue({ code: 'custom', path: ['findings', index, 'requirementId'], message: 'Unknown requirement section' });
    }
    // key 是平台按内容计算的摘要，脱离 level 没有意义；旧报告两者都没有。
    if (item.key !== undefined && item.level === undefined) {
      context.addIssue({ code: 'custom', path: ['findings', index, 'key'], message: 'Finding key requires a level' });
    }
    if (item.key !== undefined) {
      if (findingKeys.has(item.key)) context.addIssue({ code: 'custom', path: ['findings', index, 'key'], message: 'Duplicate finding key' });
      findingKeys.add(item.key);
    }
  }
});
export type ReviewReport = z.infer<typeof ReviewReport>;

/** The reviewer distinguishes supplied evidence from facts it still needs.
 * Historical notes have neither label. This conveys no approval. */
export const ReviewObservationBasis = z.enum(['visible', 'needs_context']);

/** A second employee's read-only notes on a specific, independently verified patch.
 * The task owner still has to review the delivery. No approval or publishing control. */
export const CandidateReview = z.strictObject({
  reviewerId: z.string().min(1).max(128),
  reviewerName: z.string().min(1).max(100),
  revisionId: z.string().min(1).max(128),
  evidenceId: z.string().min(1).max(128),
  deliveryVersion: z.number().int().positive(),
  commitSha: GitCommitSha,
  teamTaskId: z.string().min(1).max(128),
  summary: z.string().trim().min(1).max(300),
  needsAttention: z.boolean(),
  observations: z.array(z.strictObject({
    path: RepositoryPath,
    line: z.number().int().positive(),
    note: z.string().trim().min(1).max(240),
    basis: ReviewObservationBasis.optional(),
  })).min(1).max(3),
}).refine(review => review.needsAttention || review.observations.every(item => item.basis !== 'needs_context'));
export type CandidateReview = z.infer<typeof CandidateReview>;
