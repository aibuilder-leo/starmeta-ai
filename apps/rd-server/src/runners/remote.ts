import { randomUUID } from 'node:crypto';
import {
  canonicalJson, ExecutionResult, ExecutionSpec, RuntimeLoadReceipt, gateActionDigest, sha256,
  type ExecutionResult as Result,
} from '@starmeta-ai/contracts/rd';
import type { ExecutionHandleRow, ExecutionStore } from '../execution-store';
import { gitOk } from '../git';
import { GatePendingError, type AttemptContext, type RuntimeResult } from '../runtime';
import { exportBundle, importCandidate } from './bundle';
import { makeExecutionInput } from './input';
import type { RemoteExecutionClient, Runner } from './types';

export class RemoteOutcomeUnknown extends Error {
  constructor(readonly handleId: string) { super('execution.outcome_unknown'); }
}

export class RemoteRunner implements Runner {
  readonly id = 'fake-cloud';
  readonly kind = 'cloud' as const;
  readonly label = '模拟云端';
  constructor(readonly client: RemoteExecutionClient, private readonly handles: ExecutionStore, private readonly dataDir: string) {}
  health() { return this.client.health(); }

  async run(req: AttemptContext): Promise<RuntimeResult> {
    return this.submit(req, []);
  }

  private async submit(req: AttemptContext, additionalApprovals: string[]): Promise<RuntimeResult> {
    if (!req.cwd || !req.home || !req.snapshot.baseSha) throw new Error('runner.workspace_missing');
    const input = makeExecutionInput(req, this.dataDir);
    const head = gitOk(req.cwd, ['rev-parse', 'HEAD'], req.home);
    const bundle = exportBundle(req.cwd, req.home, this.dataDir, head);
    if (additionalApprovals.length > 10) throw new Error('execution.gate_retry_limit');
    const spec = ExecutionSpec.parse({
      schemaVersion: 1, submissionId: randomUUID(), sessionId: req.taskId, runId: req.runId, attemptId: req.attemptId,
      epoch: req.epoch, nodeType: req.nodeType, inputDigest: sha256(canonicalJson(input)), authorization: req.snapshot.authorization ?? null,
      approvedGateDigests: [...input.gateDecisions.approved, ...additionalApprovals], rejectedGateDigests: input.gateDecisions.rejected,
      deadlineAt: req.deadlineAt ?? new Date(Date.now() + 120_000).toISOString(),
      baseSha: input.baseSha, sourceBundleDigest: bundle.digest, runnerKind: 'cloud',
    });
    const handle = this.handles.insert({ sessionId: req.taskId, runId: req.runId, attemptId: req.attemptId,
      runnerId: this.id, runnerKind: 'cloud', epoch: req.epoch, submissionId: spec.submissionId,
      request: { spec, input, sourceBundlePath: bundle.path, sourceHead: head } });
    return this.resume(req, handle.id, additionalApprovals);
  }

