import { z } from 'zod';
import { CodingArtifacts, ContentHash, EvidenceText, GitCommitSha, RepositoryPath } from './evidence';
import { InboundEnvelope } from './inbound';

/** The workbench is served at the root or at a single deployment-owned prefix. */
export function isWorkbenchBasePath(value: string): boolean {
  return value === '' || (/^\/[a-z0-9][a-z0-9_-]{0,62}$/.test(value) && value !== '/healthz' && value !== '/readyz');
}

const Id = z.string().min(1).refine((value) => value.trim().length > 0, 'Expected a non-blank ID');
const Version = z.number().int().positive();
const UtcTime = z.iso.datetime();
const ReasonCode = z.string().max(120).regex(/^[a-z][a-z0-9_]*$/);
const Actor = z.strictObject({
  kind: z.enum(['user', 'service', 'local']),
  subjectId: Id,
});

export const CallerContext = Actor.extend({
  issuer: Id,
  traceId: Id,
});
export type CallerContext = z.infer<typeof CallerContext>;

export const ProjectRole = z.enum(['owner', 'approver', 'member', 'viewer']);
export type ProjectRole = z.infer<typeof ProjectRole>;

export const ProjectAction = z.enum([
  'read', 'dispatch', 'comment', 'operate_task', 'decide_delivery', 'approve_gate', 'approve_memory',
  'manage_members', 'manage_project', 'propose_memory',
]);
export type ProjectAction = z.infer<typeof ProjectAction>;

const WorkItem = z.strictObject({ projectId: Id, taskId: Id });

export const ProjectAccessResource = z.strictObject({
  projectId: Id,
  kind: z.enum(['project', 'task', 'delivery', 'gate', 'observation', 'employee', 'memory', 'proposal', 'member', 'rule', 'integration']),
  taskId: Id.optional(),
  resourceId: Id.optional(),
  deliveryVersion: Version.optional(),
});
export type ProjectAccessResource = z.infer<typeof ProjectAccessResource>;

const ExecutionHeader = WorkItem.extend({
  operationId: Id,
  deliveryVersion: Version.nullable(),
  actor: Actor,
  traceId: Id,
});
const MemoryPreparation = z.strictObject({
  proposalId: Id,
  proposalVersion: Version,
  memoryId: Id,
  memoryRevision: Version,
  baseSha: GitCommitSha,
});
const ReworkPayload = z.strictObject({
  decisionId: Id,
  reason: z.string().min(1).max(2000).refine((value) => value.trim().length > 0, 'A rework reason is required'),
  commentIds: z.array(Id).refine((ids) => new Set(ids).size === ids.length, 'Comment IDs must be unique'),
});

export const ExecutionCommand = z.discriminatedUnion('kind', [
  ExecutionHeader.extend({ kind: z.literal('start'), payload: z.strictObject({ executionSpecId: Id }) }),
  ExecutionHeader.extend({ kind: z.literal('rework'), deliveryVersion: Version, payload: ReworkPayload }),
  ExecutionHeader.extend({ kind: z.literal('stop'), payload: z.strictObject({ executionId: Id }) }),
  ExecutionHeader.extend({ kind: z.literal('prepare_memory'), payload: MemoryPreparation }),
  ExecutionHeader.extend({
    kind: z.literal('publish_memory'),
    payload: MemoryPreparation.extend({ commitSha: GitCommitSha, patchDigest: ContentHash, approvalId: Id }),
  }),
]);
export type ExecutionCommand = z.infer<typeof ExecutionCommand>;
export { ExecutionCommand as ExecutionCommandV1 };

export const ExecutionResults = {
  start: z.strictObject({
    executionId: Id,
    workSandboxRef: Id,
    candidate: z.strictObject({ deliveryVersion: Version, commitSha: GitCommitSha, verificationReceiptRef: Id }).optional(),
    report: z.strictObject({ deliveryVersion: Version, reportDigest: ContentHash, verificationReceiptRef: Id }).optional(),
  }).refine(value => !(value.report && value.candidate), 'Each receipt identifies one delivery'),
  rework: z.strictObject({
    runId: Id,
    decisionId: Id,
    deliveryVersion: Version.optional(),
    commitSha: GitCommitSha.optional(),
  }).refine((value) => (value.deliveryVersion === undefined) === (value.commitSha === undefined), {
    path: ['commitSha'], message: 'The resulting version and candidate SHA must be supplied together',
  }),
  stop: z.strictObject({ phase: Id, releasedResourceRefs: z.array(Id) }),
  prepare_memory: z.strictObject({ baseSha: GitCommitSha, commitSha: GitCommitSha, patchDigest: ContentHash, previewRef: Id }),
  publish_memory: z.strictObject({
    provider: z.enum(['github', 'gitlab']),
    repositoryId: Id,
    externalRef: Id,
    commitSha: GitCommitSha,
  }),
} satisfies Record<ExecutionCommand['kind'], z.ZodType>;

