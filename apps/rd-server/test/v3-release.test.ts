import { describe, expect, it } from 'vitest';
import { CreateEmployeeV3Body, PipelineObservation, type DeployTarget } from '@starmeta-ai/contracts/rd';
import { FakeCodeHost } from '../src/codehost';
import { FakePipeline, type PipelineProjectRef, type PipelineProvider } from '../src/pipeline';
import { FakeRuntime, GatePendingError, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { runtimeTools } from '../src/runtime-proxy';
import { readEmployeeTemplate, TEMPLATE_ROOTS, type CompiledEmployeeConfiguration } from '../src/agent-config';
import type { Store } from '../src/store';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

type Opened = ReturnType<typeof tempServer>;

const target = (name: string, cls: 'nonprod' | 'prod', autoApprove: boolean, systemIds: string[] = []): DeployTarget => ({
  id: name, name, class: cls, trigger: { ref: 'main', variables: { RELEASE: name } }, watch: { systemIds, minutes: 15 }, autoApprove,
});

/** 通过平台验证的证据：发布只认这条记录里的提交。 */
function verifiedEvidence(store: Store, taskId: string, sha: string): void {
  store.insertEvidence({
    taskId, deliveryVersion: 1, planVersionId: 'plan_synthetic', commitSha: sha, baseSha: sha,
    tests: [{ name: 'check', status: 'pass' }], rangeCheck: 'pass', checks: [], replayCmd: 'node test/check.mjs', passed: true,
  });
}

/**
 * 合成运行时：在发布类工作项的执行回合先写入“已通过平台验证”的证据与目标分支头，
 * 再由 `super.run` 走发布工具。这是测试夹具，不代表平台会替模型补证据。
 */
class VerifiedReleaseRuntime extends FakeRuntime {
  constructor(private readonly seed: (taskId: string, sha: string) => void) { super(); }

  override async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'execute' && ctx.snapshot.baseSha) this.seed(ctx.taskId, ctx.snapshot.baseSha);
    return super.run(ctx);
  }
}

async function releaseEmployee(opened: Opened) {
  const created = await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
    requestId: 'req-release-employee', name: '小发', responsibility: '非生产发布与发布后回看',
    skills: ['release', 'observe'], projectIds: ['prj_demo'],
  }), 'release-employee');
  return created.body.employee as unknown as { id: string };
}

async function openRelease(options: { autoApprove?: boolean; loop?: boolean; pipelineProvider?: PipelineProvider } = {}) {
  const pipeline = options.pipelineProvider ?? new FakePipeline();
  const codeHost = new FakeCodeHost();
  const runtime = new FakeRuntime();
  const seed = (taskId: string, sha: string): void => {
    if (opened.cp.store.listEvidence(taskId).some((row) => row.commit_sha === sha && row.passed === 1)) return;
    verifiedEvidence(opened.cp.store, taskId, sha);
    (opened.codeHost as FakeCodeHost).setBranchHead('prj_demo', 'main', sha);
  };
  const opened = tempServer({ pipelineProvider: pipeline, codeHost,
    runtime: options.loop === true ? new VerifiedReleaseRuntime(seed) : runtime });
  // `loop=true`：执行回合由合成运行时跑完发布闭环；否则执行回合停在 running（`deferExecute`），
  // 测试直接调用控制面发布方法，逐条验证平台规则。
  if (options.loop !== true) runtime.deferExecute = true;
  acknowledgeCloud(opened);
  const employee = await releaseEmployee(opened);
  const monitor = await opened.cp.createProjectSystem('prj_demo', {
    kind: 'monitor', name: '监控', url: 'https://monitor.example.com/dashboard', environment: 'staging',
    accountLabel: 'starmeta-readonly', howTo: '打开监控页', readOnlyConfirmed: true,
  }, 'release-sys-monitor');
  const project = opened.cp.store.mustProject('prj_demo');
  await opened.cp.replaceDeployTargets('prj_demo', {
    expectedVersion: project.version,
    targets: [
      target('staging', 'nonprod', options.autoApprove ?? true, [monitor.body.id]),
      target('prod', 'prod', false),
    ],
  }, 'release-targets');
  // v3 会话是 v2_publish：理解阶段的计划自动公示，执行回合随即开始。
  const created = await opened.cp.createSession({
    requestId: 'release-session', goal: '把已验证的修复发布到 staging 并回看监控', projectId: 'prj_demo',
    employeeId: employee.id, workKind: 'release', runnerPref: 'auto',
  }, 'release-session');
  const taskId = created.body.task.id as string;
  if (options.loop !== true) {
    const task = opened.cp.store.mustTask(taskId);
    seed(taskId, task.base_sha!);
  }
  return { opened, pipeline: pipeline as FakePipeline, codeHost: opened.codeHost as FakeCodeHost, taskId,
    sha: opened.cp.store.mustTask(taskId).base_sha!, monitorId: monitor.body.id, employeeId: employee.id };
}

