import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorCodes, RdError, type RuntimeBinding, type RuntimeLoadReceipt } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { gitOk } from '../src/git';
import { FakeRuntime, RuntimeFailure, type AgentRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { asFake, hire, removeTestDir, tempServer, toPlan } from './helpers';

const hash = (char: string): string => `sha256:${char.repeat(64)}`;

/** Contract-valid load receipt for a test double; never parsed by the control plane in setup. */
function stubReceipt(binding: RuntimeBinding): RuntimeLoadReceipt {
  return {
    engineVersion: '0.2.0-rc.2',
    profile: binding.profileVersion ?? 'starmate-sdk-v1',
    profileHash: hash('a'),
    revisionId: binding.revisionId,
    bundleHash: binding.bundleHash,
    presetId: binding.revisionId,
    promptHash: hash('b'),
    skillManifestHash: hash('c'),
    skills: [],
    effectiveTools: [],
    sessionId: `probe_${binding.employeeId}`,
    resumed: false,
    loadedAt: new Date().toISOString(),
    sandbox: 'macos-seatbelt',
    simulated: true,
    verification: 'loaded',
  };
}

function dshStub(probes: RuntimeBinding[], runs: string[] = []): AgentRuntime {
  return {
    id: 'dsh',
    run: async (ctx) => { runs.push(ctx.nodeType); return { type: 'ask', questions: [{ id: 'q_stub', prompt: '桩运行时澄清', options: [{ id: 'o_stub', label: '继续', recommended: true }] }] }; },
    probe: async (binding) => { probes.push(binding); return stubReceipt(binding); },
  };
}

describe('控制面', () => {
  it('stores free-text answers for the next turn and replays a submission without exposing the text in events or audit', async () => {
    const snapshots: AttemptContext['snapshot']['answers'][] = [];
    class RecordingRuntime extends FakeRuntime {
      override async run(ctx: AttemptContext) {
        snapshots.push(ctx.snapshot.answers);
        return super.run(ctx);
      }
    }
    const opened = tempServer({ runtime: new RecordingRuntime() });
    try {
      const employee = await hire(opened.cp);
      const { body: { task } } = await opened.cp.createTask({ goal: '梳理交付形式', employeeId: employee.id,
        projectId: 'prj_demo', requestId: 'free-text' }, 'free-text-task');
      const text = '先写清验收范围';
      const answer = { questionId: 'q_delivery', text };
      const expectedVersion = task.version;
      for (const answers of [[answer, answer], [answer, { questionId: 'unknown', optionId: 'confirm' }], [{ questionId: 'q_delivery', optionId: 'unknown' }]]) {
        await expect(opened.cp.answer(task.id, { expectedVersion, answers }, 'invalid')).rejects.toMatchObject({ code: 'validation' });
        expect(opened.cp.store.answers(task.id)).toEqual([]);
      }
      const body = { expectedVersion, answers: [{ ...answer, text: ` ${text} ` }] };
      const result = await opened.cp.answer(task.id, body, 'answer');
      expect(result.body.task.runId).toBe(task.runId);
      expect(result.body.plan?.delivery).toBe('diff');
      expect(snapshots.at(-1)).toEqual([answer]);
      expect(opened.cp.store.answers(task.id)).toEqual([answer]);
      expect((await opened.cp.answer(task.id, body, 'answer')).body).toEqual(result.body);
      await expect(opened.cp.answer(task.id, { expectedVersion, answers: [{ ...answer, text: '不同回答' }] }, 'answer'))
        .rejects.toMatchObject({ code: 'idempotency_conflict' });
      const audit = opened.cp.store.listAudit(task.id);
      expect(audit.filter((item) => item.action === 'question.answer').map((item) => item.summary)).toEqual(['已用文字回答']);
      const events = opened.cp.store.eventsAfter(task.id, 0);
      expect(events.filter((item) => JSON.parse(item.payload_json).summary === '已用文字回答')).toHaveLength(1);
      expect(JSON.stringify([events, audit])).not.toContain(text);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('澄清、确认计划留在同一个 Run，确认前不改业务代码', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      expect(employee.state).toBe('ready');
      const project = opened.cp.store.mustProject('prj_demo');
      const before = gitOk(project.repo_path, ['rev-parse', 'HEAD'], opened.dir);
      const planned = await toPlan(opened.cp, employee.id);
      expect(planned.created.body.task.state).toBe('waiting');
      expect(planned.created.body.task.waitReason).toBe('question');
      expect(planned.answered.body.task.state).toBe('waiting');
      expect(planned.answered.body.task.waitReason).toBe('plan');
      expect(planned.answered.body.task.runId).toBe(planned.runId);
      expect(opened.cp.store.listRuns(planned.taskId)).toHaveLength(1);
      expect(opened.cp.store.openRun(planned.taskId).ended_at).toBeNull();
      expect(opened.cp.store.openRun(planned.taskId).status).toBe('waiting');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_attempt_id).toBeNull();
      const after = gitOk(project.repo_path, ['rev-parse', 'HEAD'], opened.dir);
      expect(after).toBe(before);
      expect(existsSync(join(opened.dir, 'workspaces', planned.created.body.task.publicNumber, 'main'))).toBe(false);

      const saved = await opened.cp.savePlan(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        acceptance: ['改动不超出允许路径', '约定测试命令有结构化结果且失败数为 0', '导出中文不乱码'],
      }, 'plan_save');
      expect(saved.body.plan?.planHash).not.toBe(planned.answered.body.plan?.planHash);
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: saved.body.task.version,
        planVersionId: saved.body.plan?.id ?? '',
      }, 'start_1');
      expect(started.body.task.runId).toBe(planned.runId);
      expect(started.body.task.state).toBe('review');
      expect(started.body.evidence?.passed).toBe(true);
      const tests = started.body.evidence?.tests as Array<{ unknown: number; failed: number }>;
      expect(tests[0]).toMatchObject({ unknown: 0, failed: 0 });
      expect(started.body.mr?.simulated).toBe(true);
      expect(opened.cp.store.listRuns(planned.taskId)).toHaveLength(1);
      expect(opened.cp.store.openRun(planned.taskId).ended_at).toBeNull();
      expect(opened.cp.store.countOps(planned.taskId, 'create_mr')).toBe(1);

      const replay = await opened.cp.replayPublish(planned.taskId, 'pub_1');
      const replayAgain = await opened.cp.replayPublish(planned.taskId, 'pub_2');
      expect(replay.body.mr?.iid).toBe(started.body.mr?.iid);
      expect(replayAgain.body.mr?.iid).toBe(started.body.mr?.iid);
      expect(opened.cp.store.countOps(planned.taskId, 'create_mr')).toBe(1);

      const again = await opened.cp.start(planned.taskId, {
        expectedVersion: saved.body.task.version,
        planVersionId: saved.body.plan?.id ?? '',
      }, 'start_1');
      expect(again.body.task.runId).toBe(planned.runId);
      expect(opened.cp.store.countApprovals(planned.taskId)).toBe(1);
    } finally {
      await opened.release();
    }
  });

  it('相对数据目录先解析成绝对路径，工作区不嵌进种子仓库', async () => {
    const rel = join('.local', `rd-rel-${Date.now()}`);
    const opened = openServer(rel);
    try {
      expect(isAbsolute(opened.dataDir)).toBe(true);
      expect(isAbsolute(opened.cp.store.mustProject('prj_demo').repo_path)).toBe(true);
      const employee = await hire(opened.cp, `相对路径${Date.now()}`);
      const planned = await toPlan(opened.cp, employee.id, `相对目录派活${Date.now()}`);
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_rel');
      expect(started.body.task.state).toBe('review');
      const note = join(opened.dataDir, 'workspaces', started.body.task.publicNumber, 'main', 'src', 'starmate-note.txt');
      expect(existsSync(note)).toBe(true);
      expect(note.includes(`${sep}seed-repo${sep}`)).toBe(false);
    } finally {
      await opened.release();
      removeTestDir(resolve(rel));
    }
  });

  it('CAS 与幂等冲突', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '另一个目标');
      await expect(opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version + 9,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_bad')).rejects.toMatchObject({ code: ErrorCodes.version_conflict });
      await expect(opened.cp.answer(planned.taskId, {
        expectedVersion: planned.created.body.task.version,
        answers: [{ questionId: 'q_delivery', optionId: 'diff' }],
      }, `ans_${planned.taskId}`)).rejects.toMatchObject({ code: ErrorCodes.idempotency_conflict });
    } finally {
      await opened.release();
    }
  });

  it('重启后等待中的任务不恢复执行', async () => {
    const opened = tempServer();
    const dir = opened.dir;
    const employee = await hire(opened.cp);
    const planned = await toPlan(opened.cp, employee.id, '重启前的计划');
    const runId = planned.runId;
    await opened.release();
    const again = { ...openServer(dir), dir };
    try {
      const task = again.cp.getTask(planned.taskId);
      expect(task.task.state).toBe('waiting');
      expect(task.task.waitReason).toBe('plan');
      expect(task.task.runId).toBe(runId);
      expect(again.cp.store.listRuns(planned.taskId)).toHaveLength(1);
      expect(existsSync(join(dir, 'workspaces'))).toBe(false);
      expect(again.cp.store.eventsAfter(planned.taskId, 0).some((event) => event.type === 'verify.started')).toBe(false);
    } finally {
      await again.release();
    }
  });

  it('暂停与继续不新开 Run，取消后不再执行', async () => {
    const runtime = new FakeRuntime();
    runtime.deferExecute = true;
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '可暂停的任务');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_pause');
      expect(started.body.task.state).toBe('running');
      expect(started.body.task.runId).toBe(planned.runId);
      const paused = await opened.cp.stop(planned.taskId, { expectedVersion: started.body.task.version, intent: 'pause' }, 'pause_1');
      expect(paused.body.task.state).toBe('stopped');
      expect(paused.body.task.runId).toBe(planned.runId);
      expect(opened.cp.store.openRun(planned.taskId).status).toBe('paused');
      expect(opened.cp.store.openRun(planned.taskId).ended_at).toBeNull();
      asFake(opened.runtime).deferExecute = false;
      const resumed = await opened.cp.resume(planned.taskId, { expectedVersion: paused.body.task.version }, 'resume_1');
      expect(resumed.body.task.runId).toBe(planned.runId);
      expect(resumed.body.task.state).toBe('review');
      expect(opened.cp.store.listRuns(planned.taskId)).toHaveLength(1);
    } finally {
      await opened.release();
    }
  });

  it('纯纠错新开 Run 且预算不清零；扩范围必须重新确认', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '需要返工的任务');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_rework');
      const spent = started.body.task.budget.verifyFails;
      const rejected = await opened.cp.decide(planned.taskId, started.body.task.deliveryVersion, {
        expectedVersion: started.body.task.version,
        decision: 'reject',
        comment: '补一条边界说明',
        scopeChange: 'none',
      }, 'reject_1');
      expect(rejected.body.task.parentRunId).toBe(planned.runId);
      expect(rejected.body.task.runId).not.toBe(planned.runId);
      expect(opened.cp.store.listRuns(planned.taskId)).toHaveLength(2);
      expect(rejected.body.task.budget.verifyFails).toBe(spent);
      expect(rejected.body.task.budget.spentMs).toBeGreaterThanOrEqual(started.body.task.budget.spentMs);
      expect(rejected.body.task.budget.spentMs).toBeGreaterThan(0);
      expect(rejected.body.task.deliveryVersion).toBe(started.body.task.deliveryVersion + 1);

      const expanded = await opened.cp.decide(planned.taskId, rejected.body.task.deliveryVersion, {
        expectedVersion: rejected.body.task.version,
        decision: 'reject',
        comment: '另外再加一个导出模块',
        scopeChange: 'expand',
      }, 'reject_expand');
      expect(expanded.body.task.state).toBe('waiting');
      expect(expanded.body.task.waitReason).toBe('plan');
      expect(expanded.body.task.parentRunId).toBe(rejected.body.task.runId);
      expect(opened.cp.store.activeApproval(planned.taskId)).toBeUndefined();
      expect(expanded.body.task.budget.verifyFails).toBe(spent);
    } finally {
      await opened.release();
    }
  });

  it('未就绪员工不能派活，验证失败达到上限后不再自动跑', async () => {
    const runtime = new FakeRuntime();
    runtime.plantFailure = true;
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      await opened.cp.setEmployeeState(employee.id, { expectedVersion: employee.version, state: 'paused' }, 'pause_emp');
      await expect(opened.cp.createTask({
        goal: '不该开始',
        employeeId: employee.id,
        projectId: 'prj_demo',
        requestId: 'nope',
      }, 'task_nope')).rejects.toMatchObject({ code: ErrorCodes.not_ready });

      await opened.cp.setEmployeeState(employee.id, { expectedVersion: employee.version + 1, state: 'ready' }, 'resume_emp');
      const planned = await toPlan(opened.cp, employee.id, '会失败的验证');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_fail');
      expect(started.body.task.state).toBe('failed');
      expect(started.body.task.budget.verifyFails).toBe(3);
      expect(started.body.mr).toBeNull();
      const attempts = opened.cp.store.listRuns(planned.taskId);
      expect(attempts).toHaveLength(1);
      await expect(opened.cp.message(planned.taskId, {
        expectedVersion: started.body.task.version,
        text: '顺便把别的模块也改了',
        forceContinue: true,
      }, 'force_1')).rejects.toBeInstanceOf(RdError);
    } finally {
      await opened.release();
    }
  });

  it('写锁在等人时释放，执行中挡住同一项目的另一个写任务', async () => {
    const runtime = new FakeRuntime();
    runtime.deferExecute = true;
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const first = await toPlan(opened.cp, employee.id, '先占写锁');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_attempt_id).toBeNull();
      const running = await opened.cp.start(first.taskId, {
        expectedVersion: first.answered.body.task.version,
        planVersionId: first.answered.body.plan?.id ?? '',
      }, 'start_lock');
      expect(running.body.task.state).toBe('running');
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(first.taskId);
      const secondEmployee = await hire(opened.cp, '阿宁');
      const second = await toPlan(opened.cp, secondEmployee.id, '后到的任务');
      const blocked = await opened.cp.start(second.taskId, {
        expectedVersion: second.answered.body.task.version,
        planVersionId: second.answered.body.plan?.id ?? '',
      }, 'start_blocked');
      expect(blocked.body.task.state).toBe('waiting');
      expect(blocked.body.task.waitReason).toBe('resource');
      expect(blocked.body.task.runId).toBe(second.runId);
    } finally {
      await opened.release();
    }
  });

  it('无 API Key 的模型通道招聘后员工就绪，只读评审会话可以创建', async () => {
    const probes: RuntimeBinding[] = [];
    const runs: string[] = [];
    const opened = tempServer({
      runtime: dshStub(probes, runs),
      view: { runtime: 'dsh', publisher: 'fake', model: { name: 'm', baseConfigured: true, apiKeyPresent: false } },
    });
    try {
      const employee = await hire(opened.cp);
      expect(employee.state).toBe('ready');
      expect(probes).toHaveLength(1);
      // Hiring only probes the runtime load; it never runs a model turn.
      expect(runs).toHaveLength(0);
      expect(probes[0]).toMatchObject({ employeeId: employee.id });
      expect(probes[0]!.revisionId).toBe(employee.configuration?.manifest.revisionId);
      const model = employee.readiness.find((check) => check.code === 'model');
      expect(model).toMatchObject({ status: 'ready', message: '模型路由已配置，实际调用以任务回执为准' });
      const connections = opened.cp.connections();
      expect(connections.modelProxy).toEqual({ configured: true, mode: 'dsh', name: 'm', apiKeyPresent: false });

      const session = await opened.cp.createSession({ requestId: 'w4_review', goal: '只读评审 README 入口', taskKind: 'review', runnerPref: 'auto' }, 'w4_review');
      expect(session.status).toBe(201);
      expect(session.body.task.state).toBe('waiting');
      expect(session.body.task.waitReason).toBe('question');
    } finally {
      await opened.release();
    }
  });

  it.each([
    ['缺少模型地址', { name: 'm', baseConfigured: false, apiKeyPresent: true }],
    ['缺少模型名称', { name: null, baseConfigured: true, apiKeyPresent: true }],
  ] as const)('%s 时员工停在 needs_setup，不探测运行时也不派活', async (_label, model) => {
    const probes: RuntimeBinding[] = [];
    const opened = tempServer({ runtime: dshStub(probes), view: { runtime: 'dsh', publisher: 'fake', model } });
    try {
      const employee = await hire(opened.cp);
      expect(employee.state).toBe('needs_setup');
      expect(probes).toHaveLength(0);
      const readiness = employee.readiness.find((check) => check.code === 'model');
      expect(readiness).toMatchObject({ status: 'unchecked', message: '模型路由未配置' });
      expect(employee.setup).toMatchObject({ message: '模型路由未配置' });
      await expect(opened.cp.createSession({ requestId: 'w4_review_denied', goal: '只读评审 README 入口', taskKind: 'review', runnerPref: 'auto' }, 'w4_review_denied'))
        .rejects.toMatchObject({ code: ErrorCodes.not_ready });
    } finally {
      await opened.release();
    }
  });

  it('旧后端模板员工的冻结修订在新增模板后重启仍使用同一 revision 与 bundle hash', async () => {
    const opened = tempServer();
    const employee = await hire(opened.cp);
    expect(employee.configuration?.manifest.templateId).toBe('backend-engineer');
    const revisionId = employee.configuration?.manifest.revisionId;
    const bundleHash = employee.configuration?.manifest.bundleHash;
    expect(revisionId).toBeTruthy();
    expect(bundleHash).toBeTruthy();
    const dir = opened.dir;
    await opened.release();
    const again = { ...openServer(dir), dir };
    try {
      const reloaded = await again.cp.getEmployee(employee.id);
      expect(reloaded.employee.state).toBe('ready');
      expect(reloaded.employee.configuration?.manifest).toMatchObject({ revisionId, bundleHash, templateId: 'backend-engineer' });
      expect(again.cp.store.revision(revisionId!)).toMatchObject({ bundle_path: expect.any(String), files_sha256: bundleHash });
    } finally {
      await again.release();
      removeTestDir(dir);
    }
  });

  /**
   * Y1-10（第三轮复核问题 10）：平台提示词/模型路由变化后，旧会话的任务绑定与当前不一致，
   * DSH 运行时拒绝静默恢复（dsh-coding.test 构造真实绑定不一致）。控制面必须把它映射成
   * 固定文案、不可重试、`recoveryAction=new_session`，而不是通用“执行失败可重试”。
   */
  it('maps a runtime task-binding mismatch to fixed copy with new_session and no retry', async () => {
    class ChangedBindingRuntime extends FakeRuntime {
      override async run(ctx: AttemptContext): Promise<RuntimeResult> {
        if (ctx.nodeType === 'understand') return super.run(ctx);
        throw new RuntimeFailure('runtime_task_configuration_changed');
      }
    }
    const opened = tempServer({ runtime: new ChangedBindingRuntime() });
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '平台规则升级后的旧会话');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'start_binding_changed');
      expect(started.body.task.state).toBe('failed');
      expect(started.body.failure).toMatchObject({
        code: 'runtime_task_configuration_changed',
        message: '平台规则已升级，请新开会话',
        retryable: false,
        recoveryAction: 'new_session',
      });
    } finally {
      await opened.release();
    }
  });
});
