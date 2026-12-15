import { afterEach, describe, expect, it } from 'vitest';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { openDatabase, type Db } from '../src/db';
import { migrateAuth } from '../src/auth';
import { readEmployeeAccess } from '../src/employee-access';
import { P1Operations } from '../src/p1/operations';
import { migrateProjectAccess, ProjectMemberships, SqliteProjectAccess } from '../src/p1/project-access';
import { Store } from '../src/store';

const date = '2026-12-01T12:00:00.000Z';
const issuer = 'https://identity.invalid';
const principal = (subjectId: string, from = issuer): CallerContext => ({ kind: 'user', subjectId, issuer: from, traceId: 'test-trace' });
const databases: Db[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.raw.close();
});

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  for (const projectId of ['project-a', 'project-b']) {
    db.run('INSERT INTO projects (id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES (?,?,?,?,?,?,?)',
      projectId, projectId, 'local://fixture', 'main', '/fixture', '[]', '[]');
  }
  db.run('INSERT INTO audit_log(at,action,summary) VALUES (?,?,?)', date, 'legacy.action', 'old entry');
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); });
  for (const id of ['owner', 'approver', 'member', 'outsider', 'viewer']) db.run('INSERT INTO auth_users VALUES (?,?,?,?)', id, issuer, 'external-' + id, id);
  for (const role of ['owner', 'approver', 'member', 'viewer']) db.run('INSERT INTO p1_project_members (project_id,user_id,role) VALUES (?,?,?)', 'project-a', role, role);
  db.run("INSERT INTO p1_project_members (project_id,user_id,role) VALUES ('project-b','outsider','owner')");
  db.run('UPDATE projects SET membership_version=1');
  for (const [id, project, assigned, number] of [['task-a', 'project-a', 'member', 'W-1'], ['task-b', 'project-b', 'outsider', 'W-2']]) {
    db.run('INSERT INTO tasks (id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,responsible_user_id,created_by_user_id,initiator_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id!, number!, 'work', 'goal', 'employee', project!, 'review', 'fixture', 'trace', '{}', date, date, assigned!, assigned!, assigned!);
  }
  db.run('INSERT INTO gates (id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at,initiator_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    'gate-a', 'task-a', 'dependency_change', 1, 'plan', 'digest', '{}', '{}', 'pending', date, 'owner');
  db.run('INSERT INTO gates (id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at,initiator_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    'gate-b', 'task-b', 'dependency_change', 1, 'plan', 'digest', '{}', '{}', 'pending', date, 'outsider');
  const access = new SqliteProjectAccess(db);
  return { db, access, members: new ProjectMemberships(db, access, () => date) };
}

describe('employee ownership and project assignments', () => {
  const defaults = { name: '研发', templateId: 'fullstack-engineer', scopeText: '', environmentId: 'env_local',
    state: 'ready' as const, setup: null, caps: {} };

  it('allows a local hire without a project, including after the last binding is removed', () => {
    const db = openDatabase(':memory:');
    databases.push(db);
    const store = new Store(db);
    const { id } = store.insertEmployee({ ...defaults, projectId: null, ownerUserId: 'local' });
    expect(store.employeeProjects(id)).toEqual([]);
    expect(store.mustEmployee(id).project_id).toBeNull();
    expect(readEmployeeAccess(store, id, 'local', [], false)).toEqual({
      ownership: 'mine', canManage: true, canChat: true, projectReadiness: [],
    });
    store.patchEmployee(id, 1, { state: 'disabled' });
    expect(readEmployeeAccess(store, id, 'local', [], false)?.canChat).toBe(false);
  });

  it('keeps personal employees private and retains legacy all-project management without elevating co-owners', () => {
    const { db, access } = fixture();
    const store = new Store(db);
    const operations = new P1Operations(db, access, [{ issuer, sub: 'external-viewer' }]);
    const { id } = store.insertEmployee({ ...defaults, projectId: null, ownerUserId: 'outsider' });
    const read = (who: string) => readEmployeeAccess(store, id, who, access.visibleProjectIds(principal(who)), who === 'viewer');
    expect(read('outsider')).toEqual({ ownership: 'mine', canManage: true, canChat: true, projectReadiness: [] });
    expect(read('owner')).toBeUndefined();
    expect(read('viewer')).toBeUndefined();
    expect(operations.canManageEmployee(principal('outsider', 'https://foreign.invalid'), id)).toBe(false);
    expect(operations.canManageEmployee(principal('viewer'), id)).toBe(false);
    db.run("INSERT INTO p1_project_members VALUES ('project-a','outsider','owner',1)");
    store.bindEmployeeProject(id, 'project-a');
    store.bindEmployeeProject(id, 'project-b');
    db.run("UPDATE employee_projects SET status='needs_setup' WHERE project_id='project-a' AND employee_id=?", id);
    expect(store.activeEmployeeProjects(id)).toEqual(['project-a', 'project-b']);
    expect(store.readyEmployeeProjects(id)).toEqual(['project-b']);
    expect(read('owner')).toEqual({ ownership: 'shared', canManage: false, canChat: true,
      projectReadiness: [{ projectId: 'project-a', status: 'needs_setup', message: '' }] });
    expect(operations.canManageEmployee(principal('viewer'), id)).toBe(true);
    expect(operations.canManageEmployee(principal('owner'), id)).toBe(false);
    const old = store.insertEmployee({ ...defaults, projectId: 'project-a' });
    expect(operations.canManageEmployee(principal('owner'), old.id)).toBe(true);
    store.bindEmployeeProject(old.id, 'project-b');
    expect(operations.canManageEmployee(principal('owner'), old.id)).toBe(false);
    expect(operations.canManageEmployee(principal('outsider'), old.id)).toBe(true);
  });

  it.each(['demote', 'revoke'])('suspends just the affected project when the employee owner loses authority via %s', action => {
    const { db, members, access } = fixture();
    const store = new Store(db);
    db.run("INSERT INTO p1_project_members VALUES ('project-a','outsider','owner',1)");
    const { id } = store.insertEmployee({ ...defaults, projectId: 'project-a', ownerUserId: 'outsider' });
    store.bindEmployeeProject(id, 'project-b');
    const other = store.insertEmployee({ ...defaults, projectId: 'project-a', ownerUserId: 'owner' });
    for (const project of ['project-a', 'project-b']) {
      db.run('INSERT INTO chat_groups(id,project_id,name,created_by,created_at,updated_at,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?)',
        project, project, 'group', 'owner', date, date, project, 'hash');
      db.run("INSERT INTO chat_group_members VALUES(?,'employee',?)", project, id);
      db.run(`INSERT INTO triggers(id,name,kind,spec_json,task_kind,employee_id,project_id,goal_template,runner_pref,
        budget_json,daily_limit,max_concurrency,consecutive_failure_limit,state,request_id,request_hash,created_at,updated_at)
        VALUES (?,'schedule','schedule','{}','coding',?,?,'work','auto','{}',4,1,3,'enabled',?,'hash',?,?)`,
      project, id, project, project, date, date);
      db.run(`INSERT INTO project_systems(id,project_id,kind,name,url,environment,account_label,how_to,created_at,updated_at)
        VALUES (?,?,'web','test','https://example.invalid','qa','test','',?,?)`, project, project, date, date);
      db.run("INSERT INTO system_logins VALUES(?,?,'ready',?)", project, id, date);
    }
    if (action === 'demote') members.put(principal('owner'), 'project-a', 'outsider', { role: 'member', expectedVersion: 1 });
    else members.delete(principal('owner'), 'project-a', 'outsider', { expectedVersion: 1 });
    expect(store.employeeProjects(id)).toEqual(['project-a', 'project-b']);
    expect(store.readyEmployeeProjects(id)).toEqual(['project-b']);
    expect(store.activeEmployeeProjects(id)).toEqual(['project-b']);
    expect(store.readyEmployeeProjects(other.id)).toEqual(['project-a']);
    expect(store.mustEmployee(id)).toMatchObject({ version: 2, state: 'ready' });
    expect(readEmployeeAccess(store, id, 'member', ['project-a'], false)).toBeUndefined();
    expect(readEmployeeAccess(store, id, 'owner', ['project-a'], false)).toMatchObject({
      canChat: false, canManage: false, projectReadiness: [{ projectId: 'project-a', status: 'suspended' }],
    });
    expect(access.allows(principal('member'), 'read', { projectId: 'project-a', kind: 'employee', resourceId: id })).toBe(false);
    expect(access.allows(principal('owner'), 'dispatch', { projectId: 'project-a', kind: 'employee', resourceId: id })).toBe(false);
    expect(db.all('SELECT group_id FROM chat_group_members WHERE member_id=?', id)).toEqual([{ group_id: 'project-b' }]);
    expect(db.all('SELECT system_id FROM system_logins WHERE employee_id=?', id)).toEqual([{ system_id: 'project-b' }]);
    expect(db.all('SELECT state FROM triggers WHERE employee_id=? ORDER BY project_id', id)).toEqual([{ state: 'disabled' }, { state: 'enabled' }]);
    expect(db.get("SELECT employee_id,project_id FROM audit_log WHERE action='employee.project_suspended'"))
      .toEqual({ employee_id: id, project_id: 'project-a' });
    members.put(principal('owner'), 'project-a', 'outsider', { role: 'owner', expectedVersion: 2 });
    expect(store.activeEmployeeProjects(id)).toEqual(['project-b']);
    expect(readEmployeeAccess(store, id, 'outsider', ['project-a', 'project-b'], false)).toMatchObject({
      canManage: true, canChat: true, projectReadiness: [{ status: 'suspended' }, { status: 'ready' }],
    });
  });
});

describe('P1 A2 project access and ownership', () => {
  it('scopes visibility and conceals same and cross-project absence with one error', () => {
    const { access, db } = fixture();
    expect(access.visibleProjectIds(principal('owner'))).toEqual(['project-a']);
    expect(access.task('W-1').id).toBe('task-a');
    expect(() => access.require(principal('outsider'), 'read', { projectId: 'project-a', kind: 'task', taskId: 'task-a' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => access.require(principal('owner'), 'read', { projectId: 'project-a', kind: 'task', taskId: 'task-b' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => access.require(principal('owner', 'https://other.invalid'), 'read', { projectId: 'project-a', kind: 'project' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => access.require(principal('viewer'), 'dispatch', { projectId: 'project-a', kind: 'project' }))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(db.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version).toBe(10);
    expect(db.get('SELECT actor_kind,actor_subject_id FROM audit_log WHERE action=?', 'legacy.action')).toMatchObject({ actor_kind: null, actor_subject_id: null });
  });

  it('resolves the actual gate relationship and denies self approval after work is reassigned', () => {
    const { access, members } = fixture();
    const gate = { projectId: 'project-a', kind: 'gate', taskId: 'task-a', resourceId: 'gate-a' } as const;
    expect(() => access.require(principal('owner'), 'approve_gate', gate)).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(access.require(principal('approver'), 'approve_gate', gate)).toEqual({ projectId: 'project-a', role: 'approver' });
    expect(() => access.require(principal('approver'), 'approve_gate', { ...gate, resourceId: 'gate-b' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    members.assign(principal('owner'), 'W-1', { userId: 'approver', expectedVersion: 1 });
    expect(() => access.require(principal('owner'), 'approve_gate', gate)).toThrowError(expect.objectContaining({ code: 'forbidden' }));
  });

  it('transfers in-flight responsibility and rejects stale requests without extra audit or history changes', () => {
    const { members, access, db } = fixture();
    expect(() => members.delete(principal('owner'), 'project-a', 'member', { expectedVersion: 1, transferToUserId: 'outsider' }))
      .toThrowError(expect.objectContaining({ code: 'validation' }));
    expect(access.task('task-a').responsible_user_id).toBe('member');
    expect(members.delete(principal('owner'), 'project-a', 'member', { expectedVersion: 1, transferToUserId: 'approver' }))
      .toEqual({ membershipVersion: 2, revokedUserId: 'member', transferCount: 1, unassignedCount: 0 });
    expect(access.task('task-a')).toMatchObject({ responsible_user_id: 'approver', initiator_user_id: 'member', version: 2 });
    expect(access.visibleProjectIds(principal('member'))).toEqual([]);
    expect(() => members.put(principal('owner'), 'project-a', 'viewer', { role: 'member', expectedVersion: 1 }))
      .toThrowError(expect.objectContaining({ code: 'version_conflict', currentVersion: 2 }));
    expect(db.all('SELECT actor_subject_id, target_id, target_version FROM audit_log WHERE project_id=?', 'project-a'))
      .toEqual([{ actor_subject_id: 'owner', target_id: 'member', target_version: 2 }]);
  });

  it('unassigns work on revocation, blocks decisions until reassigned and preserves the last owner', () => {
    const { members, access } = fixture();
    expect(() => members.put(principal('owner'), 'project-a', 'owner', { role: 'member', expectedVersion: 1 }))
      .toThrowError(expect.objectContaining({ code: 'version_conflict' }));
    expect(members.delete(principal('owner'), 'project-a', 'member', { expectedVersion: 1 }))
      .toEqual({ membershipVersion: 2, revokedUserId: 'member', transferCount: 0, unassignedCount: 1 });
    expect(access.task('task-a').responsible_user_id).toBeNull();
    expect(() => access.require(principal('approver'), 'approve_gate', { projectId: 'project-a', kind: 'gate', taskId: 'task-a', resourceId: 'gate-a' }))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(members.assign(principal('owner'), 'W-1', { userId: 'approver', expectedVersion: 2 }))
      .toEqual({ taskId: 'task-a', responsibleUserId: 'approver', version: 3 });
  });
});
