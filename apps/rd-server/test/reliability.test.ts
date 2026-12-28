import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorCodes, ReviewReport, type ProjectCommand } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import { openServer } from '../src/boot';
import { FakePublisher, type PublishRequest } from '../src/publisher';
import { FakeRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { hire, removeTestDir, tempServer } from './helpers';

class CaptureRuntime extends FakeRuntime {
  calls: Array<{ nodeType: string; cwd: string | null; snapshot: AttemptContext['snapshot'] }> = [];
  override async run(context: AttemptContext): Promise<RuntimeResult> {
    this.calls.push({ nodeType: context.nodeType, cwd: context.cwd, snapshot: structuredClone(context.snapshot) });
    return super.run(context);
  }
}

class ReportRuntime extends CaptureRuntime {
  executions = 0;
  override async run(context: AttemptContext): Promise<RuntimeResult> {
    this.calls.push({ nodeType: context.nodeType, cwd: context.cwd, snapshot: structuredClone(context.snapshot) });
    if (context.nodeType === 'understand') return {
      type: 'plan', plan: {
        goal: context.snapshot.goal, context: { requiredSectionIds: ['readme'] },
        stages: [{ name: '对照', detail: 'Read fixed repository evidence' }],
        acceptance: ['Review README with file-line evidence'], allowedPaths: [],
        forbidden: ['write', 'command', 'publish'], delivery: 'report',
      },
    };
    this.executions += 1;
    expect(context.snapshot.planConfirmed).toBe(true);
    expect(context.snapshot.taskKind).toBe('review');
    const report = ReviewReport.parse({
      schemaVersion: 1, taskKind: 'review', baseSha: context.snapshot.baseSha,
      summary: 'Static review version ' + this.executions,
      sections: [{ id: 'readme', title: 'README', status: 'covered', summary: 'README is present at the fixed baseline', evidenceIds: ['readme-source'] }],
      findings: [],
      evidence: [{ id: 'readme-source', source: 'scope', path: 'README.md', startLine: 1, endLine: 1, claim: 'Repository scope is documented', quote: '# 本地演示仓库' }],
      limitations: ['Static review only; no target project command executed.'],
    });
    return { type: 'submit_report', report };
  }
}

class CountingPublisher extends FakePublisher {
  calls = 0;
  override async publish(request: PublishRequest) { this.calls += 1; return super.publish(request); }
}

async function waitUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for observable task state');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('RD reliability through the actual control plane and Git fixtures', () => {
  it('requires approved project commands and a required test for coding while review stays available', async () => {
    const opened = tempServer({ runtime: new ReportRuntime() });
    try {
      const employee = await hire(opened.cp);
      const environment = opened.cp.listEnvironments().environments[0]!;
      await opened.cp.updateEnvironment('env_local', { expectedVersion: environment.version, dependencyPolicy: 'none' }, 'no-commands-policy');
      const body = { goal: 'Requires a verified coding delivery', employeeId: employee.id, projectId: 'prj_demo', requestId: 'no-commands-code' };
      await expect(opened.cp.createTask(body, 'deny-policy')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
      const review = await opened.cp.createTask({ ...body, goal: 'Review without commands', taskKind: 'review', requestId: 'no-commands-review' }, 'allow-read-only');
      expect(review.body.task.waitReason).toBe('plan');
      const currentEnvironment = opened.cp.listEnvironments().environments[0]!;
      await opened.cp.updateEnvironment('env_local', { expectedVersion: currentEnvironment.version, dependencyPolicy: 'approved_commands' }, 'restore-command-policy');
      const project = opened.cp.store.mustProject('prj_demo');
      await opened.cp.updateProject(project.id, { expectedVersion: project.version, commands: [{ id: 'optional', kind: 'test', command: 'node test/check.mjs', required: false, cwd: '.', timeoutMs: 30_000, resultFormat: 'starmate' }] }, 'no-required-check');
      await expect(opened.cp.createTask({ ...body, requestId: 'no-required-test' }, 'deny-no-required-test')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('freezes environment versions for old tasks and persists CAS updates across restart', async () => {
    const runtime = new ReportRuntime();
    const opened = tempServer({ runtime });
    let released = false;
    try {
      const employee = await hire(opened.cp);
      const oldTask = await opened.cp.createTask({ goal: 'Old environment report', taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', requestId: 'old-environment' }, 'old-environment-key');
      const oldVersion = opened.cp.listEnvironments().environments[0]!.version;
      const updated = await opened.cp.updateEnvironment('env_local', { expectedVersion: oldVersion, capabilities: ['read_code', 'submit_report'], dependencyPolicy: 'none', protectedPaths: ['secrets/**'] }, 'update-environment');
      expect(updated.body.environments[0]?.version).toBe(oldVersion + 1);
      await expect(opened.cp.updateEnvironment('env_local', { expectedVersion: oldVersion, dependencyPolicy: 'approved_commands' }, 'stale-environment')).rejects.toMatchObject({ code: ErrorCodes.version_conflict });
      const next = await opened.cp.createTask({ goal: 'New environment report', taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', requestId: 'new-environment' }, 'new-environment-key');
      expect(next.body.task.configuration?.environmentVersion).toBe(oldVersion + 1);
      expect(oldTask.body.task.configuration?.environmentVersion).toBe(oldVersion);
      expect(runtime.calls.at(-1)?.snapshot.environmentCapabilities).toEqual(['read_code', 'submit_report']);
      expect(runtime.calls.at(-1)?.snapshot.commands).toEqual([]);
      expect(runtime.calls.at(-1)?.snapshot.protectedPaths).toContain('secrets/**');
      await expect(opened.cp.createTask({ goal: 'Coding denied by current capability set', employeeId: employee.id, projectId: 'prj_demo', requestId: 'no-edit-capability' }, 'no-edit-capability-key')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
      await opened.cp.start(oldTask.body.task.id, { expectedVersion: oldTask.body.task.version, planVersionId: oldTask.body.plan!.id }, 'start-old-environment');
      const frozen = JSON.parse(opened.cp.store.mustTask(oldTask.body.task.id).project_snapshot_json!) as { environment: { capabilities: string[]; protectedPaths: string[] } };
      expect(frozen.environment.capabilities).toContain('edit_code');
      expect(frozen.environment.protectedPaths).not.toContain('secrets/**');
      expect(runtime.calls.at(-1)?.snapshot.configBinding?.environmentVersion).toBe(String(oldVersion));
      expect(runtime.calls.at(-1)?.snapshot.environmentCapabilities).toEqual(['read_code', 'submit_report']);
      expect(runtime.calls.at(-1)?.snapshot.commands).toEqual([]);
      expect(runtime.calls.at(-1)?.snapshot.protectedPaths).toContain('secrets/**');
      await opened.release(); released = true;
      const restarted = openServer(opened.dir, { runtime: new ReportRuntime() });
      try {
        expect(restarted.cp.listEnvironments().environments[0]?.version).toBe(oldVersion + 1);
        expect(restarted.cp.listEnvironments().environments[0]?.dependencyPolicy).toBe('none');
        expect(restarted.cp.getTask(oldTask.body.task.id).task.configuration?.environmentVersion).toBe(oldVersion);
      } finally { await restarted.release(); }
    } finally { if (!released) await opened.release(); removeTestDir(opened.dir); }
  });

  it('retries report execution after invalid evidence so the agent can actually correct the report', async () => {
    class CorrectableReportRuntime extends ReportRuntime {
      invalid = true;
      override async run(context: AttemptContext): Promise<RuntimeResult> {
        const result = await super.run(context);
        if (result.type === 'submit_report' && this.invalid) result.report.evidence[0]!.endLine = 999;
        return result;
      }
    }
    const runtime = new CorrectableReportRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: 'Review with repairable evidence', taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', requestId: 'repair-report' }, 'repair-report-create');
      const failed = await opened.cp.start(created.body.task.id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'repair-report-start');
      expect(failed.body.task.state).toBe('failed');
      expect(failed.body.report).toBeNull();
      expect(failed.body.failure?.code).toBe('invalid_evidence_lines');
      const failedExecutions = runtime.executions;
      expect(failedExecutions).toBe(failed.body.task.budget.maxVerifyFails);
      runtime.invalid = false;
      const repaired = await opened.cp.retry(failed.body.task.id, { expectedVersion: failed.body.task.version }, 'repair-report-retry');
      expect(repaired.body.task.state).toBe('review');
      expect(runtime.executions).toBe(failedExecutions + 1);
      expect(JSON.stringify(runtime.calls.at(-1)?.snapshot.failureEvidence)).toContain('invalid_evidence_lines');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['pause', 'cancel'] as const)('confirms %s after a slow runtime stop without a stale version conflict', async (intent) => {
    class SlowStopRuntime extends CaptureRuntime {
      executing: AttemptContext | undefined;
      stopConfirmed = false;
      override async run(context: AttemptContext): Promise<RuntimeResult> {
        if (context.nodeType !== 'execute') return super.run(context);
        this.executing = context;
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error('Synthetic execution stopped'));
          if (context.signal?.aborted) abort();
          else context.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      async stop() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        this.stopConfirmed = true;
      }
    }
    const runtime = new SlowStopRuntime();
    const opened = tempServer({ runtime, backgroundTasks: true });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 slow execution', employeeId: employee.id, projectId: 'prj_demo', requestId: 'slow-stop-' + intent }, 'slow-create-' + intent);
      const id = created.body.task.id;
      await waitUntil(() => opened.cp.getTask(id).task.waitReason === 'plan');
      const plan = opened.cp.getTask(id);
      await opened.cp.start(id, { expectedVersion: plan.task.version, planVersionId: plan.plan!.id }, 'slow-start-' + intent);
      await waitUntil(() => Boolean(runtime.executing));
      const running = opened.cp.getTask(id);
      const stopped = await opened.cp.stop(id, { expectedVersion: running.task.version, intent }, 'slow-stop-key-' + intent);
      expect(runtime.stopConfirmed).toBe(true);
      expect(runtime.executing?.signal?.aborted).toBe(true);
      expect(stopped.body.task.state).toBe(intent === 'pause' ? 'stopped' : 'cancelled');
      expect(stopped.body.task.runId).toBe(running.task.runId);
      expect(opened.cp.store.mustProject('prj_demo').write_lock_attempt_id).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(opened.cp.getTask(id).task.state).toBe(intent === 'pause' ? 'stopped' : 'cancelled');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('does not start or rework tasks after their employee is paused', async () => {
    const runtime = new ReportRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: 'Read-only plan', taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', requestId: 'paused-plan' }, 'paused-plan-key');
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: employee.version, state: 'paused' }, 'pause-before-start');
      await expect(opened.cp.start(created.body.task.id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'denied-start')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
      const pausedEmployee = opened.cp.store.mustEmployee(employee.id);
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: pausedEmployee.version, state: 'ready' }, 'resume-employee');
      const current = opened.cp.getTask(created.body.task.id);
      const first = await opened.cp.start(current.task.id, { expectedVersion: current.task.version, planVersionId: current.plan!.id }, 'allowed-start');
      const readyEmployee = opened.cp.store.mustEmployee(employee.id);
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: readyEmployee.version, state: 'paused' }, 'pause-before-rework');
      await expect(opened.cp.decide(first.body.task.id, first.body.task.deliveryVersion, { expectedVersion: first.body.task.version, decision: 'reject', comment: 'Clarify result' }, 'denied-rework')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
      expect(runtime.executions).toBe(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('resumes a persisted verification checkpoint without rerunning the agent or leaving a resource request', async () => {
    const runtime = new ReportRuntime();
    const opened = tempServer({ runtime });
    let released = false;
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: 'Review before restart', taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', requestId: 'restart-review' }, 'restart-key');
      const first = await opened.cp.start(created.body.task.id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'restart-start');
      const taskId = first.body.task.id;
      opened.cp.store.systemPatch(taskId, { state: 'verifying', wait_reason: null, checkpoint: 'verify' });
      opened.cp.store.patchNode(opened.cp.store.nodeByType(taskId, 'verify').id, { status: 'active', ended_at: null });
      await opened.release();
      released = true;
      const afterRuntime = new ReportRuntime();
      const after = openServer(opened.dir, { runtime: afterRuntime });
      try {
        const blocked = after.cp.getTask(taskId);
        expect(blocked.task.state).toBe('waiting');
        expect(blocked.task.waitReason).toBe('resource');
        const resumed = await after.cp.resume(taskId, { expectedVersion: blocked.task.version }, 'resume-checkpoint');
        expect(resumed.body.task.state).toBe('review');
        expect(afterRuntime.calls).toHaveLength(0);
        expect(after.cp.pending().items.some((item) => item.taskId === taskId && item.type === 'resource')).toBe(false);
      } finally { await after.release(); }
    } finally { if (!released) await opened.release(); removeTestDir(opened.dir); }
  });

  it('does not activate an incomplete revision when a configuration update fails', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const priorRevision = opened.cp.store.mustEmployee(employee.id).active_revision_id;
      await expect(opened.cp.updateEmployee(employee.id, { expectedVersion: employee.version, templateVersion: 'unavailable-99' }, 'bad-template')).rejects.toMatchObject({ code: ErrorCodes.validation });
      const after = opened.cp.store.mustEmployee(employee.id);
      expect(after.active_revision_id).toBe(priorRevision);
      expect(opened.cp.store.revision(after.active_revision_id!)?.bundle_path).toBeTruthy();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('deduplicates concurrent requests with the same business requestId across transport keys', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const body = { goal: 'Concurrent duplicate task', employeeId: employee.id, projectId: 'prj_demo', requestId: 'concurrent-task' };
      const results = await Promise.allSettled([
        opened.cp.createTask(body, 'concurrent-transport-1'),
        opened.cp.createTask(body, 'concurrent-transport-2'),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      const successful = results.filter((result) => result.status === 'fulfilled');
      expect(successful[0]?.value.body.task.id).toBe(successful[1]?.value.body.task.id);
      expect(opened.cp.store.listRuns(successful[0]!.value.body.task.id)).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('does not feed an unconfirmed scope expansion into the approved execution snapshot', async () => {
    const runtime = new CaptureRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 approved task', employeeId: employee.id, projectId: 'prj_demo', requestId: 'scope-task' }, 'scope-task-key');
      const unapproved = '另外再加一个导出模块';
      const proposal = await opened.cp.message(created.body.task.id, { expectedVersion: created.body.task.version, text: unapproved }, 'scope-proposal');
      expect('requires' in proposal.body && proposal.body.requires).toBe('plan_upgrade');
      await opened.cp.start(created.body.task.id, { expectedVersion: proposal.body.task.version, planVersionId: created.body.plan!.id }, 'start-original-scope');
      const executed = runtime.calls.find((call) => call.nodeType === 'execute')!;
      expect(JSON.stringify(executed.snapshot)).not.toContain(unapproved);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejecting a forced expansion does not silently persist it as an instruction', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 authorized goal', employeeId: employee.id, projectId: 'prj_demo', requestId: 'forced-task' }, 'forced-task-key');
      await expect(opened.cp.message(created.body.task.id, { expectedVersion: created.body.task.version, text: '另外再加一个未授权模块', forceContinue: true }, 'force-denied')).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
      expect(opened.cp.store.inputs(created.body.task.id)).toHaveLength(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('freezes configured branch, employee revision and project commands instead of current HEAD or later updates', async () => {
    const runtime = new CaptureRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const project = opened.cp.store.mustProject('prj_demo');
      const mainSha = gitOk(project.repo_path, ['rev-parse', 'main'], opened.dir);
      gitOk(project.repo_path, ['checkout', '-b', 'other'], opened.dir);
      writeFileSync(join(project.repo_path, 'other-only.txt'), 'Other branch');
      gitOk(project.repo_path, ['add', '.'], opened.dir);
      gitOk(project.repo_path, ['commit', '-m', 'other branch'], opened.dir);
      const otherSha = gitOk(project.repo_path, ['rev-parse', 'HEAD'], opened.dir);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 fixed baseline', employeeId: employee.id, projectId: project.id, requestId: 'frozen-task' }, 'frozen-key');
      const id = created.body.task.id;
      expect(created.body.task.baseSha).toBe(mainSha);
      expect(runtime.calls[0]?.cwd).toBeTruthy();
      expect(existsSync(join(runtime.calls[0]!.cwd!, 'other-only.txt'))).toBe(false);
      const before = opened.cp.store.mustTask(id);
      const oldBinding = before.runtime_binding_json;
      const oldProject = before.project_snapshot_json;
      const updated = await opened.cp.updateEmployee(employee.id, { expectedVersion: employee.version, scopeText: 'Changed role scope' }, 'update-employee');
      const command: ProjectCommand = { id: 'new-check', kind: 'test', command: 'node -e "process.exit(1)"', required: true, cwd: '.', timeoutMs: 30_000, resultFormat: 'exit_code' };
      await opened.cp.updateProject(project.id, { expectedVersion: project.version, baseBranch: 'other', commands: [command] }, 'update-project');
      expect(opened.cp.store.mustEmployee(employee.id).active_revision_id).not.toBe(before.revision_id);
      expect(opened.cp.store.mustTask(id).runtime_binding_json).toBe(oldBinding);
      expect(opened.cp.store.mustTask(id).project_snapshot_json).toBe(oldProject);
      const started = await opened.cp.start(id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'start-frozen');
      expect(started.body.task.state).toBe('review');
      const executed = runtime.calls.find((call) => call.nodeType === 'execute')!;
      expect(executed.snapshot.configBinding?.revisionId).toBe(before.revision_id);
      expect(executed.snapshot.commands?.some((item) => item.id === command.id)).toBe(false);
      const next = await opened.cp.createTask({ goal: '【跳过澄清】 next version', employeeId: updated.body.employee.id, projectId: project.id, requestId: 'new-task' }, 'new-key');
      expect(next.body.task.baseSha).toBe(otherSha);
      expect(next.body.task.configuration?.revisionId).not.toBe(before.revision_id);
      expect(runtime.calls.at(-1)?.snapshot.commands).toEqual([command]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('delivers immutable report versions and rework evidence without repository writes, tests or publishing', async () => {
    const runtime = new ReportRuntime();
    const publisher = new CountingPublisher();
    const opened = tempServer({ runtime, publisher, commands: [{ id: 'never-run', kind: 'test', command: 'node -e "throw Error()"', required: true, cwd: '.', timeoutMs: 1000, resultFormat: 'exit_code' }] });
    try {
      const employee = await hire(opened.cp);
      const project = opened.cp.store.mustProject('prj_demo');
      const originalSha = gitOk(project.repo_path, ['rev-parse', 'HEAD'], opened.dir);
      const originalReadme = readFileSync(join(project.repo_path, 'README.md'), 'utf8');
      const created = await opened.cp.createTask({ goal: 'Review product coverage', taskKind: 'review', employeeId: employee.id, projectId: project.id, requestId: 'review-task' }, 'review-key');
      const first = await opened.cp.start(created.body.task.id, { expectedVersion: created.body.task.version, planVersionId: created.body.plan!.id }, 'review-start');
      expect(first.body.task.state).toBe('review');
      expect(first.body.evidence?.tests).toEqual([]);
      expect(first.body.report?.summary).toBe('Static review version 1');
      expect(publisher.calls).toBe(0);
      expect(gitOk(project.repo_path, ['status', '--porcelain'], opened.dir)).toBe('');
      expect(gitOk(project.repo_path, ['rev-parse', 'HEAD'], opened.dir)).toBe(originalSha);
      expect(readFileSync(join(project.repo_path, 'README.md'), 'utf8')).toBe(originalReadme);
      const row = opened.cp.store.mustTask(created.body.task.id);
      expect(gitOk(row.workspace_path!, ['status', '--porcelain'], row.home_path!)).toBe('');
      const revised = await opened.cp.decide(created.body.task.id, 1, { expectedVersion: first.body.task.version, decision: 'reject', scopeChange: 'none', comment: 'Clarify the static review limit' }, 'report-rework');
      expect(revised.body.task.state).toBe('review');
      expect(revised.body.task.deliveryVersion).toBe(2);
      expect(revised.body.report?.summary).toBe('Static review version 2');
      expect(revised.body.deliveries).toHaveLength(2);
      expect(revised.body.deliveries.find((item) => item.version === 1)?.report?.summary).toBe('Static review version 1');
      expect(JSON.stringify(runtime.calls.at(-1)?.snapshot.rework)).toContain('Clarify the static review limit');
      expect(runtime.calls.find((call) => call.nodeType === 'execute')?.snapshot.previousReport).toBeUndefined();
      expect(runtime.calls.at(-1)?.snapshot.previousReport).toMatchObject({ source: 'untrusted_previous_report', deliveryVersion: 1, report: first.body.report });
      expect(runtime.calls.at(-1)?.snapshot.previousReport?.reportHash).toMatch(/^sha256:/);
      const third = await opened.cp.decide(created.body.task.id, 2, { expectedVersion: revised.body.task.version, decision: 'reject', scopeChange: 'none', comment: 'Correct the second report citations only' }, 'report-second-rework');
      expect(runtime.calls.at(-1)?.snapshot.previousReport).toMatchObject({ deliveryVersion: 2, report: revised.body.report });
      expect(third.body.deliveries.find((item) => item.version === 1)?.report).toEqual(first.body.report);
      expect(third.body.task.deliveryVersion).toBe(3);
      await expect(opened.cp.replayPublish(created.body.task.id, 'report-publish')).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
      expect(publisher.calls).toBe(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('closes understanding exceptions and retries understanding with a new Run and the same frozen configuration', async () => {
    class FailOnce extends CaptureRuntime {
      first = true;
      override async run(context: AttemptContext): Promise<RuntimeResult> {
        if (this.first) { this.first = false; throw new Error('Synthetic model failure'); }
        return super.run(context);
      }
    }
    const runtime = new FailOnce();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const failed = await opened.cp.createTask({ goal: '【跳过澄清】 retry model failure', employeeId: employee.id, projectId: 'prj_demo', requestId: 'fail-task' }, 'fail-key');
      expect(failed.body.task.state).toBe('failed');
      expect(failed.body.failure?.retryable).toBe(true);
      expect(opened.cp.store.mustTask(failed.body.task.id).checkpoint).toBe('understand');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_attempt_id).toBeNull();
      const retried = await opened.cp.retry(failed.body.task.id, { expectedVersion: failed.body.task.version }, 'retry-understand');
      expect(retried.body.task.state).toBe('waiting');
      expect(retried.body.task.waitReason).toBe('plan');
      expect(retried.body.task.runId).not.toBe(failed.body.task.runId);
      expect(retried.body.task.configuration?.revisionId).toBe(failed.body.task.configuration?.revisionId);
      expect(runtime.calls.at(-1)?.nodeType).toBe('understand');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps ordinary remarks on the timeline and passes only the confirmed plan into execution', async () => {
    const runtime = new CaptureRuntime();
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 check notes', employeeId: employee.id, projectId: 'prj_demo', requestId: 'notes-task' }, 'notes-key');
      const note = await opened.cp.message(created.body.task.id, { expectedVersion: created.body.task.version, text: '保留兼容接口与中文错误提示' }, 'add-note');
      const saved = await opened.cp.savePlan(created.body.task.id, { expectedVersion: note.body.task.version, acceptance: ['必须验证兼容接口'] }, 'save-acceptance');
      await opened.cp.start(created.body.task.id, { expectedVersion: saved.body.task.version, planVersionId: saved.body.plan!.id }, 'start-notes');
      const executed = runtime.calls.find((call) => call.nodeType === 'execute')!;
      expect(note.body.notes).toContainEqual(expect.objectContaining({kind:'note',text:'保留兼容接口与中文错误提示'}));
      expect(JSON.stringify(executed.snapshot)).not.toContain('保留兼容接口与中文错误提示');
      expect(executed.snapshot.plan?.acceptance).toEqual(['必须验证兼容接口']);
      expect(executed.snapshot.plan?.forbidden).toContain('部署');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('returns an asynchronous task ID before understanding and deduplicates requestId across transport retries', async () => {
    class HoldingRuntime extends FakeRuntime {
      context: AttemptContext | undefined;
      stops: string[] = [];
      override async run(context: AttemptContext): Promise<RuntimeResult> {
        this.context = context;
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error('Synthetic runtime stopped'));
          if (context.signal?.aborted) abort();
          else context.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      async stop(taskId: string) { this.stops.push(taskId); }
    }
    const runtime = new HoldingRuntime();
    const opened = tempServer({ runtime, backgroundTasks: true });
    try {
      const employee = await hire(opened.cp);
      const body = { goal: 'Wait for real cancellation', employeeId: employee.id, projectId: 'prj_demo', requestId: 'pending-task' };
      const created = await opened.cp.createTask(body, 'create-first');
      expect(created.status).toBe(202);
      expect(created.body.task.state).toBe('understanding');
      await waitUntil(() => runtime.context !== undefined);
      const duplicate = await opened.cp.createTask(body, 'create-transport-retry');
      expect(duplicate.body.task.id).toBe(created.body.task.id);
      expect(opened.cp.store.listRuns(created.body.task.id)).toHaveLength(1);
      await expect(opened.cp.createTask({ ...body, goal: 'Changed request' }, 'conflicting-request')).rejects.toMatchObject({ code: ErrorCodes.idempotency_conflict });
      await opened.cp.setKillSwitch(true, 'emergency-stop');
      await waitUntil(() => runtime.context!.signal!.aborted);
      expect(runtime.stops).toContain(created.body.task.id);
      expect(opened.cp.getTask(created.body.task.id).task.state).toBe('stopped');
      await expect(opened.cp.createTask({ ...body, requestId: 'new-after-kill' }, 'after-kill')).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
