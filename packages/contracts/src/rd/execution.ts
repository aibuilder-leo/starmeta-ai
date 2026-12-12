import { z } from 'zod';
import { ExecutionHandleStates, type ExecutionHandleState } from './checkpoint';
import { ChildSessionRequest } from './child-session';
import { AgentCapability } from './configuration';
import { ErrorCodes, RdError } from './errors';
import { AcceptanceCheck, ContentHash, GitCommitSha, RepositoryPath, ReviewReport } from './evidence';
import { GateAction, GateRuleId } from './gate-policy';
import { RunnerKind } from './runner';
import { DeliveryKind, OptionAnswer, TaskKind, TextAnswer, type QuestionAnswer } from './schemas';
import { AuthorizationSnapshot, AutonomyPolicy } from './session';

const nonAbsolute = z.string().min(1).refine((value) => !value.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(value), 'Absolute paths are not permitted');
const relativeCwd = z.union([z.literal('.'), RepositoryPath]);
const jsonRecord = z.record(z.string(), z.unknown());
const ExecutionKnowledgeHit = z.object({
  knowledgeBaseId: nonAbsolute, documentId: nonAbsolute, chunkId: nonAbsolute, title: z.string().min(1).max(300),
  sourceUri: z.string().min(1).max(2_000).optional(), locator: z.string().min(1).max(300).optional(),
  text: z.string().min(1).max(2_000), contentHash: ContentHash, score: z.number().finite().nonnegative().optional(),
}).strict();

export const ExecutionPlanDraft = z.object({
  goal: z.string().min(1), context: jsonRecord,
  stages: z.array(z.object({ name: z.string().min(1), detail: z.string().min(1) }).strict()),
  acceptance: z.array(z.string()), allowedPaths: z.array(nonAbsolute), forbidden: z.array(z.string()),
  delivery: DeliveryKind, acceptanceChecks: z.array(AcceptanceCheck).optional(),
  riskyActions: z.array(z.object({ ruleId: GateRuleId, detail: z.string() }).strict()).optional(),
  assumptions: z.array(z.string()).optional(), apiChanges: z.array(z.string()).optional(),
  children: z.array(ChildSessionRequest).max(4).default([]),
}).strict();
export type ExecutionPlanDraft = z.infer<typeof ExecutionPlanDraft>;

const ExecutionAnswer = z.union([OptionAnswer, TextAnswer.extend({ source: z.literal('untrusted_question_answer') })]);

export function executionAnswers(answers: QuestionAnswer[]): z.infer<typeof ExecutionAnswer>[] {
  return answers.map((answer) => 'text' in answer ? { ...answer, source: 'untrusted_question_answer' } : answer);
}

export const ExecutionInput = z.object({
  goal: z.string().min(1).max(4000), taskKind: TaskKind, publicNumber: nonAbsolute, baseSha: GitCommitSha,
  planConfirmed: z.boolean(), planHash: ContentHash.nullable(),
  answers: z.array(ExecutionAnswer),
  plan: ExecutionPlanDraft.nullable(), notes: z.array(z.unknown()), rework: z.array(z.unknown()),
  previousReport: z.object({ source: z.literal('untrusted_previous_report'), deliveryVersion: z.number().int().positive(),
    reportHash: ContentHash, report: ReviewReport }).strict().nullable(),
  memories: z.array(z.object({ id: nonAbsolute, revision: z.number().int().positive(), text: z.string().min(1).max(500) }).strict()).optional(),
  skills: z.array(z.object({ skillId: nonAbsolute, version: nonAbsolute, contentHash: ContentHash,
    source: z.enum(['catalog', 'local']), content: z.string().min(1).max(65536) }).strict()).optional(),
  knowledge: z.array(ExecutionKnowledgeHit).max(6).optional(),
  rememberAllowed: z.boolean().optional(),
  failureEvidence: z.object({ code: z.string().nullable(), message: z.string().nullable() }).strict().nullable(),
  delivery: DeliveryKind.nullable(), allowedPaths: z.array(nonAbsolute), protectedPaths: z.array(nonAbsolute), positionWritablePaths: z.array(nonAbsolute).optional(),
  commands: z.array(z.object({
    id: nonAbsolute, kind: z.enum(['prepare', 'test']), argv: z.array(nonAbsolute).min(1), cwd: relativeCwd,
    required: z.boolean(), timeoutMs: z.number().int().positive(), resultFormat: z.enum(['exit_code', 'starmate', 'junit', 'vitest_json']),
  }).strict()),
  environmentCapabilities: z.array(AgentCapability), publisherCapabilities: z.array(AgentCapability),
  autonomyPolicy: AutonomyPolicy,
  gateDecisions: z.object({ approved: z.array(ContentHash), rejected: z.array(ContentHash) }).strict(),
  migrationDirs: z.array(nonAbsolute),
  configBinding: z.object({ bundleHash: ContentHash, profileHash: ContentHash.optional(), promptHash: ContentHash.optional(),
    skillManifestHash: ContentHash.optional() }).strict().nullable(),
}).strict();
export type ExecutionInput = z.infer<typeof ExecutionInput>;

