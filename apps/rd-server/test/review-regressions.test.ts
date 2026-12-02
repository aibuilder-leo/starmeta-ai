import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { requestHash, type ProjectCommand } from '@starmeta-ai/contracts/rd';
import { executeProjectCommand } from '../src/commands';
import { gitOk } from '../src/git';
import { verifyCandidate } from '../src/verify';
import { ensureSeedRepo, Workspace } from '../src/workspace';
import { FakeRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { openServer } from '../src/boot';
import { FakePublisher, type PublishRequest } from '../src/publisher';
import { hire, removeTestDir, tempServer } from './helpers';

function command(text: string): ProjectCommand {
  return { id: 'regression', command: text, kind: 'test', cwd: '.', timeoutMs: 3000, required: true, resultFormat: 'exit_code' };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-final-review-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const repo = ensureSeedRepo(join(dir, 'repo'));
  return { dir, home, repo, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('independent final review regressions', () => {
  it('recovers incomplete request reservations on restart while preserving completed responses and task identity', async () => {
    const opened = tempServer();
    let released = false;
    try {
      const employee = await hire(opened.cp);
      const body = { goal: '【跳过澄清】 interrupted response', employeeId: employee.id, projectId: 'prj_demo', requestId: 'restart-request' };
      const created = await opened.cp.createTask(body, 'completed-request');
      const response = opened.cp.store.getIdem('completed-request');
      opened.cp.store.insertIdem('interrupted-request', requestHash({ op: 'create_task', ...body }));
      await opened.release(); released = true;
      const restarted = openServer(opened.dir);
      try {
        expect(restarted.cp.store.getIdem('completed-request')).toEqual(response);
        const replay = await restarted.cp.createTask(body, 'interrupted-request');
        expect(replay.body.task.id).toBe(created.body.task.id);
        expect(restarted.cp.store.listRuns(created.body.task.id)).toHaveLength(1);
      } finally { await restarted.release(); }
    } finally { if (!released) await opened.release(); removeTestDir(opened.dir); }
  });

  it('rebuilds incomplete managed checkouts and preserves existing valid coding work', async () => {
    const f = fixture();
    try {
      const workspace = new Workspace(join(f.dir, 'data'));
      const viewPath = join(workspace.dataDir, 'read-views', 'T-1001');
      mkdirSync(viewPath, { recursive: true }); writeFileSync(join(viewPath, 'incomplete'), 'interrupted clone');
      const view = workspace.readView({ repoPath: f.repo.path, publicNumber: 'T-1001', baseSha: f.repo.sha });
      expect(gitOk(view.cwd, ['rev-parse', 'HEAD'], view.home)).toBe(f.repo.sha);
      const codingPath = workspace.pathFor('T-1001');
      mkdirSync(codingPath, { recursive: true }); writeFileSync(join(codingPath, 'incomplete'), 'interrupted clone');
      const coding = workspace.prepare({ repoPath: f.repo.path, publicNumber: 'T-1001', branch: 'starmate/T-1001', baseSha: f.repo.sha });
      writeFileSync(join(coding.cwd, 'src/kept.txt'), 'committed implementation');
      gitOk(coding.cwd, ['add', '.'], coding.home); gitOk(coding.cwd, ['commit', '-m', 'keep task work'], coding.home);
      const sha = gitOk(coding.cwd, ['rev-parse', 'HEAD'], coding.home);
      writeFileSync(join(coding.cwd, 'src/pending.txt'), 'uncommitted implementation');
      workspace.prepare({ repoPath: f.repo.path, publicNumber: 'T-1001', branch: 'starmate/T-1001', baseSha: f.repo.sha });
      expect(gitOk(coding.cwd, ['rev-parse', 'HEAD'], coding.home)).toBe(sha);
      expect(readFileSync(join(coding.cwd, 'src/pending.txt'), 'utf8')).toBe('uncommitted implementation');
    } finally { f.cleanup(); }
  });

  it('retries preparation failure at preparation instead of executing without a workspace', async () => {
    const opened = tempServer();
    const prepare = vi.spyOn(Workspace.prototype, 'prepare').mockImplementationOnce(() => { throw new Error('synthetic interrupted checkout'); });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 prepare recovery', employeeId: employee.id, projectId: 'prj_demo', requestId: 'prepare-recovery' }, 'prepare-recovery-create');
      const failed = await opened.cp.start(created.body.task.id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'prepare-recovery-start');
      expect(failed.body.task.state).toBe('failed');
      expect(opened.cp.store.mustTask(failed.body.task.id).checkpoint).toBe('prepare');
      const retry = await opened.cp.retry(failed.body.task.id, { expectedVersion: failed.body.task.version }, 'prepare-recovery-retry');
      expect(retry.body.task.state).toBe('review');
      expect(prepare).toHaveBeenCalledTimes(2);
    } finally { prepare.mockRestore(); await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['before_task', 'after_task'] as const)('does not let a confirmed push exceed the environment publication ceiling (%s revocation)', async (revokeAt) => {
    const publisher = new FakePublisher();
    const publish = vi.spyOn(publisher, 'publish');
    const opened = tempServer({ publisher });
    try {
      const employee = await hire(opened.cp);
      const environment = opened.cp.listEnvironments().environments[0]!;
      const revoke = () => opened.cp.updateEnvironment(environment.id, { expectedVersion: environment.version, capabilities: ['read_code', 'edit_code', 'run_tests', 'submit_report'] }, 'disable-publishing');
      if (revokeAt === 'before_task') await revoke();
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 no publishing capability', employeeId: employee.id, projectId: 'prj_demo', requestId: 'no-publishing' }, 'no-publishing-create');
      if (revokeAt === 'after_task') await revoke();
      try {
        const plan = await opened.cp.savePlan(created.body.task.id, { expectedVersion: created.body.task.version, delivery: 'push' }, 'no-publishing-plan');
        await opened.cp.start(plan.body.task.id, { expectedVersion: plan.body.task.version, planVersionId: plan.body.plan!.id }, 'no-publishing-start');
      } catch { /* Plan admission may reject this before execution. */ }
      expect(publish).not.toHaveBeenCalled();
      expect(opened.cp.getTask(created.body.task.id).task.state).not.toBe('review');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it.each([{ commandIds: [] }, { commandIds: ['unconfigured-check'] }])('does not publish when a required technical acceptance has no executable evidence ($commandIds)', async ({ commandIds }) => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/change.txt'), 'candidate');
      gitOk(f.repo.path, ['add', '.'], f.home);
      gitOk(f.repo.path, ['commit', '-m', 'candidate'], f.home);
      const result = await verifyCandidate({
        repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        allowedPaths: ['src/**'], acceptance: ['required technical condition'], testCommands: [],
        acceptanceChecks: [{ text: 'required technical condition', commandIds, required: true }],
        commands: [command('exit 0')],
      });
      expect(result.checks[0]?.result).toBe('unverified');
      expect(result.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('does not let a delayed old publication overwrite a newer rework delivery', async () => {
    class DelayedReplayPublisher extends FakePublisher {
      calls = 0;
      release: () => void = () => undefined;
      entered = false;
      gate = new Promise<void>((resolve) => { this.release = resolve; });
      override async publish(request: PublishRequest) {
        this.calls += 1;
        if (this.calls === 2) { this.entered = true; await this.gate; }
        return super.publish(request);
      }
    }
    const publisher = new DelayedReplayPublisher();
    const opened = tempServer({ publisher });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 rework publishing', employeeId: employee.id, projectId: 'prj_demo', requestId: 'publish-race' }, 'publish-race-create');
      const plan = await opened.cp.savePlan(created.body.task.id, { expectedVersion: created.body.task.version, delivery: 'push' }, 'publish-race-plan');
      const first = await opened.cp.start(plan.body.task.id, { expectedVersion: plan.body.task.version, planVersionId: plan.body.plan!.id }, 'publish-race-start');
      const oldReplay = opened.cp.replayPublish(first.body.task.id, 'old-publish-replay').catch((error: unknown) => error);
      const deadline = Date.now() + 2000;
      while (!publisher.entered && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(publisher.entered).toBe(true);
      const revised = await opened.cp.decide(first.body.task.id, first.body.task.deliveryVersion, { expectedVersion: first.body.task.version, decision: 'reject', scopeChange: 'none', comment: 'Deliver the next version' }, 'publish-race-rework');
      expect(revised.body.task.state).toBe('review');
      expect(revised.body.evidence?.commitSha).not.toBe(first.body.evidence?.commitSha);
      publisher.release();
      await oldReplay;
      expect(publisher.get(revised.body.task.branch)?.sha).toBe(revised.body.evidence?.commitSha);
    } finally { publisher.release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('resumes a project-lock wait at preparation with the already confirmed plan', async () => {
    const runtime = new FakeRuntime();
    runtime.deferExecute = true;
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const create = (requestId: string) => opened.cp.createTask({ goal: '【跳过澄清】 ' + requestId, employeeId: employee.id, projectId: 'prj_demo', requestId }, requestId + '-key');
      const first = await create('lock-holder');
      const holding = await opened.cp.start(first.body.task.id, { expectedVersion: first.body.task.version, planVersionId: first.body.plan!.id }, 'hold-lock');
      expect(holding.body.task.state).toBe('running');
      const second = await create('lock-waiter');
      const blocked = await opened.cp.start(second.body.task.id, { expectedVersion: second.body.task.version, planVersionId: second.body.plan!.id }, 'wait-for-lock');
      expect(blocked.body.task.waitReason).toBe('resource');
      await opened.cp.stop(holding.body.task.id, { expectedVersion: holding.body.task.version, intent: 'cancel' }, 'release-held-lock');
      runtime.deferExecute = false;
      const resumed = await opened.cp.resume(blocked.body.task.id, { expectedVersion: blocked.body.task.version }, 'resume-lock-waiter');
      expect(resumed.body.task.state).toBe('review');
      expect(resumed.body.plan?.planHash).toBe(blocked.body.plan?.planHash);
      expect(resumed.body.task.runId).toBe(blocked.body.task.runId);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('does not inject a rejected plan upgrade into execution under the old plan hash', async () => {
    class CapturingRuntime extends FakeRuntime {
      execution: AttemptContext['snapshot'] | undefined;
      override async run(context: AttemptContext): Promise<RuntimeResult> {
        if (context.nodeType === 'execute') this.execution = structuredClone(context.snapshot);
        return super.run(context);
      }
    }
    const runtime = new CapturingRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】原始范围', employeeId: employee.id, projectId: 'prj_demo', requestId: 'rejected-upgrade-task' }, 'rejected-upgrade-create');
      const addedScope = '另外再加一个未写入新版计划的模块';
      try {
        await opened.cp.message(created.body.task.id, { expectedVersion: created.body.task.version, text: addedScope, upgrade: true }, 'rejected-upgrade');
      } catch { /* Rejection is allowed, but it must have no authorization side effect. */ }
      const current = opened.cp.getTask(created.body.task.id);
      if (current.plan?.planHash === created.body.plan?.planHash) {
        await opened.cp.start(current.task.id, { expectedVersion: current.task.version, planVersionId: current.plan!.id }, 'confirm-original-plan');
        expect(JSON.stringify(runtime.execution)).not.toContain(addedScope);
      } else {
        expect(current.task.waitReason).toBe('plan');
        expect(current.plan?.goal).toContain(addedScope);
      }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['createWorkflow', 'insertRun'] as const)('recovers an interrupted task creation at %s without returning an orphan requestId', async (method) => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const body = { goal: '【跳过澄清】 creation recovery', employeeId: employee.id, projectId: 'prj_demo', requestId: 'creation-failure-' + method };
      const failure = vi.spyOn(opened.cp.store, method).mockImplementationOnce(() => { throw new Error('Synthetic durable write failure'); });
      await expect(opened.cp.createTask(body, 'first-create-' + method)).rejects.toThrow('Synthetic durable write failure');
      failure.mockRestore();
      const retry = await opened.cp.createTask(body, 'retry-create-' + method);
      expect(retry.body.task.state).toBe('waiting');
      expect(retry.body.task.waitReason).toBe('plan');
      expect(opened.cp.store.listRuns(retry.body.task.id)).toHaveLength(1);
      expect(opened.cp.store.nodes(retry.body.task.id)).toHaveLength(7);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('makes interrupted employee creation retryable after server restart', async () => {
    const opened = tempServer();
    let released = false;
    try {
      const employee = opened.cp.store.insertEmployee({ name: 'Interrupted employee', templateId: 'backend-engineer', scopeText: '',
        projectId: 'prj_demo', environmentId: 'env_local', state: 'creating', setup: null, caps: {}, requestId: 'interrupted-hire', requestHash: 'synthetic' });
      await opened.release(); released = true;
      const restarted = openServer(opened.dir);
      try {
        expect(restarted.cp.store.mustEmployee(employee.id).state).toBe('needs_setup');
        const retried = await restarted.cp.retrySetup(employee.id, 'retry-interrupted-hire');
        expect(retried.body.employee.state).toBe('ready');
      } finally { await restarted.release(); }
    } finally { if (!released) await opened.release(); removeTestDir(opened.dir); }
  });

  it('does not certify a candidate after verification commands rewrite tracked source', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/value.txt'), 'broken candidate');
      gitOk(f.repo.path, ['add', '.'], f.home);
      gitOk(f.repo.path, ['commit', '-m', 'broken candidate'], f.home);
      const candidate = gitOk(f.repo.path, ['rev-parse', 'HEAD'], f.home);
      const result = await verifyCandidate({
        repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        claimedSha: candidate, allowedPaths: ['src/**'], acceptance: [], testCommands: [],
        commands: [command('node -e "const f=require(\'fs\');f.writeFileSync(\'src/value.txt\',\'fixed only in test checkout\');process.exit(0)"')],
      });
      expect(result.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('cannot temporarily rewrite tracked source by renaming its parent directory', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/value.txt'), 'broken candidate');
      gitOk(f.repo.path, ['add', '.'], f.home);
      gitOk(f.repo.path, ['commit', '-m', 'broken candidate'], f.home);
      const script = "const f=require('fs');f.renameSync('src','moved');const original=f.readFileSync('moved/value.txt');f.writeFileSync('moved/value.txt','temporary repaired source');if(f.readFileSync('moved/value.txt','utf8')!=='temporary repaired source')process.exit(1);f.writeFileSync('moved/value.txt',original);f.renameSync('moved','src')";
      const result = await verifyCandidate({
        repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        allowedPaths: ['src/**'], acceptance: [], testCommands: [],
        commands: [command('node -e ' + JSON.stringify(script))],
      });
      expect(result.passed).toBe(false);
      expect(result.tests[0]?.reason).toBe('sandbox_policy_denied');
    } finally { f.cleanup(); }
  });

  it('checks both sides of a Git rename against the authorized and protected paths', async () => {
    const f = fixture();
    try {
      renameSync(join(f.repo.path, 'README.md'), join(f.repo.path, 'src/README.md'));
      gitOk(f.repo.path, ['add', '-A'], f.home);
      gitOk(f.repo.path, ['commit', '-m', 'move protected source into allowed directory'], f.home);
      const result = await verifyCandidate({
        repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        allowedPaths: ['src/**'], protectedPaths: ['README.md'], acceptance: [], testCommands: [],
        commands: [command('exit 0')],
      });
      expect(result.rangeCheck).toBe('fail');
      expect(result.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('does not report a command complete while a background descendant can still mutate its workspace', async () => {
    const f = fixture();
    try {
      const childCode = "setTimeout(()=>{require('fs').writeFileSync('late.txt','late mutation');process.exit(0)},400)";
      writeFileSync(join(f.repo.path, 'test/background.mjs'), [
        "import { spawn } from 'node:child_process';",
        'const child = spawn(process.execPath, ' + JSON.stringify(['-e', childCode]) + ', { stdio: "ignore" });',
        'child.unref();',
      ].join('\n'));
      const result = await executeProjectCommand(command('node test/background.mjs'), { cwd: f.repo.path, home: f.home });
      expect(result.status).toBe('fail');
      expect(result.reason).toBe('sandbox_policy_denied');
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(existsSync(join(f.repo.path, 'late.txt'))).toBe(false);
    } finally { f.cleanup(); }
  });

  it('cancellation kills a directly launched process even when it ignores SIGTERM', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'test/background.mjs'), [
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM',()=>{});",
        "writeFileSync('ready.txt','ready');",
        "setTimeout(()=>{writeFileSync('late.txt','survived cancellation');process.exit(0)},650);",
      ].join('\n'));
      const controller = new AbortController();
      const pending = executeProjectCommand(command('node test/background.mjs'), { cwd: f.repo.path, home: f.home, signal: controller.signal });
      const deadline = Date.now() + 2000;
      while (!existsSync(join(f.repo.path, 'ready.txt')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(existsSync(join(f.repo.path, 'ready.txt'))).toBe(true);
      controller.abort();
      expect((await pending).status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 850));
      expect(existsSync(join(f.repo.path, 'late.txt'))).toBe(false);
    } finally { f.cleanup(); }
  });

  it('also contains a descendant that creates a separate process group', async () => {
    const f = fixture();
    try {
      const childCode = "setTimeout(()=>{require('fs').writeFileSync('late.txt','detached mutation');process.exit(0)},400)";
      writeFileSync(join(f.repo.path, 'test/detached.mjs'), [
        "import { spawn } from 'node:child_process';",
        'const child = spawn(process.execPath, ' + JSON.stringify(['-e', childCode]) + ', { detached: true, stdio: "ignore" });',
        'child.unref();',
      ].join('\n'));
      const result = await executeProjectCommand(command('node test/detached.mjs'), { cwd: f.repo.path, home: f.home });
      expect(result.status).toBe('fail');
      expect(result.reason).toBe('sandbox_policy_denied');
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(existsSync(join(f.repo.path, 'late.txt'))).toBe(false);
    } finally { f.cleanup(); }
  });
});
