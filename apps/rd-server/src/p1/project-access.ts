import { randomUUID } from 'node:crypto';
import { requestHash, type AuditQuery, type CallerContext, type ProjectAccessResource, type ProjectAction, type ProjectRole, TerminalTaskStates } from '@starmeta-ai/contracts/rd';
import { readAuditPage } from '../audit-page';
import type { Db } from '../db';
import { dropEmployeeProjectAccess } from '../employee-access';
import type { ProjectAccess } from './ports';

export function migrateProjectAccess(db: Db): void {
  db.exec(
    'CREATE TABLE p1_project_members (' +
      'project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES auth_users(id), ' +
      "role TEXT NOT NULL CHECK(role IN ('owner','approver','member','viewer')), version INTEGER NOT NULL DEFAULT 1, " +
      'PRIMARY KEY(project_id,user_id));' +
    'CREATE INDEX p1_project_members_by_user ON p1_project_members(user_id,project_id);' +
    'CREATE TABLE p1_membership_requests (' +
      'issuer TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), operation TEXT NOT NULL, ' +
      'target_id TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL, response_json TEXT NOT NULL, ' +
      'PRIMARY KEY(issuer,subject_id,project_id,operation,target_id,request_key));' +
    'ALTER TABLE projects ADD COLUMN membership_version INTEGER NOT NULL DEFAULT 0;' +
    'ALTER TABLE tasks ADD COLUMN created_by_user_id TEXT REFERENCES auth_users(id);' +
    'ALTER TABLE tasks ADD COLUMN responsible_user_id TEXT REFERENCES auth_users(id);' +
    'ALTER TABLE tasks ADD COLUMN initiator_user_id TEXT REFERENCES auth_users(id);' +
    'CREATE INDEX tasks_p1_responsibility ON tasks(project_id,responsible_user_id,state);' +
    'ALTER TABLE gates ADD COLUMN initiator_user_id TEXT REFERENCES auth_users(id);' +
    'ALTER TABLE audit_log ADD COLUMN project_id TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN actor_kind TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN actor_subject_id TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN trace_id TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN target_type TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN target_id TEXT;' +
    'ALTER TABLE audit_log ADD COLUMN target_version INTEGER;' +
    'CREATE INDEX audit_log_p1_project ON audit_log(project_id,id);',
  );
}

const messages = {
  not_found: '对象不存在或不可见',
  forbidden: '当前身份无权执行此操作',
  version_conflict: '资源版本已更新，请刷新后重试',
  idempotency_conflict: '相同请求键的内容不一致',
  validation: '指定成员无法承担这项工作',
  handoff_pending: '这项工作已有待接手的交接',
  handoff_resolved: '这份交接已经处理，请刷新工作项',
  handoff_changed: '负责人或项目权限已变化，请重新发起交接',
  handoff_draft_required: '请先生成一份可用的交接草稿',
} as const;

export class ProjectAccessError extends Error {
  constructor(readonly code: keyof typeof messages, readonly currentVersion?: number) {
    super(messages[code]);
    this.name = 'ProjectAccessError';
  }
}

type TaskIdentity = {
  id: string;
  project_id: string;
  responsible_user_id: string | null;
  initiator_user_id: string | null;
  version: number;
};

function notFound(): never { throw new ProjectAccessError('not_found'); }
function forbidden(): never { throw new ProjectAccessError('forbidden'); }

export function recordP1Audit(db: Db, caller: CallerContext, entry: {
  projectId: string | null;
  taskId?: string;
  employeeId?: string;
  action: string;
  targetType: string;
  targetId: string;
  version?: number;
  summary: string;
}, at: string): void {
  db.run(
    'INSERT INTO audit_log(at,action,task_id,employee_id,summary,project_id,actor_kind,actor_subject_id,trace_id,target_type,target_id,target_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    at, entry.action, entry.taskId ?? null, entry.employeeId ?? null, entry.summary, entry.projectId,
    caller.kind, caller.subjectId, caller.traceId, entry.targetType, entry.targetId, entry.version ?? null,
  );
}

/** The caller validates project authority and recipient eligibility inside the write transaction. */
export function updateResponsibleUser(db: Db, caller: CallerContext, task: TaskIdentity,
  input: { userId: string; expectedVersion: number }, at: string) {
  const version = input.expectedVersion + 1;
  if (db.run('UPDATE tasks SET responsible_user_id=?, version=version+1, updated_at=? WHERE id=? AND version=?',
    input.userId, at, task.id, input.expectedVersion).changes !== 1) throw new ProjectAccessError('version_conflict', task.version);
  recordP1Audit(db, caller, { projectId: task.project_id, taskId: task.id, targetType: 'task', targetId: task.id,
    action: 'task.assign', version, summary: '已更新工作项负责人' }, at);
  return { taskId: task.id, responsibleUserId: input.userId, version };
}

