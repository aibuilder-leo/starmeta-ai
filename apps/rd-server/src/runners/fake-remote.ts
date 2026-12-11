import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  canonicalJson, ExecutionInput, ExecutionResult, ExecutionSpec, gateActionDigest, sha256,
  type ExecutionEvent, type ExecutionInput as Input, type ExecutionResult as Result, type ExecutionSpec as Spec,
} from '@starmeta-ai/contracts/rd';
import { git, gitOk } from '../git';
import { contentHash } from '../runtime-files';
import { sanitizeEvidenceText } from '../evidence-text';
import { FakeRuntime, GatePendingError, type AttemptContext } from '../runtime';
import { exportBundle, initializeFromBundle } from './bundle';
import type { RemoteExecutionClient, RemoteState } from './types';

interface RemoteRecord {
  id: string; spec: Spec; input: Input; state: RemoteState; leaseUntil: string;
  fenceEpoch: number; events: ExecutionEvent[]; result?: Result; candidateDigest?: string;
  candidatePath?: string; error?: string; inputRedacted?: boolean;
}

export class FakeRemoteClient implements RemoteExecutionClient {
  private readonly executions = new Map<string, RemoteRecord>();
  private disconnected = false;
  private cancelStalled = false;
  private dead = false;
  readonly runtime = new FakeRuntime();
  constructor(readonly dataDir: string, private readonly capacity = 3, private readonly leaseMs = 30_000) {}

  health() {
    const active = [...this.executions.values()].filter((item) => ['accepted', 'running', 'stop_unconfirmed'].includes(item.state)).length;
    return { available: !this.disconnected && !this.dead, freeSlots: Math.max(0, this.capacity - active),
      ...((this.disconnected || this.dead) ? { reason: 'runner_offline' } : {}) };
  }
  loseConnection(): void { this.disconnected = true; }
  restoreConnection(): void { this.disconnected = false; }
  stallCancel(): void { this.cancelStalled = true; }
  releaseCancel(): void {
    this.cancelStalled = false;
    for (const record of this.executions.values()) if (record.state === 'stop_unconfirmed') {
      record.state = 'stopped_confirmed'; this.emit(record, 'terminal', { state: record.state }); this.persist(record);
    }
  }
  dieSilently(): void { this.dead = true; }
  emitLateResult(id: string, result: Result): void {
    const record = this.must(id);
    this.emit(record, 'result', ExecutionResult.parse(result));
    this.persist(record);
  }
  redactMemory(id: string, memoryId: string): void {
    if (!existsSync(join(this.root(id), 'execution.json')) && !this.executions.has(id)) return;
    const record = this.must(id);
    if (!['succeeded', 'failed', 'stopped_confirmed'].includes(record.state)) throw new Error('execution.not_settled');
    record.input.memories = (record.input.memories ?? []).map((item) => item.id === memoryId ? { ...item, text: '[已清除]' } : item);
    record.inputRedacted = true;
    this.persist(record);
  }
  redactRemember(id: string, callId: string): void {
    if (!existsSync(join(this.root(id), 'execution.json')) && !this.executions.has(id)) return;
    const record = this.must(id);
    for (const event of record.events) {
      const request = event.payload.remember;
      if (request && typeof request === 'object' && (request as { callId?: unknown }).callId === callId) {
        event.payload.remember = { ...(request as Record<string, unknown>), text: '[已清除]' };
      }
    }
    this.persist(record);
  }
  revive(): void {
    this.dead = false;
    for (const record of this.executions.values()) if (record.state === 'running' || record.state === 'accepted') {
      record.state = 'stopped_confirmed'; this.persist(record);
    }
  }

