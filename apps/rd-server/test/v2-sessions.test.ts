import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { AuthorizationSnapshot, CreateEmployeeV2Body, defaultGatePolicy, gateActionDigest } from '@starmeta-ai/contracts/rd';
import { readEmployeeTemplate, type CompiledEmployeeConfiguration } from '../src/agent-config';
import { Db } from '../src/db';
import { gateForAttempt } from '../src/gates';
import { gitOk } from '../src/git';
import { migrateRdConfiguration, migrateV2Sessions } from '../src/migrations';
import { writeRepositoryFile } from '../src/runtime-files';
import { FinishBody, openRuntimeProxy, runtimeTools } from '../src/runtime-proxy';
import { FakeRuntime, GatePendingError, RuntimeFailure, type AgentRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { SCHEMA } from '../src/schema';
import { verifyCandidate } from '../src/verify';
import { ensureSeedRepo } from '../src/workspace';
import { hire, removeTestDir, tempServer, toPlan } from './helpers';

const headers = (key: string) => ({ authorization: 'Bearer dev-session', 'idempotency-key': key });
const create = (opened: ReturnType<typeof tempServer>, goal: string, key: string) =>
  opened.app.inject({ method: 'POST', url: '/api/sessions', headers: headers(key), payload: { requestId: key, goal } });

class MixedScopeRuntime implements AgentRuntime {
  readonly id = 'fake' as const;
  async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'understand') return { type: 'plan', plan: {
      goal: ctx.snapshot.goal, context: {}, stages: [{ name: '编码', detail: '修改依赖' }],
      acceptance: ['运行测试'], allowedPaths: ['src/**'], forbidden: [], delivery: 'diff',
    } };
    try {
      writeRepositoryFile(ctx, 'package.json', '{"name":"synthetic"}\n');
      gitOk(ctx.cwd!, ['add', '--', 'package.json'], ctx.home!);
      gitOk(ctx.cwd!, ['commit', '-m', 'synthetic dependency'], ctx.home!);
      return { type: 'submit_delivery', claimedSha: gitOk(ctx.cwd!, ['rev-parse', 'HEAD'], ctx.home!), changedPaths: ['package.json'] };
    } catch (error) {
      if (error instanceof GatePendingError) return { type: 'gate_pending', gateId: error.gateId };
      throw error;
    }
  }
}

