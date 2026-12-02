import { ErrorCodes, RdError, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { ProjectAccess } from './ports';
import { recordP1Audit } from './project-access';

export interface FalsePassTarget { taskId: string; deliveryVersion: number }
export interface FalsePassChange extends FalsePassTarget { expectedVersion: number; reason: string }
export interface FalsePassMark extends FalsePassChange { evidence: string }
export interface FalsePassState {
  active: boolean;
  version: number;
  actor: { kind: 'user'; subjectId: string };
  at: string;
}
export interface FalsePassHistory extends FalsePassState { reason: string; evidence: string | null }

type StateRow = {
  active: number;
  version: number;
  subjectId: string;
  at: string;
};

const MAX_REASON_LENGTH = 2000;
const MAX_EVIDENCE_LENGTH = 2000;

/** A-side v12 fragment. The batch owner records the schema version after both fragments run. */
export function migrateP1FalsePass(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p1_false_pass_marks (
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER NOT NULL CHECK (delivery_version > 0),
      acceptance_review_id TEXT NOT NULL REFERENCES reviews(id),
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      version INTEGER NOT NULL CHECK (version > 0),
      PRIMARY KEY (task_id, delivery_version)
    );
    CREATE INDEX IF NOT EXISTS p1_false_pass_by_project ON p1_false_pass_marks(project_id, active, acceptance_review_id);
    CREATE TABLE IF NOT EXISTS p1_false_pass_history (
      task_id TEXT NOT NULL,
      delivery_version INTEGER NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      actor_issuer TEXT NOT NULL,
      actor_subject_id TEXT NOT NULL REFERENCES auth_users(id),
      at TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence TEXT,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      PRIMARY KEY (task_id, delivery_version, version),
      UNIQUE (task_id, delivery_version, actor_issuer, actor_subject_id, active, idempotency_key),
      FOREIGN KEY (task_id, delivery_version) REFERENCES p1_false_pass_marks(task_id, delivery_version)
    );
  `);
}

function state(row: StateRow): FalsePassState {
  return { active: row.active === 1, version: row.version, actor: { kind: 'user', subjectId: row.subjectId }, at: row.at };
}

export class P1FalsePass {
  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly now = () => new Date().toISOString()) {}

  mark(caller: CallerContext, input: FalsePassMark, key: string | undefined): FalsePassState {
    return this.change(caller, input, key, { active: 1, evidence: input.evidence });
  }

  revoke(caller: CallerContext, input: FalsePassChange, key: string | undefined): FalsePassState {
    return this.change(caller, input, key, { active: 0, evidence: null });
  }

  history(caller: CallerContext, input: FalsePassTarget): FalsePassHistory[] {
    const target = this.target(caller, input, 'read');
    return this.db.all<StateRow & { reason: string; evidence: string | null }>(`SELECT active, version, actor_subject_id AS subjectId, at, reason, evidence
      FROM p1_false_pass_history WHERE task_id = ? AND delivery_version = ? ORDER BY version DESC`, target.taskId, target.deliveryVersion)
      .map((row) => ({ ...state(row), reason: row.reason, evidence: row.evidence }));
  }

  private target(caller: CallerContext, input: FalsePassTarget, action: 'read' | 'decide_delivery') {
    if (!Number.isSafeInteger(input.deliveryVersion) || input.deliveryVersion < 1) throw new RdError(ErrorCodes.validation, '交付版本无效');
    const found = this.db.get<{ taskId: string; projectId: string }>(`SELECT id AS taskId, project_id AS projectId
      FROM tasks WHERE id = ? OR public_number = ? ORDER BY id = ? DESC LIMIT 1`, input.taskId, input.taskId, input.taskId);
    if (!found) throw new RdError(ErrorCodes.not_found, '对象不存在或不可见');
    const target = { ...found, deliveryVersion: input.deliveryVersion };
    this.access.require(caller, action, { kind: 'delivery', ...target });
    return target;
  }

  private change(caller: CallerContext, input: FalsePassChange, key: string | undefined, change: { active: 0 | 1; evidence: string | null }): FalsePassState {
    return this.db.tx(() => {
      const { taskId, projectId, deliveryVersion } = this.target(caller, input, 'decide_delivery');
      if (caller.kind !== 'user') throw new RdError(ErrorCodes.forbidden, '需要已登录用户');
      if (!key?.trim() || key.length > 256 || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
        throw new RdError(ErrorCodes.validation, '幂等键或标记版本无效');
      }
      if (!input.reason.trim() || input.reason.length > MAX_REASON_LENGTH ||
        (change.active === 1 && (!change.evidence?.trim() || change.evidence.length > MAX_EVIDENCE_LENGTH))) {
        throw new RdError(ErrorCodes.validation, '原因和登记所需证据说明不能为空或超过 2000 字');
      }
      const digest = requestHash({ expectedVersion: input.expectedVersion, reason: input.reason, evidence: change.evidence });
      const previous = this.db.get<StateRow & { requestHash: string }>(`SELECT active, version, actor_subject_id AS subjectId, at, request_hash AS requestHash
        FROM p1_false_pass_history WHERE task_id = ? AND delivery_version = ? AND actor_issuer = ? AND actor_subject_id = ?
        AND active = ? AND idempotency_key = ?`, taskId, deliveryVersion, caller.issuer, caller.subjectId, change.active, key);
      if (previous) {
        if (previous.requestHash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 的请求内容不同');
        return state(previous);
      }
      const acceptance = this.db.get<{ id: string; decision: string }>(`SELECT id, decision FROM reviews
        WHERE task_id = ? AND delivery_version = ? ORDER BY rowid DESC LIMIT 1`, taskId, deliveryVersion);
      if (acceptance?.decision !== 'accept') throw new RdError(ErrorCodes.conflict, '只能登记已采纳的交付版本');
      const current = this.db.get<{ active: number; version: number }>(`SELECT active, version FROM p1_false_pass_marks
        WHERE project_id = ? AND task_id = ? AND delivery_version = ?`, projectId, taskId, deliveryVersion);
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== input.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '标记版本已更新', { currentVersion });
      if ((current?.active ?? 0) === change.active) throw new RdError(ErrorCodes.conflict, '当前标记状态与请求相同');

      const version = currentVersion + 1;
      const at = this.now();
      if (current) {
        const updated = this.db.run(`UPDATE p1_false_pass_marks SET active = ?, version = ?
          WHERE project_id = ? AND task_id = ? AND delivery_version = ? AND version = ? AND acceptance_review_id = ?`, change.active, version,
        projectId, taskId, deliveryVersion, currentVersion, acceptance.id);
        if (updated.changes !== 1) throw new RdError(ErrorCodes.version_conflict, '标记版本已更新');
      } else {
        this.db.run(`INSERT INTO p1_false_pass_marks (project_id, task_id, delivery_version, acceptance_review_id, active, version)
          VALUES (?, ?, ?, ?, ?, ?)`, projectId, taskId, deliveryVersion, acceptance.id, change.active, version);
      }
      this.db.run(`INSERT INTO p1_false_pass_history
        (task_id, delivery_version, version, active, actor_issuer, actor_subject_id, at, reason, evidence, idempotency_key, request_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, taskId, deliveryVersion, version, change.active, caller.issuer, caller.subjectId, at,
      input.reason, change.evidence, key, digest);
      recordP1Audit(this.db, caller, { projectId, taskId, targetType: 'delivery', targetId: acceptance.id, version,
        action: change.active ? 'delivery.false_pass.mark' : 'delivery.false_pass.revoke',
        summary: change.active ? '已登记交付假通过' : '已撤销交付假通过标记' }, at);
      return state({ active: change.active, version, subjectId: caller.subjectId, at });
    });
  }
}

