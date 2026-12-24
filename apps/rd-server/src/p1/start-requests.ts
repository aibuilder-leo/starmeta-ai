import { randomUUID } from 'node:crypto';
import { ExecutionCommand, ExecutionReceipt, ExecutionResults, requestHash, type CallerContext, type CreateSessionBody } from '@starmeta-ai/contracts/rd';
import { intakeTaskAllowed, recoveredTaskId } from '../intake/claims';
import type { CardSource } from '../chat/task-start';
import type { Db } from '../db';
import type { ExecutionPort } from './ports';
import type { P1Growth } from './growth';
import { ProjectAccessError, recordP1Audit, type SqliteProjectAccess } from './project-access';

type StartCommand = Extract<ExecutionCommand, { kind: 'start' }>;
export type WorkRequest = CreateSessionBody & { projectId: string; commandReview?: true; githubComment?: { url: string; eventKey: string }; cardSource?: CardSource };
type StartView = { task: { id: string; publicNumber: string }; operationId: string };
type Operation = { operation_id: string; command_json: string; command_digest: string; actor_issuer: string;
  state: 'queued' | ExecutionReceipt['state']; receipt_json: string | null; receipt_digest: string | null };

interface P1StartOptions {
  /** Persists one queued V3 task and its immutable execution spec inside the supplied transaction. */
  prepareTask(body: WorkRequest, caller: CallerContext): Promise<(db: Db) => { taskId: string; executionSpecId: string }>;
  /** Applies a validated receipt to that same task in the supplied transaction. */
  applyResult(db: Db, command: StartCommand, result: ExecutionReceipt): void;
  port: ExecutionPort;
  growth?: P1Growth;
  now?: () => string;
}

export function migrateP1StartRequests(db: Db): void {
  db.exec(`CREATE TABLE p1_start_operations (
    operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), actor_issuer TEXT NOT NULL, actor_id TEXT NOT NULL,
    request_id TEXT NOT NULL, request_key TEXT NOT NULL, request_digest TEXT NOT NULL,
    command_json TEXT NOT NULL, command_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','accepted','running','succeeded','failed','unknown')),
    receipt_json TEXT, receipt_digest TEXT, updated_at TEXT NOT NULL,
    UNIQUE(project_id,actor_issuer,actor_id,request_id), UNIQUE(project_id,actor_issuer,actor_id,request_key));
    CREATE INDEX p1_start_pending ON p1_start_operations(state,updated_at,operation_id);`);
}

export class P1StartRequests {
  private readonly inFlight = new Set<string>();
  private readonly now: () => string;

  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly options: P1StartOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  // The principal is the recorded owner of this grant. No login, bearer or web session is minted.
  // bindIntake consumes the specific revision inside the same transaction as the start command.
  startDelegated(body: WorkRequest, recheck: () => void): Promise<StartView> {
    const source = body.cardSource;
    const ref = source?.intakeRef;
    if (!source || !ref?.delegated || source.startedBy.kind !== 'user' ||
        (ref.repairPaths ? source.stage !== 'build' || Boolean(source.diffOnly) === Boolean(ref.repairTarget) || body.workKind !== 'code'
          : source.stage !== 'analysis' || body.workKind !== 'analysis') || !this.db.get('SELECT 1 FROM intake_bindings WHERE id=? AND project_id=? AND ' +
          'owner_json=? AND version=? AND enabled=1',ref.binding,body.projectId,JSON.stringify(source.startedBy),ref.grant))
      throw new ProjectAccessError('forbidden');
    return this.start({ ...source.startedBy, traceId: randomUUID() }, body, body.requestId, recheck);
  }

