import { randomUUID } from 'node:crypto';
import { AnswersBody, ErrorCodes, RdError, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { ProjectAccessError, recordP1Audit, type SqliteProjectAccess } from './project-access';
import { isP1BoundRun, p1RetrySourceAuthority, p1RunAuthority } from './run-authority';
import { answerSummary, type StoredQuestion } from '../platform-questions';

export { p1RetryBinding } from './task-action-binding';
type ActionKind = 'answer' | 'retry' | 'timeout';
type Receipt = { operationId: string; taskId: string; runId: string; version: number };
type Pending = { operation_id: string; actor_id: string; issuer: string; task_id: string; run_id: string; epoch: number };

export function migrateP1TaskActions(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS p1_task_actions (
    operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('answer','retry','timeout')),
    task_id TEXT NOT NULL REFERENCES tasks(id), project_id TEXT NOT NULL REFERENCES projects(id),
    run_id TEXT NOT NULL REFERENCES runs(id), source_run_id TEXT NOT NULL REFERENCES runs(id),
    actor_id TEXT NOT NULL REFERENCES auth_users(id), issuer TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
    epoch INTEGER NOT NULL, last_attempt INTEGER NOT NULL, version INTEGER NOT NULL, base_sha TEXT, revision_id TEXT,
    source_evidence_id TEXT REFERENCES evidence(id), question_request_id TEXT REFERENCES human_requests(id),
    UNIQUE(kind,task_id,actor_id,issuer,request_key)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS p1_task_retry_run ON p1_task_actions(run_id) WHERE kind='retry';
  CREATE UNIQUE INDEX IF NOT EXISTS p1_one_question_resolution ON p1_task_actions(question_request_id) WHERE question_request_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS p1_actions_for_run ON p1_task_actions(task_id,run_id,epoch);`);
}

export class P1TaskActions {
  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly cp: ControlPlane) {}

  answer(caller: CallerContext, ref: string, body: AnswersBody, key: string): Receipt {
    const parsed = AnswersBody.safeParse(body);
    if (!parsed.success) throw new RdError(ErrorCodes.validation, '回答格式无效');
    return this.commit('answer', caller, ref, parsed.data, key);
  }

  retry(caller: CallerContext, ref: string, body: { expectedVersion: number }, key: string): Receipt {
    return this.commit('retry', caller, ref, body, key);
  }

  private responsible(taskId: string, traceId: string): CallerContext | undefined {
    const owner = this.db.get<{ issuer: string; subjectId: string }>(`SELECT u.issuer, u.id AS subjectId
      FROM tasks t JOIN auth_users u ON u.id=t.responsible_user_id WHERE t.id=?`, taskId);
    return owner && { ...owner, kind: 'user', traceId };
  }

  retryAutomatically(taskId: string, expectedVersion: number, now: Date): boolean {
    const caller = this.responsible(taskId, randomUUID());
    if (!caller || !this.hasCurrentAuthority(taskId)) return false;
    try {
      this.commit('retry', caller, taskId, { expectedVersion }, 'auto-retry:' + expectedVersion, now, true);
      return true;
    } catch (error) {
      if (error instanceof ProjectAccessError || error instanceof RdError) return false;
      throw error;
    }
  }

  canRetry(ref: string): boolean {
    return this.cp.canRetryP1(this.cp.store.mustTaskByRef(ref)) && this.hasAuthority(ref, p1RetrySourceAuthority);
  }

  hasCurrentAuthority(ref: string): boolean {
    return this.hasAuthority(ref, p1RunAuthority);
  }

  private hasAuthority(ref: string, authorize: typeof p1RunAuthority): boolean {
    const task = this.cp.store.mustTaskByRef(ref);
    const run = this.cp.store.listRuns(task.id).at(-1);
    if (!run) return false;
    try {
      authorize(this.db, task.id, run.id);
      return true;
    } catch (error) {
      if (error instanceof ProjectAccessError || (error instanceof RdError && error.code === ErrorCodes.fenced)) return false;
      throw error;
    }
  }

  isBound(ref: string): boolean {
    const task = this.cp.store.mustTaskByRef(ref);
    const latest = this.cp.store.listRuns(task.id).at(-1);
    return Boolean(latest && isP1BoundRun(this.db, task.id, latest.id));
  }

  private commit(kind: ActionKind, caller: CallerContext, ref: string, body: { expectedVersion: number; answers?: AnswersBody['answers'] },
    key: string, now = new Date(), scheduled = false): Receipt {
    if (!key?.trim()) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
    return this.db.tx(() => {
      const target = this.access.requireTaskOperator(caller, ref);
      const task = this.cp.store.mustTask(target.id);
      const hash = requestHash(body);
      const prior = this.db.get<Receipt & { hash: string }>(`SELECT operation_id AS operationId, task_id AS taskId,
        run_id AS runId, version, request_hash AS hash FROM p1_task_actions
        WHERE kind=? AND task_id=? AND issuer=? AND actor_id=? AND request_key=?`, kind, task.id, caller.issuer, caller.subjectId, key);
      if (prior) {
        if (prior.hash !== hash) throw new ProjectAccessError('idempotency_conflict');
        return { operationId: prior.operationId, taskId: prior.taskId, runId: prior.runId, version: prior.version };
      }
      if (task.version !== body.expectedVersion) throw new ProjectAccessError('version_conflict', task.version);
      const previous = this.cp.store.listRuns(task.id).at(-1);
      if (!previous) throw new RdError(ErrorCodes.conflict, '工作项缺少可核对的运行');
      if (kind === 'retry') p1RetrySourceAuthority(this.db, task.id, previous.id);
      else p1RunAuthority(this.db, task.id, previous.id);
      const operationId = randomUUID();
      const human = kind !== 'retry' ? this.cp.store.openHumanOf(task.id, 'question') : undefined;
      let runId = previous.id;
      let sourceEvidenceId: string | null = null;
      let summary = scheduled ? '自动重试暂时性执行失败' : '重试失败工作项';
      if (kind === 'retry') {
        const retry = this.cp.applyP1Retry(task, previous, operationId);
        runId = retry.runId;
        sourceEvidenceId = retry.sourceEvidenceId;
      } else {
        if (!human || (kind === 'timeout' && human.id !== key)) throw new RdError(ErrorCodes.illegal_transition, '当前没有对应的待答问题');
        const answers = body.answers ?? [];
        this.cp.applyP1Answer(task, answers, kind === 'timeout', now);
        summary = kind === 'timeout' ? '按推荐选项继续只读分析' : answerSummary(answers, '回答澄清问题');
      }
      const current = this.cp.store.mustTask(task.id);
      const lastAttempt = this.db.get<{ id: number }>('SELECT COALESCE(MAX(rowid),0) AS id FROM attempts WHERE run_id=?', runId)!.id;
      this.db.run(`INSERT INTO p1_task_actions(operation_id,kind,task_id,project_id,run_id,source_run_id,
        actor_id,issuer,request_key,request_hash,epoch,last_attempt,version,base_sha,revision_id,source_evidence_id,question_request_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, operationId, kind, task.id, task.project_id, runId, previous.id,
      caller.subjectId, caller.issuer, key, hash, current.lease_epoch, lastAttempt, current.version, task.base_sha, task.revision_id,
      sourceEvidenceId, human?.id ?? null);
      const auditCaller = kind === 'timeout' || scheduled ? { ...caller, kind: 'service' as const, subjectId: 'scheduler' } : caller;
      recordP1Audit(this.db, auditCaller, { taskId: task.id, projectId: task.project_id, action: 'task.' + kind,
        targetType: 'run', targetId: runId, version: current.version, summary }, now.toISOString());
      return { operationId, taskId: task.id, runId, version: current.version };
    });
  }

  async drain(operationId?: string): Promise<void> {
    const pending = this.db.all<Pending>(`SELECT a.* FROM p1_task_actions a JOIN tasks t ON t.id=a.task_id AND t.lease_epoch=a.epoch
      JOIN runs r ON r.id=a.run_id AND r.task_id=t.id AND r.ended_at IS NULL
      WHERE (? IS NULL OR a.operation_id=?) AND t.stopping=0 AND t.state IN ('queued','running','verifying','understanding')
        AND NOT EXISTS(SELECT 1 FROM attempts WHERE run_id=r.id AND rowid>a.last_attempt)
        AND NOT EXISTS(SELECT 1 FROM runs newer WHERE newer.task_id=t.id AND newer.seq>r.seq)
      ORDER BY a.rowid`, operationId ?? null, operationId ?? null);
    for (const action of pending) {
      const caller: CallerContext = { kind: 'user', subjectId: action.actor_id, issuer: action.issuer, traceId: action.operation_id };
      try {
        this.access.requireTaskOperator(caller, action.task_id);
        p1RunAuthority(this.db, action.task_id, action.run_id);
      } catch (error) {
        if (!(error instanceof ProjectAccessError || (error instanceof RdError && error.code === ErrorCodes.fenced))) throw error;
        await this.cp.retireP1TaskAction(action.task_id, action.run_id, action.epoch, action.operation_id);
        continue;
      }
      try {
        await this.cp.wakeP1TaskAction(action.task_id, action.run_id, action.epoch, action.operation_id);
      } catch (error) {
        if (!(error instanceof RdError)) throw error;
        const current = this.cp.store.mustTask(action.task_id);
        if (['queued','understanding','running','verifying'].includes(current.state) && current.lease_epoch === action.epoch &&
            current.queue_reason !== error.message) {
          this.cp.store.systemPatch(current.id, { queue_reason: error.message });
          this.cp.store.event({ taskId: current.id, runId: action.run_id, type: 'p1.action.deferred', payload: {
            operationId: action.operation_id, summary: '执行条件待恢复：' + error.message } });
        }
      }
    }
  }

  timeoutQuestions(now: Date, timeoutMs: number): void {
    for (const task of this.cp.store.automation.questionWaits()) {
      if (now.getTime() - Date.parse(task.human_created_at) < timeoutMs) continue;
      const caller = this.responsible(task.id, task.human_id);
      if (!caller) continue;
      try {
        this.access.requireTaskOperator(caller, task.id);
        const run = this.cp.store.openRun(task.id);
        p1RunAuthority(this.db, task.id, run.id);
        const questions = (JSON.parse(task.human_payload) as { questions: StoredQuestion[] }).questions;
        if (!questions.length || questions.some(q => q.noAssume || !q.options.some(option => option.recommended))) {
          const reminder = this.cp.store.automation.lastReminderAt(task.id);
          if (!reminder || now.getTime() - Date.parse(reminder) >= 3_600_000) this.cp.store.event({ taskId: task.id, runId: run.id,
            type: 'question.reminder', payload: { summary: '仍需要人工回答', reminderAt: now.toISOString() } });
          continue;
        }
        const answers = questions.map(q => ({ questionId: q.id, optionId: q.options.find(option => option.recommended)!.id }));
        this.commit('timeout', caller, task.id, { expectedVersion: task.version, answers }, task.human_id, now);
      } catch (error) {
        if (!(error instanceof ProjectAccessError || error instanceof RdError)) throw error;
      }
    }
  }
}