  async submit(rawSpec: Spec, rawInput: Input, sourceBundle?: string): Promise<{ executionId: string }> {
    this.connected();
    const spec = ExecutionSpec.parse(rawSpec); const input = ExecutionInput.parse(rawInput);
    if (sha256(canonicalJson(input)) !== spec.inputDigest) throw new Error('execution.input_digest_mismatch');
    if (!sourceBundle || !spec.sourceBundleDigest || contentHash(readFileSync(sourceBundle)) !== spec.sourceBundleDigest) throw new Error('execution.bundle_digest_mismatch');
    if (input.baseSha !== spec.baseSha) throw new Error('execution.base_mismatch');
    if (spec.runnerKind !== 'cloud' || Date.parse(spec.deadlineAt) <= Date.now()) throw new Error('execution.invalid_deadline_or_runner');
    if (spec.nodeType === 'understand' && spec.authorization !== null) throw new Error('execution.unexpected_authorization');
    if (spec.nodeType === 'execute') {
      const auth = spec.authorization;
      if (!auth || auth.epoch !== spec.epoch || auth.taskKind !== input.taskKind || auth.planHash !== input.planHash ||
        !input.planConfirmed || !input.plan || input.plan.delivery !== input.delivery ||
        canonicalJson(auth.allowedPaths) !== canonicalJson(input.allowedPaths) ||
        auth.protectedPaths.some((path) => !input.protectedPaths.includes(path)) ||
        input.commands.some((command) => !auth.commands.includes(command.id)) ||
        input.environmentCapabilities.some((capability) => !auth.capabilities.includes(capability)) ||
        input.gateDecisions.rejected.some((digest) => !spec.rejectedGateDigests.includes(digest)) ||
        input.gateDecisions.approved.some((digest) => !spec.approvedGateDigests.includes(digest))) {
        throw new Error('execution.authorization_mismatch');
      }
    }
    const existing = this.findSubmission(spec.submissionId);
    if (existing) {
      if (canonicalJson(existing.spec) !== canonicalJson(spec) || canonicalJson(existing.input) !== canonicalJson(input)) throw new Error('execution.submission_conflict');
      return { executionId: existing.id };
    }
    if (!this.health().freeSlots) throw new Error('runner.capacity');
    const id = `sim_${randomUUID()}`; const root = this.root(id); const cwd = join(root, 'repo'); const home = join(root, 'home');
    initializeFromBundle({ path: sourceBundle, digest: spec.sourceBundleDigest, cwd, home, ...(spec.nodeType === 'understand' ? { expectedHead: spec.baseSha } : {}) });
    const record: RemoteRecord = { id, spec, input, state: 'accepted', leaseUntil: new Date(Date.now() + this.leaseMs).toISOString(),
      fenceEpoch: spec.epoch, events: [] };
    this.executions.set(id, record);
    this.emit(record, 'progress', { state: 'accepted', simulated: true });
    this.persist(record);
    setTimeout(() => { void this.execute(record); }, 5);
    return { executionId: id };
  }

  async status(id: string) {
    this.connected(); const record = this.must(id);
    return { state: record.state, leaseUntil: record.leaseUntil, epoch: record.spec.epoch };
  }
  async lookupSubmission(submissionId: string): Promise<{ executionId: string } | null> {
    this.connected();
    const record = this.findSubmission(submissionId);
    return record ? { executionId: record.id } : null;
  }
  async events(id: string, afterSeq: number): Promise<ExecutionEvent[]> {
    this.connected(); return this.must(id).events.filter((event) => event.seq > afterSeq);
  }
  async renewLease(id: string, epoch: number) {
    this.connected(); const record = this.must(id);
    if (record.spec.epoch !== epoch || record.fenceEpoch !== epoch || !['accepted', 'running'].includes(record.state)) throw new Error('execution.fenced');
    record.leaseUntil = new Date(Date.now() + this.leaseMs).toISOString(); this.persist(record);
    return { leaseUntil: record.leaseUntil };
  }
  async cancel(id: string, epoch: number): Promise<void> {
    this.connected(); const record = this.must(id);
    if (epoch <= record.spec.epoch) throw new Error('execution.cancel_epoch');
    record.fenceEpoch = epoch;
    if (['succeeded', 'failed', 'stopped_confirmed'].includes(record.state)) return;
    record.state = this.cancelStalled ? 'stop_unconfirmed' : 'stopped_confirmed';
    if (!this.cancelStalled) this.emit(record, 'terminal', { state: record.state });
    this.persist(record);
  }
  async reconcile(id: string): Promise<{ state: RemoteState; result?: Result }> {
    this.connected(); const record = this.must(id);
    return { state: record.state, ...(record.result ? { result: record.result } : {}) };
  }
  async fetchCandidate(id: string): Promise<string> {
    this.connected(); const record = this.must(id);
    if (!record.candidatePath || !record.candidateDigest || contentHash(readFileSync(record.candidatePath)) !== record.candidateDigest) throw new Error('execution.no_candidate');
    return record.candidatePath;
  }