  async start(caller: CallerContext, body: WorkRequest, key: string, checkSession?: () => void,
    channel?: 'im_wps'): Promise<StartView> {
    const digest = requestHash(body);
    const check = () => {
      checkSession?.();
      this.authorize(caller, body);
      const previous = this.db.all<{ operation_id: string; task_id: string; request_digest: string }>(`
        SELECT operation_id,task_id,request_digest FROM p1_start_operations
         WHERE project_id=? AND actor_issuer=? AND actor_id=? AND (request_id=? OR request_key=?)`,
      body.projectId, caller.issuer, caller.subjectId, body.requestId, key);
      const existing = previous[0];
      if (existing) {
        if (previous.length > 1 || existing.request_digest !== digest) throw new ProjectAccessError('idempotency_conflict');
        return this.view(existing.task_id, body.projectId, existing.operation_id);
      }
      if (this.killed()) throw new ProjectAccessError('forbidden');
    };
    const replay = check();
    if (replay) return replay;
    // Preparation may read the repository, employee bundle and knowledge. No execution or sandbox is started.
    const insert = await this.options.prepareTask(body, caller);
    const raced = check();
    if (raced) return raced;
    const hints = await this.options.growth?.prepareMemoryHints(body.projectId, body.goal, body.employeeId);
    return this.db.tx(() => {
      const concurrent = check();
      if (concurrent) return concurrent;
      const { taskId, executionSpecId } = insert(this.db);
      const queued = this.db.get<{ version: number; employee_id: string; base_sha: string }>(
        "SELECT version,employee_id,base_sha FROM tasks WHERE id=? AND project_id=? AND state='queued'", taskId, body.projectId);
      if (!queued || !/^[0-9a-f]{40,64}$/.test(queued.base_sha)) throw new ProjectAccessError('validation');
      this.access.require(caller, 'dispatch', { projectId: body.projectId, kind: 'employee', resourceId: queued.employee_id });
      this.access.assertTaskRelationships(taskId, body.projectId);
      // Only trusted adapters supply the channel. A task card can come from either WPS or the web.
      const changed = this.db.run(`UPDATE tasks SET channel=COALESCE(?,channel),created_by_user_id=?,responsible_user_id=?,initiator_user_id=?
        WHERE id=? AND created_by_user_id IS NULL AND initiator_user_id IS NULL AND responsible_user_id IS NULL`,
      channel ?? null, caller.subjectId, caller.subjectId, caller.subjectId, taskId);
      if (changed.changes !== 1) throw new ProjectAccessError('version_conflict', queued.version);
      this.options.growth?.freezeTaskContext(taskId, hints);
      const at = this.now();
      const command = ExecutionCommand.parse({
        operationId: randomUUID(), kind: 'start', projectId: body.projectId, taskId, deliveryVersion: null,
        actor: { kind: caller.kind, subjectId: caller.subjectId }, traceId: caller.traceId, payload: { executionSpecId },
      });
      this.db.run(`INSERT INTO p1_start_operations(operation_id,project_id,task_id,actor_issuer,actor_id,
        request_id,request_key,request_digest,command_json,command_digest,state,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)`, command.operationId, body.projectId, taskId, caller.issuer, caller.subjectId,
      body.requestId, key, digest, JSON.stringify(command), requestHash(command), at);
      recordP1Audit(this.db, caller, { projectId: body.projectId, taskId, employeeId: queued.employee_id,
        targetType: 'task', targetId: taskId, action: 'task.create', version: queued.version,
        summary: recoveredTaskId(this.db,body.cardSource) ? '员工接续迁移前的任务'
          : body.cardSource?.intakeRef?.delegated ? '员工依据项目授权自动接单' : '已派发工作项' }, at);
      return this.view(taskId, body.projectId, command.operationId);
    });
  }

  private authorize(caller: CallerContext, body: WorkRequest): void {
    if (caller.kind !== 'user') throw new ProjectAccessError('forbidden');
    this.access.require(caller, 'dispatch', { projectId: body.projectId, kind: 'project' });
    for (const employee of new Set([body.employeeId, ...(body.memberEmployeeIds ?? []), body.cardSource?.reviewEmployeeId])) {
      if (employee) this.access.require(caller, 'dispatch', { projectId: body.projectId, kind: 'employee', resourceId: employee });
    }
    if (body.sourceTaskId) {
      const task = this.access.task(body.sourceTaskId);
      this.access.require(caller, 'read', { projectId: body.projectId, kind: 'delivery', taskId: task.id, deliveryVersion: body.sourceDeliveryVersion });
      this.access.assertTaskRelationships(task.id, body.projectId);
    }
  }

  private view(taskId: string, projectId: string, operationId: string): StartView {
    const task = this.db.get<{ id: string; publicNumber: string }>('SELECT id,public_number AS publicNumber FROM tasks WHERE id=? AND project_id=?', taskId, projectId);
    if (!task) throw new ProjectAccessError('not_found');
    return { task, operationId };
  }

  private killed(): boolean {
    return this.db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key='kill_switch'")?.value_json === 'true';
  }

  async drain(limit = 30): Promise<void> {
    const candidates = this.db.all<Operation>(`SELECT * FROM p1_start_operations WHERE state IN ('queued','unknown','accepted','running')
      ORDER BY updated_at,operation_id LIMIT ?`, limit);
    for (const row of candidates) {
      const id = row.operation_id;
      if (this.inFlight.has(id)) continue;
      this.inFlight.add(id);
      try { await this.process(row); }
      catch {
        this.db.run("UPDATE p1_start_operations SET updated_at=? WHERE operation_id=? AND state IN ('queued','unknown','accepted','running')",
          this.now(), id);
      } finally { this.inFlight.delete(id); }
    }
  }

