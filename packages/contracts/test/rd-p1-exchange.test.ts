import { describe, expect, it } from 'vitest';
import {
  CallerContext, CandidateAnchorRequest, CandidateAnchorResult, CandidateCompareRequest, CandidateCompareResult,
  DeliveryEventV1, ExecutionCommand, ExecutionCommandV1, ExecutionReceipt, ExecutionResults,
  ObservationScreenshotMetadata, P1InboundEnvelope, P1InboundResult, ProjectAccessResource, ProjectRole, parseReworkReceipt,
} from '../src/rd';
import fixture from './fixtures/rd-p1-contract-fixtures.json';

describe('P1 exchange v1 shared contracts', () => {
  it('normalizes provider rework receipts while preserving old rows and validating the successor candidate', () => {
    const { operationId, updatedAt, traceId } = fixture.receipt;
    const header = { operationId, updatedAt, traceId };
    const result = { executionId: 'run-2', decisionId: 'review-1', sandboxId: 'work-2', verificationPassed: true };
    expect(parseReworkReceipt({ ...header, state: 'unknown' })).toEqual({ ...header, state: 'unknown' });
    expect(parseReworkReceipt({ ...header, state: 'unknown', reasonCode: 'external_result_unknown' }).state).toBe('unknown');
    expect(parseReworkReceipt({ ...header, state: 'running', result })).toEqual({
      ...header, state: 'running', result: { runId: 'run-2', decisionId: 'review-1', sandboxId: 'work-2' },
    });
    const candidate = { deliveryVersion: 2, commitSha: 'c'.repeat(40) };
    expect(parseReworkReceipt({ ...header, state: 'succeeded', result: { ...result, ...candidate } })).toEqual({
      ...header, state: 'succeeded', result: { runId: 'run-2', decisionId: 'review-1', ...candidate },
    });
    expect(() => parseReworkReceipt({ ...header, state: 'running', result: { ...result, runId: 'other' } })).toThrow();
    expect(() => parseReworkReceipt({ ...header, state: 'succeeded', result: { ...result, deliveryVersion: 2 } })).toThrow();
    expect(() => parseReworkReceipt({ ...header, state: 'unknown', reasonCode: 'private data' })).toThrow();
  });
  it('loads the two-project, four-role fixture and binds the rework records independently of trace ID', () => {
    const callers = Object.values(fixture.callers).map((caller) => CallerContext.parse(caller));
    expect(new Set(callers.map(({ subjectId }) => subjectId)).size).toBe(callers.length);
    const roles = fixture.projects[0]!.members.map(({ role }) => ProjectRole.parse(role));
    expect(roles).toEqual(['owner', 'approver', 'member', 'viewer']);
    expect(fixture.projects[0]!.members.some(({ userId }) => userId === fixture.callers.outside.subjectId)).toBe(false);
    const anchor = CandidateAnchorRequest.parse(fixture.anchorRequest);
    const command = ExecutionCommandV1.parse(fixture.command);
    const event = DeliveryEventV1.parse(fixture.event);
    const receipt = ExecutionReceipt.parse(fixture.receipt);
    expect(command).toEqual(ExecutionCommand.parse(fixture.command));
    expect(command).toMatchObject({ projectId: anchor.projectId, taskId: anchor.taskId, deliveryVersion: anchor.deliveryVersion });
    expect(event).toMatchObject({ taskId: command.taskId, payload: { decisionId: fixture.command.payload.decisionId } });
    expect(receipt.operationId).toBe(command.operationId);
    expect(event.eventId).not.toBe(command.operationId);
    expect(receipt).toMatchObject({ result: { deliveryVersion: 2 } });
  });

  it('validates a command against only the payload for its kind', () => {
    const { command } = fixture;
    const { baseSha, commitSha } = fixture.anchorRequest.anchor;
    const prepare = { proposalId: 'proposal_1', proposalVersion: 1, memoryId: 'memory_1', memoryRevision: 2, baseSha };
    const publish = { ...prepare, commitSha, patchDigest: 'sha256:' + 'd'.repeat(64), approvalId: 'approval_1' };
    expect(ExecutionCommand.safeParse({ ...command, kind: 'start', deliveryVersion: null, payload: { executionSpecId: 'spec_1' } }).success).toBe(true);
    expect(ExecutionCommand.safeParse({ ...command, kind: 'stop', deliveryVersion: null, payload: { executionId: 'run_1' } }).success).toBe(true);
    expect(ExecutionCommand.safeParse({ ...command, kind: 'prepare_memory', payload: prepare }).success).toBe(true);
    expect(ExecutionCommand.safeParse({ ...command, kind: 'publish_memory', payload: publish }).success).toBe(true);
    expect(ExecutionCommand.safeParse({ ...command, kind: 'publish_memory', payload: { ...publish, patchDigest: commitSha } }).success).toBe(false);
    expect(ExecutionCommand.safeParse({ ...command, kind: 'prepare_memory', payload: publish }).success).toBe(false);
    expect(ExecutionCommand.safeParse({ ...command, deliveryVersion: null }).success).toBe(false);
    expect(ExecutionCommand.safeParse({ ...command, payload: { ...command.payload, commentIds: [] } }).success).toBe(true);
    expect(ExecutionCommand.safeParse({ ...command, payload: { ...command.payload, commentIds: ['one', 'one'] } }).success).toBe(false);
    expect(ExecutionCommand.safeParse({ ...command, payload: { ...command.payload, reason: '  ' } }).success).toBe(false);
  });

  it('requires the state-shaped receipt and preserves known reconciliation keys', () => {
    const { operationId, traceId, updatedAt } = fixture.receipt;
    const header = { operationId, traceId, updatedAt };
    expect(ExecutionReceipt.parse({ ...header, state: 'unknown', externalRef: 'pull_12', repositoryId: 'repo_1' }))
      .toMatchObject({ state: 'unknown', externalRef: 'pull_12' });
    expect(ExecutionReceipt.safeParse({ ...header, state: 'failed', reasonCode: 'external_error' }).success).toBe(true);
    expect(ExecutionReceipt.safeParse({ ...header, state: 'failed' }).success).toBe(false);
    expect(ExecutionReceipt.safeParse({ ...header, state: 'running', result: fixture.receipt.result }).success).toBe(false);
    expect(ExecutionReceipt.safeParse({ ...header, state: 'succeeded' }).success).toBe(false);
    expect(ExecutionResults.rework.safeParse({ ...fixture.receipt.result, commitSha: undefined }).success).toBe(false);
    expect(ExecutionResults.start.safeParse(fixture.receipt.result).success).toBe(false);
  });

  it('keeps delivery events minimal and applies positive-version and UTC constraints', () => {
    const { event } = fixture;
    expect(DeliveryEventV1.safeParse({ ...event, kind: 'gate.opened', deliveryVersion: null, payload: { gateId: 'gate_1', gateVersion: 1 } }).success).toBe(true);
    expect(DeliveryEventV1.safeParse({ ...event, kind: 'task.failed', responsibleUserId: null, deliveryVersion: null, payload: { reasonCode: 'verification_failed' } }).success).toBe(true);
    const failed = { ...event, kind: 'task.failed', responsibleUserId: null, deliveryVersion: null, payload: { reasonCode: 'verification_failed',
      failure: { runId: 'run_1', employeeId: 'emp_1', goal: 'fix bounds', checkpoint: 'verify',
        facts: [{ ref: 'test:1:0', text: 'exitCode=1', failed: true }] } } };
    expect(DeliveryEventV1.safeParse(failed).success).toBe(true);
    expect(DeliveryEventV1.safeParse({ ...failed, payload: { ...failed.payload, failure: { ...failed.payload.failure, runId: undefined } } }).success).toBe(false);
    expect(DeliveryEventV1.safeParse({ ...event, kind: 'delivery.ready', payload: { deliveryId: 'delivery_1' } }).success).toBe(true);
    expect(DeliveryEventV1.safeParse({ ...event, actor: fixture.callers.member }).success).toBe(false);
    expect(DeliveryEventV1.safeParse({ ...event, deliveryVersion: 0 }).success).toBe(false);
    expect(DeliveryEventV1.safeParse({ ...event, kind: 'delivery.accepted', deliveryVersion: null }).success).toBe(false);
    expect(DeliveryEventV1.safeParse({ ...event, occurredAt: '2026-12-01T12:00:00+02:00' }).success).toBe(false);
    expect(DeliveryEventV1.safeParse({ ...event, payload: { ...event.payload, browserToken: 'synthetic' } }).success).toBe(false);
    expect(CallerContext.safeParse({ ...fixture.callers.member, sub: 'external_id' }).success).toBe(false);
    expect(ProjectAccessResource.safeParse({ projectId: fixture.task.projectId, kind: 'delivery', taskId: fixture.task.taskId, deliveryVersion: 0 }).success).toBe(false);
  });

  it('retains the original anchor and bounds evidence in bytes and files', () => {
    const { anchorRequest } = fixture;
    const scope = { projectId: anchorRequest.projectId, taskId: anchorRequest.taskId };
    const result = {
      status: 'available', fromVersion: 1, toVersion: 2,
      fromSha: anchorRequest.anchor.commitSha, toSha: fixture.receipt.result.commitSha,
      files: [{
        path: anchorRequest.anchor.path, additions: null, deletions: null, binary: true,
      }],
      filesTruncated: false,
      patch: { status: 'available', text: '中'.repeat(21_845) + 'a', truncated: true, redacted: true },
    };
    expect(CandidateCompareRequest.safeParse({ ...scope, fromVersion: 1, toVersion: 2 }).success).toBe(true);
    expect(CandidateCompareRequest.safeParse({ ...scope, fromVersion: 2, toVersion: 2 }).success).toBe(false);
    expect(CandidateCompareResult.safeParse(result).success).toBe(true);
    expect(CandidateCompareResult.safeParse({ ...result, patch: { ...result.patch, text: result.patch.text + 'a' } }).success).toBe(false);
    expect(CandidateCompareResult.safeParse({ ...result, files: Array(201).fill(result.files[0]) }).success).toBe(false);
    expect(CandidateCompareResult.parse({ status: 'unavailable', reason: 'missing_object' })).toEqual({ status: 'unavailable', reason: 'missing_object' });
    expect(CandidateAnchorRequest.safeParse({ ...anchorRequest, anchor: { ...anchorRequest.anchor, line: 0 } }).success).toBe(false);
    expect(CandidateAnchorRequest.safeParse({ ...anchorRequest, anchor: { ...anchorRequest.anchor, path: '../other/file.ts' } }).success).toBe(false);
    expect(CandidateAnchorResult.safeParse({ valid: false, reason: 'truncated' }).success).toBe(true);
    expect(CandidateAnchorResult.safeParse({ valid: false }).success).toBe(false);
  });

  it('keeps screenshot metadata serializable and webhook identity keys explicit', () => {
    expect(ObservationScreenshotMetadata.safeParse({ status: 'available', contentType: 'image/png', byteLength: 512 }).success).toBe(true);
    expect(ObservationScreenshotMetadata.safeParse({ status: 'available', contentType: 'image/png', byteLength: 512, path: '/private.png' }).success).toBe(false);
    expect(ObservationScreenshotMetadata.parse({ status: 'unavailable', reason: 'purged' })).toEqual({ status: 'unavailable', reason: 'purged' });
    const inbound = {
      source: 'gitlab_event', projectId: fixture.task.projectId, providerInstance: 'provider_1', repositoryId: 'repo_1',
      deliveryId: 'hook_1', dedupeKey: 'hook_1', occurredAt: fixture.event.occurredAt,
      actor: { kind: 'gitlab_user', externalId: 'actor_1' }, text: 'Synthetic pull request comment',
    };
    expect(P1InboundEnvelope.safeParse(inbound).success).toBe(true);
    expect(P1InboundEnvelope.safeParse({ ...inbound, repositoryId: undefined }).success).toBe(false);
    expect(P1InboundResult.safeParse({ outcome: 'linked', taskId: fixture.task.taskId }).success).toBe(true);
    expect(P1InboundResult.safeParse({ outcome: 'created' }).success).toBe(false);
    expect(P1InboundResult.safeParse({ outcome: 'duplicate' }).success).toBe(true);
  });
});
