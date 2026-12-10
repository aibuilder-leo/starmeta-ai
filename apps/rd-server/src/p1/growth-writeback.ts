import { randomUUID } from 'node:crypto';
import {
  ErrorCodes, ExecutionCommand, ExecutionReceipt, ExecutionResults, GitCommitSha, RdError, requestHash, type CallerContext,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { recordP1Audit } from './project-access';
import { growthMemory, projectRole, recordGrowthActivity } from './growth-support';
import type { ExecutionPort, ProjectAccess } from './ports';

type ProposalState = 'generating' | 'awaiting_review' | 'rejected' | 'publishing' | 'published' | 'needs_review' | 'reconciliation_needed';
export interface GrowthTargetBinding { provider: 'github' | 'gitlab'; repositoryId: string; baseSha: string }

interface ProposalRow {
  id: string; project_id: string; memory_id: string; memory_revision: number; source_task_id: string; delivery_version: number | null;
  provider: GrowthTargetBinding['provider']; repository_id: string; base_sha: string; commit_sha: string | null;
  patch_digest: string | null; preview_ref: string | null; state: ProposalState; version: number; proposal_version: number;
  requested_by: string; requested_issuer: string; decision_by: string | null; approved_by: string | null; approved_issuer: string | null;
  approval_id: string | null; prepare_operation_id: string; publish_operation_id: string | null; external_ref: string | null;
  reason_code: string | null; request_hash: string; decision_key: string | null; decision_hash: string | null;
  created_at: string; updated_at: string;
}
interface OperationRow {
  operation_id: string;
  proposal_id: string;
  command_json: string;
  request_hash: string;
  state: 'queued' | ExecutionReceipt['state'];
  receipt_json: string | null;
}
type MemoryCommand = Extract<ExecutionCommand, { kind: 'prepare_memory' | 'publish_memory' }>;

interface WritebackOptions {
  /** Read the current verified binding from control-plane state. It must not perform network I/O. */
  currentTarget(projectId: string): GrowthTargetBinding | undefined;
  now?: () => string;
}

const REVIEW_REQUIRED = new Set(['baseline_changed', 'baseline_drift', 'binding_changed', 'authorization_revoked', 'approval_invalid', 'memory_changed']);
const terminal = (state: OperationRow['state']) => state === 'succeeded' || state === 'failed';
const newId = (kind: string) => kind + '_' + randomUUID();

function view(row: ProposalRow, showPreview: boolean) {
  return {
    id: row.id, projectId: row.project_id, memoryId: row.memory_id, memoryRevision: row.memory_revision,
    sourceTaskId: row.source_task_id, deliveryVersion: row.delivery_version, provider: row.provider, repositoryId: row.repository_id,
    baseSha: row.base_sha, commitSha: row.commit_sha, patchDigest: row.patch_digest, previewRef: showPreview ? row.preview_ref : null,
    status: row.state, version: row.version, proposalVersion: row.proposal_version,
    requestedBy: row.requested_by, approvedBy: row.approved_by, prepareOperationId: row.prepare_operation_id,
    publishOperationId: row.publish_operation_id, externalRef: row.state === 'published' ? row.external_ref : null,
    reasonCode: row.reason_code, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function semanticReceipt(receipt: ExecutionReceipt): string {
  const { updatedAt: _at, traceId: _trace, ...fields } = receipt;
  return requestHash(fields);
}

export class P1GrowthWriteback {
  private readonly active = new Set<string>();
  private readonly now: () => string;

  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly execution: ExecutionPort,
    private readonly options: WritebackOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  read(caller: CallerContext, input: { projectId: string; memoryId: string; proposalId: string }) {
    this.access.require(caller, 'read', { kind: 'memory', projectId: input.projectId, resourceId: input.memoryId });
    const row = this.proposal(input.proposalId);
    if (row.project_id !== input.projectId || row.memory_id !== input.memoryId) {
      throw new RdError(ErrorCodes.not_found, '写回提案不存在或不可见');
    }
    return this.present(row);
  }

  list(caller: CallerContext, input: { projectId: string; memoryId: string }) {
    this.access.require(caller, 'read', { kind: 'memory', projectId: input.projectId, resourceId: input.memoryId });
    return this.db.all<ProposalRow>(
      'SELECT * FROM memory_proposals WHERE project_id=? AND memory_id=? ORDER BY created_at DESC,id DESC LIMIT 20',
      input.projectId, input.memoryId,
    ).map((row) => this.present(row));
  }

  request(caller: CallerContext, input: { projectId: string; memoryId: string; memoryRevision: number }, key: string) {
    return this.db.tx(() => {
      const { projectId, memoryId, memoryRevision } = input;
      this.access.require(caller, 'propose_memory', { kind: 'memory', projectId, resourceId: memoryId });
      if (caller.kind !== 'user') throw new RdError(ErrorCodes.forbidden, '项目负责人才能发起写回');
      const memory = growthMemory(this.db, projectId, memoryId);
      this.checkKey(key);
      const hash = requestHash(input);
      const previous = this.db.get<ProposalRow>(`
        SELECT * FROM memory_proposals WHERE project_id=? AND memory_id=? AND requested_by=? AND request_key=?`,
      projectId, memoryId, caller.subjectId, key);
      if (previous) {
        if (previous.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '写回请求键已用于其他修订');
        return this.present(previous);
      }
      if (memory.state !== 'active' || memory.purge_pending || memory.revision !== memoryRevision) {
        throw new RdError(ErrorCodes.version_conflict, '请先确认该项目经验的当前修订');
      }
      const target = this.options.currentTarget(projectId);
      if (!target || !GitCommitSha.safeParse(target.baseSha).success || !target.repositoryId) {
        throw new RdError(ErrorCodes.not_ready, '项目没有已核验的写回目标基线');
      }
      const source = this.db.get<{ source_task_id: string; delivery_version: number | null }>(`
        SELECT t.id AS source_task_id,COALESCE(s.delivery_version,rs.delivery_version) AS delivery_version FROM tasks t
        LEFT JOIN memory_sources s ON s.memory_id=? AND s.source_task_id=t.id AND s.project_id=t.project_id
        LEFT JOIN p1_retrospective_sources rs ON rs.memory_id=? AND rs.source_task_id=t.id AND rs.project_id=t.project_id
        WHERE t.id=? AND t.project_id=?`, memoryId, memoryId, memory.source_session_id, projectId);
      if (!source) throw new RdError(ErrorCodes.not_ready, '写回提案需要可追溯的项目工作项');
      const active = this.db.get('SELECT id FROM memory_proposals WHERE project_id=? AND memory_id=? AND memory_revision=? AND base_sha=? ' +
        "AND state IN ('generating','awaiting_review','publishing','reconciliation_needed')", projectId, memoryId, memoryRevision, target.baseSha);
      if (active) throw new RdError(ErrorCodes.conflict, '同一经验修订和基线已有进行中的提案');
      const id = newId('memory_proposal');
      const operationId = newId('memory_prepare');
      const at = this.now();
      this.db.run(`
        INSERT INTO memory_proposals(id,project_id,memory_id,memory_revision,source_task_id,delivery_version,provider,repository_id,base_sha,
          state,version,proposal_version,requested_by,requested_issuer,prepare_operation_id,request_key,request_hash,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'generating',1,1,?,?,?,?,?,?,?)`,
      id, projectId, memoryId, memoryRevision, source.source_task_id, source.delivery_version, target.provider, target.repositoryId, target.baseSha,
      caller.subjectId, caller.issuer, operationId, key, hash, at, at);
      const row = this.proposal(id);
      this.queue(row, 'prepare_memory', operationId, caller);
      this.activity(row, 'proposal.requested');
      this.audit(row, caller, 'memory.proposal_requested');
      return this.present(row);
    });
  }

  decide(caller: CallerContext, input: { projectId: string; memoryId: string; proposalId: string; expectedVersion: number; decision: 'approve' | 'reject' }, key: string) {
    return this.db.tx(() => {
      this.read(caller, input);
      const row = this.proposal(input.proposalId);
      projectRole(this.access, caller, row.project_id, ['owner', 'approver']);
      if (caller.subjectId === row.requested_by) throw new RdError(ErrorCodes.forbidden, '提案发起人不能作出审批决定');
      this.checkKey(key);
      const hash = requestHash({ expectedVersion: input.expectedVersion, decision: input.decision });
      if (row.decision_key === key && row.decision_by === caller.subjectId) {
        if (row.decision_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '审批请求键已用于其他决定');
        return this.present(row);
      }
      if (row.version !== input.expectedVersion || row.state !== 'awaiting_review') {
        throw new RdError(ErrorCodes.version_conflict, '提案状态已变化');
      }
      const reason = input.decision === 'approve' ? this.currentProblem(row, caller.traceId, caller) : undefined;
      const publish = input.decision === 'approve' && !reason;
      const state = reason ? 'needs_review' : publish ? 'publishing' : 'rejected';
      const operationId = publish ? newId('memory_publish') : null;
      const changed = this.db.run(`
        UPDATE memory_proposals SET state=?,version=version+1,decision_by=?,approved_by=?,approved_issuer=?,approval_id=?,
          decision_key=?,decision_hash=?,publish_operation_id=?,reason_code=?,updated_at=? WHERE id=? AND version=?`,
      state, caller.subjectId, publish ? caller.subjectId : null, publish ? caller.issuer : null, publish ? newId('approval') : null,
      key, hash, operationId, reason ?? null, this.now(), row.id, row.version);
      if (!changed.changes) throw new RdError(ErrorCodes.version_conflict, '提案状态已变化');
      const updated = this.proposal(row.id);
      if (operationId) this.queue(updated, 'publish_memory', operationId, caller);
      this.activity(updated, 'proposal.' + state);
      this.audit(updated, caller, 'memory.proposal_' + state);
      return this.present(updated);
    });
  }

  private present(row: ProposalRow): ReturnType<typeof view> {
    const memory = this.db.get<{ usable: number }>(`
      SELECT CASE WHEN purge_pending=0 AND state<>'purged' AND origin_project_id=? AND scope='project' AND scope_ref=?
             THEN 1 ELSE 0 END AS usable FROM memories WHERE id=?`, row.project_id, row.project_id, row.memory_id);
    return view(row, memory?.usable === 1);
  }

  private checkKey(key: string): void {
    if (!key?.trim() || key.length > 300) throw new RdError(ErrorCodes.validation, '缺少有效的幂等请求键');
  }

  private proposal(id: string): ProposalRow {
    const row = this.db.get<ProposalRow>('SELECT * FROM memory_proposals WHERE id=?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '写回提案不存在或不可见');
    return row;
  }

  private operation(id: string): OperationRow {
    const row = this.db.get<OperationRow>('SELECT * FROM p1_memory_proposal_operations WHERE operation_id=?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '写回操作不存在');
    return row;
  }

  private queue(row: ProposalRow, kind: MemoryCommand['kind'], operationId: string, caller: CallerContext): void {
    const payload = { proposalId: row.id, proposalVersion: row.proposal_version, memoryId: row.memory_id,
      memoryRevision: row.memory_revision, baseSha: row.base_sha };
    const command = ExecutionCommand.parse({
      operationId, kind, projectId: row.project_id, taskId: row.source_task_id, deliveryVersion: row.delivery_version,
      actor: { kind: caller.kind, subjectId: caller.subjectId }, traceId: caller.traceId,
      payload: kind === 'prepare_memory' ? payload : {
        ...payload, commitSha: row.commit_sha, patchDigest: row.patch_digest, approvalId: row.approval_id,
      },
    });
    this.db.run(`
      INSERT INTO p1_memory_proposal_operations(operation_id,proposal_id,command_json,request_hash,state)
      VALUES (?,?,?,?,'queued')`, operationId, row.id, JSON.stringify(command), requestHash(command));
  }

  /** Call after the business transaction. After a crash or unknown effect, only reconcile the same operation ID. */
  async drain(limit = 30): Promise<void> {
    const pending = this.db.all<{ operation_id: string }>(`SELECT operation_id FROM p1_memory_proposal_operations
      WHERE state IN ('queued','accepted','running','unknown') ORDER BY last_attempt_at,operation_id LIMIT ?`, limit);
    for (const { operation_id } of pending) {
      this.db.run('UPDATE p1_memory_proposal_operations SET last_attempt_at=? WHERE operation_id=?', this.now(), operation_id);
      try { await this.advance(operation_id); }
      catch { /* The saved operation stays available for the next reconciliation. */ }
    }
  }

  async advance(operationId: string): Promise<ReturnType<typeof view>> {
    if (this.active.has(operationId)) return this.present(this.proposal(this.operation(operationId).proposal_id));
    this.active.add(operationId);
    try {
      const step = this.db.tx(() => {
        const operation = this.operation(operationId);
        const row = this.proposal(operation.proposal_id);
        if (terminal(operation.state)) return { mode: 'done', row } as const;
        const command = this.storedCommand(operation, row);
        if (operation.state !== 'queued') return { mode: 'reconcile', command } as const;
        const reason = this.currentProblem(row, command.traceId);
        if (reason) {
          this.db.run("UPDATE p1_memory_proposal_operations SET state='failed' WHERE operation_id=?", operationId);
          return { mode: 'done', row: this.setState(row.id, 'needs_review', reason) } as const;
        }
        this.db.run("UPDATE p1_memory_proposal_operations SET state='running' WHERE operation_id=? AND state='queued'", operationId);
        return { mode: 'dispatch', command } as const;
      });
      if (step.mode === 'done') return this.present(step.row);
      let receipt: ExecutionReceipt;
      try {
        const raw = step.mode === 'dispatch' ? await this.execution.dispatch(step.command) : await this.execution.reconcile(operationId);
        if (raw.operationId !== operationId) throw new Error('Unexpected operation ID');
        receipt = ExecutionReceipt.parse(raw);
      } catch {
        receipt = { operationId, traceId: step.command.traceId, updatedAt: this.now(), state: 'unknown' };
      }
      return this.applyReceipt(operationId, receipt);
    } finally { this.active.delete(operationId); }
  }

  applyReceipt(operationId: string, input: ExecutionReceipt): ReturnType<typeof view> {
    const receipt = ExecutionReceipt.parse(input);
    if (receipt.operationId !== operationId) throw new RdError(ErrorCodes.validation, '写回回执与操作编号不一致');
    return this.db.tx(() => {
      const operation = this.operation(operationId);
      const row = this.proposal(operation.proposal_id);
      const command = this.storedCommand(operation, row);
      if (operation.state === 'queued') throw new RdError(ErrorCodes.version_conflict, '写回操作尚未派发');
      if (terminal(operation.state)) {
        if (terminal(receipt.state) && operation.receipt_json &&
          semanticReceipt(ExecutionReceipt.parse(JSON.parse(operation.receipt_json))) !== semanticReceipt(receipt)) {
          this.db.run("UPDATE memory_proposals SET reason_code='operation_conflict',version=version+1,updated_at=? " +
            "WHERE id=? AND COALESCE(reason_code,'')<>'operation_conflict'", this.now(), row.id);
          return this.present(this.proposal(row.id));
        }
        return this.present(row);
      }

      if (receipt.state === 'succeeded' && !this.success(row, command, receipt.result)) {
        this.saveReceipt(operationId, { state: 'unknown', operationId, traceId: receipt.traceId, updatedAt: receipt.updatedAt });
        return this.present(this.setState(row.id, 'reconciliation_needed', 'receipt_mismatch'));
      }
      if (receipt.state === 'accepted' && operation.receipt_json &&
          ['running', 'unknown'].includes(ExecutionReceipt.parse(JSON.parse(operation.receipt_json)).state)) return this.present(row);
      this.saveReceipt(operationId, receipt);
      if (receipt.state === 'failed') {
        return this.present(this.setState(row.id, REVIEW_REQUIRED.has(receipt.reasonCode) ? 'needs_review' : 'reconciliation_needed', receipt.reasonCode));
      }
      if (receipt.state === 'unknown') return this.present(this.setState(row.id, 'reconciliation_needed', 'external_unknown'));
      return this.present(this.proposal(row.id));
    });
  }

  private success(row: ProposalRow, command: MemoryCommand, result: unknown): boolean {
    if (command.kind === 'prepare_memory') {
      const tested = ExecutionResults.prepare_memory.safeParse(result);
      if (!tested.success || tested.data.baseSha !== row.base_sha) return false;
      const preview = tested.data;
      const problem = this.currentProblem(row, command.traceId);
      this.db.run(`
        UPDATE memory_proposals SET commit_sha=?,patch_digest=?,preview_ref=? WHERE id=?`,
      preview.commitSha, preview.patchDigest, preview.previewRef, row.id);
      this.setState(row.id, problem ? 'needs_review' : 'awaiting_review', problem ?? null);
      return true;
    }
    const tested = ExecutionResults.publish_memory.safeParse(result);
    if (!tested.success || tested.data.commitSha !== row.commit_sha ||
        tested.data.provider !== row.provider || tested.data.repositoryId !== row.repository_id) return false;
    this.db.run('UPDATE memory_proposals SET external_ref=? WHERE id=?', tested.data.externalRef, row.id);
    this.setState(row.id, 'published', null);
    return true;
  }

  private saveReceipt(id: string, receipt: ExecutionReceipt): void {
    this.db.run('UPDATE p1_memory_proposal_operations SET state=?,receipt_json=? WHERE operation_id=?',
      receipt.state, JSON.stringify(receipt), id);
  }

  private storedCommand(operation: OperationRow, row: ProposalRow): MemoryCommand {
    const command = ExecutionCommand.parse(JSON.parse(operation.command_json));
    if ((command.kind !== 'prepare_memory' && command.kind !== 'publish_memory') || requestHash(command) !== operation.request_hash ||
        command.operationId !== operation.operation_id || command.projectId !== row.project_id || command.taskId !== row.source_task_id ||
        command.deliveryVersion !== row.delivery_version || command.actor.kind !== 'user' ||
        (command.kind === 'prepare_memory' && (operation.operation_id !== row.prepare_operation_id || command.actor.subjectId !== row.requested_by)) ||
        (command.kind === 'publish_memory' && command.actor.subjectId !== row.approved_by) ||
        command.payload.proposalId !== row.id || command.payload.proposalVersion !== row.proposal_version || command.payload.memoryId !== row.memory_id ||
        command.payload.memoryRevision !== row.memory_revision || command.payload.baseSha !== row.base_sha ||
        (command.kind === 'publish_memory' && (command.payload.commitSha !== row.commit_sha || command.payload.patchDigest !== row.patch_digest ||
         command.payload.approvalId !== row.approval_id || operation.operation_id !== row.publish_operation_id))) {
      throw new RdError(ErrorCodes.conflict, '写回操作的冻结摘要不一致');
    }
    return command;
  }

  private currentProblem(row: ProposalRow, traceId: string, approval?: CallerContext): string | undefined {
    const memory = this.db.get<{ revision: number; state: string; purge_pending: number; origin_project_id: string | null;
      scope: string; scope_ref: string | null }>('SELECT revision,state,purge_pending,origin_project_id,scope,scope_ref FROM memories WHERE id=?', row.memory_id);
    if (!memory || memory.state !== 'active' || memory.purge_pending || memory.revision !== row.memory_revision ||
        memory.origin_project_id !== row.project_id || memory.scope !== 'project' || memory.scope_ref !== row.project_id) return 'memory_changed';
    const target = this.options.currentTarget(row.project_id);
    if (!target || target.repositoryId !== row.repository_id || target.provider !== row.provider) return 'binding_changed';
    if (target.baseSha !== row.base_sha) return 'baseline_changed';
    const requester = { kind: 'user' as const, subjectId: row.requested_by, issuer: row.requested_issuer, traceId };
    try {
      this.access.require(requester, 'propose_memory', { kind: 'memory', projectId: row.project_id, resourceId: row.memory_id });
      const approver = approval ?? (row.approved_by && row.approved_issuer
        ? { kind: 'user' as const, subjectId: row.approved_by, issuer: row.approved_issuer, traceId } : null);
      if (approver) projectRole(this.access, approver, row.project_id, ['owner', 'approver']);
      if ((row.publish_operation_id && (!approver || !row.approval_id)) || approver?.subjectId === requester.subjectId) return 'approval_invalid';
    } catch {
      return 'authorization_revoked';
    }
    return undefined;
  }

  private setState(id: string, state: ProposalState, reason: string | null): ProposalRow {
    const changed = this.db.run(`
      UPDATE memory_proposals SET state=?,reason_code=?,version=version+1,updated_at=?
      WHERE id=? AND (state<>? OR reason_code IS NOT ?)`, state, reason, this.now(), id, state, reason);
    const row = this.proposal(id);
    if (changed.changes) this.activity(row, 'proposal.' + state);
    return row;
  }

  private activity(row: ProposalRow, kind: string): void {
    const task = this.db.get<{ employee_id: string }>('SELECT employee_id FROM tasks WHERE id=? AND project_id=?', row.source_task_id, row.project_id);
    recordGrowthActivity(this.db, { projectId: row.project_id, employeeId: task?.employee_id ?? null,
      memoryId: row.memory_id, revision: row.memory_revision, taskId: row.source_task_id, kind, at: this.now() });
  }

  private audit(row: ProposalRow, caller: CallerContext, action: string): void {
    recordP1Audit(this.db, caller, { projectId: row.project_id, taskId: row.source_task_id, action,
      targetId: row.id, targetType: 'memory_proposal', version: row.version, summary: '处理项目经验写回提案' }, this.now());
  }
}