export const ExecutionSpec = z.object({
  schemaVersion: z.literal(1), submissionId: nonAbsolute, sessionId: nonAbsolute, runId: nonAbsolute,
  attemptId: nonAbsolute, epoch: z.number().int().positive(), nodeType: z.enum(['understand', 'execute']),
  inputDigest: ContentHash, authorization: AuthorizationSnapshot.nullable(),
  approvedGateDigests: z.array(nonAbsolute), rejectedGateDigests: z.array(nonAbsolute),
  deadlineAt: z.string().datetime(), baseSha: GitCommitSha, sourceBundleDigest: ContentHash.nullable(), runnerKind: RunnerKind,
}).strict().superRefine((value, context) => {
  const check = (item: unknown, path: (string | number)[]) => {
    if (typeof item === 'string' && (item.startsWith('/') || /^[A-Za-z]:[\\/]/.test(item))) {
      context.addIssue({ code: 'custom', path, message: 'Absolute paths are not permitted' });
    } else if (Array.isArray(item)) item.forEach((entry, index) => check(entry, [...path, index]));
    else if (item && typeof item === 'object') for (const [key, entry] of Object.entries(item)) check(entry, [...path, key]);
  };
  check(value, []);
});
export type ExecutionSpec = z.infer<typeof ExecutionSpec>;

export const ExecutionEvent = z.object({
  executionId: nonAbsolute, seq: z.number().int().positive(), epoch: z.number().int().positive(),
  kind: z.enum(['load_receipt', 'progress', 'result', 'terminal']), at: z.string().datetime(), payload: jsonRecord,
}).strict();
export type ExecutionEvent = z.infer<typeof ExecutionEvent>;

const ExecutionQuestion = z.object({
  id: z.string().min(1), prompt: z.string().min(1),
  options: z.array(z.object({ id: z.string().min(1), label: z.string().min(1), recommended: z.boolean().optional() }).strict()).min(1),
  noAssume: z.boolean().optional(),
}).strict();
export const ExecutionResult = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ask'), questions: z.array(ExecutionQuestion) }).strict(),
  z.object({ type: z.literal('plan'), plan: ExecutionPlanDraft }).strict(),
  z.object({ type: z.literal('submit_delivery'), changedPaths: z.array(RepositoryPath), candidateBundleDigest: ContentHash }).strict(),
  z.object({ type: z.literal('submit_report'), report: ReviewReport }).strict(),
  z.object({ type: z.literal('gate_request'), action: GateAction, ruleIds: z.array(GateRuleId).min(1) }).strict(),
  z.object({ type: z.literal('deferred') }).strict(),
]);
export type ExecutionResult = z.infer<typeof ExecutionResult>;

export const ExecutionTransition = z.enum(['accept', 'reject', 'start', 'succeed', 'fail', 'cancel', 'confirm_stop',
  'stop_timeout', 'lost', 'reconciled_running', 'reconciled_succeeded', 'reconciled_failed', 'reconciled_stopped']);
export type ExecutionTransition = z.infer<typeof ExecutionTransition>;
export const UpdateProjectCloudBody = z.object({
  expectedVersion: z.number().int().positive(), allowed: z.boolean(), acknowledgeUpload: z.literal(true).optional(),
}).strict();
export type UpdateProjectCloudBody = z.infer<typeof UpdateProjectCloudBody>;
export const UpdateProjectRetrospectiveBody = z.object({
  expectedVersion: z.number().int().positive(), enabled: z.boolean(),
}).strict();
export type UpdateProjectRetrospectiveBody = z.infer<typeof UpdateProjectRetrospectiveBody>;
export const SetSessionRunnerBody = z.object({ expectedVersion: z.number().int().positive(), runner: RunnerKind }).strict();
export type SetSessionRunnerBody = z.infer<typeof SetSessionRunnerBody>;
export const RecoverSessionBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export type RecoverSessionBody = z.infer<typeof RecoverSessionBody>;
const edges: Partial<Record<ExecutionHandleState, Partial<Record<ExecutionTransition, ExecutionHandleState>>>> = {
  submitting: { accept: 'accepted', reject: 'failed' },
  accepted: { start: 'running', cancel: 'cancel_requested', lost: 'reconciling' },
  running: { succeed: 'succeeded', fail: 'failed', cancel: 'cancel_requested', lost: 'reconciling' },
  cancel_requested: { confirm_stop: 'stopped_confirmed', stop_timeout: 'stop_unconfirmed', lost: 'reconciling' },
  stop_unconfirmed: { confirm_stop: 'stopped_confirmed', lost: 'reconciling' },
  reconciling: { reconciled_running: 'running', reconciled_succeeded: 'succeeded', reconciled_failed: 'failed',
    reconciled_stopped: 'stopped_confirmed', stop_timeout: 'stop_unconfirmed', cancel: 'cancel_requested' },
};
export function transitionExecution(from: ExecutionHandleState, event: ExecutionTransition): ExecutionHandleState {
  const next = edges[from]?.[event];
  if (!next || !(ExecutionHandleStates as readonly string[]).includes(next)) {
    throw new RdError(ErrorCodes.illegal_transition, `执行不能从 ${from} 执行 ${event}`);
  }
  return next;
}