export class SqliteProjectAccess implements ProjectAccess {
  constructor(private readonly db: Db, private readonly allowLocal = false) {}

  allows(caller: CallerContext, action: ProjectAction, resource: ProjectAccessResource): boolean {
    try {
      this.require(caller, action, resource);
      return true;
    } catch (error) {
      if (error instanceof ProjectAccessError && (error.code === 'forbidden' || error.code === 'not_found')) return false;
      throw error;
    }
  }

  private role(caller: CallerContext, projectId: string): ProjectRole | undefined {
    if (caller.kind === 'local' && this.allowLocal) {
      return this.db.get('SELECT id FROM projects WHERE id = ?', projectId) ? 'owner' : undefined;
    }
    if (caller.kind !== 'user') return undefined;
    return this.db.get<{ role: ProjectRole }>(
      'SELECT m.role FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id JOIN projects p ON p.id=m.project_id WHERE m.project_id=? AND m.user_id=? AND u.issuer=?',
      projectId, caller.subjectId, caller.issuer,
    )?.role;
  }

  visibleProjectIds(caller: CallerContext): string[] {
    if (caller.kind === 'local' && this.allowLocal) return this.db.all<{ id: string }>('SELECT id FROM projects ORDER BY id').map(({ id }) => id);
    if (caller.kind !== 'user') return [];
    return this.db.all<{ project_id: string }>(
      'SELECT m.project_id FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id WHERE m.user_id=? AND u.issuer=? ORDER BY m.project_id',
      caller.subjectId, caller.issuer,
    ).map(({ project_id }) => project_id);
  }

  task(ref: string): TaskIdentity {
    return this.db.get<TaskIdentity>(
      'SELECT id,project_id,responsible_user_id,initiator_user_id,version FROM tasks WHERE id=? OR public_number=? ORDER BY id=? DESC LIMIT 1',
      ref, ref, ref,
    ) ?? notFound();
  }

  requireTaskOperator(caller: CallerContext, ref: string): TaskIdentity {
    const task = this.task(ref);
    this.require(caller, 'operate_task', { projectId: task.project_id, kind: 'task', taskId: task.id });
    this.assertTaskRelationships(task.id, task.project_id);
    return task;
  }

  auditForProjects(projectIds: readonly string[], query: AuditQuery) {
    return readAuditPage(this.db, query, projectIds);
  }

  assertTaskRelationships(taskId: string, projectId: string): void {
    const mismatch = this.db.get(
      'SELECT 1 FROM tasks t WHERE t.id=? AND (' +
      'EXISTS (SELECT 1 FROM tasks r WHERE r.id IN (t.parent_task_id,t.root_task_id,t.derived_from) AND r.project_id!=?) OR ' +
      'EXISTS (SELECT 1 FROM tasks r WHERE r.parent_task_id=t.id AND r.project_id!=?) OR ' +
      'EXISTS (SELECT 1 FROM team_members m JOIN tasks r ON r.id=m.member_task_id WHERE m.root_task_id=COALESCE(t.root_task_id,t.id) AND r.project_id!=?) OR ' +
      'EXISTS (SELECT 1 FROM triggers r WHERE r.id=t.trigger_id AND r.project_id!=?))', taskId, projectId, projectId, projectId, projectId);
    if (mismatch) notFound();
  }

