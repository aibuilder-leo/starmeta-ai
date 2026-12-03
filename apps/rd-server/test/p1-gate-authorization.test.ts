import { afterEach, describe, expect, it, vi } from 'vitest';
import { gateActionDigest, type CallerContext, type GateAction } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { migrateP1GateDecisions, P1GateDecisions, type P1GateDecisionsOptions, type P1GateTransition } from '../src/p1/gate-decisions';
import { migrateProjectAccess, ProjectMemberships, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';

const at = '2026-12-01T12:00:00.000Z';
const issuer = 'https://identity.invalid';
const projectId = 'project-a';
const taskId = 'task-a';
const gateId = 'gate-a';
const gate = { kind: 'gate', projectId, taskId, resourceId: gateId } as const;
const principal = (subjectId: string, overrides?: Partial<CallerContext>): CallerContext => ({
  kind: 'user', subjectId, issuer, traceId: 'gate-' + subjectId, ...overrides,
});
const databases: Db[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.raw.close();
});

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    for (const id of ['project-a', 'project-b']) {
      db.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,membership_version) VALUES (?,?,?,?,?,?,?,?)',
        id, id, 'local://fixture', 'main', '/fixture', '[]', '[]', 1);
    }
    for (const [id, role, project] of [
      ['owner', 'owner', 'project-a'], ['approver', 'approver', 'project-a'],
      ['member', 'member', 'project-a'], ['viewer', 'viewer', 'project-a'], ['other-owner', 'owner', 'project-b'],
    ] as const) {
      db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', id, issuer, 'sub-' + id, id);
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project, id, role);
    }
    for (const [id, project, who, number] of [
      ['task-a', 'project-a', 'owner', 'W-1'], ['task-b', 'project-b', 'other-owner', 'W-2'],
    ] as const) {
      db.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,wait_reason,branch,trace_id,budget_json,created_at,updated_at,responsible_user_id,initiator_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, number, 'work', 'goal', 'employee', project, 'waiting', 'gate', 'fixture', 'trace', '{}', at, at, who, who);
      const planId = 'plan-' + id;
      db.run(`INSERT INTO plan_versions(id,task_id,version,goal,context_json,stages_json,acceptance_json,allowed_paths_json,forbidden_json,delivery,plan_hash,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, planId, id, 1, 'goal', '{}', '[]', '[]', '[]', '[]', 'diff', 'plan', 'published');
      db.run('UPDATE tasks SET plan_version_id=? WHERE id=?', planId, id);
    }
    for (const [id, task, who] of [
      ['gate-a', 'task-a', 'owner'], ['gate-b', 'task-b', 'other-owner'], ['gate-unknown', 'task-a', null],
    ] as const) {
      const action: GateAction = { kind: 'dependency', manager: 'pnpm', changes: [{ name: id, to: '1.0.0' }] };
      db.run('INSERT INTO gates(id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at,initiator_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        id, task, 'dependency_change', 1, 'plan', gateActionDigest(action), JSON.stringify(action), '{}', 'pending', at, who);
    }
    migrateP1GateDecisions(db);
    db.exec('CREATE TABLE fixture_gate_outbox(gate_id TEXT PRIMARY KEY, action_digest TEXT NOT NULL)');
  });
  const access = new SqliteProjectAccess(db);
  return { db, access, members: new ProjectMemberships(db, access, () => at) };
}

describe('P1 A2 gate approval authorization', () => {
  it('resolves task operations against the current assignee and project owner on each request', () => {
    const { access, db } = fixture();
    db.run("UPDATE tasks SET responsible_user_id='member' WHERE id='task-a'");
    for (const id of ['member', 'owner']) expect(access.requireTaskOperator(principal(id), 'W-1').id).toBe('task-a');
    for (const id of ['approver', 'viewer']) {
      expect(() => access.requireTaskOperator(principal(id), 'task-a')).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    }
    expect(() => access.requireTaskOperator(principal('other-owner'), 'task-a')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    db.run("UPDATE tasks SET responsible_user_id='approver' WHERE id='task-a'");
    expect(access.requireTaskOperator(principal('approver'), 'task-a').id).toBe('task-a');
    expect(() => access.requireTaskOperator(principal('member'), 'task-a')).toThrowError(expect.objectContaining({ code: 'forbidden' }));
  });
  it('requires a different human with approval authority on the project owning the exact gate and task', () => {
    const { access } = fixture();
    const requireApproval = (caller: CallerContext) => access.require(caller, 'approve_gate', gate);
    expect(requireApproval(principal('approver'))).toEqual({ projectId, role: 'approver' });
    for (const id of ['owner', 'member', 'viewer']) {
      expect(() => requireApproval(principal(id))).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    }
    for (const caller of [
      principal('other-owner'), principal('approver', { issuer: 'https://other.invalid' }),
      principal('approver', { kind: 'service' }), principal('approver', { kind: 'local' }),
    ]) {
      expect(() => requireApproval(caller)).toThrowError(expect.objectContaining({ code: 'not_found' }));
    }
    expect(() => access.require(principal('approver'), 'approve_gate', { ...gate, resourceId: 'gate-b' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => access.require(principal('other-owner'), 'approve_gate', { ...gate, projectId: 'project-b', resourceId: 'gate-b' }))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => access.require(principal('approver'), 'approve_gate', { projectId, kind: 'task', taskId }))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
  });

  it('leaves unknown historical initiators fenced and does not reinterpret an existing gate after a transfer', () => {
    const { access, members, db } = fixture();
    members.assign(principal('owner'), taskId, { userId: 'approver', expectedVersion: 1 });
    expect(access.task(taskId).responsible_user_id).toBe('approver');
    expect(db.get('SELECT initiator_user_id FROM gates WHERE id=?', gateId)).toMatchObject({ initiator_user_id: 'owner' });
    expect(() => access.require(principal('owner'), 'approve_gate', gate))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(access.require(principal('approver'), 'approve_gate', gate).role).toBe('approver');
    expect(() => access.require(principal('approver'), 'approve_gate', { ...gate, resourceId: 'gate-unknown' }))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
  });

  it('rechecks permission inside the write transaction and rolls back the audit with a failed change', () => {
    const { access, members, db } = fixture();
    const reviewer = principal('approver');
    const record = vi.fn(() => recordP1Audit(db, reviewer, {
      projectId, taskId, action: 'gate.decide', targetType: 'gate', targetId: gateId, version: 1, summary: '测试审批',
    }, at));
    const approve = (afterWrite: () => void = () => undefined) => db.tx(() => {
      access.require(reviewer, 'approve_gate', gate);
      record();
      db.run("UPDATE gates SET state='approved', decided_by=? WHERE id=?", reviewer.subjectId, gateId);
      afterWrite();
    });
    const state = () => db.get('SELECT state, decided_by FROM gates WHERE id=?', gateId);
    const audit = () => db.all("SELECT actor_subject_id,target_id FROM audit_log WHERE action='gate.decide'");

    expect(() => approve(() => { throw new Error('fixture write failed'); })).toThrow('fixture write failed');
    expect(state()).toMatchObject({ state: 'pending', decided_by: null });
    expect(audit()).toEqual([]);

    expect(access.require(reviewer, 'approve_gate', gate).role).toBe('approver');
    members.put(principal('owner'), projectId, reviewer.subjectId, { role: 'viewer', expectedVersion: 1 });
    const write = vi.fn();
    record.mockClear();
    expect(() => approve(write)).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(record).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ state: 'pending', decided_by: null });
    expect(audit()).toEqual([]);

    members.put(principal('owner'), projectId, reviewer.subjectId, { role: 'approver', expectedVersion: 2 });
    approve();
    expect(state()).toMatchObject({ state: 'approved', decided_by: reviewer.subjectId });
    expect(audit()).toEqual([{ actor_subject_id: reviewer.subjectId, target_id: gateId }]);
  });
});

const accept = { expectedVersion: 1, decision: 'approve' } as const;
const reject = { expectedVersion: 1, decision: 'reject', note: '保持原范围' } as const;

function decisionsFixture() {
  const data = fixture();
  const apply = vi.fn<P1GateTransition>((db, input) => {
    const changed = db.run("UPDATE tasks SET state='running',wait_reason=NULL,version=version+1 WHERE id=? AND project_id=? AND version=?",
      input.taskId, input.projectId, input.request.expectedVersion);
    if (changed.changes !== 1) throw new Error('fixture workflow version drift');
    db.run('INSERT INTO fixture_gate_outbox(gate_id,action_digest) VALUES (?,?)', input.gateId, input.actionDigest);
    return input.request.expectedVersion + 1;
  });
  const decisions = new P1GateDecisions(data.db, data.access, { apply, now: () => at });
  return { ...data, apply, decisions };
}

describe('P1 transactional gate decisions', () => {
  it('freezes the task initiator for new gates while retaining historical unknown initiators', () => {
    const { db, members, access } = fixture();
    const action: GateAction = { kind: 'dependency', manager: 'pnpm', changes: [{ name: 'new-fixture', to: '1.0.0' }] };
    const create = (id: string, initiator?: string) => db.run(`
      INSERT INTO gates(id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at,initiator_user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, taskId, 'dependency_change', 1, 'plan', gateActionDigest(action), JSON.stringify(action), '{}', 'pending', at, initiator ?? null);
    expect(() => create('gate-invalid', 'approver')).toThrow('p1_gate_initiator_mismatch');
    create('gate-new');
    expect(db.get('SELECT initiator_user_id FROM gates WHERE id=?', 'gate-new')).toMatchObject({ initiator_user_id: 'owner' });
    expect(db.get('SELECT initiator_user_id FROM gates WHERE id=?', 'gate-unknown')).toMatchObject({ initiator_user_id: null });
    members.assign(principal('owner'), taskId, { userId: 'approver', expectedVersion: 1 });
    expect(() => db.run('UPDATE gates SET initiator_user_id=? WHERE id=?', 'approver', 'gate-new')).toThrow('p1_gate_initiator_immutable');
    expect(() => db.run('UPDATE tasks SET initiator_user_id=? WHERE id=?', 'approver', taskId)).toThrow('p1_task_initiator_immutable');
    expect(access.task(taskId)).toMatchObject({ initiator_user_id: 'owner', responsible_user_id: 'approver' });
  });

  it('records one authorized decision, actor, and queued transition while requiring current permission for replays', () => {
    const { db, decisions, apply, members } = decisionsFixture();
    const reviewer = principal('approver');
    expect(() => decisions.decide(principal('owner'), 'W-1', gateId, accept, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(() => decisions.decide(principal('owner'), 'W-1', gateId, reject, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(() => decisions.decide(principal('other-owner'), 'W-1', gateId, accept, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => decisions.decide(reviewer, 'W-1', 'gate-b', accept, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(apply).not.toHaveBeenCalled();

    const receipt = decisions.decide(reviewer, 'W-1', gateId, accept, 'retry');
    expect(receipt).toEqual({ taskId, gateId, state: 'approved', decidedBy: 'approver', decidedAt: at, version: 2 });
    expect(apply).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith(db, expect.objectContaining({
      caller: reviewer, taskId, gateId, projectId, planId: 'plan-task-a', planHash: 'plan', epoch: 1, request: accept,
      action: { kind: 'dependency', manager: 'pnpm', changes: [{ name: gateId, to: '1.0.0' }] },
    }));
    expect(db.get('SELECT state, decided_by, decided_via FROM gates WHERE id=?', gateId))
      .toEqual({ state: 'approved', decided_by: 'approver', decided_via: 'web' });
    expect(db.all('SELECT gate_id,action_digest FROM fixture_gate_outbox')).toHaveLength(1);
    expect(db.all("SELECT actor_subject_id,project_id,target_id FROM audit_log WHERE action='gate.decide'"))
      .toEqual([{ actor_subject_id: 'approver', project_id: projectId, target_id: gateId }]);
    db.run('UPDATE tasks SET lease_epoch=2,plan_version_id=NULL WHERE id=?', taskId);
    expect(decisions.decide(reviewer, taskId, gateId, accept, 'retry')).toEqual(receipt);
    expect(() => decisions.decide(reviewer, taskId, gateId, reject, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));
    expect(() => decisions.decide(reviewer, taskId, gateId, accept, 'another-request'))
      .toThrowError(expect.objectContaining({ code: 'version_conflict' }));
    members.put(principal('owner'), projectId, 'approver', { role: 'viewer', expectedVersion: 1 });
    expect(() => decisions.decide(reviewer, taskId, gateId, accept, 'retry'))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(apply).toHaveBeenCalledOnce();
  });

  it('rejects stale epochs, foreign or draft plans, and altered actions before starting a transition', () => {
    const { db, decisions, apply } = decisionsFixture();
    const decide = () => decisions.decide(principal('approver'), taskId, gateId, accept, 'validate');
    const stale = () => expect(decide).toThrowError(expect.objectContaining({ code: 'version_conflict' }));
    db.run('UPDATE tasks SET lease_epoch=2 WHERE id=?', taskId);
    stale();
    db.run('UPDATE tasks SET lease_epoch=1,plan_version_id=? WHERE id=?', 'plan-task-b', taskId);
    stale();
    db.run('UPDATE tasks SET plan_version_id=? WHERE id=?', 'plan-task-a', taskId);
    db.run("UPDATE plan_versions SET status='draft' WHERE id='plan-task-a'");
    stale();
    db.run("UPDATE plan_versions SET status='published' WHERE id='plan-task-a'");
    db.run('UPDATE gates SET action_json=? WHERE id=?',
      JSON.stringify({ kind: 'dependency', manager: 'pnpm', changes: [{ name: 'fixture-other', to: '1.0.0' }] }), gateId);
    expect(decide).toThrowError(expect.objectContaining({ code: 'conflict' }));
    expect(apply).not.toHaveBeenCalled();
    expect(db.all('SELECT gate_id FROM p1_gate_decision_requests')).toEqual([]);
  });

  it('requires a synchronous workflow transition and rolls all rows back on a failed handoff', () => {
    const { db, decisions, apply, access } = decisionsFixture();
    const reviewer = principal('approver');
    const decide = () => decisions.decide(reviewer, taskId, gateId, reject, 'fail-then-retry');
    expect(() => new P1GateDecisions(db, access, {} as P1GateDecisionsOptions)).toThrow('p1_gate_transition_required');
    apply.mockReturnValueOnce(2);
    expect(decide).toThrowError(expect.objectContaining({ code: 'conflict' }));
    apply.mockImplementationOnce((transaction, input) => {
      transaction.run('INSERT INTO fixture_gate_outbox(gate_id,action_digest) VALUES (?,?)', input.gateId, input.actionDigest);
      throw new Error('fixture transition failed');
    });
    expect(decide).toThrow('fixture transition failed');
    expect(db.get('SELECT state, decided_by FROM gates WHERE id=?', gateId)).toEqual({ state: 'pending', decided_by: null });
    expect(db.all('SELECT * FROM fixture_gate_outbox')).toEqual([]);
    expect(db.all('SELECT gate_id FROM p1_gate_decision_requests')).toEqual([]);
    expect(db.all("SELECT id FROM audit_log WHERE action='gate.decide'")).toEqual([]);
    expect(decide()).toMatchObject({ state: 'rejected', decidedBy: reviewer.subjectId, version: 2 });
    expect(db.get('SELECT decision_note FROM gates WHERE id=?', gateId)).toEqual({ decision_note: reject.note });
  });
});