export interface FalsePassMetricDelivery {
  projectId: string;
  taskId: string;
  rootTaskId: string;
  deliveryVersion: number;
  acceptedAt: string;
}

/** The caller supplies only projects already authorized for its metrics query. */
export function queryFalsePassMetrics(db: Db, authorizedProjectIds: readonly string[], window: { since: string; until?: string; employeeId?: string }) {
  const join = `FROM p1_false_pass_marks m JOIN tasks t ON t.id = m.task_id AND t.project_id = m.project_id
    LEFT JOIN tasks root_task ON root_task.id = t.root_task_id AND root_task.project_id = t.project_id
    JOIN reviews r ON r.id = m.acceptance_review_id AND r.task_id = m.task_id AND r.delivery_version = m.delivery_version
    WHERE m.active = 1 AND r.decision = 'accept' AND m.project_id IN (SELECT value FROM json_each(?)) AND r.decided_at BETWEEN ? AND ?
    ${window.employeeId === undefined ? '' : 'AND t.employee_id = ?'}`;
  const parameters = [JSON.stringify(authorizedProjectIds), window.since, window.until ?? '9999-12-31T23:59:59.999Z',
    ...(window.employeeId === undefined ? [] : [window.employeeId])];
  const root = 'COALESCE(root_task.id, t.id)';
  const counts = db.get<{ workItemCount: number; deliveryVersionCount: number }>(`SELECT COUNT(DISTINCT ${root}) AS workItemCount,
    COUNT(*) AS deliveryVersionCount ${join}`, ...parameters)!;
  const deliveries = db.all<FalsePassMetricDelivery>(`SELECT m.project_id AS projectId, m.task_id AS taskId, ${root} AS rootTaskId,
    m.delivery_version AS deliveryVersion, r.decided_at AS acceptedAt ${join}
    ORDER BY r.decided_at DESC, m.task_id, m.delivery_version DESC LIMIT 100`, ...parameters);
  return { ...counts, deliveries, truncated: deliveries.length < counts.deliveryVersionCount };
}