  require(caller: CallerContext, action: ProjectAction, resource: ProjectAccessResource): { projectId: string; role: ProjectRole } {
    const { projectId, kind, resourceId, taskId, deliveryVersion } = resource;
    const role = this.role(caller, projectId) ?? notFound();
    const task = taskId ? this.task(taskId) : undefined;
    if (task && (task.project_id !== projectId || task.id !== taskId)) notFound();
    let initiator: string | null | undefined;
    switch (kind) {
      case 'project':
        if (resourceId !== undefined && resourceId !== projectId) notFound();
        break;
      case 'task':
        if (!task || (resourceId !== undefined && resourceId !== task.id)) notFound();
        break;
      case 'delivery':
        if (!task || !deliveryVersion || !this.db.get(
          'SELECT id FROM evidence WHERE task_id=? AND delivery_version=? AND (? IS NULL OR id=?)',
          task.id, deliveryVersion, resourceId ?? null, resourceId ?? null,
        )) notFound();
        break;
      case 'gate': {
        if (!task || !resourceId) notFound();
        const gate = this.db.get<{ initiator_user_id: string | null }>('SELECT initiator_user_id FROM gates WHERE session_id=? AND id=?', task.id, resourceId);
        if (!gate) notFound();
        initiator = gate.initiator_user_id;
        break;
      }
      case 'observation':
        if (!task || !resourceId || !this.db.get(
          'SELECT o.id FROM observations o JOIN project_systems s ON s.id=o.system_id WHERE o.id=? AND o.task_id=? AND s.project_id=?',
          resourceId, task.id, projectId,
        )) notFound();
        break;
      case 'employee': {
        if (!resourceId) notFound();
        if (task) {
          if (!this.db.get('SELECT id FROM tasks WHERE id=? AND employee_id=?', task.id, resourceId)) notFound();
        } else {
          // Read-only snapshots prepared before v17 have no status column.
          const assignment = this.db.get<{ status?: string }>('SELECT * FROM employee_projects WHERE project_id=? AND employee_id=?', projectId, resourceId);
          if (!assignment || (assignment.status === 'suspended' && (role !== 'owner' || action !== 'read')) ||
            (action === 'dispatch' && assignment.status === 'needs_setup')) notFound();
        }
        break;
      }
      case 'memory':
        if (!resourceId || !this.db.get("SELECT id FROM memories WHERE id=? AND scope='project' AND scope_ref=?", resourceId, projectId)) notFound();
        break;
      case 'member':
        if (!resourceId || !this.db.get('SELECT user_id FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, resourceId)) notFound();
        break;
      case 'rule':
        if (!resourceId || !this.db.get('SELECT id FROM triggers WHERE id=? AND project_id=?', resourceId, projectId)) notFound();
        break;
      case 'proposal':
      case 'integration':
        // Consumers register these resources through their typed, project-scoped domain lookups.
        notFound();
    }
    switch (action) {
      case 'read':
        break;
      case 'dispatch':
      case 'comment':
        if (role === 'viewer') forbidden();
        break;
      case 'operate_task':
        if (caller.kind !== 'user' || !task || role === 'viewer' ||
            (role !== 'owner' && task.responsible_user_id !== caller.subjectId)) forbidden();
        break;
      case 'decide_delivery':
        if (role === 'viewer' || !task?.responsible_user_id || (role === 'member' && task.responsible_user_id !== caller.subjectId)) forbidden();
        break;
      case 'approve_gate':
      case 'approve_memory':
        if ((role !== 'owner' && role !== 'approver') || !initiator || initiator === caller.subjectId || (task && !task.responsible_user_id)) forbidden();
        break;
      case 'manage_members':
      case 'manage_project':
      case 'propose_memory':
        if (role !== 'owner') forbidden();
        break;
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
    return { projectId, role };
  }
}

const terminals = TerminalTaskStates.map(() => '?').join(',');
const canOperate = (role: ProjectRole | undefined) => role !== undefined && role !== 'viewer';

export interface ProjectOwnerClaim { projectId: string; issuer: string; sub: string }

export class ProjectMemberships {
  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly now = () => new Date().toISOString()) {}

  claimExistingProjects(claims: readonly ProjectOwnerClaim[]) {
    return this.db.tx(() => {
      const unique = new Set<string>();
      for (const claim of claims) {
        if (unique.has(claim.projectId) || !claim.issuer || !claim.sub || !this.db.get('SELECT id FROM projects WHERE id=?', claim.projectId)) {
          throw new Error('p1.invalid_project_owner_mapping');
        }
        unique.add(claim.projectId);
      }
      let claimed = 0;
      for (const claim of claims) {
        if (this.db.get("SELECT user_id FROM p1_project_members WHERE project_id=? AND role='owner'", claim.projectId)) continue;
        this.db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?) ON CONFLICT(issuer,sub) DO NOTHING',
          randomUUID(), claim.issuer, claim.sub, '待登录的项目负责人');
        const member = this.db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', claim.issuer, claim.sub);
        if (!member) throw new Error('p1.owner_identity_missing');
        const version = this.changeVersion(claim.projectId, this.version(claim.projectId));
        this.db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'owner') ON CONFLICT(project_id,user_id) DO UPDATE SET role='owner',version=version+1", claim.projectId, member.id);
        this.audit({ kind: 'service', subjectId: 'deployment-owner-mapping', issuer: 'starmate', traceId: randomUUID() },
          claim.projectId, member.id, 'member.claim', version, this.now());
        claimed += 1;
      }
      const unmapped = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM projects p WHERE NOT EXISTS (SELECT 1 FROM p1_project_members m WHERE m.project_id=p.id AND m.role='owner')")?.count ?? 0;
      return { claimed, unmapped };
    });
  }

  candidates(caller: CallerContext, projectId: string) {
    this.access.require(caller, 'manage_members', { projectId, kind: 'project' });
    const issuer = caller.kind === 'user' ? caller.issuer : null;
    if (!issuer) return { candidates: [] };
    return { candidates: this.db.all<{ userId: string; displayName: string; alreadyMember: number }>(
      `SELECT u.id AS userId,u.display_name AS displayName,EXISTS(
        SELECT 1 FROM p1_project_members m WHERE m.project_id=? AND m.user_id=u.id) AS alreadyMember
       FROM auth_users u WHERE u.issuer=? ORDER BY u.display_name COLLATE NOCASE,u.id`, projectId, issuer,
    ).map(item => ({ ...item, alreadyMember: item.alreadyMember === 1 })) };
  }

  list(caller: CallerContext, projectId: string) {
    this.access.require(caller, 'manage_members', { projectId, kind: 'project' });
    return {
      version: this.version(projectId),
      members: this.db.all<{ userId: string; displayName: string; role: ProjectRole; version: number }>(
        'SELECT m.user_id AS userId,u.display_name AS displayName,m.role,m.version FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id WHERE m.project_id=? ORDER BY u.display_name,m.user_id',
        projectId,
      ),
    };
  }

  private version(projectId: string): number {
    return (this.db.get<{ membership_version: number }>('SELECT membership_version FROM projects WHERE id=?', projectId) ?? notFound()).membership_version;
  }

  private changeVersion(projectId: string, expectedVersion: number): number {
    const changed = this.db.run('UPDATE projects SET membership_version=membership_version+1 WHERE id=? AND membership_version=?', projectId, expectedVersion);
    if (changed.changes !== 1) throw new ProjectAccessError('version_conflict', this.version(projectId));
    return expectedVersion + 1;
  }

  private memberRole(projectId: string, userId: string): ProjectRole | undefined {
    return this.db.get<{ role: ProjectRole }>('SELECT role FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, userId)?.role;
  }

  private preserveOwner(projectId: string, previous: ProjectRole | undefined, next?: ProjectRole): void {
    if (previous === 'owner' && next !== 'owner' &&
      this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM p1_project_members WHERE project_id=? AND role='owner'", projectId)?.count === 1) {
      throw new ProjectAccessError('version_conflict', this.version(projectId));
    }
  }

  put(caller: CallerContext, projectId: string, userId: string, input: { role: ProjectRole; expectedVersion: number }, key?: string) {
    return this.db.tx(() => {
      this.access.require(caller, 'manage_members', { projectId, kind: 'project' });
      return this.once(caller, projectId, 'put', userId, key, input, () => this.putMember(caller, projectId, userId, input));
    });
  }

  private putMember(caller: CallerContext, projectId: string, userId: string, input: { role: ProjectRole; expectedVersion: number }) {
    if (!this.db.get('SELECT id FROM auth_users WHERE id=?', userId)) notFound();
    const previous = this.memberRole(projectId, userId);
    this.preserveOwner(projectId, previous, input.role);
    const membershipVersion = this.changeVersion(projectId, input.expectedVersion);
    this.db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role,version=version+1',
      projectId, userId, input.role);
    const at = this.now();
    // Also clear any memberships left by older releases before re-admission.
    if (!previous) this.dropGroupAccess(projectId, userId, at);
    if (previous === 'owner' && input.role !== 'owner') this.suspendAssignments(caller, projectId, userId, at);
    if (input.role === 'viewer' && canOperate(previous)) this.transfer(projectId, userId, null, at);
    this.audit(caller, projectId, userId, 'member.set', membershipVersion, at);
    return { membershipVersion, userId, role: input.role };
  }

  delete(caller: CallerContext, projectId: string, userId: string, input: { expectedVersion: number; transferToUserId?: string }, key?: string) {
    return this.db.tx(() => {
      this.access.require(caller, 'manage_members', { projectId, kind: 'project' });
      return this.once(caller, projectId, 'delete', userId, key, input, () => this.deleteMember(caller, projectId, userId, input));
    });
  }

  private dropGroupAccess(projectId: string, userId: string, at: string) {
    // Rejoining a project must not restore access to private group history without another invitation.
    this.db.run('UPDATE chat_groups SET version=version+1,updated_at=? WHERE project_id=? AND id IN ' +
      "(SELECT group_id FROM chat_group_members WHERE member_kind='user' AND member_id=?)", at, projectId, userId);
    this.db.run("DELETE FROM chat_group_members WHERE member_kind='user' AND member_id=? AND group_id IN " +
      '(SELECT id FROM chat_groups WHERE project_id=?)', userId, projectId);
  }

  private suspendAssignments(caller: CallerContext, projectId: string, userId: string, at: string): void {
    const rows = this.db.all<{ employee_id: string }>(`UPDATE employee_projects SET status='suspended',message=?
      WHERE project_id=? AND status!='suspended' AND employee_id IN (SELECT id FROM employees WHERE owner_user_id=?)
      RETURNING employee_id`, '员工创建人已失去项目管理权限，请重新分配', projectId, userId);
    for (const { employee_id: employeeId } of rows) {
      dropEmployeeProjectAccess(this.db, employeeId, projectId);
      const { version } = this.db.get<{ version: number }>(
        'UPDATE employees SET version=version+1,updated_at=? WHERE id=? RETURNING version', at, employeeId)!;
      recordP1Audit(this.db, caller, { projectId, employeeId, targetType: 'employee', targetId: employeeId,
        action: 'employee.project_suspended', version, summary: '员工创建人失去项目管理权限，已暂停项目分配' }, at);
    }
  }

  private deleteMember(caller: CallerContext, projectId: string, userId: string, input: { expectedVersion: number; transferToUserId?: string }) {
    this.access.require(caller, 'manage_members', { projectId, kind: 'member', resourceId: userId });
    const previous = this.memberRole(projectId, userId);
    this.preserveOwner(projectId, previous);
    const to = input.transferToUserId ?? null;
    if (to && (to === userId || !canOperate(this.memberRole(projectId, to)))) throw new ProjectAccessError('validation');
    const membershipVersion = this.changeVersion(projectId, input.expectedVersion);
    this.db.run('DELETE FROM github_members WHERE project_id=? AND user_id=?', projectId, userId);
    this.db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, userId);
    const at = this.now();
    this.dropGroupAccess(projectId, userId, at);
    if (previous === 'owner') this.suspendAssignments(caller, projectId, userId, at);
    const count = this.transfer(projectId, userId, to, at);
    this.audit(caller, projectId, userId, 'member.revoke', membershipVersion, at);
    return { membershipVersion, revokedUserId: userId, transferCount: to ? count : 0, unassignedCount: to ? 0 : count };
  }

  assign(caller: CallerContext, ref: string, input: { userId: string; expectedVersion: number }, key?: string) {
    return this.db.tx(() => {
      const task = this.access.task(ref);
      this.access.require(caller, 'manage_project', { projectId: task.project_id, kind: 'task', taskId: task.id });
      return this.once(caller, task.project_id, 'assign', task.id, key, input, () => this.assignTask(caller, task, input));
    });
  }

  private assignTask(caller: CallerContext, task: TaskIdentity, input: { userId: string; expectedVersion: number }) {
    if (!canOperate(this.memberRole(task.project_id, input.userId))) throw new ProjectAccessError('validation');
    return updateResponsibleUser(this.db, caller, task, input, this.now());
  }

  private once<T>(caller: CallerContext, projectId: string, operation: string, targetId: string, key: string | undefined, input: unknown, write: () => T): T {
    if (key === undefined) return write();
    const params = [caller.issuer, caller.subjectId, projectId, operation, targetId, key] as const;
    const digest = requestHash(input);
    const previous = this.db.get<{ request_hash: string; response_json: string }>(
      'SELECT request_hash,response_json FROM p1_membership_requests WHERE issuer=? AND subject_id=? AND project_id=? AND operation=? AND target_id=? AND request_key=?', ...params);
    if (previous) {
      if (previous.request_hash !== digest) throw new ProjectAccessError('idempotency_conflict');
      return JSON.parse(previous.response_json) as T;
    }
    const response = write();
    this.db.run('INSERT INTO p1_membership_requests (issuer,subject_id,project_id,operation,target_id,request_key,request_hash,response_json) VALUES (?,?,?,?,?,?,?,?)',
      ...params, digest, JSON.stringify(response));
    return response;
  }

  private transfer(projectId: string, from: string, to: string | null, at: string): number {
    return this.db.run('UPDATE tasks SET responsible_user_id=?,version=version+1,updated_at=? WHERE project_id=? AND responsible_user_id=? AND state NOT IN (' + terminals + ')',
      to, at, projectId, from, ...TerminalTaskStates).changes;
  }

  private audit(caller: CallerContext, projectId: string, userId: string, action: string, version: number, at: string): void {
    recordP1Audit(this.db, caller, { projectId, targetType: 'member', targetId: userId, action, version, summary: '已更新项目成员' }, at);
  }
}
