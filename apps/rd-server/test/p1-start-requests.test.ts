import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallerContext, ExecutionCommand, ExecutionReceipt } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth';
import { openDatabase, type Db } from '../src/db';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { migrateP1StartRequests, P1StartRequests } from '../src/p1/start-requests';

const at = '2026-12-01T12:00:00.000Z';
const caller = (subjectId: string): CallerContext => ({ kind: 'user', issuer: 'https://id.example.test', subjectId, traceId: subjectId + '-trace' });
const input = { goal: 'Change a synthetic work item', requestId: 'client-request', projectId: 'a', employeeId: 'employee-a',
  workKind: 'code', runnerPref: 'auto' } as const;
const databases: Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1StartRequests(db);
    for (const project of ['a', 'b']) {
      db.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES (?,?,?,?,?,?,?)',
        project, project, 'local://test', 'main', '/fixture', '[]', '[]');
      db.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', 'employee-' + project, project, at);
    }
    for (const [id, role, project] of [['first', 'owner', 'a'], ['second', 'member', 'a'], ['viewer', 'viewer', 'a'], ['other', 'owner', 'b']]) {
      db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', id!, caller(id!).issuer, id!, id!);
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project!, id!, role!);
    }
  });
  const access = new SqliteProjectAccess(db);
  const create = vi.fn((tx: Db, body: { projectId: string; goal: string }, actor: CallerContext) => {
    expect(tx).toBe(db);
    expect(tx.raw.isTransaction).toBe(true);
    const taskId = 'task-' + actor.subjectId;
    tx.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,base_sha,trace_id,budget_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      taskId, 'W-' + actor.subjectId, body.goal, body.goal, 'employee-' + body.projectId, body.projectId, 'queued', 'fixture/' + taskId, 'a'.repeat(40), 'trace', '{}', at, at);
    return { taskId, executionSpecId: 'spec-' + actor.subjectId };
  });
  const dispatch = vi.fn(async (_command: ExecutionCommand): Promise<ExecutionReceipt> => { throw new Error('response lost'); });
  const reconcile = vi.fn(async (operationId: string): Promise<ExecutionReceipt> => ({ operationId, traceId: caller('first').traceId, updatedAt: at,
    state: 'succeeded', result: { executionId: 'execution', workSandboxRef: 'sandbox' } }));
  const applyResult = vi.fn((tx: Db, command: ExecutionCommand, receipt: ExecutionReceipt) => {
    expect(tx.raw.isTransaction).toBe(true);
    if (receipt.state === 'failed' || receipt.state === 'succeeded') {
      tx.run('UPDATE tasks SET state=? WHERE id=?', receipt.state === 'failed' ? 'failed' : 'running', command.taskId);
    }
  });
  const service = () => new P1StartRequests(db, access, {
    prepareTask: async (body, actor) => tx => create(tx, body, actor), applyResult, port: { dispatch, reconcile }, now: () => at,
  });
  return { db, create, dispatch, reconcile, applyResult, service };
}

describe('P1 project-scoped dispatch', () => {
  it('checks project and associated employee scope before creation and scopes replay to the current actor', async () => {
    const { db, create, dispatch, service } = fixture();
    const start = service();
    await expect(start.start(caller('other'), input, 'key')).rejects.toThrowError(expect.objectContaining({ code: 'not_found' }));
    await expect(start.start(caller('viewer'), input, 'key')).rejects.toThrowError(expect.objectContaining({ code: 'forbidden' }));
    await expect(start.start(caller('first'), { ...input, memberEmployeeIds: ['employee-b'] }, 'key')).rejects
      .toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(create).not.toHaveBeenCalled();
    const first = await start.start(caller('first'), input, 'key');
    expect(await start.start(caller('first'), input, 'key')).toEqual(first);
    expect(await start.start(caller('first'), input, 'another-key')).toEqual(first);
    await expect(start.start(caller('first'), { ...input, goal: 'changed' }, 'key')).rejects.toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));
    expect((await start.start(caller('second'), input, 'key')).operationId).not.toBe(first.operationId);
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.get('SELECT created_by_user_id,responsible_user_id,initiator_user_id FROM tasks WHERE id=?', first.task.id))
      .toEqual({ created_by_user_id: 'first', responsible_user_id: 'first', initiator_user_id: 'first' });
    expect(db.all("SELECT actor_subject_id FROM audit_log WHERE action='task.create' ORDER BY id"))
      .toEqual([{ actor_subject_id: 'first' }, { actor_subject_id: 'second' }]);
  });

  it('rechecks membership before dispatch and resolves an ambiguous external receipt only by operation id', async () => {
    const { db, service, dispatch, reconcile, applyResult } = fixture();
    const start = service();
    const first = await start.start(caller('first'), input, 'key');
    const second = await start.start(caller('second'), input, 'key');
    db.run("DELETE FROM p1_project_members WHERE user_id='second'");
    await expect(start.start(caller('second'), input, 'key')).rejects.toThrowError(expect.objectContaining({ code: 'not_found' }));
    await start.drain();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ operationId: first.operationId, taskId: first.task.id }));
    expect(db.get('SELECT state FROM p1_start_operations WHERE operation_id=?', second.operationId)).toEqual({ state: 'failed' });
    await service().drain();
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(first.operationId);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(db.get('SELECT state FROM tasks WHERE id=?', first.task.id)).toEqual({ state: 'running' });
    const duplicate = await reconcile(first.operationId);
    expect(start.applyExecutionResult(first.operationId, duplicate)).toEqual(duplicate);
    expect(applyResult).toHaveBeenCalledTimes(2);
  });

  it('dispatches the next queued task while an earlier task keeps returning the same running receipt', async () => {
    const { db, service, dispatch, reconcile } = fixture();
    const start = service();
    const first = await start.start(caller('first'), input, 'key');
    const running: ExecutionReceipt = { operationId: first.operationId, traceId: caller('first').traceId, updatedAt: at, state: 'running' };
    dispatch.mockResolvedValueOnce(running);
    reconcile.mockResolvedValueOnce(running);
    await start.drain(1);
    const second = await start.start(caller('second'), input, 'key');
    db.run('UPDATE p1_start_operations SET updated_at=? WHERE operation_id=?', '2026-12-01T10:00:00.000Z', first.operationId);
    db.run('UPDATE p1_start_operations SET updated_at=? WHERE operation_id=?', '2026-12-01T11:00:00.000Z', second.operationId);
    await start.drain(1);
    await start.drain(1);
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(first.operationId);
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ operationId: second.operationId }));
  });
});