  purge(id: string, sourceBundlePath: string): void {
    const root = this.root(id);
    if (!existsSync(root)) return;
    if (lstatSync(root).isSymbolicLink() || !existsSync(join(root, 'execution.json'))) throw new Error('execution.unsafe_purge');
    const record = this.must(id);
    if (!['succeeded', 'failed', 'stopped_confirmed'].includes(record.state)) throw new Error('execution.not_settled');
    const cloudRoot = realpathSync(join(this.dataDir, 'cloud-sim'));
    const rel = relative(cloudRoot, realpathSync(root));
    if (rel !== id) throw new Error('execution.unsafe_purge');
    const bundles = resolve(this.dataDir, 'execution-bundles');
    for (const path of [sourceBundlePath, record.candidatePath].filter((value): value is string => Boolean(value))) {
      if (resolve(dirname(path)) !== bundles || !/^[0-9a-f-]+\.bundle$/.test(basename(path))) throw new Error('execution.unsafe_bundle');
      if (existsSync(path)) {
        if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) throw new Error('execution.unsafe_bundle');
        rmSync(path);
      }
    }
    rmSync(root, { recursive: true });
    this.executions.delete(id);
  }

  private async execute(record: RemoteRecord): Promise<void> {
    if (this.dead || record.state !== 'accepted') return;
    record.state = 'running'; this.emit(record, 'progress', { state: 'running', simulated: true }); this.persist(record);
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.dead || record.state !== 'running') return;
    try {
      const { spec, input } = record; const root = this.root(record.id); const cwd = join(root, 'repo'); const home = join(root, 'home');
      const fence = (epoch: number) => {
        if (this.dead || record.fenceEpoch !== epoch || record.state !== 'running' ||
          Date.now() > Date.parse(record.leaseUntil) || Date.now() > Date.parse(spec.deadlineAt)) throw new Error('execution.fenced');
      };
      let gateRequest: { action: Parameters<NonNullable<AttemptContext['gate']>>[0]['action']; ruleIds: Parameters<NonNullable<AttemptContext['gate']>>[0]['ruleIds'] } | undefined;
      const gate: NonNullable<AttemptContext['gate']> = (request) => {
        fence(spec.epoch);
        if (!request.ruleIds.length) return 'allow';
        const digest = gateActionDigest(request.action);
        if (spec.rejectedGateDigests.includes(digest)) throw new Error('execution.gate_rejected');
        if (spec.approvedGateDigests.includes(digest)) return 'allow';
        gateRequest = request; throw new GatePendingError('remote');
      };
      const snapshot: AttemptContext['snapshot'] = {
        goal: input.goal, planHash: input.planHash, planConfirmed: input.planConfirmed,
        allowedPaths: input.allowedPaths, answers: input.answers, delivery: input.delivery, publicNumber: input.publicNumber,
        taskKind: input.taskKind, baseSha: input.baseSha, plan: input.plan ?? undefined, notes: input.notes, rework: input.rework,
        previousReport: input.previousReport ?? undefined, failureEvidence: input.failureEvidence ?? undefined,
        protectedPaths: input.protectedPaths, positionWritablePaths: input.positionWritablePaths, commands: input.commands.map(({ argv, ...command }) => ({ ...command, command: argv.join(' ') })),
        environmentCapabilities: input.environmentCapabilities, publisherCapabilities: input.publisherCapabilities,
        autonomyPolicy: input.autonomyPolicy, authorization: spec.authorization ?? undefined, gateDecisions: input.gateDecisions, migrationDirs: input.migrationDirs,
        memories: input.memories ?? [], skills: input.skills ?? [],
      };
      const receiptHash = input.configBinding?.bundleHash ?? sha256('fake-remote');
      this.emit(record, 'load_receipt', { engineVersion: 'fake-cloud', profile: 'fake', profileHash: sha256('fake-profile'),
        revisionId: 'simulated', bundleHash: receiptHash, presetId: 'fake', promptHash: sha256('fake-prompt'),
        skillManifestHash: sha256('fake-skills'), skills: [], effectiveTools: [], sessionId: record.id, resumed: false,
        loadedAt: new Date().toISOString(), sandbox: 'unavailable', verification: 'loaded', simulated: true });
      const result = await this.runtime.run({ attemptId: spec.attemptId, taskId: spec.sessionId, runId: spec.runId, epoch: spec.epoch,
        nodeType: spec.nodeType, cwd, home, snapshot, fence, gate,
        ...(input.rememberAllowed ? { remember: (text: string, scope: 'project' | 'employee', callId: string) => {
          fence(spec.epoch);
          if (!text.trim() || text.length > 500 || !callId || callId.length > 255) throw new Error('memory.invalid_request');
          const safeText = sanitizeEvidenceText(text.trim(), { maxBytes: 2000, paths: [this.dataDir, cwd, home] }).text.trim().slice(0, 500);
          if (!safeText) throw new Error('memory.invalid_request');
          this.emit(record, 'progress', { remember: { text: safeText, scope, callId } }); this.persist(record);
          return { accepted: true };
        } } : {}) });
      fence(spec.epoch);
      let output: Result;
      if (result.type === 'gate_pending' && gateRequest) {
        const changed = [
          ...git(cwd, ['diff', '--name-only', '-z'], home).stdout.split('\0'),
          ...git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], home).stdout.split('\0'),
        ].filter(Boolean);
        if (changed.length) {
          gitOk(cwd, ['add', '--', ...new Set(changed)], home);
          gitOk(cwd, ['commit', '-m', `starmate checkpoint ${spec.attemptId}`], home);
          const checkpoint = exportBundle(cwd, home, this.dataDir, gitOk(cwd, ['rev-parse', 'HEAD'], home));
          record.candidatePath = checkpoint.path; record.candidateDigest = checkpoint.digest;
          this.emit(record, 'progress', { checkpointBundleDigest: checkpoint.digest, simulated: true });
        }
        output = { type: 'gate_request', ...gateRequest };
      }
      else if (result.type === 'submit_delivery') {
        const sha = gitOk(cwd, ['rev-parse', 'HEAD'], home);
        const bundle = exportBundle(cwd, home, this.dataDir, sha);
        record.candidatePath = bundle.path; record.candidateDigest = bundle.digest;
        output = { type: 'submit_delivery', changedPaths: result.changedPaths, candidateBundleDigest: bundle.digest };
      } else if (result.type === 'gate_pending') throw new Error('execution.gate_missing');
      else output = ExecutionResult.parse(result);
      record.result = ExecutionResult.parse(output);
      this.emit(record, 'result', record.result);
      record.state = 'succeeded'; this.emit(record, 'terminal', { state: 'succeeded', simulated: true });
    } catch {
      if (record.state !== 'running') return;
      record.state = 'failed'; record.error = 'execution_failed';
      this.emit(record, 'terminal', { state: 'failed', reason: 'execution_failed', simulated: true });
    }
    this.persist(record);
  }
  private emit(record: RemoteRecord, kind: ExecutionEvent['kind'], payload: unknown): void {
    record.events.push({ executionId: record.id, seq: record.events.length + 1, epoch: record.spec.epoch, kind,
      at: new Date().toISOString(), payload: payload as Record<string, unknown> });
  }
  private root(id: string): string {
    if (!/^sim_[0-9a-f-]+$/.test(id)) throw new Error('execution.invalid_id');
    return join(this.dataDir, 'cloud-sim', id);
  }
  private persist(record: RemoteRecord): void {
    const root = this.root(record.id); mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'execution.json'), JSON.stringify(record), { mode: 0o600 });
  }
  private must(id: string): RemoteRecord {
    let record = this.executions.get(id);
    const path = join(this.root(id), 'execution.json');
    if (!record && existsSync(path)) {
      record = JSON.parse(readFileSync(path, 'utf8')) as RemoteRecord;
      if (record.state === 'accepted' || record.state === 'running') record.state = 'stop_unconfirmed';
      this.executions.set(id, record);
    }
    if (!record) throw new Error('execution.not_found');
    return record;
  }
  private findSubmission(submissionId: string): RemoteRecord | undefined {
    const loaded = [...this.executions.values()].find((item) => item.spec.submissionId === submissionId);
    if (loaded) return loaded;
    const root = join(this.dataDir, 'cloud-sim');
    if (!existsSync(root)) return undefined;
    for (const id of readdirSync(root)) {
      if (!/^sim_[0-9a-f-]+$/.test(id)) continue;
      if (!existsSync(join(root, id, 'execution.json'))) continue;
      const record = this.must(id);
      if (record.spec.submissionId === submissionId) return record;
    }
    return undefined;
  }
  private connected(): void { if (this.disconnected || this.dead) throw new Error('runner.offline'); }
}
