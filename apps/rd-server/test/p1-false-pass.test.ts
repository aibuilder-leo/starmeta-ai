import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { migrateP1FalsePass, P1FalsePass, queryFalsePassMetrics } from '../src/p1/false-pass';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';

const issuer = 'https://identity.invalid';
const actor = (subjectId: string): CallerContext => ({ kind: 'user', issuer, subjectId, traceId: `trace-${subjectId}` });
const acceptedAt = '2026-12-01T00:00:00.000Z';
const markedAt = '2026-12-04T00:00:00.000Z';
const window = { since: '2026-11-30T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' };
const target = { taskId: 'W-1', deliveryVersion: 1 };
const mark = { ...target, expectedVersion: 0, reason: '曾采纳但遗漏一条边界', evidence: '复测合成夹具' };
const databases: Db[] = [];

afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); migrateP1FalsePass(db); });
  for (const project of ['a', 'b']) db.run(`INSERT INTO projects
    (id, name, display_http_url, base_branch, repo_path, test_commands_json, protected_paths_json) VALUES (?, ?, ?, ?, ?, '[]', '[]')`,
  project, 'synthetic ' + project, 'local://fixture', 'main', '/fixture');
  for (const id of ['owner-a', 'owner-b', 'approver', 'assigned', 'viewer']) db.run('INSERT INTO auth_users VALUES (?, ?, ?, ?)', id, issuer, 'external-' + id, id);
  for (const [project, id, role] of [['a', 'owner-a', 'owner'], ['b', 'owner-b', 'owner'], ['a', 'approver', 'approver'], ['a', 'assigned', 'member'], ['a', 'viewer', 'viewer']] as const) {
    db.run('INSERT INTO p1_project_members (project_id, user_id, role) VALUES (?, ?, ?)', project, id, role);
  }
  const sha = '0'.repeat(40);
  const insertDelivery = (id: string, deliveryVersion: number, decision: string, reviewTime = acceptedAt) => {
    const evidence = `e-${id}-${deliveryVersion}`;
    db.run(`INSERT INTO evidence (id, task_id, delivery_version, plan_version_id, commit_sha, base_sha,
      tests_json, range_check, checks_json, replay_cmd, passed, created_at) VALUES (?, ?, ?, 'plan', ?, ?, '[]', 'pass', '[]', '', 1, ?)`,
    evidence, id, deliveryVersion, sha, sha, reviewTime);
    db.run(`INSERT INTO reviews (id, task_id, delivery_version, evidence_id, decision, scope_change, decided_by, decided_at)
      VALUES (?, ?, ?, ?, ?, 'none', 'synthetic-approver', ?)`, `r-${id}-${deliveryVersion}`, id, deliveryVersion, evidence, decision, reviewTime);
  };
  for (const [id, project, ref, assigned, root] of [['task-a', 'a', 'W-1', 'assigned', null], ['child-a', 'a', 'W-3', 'assigned', 'task-a'],
    ['task-b', 'b', 'W-2', 'owner-b', null], ['older-a', 'a', 'W-4', 'assigned', null]] as const) {
    db.run(`INSERT INTO tasks (id, public_number, title, goal, employee_id, project_id, state, branch, trace_id, budget_json,
      created_at, updated_at, responsible_user_id, root_task_id) VALUES (?, ?, 'work', 'goal', ?, ?, 'done', ?, 'trace', '{}', ?, ?, ?, ?)`,
    id, ref, id === 'child-a' ? 'other-employee' : 'employee', project, 'fixture/' + id, acceptedAt, acceptedAt, assigned, root);
    insertDelivery(id, 1, 'accept', id === 'older-a' ? '2026-11-01T00:00:00.000Z' : acceptedAt);
  }
  insertDelivery('task-a', 2, 'reject');
  insertDelivery('task-a', 3, 'partial');
  return { db, service: new P1FalsePass(db, new SqliteProjectAccess(db), () => markedAt) };
}