const ReceiptHeader = z.strictObject({ operationId: Id, updatedAt: UtcTime, traceId: Id });
const ReworkProgress = z.strictObject({ runId: Id, decisionId: Id.optional(), sandboxId: Id.optional() });
export const ExecutionReceipt = z.discriminatedUnion('state', [
  ReceiptHeader.extend({ state: z.literal('accepted') }),
  ReceiptHeader.extend({ state: z.literal('running'), result: ReworkProgress.optional() }),
  ReceiptHeader.extend({
    state: z.literal('succeeded'),
    result: z.union([
      ExecutionResults.start, ExecutionResults.rework, ExecutionResults.stop,
      ExecutionResults.prepare_memory, ExecutionResults.publish_memory,
    ]),
  }),
  ReceiptHeader.extend({ state: z.literal('failed'), reasonCode: ReasonCode }),
  ReceiptHeader.extend({
    state: z.literal('unknown'),
    reasonCode: ReasonCode.optional(),
    result: ReworkProgress.optional(),
    providerInstance: Id.optional(),
    repositoryId: Id.optional(),
    externalRef: Id.optional(),
  }),
]);
export type ExecutionReceipt = z.infer<typeof ExecutionReceipt>;

// The execution provider calls the run "executionId" and may return internal verification evidence.
// Project only the fields needed by the workbench at this boundary. Stored receipts remain strict.
const ProviderReworkResult = z.object({
  executionId: Id, runId: Id.optional(), decisionId: Id.optional(), sandboxId: Id.optional(),
  deliveryVersion: Version.optional(), commitSha: GitCommitSha.optional(),
}).refine((r) => r.runId === undefined || r.runId === r.executionId, 'Conflicting execution identifiers');
const ProviderReworkReceipt = ReceiptHeader.extend({
  state: z.enum(['running', 'unknown', 'failed', 'succeeded']),
  result: ProviderReworkResult, reasonCode: ReasonCode.optional(),
  providerInstance: Id.optional(), repositoryId: Id.optional(), externalRef: Id.optional(),
});

export function parseReworkReceipt(input: unknown): ExecutionReceipt {
  const canonical = ExecutionReceipt.safeParse(input);
  if (canonical.success) return canonical.data;
  const { result, ...header } = ProviderReworkReceipt.parse(input);
  const { executionId: runId, decisionId, deliveryVersion, commitSha, sandboxId } = result;
  if (header.state === 'failed') return ExecutionReceipt.parse(header);
  const projected = header.state === 'succeeded'
    ? { runId, decisionId, deliveryVersion, commitSha }
    : { runId, decisionId, sandboxId };
  return ExecutionReceipt.parse({ ...header, result: projected });
}

const DeliveryEventHeader = WorkItem.extend({
  schemaVersion: z.literal(1),
  eventId: Id,
  deliveryVersion: Version.nullable(),
  actor: Actor,
  responsibleUserId: Id.nullable(),
  occurredAt: UtcTime,
  traceId: Id,
});
const DecisionEvent = DeliveryEventHeader.extend({
  deliveryVersion: Version,
  payload: z.strictObject({ decisionId: Id }),
});

export const DeliveryEventV1 = z.discriminatedUnion('kind', [
  DeliveryEventHeader.extend({
    kind: z.literal('gate.opened'),
    payload: z.strictObject({ gateId: Id, gateVersion: Version }),
  }),
  DeliveryEventHeader.extend({
    kind: z.literal('delivery.ready'),
    deliveryVersion: Version,
    payload: z.strictObject({ deliveryId: Id }),
  }),
  DeliveryEventHeader.extend({ kind: z.literal('task.failed'), payload: z.strictObject({
    reasonCode: ReasonCode,
    // Legacy failed events remain valid. Only a run-bound snapshot can trigger learning.
    failure: z.strictObject({
      runId: Id,
      employeeId: Id,
      goal: z.string().max(2000),
      checkpoint: z.string().max(100),
      facts: z.array(z.strictObject({ ref: z.string().max(40), text: z.string().max(2000), failed: z.boolean() })).max(24),
    }).optional(),
  }) }),
  DecisionEvent.extend({ kind: z.literal('delivery.accepted') }),
  DecisionEvent.extend({ kind: z.literal('delivery.rejected') }),
]);
export type DeliveryEventV1 = z.infer<typeof DeliveryEventV1>;

