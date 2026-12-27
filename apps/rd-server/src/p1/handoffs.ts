import {
  requestHash, type CallerContext, type DecideHandoff, type HandoffInboxItem, type ProjectRole, type SendHandoff,
  type WorkHandoff, type WorkHandoffs,
} from '@starmeta-ai/contracts/rd';
import type { HandoffDraftContext } from '../chat/handoff-prompt';
import type { Db } from '../db';
import type { Store } from '../store';
import { ProjectAccessError, recordP1Audit, updateResponsibleUser, type ProjectMemberships, type SqliteProjectAccess } from './project-access';

export function migrateP1Handoffs(db: Db): void {
  db.exec(
    'CREATE TABLE p1_work_handoffs (' +
      'id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), sender_id TEXT NOT NULL REFERENCES auth_users(id), ' +
      'recipient_id TEXT NOT NULL REFERENCES auth_users(id), previous_owner_id TEXT REFERENCES auth_users(id), ' +
      'request_hash TEXT NOT NULL, markdown TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, ' +
      "state TEXT NOT NULL CHECK(state IN ('pending','accepted','withdrawn')));" +
    "CREATE UNIQUE INDEX p1_work_handoffs_pending ON p1_work_handoffs(task_id) WHERE state='pending';" +
    'CREATE INDEX p1_work_handoffs_history ON p1_work_handoffs(task_id,created_at DESC);' +
    "CREATE INDEX p1_work_handoffs_recipient ON p1_work_handoffs(recipient_id,created_at DESC) WHERE state='pending';",
  );
}

type Person = WorkHandoff['sender'];
type Work = ReturnType<SqliteProjectAccess['task']>;
type RecordRow = {
  id: string; task_id: string; sender_id: string; recipient_id: string; previous_owner_id: string | null;
  request_hash: string; markdown: string; created_at: string; decided_at: string | null; state: WorkHandoff['state'];
};

export class P1Handoffs {
  private readonly db: Db;

  constructor(private readonly store: Store, private readonly access: SqliteProjectAccess,
    private readonly memberships: ProjectMemberships, private readonly now = () => new Date().toISOString()) {
    this.db = store.database;
  }

  requireDraftAuthority(caller: CallerContext, ref: string): Work {
    const task = this.readable(caller, ref);
    this.access.require(caller, 'manage_project', { projectId: task.project_id, kind: 'task', taskId: task.id });
    return task;
  }

  draftContext(taskId: string): HandoffDraftContext {
    const task = this.store.mustTask(taskId);
    const plan = task.plan_version_id ? this.store.getPlan(task.plan_version_id) : undefined;
    const acceptance = plan ? JSON.parse(plan.acceptance_json) as string[] : [];
    const evidence = this.store.latestEvidence(task.id);
    return {
      publicNumber: task.public_number, title: task.title.slice(0, 240), state: task.state, waitReason: task.wait_reason,
      deliveryVersion: task.delivery_version,
      verification: evidence ? { deliveryVersion: evidence.delivery_version, status: evidence.passed ? 'passed' : 'failed' } : null,
      acceptance: acceptance.slice(0, 12).map(line => line.slice(0, 400)),
    };
  }

  canDraft(caller: CallerContext, task: Work): boolean {
    return this.access.allows(caller, 'manage_project', { projectId: task.project_id, kind: 'task', taskId: task.id });
  }

  view(caller: CallerContext, task: Work, chatAvailable: boolean): WorkHandoffs {
    const manager = this.canDraft(caller, task);
    const candidates = manager ? this.memberships.list(caller, task.project_id).members
      .filter(member => member.role !== 'viewer' && member.userId !== caller.subjectId && member.userId !== task.responsible_user_id)
      .map(({ userId, displayName }) => ({ userId, displayName })) : [];
    const records = this.db.all<RecordRow>(
      "SELECT * FROM p1_work_handoffs WHERE task_id=? ORDER BY state='pending' DESC,created_at DESC,id DESC LIMIT 20", task.id);
    return {
      responsible: task.responsible_user_id ? this.person(task.responsible_user_id) : null,
      canDraft: manager && chatAvailable,
      candidates,
      handoffs: records.map(row => ({
        id: row.id, sender: this.person(row.sender_id), recipient: this.person(row.recipient_id),
        state: row.state, markdown: row.markdown, createdAt: row.created_at, decidedAt: row.decided_at,
        canAccept: row.state === 'pending' && row.recipient_id === caller.subjectId && this.stillAssignable(task, row),
        canWithdraw: row.state === 'pending' && manager,
      })),
    };
  }