describe('v2 sessions and gates', () => {
  it('keeps legacy plan confirmation and publishes v2 plans without it', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const legacy = await toPlan(opened.cp, employee.id, '传统任务');
      expect(legacy.answered.body.task.waitReason).toBe('plan');
      const started = await opened.cp.start(legacy.taskId, { expectedVersion: legacy.answered.body.task.version, planVersionId: legacy.answered.body.plan!.id }, 'legacy-start');
      expect(started.body.task.state).toBe('review');
      expect(started.body.timeline.some((e) => e.type === 'plan.published')).toBe(false);
      const response = await create(opened, '实现一个小功能', 'v2-basic');
      expect(response.statusCode).toBe(201);
      const projection = opened.cp.getSession(response.json().task.id);
      expect(projection.task.state).toBe('review');
      expect(projection.plan?.status).toBe('published');
      expect(projection.session.plan?.status).toBe('published');
      const auth = AuthorizationSnapshot.parse(projection.session.plan?.authorization);
      expect(auth.epoch).toBe(opened.cp.store.mustTask(projection.task.id).lease_epoch);
      expect(auth.capabilities).not.toContain('publish_branch');
      expect(projection.timeline.some((e) => e.type === 'plan.published')).toBe(true);
      expect(projection.timeline.some((e) => e.type === 'plan.confirmed')).toBe(false);
      expect(projection.session.checkpoints.map((c) => c.kind)).toEqual(['plan_published', 'stage_done', 'stage_done', 'verify_done']);
      expect(projection.evidence?.passed).toBe(true);
      expect(projection.mr?.simulated).toBe(true);
      const partial = await opened.app.inject({ method: 'POST', url: `/api/sessions/${projection.task.id}/deliveries/${projection.task.deliveryVersion}/decision`,
        headers: headers('v2-partial'), payload: { expectedVersion: projection.task.version, decision: 'partial' } });
      expect(partial.statusCode).toBe(409);
      const accepted = await opened.cp.decide(projection.task.id, projection.task.deliveryVersion,
        { expectedVersion: projection.task.version, decision: 'accept', ...fixtureConfirmation(projection.evidence) }, 'v2-accept');
      expect(accepted.body.task.state).toBe('done');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps understanding read-only and excludes write tools', async () => {
    const opened = tempServer();
    try {
      const template = (await readEmployeeTemplate()).template;
      const ctx: AttemptContext = { taskId: 't', attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'understand',
        cwd: opened.cp.store.mustProject('prj_demo').repo_path, home: opened.dir, fence: () => {},
        snapshot: { goal: 'x', planHash: null, planConfirmed: false, allowedPaths: [], answers: [], delivery: null,
          publicNumber: 'T-1', taskKind: 'coding', autonomyPolicy: 'v2_publish' } };
      expect(() => writeRepositoryFile(ctx, 'src/x', 'x')).toThrow();
      const tools = runtimeTools(ctx, { template } as CompiledEmployeeConfiguration).map((tool) => tool.name);
      expect(tools).not.toContain('starmate_write_file');
      expect(tools).not.toContain('starmate_run_command');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('validates optional published-plan metadata limits', () => {
    const plan = { goal: 'x', context: {}, stages: [{ name: 'x', detail: 'x' }], acceptance: ['x'],
      allowedPaths: ['src/**'], forbidden: [], delivery: 'diff' };
    expect(FinishBody.safeParse({ type: 'plan', plan: { ...plan, riskyActions: [{ ruleId: 'dependency_change', detail: '升级依赖' }], assumptions: ['假设'], apiChanges: ['新增接口'] } }).success).toBe(true);
    expect(FinishBody.safeParse({ type: 'plan', plan: { ...plan, assumptions: ['x'.repeat(301)] } }).success).toBe(false);
    expect(FinishBody.safeParse({ type: 'plan', plan: { ...plan, riskyActions: Array(11).fill({ ruleId: 'dependency_change', detail: 'x' }) } }).success).toBe(false);
  });

  it('checks the final fence before truncating a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-fence-'));
    try {
      mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src/existing.txt'), 'before');
      let calls = 0;
      const ctx: AttemptContext = { taskId: 't', attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'execute',
        cwd: dir, home: dir, fence: () => { if (++calls === 3) throw new Error('fenced'); },
        snapshot: { goal: 'x', planHash: null, planConfirmed: true, allowedPaths: ['src/**'], answers: [], delivery: 'diff', publicNumber: 'T-1' } };
      expect(() => writeRepositoryFile(ctx, 'src/existing.txt', 'after')).toThrow('fenced');
      expect(readFileSync(join(dir, 'src/existing.txt'), 'utf8')).toBe('before');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('holds dependency writes until approval and reuses the same approval', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const response = await create(opened, '【依赖】升级依赖', 'dep');
      const id = response.json().task.id as string;
      const task = opened.cp.store.mustTask(id);
      expect(task.state).toBe('waiting');
      expect(task.wait_reason).toBe('gate');
      const session = opened.cp.getSession(id);
      const gate = session.session.gates[0]!;
      expect(gate.ruleId).toBe('dependency_change');
      expect(session.allowedActions).toContain('decide_gate');
      expect(session.allowedActions).toContain('cancel');
      expect(session.allowedActions).not.toContain('confirm');
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(false);
      expect(session.pending?.type).toBe('gate');
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: task.version, decision: 'approve' }, 'approve-dep');
      expect(approved.body.task.state).toBe('review');
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(true);
      expect(approved.body.session.gates).toHaveLength(1);
      expect(approved.body.evidence?.passed).toBe(true);
      opened.cp.store.systemPatch(id, { state: 'running', wait_reason: null });
      const retry = gateForAttempt({ store: opened.cp.store, taskId: id, runId: task.id, epoch: task.lease_epoch, checkpoint: () => {}, fence: () => {} });
      expect(retry({ action: { kind: 'write_paths', paths: ['package.json'] }, ruleIds: ['dependency_change'] })).toBe('allow');
      expect(opened.cp.getSession(id).session.gates).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects a dependency gate without writing and denies repeating its digest', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const response = await create(opened, '【依赖】升级', 'reject-dep');
      const id = response.json().task.id as string;
      const task = opened.cp.store.mustTask(id);
      const gate = opened.cp.getSession(id).session.gates[0]!;
      const decision = await opened.cp.decideGate(id, gate.id, { expectedVersion: task.version, decision: 'reject', note: '改用现有依赖' }, 'reject');
      expect(decision.body.task.state).toBe('review');
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(false);
      expect(decision.body.session.gates[0]?.state).toBe('rejected');
      opened.cp.store.systemPatch(id, { state: 'running', wait_reason: null });
      const retry = gateForAttempt({ store: opened.cp.store, taskId: id, runId: task.id, epoch: task.lease_epoch, checkpoint: () => {}, fence: () => {} });
      expect(() => retry({ action: { kind: 'write_paths', paths: ['package.json'] }, ruleIds: ['dependency_change'] })).toThrow('该操作已被拒绝');
      expect(opened.cp.getSession(id).session.gates).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('revises frozen scope atomically for approved exact paths and verifies them', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const response = await create(opened, '【越界】更新说明', 'scope');
      const id = response.json().task.id as string;
      const before = opened.cp.getSession(id);
      const gate = before.session.gates[0]!;
      expect(gate.ruleId).toBe('out_of_scope');
      const result = await opened.cp.decideGate(id, gate.id, { expectedVersion: before.task.version, decision: 'approve' }, 'approve-scope');
      expect(result.body.task.state).toBe('review');
      expect(result.body.plan?.version).toBe(2);
      expect(result.body.plan?.allowedPaths).toContain('docs/starmate-note.md');
      expect(result.body.session.plan?.authorization?.allowedPaths).toContain('docs/starmate-note.md');
      expect(result.body.session.plan?.authorization?.approvedGateIds).toContain(gate.id);
      expect(JSON.parse(opened.cp.store.mustPlan(before.plan!.id).allowed_paths_json)).not.toContain('docs/starmate-note.md');
      expect(result.body.evidence?.rangeCheck).toBe('pass');
      expect(JSON.stringify(result.body.deliveries)).toContain('docs/starmate-note.md');
      expect(result.body.timeline.some((event) => event.type === 'plan.revised')).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects an out-of-scope gate without changing the frozen plan', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const response = await create(opened, '【越界】更新说明', 'scope-reject');
      const before = opened.cp.getSession(response.json().task.id);
      const gate = before.session.gates[0]!;
      const rejected = await opened.cp.decideGate(before.task.id, gate.id, { expectedVersion: before.task.version, decision: 'reject', note: '范围不变' }, 'reject-scope');
      expect(rejected.body.task.state).toBe('review');
      expect(rejected.body.plan?.version).toBe(1);
      expect(rejected.body.plan?.allowedPaths).not.toContain('docs/starmate-note.md');
      expect(rejected.body.timeline.some((event) => event.type === 'plan.revised')).toBe(false);
      expect(JSON.stringify(rejected.body.deliveries)).not.toContain('docs/starmate-note.md');
      const task = opened.cp.store.mustTask(before.task.id);
      opened.cp.store.systemPatch(task.id, { state: 'running', wait_reason: null });
      const retry = gateForAttempt({ store: opened.cp.store, taskId: task.id, runId: task.id, epoch: task.lease_epoch, checkpoint: () => {}, fence: () => {} });
      expect(() => retry({ action: { kind: 'write_paths', paths: ['docs/starmate-note.md'] }, ruleIds: ['out_of_scope'] })).toThrow('该操作已被拒绝');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('one approval covers dependency and out-of-scope rules for the same action', async () => {
    const opened = tempServer({ runtime: new MixedScopeRuntime() });
    try {
      await hire(opened.cp);
      const response = await create(opened, '修改依赖', 'multi-rule');
      const before = opened.cp.getSession(response.json().task.id);
      const gate = before.session.gates[0]!;
      expect(gate.summary).toMatchObject({ ruleIds: ['dependency_change', 'out_of_scope'] });
      expect(existsSync(join(opened.cp.store.mustTask(before.task.id).workspace_path!, 'package.json'))).toBe(false);
      const approved = await opened.cp.decideGate(before.task.id, gate.id,
        { expectedVersion: before.task.version, decision: 'approve_with_changes', note: '仅此文件' }, 'multi-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.plan?.version).toBe(2);
      expect(approved.body.plan?.allowedPaths).toEqual(['src/**', 'package.json']);
      expect(approved.body.session.plan?.authorization?.approvedGateIds).toContain(gate.id);
      expect(approved.body.session.gates).toHaveLength(1);
      expect(approved.body.evidence?.passed).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('the MCP gateway ends a gated turn and blocks later writes and commands', async () => {
    const opened = tempServer();
    const template = (await readEmployeeTemplate()).template;
    const configuration = { template } as CompiledEmployeeConfiguration;
    const cwd = opened.cp.store.mustProject('prj_demo').repo_path;
    const command = { id: 'dep', kind: 'test' as const, command: 'npm install example', required: true, cwd: '.', timeoutMs: 1000, resultFormat: 'exit_code' as const };
    const hash = `sha256:${'a'.repeat(64)}`;
    const authorization = AuthorizationSnapshot.parse({ schemaVersion: 1, taskKind: 'coding', planHash: hash, epoch: 1,
      capabilities: ['read_code', 'edit_code', 'run_tests'], allowedPaths: ['src/**', 'package.json'], protectedPaths: ['.git/**'],
      commands: ['dep'], networkAllow: [], budget: { maxWallMs: 10000, maxModelCostMilli: 0, maxRetries: 1 }, gatePolicyVersion: 'v2-default-1', approvedGateIds: [] });
    const requests: string[][] = [];
    const ctx: AttemptContext = { taskId: 't', attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'execute',
      cwd, home: opened.dir, fence: () => {}, gate: ({ ruleIds }) => { requests.push(ruleIds); throw new GatePendingError('gate-test'); },
      snapshot: { goal: 'x', planHash: hash, planConfirmed: true, allowedPaths: ['src/**', 'package.json'], answers: [], delivery: 'diff',
        publicNumber: 'T-1', taskKind: 'coding', autonomyPolicy: 'v2_publish', authorization, commands: [command] } };
    const call = async (proxy: Awaited<ReturnType<typeof openRuntimeProxy>>, name: string, args: object) => {
      const response = await fetch(`http://127.0.0.1:${proxy.port}/mcp`, { method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      return await response.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
    };
    try {
      const proxy = await openRuntimeProxy(ctx, configuration, { baseUrl: 'http://127.0.0.1:1', model: 'unused' }, fetch);
      try {
        const first = await call(proxy, 'starmate_write_file', { path: 'package.json', content: '{}' });
        expect(first.result.isError).toBe(true);
        expect(first.result.content[0]?.text).toBe('已提交人工确认，本轮结束');
        await proxy.gatePending;
        expect(proxy.result()).toEqual({ type: 'gate_pending', gateId: 'gate-test' });
        expect((await call(proxy, 'starmate_write_file', { path: 'src/later.txt', content: 'forbidden' })).result.isError).toBe(true);
        expect(existsSync(join(cwd, 'package.json'))).toBe(false);
        expect(existsSync(join(cwd, 'src/later.txt'))).toBe(false);
        expect(requests[0]).toContain('dependency_change');
      } finally { await proxy.close(); }
      const commandProxy = await openRuntimeProxy(ctx, configuration, { baseUrl: 'http://127.0.0.1:1', model: 'unused' }, fetch);
      try {
        const result = await call(commandProxy, 'starmate_run_command', { commandId: 'dep' });
        expect(result.result.isError).toBe(true);
        expect(requests.at(-1)).toContain('dependency_change');
        expect(existsSync(join(cwd, 'node_modules'))).toBe(false);
      } finally { await commandProxy.close(); }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('independent verification rejects a never-approved path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-range-'));
    try {
      const repo = ensureSeedRepo(join(dir, 'repo'));
      const home = join(dir, 'home'); mkdirSync(home);
      mkdirSync(join(repo.path, 'docs')); writeFileSync(join(repo.path, 'docs/unapproved.md'), 'not authorized');
      gitOk(repo.path, ['add', 'docs/unapproved.md'], home); gitOk(repo.path, ['commit', '-m', 'unapproved'], home);
      const result = await verifyCandidate({ repoPath: repo.path, worktree: repo.path, home, baseSha: repo.sha,
        allowedPaths: ['src/**'], acceptance: [], testCommands: [] });
      expect(result.rangeCheck).toBe('fail');
      expect(result.passed).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fences stale and cancelled gate decisions and respects kill switch', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const response = await create(opened, '【依赖】测试', 'fence');
      const id = response.json().task.id as string;
      const task = opened.cp.store.mustTask(id);
      const gate = opened.cp.getSession(id).session.gates[0]!;
      const stale = await opened.app.inject({ method: 'POST', url: `/api/sessions/${id}/gates/${gate.id}/decision`,
        headers: headers('stale'), payload: { expectedVersion: task.version - 1, decision: 'approve' } });
      expect(stale.statusCode).toBe(409);
      const employee = opened.cp.store.mustEmployee(task.employee_id);
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: employee.version, state: 'paused' }, 'employee-pause');
      await expect(opened.cp.decideGate(id, gate.id, { expectedVersion: task.version, decision: 'approve' }, 'paused')).rejects.toThrow();
      const paused = opened.cp.store.mustEmployee(employee.id);
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: paused.version, state: 'ready' }, 'employee-ready');
      await opened.cp.setKillSwitch(true, 'kill');
      await expect(opened.cp.decideGate(id, gate.id, { expectedVersion: task.version, decision: 'approve' }, 'blocked')).rejects.toThrow();
      await opened.cp.setKillSwitch(false, 'unkill');
      await opened.cp.stop(id, { expectedVersion: task.version, intent: 'cancel' }, 'cancel');
      const cancelled = opened.cp.getSession(id);
      expect(cancelled.session.gates[0]?.state).toBe('superseded');
      const invalid = await opened.app.inject({ method: 'POST', url: `/api/sessions/${id}/gates/${gate.id}/decision`,
        headers: headers('old'), payload: { expectedVersion: cancelled.task.version, decision: 'approve' } });
      expect(invalid.statusCode).toBe(409);
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(false);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects policy loosening and gates a tightened branch push', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const loose = defaultGatePolicy(); loose.rules.find((r) => r.id === 'dependency_change')!.level = 'allow';
      const rejected = await opened.app.inject({ method: 'PUT', url: '/api/settings/gate-policy', headers: headers('loose'), payload: loose });
      expect(rejected.statusCode).toBe(400);
      const tight = defaultGatePolicy(); tight.rules.find((r) => r.id === 'push_branch')!.level = 'confirm';
      const accepted = await opened.app.inject({ method: 'PUT', url: '/api/settings/gate-policy', headers: headers('tight'), payload: tight });
      expect(accepted.statusCode).toBe(200);
      const response = await create(opened, '实现功能', 'push-gate');
      const id = response.json().task.id as string;
      const session = opened.cp.getSession(id);
      expect(session.task.waitReason).toBe('gate');
      expect(session.session.gates[0]?.ruleId).toBe('push_branch');
      const approved = await opened.cp.decideGate(id, session.session.gates[0]!.id, { expectedVersion: session.task.version, decision: 'approve' }, 'approve-push');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.mr?.simulated).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('selects the strongest platform delivery authorized by the frozen environment', async () => {
    for (const [capabilities, delivery] of [
      [['read_code', 'edit_code', 'run_tests', 'submit_report'], 'diff'],
      [['read_code', 'edit_code', 'run_tests', 'submit_report', 'publish_branch'], 'push'],
    ] as const) {
      const opened = tempServer();
      try {
        await hire(opened.cp);
        await opened.cp.updateEnvironment('env_local', { expectedVersion: 1, capabilities: [...capabilities] }, `environment-${delivery}`);
        const response = await create(opened, '实现功能', `delivery-${delivery}`);
        const projection = opened.cp.getSession(response.json().task.id);
        expect(projection.plan?.delivery).toBe(delivery);
        expect(projection.task.state).toBe('review');
      } finally { await opened.release(); removeTestDir(opened.dir); }
    }
  });

  it('renews an immutable authorization snapshot on a fenced pause and resume', async () => {
    const runtime = new FakeRuntime(); runtime.deferExecute = true;
    const opened = tempServer({ runtime });
    try {
      await hire(opened.cp);
      const response = await create(opened, '【依赖】完成更新', 'resume-gate');
      const id = response.json().task.id as string;
      const before = opened.cp.getSession(id);
      expect(before.task.state).toBe('running');
      const paused = await opened.cp.stop(id, { expectedVersion: before.task.version, intent: 'pause' }, 'pause-v2');
      runtime.deferExecute = false;
      const resumed = await opened.cp.resume(id, { expectedVersion: paused.body.task.version }, 'resume-v2');
      expect(resumed.body.task.waitReason).toBe('gate');
      const after = opened.cp.getSession(id);
      expect(after.plan?.version).toBe(2);
      expect(after.session.plan?.authorization?.epoch).toBe(2);
      expect(AuthorizationSnapshot.parse(JSON.parse(opened.cp.store.mustPlan(before.plan!.id).authorization_json!)).epoch).toBe(1);
      expect(after.session.gates[0]?.epoch).toBe(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps session creation idempotent by key and requestId', async () => {
    const runtime = new FakeRuntime(); runtime.deferExecute = true;
    const opened = tempServer({ runtime });
    try {
      await hire(opened.cp);
      const first = await create(opened, '@阿程 修复功能', 'same-request');
      const repeated = await create(opened, '@阿程 修复功能', 'same-request');
      expect(repeated.json()).toEqual(first.json());
      const byRequest = await opened.app.inject({ method: 'POST', url: '/api/sessions', headers: headers('different-key'),
        payload: { requestId: 'same-request', goal: '@阿程 修复功能' } });
      expect(byRequest.json().task.id).toBe(first.json().task.id);
      expect(byRequest.json().assignment).toEqual(first.json().assignment);
      expect(opened.cp.getSession(first.json().task.id).timeline.filter((event) => event.type === 'session.assigned')).toHaveLength(1);
      const conflict = await opened.app.inject({ method: 'POST', url: '/api/sessions', headers: headers('different-body'),
        payload: { requestId: 'same-request', goal: '其他目标' } });
      expect(conflict.statusCode).toBe(409);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('reassigns an unbound mention and rejects unknown explicit employees', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const project = opened.cp.store.mustProject('prj_demo');
      opened.cp.store.insertProject({ id: 'other', name: 'other', displayHttpUrl: 'local://other', baseBranch: project.base_branch,
        repoPath: project.repo_path, testCommands: JSON.parse(project.test_commands_json) as string[], protectedPaths: ['.git/**'], conventionsRef: 'README.md', gitlabId: null });
      await opened.cp.createEmployee(CreateEmployeeV2Body.parse({ requestId: 'other-employee', name: '阿远', templateId: 'backend-engineer', projectIds: ['other'] }), 'other-employee');
      const result = await opened.cp.createSession({ requestId: 'assigned', goal: '@阿远 实现功能', projectId: 'prj_demo', runnerPref: 'auto' }, 'assigned');
      expect(result.body.assignment).toMatchObject({ via: 'auto', reassignReason: 'not_bound' });
      expect(result.body.task.goal).toBe('实现功能');
      await expect(opened.cp.createSession({ requestId: 'unknown', goal: '实现', projectId: 'prj_demo', employeeId: 'unknown', runnerPref: 'auto' }, 'unknown')).rejects.toThrow();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});

describe('v3 migration', () => {
  it('backs up a populated v2 database and backfills memberships exactly once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-migration-'));
    const raw = new DatabaseSync(join(dir, 'old.sqlite'));
    const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      db.run("INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at) VALUES ('t','T-1','x','x','emp','p','understanding','starmate/T-1','trace','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      migrateV2Sessions(db); migrateV2Sessions(db);
      expect(db.get('SELECT autonomy_policy,source_kind FROM tasks WHERE id = ?', 't')).toMatchObject({ autonomy_policy: 'v1_confirm', source_kind: 'web' });
      expect(db.get('SELECT employee_id,project_id FROM employee_projects')).toMatchObject({ employee_id: 'emp', project_id: 'p' });
      expect(readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v3-'))).toHaveLength(1);
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls back all v3 changes when migration fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-migration-fail-'));
    const raw = new DatabaseSync(join(dir, 'old.sqlite'));
    const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      db.exec('CREATE TABLE gates(id TEXT PRIMARY KEY)');
      expect(() => migrateV2Sessions(db)).toThrow();
      expect(db.get('SELECT version FROM schema_migrations WHERE version = 3')).toBeUndefined();
      expect(db.all<{ name: string }>('PRAGMA table_info(tasks)').map((row) => row.name)).not.toContain('autonomy_policy');
      expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
// R1: mass deletion (write-time + verify-time) and budget exhaustion gates.
// ---------------------------------------------------------------------------

function seedBulk(opened: ReturnType<typeof tempServer>, count: number): string {
  const project = opened.cp.store.mustProject('prj_demo');
  const home = join(opened.dir, 'bulk-seed-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project.repo_path, 'src/bulk'), { recursive: true });
  for (let file = 1; file <= count; file += 1) {
    const lines = Array.from({ length: 60 }, (_value, index) => `bulk ${file} line ${index + 1}`);
    writeFileSync(join(project.repo_path, `src/bulk/file-${file}.txt`), `${lines.join('\n')}\n`);
  }
  gitOk(project.repo_path, ['add', '--', 'src/bulk'], home);
  gitOk(project.repo_path, ['commit', '-m', 'synthetic bulk baseline'], home);
  return home;
}

function bulkWorkspace(opened: ReturnType<typeof tempServer>, taskId: string): string {
  return opened.cp.store.mustTask(taskId).workspace_path!;
}

function bulkContent(workspace: string, file: number): string {
  return readFileSync(join(workspace, `src/bulk/file-${file}.txt`), 'utf8');
}

async function triggerSession(opened: ReturnType<typeof tempServer>, goalTemplate: string,
  budget: { maxWallMs: number; maxModelCostMilli: number; maxRetries: number }, key: string): Promise<string> {
  const employee = await hire(opened.cp);
  const created = await opened.cp.createTrigger({
    requestId: `req-trigger-${key}`, name: `自动规则 ${key}`, spec: { kind: 'api' }, taskKind: 'coding',
    employeeId: employee.id, projectId: 'prj_demo', goalTemplate, runnerPref: 'auto', budget,
    // v3 契约给 TriggerDefinition 增加了 mode/duty 的默认值；v2 触发规则等价的显式值。
    mode: 'act', duty: true,
    dailyLimit: 5, maxConcurrency: 2, consecutiveFailureLimit: 3,
  }, `create-trigger-${key}`);
  const trigger = created.body.trigger;
  const enabled = await opened.cp.setTriggerState(trigger.id, { expectedVersion: trigger.version, event: 'enable', acknowledgeCodingAutonomy: true }, `enable-trigger-${key}`);
  expect(enabled.body.trigger.state).toBe('enabled');
  const fired = await opened.cp.fireTrigger(trigger.id, { externalId: `ext-${key}`, text: `run ${key}`, refs: {} });
  if (!fired.sessionId) throw new Error('trigger did not create a session');
  return fired.sessionId;
}

function budgetOfJson(opened: ReturnType<typeof tempServer>, taskId: string): {
  maxWallMs: number; baseWallMs?: number; maxModelCostMilli?: number; baseModelCostMilli?: number;
  spentMs: number; spentModelCostMilli?: number; budgetExtensions?: number; costUnknown: boolean;
} {
  return JSON.parse(opened.cp.store.mustTask(taskId).budget_json) as never;
}

class MeterRuntime implements AgentRuntime {
  readonly id = 'fake' as const;
  attempts = 0;
  async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'understand') return { type: 'plan', plan: {
      goal: ctx.snapshot.goal, context: {}, stages: [{ name: '编码', detail: '计量模型费用' }],
      acceptance: ['运行测试'], allowedPaths: ['src/**'], forbidden: [], delivery: 'diff',
    } };
    this.attempts += 1;
    ctx.meter?.({ modelCostMilli: this.attempts === 1 ? 600 : 0 });
    if (this.attempts === 1) ctx.meter?.({ modelCostMilli: 600 });
    if (ctx.signal?.aborted) throw new RuntimeFailure('runtime_cancelled');
    if (!ctx.cwd || !ctx.home) throw new Error('workspace missing');
    writeRepositoryFile(ctx, 'src/meter-note.txt', `attempt ${this.attempts}\n`);
    gitOk(ctx.cwd, ['add', '--', 'src/meter-note.txt'], ctx.home);
    gitOk(ctx.cwd, ['commit', '-m', 'synthetic meter delivery'], ctx.home);
    return { type: 'submit_delivery', claimedSha: gitOk(ctx.cwd, ['rev-parse', 'HEAD'], ctx.home), changedPaths: ['src/meter-note.txt'] };
  }
}

describe('R1 mass deletion and budget gates', () => {
  it('gates the write that would cross the mass-deletion threshold and does not ask again before verify', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      seedBulk(opened, 6);
      const response = await create(opened, '【删除】清理批量文件', 'mass-delete-write');
      expect(response.statusCode).toBe(201);
      const id = response.json().task.id as string;
      const session = opened.cp.getSession(id);
      expect(session.task.state).toBe('waiting');
      expect(session.task.waitReason).toBe('gate');
      const gate = session.session.gates[0]!;
      expect(gate.ruleId).toBe('mass_delete');
      expect(gate.action).toMatchObject({ kind: 'delete_paths', deletedLines: 360 });
      expect(gate.action.kind === 'delete_paths' ? gate.action.paths : []).toHaveLength(6);
      const workspace = bulkWorkspace(opened, id);
      // The pending (crossing) write has not happened; files below the threshold were allowed.
      expect(bulkContent(workspace, 6).trim().split('\n')).toHaveLength(60);
      expect(bulkContent(workspace, 1)).toBe('');
      expect(opened.cp.store.listEvidence(id)).toHaveLength(0);
      const epoch = opened.cp.store.mustTask(id).lease_epoch;
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }, 'mass-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.evidence?.passed).toBe(true);
      const after = bulkWorkspace(opened, id);
      for (let file = 1; file <= 6; file += 1) expect(bulkContent(after, file)).toBe('');
      // One approval covers both detection points: no second mass_delete gate is asked.
      expect(approved.body.session.gates.filter((item) => item.ruleId === 'mass_delete')).toHaveLength(1);
      expect(opened.cp.store.mustTask(id).lease_epoch).toBe(epoch);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  // Y1-1: two gate rounds over a seeded workspace measured 5.6–8.5 s normally but 16.4 s under
  // machine load on 2026-11-10 (`.local/review2-2026-11-10/test.log`), which tripped the default
  // 15 s cap. The work is real (two synchronous gate→approve→re-dispatch rounds), so keep the case
  // and give it a measured 45 s ceiling instead of adding retries or raising the global timeout.
  it('asks again when a new file outside the approved deletion range is removed', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      seedBulk(opened, 7);
      const response = await create(opened, '【删除】清理批量文件', 'mass-delete-seven');
      const id = response.json().task.id as string;
      const first = opened.cp.getSession(id);
      expect(first.task.waitReason).toBe('gate');
      const firstGate = first.session.gates[0]!;
      expect(firstGate.action.kind === 'delete_paths' ? firstGate.action.paths : []).toHaveLength(6);
      const epoch = opened.cp.store.mustTask(id).lease_epoch;
      const approved = await opened.cp.decideGate(id, firstGate.id, { expectedVersion: first.task.version, decision: 'approve' }, 'mass-approve-first');
      expect(approved.body.task.state).toBe('waiting');
      expect(approved.body.task.waitReason).toBe('gate');
      const secondGate = approved.body.session.gates.find((item) => item.state === 'pending' && item.ruleId === 'mass_delete')!;
      expect(secondGate.id).not.toBe(firstGate.id);
      expect(secondGate.action.kind === 'delete_paths' ? secondGate.action.paths : []).toContain('src/bulk/file-7.txt');
      expect(secondGate.action.kind === 'delete_paths' ? secondGate.action.paths : []).toHaveLength(7);
      expect(opened.cp.store.mustTask(id).lease_epoch).toBe(epoch);
      const final = await opened.cp.decideGate(id, secondGate.id, { expectedVersion: approved.body.task.version, decision: 'approve' }, 'mass-approve-second');
      expect(final.body.task.state).toBe('review');
      const workspace = bulkWorkspace(opened, id);
      for (let file = 1; file <= 7; file += 1) expect(bulkContent(workspace, file)).toBe('');
      expect(final.body.session.gates.filter((item) => item.ruleId === 'mass_delete')).toHaveLength(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  }, 45_000);

  it('returns to execute with a gate_rejected note when a mass-deletion gate is refused', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      seedBulk(opened, 6);
      const response = await create(opened, '【删除】清理批量文件', 'mass-delete-reject');
      const id = response.json().task.id as string;
      const session = opened.cp.getSession(id);
      const gate = session.session.gates[0]!;
      const rejected = await opened.cp.decideGate(id, gate.id, { expectedVersion: session.task.version, decision: 'reject', note: '不要删除这些文件' }, 'mass-reject');
      expect(rejected.body.task.state).toBe('review');
      expect(rejected.body.session.gates[0]?.state).toBe('rejected');
      expect(rejected.body.notes.some((note) => note.kind === 'gate_rejected' && note.text.includes('不要删除'))).toBe(true);
      const workspace = bulkWorkspace(opened, id);
      expect(bulkContent(workspace, 6).trim().split('\n')).toHaveLength(60);
      expect(opened.cp.store.listEvidence(id).length).toBeGreaterThan(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('detects mass deletion created without per-write checks and gates before independent verification', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      seedBulk(opened, 6);
      const response = await create(opened, '【删除提交】绕过写入检测清理文件', 'mass-delete-commit');
      const id = response.json().task.id as string;
      const session = opened.cp.getSession(id);
      expect(session.task.state).toBe('waiting');
      expect(session.task.waitReason).toBe('gate');
      const gate = session.session.gates[0]!;
      expect(gate.ruleId).toBe('mass_delete');
      expect(gate.summary).toMatchObject({ phase: 'verify' });
      expect(gate.action).toMatchObject({ kind: 'delete_paths', deletedLines: 360 });
      // verifyCandidate never ran: it is the only writer of platform evidence.
      expect(opened.cp.store.listEvidence(id)).toHaveLength(0);
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }, 'mass-verify-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.evidence?.passed).toBe(true);
      expect(opened.cp.store.listEvidence(id)).toHaveLength(1);
      expect(approved.body.session.gates.find((item) => item.id === gate.id)?.summary).toMatchObject({ phase: 'verify' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps legacy verify-phase push gates (no phase field) returning to verifying after approval', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const policy = defaultGatePolicy();
      policy.rules.find((rule) => rule.id === 'push_branch')!.level = 'confirm';
      await opened.cp.updateGatePolicy(policy, 'legacy-tighten-push');
      const response = await create(opened, '实现功能', 'legacy-phase');
      const id = response.json().task.id as string;
      const waiting = opened.cp.getSession(id);
      expect(waiting.task.waitReason).toBe('gate');
      const gate = waiting.session.gates[0]!;
      expect(gate.ruleId).toBe('push_branch');
      // Simulate a gate row persisted before the `phase` field existed.
      (opened.cp.store as unknown as { db: { run: (sql: string, ...params: unknown[]) => unknown } }).db.run(
        'UPDATE gates SET summary_json = ? WHERE id = ?',
        JSON.stringify({ ruleIds: ['push_branch'], what: '推送任务分支', why: 'matched rule', scope: [waiting.task.branch], consequence: '未批准前不会执行该操作' }), gate.id);
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: waiting.task.version, decision: 'approve' }, 'legacy-phase-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.evidence?.passed).toBe(true);
      expect(approved.body.mr?.simulated).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  // Drive time only once execution is actually parked. Slow Git setup must not consume the budget under test.
  async function withWallBudget(key: string, limit: number,
    check: (opened: ReturnType<typeof tempServer>, id: string) => Promise<void> | void,
    configure?: (opened: ReturnType<typeof tempServer>) => Promise<void>) {
    let markExecutionStarted!: () => void;
    const executionStarted = new Promise<void>((resolve) => { markExecutionStarted = resolve; });
    const runtime = new FakeRuntime();
    const opened = tempServer({ runtime: {
      id: runtime.id,
      run(ctx) {
        const result = runtime.run(ctx);
        if (ctx.nodeType === 'execute') markExecutionStarted();
        return result;
      },
    } });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await configure?.(opened);
      const session = triggerSession(opened, '【慢】墙钟预算测试', { maxWallMs: limit, maxModelCostMilli: 0, maxRetries: 1 }, key);
      await Promise.race([executionStarted, session.then(() => { throw new Error('session settled before execution'); })]);
      await vi.advanceTimersByTimeAsync(limit);
      const id = await session;
      expect(budgetOfJson(opened, id).spentMs).toBe(limit);
      await check(opened, id);
    } finally {
      vi.useRealTimers();
      await opened.release();
      removeTestDir(opened.dir);
    }
  }

  it('opens a budget gate on wall-clock exhaustion, extends once on approval and completes', async () => {
    await withWallBudget('wall', 1800, async (opened, id) => {
      const waiting = opened.cp.getSession(id);
      expect(waiting.task.state).toBe('waiting');
      expect(waiting.task.waitReason).toBe('gate');
      const gate = waiting.session.gates[0]!;
      expect(gate.ruleId).toBe('budget_exceed');
      expect(gate.action).toMatchObject({ kind: 'budget', dimension: 'wall_ms', limit: 3600 });
      expect(gate.summary).toMatchObject({ ruleIds: ['budget_exceed'], phase: 'execute' });
      const before = budgetOfJson(opened, id);
      expect(before.budgetExtensions ?? 0).toBe(0);
      expect(before.costUnknown).toBe(true);
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: waiting.task.version, decision: 'approve' }, 'wall-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.evidence?.passed).toBe(true);
      const after = budgetOfJson(opened, id);
      expect(after.maxWallMs).toBe(3600);
      expect(after.budgetExtensions).toBe(1);
      expect(approved.body.timeline.some((event) => event.type === 'budget.extended')).toBe(true);
    });
  }, 30000);

  it('ends a rejected budget gate as non-retryable budget_exhausted', async () => {
    await withWallBudget('wall-reject', 1500, async (opened, id) => {
      const waiting = opened.cp.getSession(id);
      expect(waiting.task).toMatchObject({ state: 'waiting', waitReason: 'gate' });
      expect(waiting.session.gates).toHaveLength(1);
      const gate = waiting.session.gates[0]!;
      expect(gate.ruleId).toBe('budget_exceed');
      expect(gate.action).toMatchObject({ kind: 'budget', dimension: 'wall_ms', limit: 3000 });
      const rejected = await opened.cp.decideGate(id, gate.id, { expectedVersion: waiting.task.version, decision: 'reject', note: '预算不再追加' }, 'wall-reject-gate');
      expect(rejected.body.task.state).toBe('failed');
      expect(rejected.body.failure).toMatchObject({ code: 'budget_exhausted', retryable: false, recoveryAction: 'new_session' });
      expect(rejected.body.allowedActions).not.toContain('retry');
      expect(rejected.body.session.gates[0]?.state).toBe('rejected');
      await expect(opened.cp.retry(id, { expectedVersion: rejected.body.task.version }, 'wall-reject-retry')).rejects.toThrow('预算已耗尽');
      expect(budgetOfJson(opened, id).maxWallMs).toBe(1500);
    });
  }, 30000);

  it.each([
    { key: 'wall-exhausted', reason: 'the configured budget extensions are exhausted' },
    { key: 'wall-forbid', reason: 'budget_exceed is forbidden' },
  ])('fails without a gate when $reason', async ({ key }) => {
    await withWallBudget(key, 1200, (opened, id) => {
      const session = opened.cp.getSession(id);
      expect(session.task.state).toBe('failed');
      expect(session.failure).toMatchObject({ code: 'budget_exhausted', retryable: false });
      expect(session.session.gates).toHaveLength(0);
    }, async (opened) => {
      const policy = defaultGatePolicy();
      const rule = policy.rules.find((item) => item.id === 'budget_exceed')!;
      if (key === 'wall-forbid') rule.level = 'forbid';
      else rule.params = { maxExtensions: 0 };
      await opened.cp.updateGatePolicy(policy, key);
    });
  }, 30000);

  it('treats cumulative child budget extensions beyond the parent remaining share as a rejection', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const parent = await create(opened, '父会话：并行工作', 'share-parent');
      const parentId = parent.json().task.id as string;
      const child = await create(opened, '子会话：独立工作', 'share-child');
      const childId = child.json().task.id as string;
      const childTask = opened.cp.store.mustTask(childId);
      const childPlan = opened.cp.store.mustPlan(childTask.plan_version_id!);
      // The child already had one extension (base 1000 -> current 2000); a second one would reach 3000.
      opened.cp.store.patchTask(childId, childTask.version, {
        parent_task_id: parentId, root_task_id: parentId, state: 'waiting', wait_reason: 'gate',
        budget_json: JSON.stringify({ maxWallMs: 2000, baseWallMs: 1000, maxVerifyFails: 3, spentMs: 0, verifyFails: 0, costUnknown: true, humanRetries: 0, budgetExtensions: 1 }),
      });
      const parentTask = opened.cp.store.mustTask(parentId);
      opened.cp.store.patchTask(parentId, parentTask.version, {
        budget_json: JSON.stringify({ maxWallMs: 2500, baseWallMs: 2500, maxVerifyFails: 3, spentMs: 1000, verifyFails: 0, costUnknown: true, humanRetries: 0, budgetExtensions: 0 }),
      });
      const action = { kind: 'budget' as const, dimension: 'wall_ms' as const, limit: 3000 };
      const gate = opened.cp.store.insertGate({ taskId: childId, ruleId: 'budget_exceed', epoch: opened.cp.store.mustTask(childId).lease_epoch,
        planHash: childPlan.plan_hash, digest: gateActionDigest(action), action,
        summary: { ruleIds: ['budget_exceed'], what: '超出预算', why: 'matched rule', scope: ['wall_ms'], consequence: '未批准前不会继续执行', phase: 'execute' } });
      opened.cp.store.openHuman(childId, 'gate', { title: '需要你确认：超出预算', gateId: gate.id });
      const paused = opened.cp.getSession(childId);
      const decided = await opened.cp.decideGate(childId, gate.id, { expectedVersion: paused.task.version, decision: 'approve' }, 'share-approve');
      expect(decided.body.task.state).toBe('failed');
      expect(decided.body.failure).toMatchObject({ code: 'budget_exhausted', retryable: false });
      expect(opened.cp.store.mustGate(gate.id).state).toBe('rejected');
      expect(decided.body.timeline.some((event) => event.summary.includes('父会话剩余份额'))).toBe(true);
      expect(budgetOfJson(opened, childId).maxWallMs).toBe(2000);
      expect(budgetOfJson(opened, childId).budgetExtensions).toBe(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  }, 30000);

  it('meters model cost from a trusted callback, gates on exhaustion and extends the limit once', async () => {
    const opened = tempServer({ runtime: new MeterRuntime() });
    try {
      const id = await triggerSession(opened, '模型费用计量', { maxWallMs: 60000, maxModelCostMilli: 1000, maxRetries: 1 }, 'cost');
      const waiting = opened.cp.getSession(id);
      expect(waiting.task.state).toBe('waiting');
      expect(waiting.task.waitReason).toBe('gate');
      const gate = waiting.session.gates[0]!;
      expect(gate.ruleId).toBe('budget_exceed');
      expect(gate.action).toMatchObject({ kind: 'budget', dimension: 'model_cost', limit: 2000 });
      const before = budgetOfJson(opened, id);
      expect(before.spentModelCostMilli).toBe(1200);
      expect(before.costUnknown).toBe(false);
      expect(before.budgetExtensions ?? 0).toBe(0);
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: waiting.task.version, decision: 'approve' }, 'cost-approve');
      expect(approved.body.task.state).toBe('review');
      expect(approved.body.evidence?.passed).toBe(true);
      const after = budgetOfJson(opened, id);
      expect(after.maxModelCostMilli).toBe(2000);
      expect(after.budgetExtensions).toBe(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  }, 30000);
});

/**
 * X8: the read-only session view exposes a coarse plan phase (no plan-stage mapping exists:
 * `checkpoint.stageIndex` counts internal nodes) and the list card carries a platform-only
 * `attention` summary for the homepage "需要你处理" line.
 * Same-project write sessions queue behind each other, so each scenario gets its own data dir.
 */
describe('X8 session progress and attention summaries', () => {
  const server = async () => {
    const opened = tempServer();
    await hire(opened.cp);
    return opened;
  };

  it('derives the coarse plan phase from the platform state and current node, not from plan stages', async () => {
    const planning = await server();
    try {
      const employee = planning.cp.store.listEmployees()[0]!;
      // v1 计划待确认：停在 await_plan_approval 节点，阶段是“理解/规划”。
      const legacy = await toPlan(planning.cp, employee.id, '传统任务');
      expect(planning.cp.getSession(legacy.taskId).plan?.progress).toEqual({ phase: 'understanding' });
    } finally { await planning.release(); removeTestDir(planning.dir); }

    const gatedServer = await server();
    try {
      // v2 依赖闸门停在执行节点。
      const gated = await create(gatedServer, '【依赖】升级依赖', 'x8-phase-gate');
      const gatedId = gated.json().task.id as string;
      expect(gatedServer.cp.store.mustTask(gatedId)).toMatchObject({ state: 'waiting', wait_reason: 'gate' });
      expect(gatedServer.cp.getSession(gatedId).plan?.progress).toEqual({ phase: 'executing' });
    } finally { await gatedServer.release(); removeTestDir(gatedServer.dir); }

    const reviewing = await server();
    try {
      // 已完成的会话没有“进行中”阶段。
      const reviewed = await create(reviewing, '实现一个小功能', 'x8-phase-review');
      const reviewedId = reviewed.json().task.id as string;
      expect(reviewing.cp.store.mustTask(reviewedId).state).toBe('review');
      expect(reviewing.cp.getSession(reviewedId).plan?.progress).toBeNull();
      // 验证中 / 发布待核对：同一会话按平台状态补丁表示运行位置（测试专用，不改变产品判定）。
      reviewing.cp.store.systemPatch(reviewedId, { state: 'verifying', wait_reason: null });
      expect(reviewing.cp.getSession(reviewedId).plan?.progress).toEqual({ phase: 'verifying' });
      reviewing.cp.store.systemPatch(reviewedId, { state: 'waiting', wait_reason: 'publish' });
      expect(reviewing.cp.getSession(reviewedId).plan?.progress).toEqual({ phase: 'publishing' });
    } finally { await reviewing.release(); removeTestDir(reviewing.dir); }
  });

  it('computes a platform-only attention summary inside the session list query', async () => {
    // 闸门：规则中文名（平台标签表），不是模型文本。
    const gatedServer = await server();
    try {
      const gated = await create(gatedServer, '【依赖】升级依赖', 'x8-att-gate');
      const gatedId = gated.json().task.id as string;
      expect(gatedServer.cp.listSessions('inbox').tasks.find((card) => card.id === gatedId)?.attention)
        .toEqual({ kind: 'gate', text: '变更依赖' });
    } finally { await gatedServer.release(); removeTestDir(gatedServer.dir); }

    // 阻塞问题：问题标题（平台问题表）前 60 字。
    const askedServer = await server();
    try {
      const asked = await create(askedServer, '【需要澄清】实现一个小功能', 'x8-att-question');
      const askedId = asked.json().task.id as string;
      expect(askedServer.cp.store.mustTask(askedId)).toMatchObject({ state: 'waiting', wait_reason: 'question' });
      expect(askedServer.cp.listSessions('inbox').tasks.find((card) => card.id === askedId)?.attention)
        .toEqual({ kind: 'question', text: '应按什么范围处理？' });
    } finally { await askedServer.release(); removeTestDir(askedServer.dir); }

    const reviewedServer = await server();
    try {
      const reviewed = await create(reviewedServer, '实现一个小功能', 'x8-att-review');
      const reviewedId = reviewed.json().task.id as string;
      // 待审阅交付。
      expect(reviewedServer.cp.listSessions('inbox').tasks.find((card) => card.id === reviewedId)?.attention)
        .toEqual({ kind: 'review', text: '交付 v1 待你审阅' });
      // 发布待核对：固定文案。
      reviewedServer.cp.store.systemPatch(reviewedId, { state: 'waiting', wait_reason: 'publish' });
      expect(reviewedServer.cp.listSessions('inbox').tasks.find((card) => card.id === reviewedId)?.attention)
        .toEqual({ kind: 'publish', text: '发布结果待核对' });
      // 失败：按平台失败码给固定原因，绝不把内部 failure.message 原文放进列表。
      reviewedServer.cp.store.systemPatch(reviewedId, { state: 'failed', wait_reason: null,
        failure_json: JSON.stringify({ code: 'execution_timeout', message: '内部原文：模型连接凭证失效', retryable: true, recoveryAction: 'retry' }) });
      const failedCard = reviewedServer.cp.listSessions('inbox').tasks.find((card) => card.id === reviewedId);
      expect(failedCard?.attention).toEqual({ kind: 'failed', text: '执行超时已停止' });
      expect(JSON.stringify(failedCard)).not.toContain('内部原文');
      // 进行中的会话没有待处理摘要。
      reviewedServer.cp.store.systemPatch(reviewedId, { state: 'running', wait_reason: null, failure_json: null });
      expect(reviewedServer.cp.listSessions('active').tasks.find((card) => card.id === reviewedId)?.attention).toBeUndefined();
    } finally { await reviewedServer.release(); removeTestDir(reviewedServer.dir); }
  });
});

describe('X4 fixes: plan mapping and report evidence admission', () => {
  const toolCall = async (proxy: Awaited<ReturnType<typeof openRuntimeProxy>>, name: string, args: object) => {
    const response = await fetch(`http://127.0.0.1:${proxy.port}/mcp`, { method: 'POST',
      headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  };
  const toolText = (body: { result: { content: Array<{ text: string }> } }) => body.result.content[0]?.text ?? '';

  it('rejects an unmatchable plan mapping at the tool gateway and accepts the corrected plan', async () => {
    const opened = tempServer();
    try {
      const template = (await readEmployeeTemplate()).template;
      const configuration = { template } as CompiledEmployeeConfiguration;
      const command = { id: 'test-1', kind: 'test' as const, command: 'node test/check.mjs', required: true, cwd: '.', timeoutMs: 30000, resultFormat: 'starmate' as const };
      const ctx: AttemptContext = { taskId: 't', attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'understand',
        cwd: opened.cp.store.mustProject('prj_demo').repo_path, home: opened.dir, fence: () => undefined,
        snapshot: { goal: 'x', planHash: null, planConfirmed: false, allowedPaths: [], answers: [], delivery: null,
          publicNumber: 'T-1', taskKind: 'coding', autonomyPolicy: 'v2_publish', commands: [command] } };
      const planBase = { goal: '修复', context: {}, stages: [{ name: '编码', detail: '改' }], acceptance: ['运行测试'],
        allowedPaths: ['src/**'], forbidden: [], delivery: 'diff' as const };
      const proxy = await openRuntimeProxy(ctx, configuration, { baseUrl: 'http://127.0.0.1:1', model: 'unused' }, fetch);
      try {
        const rejected = await toolCall(proxy, 'starmate_finish', { type: 'plan', plan: { ...planBase,
          acceptanceChecks: [{ text: '运行测试（改写）', commandIds: ['test-1'], required: true }] } });
        expect(rejected.result.isError).toBe(true);
        expect(toolText(rejected)).toContain('计划验收项与命令映射不一致');
        expect(toolText(rejected)).toContain('逐字复制');
        const unknown = await toolCall(proxy, 'starmate_finish', { type: 'plan', plan: { ...planBase,
          acceptanceChecks: [{ text: '运行测试', commandIds: ['missing-command'], required: true }] } });
        expect(unknown.result.isError).toBe(true);
        expect(toolText(unknown)).toContain('平台未配置的命令');
        const accepted = await toolCall(proxy, 'starmate_finish', { type: 'plan', plan: { ...planBase,
          acceptanceChecks: [{ text: '运行测试', commandIds: ['test-1'], required: true }] } });
        expect(accepted.result.isError).toBeUndefined();
        expect(proxy.result()).toMatchObject({ type: 'plan' });
      } finally { await proxy.close(); }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects invalid report evidence lines at submission and accepts the corrected report', async () => {
    const opened = tempServer();
    try {
      const template = (await readEmployeeTemplate()).template;
      const configuration = { template } as CompiledEmployeeConfiguration;
      const repo = ensureSeedRepo(join(opened.dir, 'review-repo'));
      const home = join(opened.dir, 'review-home');
      mkdirSync(home, { recursive: true });
      const baseSha = gitOk(repo.path, ['rev-parse', 'HEAD'], home);
      const ctx: AttemptContext = { taskId: 't', attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'execute',
        cwd: repo.path, home, fence: () => undefined,
        snapshot: { goal: '评审', planHash: `sha256:${'a'.repeat(64)}`, planConfirmed: true, allowedPaths: [], answers: [], delivery: 'report',
          publicNumber: 'T-1', taskKind: 'review', baseSha, autonomyPolicy: 'v2_publish',
          plan: { goal: '评审', context: { requiredSectionIds: ['readme'] }, stages: [{ name: '评审', detail: '只读' }],
            acceptance: ['引用 README 行'], allowedPaths: [], forbidden: [], delivery: 'report' } } };
      const report = (endLine: number) => ({ schemaVersion: 1 as const, taskKind: 'review' as const, baseSha, summary: '只读核对 README。',
        sections: [{ id: 'readme', title: '说明入口', status: 'partial' as const, summary: '静态检查', evidenceIds: ['e1'] }], findings: [],
        evidence: [{ id: 'e1', source: 'scope' as const, path: 'README.md', startLine: 1, endLine, claim: 'README 存在' }], limitations: ['未执行测试'] });
      const proxy = await openRuntimeProxy(ctx, configuration, { baseUrl: 'http://127.0.0.1:1', model: 'unused' }, fetch);
      try {
        const rejected = await toolCall(proxy, 'starmate_finish', { type: 'submit_report', report: report(99) });
        expect(rejected.result.isError).toBe(true);
        expect(toolText(rejected)).toContain('评审报告证据校验未通过（invalid_evidence_lines）');
        const accepted = await toolCall(proxy, 'starmate_finish', { type: 'submit_report', report: report(1) });
        expect(accepted.result.isError).toBeUndefined();
        const result = proxy.result();
        expect(result?.type).toBe('submit_report');
        if (result?.type === 'submit_report') expect(result.report.evidence[0]?.sha256).toMatch(/^sha256:/);
      } finally { await proxy.close(); }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects unmatchable acceptance mappings saved through the plan API', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '映射校验');
      await expect(opened.cp.savePlan(planned.taskId, { expectedVersion: planned.answered.body.task.version,
        acceptance: ['运行测试'], acceptanceChecks: [{ text: '运行测试（改写）', commandIds: ['test-1'], required: true }] }, 'bad-plan'))
        .rejects.toThrow('计划验收项与命令映射不一致');
      const saved = await opened.cp.savePlan(planned.taskId, { expectedVersion: planned.answered.body.task.version,
        acceptance: ['运行测试'], acceptanceChecks: [{ text: '运行测试', commandIds: ['test-1'], required: true }] }, 'good-plan');
      expect(saved.body.plan?.acceptanceChecks).toEqual([{ text: '运行测试', commandIds: ['test-1'], required: true }]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  /**
   * Y1-3（第三轮复核问题 3）：#/studio 的 v1 计划编辑只提交 acceptance/allowedPaths/delivery，
   * 服务端会用库里旧的 acceptanceChecks 继续校验；映射不合规时必须返回可展示的平台文案，
   * 前端才能显示被拒原因而不是静默吞掉。锁定的 payload 结构：400 + code=validation +
   * message 原文、无 details。
   */
  it('rejects the v1 studio plan edit without echoing stale acceptanceChecks, and reports the payload', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, 'v1 计划编辑');
      const taskId = planned.taskId;
      const acceptance = (planned.answered.body.plan?.acceptance ?? []) as string[];
      expect(acceptance.length).toBeGreaterThan(0);
      const kept = acceptance[0]!;
      // 先写入一条与旧 acceptance 逐字匹配的映射（模拟早先由工具/API 保存的计划）。
      const seeded = await opened.cp.savePlan(taskId, { expectedVersion: planned.answered.body.task.version,
        acceptance, acceptanceChecks: [{ text: kept, commandIds: ['test-1'], required: true }] }, 'studio-seed');
      // #studio 的保存请求：没有 acceptanceChecks 字段，acceptance 改为新文案。
      const edited = await opened.app.inject({ method: 'POST', url: `/api/tasks/${taskId}/plan`,
        headers: headers('studio-edit'),
        payload: { expectedVersion: seeded.body.task.version, acceptance: [`${kept}（已更新）`], allowedPaths: ['src/**'], delivery: 'diff' } });
      expect(edited.statusCode).toBe(400);
      const error = (edited.json() as { error: { code: string; message: string; details?: unknown } }).error;
      expect(error.code).toBe('validation');
      expect(error.message).toContain('计划验收项与命令映射不一致');
      expect(error.message).toContain('text 未逐字复制 acceptance 中的任何一项');
      expect(error.message).toContain('请修正后重新提交计划');
      expect(error.details).toBeUndefined();
      // 被拒后计划内容不变，旧映射仍可再次编辑。
      const view = opened.cp.getSession(taskId);
      expect(view.plan?.acceptanceChecks).toEqual([{ text: kept, commandIds: ['test-1'], required: true }]);
      const retried = await opened.app.inject({ method: 'POST', url: `/api/tasks/${taskId}/plan`,
        headers: headers('studio-edit-fixed'),
        payload: { expectedVersion: seeded.body.task.version, acceptance, allowedPaths: ['src/**'], delivery: 'diff' } });
      expect(retried.statusCode).toBe(200);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('archives, soft-deletes and dissolves a terminal task group while retaining audit history', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'lifecycle', goal: '生命周期验收任务', projectId: 'prj_demo', employeeId: employee.id, runnerPref: 'auto' }, 'lifecycle');
      const id = created.body.task.id;
      opened.cp.store.systemPatch(id, { state: 'failed', wait_reason: null, failure_json: JSON.stringify({ code: 'synthetic', message: 'synthetic', retryable: false, recoveryAction: 'human' }) });
      const failed = opened.cp.store.mustTask(id);
      const archived = await opened.cp.archive(id, { expectedVersion: failed.version }, 'lifecycle-archive');
      expect(archived.body.task.archivedAt).toBeTruthy();
      expect(opened.cp.listSessions('recent').tasks.some((task) => task.id === id)).toBe(false);
      const dissolved = await opened.cp.dissolveGroup(id, { expectedVersion: archived.body.task.version }, 'lifecycle-dissolve');
      expect(dissolved.body.task.groupDissolvedAt).toBeTruthy();
      const deleted = await opened.cp.remove(id, { expectedVersion: dissolved.body.task.version, confirm: true }, 'lifecycle-delete');
      expect(deleted.body.task.deletedAt).toBeTruthy();
      const audit = opened.cp.audit(id).items.map((row) => row.action);
      expect(audit).toEqual(expect.arrayContaining(['task.archived', 'group.dissolved', 'task.deleted']));
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
