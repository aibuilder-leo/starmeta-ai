import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateEmployeeV3Body, requestHash } from '@starmeta-ai/contracts/rd';
import { expect, it, vi } from 'vitest';
import { createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { p1ChildBinding } from '../src/p1/child-execution';
import * as childExecutions from '../src/p1/child-execution';
import { isP1BoundRun } from '../src/p1/run-authority';
import { createWritableP1 } from '../src/p1/writable';
import type { P1StartRequests } from '../src/p1/start-requests';
import type { P1TaskActions } from '../src/p1/task-actions';
import { FakePublisher } from '../src/publisher';
import { FakeRuntime, type AgentRuntime } from '../src/runtime';
import { acknowledgeCloud, removeTestDir } from './helpers';

it('delivers dependent company child candidates through isolated sandboxes and publishes one verified root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-child-company-'));
  const issuer = 'https://id.example.test';
  const origin = 'https://rd.example.test';
  const publisher = new FakePublisher();
  const fake = new FakeRuntime();
  const observed: string[] = [];
  let failUpstream = false;
  const runtime: AgentRuntime = {
    id: 'fake', async run(context) {
      if (failUpstream && context.nodeType === 'execute' && context.snapshot.goal === '实现后端子任务') throw new Error('test_upstream_failure');
      if (context.snapshot.goal === '实现测试子任务' && context.nodeType === 'understand') {
        expect(context.sandbox).toBeDefined();
        expect(existsSync(join(context.cwd!, 'src/starmate-note.txt'))).toBe(true);
        observed.push(context.snapshot.baseSha!);
      }
      const result = await fake.run(context);
      if (result.type === 'plan' && result.plan.children?.length) {
        result.plan.children[1]!.dependsOn = ['backend'];
        // Put the blocked child first so its queued state survives the first complete drain.
        result.plan.children.reverse();
      }
      return result;
    }
  };
  let starts!: P1StartRequests;
  let actions!: P1TaskActions;
  const writable = createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({
      repository, publicOrigin: origin,
      challengeKeys: { activeId: 'test', keys: { test: Buffer.alloc(32, 3) } }, csrfKeys: { activeId: 'test', keys: { test: Buffer.alloc(32, 4) } },
      oidc: { async authorize() { throw new Error('unused'); }, async exchange() { throw new Error('unused'); } },
    }),
  });
  const reopen = () => openServer(dir, {
    runtime, publisher, p1: {
      ...writable, http(db, cp) {
        const options = writable.http(db, cp);
        starts = options.start!;
        actions = options.taskActions!;
        return options;
      }
    }
  });
  let server = reopen();
  try {
    await server.ready;
    const authRepository = new SqliteAuthRepository(server.cp.store.database);
    authRepository.issueSession({ issuer, sub: 'owner', displayName: 'Owner' }, 'fallback', {
      tokenHash: 'child-session-hash', csrfKeyId: 'test', expiresAt: '2030-01-01T00:00:00Z',
    }, undefined, new Date().toISOString());
    acknowledgeCloud(server);
    const employee = await server.cp.createEmployee(CreateEmployeeV3Body.parse({
      requestId: 'hire-tree', name: '研发员工',
      responsibility: '研发', skills: ['code'], projectIds: ['prj_demo']
    }), 'hire-tree');
    const owner = authRepository.findSession('child-session-hash', new Date().toISOString())!;
    const start = await starts.start({ kind: 'user', issuer, subjectId: owner.userId, traceId: 'child-test' },
      { requestId: 'tree', employeeId: employee.body.employee.id, projectId: 'prj_demo', goal: '【并行】带依赖的企业交付', workKind: 'code', runnerPref: 'auto' }, 'tree');
    await starts.drain();
    const pending = server.cp.store.children(start.task.id).find(child => child.child_key === 'tests')!;
    expect(pending).toMatchObject({ state: 'queued', queue_reason: '等待前置子任务 backend 完成交付' });
    expect(server.cp.store.v3.sandboxesForTask(pending.id)).toHaveLength(0);
    // The process can disappear after dispatch commits the lock and state, before drive
    // has recorded its first attempt. Keep the actual dispatch transaction in this test.
    const originalRun = server.cp.store.openRun(pending.id).id;
    const drive = vi.spyOn(server.cp as unknown as { drive(taskId: string, epoch: number): Promise<void> }, 'drive')
      .mockResolvedValueOnce(undefined);
    await server.cp.reconcileP1Children();
    drive.mockRestore();
    expect(server.cp.store.mustTask(pending.id)).toMatchObject({ state: 'understanding', lease_owner: 'queued' });
    expect(server.cp.store.database.all('SELECT id FROM attempts WHERE run_id=?', originalRun)).toHaveLength(0);
    await server.release();
    server = reopen();
    await server.ready;
    for (let i = 0; i < 3; i++) await server.cp.reconcileP1Children();
    await starts.drain();
    await expect.poll(() => server.cp.store.mustTask(start.task.id).state, { timeout: 5000 }).toBe('review');
    const children = server.cp.store.children(start.task.id);
    expect(children.map(c => c.state)).toEqual(['done', 'done']);
    const first = children.find(c => c.child_key === 'backend')!;
    const second = children.find(c => c.child_key === 'tests')!;
    expect(observed).toEqual([server.cp.store.latestEvidence(first.id)!.commit_sha]);
    expect(second.base_sha).toBe(observed[0]);
    expect(server.cp.store.listRuns(second.id).map(run => run.id)).toEqual([originalRun]);
    for (const child of children) {
      const boxes = server.cp.store.v3.sandboxesForTask(child.id);
      expect(boxes.filter(box => box.purpose === 'work')).toHaveLength(1);
      expect(boxes.filter(box => box.purpose === 'verify')).toMatchObject([{ state: 'released' }]);
    }
    expect(publisher.size).toBe(1);
    expect(server.cp.store.latestEvidence(start.task.id)?.passed).toBe(1);
    const db = server.cp.store.database;
    const secondRun = server.cp.store.listRuns(second.id)[0]!;
    expect(p1ChildBinding(db, second.id, secondRun.id)?.parentTaskId).toBe(start.task.id);
    db.run('UPDATE p1_child_executions SET dependencies_json=? WHERE child_run_id=?', '[]', secondRun.id);
    expect(p1ChildBinding(db, second.id, secondRun.id)).toBeUndefined();

    // Reconstruct the v11 enqueue format, which had the same root plan and child lineage
    // but stored a local backend and no human, child operation or workspace side effects.
    const legacy = vi.spyOn(childExecutions, 'bindP1Child').mockImplementation((childDb, parent, _runId, child) => {
      childDb.run(`UPDATE tasks SET runtime_binding_json=json_set(runtime_binding_json,'$.workspaceBackend','local'),
        request_hash=? WHERE id=?`, requestHash({
        goal: child.goal, employeeId: parent.employee_id, projectId: parent.project_id,
        taskKind: parent.task_kind, requestId: child.request_id
      }), child.id);
    });
    failUpstream = true;
    const blocked = await starts.start({ kind: 'user', issuer, subjectId: owner.userId, traceId: 'blocked-test' },
      { requestId: 'blocked', employeeId: employee.body.employee.id, projectId: 'prj_demo', goal: '【并行】处理前置失败', workKind: 'code', runnerPref: 'auto' }, 'blocked');
    await starts.drain();
    legacy.mockRestore();
    childExecutions.migrateP1ChildExecutions(db, isP1BoundRun);
    const legacyTasks = server.cp.store.children(blocked.task.id);
    expect(legacyTasks.every(child => child.queue_reason?.includes('旧版子任务'))).toBe(true);
    // If just one child may have started, preserve the whole tree for inspection.
    db.run(`INSERT INTO external_ops(op_id,task_id,kind,request_hash,idempotency_key,state,created_at,updated_at)
      VALUES ('fixture-receipt',?,'push','fixture','fixture-receipt','unknown',?,?)`,
      legacyTasks[1]!.id, new Date().toISOString(), new Date().toISOString());
    await server.cp.reconcileP1Children();
    expect(db.all('SELECT * FROM p1_child_executions WHERE root_task_id=?', blocked.task.id)).toHaveLength(0);
    db.run("DELETE FROM external_ops WHERE op_id='fixture-receipt'");
    await server.cp.reconcileP1Children();
    await server.cp.reconcileP1Children();
    expect(db.all('SELECT * FROM p1_child_executions WHERE root_task_id=?', blocked.task.id)).toHaveLength(2);
    const waiting = server.cp.store.children(blocked.task.id).find(child => child.child_key === 'tests')!;
    expect(waiting.state).toBe('queued');
    expect(waiting.queue_reason).toContain('前置子任务 backend 缺少已验证的交付');
    expect(server.cp.store.v3.sandboxesForTask(waiting.id)).toHaveLength(0);
    expect(observed).toHaveLength(1);
    expect(publisher.size).toBe(1);
    const failed = server.cp.store.children(blocked.task.id).find(child => child.child_key === 'backend')!;
    const retry = actions.retry({ kind: 'user', issuer, subjectId: owner.userId, traceId: 'retry-child' },
      failed.id, { expectedVersion: failed.version }, 'retry-child');
    await server.cp.reconcileP1Children();
    expect(server.cp.store.mustTask(failed.id).state).toBe('queued');
    expect(db.all('SELECT id FROM attempts WHERE run_id=?', retry.runId)).toHaveLength(0);
    failUpstream = false;
    await actions.drain(retry.operationId);
    expect(db.all('SELECT id FROM attempts WHERE run_id=?', retry.runId).length).toBeGreaterThan(0);
  } finally { vi.restoreAllMocks(); await server.release(); removeTestDir(dir); }
}, 120_000);
