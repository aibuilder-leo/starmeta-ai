import {
  ErrorCodes, GateAction, GateDecisionBody, RdError, gateActionDigest, requestHash, transitionGate,
  type CallerContext, type GateState,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { ProjectAccessError, recordP1Audit, type SqliteProjectAccess } from './project-access';

export interface P1GateTransitionInput {
  caller: CallerContext;
  projectId: string;
  taskId: string;
  gateId: string;
  planId: string;
  planHash: string;
  epoch: number;
  action: GateAction;
  actionDigest: string;
  request: GateDecisionBody;
  state: GateState;
  decidedAt: string;
}

/** Updates the workflow and durable outbox using this Db before returning the new task version. */
export type P1GateTransition = (db: Db, input: Readonly<P1GateTransitionInput>) => number;

export interface P1GateDecisionsOptions {
  apply: P1GateTransition;
  resume?: (gateId?: string) => Promise<void>;
  now?: () => string;
}

interface GateTarget {
  gate_state: GateState;
  gate_epoch: number;
  gate_plan_hash: string;
  action_digest: string;
  action_json: string;
  decision_note: string | null;
  decided_by: string | null;
  decided_via: string | null;
  decided_at: string | null;
  task_state: string;
  task_wait_reason: string | null;
  task_version: number;
  lease_epoch: number;
  plan_id: string | null;
  plan_hash: string | null;
  plan_status: string | null;
}

export interface P1GateDecisionReceipt {
  taskId: string;
  gateId: string;
  state: GateState;
  decidedBy: string;
  decidedAt: string;
  version: number;
}

interface SavedDecision {
  request_hash: string;
  gate_epoch: number;
  gate_plan_hash: string;
  action_digest: string;
  response_json: string;
}

export function migrateP1GateDecisions(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p1_gate_decision_requests (
      issuer TEXT NOT NULL, actor_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id), gate_id TEXT NOT NULL REFERENCES gates(id),
      request_key TEXT NOT NULL, request_hash TEXT NOT NULL, gate_epoch INTEGER NOT NULL,
      gate_plan_hash TEXT NOT NULL, action_digest TEXT NOT NULL, response_json TEXT NOT NULL,
      PRIMARY KEY(issuer, actor_id, project_id, task_id, gate_id, request_key),
      UNIQUE(gate_id)
    );
    CREATE TRIGGER IF NOT EXISTS p1_gate_check_initiator BEFORE INSERT ON gates
    WHEN NEW.initiator_user_id IS NOT NULL
      AND NEW.initiator_user_id IS NOT (SELECT initiator_user_id FROM tasks WHERE id=NEW.session_id)
    BEGIN SELECT RAISE(ABORT, 'p1_gate_initiator_mismatch'); END;
    CREATE TRIGGER IF NOT EXISTS p1_gate_freeze_initiator AFTER INSERT ON gates
    WHEN NEW.initiator_user_id IS NULL
      AND EXISTS(SELECT 1 FROM tasks WHERE id=NEW.session_id AND initiator_user_id IS NOT NULL)
    BEGIN
      UPDATE gates SET initiator_user_id=(SELECT initiator_user_id FROM tasks WHERE id=NEW.session_id) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS p1_gate_preserve_initiator BEFORE UPDATE OF initiator_user_id ON gates
    WHEN OLD.initiator_user_id IS NOT NULL AND NEW.initiator_user_id IS NOT OLD.initiator_user_id
    BEGIN SELECT RAISE(ABORT, 'p1_gate_initiator_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS p1_task_preserve_initiator BEFORE UPDATE OF initiator_user_id ON tasks
    WHEN OLD.initiator_user_id IS NOT NULL AND NEW.initiator_user_id IS NOT OLD.initiator_user_id
    BEGIN SELECT RAISE(ABORT, 'p1_task_initiator_immutable'); END;
  `);
}

function parseAction(target: GateTarget): GateAction {
  let action: GateAction;
  try { action = GateAction.parse(JSON.parse(target.action_json) as unknown); }
  catch { throw new RdError(ErrorCodes.conflict, '闸门动作证据无效'); }
  if (gateActionDigest(action) !== target.action_digest) throw new RdError(ErrorCodes.conflict, '闸门动作摘要不一致');
  return action;
}

export class P1GateDecisions {
  private readonly apply: P1GateTransition;
  private readonly now: () => string;

  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly options: P1GateDecisionsOptions) {
    if (typeof options.apply !== 'function') throw new Error('p1_gate_transition_required');
    this.apply = options.apply;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async drain(gateId?: string): Promise<void> {
    await this.options.resume?.(gateId);
  }

  decide(caller: CallerContext, taskRef: string, gateId: string, input: GateDecisionBody, key: string | undefined): P1GateDecisionReceipt {
    return this.db.tx(() => {
      if (caller.kind !== 'user') throw new ProjectAccessError('forbidden');
      const task = this.access.task(taskRef);
      const projectId = task.project_id;
      const taskId = task.id;
      this.access.require(caller, 'approve_gate', { projectId, kind: 'gate', taskId, resourceId: gateId });
      this.access.assertTaskRelationships(taskId, projectId);

      if (!key || key.length > 180 || !/^\S+$/.test(key)) throw new RdError(ErrorCodes.validation, '需要有效的 Idempotency-Key');
      const request = GateDecisionBody.parse(input);
      const target = this.target(taskId, projectId, gateId);
      const action = parseAction(target);
      const fingerprint = requestHash(request);
      const receiptKey = [caller.issuer, caller.subjectId, projectId, taskId, gateId, key] as const;
      const saved = this.db.get<SavedDecision>(`SELECT request_hash,gate_epoch,gate_plan_hash,action_digest,response_json
        FROM p1_gate_decision_requests WHERE issuer=? AND actor_id=? AND project_id=? AND task_id=? AND gate_id=? AND request_key=?`, ...receiptKey);
      if (saved) {
        if (saved.request_hash !== fingerprint) throw new ProjectAccessError('idempotency_conflict');
        if (saved.gate_epoch !== target.gate_epoch || saved.gate_plan_hash !== target.gate_plan_hash ||
          saved.action_digest !== target.action_digest) throw new ProjectAccessError('version_conflict', target.task_version);
        return JSON.parse(saved.response_json) as P1GateDecisionReceipt;
      }

      if (target.task_version !== request.expectedVersion || target.task_state !== 'waiting' || target.task_wait_reason !== 'gate' ||
        target.gate_state !== 'pending' || target.gate_epoch !== target.lease_epoch || !target.plan_id ||
        target.plan_status !== 'published' || target.plan_hash !== target.gate_plan_hash) {
        throw new ProjectAccessError('version_conflict', target.task_version);
      }
      const state = transitionGate(target.gate_state, request.decision);
      const decidedAt = this.now();
      const changed = this.db.run(`UPDATE gates SET state=?,decision_note=?,decided_by=?,decided_via='web',decided_at=?
        WHERE id=? AND session_id=? AND state='pending' AND epoch=? AND plan_hash=? AND action_digest=?`,
      state, request.note ?? null, caller.subjectId, decidedAt, gateId, taskId, target.gate_epoch, target.gate_plan_hash, target.action_digest);
      if (changed.changes !== 1) throw new ProjectAccessError('version_conflict', target.task_version);
      const version: unknown = this.apply(this.db, {
        caller, projectId, taskId, gateId, action, actionDigest: target.action_digest,
        planId: target.plan_id, planHash: target.gate_plan_hash, epoch: target.gate_epoch, request, state, decidedAt,
      });
      if (version instanceof Promise) void version.catch(() => undefined);

      const current = this.target(taskId, projectId, gateId);
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= target.task_version ||
        current.task_version !== version || current.gate_state !== state || current.gate_epoch !== target.gate_epoch ||
        current.gate_plan_hash !== target.gate_plan_hash || current.action_digest !== target.action_digest ||
        current.action_json !== target.action_json || current.decided_by !== caller.subjectId ||
        current.decided_via !== 'web' || current.decided_at !== decidedAt || current.decision_note !== (request.note ?? null)) {
        throw new RdError(ErrorCodes.conflict, '闸门决定需要同一事务中的有效工作项迁移');
      }
      const response = { taskId, gateId, state, decidedBy: caller.subjectId, decidedAt, version };
      recordP1Audit(this.db, caller, {
        projectId, taskId, action: 'gate.decide', targetType: 'gate', targetId: gateId,
        version, summary: request.decision === 'reject' ? '已拒绝闸门' : '已批准闸门',
      }, decidedAt);
      this.db.run(`INSERT INTO p1_gate_decision_requests(issuer,actor_id,project_id,task_id,gate_id,request_key,request_hash,
        gate_epoch,gate_plan_hash,action_digest,response_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ...receiptKey, fingerprint, target.gate_epoch, target.gate_plan_hash, target.action_digest, JSON.stringify(response));
      return response;
    });
  }

  private target(taskId: string, projectId: string, gateId: string): GateTarget {
    const target = this.db.get<GateTarget>(`SELECT g.state AS gate_state, g.epoch AS gate_epoch, g.plan_hash AS gate_plan_hash,
      g.action_digest, g.action_json, g.decision_note, g.decided_by, g.decided_via, g.decided_at,
      t.state AS task_state, t.wait_reason AS task_wait_reason, t.version AS task_version, t.lease_epoch,
      p.id AS plan_id, p.plan_hash, p.status AS plan_status FROM gates g JOIN tasks t ON t.id=g.session_id
      LEFT JOIN plan_versions p ON p.id=t.plan_version_id AND p.task_id=t.id
      WHERE t.id=? AND t.project_id=? AND g.id=?`, taskId, projectId, gateId);
    if (!target) throw new ProjectAccessError('not_found');
    return target;
  }
}