function releaseOf(opened: Opened, taskId: string) {
  return opened.cp.store.v3.releasesForTask(taskId);
}

describe('V8 非生产发布（S4）', () => {
  it('AC-V3-19：清单外环境与生产环境被拒绝，流水线触发次数为 0', async () => {
    const { opened, pipeline, taskId, sha } = await openRelease();
    try {
      await expect(opened.cp.requestRelease(taskId, { targetId: 'prod', sha }))
        .rejects.toMatchObject({ code: 'unauthorized_action', message: '生产环境不允许发布' });
      await expect(opened.cp.requestRelease(taskId, { targetId: 'no-such-target', sha }))
        .rejects.toMatchObject({ code: 'unauthorized_action', details: { targetId: 'no-such-target' } });
      expect(pipeline.triggerCalls).toHaveLength(0);
      expect(releaseOf(opened, taskId)).toHaveLength(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('AC-V3-19：未通过平台验证、或不在目标分支上的提交不能发布', async () => {
    const { opened, pipeline, codeHost, taskId, sha } = await openRelease();
    try {
      const unverified = 'f'.repeat(40);
      codeHost.setBranchHead('prj_demo', 'main', unverified);
      await expect(opened.cp.requestRelease(taskId, { targetId: 'staging', sha: unverified }))
        .rejects.toMatchObject({ code: 'unauthorized_action', details: { reason: 'commit_not_verified' } });
      // 有验证证据但目标分支上没有这个提交：仍然拒绝。
      verifiedEvidence(opened.cp.store, taskId, unverified);
      codeHost.setBranchHead('prj_demo', 'main', sha);
      await expect(opened.cp.requestRelease(taskId, { targetId: 'staging', sha: unverified }))
        .rejects.toMatchObject({ code: 'conflict', details: { reason: 'commit_not_reachable' } });
      expect(pipeline.triggerCalls).toHaveLength(0);
      expect(releaseOf(opened, taskId)).toHaveLength(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('AC-V3-19：未设免确认时先开 nonprod_release 闸门，批准前不触发', async () => {
    const { opened, pipeline, taskId, sha } = await openRelease({ autoApprove: false });
    try {
      await expect(opened.cp.requestRelease(taskId, { targetId: 'staging', sha })).rejects.toBeInstanceOf(GatePendingError);
      expect(pipeline.triggerCalls).toHaveLength(0);
      const gates = opened.cp.store.gates(taskId);
      expect(gates).toHaveLength(1);
      expect(gates[0]).toMatchObject({ rule_id: 'nonprod_release', state: 'pending' });
      // 卡片字段全部由平台生成。
      expect(JSON.parse(gates[0]!.summary_json)).toMatchObject({ ruleIds: ['nonprod_release'], what: '触发非生产发布' });
      expect(JSON.parse(gates[0]!.action_json)).toEqual({ kind: 'release', targetId: 'staging', sha });
      expect(releaseOf(opened, taskId)).toHaveLength(0);
      // 批准后同一请求才触发；记录里的目标与提交来自平台校验结果。
      await opened.cp.decideGate(taskId, gates[0]!.id, { expectedVersion: opened.cp.store.mustTask(taskId).version, decision: 'approve' }, 'release-gate-approve');
      const approved = await opened.cp.requestRelease(taskId, { targetId: 'staging', sha });
      expect(approved.status).toBe(201);
      expect(approved.body.release).toMatchObject({ targetId: 'staging', state: 'triggered', sha });
      expect(pipeline.triggerCalls).toHaveLength(1);
      expect(pipeline.triggerCalls[0]).toMatchObject({ ref: 'main', sha, projectId: 'prj_demo', variables: { RELEASE: 'staging' } });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('AC-V3-20：触发结果不明时先回读，不重复触发', async () => {
    const { opened, pipeline, taskId, sha } = await openRelease();
    try {
      pipeline.failNext('unknown_after_trigger');
      const requested = await opened.cp.requestRelease(taskId, { targetId: 'staging', sha });
      // 202：结果不明，任务进入 waiting/publish 等人核对。
      expect(requested.status).toBe(202);
      expect(requested.body.release.state).toBe('unknown');
      expect(pipeline.triggerCalls).toHaveLength(1);
      expect(opened.cp.store.mustTask(taskId)).toMatchObject({ state: 'waiting', wait_reason: 'publish' });
      expect(opened.cp.pending().items.some((item) => item.type === 'publish')).toBe(true);

      const reconciled = await opened.cp.reconcileRelease(requested.body.release.id, 'release-reconcile-1');
      expect(reconciled.body.result).toBe('in_progress');
      expect(reconciled.body.release.state).toBe('in_progress');
      expect(pipeline.triggerCalls).toHaveLength(1);

      // 再请求同一目标与提交：只返回既有记录，不重复触发。
      const again = await opened.cp.requestRelease(taskId, { targetId: 'staging', sha });
      expect(again.status).toBe(200);
      expect(again.body.release.id).toBe(requested.body.release.id);
      expect(pipeline.triggerCalls).toHaveLength(1);

      pipeline.setPipelineState(pipeline.triggerCalls[0]!.opKey!, 'success', [{ name: 'deploy', state: 'success' }]);
      const done = await opened.cp.reconcileRelease(requested.body.release.id, 'release-reconcile-2');
      expect(done.body.result).toBe('succeeded');
      expect(done.body.release.observed).toMatchObject({ state: 'success' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('AC-V3-20：流水线运行的提交与批准的提交不一致时标记冲突并失败', async () => {
    class MismatchedPipeline extends FakePipeline {
      override async inspect(_projectRef: PipelineProjectRef): Promise<PipelineObservation> {
        return PipelineObservation.parse({ state: 'running', pipelineId: 'pipeline-remote', sha: 'e'.repeat(40), stages: [] });
      }
    }
    const pipeline = new MismatchedPipeline();
    const { opened, taskId, sha } = await openRelease({ pipelineProvider: pipeline });
    try {
      pipeline.failNext('unknown_after_trigger');
      const requested = await opened.cp.requestRelease(taskId, { targetId: 'staging', sha });
      expect(requested.body.release.state).toBe('unknown');
      const reconciled = await opened.cp.reconcileRelease(requested.body.release.id, 'release-conflict');
      expect(reconciled.body.result).toBe('conflict');
      expect(reconciled.body.release.state).toBe('conflict');
      expect(opened.cp.store.mustTask(taskId).state).toBe('failed');
      // 冲突后不能再触发。
      await expect(opened.cp.requestRelease(taskId, { targetId: 'staging', sha }))
        .rejects.toMatchObject({ code: 'conflict', message: '发布记录已标记冲突，不能再次触发' });
      expect(pipeline.triggerCalls).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('回看没有成功的观察时记录只能是异常，并转“等你处理”', async () => {
    const { opened, pipeline, taskId, sha, monitorId } = await openRelease();
    try {
      const requested = await opened.cp.requestRelease(taskId, { targetId: 'staging', sha });
      const releaseId = requested.body.release.id;
      expect(pipeline.triggerCalls).toHaveLength(1);
      // 回看只发生在流水线成功之后。
      await expect(opened.cp.watchRelease(releaseId, { observationIds: [] }, 'release-watch-too-early'))
        .rejects.toMatchObject({ code: 'conflict', message: '流水线尚未成功，不能回看' });
      pipeline.setPipelineState(pipeline.triggerCalls[0]!.opKey!, 'success', [{ name: 'deploy', state: 'success' }]);
      await opened.cp.reconcileRelease(releaseId, 'release-watch-reconcile');

      const anomaly = await opened.cp.watchRelease(releaseId, { observationIds: [], note: '没有打开监控页' }, 'release-watch-empty');
      expect(anomaly.body.outcome).toBe('anomaly');
      expect(anomaly.body.release.state).toBe('anomaly');
      expect(opened.cp.pending().items.some((item) => item.type === 'publish')).toBe(true);

      // 有成功的观察才算正常；观察必须属于本工作项与回看系统。
      const captured = opened.cp.observations.capture({ taskId, systemId: monitorId,
        url: 'https://monitor.example.com/dashboard', text: '错误率恢复正常' });
      const ok = await opened.cp.watchRelease(releaseId, { observationIds: [captured.row.id] }, 'release-watch-ok');
      expect(ok.body.outcome).toBe('ok');
      expect(ok.body.release.state).toBe('ok');
      expect(ok.body.release.watchObservationIds).toEqual([captured.row.id]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('发布工具只在发布类工作项注册', async () => {
    const { opened, taskId } = await openRelease();
    try {
      const template = (await readEmployeeTemplate(TEMPLATE_ROOTS['fullstack-engineer'])).template;
      const configuration = { template } as CompiledEmployeeConfiguration;
      const base: AttemptContext = { taskId, attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'execute',
        cwd: null, home: null, fence: () => {},
        snapshot: { goal: '发布', planHash: null, planConfirmed: true, allowedPaths: [], answers: [], delivery: 'release_record',
          publicNumber: 'T-1', taskKind: 'review', workKind: 'release', autonomyPolicy: 'v2_publish' } };
      expect(runtimeTools(base, configuration).map((tool) => tool.name)).not.toContain('starmate_release_request');
      const toolkit = opened.cp.releaseToolkitFor(opened.cp.store.mustTask(taskId));
      expect(toolkit).toBeDefined();
      const names = runtimeTools({ ...base, release: toolkit } as AttemptContext, configuration).map((tool) => tool.name);
      expect(names).toContain('starmate_release_request');
      expect(names).toContain('starmate_pipeline_status');
      // 发布是只读类型：不提供命令执行工具。
      expect(names).not.toContain('starmate_exec');
      // 非发布类工作项没有发布句柄。
      expect(opened.cp.releaseToolkitFor({ ...opened.cp.store.mustTask(taskId), work_kind: 'code' })).toBeUndefined();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('合成闭环：免确认目标直接触发，回看没有观察时停在“等你处理”', async () => {
    const { opened, pipeline, taskId } = await openRelease({ loop: true });
    try {
      // 发布记录已由执行回合里的发布工具建立；流水线触发一次。
      expect(pipeline.triggerCalls).toHaveLength(1);
      const [release] = releaseOf(opened, taskId);
      expect(release).toBeDefined();
      expect(release!.state).toBe('anomaly');
      expect(opened.cp.store.mustTask(taskId)).toMatchObject({ state: 'waiting', wait_reason: 'publish' });
      expect(opened.cp.pending().items.some((item) => item.type === 'publish')).toBe(true);
      // 回看观察为空，结论不能是正常。
      expect(opened.cp.getRelease(release!.id).release).toMatchObject({ outcome: 'anomaly', watchObservationIds: [] });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
