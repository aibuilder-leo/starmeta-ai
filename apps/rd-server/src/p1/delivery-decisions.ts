import { randomUUID } from 'node:crypto';
import {
  DeliveryEventV1, ExecutionCommand, ExecutionReceipt, ExecutionResults, ErrorCodes, RdError, requestHash,
  type CallerContext,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { ExecutionPort, ProjectAccess } from './ports';
import type { P1Growth, RecurringRevision } from './growth';

export interface DeliveryDecisionBody {
  expectedVersion: number;
  decision: 'accept' | 'reject' | 'partial';
  comment?: string | undefined;
  scopeChange?: 'none' | 'expand' | undefined;
  commentIds?: string[] | undefined;
  recurringMemoryRevisionIds?: RecurringRevision[] | undefined;
}

export interface P1DecisionContext {
  caller: CallerContext;
  decisions: P1DeliveryDecisions;
  growth?: P1Growth;
}

interface DecisionTarget {
  projectId: string;
  taskId: string;
  deliveryVersion: number;
  responsibleUserId: string | null;
  evidenceId: string | null;
}

export interface P1DecisionAudit {
  projectId: string;
  taskId: string;
  action: string;
  targetType: 'delivery';
  targetId: string;
  version: number;
  summary: string;
}

type ReworkState = 'queued' | ExecutionReceipt['state'];

interface CommandRow {
  operation_id: string;
  command_json: string;
  request_hash: string;
  state: ReworkState;
  receipt_json: string | null;
  receipt_hash: string | null;
  needs_reconciliation: number;
}

interface SavedDecision<T> {
  body: T;
  operationId: string | null;
  replay: boolean;
}

interface DecisionChange<T> {
  decisionId: string;
  response: T;
}

interface P1DecisionOptions {
  audit: (db: Db, caller: CallerContext, input: P1DecisionAudit, at: string) => void;
  executionPort?: ExecutionPort;
  applyResult?: (command: ExecutionCommand, receipt: ExecutionReceipt) => void;
  linkComments?: (target: { projectId: string; taskId: string; deliveryVersion: number }, decisionId: string, commentIds: string[]) => void;
  now?: () => string;
}

export function migrateP1DeliveryDecisions(db: Db): void {
  db.exec(SCHEMA);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS p1_delivery_decision_requests (
  actor_kind TEXT NOT NULL,
  actor_issuer TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  delivery_version INTEGER NOT NULL CHECK (delivery_version > 0),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  decision_id TEXT NOT NULL UNIQUE REFERENCES reviews(id),
  response_json TEXT NOT NULL,
  PRIMARY KEY (actor_kind, actor_issuer, actor_subject, project_id, task_id, delivery_version, idempotency_key),
  UNIQUE (task_id, delivery_version)
);

CREATE TABLE IF NOT EXISTS p1_domain_events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  envelope_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS p1_rework_commands (
  operation_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE REFERENCES reviews(id),
  command_json TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'accepted', 'running', 'succeeded', 'failed', 'unknown')),
  receipt_json TEXT,
  receipt_hash TEXT,
  needs_reconciliation INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS p1_rework_pending ON p1_rework_commands(state, updated_at, operation_id);
`;

export class P1DeliveryDecisions {
  private readonly inFlight = new Set<string>();
  private readonly now: () => string;

  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly options: P1DecisionOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  commit<T>(db: Db, caller: CallerContext, key: string | undefined, body: DeliveryDecisionBody,
    resolve: () => DecisionTarget, change: (target: DecisionTarget, at: string) => DecisionChange<T>): SavedDecision<T> {
    if (db !== this.db) throw new RdError(ErrorCodes.conflict, '成果决定需要共用控制面事务');
    return this.db.tx(() => {
      const target = resolve();
      this.access.require(caller, 'decide_delivery', {
        kind: 'delivery', projectId: target.projectId, taskId: target.taskId, deliveryVersion: target.deliveryVersion, resourceId: target.evidenceId ?? undefined,
      });
      if (caller.kind !== 'user') throw new RdError(ErrorCodes.forbidden, '成果决定需要已登录用户');
      if (!key?.trim()) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
      const reason = body.comment ?? '';
      const commentIds = body.commentIds ?? [];
      const fingerprint = requestHash({
        expectedVersion: body.expectedVersion, decision: body.decision, comment: reason, scopeChange: body.scopeChange ?? 'none',
        commentIds, ...(body.recurringMemoryRevisionIds?.length ? { recurringMemoryRevisionIds: body.recurringMemoryRevisionIds } : {}),
      });
      const identity = [caller.kind, caller.issuer, caller.subjectId, target.projectId, target.taskId, target.deliveryVersion, key] as const;
      const previous = this.db.get<{ request_hash: string; response_json: string; operation_id: string | null }>(`
        SELECT d.request_hash, d.response_json, c.operation_id FROM p1_delivery_decision_requests d
        LEFT JOIN p1_rework_commands c ON c.decision_id = d.decision_id
        WHERE d.actor_kind = ? AND d.actor_issuer = ? AND d.actor_subject = ? AND d.project_id = ?
          AND d.task_id = ? AND d.delivery_version = ? AND d.idempotency_key = ?`, ...identity);
      if (previous) {
        if (previous.request_hash !== fingerprint) throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 的请求内容不同');
        return { body: JSON.parse(previous.response_json) as T, operationId: previous.operation_id, replay: true };
      }
      if (body.decision === 'reject' && (!reason.trim() || reason.length > 2000)) {
        throw new RdError(ErrorCodes.validation, '请输入不超过 2000 字的退回原因');
      }
      if (commentIds.length && (body.decision !== 'reject' || !this.options.linkComments || new Set(commentIds).size !== commentIds.length)) {
        throw new RdError(ErrorCodes.validation, '该决定不能关联所选批注');
      }
      const at = this.now();
      const { decisionId, response } = change(target, at);
      if (commentIds.length) this.options.linkComments!(target, decisionId, commentIds);
      this.db.run(`INSERT INTO p1_delivery_decision_requests
        (actor_kind, actor_issuer, actor_subject, project_id, task_id, delivery_version, idempotency_key, request_hash, decision_id, response_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...identity, fingerprint, decisionId, JSON.stringify(response));

      const actor = { kind: caller.kind, subjectId: caller.subjectId };
      if (body.decision !== 'partial') {
        const event = DeliveryEventV1.parse({
          schemaVersion: 1, eventId: randomUUID(), kind: body.decision === 'accept' ? 'delivery.accepted' : 'delivery.rejected',
          projectId: target.projectId, taskId: target.taskId, deliveryVersion: target.deliveryVersion,
          responsibleUserId: target.responsibleUserId, actor, traceId: caller.traceId, occurredAt: at, payload: { decisionId },
        });
        this.db.run(`INSERT INTO p1_domain_events (event_id, project_id, task_id, kind, envelope_json) VALUES (?, ?, ?, ?, ?)`,
          event.eventId, event.projectId, event.taskId, event.kind, JSON.stringify(event));
      }
      this.options.audit(this.db, caller, {
        projectId: target.projectId, taskId: target.taskId, version: target.deliveryVersion, targetType: 'delivery', targetId: target.evidenceId ?? decisionId,
        action: `task.${body.decision}`, summary: { accept: '验收通过', reject: '退回返工', partial: '部分完成' }[body.decision],
      }, at);

      if (body.decision !== 'reject') return { body: response, operationId: null, replay: false };
      const command = ExecutionCommand.parse({
        operationId: randomUUID(), kind: 'rework', projectId: target.projectId, taskId: target.taskId,
        deliveryVersion: target.deliveryVersion, actor, traceId: caller.traceId, payload: { decisionId, reason, commentIds },
      });
      this.db.run(`INSERT INTO p1_rework_commands
        (operation_id, decision_id, command_json, request_hash, state, updated_at) VALUES (?, ?, ?, ?, 'queued', ?)`,
      command.operationId, decisionId, JSON.stringify(command), requestHash(command), at);
      return { body: response, operationId: command.operationId, replay: false };
    });
  }

  /** Read only after verifying the current caller can read this task. */
  forTask(taskId: string) {
    return this.db.all<{
      id: string; deliveryVersion: number; decision: DeliveryDecisionBody['decision']; comment: string;
      decidedBy: string; decidedAt: string; operationId: string | null; reworkState: ReworkState | null; needsReconciliation: number;
    }>(`SELECT r.id, r.delivery_version AS deliveryVersion, r.decision, r.comment, r.decided_by AS decidedBy,
        r.decided_at AS decidedAt, c.operation_id AS operationId, c.state AS reworkState, COALESCE(c.needs_reconciliation, 0) AS needsReconciliation
      FROM p1_delivery_decision_requests d JOIN reviews r ON r.id = d.decision_id
      LEFT JOIN p1_rework_commands c ON c.decision_id = d.decision_id
      WHERE d.task_id = ? ORDER BY r.delivery_version, r.id`, taskId);
  }

  async dispatchAfterCommit(operationId: string): Promise<void> {
    const port = this.options.executionPort;
    if (!port || this.inFlight.has(operationId)) return;
    this.inFlight.add(operationId);
    try {
      const command = this.db.tx(() => {
        const row = this.command(operationId);
        if (!row || row.state !== 'queued') return;
        const parsed = this.parseCommand(row);
        const caller = this.db.get<CallerContext>(`
          SELECT d.actor_kind AS kind, d.actor_subject AS subjectId, d.actor_issuer AS issuer, ? AS traceId
          FROM p1_delivery_decision_requests d JOIN p1_rework_commands c ON c.decision_id = d.decision_id
          WHERE c.operation_id = ?`, parsed.traceId, operationId);
        if (!caller) throw new RdError(ErrorCodes.conflict, '返工指令没有对应决定');
        try {
          this.access.require(caller, 'decide_delivery', {
            kind: 'delivery', projectId: parsed.projectId, taskId: parsed.taskId, deliveryVersion: parsed.deliveryVersion,
          });
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || (error.code !== 'forbidden' && error.code !== 'not_found')) throw error;
          const denied: ExecutionReceipt = { operationId, traceId: parsed.traceId, updatedAt: this.now(),
            state: 'failed', reasonCode: 'authorization_revoked' };
          this.setReceipt(denied);
          return;
        }
        // A crash after this commit leaves an uncertain operation, so recover by reconciliation first.
        this.db.run("UPDATE p1_rework_commands SET state = 'unknown', updated_at = ? WHERE operation_id = ?", this.now(), operationId);
        return parsed;
      });
      if (command) this.applyExecutionResult(operationId, await port.dispatch(command));
    } catch {
      // The durable operation remains available to reconciliation after an ambiguous response.
    } finally { this.inFlight.delete(operationId); }
  }

  integrationReady(): boolean {
    return this.options.executionPort !== undefined && this.options.applyResult !== undefined;
  }

  async drain(limit = 100): Promise<void> {
    const port = this.options.executionPort;
    if (!port) return;
    const pending = this.db.all<{ operation_id: string; state: ReworkState }>(`SELECT operation_id, state FROM p1_rework_commands
      WHERE state IN ('queued', 'unknown', 'accepted', 'running') OR needs_reconciliation = 1 ORDER BY updated_at, operation_id LIMIT ?`, limit);
    for (const { operation_id: id, state } of pending) {
      if (state === 'queued') {
        await this.dispatchAfterCommit(id);
      } else if (!this.inFlight.has(id)) {
        this.inFlight.add(id);
        try { this.applyExecutionResult(id, await port.reconcile(id), true); }
        catch { /* Keep the pending operation for a later reconciliation. */ }
        finally { this.inFlight.delete(id); }
      }
    }
  }

  applyExecutionResult(operationId: string, result: ExecutionReceipt, reconciled = false): ExecutionReceipt {
    const receipt = ExecutionReceipt.parse(result);
    if (receipt.operationId !== operationId) throw new RdError(ErrorCodes.validation, '执行回执操作号不匹配');
    return this.db.tx(() => {
      const row = this.command(operationId);
      if (!row) throw new RdError(ErrorCodes.not_found, '执行操作不存在');
      const previous = row.receipt_json ? ExecutionReceipt.parse(JSON.parse(row.receipt_json)) : null;
      const digest = requestHash({ ...receipt, traceId: null, updatedAt: null });
      if (previous && row.receipt_hash === digest) {
        if (reconciled) this.db.run('UPDATE p1_rework_commands SET needs_reconciliation = 0, updated_at = ? WHERE operation_id = ?', this.now(), operationId);
        return previous;
      }
      if (previous && (previous.state === 'succeeded' || previous.state === 'failed')) {
        if (receipt.state === 'succeeded' || receipt.state === 'failed') {
          this.db.run('UPDATE p1_rework_commands SET needs_reconciliation = 1, updated_at = ? WHERE operation_id = ?', this.now(), operationId);
        }
        return previous;
      }
      if (previous && ((previous.state === 'running' && receipt.state === 'accepted') ||
        ((previous.state === 'running' || previous.state === 'accepted') && receipt.state === 'unknown'))) return previous;
      const command = this.parseCommand(row);
      if (receipt.state === 'succeeded') {
        const result = ExecutionResults.rework.safeParse(receipt.result);
        if (!result.success || result.data.decisionId !== command.payload.decisionId ||
          (result.data.deliveryVersion !== undefined && result.data.deliveryVersion !== command.deliveryVersion + 1)) {
          throw new RdError(ErrorCodes.validation, '返工回执不匹配原决定或后继交付版本');
        }
        this.options.applyResult?.(command, receipt);
      }
      this.setReceipt(receipt, digest);
      return receipt;
    });
  }

  private setReceipt(receipt: ExecutionReceipt, digest = requestHash({ ...receipt, traceId: null, updatedAt: null })): void {
    this.db.run(`UPDATE p1_rework_commands SET state = ?, receipt_json = ?, receipt_hash = ?, updated_at = ?
      WHERE operation_id = ?`, receipt.state, JSON.stringify(receipt), digest, this.now(), receipt.operationId);
  }

  private command(operationId: string): CommandRow | undefined {
    return this.db.get<CommandRow>('SELECT * FROM p1_rework_commands WHERE operation_id = ?', operationId);
  }

  private parseCommand(row: CommandRow): Extract<ExecutionCommand, { kind: 'rework' }> {
    const command = ExecutionCommand.parse(JSON.parse(row.command_json));
    if (command.kind !== 'rework' || command.operationId !== row.operation_id || requestHash(command) !== row.request_hash) {
      throw new RdError(ErrorCodes.conflict, '待执行指令内容不一致');
    }
    return command;
  }
}