  private async process(candidate: Operation): Promise<void> {
    const claim = this.db.tx(() => {
      const row = this.operation(candidate.operation_id);
      if (!row || row.state === 'succeeded' || row.state === 'failed') return;
      const command = this.command(row);
      if (row.state === 'queued') {
        const caller: CallerContext = { kind: 'user', issuer: row.actor_issuer, subjectId: command.actor.subjectId, traceId: command.traceId };
        if (this.killed()) {
          this.saveReceipt(row, command, { operationId: command.operationId, traceId: command.traceId, updatedAt: this.now(), state: 'failed',
            reasonCode: 'global_stop' });
          return;
        }
        try {
          this.access.require(caller, 'dispatch', { projectId: command.projectId, kind: 'task', taskId: command.taskId });
          this.access.assertTaskRelationships(command.taskId, command.projectId);
          if (!intakeTaskAllowed(this.db, command.taskId)) throw new ProjectAccessError('forbidden');
        } catch (error) {
          if (!(error instanceof ProjectAccessError) || (error.code !== 'forbidden' && error.code !== 'not_found')) throw error;
          this.saveReceipt(row, command, { operationId: command.operationId, traceId: command.traceId, updatedAt: this.now(), state: 'failed',
            reasonCode: 'authorization_revoked' });
          return;
        }
        this.db.run("UPDATE p1_start_operations SET state='unknown',updated_at=? WHERE operation_id=?", this.now(), row.operation_id);
      } else {
        // Move a polled operation to the end of the scan even when its receipt is unchanged.
        this.db.run('UPDATE p1_start_operations SET updated_at=? WHERE operation_id=?', this.now(), row.operation_id);
      }
      return { command, dispatch: row.state === 'queued' };
    });
    if (!claim) return;
    const raw = await (claim.dispatch ? this.options.port.dispatch(claim.command) : this.options.port.reconcile(claim.command.operationId));
    this.applyExecutionResult(claim.command.operationId, raw);
  }

  applyExecutionResult(operationId: string, input: ExecutionReceipt): ExecutionReceipt {
    const receipt = ExecutionReceipt.parse(input);
    if (receipt.operationId !== operationId) throw new ProjectAccessError('validation');
    return this.db.tx(() => {
      const row = this.operation(operationId);
      if (!row) throw new ProjectAccessError('not_found');
      if (row.state === 'queued') throw new ProjectAccessError('version_conflict');
      return this.saveReceipt(row, this.command(row), receipt);
    });
  }

  private saveReceipt(row: Operation, command: StartCommand, receipt: ExecutionReceipt): ExecutionReceipt {
    if (receipt.traceId !== command.traceId || (receipt.state === 'succeeded' && !ExecutionResults.start.safeParse(receipt.result).success)) {
      throw new ProjectAccessError('validation');
    }
    const digest = requestHash({ ...receipt, updatedAt: null });
    const previous = row.receipt_json ? ExecutionReceipt.parse(JSON.parse(row.receipt_json)) : undefined;
    if (previous) {
      if (row.receipt_digest === digest) return previous;
      if (previous.state === 'succeeded' || previous.state === 'failed') {
        if (receipt.state === 'succeeded' || receipt.state === 'failed') throw new ProjectAccessError('version_conflict');
        return previous;
      }
      if ((previous.state === 'accepted' || previous.state === 'running') && receipt.state === 'unknown' &&
        !(receipt.reasonCode === 'attempt_outcome_unconfirmed' && this.db.get(`SELECT 1 FROM tasks t JOIN runs r ON r.task_id=t.id
          WHERE t.id=? AND r.id=? AND t.stopping=1 AND t.state='waiting' AND t.wait_reason='resource' AND r.ended_at IS NULL`,
        command.taskId, command.payload.executionSpecId))) return previous;
      if (previous.state === 'running' && receipt.state === 'accepted') return previous;
    }
    this.options.applyResult(this.db, command, receipt);
    this.db.run(`UPDATE p1_start_operations SET state=?,receipt_json=?,receipt_digest=?,updated_at=? WHERE operation_id=?`,
      receipt.state, JSON.stringify(receipt), digest, this.now(), row.operation_id);
    return receipt;
  }

  private operation(id: string): Operation | undefined {
    return this.db.get<Operation>('SELECT * FROM p1_start_operations WHERE operation_id=?', id);
  }

  private command(row: Operation): StartCommand {
    const command = ExecutionCommand.parse(JSON.parse(row.command_json));
    if (command.kind !== 'start' || command.operationId !== row.operation_id || requestHash(command) !== row.command_digest) {
      throw new ProjectAccessError('validation');
    }
    return command;
  }
}