  async resume(req: AttemptContext, handleId: string, additionalApprovals: string[] = []): Promise<RuntimeResult> {
    let handle = this.handles.must(handleId);
    const request = this.handles.request(handle.id);
    const { spec, input } = request;
    if (spec.sessionId !== req.taskId || spec.runId !== req.runId || spec.attemptId !== req.attemptId ||
      spec.epoch !== req.epoch || spec.nodeType !== req.nodeType || sha256(canonicalJson(input)) !== spec.inputDigest) {
      throw new Error('execution.binding_mismatch');
    }
    req.fence(req.epoch);
    if (handle.state === 'submitting') {
      let remoteId: string;
      try { ({ executionId: remoteId } = await this.client.submit(spec, input, request.sourceBundlePath)); }
      catch { throw new RemoteOutcomeUnknown(handle.id); }
      req.fence(req.epoch);
      handle = this.handles.transition(handle.id, 'accept', { remoteRef: remoteId });
    }
    if (handle.state === 'accepted') handle = this.handles.transition(handle.id, 'start');
    if (!handle.remote_ref) throw new Error('execution.remote_ref_missing');
    const remoteId = handle.remote_ref;
    let result = handle.result_json ? ExecutionResult.parse(JSON.parse(handle.result_json)) : undefined;
    while (handle.state === 'running') {
      req.fence(req.epoch); req.signal?.throwIfAborted();
      let events;
      try { events = await this.client.events(remoteId, handle.cursor); }
      catch { throw new RemoteOutcomeUnknown(handle.id); }
      for (const event of events) {
        if (event.executionId !== remoteId || event.epoch !== req.epoch || event.seq !== handle.cursor + 1) throw new Error('execution.event_binding');
        req.fence(req.epoch);
        if (event.kind === 'load_receipt') await req.onLoadReceipt?.(RuntimeLoadReceipt.parse(event.payload));
        if (event.kind === 'progress' && event.payload.remember) {
          const payload = event.payload.remember as { text?: unknown; scope?: unknown; callId?: unknown };
          if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 500 ||
            (payload.scope !== 'project' && payload.scope !== 'employee') || typeof payload.callId !== 'string' ||
            !payload.callId || payload.callId.length > 255 || !req.remember) {
            throw new Error('execution.invalid_remember');
          }
          req.remember(payload.text, payload.scope, payload.callId);
        }
        if (event.kind === 'progress' && typeof event.payload.checkpointBundleDigest === 'string') {
          if (!req.cwd || !req.home) throw new Error('runner.workspace_missing');
          const candidate = await this.client.fetchCandidate(remoteId);
          req.fence(req.epoch);
          importCandidate({ path: candidate, digest: event.payload.checkpointBundleDigest, cwd: req.cwd, home: req.home,
            expectedCurrent: request.sourceHead });
        }
        if (event.kind === 'result') result = ExecutionResult.parse(event.payload);
        if (!this.handles.advanceCursor(handle.id, req.epoch, event.seq)) throw new Error('execution.cursor_conflict');
        handle = this.handles.must(handle.id);
      }
      let status;
      try { status = await this.client.status(remoteId); }
      catch { throw new RemoteOutcomeUnknown(handle.id); }
      if (status.epoch !== req.epoch) throw new Error('execution.epoch_mismatch');
      this.handles.renew(handle.id, req.epoch, status.leaseUntil);
      if (status.state === 'succeeded') {
        if (!result) {
          const reconciled = await this.client.reconcile(remoteId);
          if (reconciled.state === 'succeeded' && reconciled.result) result = ExecutionResult.parse(reconciled.result);
        }
        if (!result) throw new Error('execution.result_missing');
        handle = this.handles.transition(handle.id, 'succeed', { result });
        break;
      }
      if (status.state === 'failed') {
        this.handles.transition(handle.id, 'fail');
        throw new Error('execution.remote_failed');
      }
      if (status.state === 'stopped_confirmed' || status.state === 'stop_unconfirmed') throw new RemoteOutcomeUnknown(handle.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      handle = this.handles.must(handle.id);
    }
    req.fence(req.epoch);
    if (handle.state !== 'succeeded' || !result) throw new RemoteOutcomeUnknown(handle.id);
    return this.applyResult(req, handle, result, additionalApprovals);
  }

  private async applyResult(req: AttemptContext, handle: ExecutionHandleRow, result: Result, additionalApprovals: string[]): Promise<RuntimeResult> {
    if (result.type === 'gate_request') {
      if (!req.gate) throw new Error('execution.gate_unavailable');
      try { req.gate({ action: result.action, ruleIds: result.ruleIds }); }
      catch (error) {
        if (error instanceof GatePendingError) return { type: 'gate_pending', gateId: error.gateId };
        throw error;
      }
      return this.submit(req, [...additionalApprovals, gateActionDigest(result.action)]);
    }
    if (result.type === 'submit_delivery') {
      if (!req.cwd || !req.home || !handle.remote_ref) throw new Error('runner.workspace_missing');
      const candidate = await this.client.fetchCandidate(handle.remote_ref);
      req.fence(req.epoch);
      const claimedSha = importCandidate({ path: candidate, digest: result.candidateBundleDigest, cwd: req.cwd, home: req.home,
        expectedCurrent: this.handles.request(handle.id).sourceHead });
      return { type: 'submit_delivery', claimedSha, changedPaths: result.changedPaths };
    }
    return result;
  }
}