  inbox(caller: CallerContext): HandoffInboxItem[] {
    const rows = this.db.all<{ taskId: string; handoffId:string; publicNumber: string; title: string; projectId: string; userId: string; displayName: string; createdAt: string }>(
      'SELECT t.id AS taskId,h.id AS handoffId,t.public_number AS publicNumber,t.title,t.project_id AS projectId,' +
      ' u.id AS userId,u.display_name AS displayName,h.created_at AS createdAt' +
      ' FROM p1_work_handoffs h JOIN tasks t ON t.id=h.task_id JOIN auth_users u ON u.id=h.sender_id' +
      ' JOIN p1_project_members s ON s.project_id=t.project_id AND s.user_id=h.sender_id' +
      ' JOIN p1_project_members r ON r.project_id=t.project_id AND r.user_id=h.recipient_id' +
      " WHERE h.state='pending' AND h.recipient_id=? AND s.role='owner' AND r.role!='viewer'" +
      ' AND t.responsible_user_id IS h.previous_owner_id ORDER BY h.created_at DESC,h.id DESC LIMIT 100', caller.subjectId);
    return rows.filter(row => this.access.allows(caller, 'read', { projectId: row.projectId, kind: 'task', taskId: row.taskId }))
      .map(({ taskId, projectId, handoffId, publicNumber, title, userId, displayName, createdAt }) => ({
        taskId, projectId, handoffId, publicNumber, title, sender: { userId, displayName }, createdAt,
      }));
  }

  send(caller: CallerContext, ref: string, body: SendHandoff, markdown: string): void {
    this.db.tx(() => {
      const task = this.requireDraftAuthority(caller, ref);
      const hash = requestHash({ taskId: task.id, body, markdown });
      const prior = this.db.get<RecordRow>('SELECT * FROM p1_work_handoffs WHERE id=?', body.requestId);
      if (prior) {
        if (prior.sender_id !== caller.subjectId || prior.request_hash !== hash) throw new ProjectAccessError('idempotency_conflict');
        return;
      }
      if (task.responsible_user_id !== body.expectedResponsibleId) throw new ProjectAccessError('version_conflict', task.version);
      if (this.db.get("SELECT id FROM p1_work_handoffs WHERE task_id=? AND state='pending'", task.id)) {
        throw new ProjectAccessError('handoff_pending');
      }
      const role = this.memberRole(task.project_id, body.recipientId);
      if (!role || role === 'viewer' || body.recipientId === caller.subjectId || body.recipientId === task.responsible_user_id) {
        throw new ProjectAccessError('validation');
      }
      const at = this.now();
      this.db.run(
        "INSERT INTO p1_work_handoffs(id,task_id,sender_id,recipient_id,previous_owner_id,request_hash,markdown,created_at,state) VALUES (?,?,?,?,?,?,?,?,'pending')",
        body.requestId, task.id, caller.subjectId, body.recipientId, task.responsible_user_id, hash, markdown, at);
      this.record(caller, task, body.requestId, 'requested', '已发起交接，等待同事接手', at);
    });
  }

  decide(caller: CallerContext, ref: string, id: string, decision: DecideHandoff['decision']): void {
    this.db.tx(() => {
      const task = this.readable(caller, ref);
      const row = this.db.get<RecordRow>('SELECT * FROM p1_work_handoffs WHERE task_id=? AND id=?', task.id, id);
      if (!row) throw new ProjectAccessError('not_found');
      const accepting = decision === 'accept';
      if (accepting) {
        if (row.recipient_id !== caller.subjectId || this.memberRole(task.project_id, caller.subjectId) === 'viewer') {
          throw new ProjectAccessError('forbidden');
        }
      } else {
        this.access.require(caller, 'manage_project', { projectId: task.project_id, kind: 'task', taskId: task.id });
      }
      const state = accepting ? 'accepted' : 'withdrawn';
      if (row.state === state) return;
      if (row.state !== 'pending') throw new ProjectAccessError('handoff_resolved');
      const at = this.now();
      if (accepting) {
        if (!this.stillAssignable(task, row)) throw new ProjectAccessError('handoff_changed');
        updateResponsibleUser(this.db, caller, task, { userId: caller.subjectId, expectedVersion: task.version }, at);
      }
      this.db.run('UPDATE p1_work_handoffs SET state=?,decided_at=? WHERE id=?', state, at, id);
      this.record(caller, task, id, state, accepting ? '同事已接手，负责人已更新' : '已撤回交接', at);
    });
  }

  private readable(caller: CallerContext, ref: string): Work {
    const task = this.access.task(ref);
    this.access.require(caller, 'read', { projectId: task.project_id, kind: 'task', taskId: task.id });
    this.access.assertTaskRelationships(task.id, task.project_id);
    return task;
  }

  private stillAssignable(task: Work, row: RecordRow): boolean {
    const role = this.memberRole(task.project_id, row.recipient_id);
    return task.responsible_user_id === row.previous_owner_id && Boolean(role && role !== 'viewer')
      && this.memberRole(task.project_id, row.sender_id) === 'owner';
  }

  private person(userId: string): Person {
    const row = this.db.get<{ display_name: string }>('SELECT display_name FROM auth_users WHERE id=?', userId);
    return { userId, displayName: row?.display_name ?? userId };
  }

  private memberRole(projectId: string, userId: string): ProjectRole | undefined {
    return this.db.get<{ role: ProjectRole }>('SELECT role FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, userId)?.role;
  }

  private record(caller: CallerContext, task: Work, id: string, event: 'requested' | 'accepted' | 'withdrawn', summary: string, at: string): void {
    const action = 'handoff.' + event;
    recordP1Audit(this.db, caller, { projectId: task.project_id, taskId: task.id, action, targetType: 'handoff', targetId: id, summary }, at);
    this.store.event({ taskId: task.id, runId: null, type: action, payload: { summary } });
  }
}
