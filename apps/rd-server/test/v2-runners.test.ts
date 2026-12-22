import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { canonicalJson, CreateTriggerBody, ExecutionSpec, FireTriggerBody, knowledgeHitHash, makeKnowledgeHit, sha256 } from '@starmeta-ai/contracts/rd';
import { Db } from '../src/db';
import { migrateRdConfiguration, migrateV2Sessions, migrateV3Triggers, migrateV4Runners } from '../src/migrations';
import { exportBundle } from '../src/runners/bundle';
import { FakeRemoteClient } from '../src/runners/fake-remote';
import { AgentKitClient } from '../src/runners/agentkit';
import { makeExecutionInput } from '../src/runners/input';
import { SCHEMA } from '../src/schema';
import { Workspace } from '../src/workspace';
import { FakeRuntime, type AgentRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { gitOk } from '../src/git';
import { openServer } from '../src/boot';
import { hire, removeTestDir, tempServer } from './helpers';

describe('v5 runner migration', () => {
  it('backs up populated v4 data before migrating once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-migration-')); const raw = new DatabaseSync(join(dir, 'old.sqlite')); const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db); migrateV2Sessions(db); migrateV3Triggers(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      migrateV4Runners(db); migrateV4Runners(db);
      expect(db.all<{ name: string }>('PRAGMA table_info(attempts)').map((column) => column.name)).toContain('runner_id');
      const backups = readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v5-'));
      expect(backups).toHaveLength(1);
      const backup = new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true });
      try {
        expect(backup.prepare("SELECT id FROM employees WHERE id = 'emp'").get()).toMatchObject({ id: 'emp' });
        expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'execution_handles'").get()).toBeUndefined();
      } finally { backup.close(); }
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('rolls back schema changes on migration failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-migration-fail-')); const raw = new DatabaseSync(join(dir, 'old.sqlite')); const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db); migrateV2Sessions(db); migrateV3Triggers(db);
      db.exec('CREATE TABLE execution_handles(id TEXT PRIMARY KEY)');
      expect(() => migrateV4Runners(db)).toThrow();
      expect(db.get('SELECT version FROM schema_migrations WHERE version = 5')).toBeUndefined();
      expect(db.all<{ name: string }>('PRAGMA table_info(attempts)').map((column) => column.name)).not.toContain('runner_id');
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('synthetic remote transport', () => {
  it('keeps the AgentKit provider unavailable without making network calls', async () => {
    const client = new AgentKitClient();
    expect(client.health()).toEqual({ available: false, freeSlots: 0, reason: 'agentkit_not_admitted' });
    await expect(client.reconcile('synthetic')).rejects.toThrow('agentkit_not_admitted');
    await expect(client.lookupSubmission('synthetic')).rejects.toThrow('agentkit_not_admitted');
  });
  it('removes paths and secrets and verifies the input and baseline bundle digests', async () => {
    const opened = tempServer();
    try {
      const workspace = new Workspace(opened.dir); const repo = join(opened.dir, 'seed-repo');
      const baseSha = workspace.resolveBaseline(repo, 'main');
      const place = workspace.readView({ repoPath: repo, publicNumber: 'T-test-remote', baseSha });
      const secret = 'synthetic-secret-value-12345';
      const ctx: AttemptContext = {
        taskId: 'task', runId: 'run', attemptId: 'attempt', epoch: 1, nodeType: 'understand',
        cwd: place.cwd, home: place.home, fence: () => undefined,
        snapshot: { goal: `合成任务 Bearer ${secret} ${opened.dir}/private`, planHash: null, planConfirmed: false,
          allowedPaths: [], answers: [{ questionId: 'q', text: `仅梳理范围 token=${secret}` },
            { questionId: 'q2', text: `${'a'.repeat(492)} token=x` }, { questionId: 'q3', text: '\u0007' }],
          delivery: null, publicNumber: 'T-1001', taskKind: 'coding', baseSha,
          configBinding: { employeeId: 'emp', revisionId: 'rev', bundlePath: `${opened.dir}/bundle`, bundleHash: sha256('fixture') },
          protectedPaths: ['.git/**'], commands: [], environmentCapabilities: ['read_code'], publisherCapabilities: [],
          autonomyPolicy: 'v2_publish', gateDecisions: { approved: [], rejected: [] }, migrationDirs: [],
          notes: [{ text: `token=${secret}`, token: secret, API_KEY: secret, refresh_token: secret,
            credentials: secret, data_dir: `${opened.dir}/private` }],
          knowledge: [makeKnowledgeHit({ knowledgeBaseId: 'kb_release', documentId: 'release-doc', chunkId: 'chunk-1',
            title: '发布规范', text: `发布目录 ${opened.dir}/private token=${secret} 其余内容保留。` })] },
      };
      const input = makeExecutionInput(ctx, opened.dir); const bundle = exportBundle(place.cwd, place.home, opened.dir, baseSha);
      expect(input.answers[0]).toMatchObject({ questionId: 'q', source: 'untrusted_question_answer', text: expect.stringContaining('仅梳理范围') });
      expect(input.answers[2]).toMatchObject({ questionId: 'q3', text: '[REDACTED]' });
      const transmitted = input.knowledge![0]!;
      expect(transmitted.text).not.toContain(opened.dir); expect(transmitted.text).not.toContain(secret);
      expect(transmitted.text).toContain('其余内容保留');
      expect(transmitted.contentHash).toBe(knowledgeHitHash(transmitted.text));
      const spec = ExecutionSpec.parse({ schemaVersion: 1, submissionId: 'sub-1', sessionId: 'session', runId: 'run', attemptId: 'attempt',
        epoch: 1, nodeType: 'understand', inputDigest: sha256(canonicalJson(input)), authorization: null,
        approvedGateDigests: [], rejectedGateDigests: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        baseSha, sourceBundleDigest: bundle.digest, runnerKind: 'cloud' });
      const serialized = JSON.stringify({ spec, input });
      expect(serialized).not.toContain(opened.dir); expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('bundlePath');
      const client = new FakeRemoteClient(opened.dir);
      await expect(client.submit({ ...spec, inputDigest: sha256('wrong') }, input, bundle.path)).rejects.toThrow('input_digest_mismatch');
      await expect(client.submit({ ...spec, sourceBundleDigest: sha256('wrong') }, input, bundle.path)).rejects.toThrow('bundle_digest_mismatch');
      const submitted = await client.submit(spec, input, bundle.path);
      let state = await client.status(submitted.executionId);
      for (let i = 0; state.state !== 'succeeded' && state.state !== 'failed' && i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20)); state = await client.status(submitted.executionId);
      }
      expect(state.state).toBe('succeeded');
      const events = await client.events(submitted.executionId, 0);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
      expect(events.find((event) => event.kind === 'load_receipt')?.payload).toMatchObject({ sandbox: 'unavailable', simulated: true });
      expect(events.find((event) => event.kind === 'result')?.payload).toMatchObject({ type: 'plan' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});

async function until(predicate: () => boolean, message: string, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timeout: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function prepare(opened: ReturnType<typeof tempServer>) {
  const employee = await hire(opened.cp);
  await opened.cp.updateEnvironment('env_local', { expectedVersion: 1,
    capabilities: ['read_code', 'edit_code', 'run_tests', 'submit_report'] }, 'runner-env');
  return employee;
}

async function enableCloud(opened: ReturnType<typeof tempServer>) {
  const project = opened.cp.listProjects().projects[0]!;
  await opened.cp.updateProjectCloud(project.id, { expectedVersion: project.version, allowed: true, acknowledgeUpload: true }, 'allow-cloud');
}

describe('v2 runner placement and lifecycle', () => {
  it('rejects cloud preference until explicit project upload acknowledgement', async () => {
    const opened = tempServer({ fakeCloud: true });
    try {
      const employee = await prepare(opened);
      const headers = { authorization: 'Bearer dev-session', 'idempotency-key': 'cloud-denied' };
      const denied = await opened.app.inject({ method: 'POST', url: '/api/sessions', headers,
        payload: { goal: '云端测试', employeeId: employee.id, projectId: 'prj_demo', requestId: 'cloud-denied', runnerPref: 'cloud' } });
      expect(denied.statusCode).toBe(409); expect(denied.body).toContain('该项目不允许云端运行');
      const project = opened.cp.listProjects().projects[0]!;
      const noAck = await opened.app.inject({ method: 'POST', url: '/api/projects/prj_demo/cloud',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'no-ack' }, payload: { expectedVersion: project.version, allowed: true } });
      expect(noAck.statusCode).toBeGreaterThanOrEqual(400);
      await enableCloud(opened);
      expect(opened.cp.listProjects().projects[0]).toMatchObject({ cloudAllowed: true, cloudFirstApproved: true });
      expect(opened.cp.audit().items.some((item) => item.action === 'project.cloud_upload_ack')).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('uses a remote gate request and verifies the imported candidate locally', async () => {
    const opened = tempServer({ fakeCloud: true });
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '【依赖】升级依赖', employeeId: employee.id,
        projectId: 'prj_demo', requestId: 'cloud-gate', runnerPref: 'cloud' }, 'cloud-gate');
      const pending = opened.cp.getSession(created.body.task.id);
      expect(pending.task).toMatchObject({ state: 'waiting', waitReason: 'gate', location: '模拟云端' });
      const gate = pending.session.gates.find((item) => item.state === 'pending')!;
      expect(gate.ruleId).toBe('dependency_change');
      const prior = opened.cp.store.executions.forSession(pending.task.id);
      expect(prior.some((item) => item.result_json?.includes('gate_request'))).toBe(true);
      const completed = await opened.cp.decideGate(pending.task.id, gate.id,
        { expectedVersion: pending.task.version, decision: 'approve' }, 'cloud-gate-yes');
      expect(completed.body.task.state).toBe('review');
      expect(completed.body.evidence).toMatchObject({ passed: true, rangeCheck: 'pass' });
      const task = opened.cp.store.mustTask(pending.task.id);
      expect(completed.body.evidence?.commitSha).toBe(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!));
      expect(completed.body.evidence?.codingArtifacts?.files.map((item) => item.path)).toContain('package.json');
      const handles = opened.cp.store.executions.forSession(task.id);
      expect(handles.every((item) => item.runner_kind === 'cloud' && item.state === 'succeeded')).toBe(true);
      for (const handle of handles) {
        const request = opened.cp.store.executions.request(handle.id);
        expect(JSON.stringify({ spec: request.spec, input: request.input })).not.toContain(opened.dir);
      }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rechecks tightened gate policy instead of replaying an old remote approval', async () => {
    const opened = tempServer({ fakeCloud: true });
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '【依赖】更新依赖', employeeId: employee.id,
        projectId: 'prj_demo', requestId: 'cloud-forbidden', runnerPref: 'cloud' }, 'cloud-forbidden');
      const waiting = opened.cp.getSession(created.body.task.id);
      const gate = waiting.session.gates.find((item) => item.state === 'pending')!;
      const policy = opened.cp.getGatePolicy();
      policy.rules.find((rule) => rule.id === 'dependency_change')!.level = 'forbid';
      await opened.cp.updateGatePolicy(policy, 'forbid-cloud-dependency');
      const result = await opened.cp.decideGate(waiting.task.id, gate.id,
        { expectedVersion: waiting.task.version, decision: 'approve' }, 'old-cloud-approval');
      expect(result.body.task.state).toBe('failed');
      const task = opened.cp.store.mustTask(waiting.task.id);
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(false);
      const latest = opened.cp.store.executions.last(task.id)!;
      expect(latest.result_json).toContain('gate_request');
      expect(existsSync(join(opened.dir, 'cloud-sim', latest.remote_ref!, 'repo', 'package.json'))).toBe(false);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('finds a lost submission acknowledgement after cancellation without submitting a replacement', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient;
    const run = client.runtime.run.bind(client.runtime); const submit = client.submit.bind(client);
    client.runtime.run = async (ctx) => { await held; return run(ctx); };
    let dropped = false; let submissions = 0;
    client.submit = async (...args) => {
      submissions++;
      const accepted = await submit(...args);
      if (!dropped) { dropped = true; throw new Error('synthetic lost acknowledgement'); }
      return accepted;
    };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '提交回执丢失', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'lost-submit', runnerPref: 'cloud' }, 'lost-submit');
      const id = created.body.task.id;
      await until(() => dropped && opened.cp.store.executions.last(id)?.state === 'submitting', 'unknown submission');
      const before = opened.cp.store.mustTask(id);
      await opened.cp.stop(id, { expectedVersion: before.version, intent: 'pause' }, 'cancel-unknown-submit');
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 1 });
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      await expect(opened.cp.setSessionRunner(id, { expectedVersion: opened.cp.store.mustTask(id).version, runner: 'local' }, 'unknown-block')).rejects.toThrow('原执行尚未确认停止');
      await opened.scheduler.tick(new Date());
      expect(submissions).toBe(1);
      expect(opened.cp.store.executions.last(id)).toMatchObject({ state: 'stopped_confirmed', remote_ref: expect.any(String) });
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('stops an active remote execution when gate policy is tightened', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient; const run = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return run(ctx); };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '运行中收紧策略', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'policy-live', runnerPref: 'cloud' }, 'policy-live');
      const id = created.body.task.id;
      await until(() => opened.cp.store.mustTask(id).state === 'running' &&
        opened.cp.store.executions.last(id)?.state === 'running', 'remote execution');
      const policy = opened.cp.getGatePolicy();
      policy.rules.find((rule) => rule.id === 'dependency_change')!.level = 'forbid';
      await opened.cp.updateGatePolicy(policy, 'policy-live-tighten');
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 0 });
      expect(opened.cp.store.executions.last(id)?.state).toBe('stopped_confirmed');
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['project', 'employee'] as const)('holds the remote lock while %s tightening awaits stop confirmation', async (kind) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient; const run = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return run(ctx); };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: `收紧 ${kind}`, employeeId: employee.id, projectId: 'prj_demo',
        requestId: `tighten-${kind}`, runnerPref: 'cloud' }, `tighten-${kind}`);
      const id = created.body.task.id;
      await until(() => opened.cp.store.mustTask(id).state === 'running' &&
        opened.cp.store.executions.last(id)?.state === 'running', 'remote execution');
      client.stallCancel();
      if (kind === 'project') {
        const project = opened.cp.listProjects().projects[0]!;
        await opened.cp.updateProjectCloud(project.id, { expectedVersion: project.version, allowed: false }, 'project-local-only');
      } else {
        const current = opened.cp.store.mustEmployee(employee.id);
        await opened.cp.setEmployeeState(employee.id, { expectedVersion: current.version, state: 'disabled' }, 'employee-disable');
      }
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 1 });
      expect(opened.cp.store.executions.last(id)?.state).toBe('stop_unconfirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      client.releaseCancel(); release(); await opened.scheduler.tick(new Date());
      expect(opened.cp.store.executions.last(id)?.state).toBe('stopped_confirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('queues without capacity and dispatches in creation order when the slot frees', async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const seen: string[] = [];
    const fake = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx) => {
      if (ctx.nodeType === 'understand') {
        seen.push(ctx.snapshot.goal);
        if (ctx.snapshot.goal === 'first') await first;
      }
      return fake.run(ctx);
    } };
    const opened = tempServer({ runtime, localCapacity: 1, backgroundTasks: true });
    try {
      const employee = await prepare(opened);
      const create = (goal: string) => opened.cp.createSession({ goal, employeeId: employee.id, projectId: 'prj_demo',
        taskKind: 'review', runnerPref: 'local', requestId: `fifo-${goal}` }, `fifo-${goal}`);
      const one = await create('first');
      await until(() => seen.includes('first'), 'first started');
      const two = await create('second'); const three = await create('third');
      expect(opened.cp.store.mustTask(two.body.task.id)).toMatchObject({ state: 'queued', queue_reason: '运行器容量已满' });
      expect(opened.cp.store.mustTask(three.body.task.id).state).toBe('queued');
      releaseFirst();
      await until(() => seen.length === 3, 'queued tasks dispatched');
      expect(seen).toEqual(['first', 'second', 'third']);
      await until(() => opened.cp.store.mustTask(one.body.task.id).state === 'review', 'first completed');
    } finally { releaseFirst(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('holds the lock on lease loss until remote stop is proved, then permits fenced recovery', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient;
    const original = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return original(ctx); };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '丢失远端', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'remote-lost', runnerPref: 'cloud' }, 'remote-lost');
      const id = created.body.task.id;
      await until(() => opened.cp.store.executions.forSession(id).some((item) => item.state === 'running' && Boolean(item.lease_until)), 'remote running');
      const before = opened.cp.store.mustTask(id); const oldEpoch = before.lease_epoch;
      const oldHandle = opened.cp.store.executions.last(id)!;
      const oldCursor = oldHandle.cursor;
      client.dieSilently();
      const lease = opened.cp.store.executions.last(id)!.lease_until!;
      await opened.scheduler.tick(new Date(Date.parse(lease) + 1000));
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 1 });
      expect(opened.cp.store.executions.last(id)?.state).toBe('stop_unconfirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      await expect(opened.cp.setSessionRunner(id, { expectedVersion: opened.cp.store.mustTask(id).version, runner: 'local' }, 'blocked-switch')).rejects.toThrow('原执行尚未确认停止');
      client.revive(); release();
      await opened.scheduler.tick(new Date());
      expect(opened.cp.store.executions.last(id)?.state).toBe('stopped_confirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
      client.emitLateResult(oldHandle.remote_ref!, { type: 'deferred' });
      await opened.cp.setSessionRunner(id, { expectedVersion: opened.cp.store.mustTask(id).version, runner: 'local' }, 'switch-local');
      await until(() => opened.cp.store.mustTask(id).state === 'review', 'local recovery');
      await opened.scheduler.tick(new Date());
      expect(opened.cp.store.mustTask(id).lease_epoch).toBeGreaterThan(oldEpoch);
      expect(opened.cp.getSession(id).session.runner).toBe('local');
      expect(opened.cp.getSession(id).evidence?.passed).toBe(true);
      expect(opened.cp.store.executions.must(oldHandle.id).cursor).toBe(oldCursor);
      const assertEpoch = Reflect.get(opened.cp, 'assertEpoch') as (taskId: string, epoch: number) => void;
      expect(() => assertEpoch.call(opened.cp, id, oldEpoch)).toThrow();
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps the lock after stalled cancellation and releases it only after confirmation', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient;
    const original = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return original(ctx); };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '紧急停用', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'remote-stop', runnerPref: 'cloud' }, 'remote-stop');
      const id = created.body.task.id;
      await until(() => opened.cp.store.executions.forSession(id).some((item) => item.state === 'running' && Boolean(item.lease_until)), 'cloud running');
      client.stallCancel(); await opened.cp.setKillSwitch(true, 'kill-cloud');
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 1 });
      expect(opened.cp.store.executions.last(id)?.state).toBe('stop_unconfirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      client.releaseCancel(); release(); await opened.scheduler.tick(new Date());
      expect(opened.cp.store.executions.last(id)?.state).toBe('stopped_confirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('fences and cancels a timed-out remote execution instead of renewing its lease', async () => {
    const wallBudgetMs = 15_000;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient; const original = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return original(ctx); };
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const rule = await opened.cp.createTrigger(CreateTriggerBody.parse({ requestId: 'budget-rule', name: 'budget-rule',
        spec: { kind: 'api' }, taskKind: 'coding', employeeId: employee.id, projectId: 'prj_demo',
        goalTemplate: '短预算 {{text}}', runnerPref: 'cloud', budget: { maxWallMs: wallBudgetMs, maxModelCostMilli: 0, maxRetries: 3 } }), 'budget-rule');
      await opened.cp.setTriggerState(rule.body.trigger.id, { expectedVersion: rule.body.trigger.version, event: 'enable',
        acknowledgeCodingAutonomy: true }, 'budget-enable');
      client.stallCancel();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const fired = await opened.cp.fireTrigger(rule.body.trigger.id, FireTriggerBody.parse({ externalId: 'budget-event', text: '合成输入' }));
      const id = fired.sessionId!;
      // Let the real workspace setup finish before advancing past the virtual deadline.
      await vi.waitFor(() => {
        expect(opened.cp.store.mustTask(id).state).toBe('running');
        expect(opened.cp.store.executions.last(id)?.state).toBe('running');
      }, { timeout: 10_000 });
      const epoch = opened.cp.store.mustTask(id).lease_epoch;
      await vi.advanceTimersByTimeAsync(wallBudgetMs);
      await vi.waitFor(() => expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'failed', stopping: 1 }));
      expect(opened.cp.getSession(id).failure).toMatchObject({ code: 'execution_timeout', retryable: true, recoveryAction: 'retry' });
      expect(opened.cp.store.mustTask(id).lease_epoch).toBeGreaterThan(epoch);
      expect(opened.cp.store.executions.last(id)?.state).toBe('stop_unconfirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      await opened.scheduler.tick(new Date());
      expect(opened.cp.store.executions.last(id)?.state).toBe('stop_unconfirmed');
      client.releaseCancel(); release(); await opened.scheduler.tick(new Date());
      expect(opened.cp.store.executions.last(id)?.state).toBe('stopped_confirmed');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    } finally {
      vi.useRealTimers();
      release();
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('moves a local failure to fake cloud from a checkpoint', async () => {
    const fake = new FakeRuntime(); let failed = false;
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx): Promise<RuntimeResult> => {
      if (ctx.nodeType === 'execute' && !failed) { failed = true; throw new Error('synthetic local failure'); }
      return fake.run(ctx);
    } };
    const opened = tempServer({ fakeCloud: true, runtime });
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '本地失败后接力', employeeId: employee.id,
        projectId: 'prj_demo', requestId: 'move-cloud', runnerPref: 'local' }, 'move-cloud');
      const before = opened.cp.store.mustTask(created.body.task.id);
      expect(before.state).toBe('failed');
      const switched = await opened.cp.setSessionRunner(before.id, { expectedVersion: before.version, runner: 'cloud' }, 'switch-cloud');
      expect(switched.body.task.state).toBe('review');
      expect(switched.body.evidence?.passed).toBe(true);
      expect(switched.body.session.runner).toBe('cloud');
      expect(switched.body.session.checkpoints.some((item) => item.kind === 'before_runner_switch')).toBe(true);
      expect(opened.cp.store.mustTask(before.id).lease_epoch).toBeGreaterThan(before.lease_epoch);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('reconciles a live synthetic execution at boot instead of marking it lost', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const client = opened.remoteClient as FakeRemoteClient;
    const original = client.runtime.run.bind(client.runtime);
    client.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await held; return original(ctx); };
    let restarted: ReturnType<typeof openServer> | undefined;
    let closed = false;
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '重启接力', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'boot-cloud', runnerPref: 'cloud' }, 'boot-cloud');
      const id = created.body.task.id;
      await until(() => opened.cp.store.executions.forSession(id).some((item) => item.state === 'running' && Boolean(item.lease_until)), 'live execution');
      await opened.release(); closed = true;
      restarted = openServer(opened.dir, { remoteClient: client, backgroundTasks: true });
      expect(restarted.cp.store.mustTask(id).state).not.toBe('waiting');
      release();
      await until(() => restarted!.cp.store.mustTask(id).state === 'review', 'reconciled delivery');
      expect(restarted.cp.getSession(id).evidence?.passed).toBe(true);
    } finally { release(); if (restarted) await restarted.release(); if (!closed) await opened.release(); removeTestDir(opened.dir); }
  });

  it('removes settled synthetic uploads after 24 hours without removing local evidence', async () => {
    const opened = tempServer({ fakeCloud: true });
    try {
      const employee = await prepare(opened); await enableCloud(opened);
      const created = await opened.cp.createSession({ goal: '验证模拟保留期', employeeId: employee.id, projectId: 'prj_demo',
        requestId: 'cloud-retention', runnerPref: 'cloud' }, 'cloud-retention');
      const id = created.body.task.id; const task = opened.cp.store.mustTask(id);
      expect(task.state).toBe('review');
      const handles = opened.cp.store.executions.forSession(id);
      expect(handles.length).toBeGreaterThan(0);
      const requests = handles.map((handle) => opened.cp.store.executions.request(handle.id));
      for (const handle of handles) expect(existsSync(join(opened.dir, 'cloud-sim', handle.remote_ref!))).toBe(true);
      await opened.scheduler.tick(new Date(Date.now() + 25 * 60 * 60_000));
      for (const handle of handles) expect(existsSync(join(opened.dir, 'cloud-sim', handle.remote_ref!))).toBe(false);
      for (const request of requests) expect(existsSync(request.sourceBundlePath)).toBe(false);
      expect(existsSync(task.workspace_path!)).toBe(true);
      expect(opened.cp.getSession(id).evidence?.passed).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