describe('A5 false-pass registration', () => {
  it('uses version zero as the first precondition, replays either action exactly once, and retains change history', () => {
    const { db, service } = fixture();
    const owner = actor('owner-a');
    const recorded = service.mark(owner, mark, 'first');
    expect(recorded).toEqual({ active: true, version: 1, actor: { kind: 'user', subjectId: owner.subjectId }, at: markedAt });
    expect(service.mark({ ...owner, traceId: 'retry' }, mark, 'first')).toEqual(recorded);
    expect(() => service.mark(owner, { ...mark, reason: 'changed request' }, 'first')).toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));
    expect(() => service.mark(owner, mark, 'stale')).toThrowError(expect.objectContaining({ code: 'version_conflict', details: { currentVersion: 1 } }));
    expect(() => service.mark(owner, { ...mark, expectedVersion: 1 }, 'duplicate-state')).toThrowError(expect.objectContaining({ code: 'conflict' }));

    const change = { ...target, expectedVersion: 1, reason: '复查证据后撤销' };
    expect(() => service.revoke(owner, { ...change, reason: ' ' }, 'revoke')).toThrowError(expect.objectContaining({ code: 'validation' }));
    const revoked = service.revoke(actor('approver'), change, 'revoke');
    expect(revoked).toMatchObject({ active: false, version: 2, actor: { subjectId: 'approver' } });
    expect(service.revoke(actor('approver'), change, 'revoke')).toEqual(revoked);
    expect(() => service.revoke(owner, { ...change, expectedVersion: 2 }, 'second-revoke')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    expect(service.mark(actor('assigned'), { ...mark, expectedVersion: 2 }, 'later')).toMatchObject({ active: true, version: 3 });
    expect(service.revoke(actor('approver'), change, 'revoke')).toEqual(revoked);

    expect(service.history(actor('viewer'), target)).toMatchObject([
      { active: true, version: 3, reason: mark.reason, evidence: mark.evidence },
      { active: false, version: 2, reason: change.reason, evidence: null },
      { active: true, version: 1, reason: mark.reason, evidence: mark.evidence },
    ]);
    const audit = db.all(`SELECT project_id, actor_subject_id, action, target_id, target_version, summary FROM audit_log ORDER BY id`);
    expect(audit).toMatchObject([
      { project_id: 'a', actor_subject_id: 'owner-a', action: 'delivery.false_pass.mark', target_id: 'r-task-a-1', target_version: 1 },
      { project_id: 'a', actor_subject_id: 'approver', action: 'delivery.false_pass.revoke', target_id: 'r-task-a-1', target_version: 2 },
      { project_id: 'a', actor_subject_id: 'assigned', action: 'delivery.false_pass.mark', target_id: 'r-task-a-1', target_version: 3 },
    ]);
    expect(JSON.stringify(audit)).not.toContain(mark.evidence);
    expect(JSON.stringify(audit)).not.toContain(mark.reason);
  });

  it('requires current decision rights and a specifically accepted version, including on replay', () => {
    const { db, service } = fixture();
    const owner = actor('owner-a');
    expect(() => service.mark(actor('owner-b'), mark, 'outside')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => service.history(actor('owner-b'), target)).toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => service.mark(actor('viewer'), mark, 'viewer')).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    for (const deliveryVersion of [2, 3]) {
      expect(() => service.mark(owner, { ...mark, deliveryVersion }, 'unaccepted')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    }
    expect(() => service.mark(owner, { ...mark, deliveryVersion: 4 }, 'absent')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => service.mark(owner, { ...mark, evidence: ' ' }, 'blank-evidence')).toThrowError(expect.objectContaining({ code: 'validation' }));
    service.mark(actor('approver'), mark, 'valid');
    db.run("DELETE FROM p1_project_members WHERE project_id = 'a' AND user_id = 'approver'");
    expect(() => service.mark(actor('approver'), mark, 'valid')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(service.history(owner, target)).toHaveLength(1);
  });

  it('rolls back current state and idempotency history if the audit cannot be committed', () => {
    const { db, service } = fixture();
    const caller = actor('owner-a');
    db.exec(`CREATE TRIGGER fail_false_pass_audit BEFORE INSERT ON audit_log
      WHEN NEW.action = 'delivery.false_pass.mark' BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;`);
    expect(() => service.mark(caller, mark, 'again')).toThrow('synthetic audit failure');
    expect(db.get('SELECT * FROM p1_false_pass_marks')).toBeUndefined();
    expect(service.history(caller, target)).toEqual([]);
    db.exec('DROP TRIGGER fail_false_pass_audit');
    expect(service.mark(caller, mark, 'again').version).toBe(1);
  });

  it('counts current marks by acceptance window and visible project, collapsing roots without exposing narratives', () => {
    const { db, service } = fixture();
    const owner = actor('owner-a');
    service.mark(owner, mark, 'root');
    service.mark(owner, { ...mark, taskId: 'W-3' }, 'child');
    service.mark(owner, { ...mark, taskId: 'W-4' }, 'old');
    service.mark(actor('owner-b'), { ...mark, taskId: 'W-2' }, 'separate');
    const a = queryFalsePassMetrics(db, ['a'], window);
    expect(a).toMatchObject({ workItemCount: 1, deliveryVersionCount: 2, truncated: false, deliveries: [
      { projectId: 'a', taskId: 'child-a', rootTaskId: 'task-a', deliveryVersion: 1, acceptedAt },
      { projectId: 'a', taskId: 'task-a', rootTaskId: 'task-a', deliveryVersion: 1, acceptedAt },
    ] });
    expect(JSON.stringify(a)).not.toContain(mark.evidence);
    expect(queryFalsePassMetrics(db, ['a', 'b', 'a'], window)).toMatchObject({ workItemCount: 2, deliveryVersionCount: 3 });
    expect(queryFalsePassMetrics(db, [], window)).toMatchObject({ workItemCount: 0, deliveryVersionCount: 0, deliveries: [] });
    expect(queryFalsePassMetrics(db, ['a'], { ...window, employeeId: 'employee' })).toMatchObject({ workItemCount: 1, deliveryVersionCount: 1 });
    db.run("UPDATE tasks SET root_task_id = 'task-b' WHERE id = 'child-a'");
    expect(queryFalsePassMetrics(db, ['a'], window)).toMatchObject({ workItemCount: 2, deliveries: [{ rootTaskId: 'child-a' }, { rootTaskId: 'task-a' }] });
    service.revoke(owner, { ...target, taskId: 'W-3', expectedVersion: 1, reason: '已撤销' }, 'revoke-child');
    expect(queryFalsePassMetrics(db, ['a', 'b'], window)).toMatchObject({ workItemCount: 2, deliveryVersionCount: 2 });
  });
});
