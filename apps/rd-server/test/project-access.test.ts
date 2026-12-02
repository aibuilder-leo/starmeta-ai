import { afterEach, describe, expect, it } from 'vitest';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { openDatabase, type Db } from '../src/db';
import { migrateAuth } from '../src/auth';
import { migrateProjectAccess, ProjectMemberships, SqliteProjectAccess } from '../src/p1/project-access';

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