export const FailureRetrospectiveAnalysis = z.strictObject({
  category: z.enum(['coding','verification','execution_strategy','requirement','infrastructure','unknown']),
  symptom: z.string().min(1).max(500), possibleCause: z.string().min(1).max(500), confidence: z.number().min(0).max(1),
  evidence: z.array(z.string().min(1).max(40)).max(10), hypothesis: z.string().max(500).nullable(),
});
export type FailureRetrospectiveAnalysis = z.infer<typeof FailureRetrospectiveAnalysis>;
export interface FailureRetrospectiveView {
  runId: string; occurredAt: string; reasonCode: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped';
  skipReason: string | null; analysis: FailureRetrospectiveAnalysis | null;
  facts: Array<{ ref: string; text: string; failed: boolean }>;
  proposedCount: number;
}

const CompareVersions = { fromVersion: Version, toVersion: Version };
function versionsInOrder(value: { fromVersion: number; toVersion: number }): boolean {
  return value.fromVersion < value.toVersion;
}

export const CandidateCompareRequest = WorkItem.extend(CompareVersions)
  .refine(versionsInOrder, { path: ['toVersion'], message: 'Expected fromVersion < toVersion' });
export type CandidateCompareRequest = z.infer<typeof CandidateCompareRequest>;

const utf8 = new TextEncoder();
const CandidatePatch = EvidenceText.refine((value) => utf8.encode(value.text).length <= 65_536, {
  path: ['text'], message: 'Captured patch exceeds the UTF-8 byte limit',
});

export const CandidateCompareResult = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    ...CompareVersions,
    fromSha: GitCommitSha,
    toSha: GitCommitSha,
    files: CodingArtifacts.shape.files,
    filesTruncated: z.boolean(),
    patch: CandidatePatch,
  }).refine(versionsInOrder, { path: ['toVersion'], message: 'Expected fromVersion < toVersion' }),
  z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['missing_object', 'missing_evidence', 'incompatible_history']) }),
]);
export type CandidateCompareResult = z.infer<typeof CandidateCompareResult>;

export const CandidateAnchor = z.strictObject({
  baseSha: GitCommitSha,
  commitSha: GitCommitSha,
  path: RepositoryPath.refine((value) => ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)),
  side: z.enum(['old', 'new']),
  line: Version,
});
export type CandidateAnchor = z.infer<typeof CandidateAnchor>;

export const CandidateAnchorRequest = WorkItem.extend({ deliveryVersion: Version, anchor: CandidateAnchor });
export type CandidateAnchorRequest = z.infer<typeof CandidateAnchorRequest>;

export const CandidateAnchorResult = z.discriminatedUnion('valid', [
  z.strictObject({ valid: z.literal(true) }),
  z.strictObject({ valid: z.literal(false), reason: z.enum(['sha_mismatch', 'line_outside_diff', 'binary', 'truncated', 'unavailable']) }),
]);
export type CandidateAnchorResult = z.infer<typeof CandidateAnchorResult>;

export const ObservationScreenshotRequest = WorkItem.extend({ observationId: Id });
export type ObservationScreenshotRequest = z.infer<typeof ObservationScreenshotRequest>;

export const ObservationScreenshotMetadata = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('available'), contentType: z.literal('image/png'), byteLength: z.number().int().positive() }),
  z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['not_captured', 'sensitive_page', 'purged', 'missing_artifact']) }),
]);
export type ObservationScreenshotMetadata = z.infer<typeof ObservationScreenshotMetadata>;

// The plugin supplies verified binding IDs. Webhook actor claims stay in the legacy inbound envelope, not CallerContext.
export const P1InboundEnvelope = InboundEnvelope.extend({
  projectId: Id,
  providerInstance: Id,
  repositoryId: Id,
  deliveryId: Id,
});
export type P1InboundEnvelope = z.infer<typeof P1InboundEnvelope>;

export const P1InboundResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('created'), taskId: Id }),
  z.strictObject({ outcome: z.literal('linked'), taskId: Id }),
  z.strictObject({ outcome: z.literal('ignored') }),
  z.strictObject({ outcome: z.literal('duplicate'), taskId: Id.optional() }),
]);
export type P1InboundResult = z.infer<typeof P1InboundResult>;

/** 待处理事项的可处理人（T13）：谁能处理、我能不能处理、从何时开始等待。 */
export const AttentionKind = z.enum(['gate', 'review', 'question', 'publish', 'failed']);
export const AttentionReason = z.enum(['initiator_cannot_approve', 'role_required', 'responsible_only']);
export const AttentionHandler = z.strictObject({ userId: z.string().min(1), displayName: z.string(), role: ProjectRole });
export const AttentionHandlers = z.strictObject({
  kind: AttentionKind,
  since: z.iso.datetime(),
  actionableByMe: z.boolean(),
  handlers: z.array(AttentionHandler).max(20),
  reason: AttentionReason.optional(),
});
export type AttentionHandlers = z.infer<typeof AttentionHandlers>;
