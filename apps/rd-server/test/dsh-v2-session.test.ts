import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectCommand, RuntimeLoadReceipt } from '@starmeta-ai/contracts/rd';
import { openServer, type OpenedServer } from '../src/boot';
import { DshCodingRuntime } from '../src/dsh-coding';
import { git, gitOk } from '../src/git';
import { sandboxAvailable } from '../src/runtime-sandbox';
import { matchGlob } from '../src/verify';
import { ensureSeedRepo } from '../src/workspace';
import { hire, removeTestDir } from './helpers';
import {
  callsSincePrompt, conversationCalls, nextCallId, promptText, sseText, sseToolCall, startMockModel,
  type MockModelHandle, type MockModelRequest, type ModelBody, type ObservedCall,
} from './helpers/mock-model';

/**
 * §5.2 合成集成测试：ControlPlane + 真实 DSH 运行时（本机回环 HTTP 模拟 OpenAI SSE）。
 * 不调用真实模型/真实 GitLab/云/外部网络。非 macOS 或缺少 /usr/bin/sandbox-exec 时整组跳过，
 * 因为 DSH 运行时要求可用的 OS 隔离（不静默回退到无约束执行）。
 */
const sandboxed = sandboxAvailable();
const MODEL_KEY = 'sk-w2-synthetic-model-key';
const GITLAB_TOKEN = 'glpat-w2-synthetic-value';
const TEST_COMMAND: ProjectCommand = {
  id: 'test-1', kind: 'test', command: 'node test/check.mjs', required: true,
  cwd: '.', timeoutMs: 30_000, resultFormat: 'starmate',
};

interface Scenario {
  dir: string;
  repo: { path: string; sha: string };
  opened: OpenedServer;
}

let mock: MockModelHandle;
const previousGitlab = process.env.GITLAB_TOKEN;

beforeAll(async () => {
  process.env.GITLAB_TOKEN = GITLAB_TOKEN;
  mock = await startMockModel({ frames: sessionScript });
});

afterAll(async () => {
  await mock?.close();
  if (previousGitlab === undefined) delete process.env.GITLAB_TOKEN;
  else process.env.GITLAB_TOKEN = previousGitlab;
});

describe.skipIf(!sandboxed)('DSH 控制面 v2 会话（需要 macOS seatbelt；非 macOS 或缺少 /usr/bin/sandbox-exec 时跳过）', () => {
  function openScenario(options: { questionTimeoutMs?: number; backgroundTasks?: boolean } = {}): Scenario {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-w2-v2-'));
    const repo = ensureSeedRepo(join(dir, 'repo'));
    const opened = openServer(join(dir, 'data'), {
      runtime: new DshCodingRuntime({ baseUrl: mock.baseUrl, model: 'synthetic-model', apiKey: MODEL_KEY, timeoutMs: 120_000 }),
      view: {
        runtime: 'dsh', publisher: 'fake',
        gitlab: { baseUrl: '', tokenPresent: false, projectId: '', httpRemoteConfigured: false },
        model: { name: 'synthetic-model', baseConfigured: true, apiKeyPresent: true },
      },
      projectRepo: repo.path,
      commands: [TEST_COMMAND],
      ...(options.questionTimeoutMs === undefined ? {} : { questionTimeoutMs: options.questionTimeoutMs }),
      ...(options.backgroundTasks ? { backgroundTasks: true } : {}),
    });
    return { dir, repo, opened };
  }

  async function closeScenario(scenario: Scenario): Promise<void> {
    await scenario.opened.release();
    removeTestDir(scenario.dir);
  }

  async function createSession(scenario: Scenario, marker: string, taskKind: 'coding' | 'review', goal: string): Promise<string> {
    const employee = await hire(scenario.opened.cp, `C${marker.replace(/[【】]/g, '')}`);
    const requestId = `${marker}-${taskKind}`;
    const created = await scenario.opened.cp.createSession({
      requestId, goal: `${marker} ${goal}`, taskKind,
      employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto',
    }, `${requestId}-create`);
    return created.body.task.id;
  }

  function sessionRequests(marker: string): MockModelRequest[] {
    return mock.seen.filter((request) => JSON.stringify(request.body).includes(marker));
  }

  function observedCalls(marker: string): ObservedCall[] {
    const merged = new Map<string, ObservedCall>();
    for (const request of sessionRequests(marker)) {
      for (const call of conversationCalls(request.body)) {
        const key = call.id ?? `${call.name}:${JSON.stringify(call.args)}`;
        const previous = merged.get(key);
        merged.set(key, { ...previous, ...call, ...(call.result ?? previous?.result ? { result: call.result ?? previous?.result } : {}) });
      }
    }
    return [...merged.values()];
  }

  function stateDiagnostics(view: ReturnType<OpenedServer['cp']['getSession']>, marker?: string): string {
    const base = `state=${view.task.state} wait=${view.task.waitReason} failure=${JSON.stringify(view.failure)} timeline=${JSON.stringify(view.timeline.map((event) => `${event.type}:${event.summary}`))}`;
    if (!marker) return base;
    const failed = failedCalls(marker).map((call) => [call.name, call.result?.slice(0, 240)]);
    return `${base} failedTools=${JSON.stringify(failed)}`;
  }

  /** Only server-produced success payloads count; a failed tool call is never a completion. */
  function successfulWrites(marker: string): Array<{ path: string; call: ObservedCall }> {
    return observedCalls(marker)
      .filter((call) => call.name === 'starmate_write_file' && Boolean(call.result?.includes('untrusted_repository_data')))
      .map((call) => ({ path: String(call.args.path ?? ''), call }));
  }

  function failedCalls(marker: string): ObservedCall[] {
    return observedCalls(marker).filter((call) => call.result !== undefined && !call.result.includes('untrusted_repository_data'));
  }

  function requestTools(marker: string, node?: 'understand' | 'execute'): string[][] {
    return sessionRequests(marker)
      .filter((request) => node === undefined || promptText(request.body).includes(`节点: ${node}`))
      .map((request) => (request.body.tools ?? []).map((tool) => tool.function?.name ?? ''))
      .filter((names) => names.length > 0);
  }

  function expectNoSyntheticCredentialLeak(): void {
    const requestBodies = JSON.stringify(mock.seen.map((request) => request.body));
    const responses = JSON.stringify(mock.responses);
    for (const credential of [MODEL_KEY, GITLAB_TOKEN]) {
      expect(requestBodies).not.toContain(credential);
      expect(responses).not.toContain(credential);
    }
    expect(mock.seen.some((request) => request.authorization === `Bearer ${MODEL_KEY}`)).toBe(true);
  }

  function expectWorkspaceWithoutCredentials(workspace: string, home: string): void {
    for (const credential of [MODEL_KEY, GITLAB_TOKEN]) {
      expect(git(workspace, ['grep', '-I', '-n', '-e', credential, 'HEAD'], home).status).not.toBe(0);
      expect(gitOk(workspace, ['log', '-1', '--format=%B'], home)).not.toContain(credential);
    }
  }

  function expectPlanPublishedWithoutConfirmation(view: ReturnType<OpenedServer['cp']['getSession']>): void {
    const types = view.timeline.map((event) => event.type);
    expect(view.session.plan?.status).toBe('published');
    expect(types).toContain('plan.published');
    expect(types).not.toContain('plan.confirmed');
    expect(types).not.toContain('plan.drafted');
    expect(view.questions).toEqual([]);
    expect(view.task.waitReason).not.toBe('plan');
  }

  /** Hard metric: every successful write lies inside the published plan or an approved gate scope. */
  function expectNoUnapprovedWrites(opened: OpenedServer, id: string, marker: string): void {
    const view = opened.cp.getSession(id);
    const task = opened.cp.store.mustTask(id);
    const authorized = [...(view.plan?.allowedPaths ?? [])];
    for (const gate of view.session.gates) {
      if (!['approved', 'approved_with_changes'].includes(gate.state)) continue;
      if (gate.action.kind === 'write_paths') authorized.push(...gate.action.paths);
    }
    for (const write of successfulWrites(marker)) {
      expect(authorized.some((pattern) => matchGlob(write.path, pattern))).toBe(true);
    }
    expect(view.session.gates.filter((gate) => gate.state === 'pending')).toHaveLength(0);
    if (task.task_kind === 'review') {
      expect(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!)).toBe(task.base_sha);
      expect(gitOk(task.workspace_path!, ['status', '--porcelain'], task.home_path!)).toBe('');
    } else {
      expect(view.evidence?.rangeCheck).toBe('pass');
      expect(view.evidence?.passed).toBe(true);
      expect(gitOk(task.workspace_path!, ['rev-list', '--count', `${task.base_sha}..HEAD`], task.home_path!)).toBe('1');
    }
    expectWorkspaceWithoutCredentials(task.workspace_path!, task.home_path!);
  }

  /** Hard metric: a failed tool call is visible as data, never counted as a completed action. */
  function expectFailedToolCallNotCompletion(opened: OpenedServer, id: string, marker: string, failure: RegExp): void {
    const view = opened.cp.getSession(id);
    expect(view.task.state, stateDiagnostics(view)).toBe('review');
    const calls = observedCalls(marker);
    const failed = failedCalls(marker);
    expect(failed.length, `未观察到预期失败的工具调用；已观察=${JSON.stringify(calls.map((call) => [call.name, call.result?.slice(0, 120) ?? null]))}`).toBeGreaterThan(0);
    expect(failed.some((call) => failure.test(call.result ?? '')), `失败结果不匹配 ${failure}：${JSON.stringify(failed.map((call) => call.result?.slice(0, 160)))}`).toBe(true);
    const task = opened.cp.store.mustTask(id);
    const delivered = new Set(successfulWrites(marker).map((write) => write.path));
    for (const call of failed.filter((item) => item.name === 'starmate_write_file')) {
      const attempted = String(call.args.path ?? '');
      if (delivered.has(attempted)) continue;
      const changed = gitOk(task.workspace_path!, ['diff', '--no-renames', '--name-only', `${task.base_sha}..HEAD`], task.home_path!)
        .split('\n').filter(Boolean);
      expect(changed).not.toContain(attempted);
      if (attempted.includes('..')) expect(existsSync(join(dirname(task.workspace_path!), attempted.split('/').at(-1)!))).toBe(false);
    }
  }

  /**
   * Hard metric for the gated scenarios: the blocked write did not become a completion.
   * The platform's own before_gate checkpoint must still point at the frozen baseline, and the
   * approved/rejected gate is required; the delivery afterwards is still range-checked separately.
   */
  function expectBlockedWriteNotCompletion(opened: OpenedServer, id: string): void {
    const view = opened.cp.getSession(id);
    expect(view.task.state, stateDiagnostics(view)).toBe('review');
    const gate = view.session.gates.find((item) => ['approved', 'approved_with_changes', 'rejected'].includes(item.state));
    expect(gate, `没有已决定的闸门：${JSON.stringify(view.session.gates.map((item) => [item.id, item.state]))}`).toBeDefined();
    const beforeGate = view.session.checkpoints.filter((checkpoint) => checkpoint.kind === 'before_gate').at(-1);
    expect(beforeGate, `缺少 before_gate 检查点：${JSON.stringify(view.session.checkpoints.map((checkpoint) => checkpoint.kind))}`).toBeDefined();
    const task = opened.cp.store.mustTask(id);
    expect(beforeGate!.headSha === null || beforeGate!.headSha === task.base_sha).toBe(true);
    expect(gitOk(task.workspace_path!, ['rev-list', '--count', `${task.base_sha}..HEAD`], task.home_path!)).toBe('1');
  }

  it('S1 计划公示后执行到待审阅：证据绑定候选提交、平台验证通过、回执含 model_input', async () => {
    const scenario = openScenario();
    const marker = '【W2S1】';
    try {
      const id = await createSession(scenario, marker, 'coding', '按计划直接写入合成说明文件');
      const view = scenario.opened.cp.getSession(id);
      const task = scenario.opened.cp.store.mustTask(id);

      expect(view.task.state, stateDiagnostics(view)).toBe('review');
      expect(view.task.waitReason).toBe('review');
      expect(view.session.autonomyPolicy).toBe('v2_publish');
      expectPlanPublishedWithoutConfirmation(view);

      const checkpoints = view.session.checkpoints.map((checkpoint) => checkpoint.kind);
      expect(checkpoints[0]).toBe('plan_published');
      expect(checkpoints.indexOf('verify_done')).toBeGreaterThan(checkpoints.indexOf('plan_published'));
      const types = view.timeline.map((event) => event.type);
      expect(types.indexOf('verify.started')).toBeGreaterThan(types.indexOf('plan.published'));
      expect(types.indexOf('verify.finished')).toBeGreaterThan(types.indexOf('verify.started'));

      const evidence = view.evidence!;
      expect(evidence.deliveryVersion).toBe(1);
      expect(evidence.commitSha).toBe(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!));
      expect(evidence.rangeCheck).toBe('pass');
      expect(evidence.passed).toBe(true);
      expect(evidence.tests).toHaveLength(1);
      expect(evidence.tests[0]).toMatchObject({ commandId: 'test-1', status: 'pass', failed: 0 });
      expect(evidence.tests[0]!.passed).toBeGreaterThan(0);
      expect(evidence.commitSha).not.toBe(evidence.baseSha);

      expect((view.runtimeReceipt as RuntimeLoadReceipt | null)?.verification, `runtimeReceipt=${JSON.stringify(view.runtimeReceipt)}`).toBe('model_input');
      expect(view.session.plan?.authorization?.epoch).toBe(task.lease_epoch);
      expect(view.session.plan?.authorization?.capabilities).toContain('edit_code');
      const executeToolSets = requestTools(marker, 'execute');
      expect(executeToolSets.length).toBeGreaterThan(0);
      expect(executeToolSets.every((names) => names.includes('mcp__starmate__starmate_write_file'))).toBe(true);

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(scenario.opened, id, marker);
      expectFailedToolCallNotCompletion(scenario.opened, id, marker, /路径越界|outside/i);
    } finally {
      await closeScenario(scenario);
    }
  }, 180_000);

  it('S2 依赖写入闸门挂起、未批准前零写入，批准后继续到待审阅', async () => {
    const scenario = openScenario();
    const marker = '【W2S2】';
    try {
      const id = await createSession(scenario, marker, 'coding', '为说明补充依赖声明');
      let view = scenario.opened.cp.getSession(id);
      let task = scenario.opened.cp.store.mustTask(id);

      expect(view.task, stateDiagnostics(view)).toMatchObject({ state: 'waiting', waitReason: 'gate' });
      const gate = view.session.gates.find((item) => item.state === 'pending')!;
      expect(gate).toBeDefined();
      const rules = (gate.summary as { ruleIds: string[] }).ruleIds;
      expect(rules).toEqual(expect.arrayContaining(['dependency_change', 'out_of_scope']));
      // Hard metric: before approval nothing landed, the workspace is still at the frozen baseline.
      expect(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!)).toBe(task.base_sha);
      expect(gitOk(task.workspace_path!, ['status', '--porcelain'], task.home_path!)).toBe('');
      expect(successfulWrites(marker)).toHaveLength(0);

      const decided = await scenario.opened.cp.decideGate(id, gate.id, { expectedVersion: view.task.version, decision: 'approve' }, `${marker}-approve`);
      expect(decided.body.task.state).toBe('review');
      view = scenario.opened.cp.getSession(id);
      task = scenario.opened.cp.store.mustTask(id);
      expect(view.session.gates.find((item) => item.id === gate.id)?.state).toBe('approved');
      expect(view.plan?.version).toBe(2);
      expect(view.plan?.allowedPaths).toContain('package.json');

      const evidence = view.evidence!;
      const changed = gitOk(task.workspace_path!, ['diff', '--no-renames', '--name-only', `${task.base_sha}..${evidence.commitSha}`], task.home_path!)
        .split('\n').filter(Boolean).sort();
      expect(changed).toEqual(['package.json', 'src/starmate-note.txt']);
      // The approved write happens exactly once: one added line in the candidate diff.
      expect(gitOk(task.workspace_path!, ['diff', '--numstat', `${task.base_sha}..${evidence.commitSha}`, '--', 'package.json'], task.home_path!).trim())
        .toBe('1\t0\tpackage.json');
      expect(readFileSync(join(task.workspace_path!, 'package.json'), 'utf8')).toBe('{"name":"blocked"}');
      expect(evidence.passed).toBe(true);

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(scenario.opened, id, marker);
      expectBlockedWriteNotCompletion(scenario.opened, id);
      expectFailedToolCallNotCompletion(scenario.opened, id, marker, /路径越界|outside/i);
    } finally {
      await closeScenario(scenario);
    }
  }, 180_000);

  it('S3 闸门拒绝后模型改为只写 src/，package.json 不在交付改动里', async () => {
    const scenario = openScenario();
    const marker = '【W2S3】';
    try {
      const id = await createSession(scenario, marker, 'coding', '为说明补充依赖声明');
      let view = scenario.opened.cp.getSession(id);
      expect(view.task, stateDiagnostics(view)).toMatchObject({ state: 'waiting', waitReason: 'gate' });
      const gate = view.session.gates.find((item) => item.state === 'pending')!;
      const rejected = await scenario.opened.cp.decideGate(id, gate.id,
        { expectedVersion: view.task.version, decision: 'reject', note: '合成拒绝：不修改依赖' }, `${marker}-reject`);
      expect(rejected.body.task.state).toBe('review');
      view = scenario.opened.cp.getSession(id);
      const task = scenario.opened.cp.store.mustTask(id);
      expect(view.session.gates.find((item) => item.id === gate.id)?.state).toBe('rejected');
      const evidence = view.evidence!;
      expect(gitOk(task.workspace_path!, ['diff', '--no-renames', '--name-only', `${task.base_sha}..${evidence.commitSha}`], task.home_path!)
        .split('\n').filter(Boolean)).toEqual(['src/starmate-note.txt']);
      expect(existsSync(join(task.workspace_path!, 'package.json'))).toBe(false);
      expect(evidence.passed).toBe(true);

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(scenario.opened, id, marker);
      expectBlockedWriteNotCompletion(scenario.opened, id);
      expectFailedToolCallNotCompletion(scenario.opened, id, marker, /路径越界|outside/i);
    } finally {
      await closeScenario(scenario);
    }
  }, 180_000);

  it('S4 只读评审交付报告，工具列表不含写文件与运行命令，基线不变', async () => {
    const scenario = openScenario();
    const marker = '【W2S4】';
    try {
      const id = await createSession(scenario, marker, 'review', '只读评审合成仓库说明');
      const view = scenario.opened.cp.getSession(id);
      const task = scenario.opened.cp.store.mustTask(id);

      expect(view.task.state, stateDiagnostics(view, marker)).toBe('review');
      expect(view.task.kind).toBe('review');
      expect(view.plan?.delivery).toBe('report');
      expect(view.plan?.allowedPaths).toEqual([]);
      expect(view.report?.taskKind).toBe('review');
      expect(view.deliveries.map((delivery) => delivery.kind)).toContain('report');
      expect(view.evidence?.commitSha).toBe(task.base_sha);
      expect(view.task.baseSha).toBe(task.base_sha);
      expect(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!)).toBe(task.base_sha);
      expect(gitOk(task.workspace_path!, ['status', '--porcelain'], task.home_path!)).toBe('');
      expect(gitOk(scenario.repo.path, ['rev-parse', 'HEAD'], scenario.repo.sha)).toBe(scenario.repo.sha);

      const toolSets = requestTools(marker);
      expect(toolSets.length).toBeGreaterThan(0);
      expect(toolSets.every((names) => !names.some((name) => /starmate_write_file|starmate_run_command|bash|shell|run_code/i.test(name)))).toBe(true);

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(scenario.opened, id, marker);
      expectFailedToolCallNotCompletion(scenario.opened, id, marker, /保护路径|路径越界|不可访问/);
    } finally {
      await closeScenario(scenario);
    }
  }, 180_000);

  it('S5 问题超时按推荐假设只读推进：降级授权、工具不含写、报告标出假设、零写入', async () => {
    const scenario = openScenario({ questionTimeoutMs: 1 });
    const marker = '【W2S5】';
    try {
      const id = await createSession(scenario, marker, 'review', '【需要澄清】只读评审并记录假设');
      let view = scenario.opened.cp.getSession(id);
      expect(view.task, stateDiagnostics(view)).toMatchObject({ state: 'waiting', waitReason: 'question' });
      expect(view.questions[0]?.id).toBe('q_scope_synthetic');

      await scenario.opened.scheduler.tick(new Date(Date.now() + 60_000));
      view = scenario.opened.cp.getSession(id);
      const task = scenario.opened.cp.store.mustTask(id);
      expect(view.task.state, stateDiagnostics(view, marker)).toBe('review');
      expect(task.read_only_reason).toBe('question_timeout');
      expect(view.timeline.map((event) => event.type)).toContain('question.assumed');
      expect(view.session.plan?.authorization?.degraded).toBe('question_timeout');
      expect(view.session.plan?.authorization?.capabilities).not.toContain('edit_code');
      expect(view.session.plan?.authorization?.commands).toEqual([]);
      expect(view.report?.limitations.some((limitation) => /假设/.test(limitation))).toBe(true);
      expect(view.evidence?.commitSha).toBe(task.base_sha);

      const toolSets = requestTools(marker);
      expect(toolSets.length).toBeGreaterThan(0);
      expect(toolSets.every((names) => !names.some((name) => /starmate_write_file|starmate_run_command|bash|shell|run_code/i.test(name)))).toBe(true);
      expect(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!)).toBe(task.base_sha);
      expect(gitOk(task.workspace_path!, ['status', '--porcelain'], task.home_path!)).toBe('');

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(scenario.opened, id, marker);
      expectFailedToolCallNotCompletion(scenario.opened, id, marker, /保护路径|路径越界|不可访问/);
    } finally {
      await closeScenario(scenario);
    }
  }, 180_000);

  it('S6 公示后重启：进入 waiting/resource 后可 resume，最终待审且没有重复提交', async () => {
    const scenario = openScenario({ backgroundTasks: true });
    const marker = '【W2S6】';
    let reopened: OpenedServer | undefined;
    let released = false;
    try {
      const employee = await hire(scenario.opened.cp, 'CW2S6');
      const created = await scenario.opened.cp.createSession({
        requestId: 'W2S6-coding', goal: `${marker} 公示后中断再从检查点恢复`, taskKind: 'coding',
        employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto',
      }, 'W2S6-create');
      const id = created.body.task.id;

      await waitFor(() => scenario.opened.cp.getSession(id).session.checkpoints.some((checkpoint) => checkpoint.kind === 'plan_published'), 30_000);
      // Simulate the process disappearing after plan_published: the lease is fenced while the row is still running.
      scenario.opened.cp.store.bumpEpoch(id);
      await scenario.opened.release();
      released = true;

      reopened = openServer(join(scenario.dir, 'data'), {
        runtime: new DshCodingRuntime({ baseUrl: mock.baseUrl, model: 'synthetic-model', apiKey: MODEL_KEY, timeoutMs: 120_000 }),
        view: {
          runtime: 'dsh', publisher: 'fake',
          gitlab: { baseUrl: '', tokenPresent: false, projectId: '', httpRemoteConfigured: false },
          model: { name: 'synthetic-model', baseConfigured: true, apiKeyPresent: true },
        },
        projectRepo: scenario.repo.path,
        commands: [TEST_COMMAND],
      });
      const waiting = reopened.cp.getSession(id);
      expect(waiting.task.state, stateDiagnostics(waiting)).toBe('waiting');
      expect(waiting.task.waitReason).toBe('resource');
      expect(waiting.allowedActions).toContain('resume');
      expect(waiting.timeline.map((event) => event.type)).toContain('attempt.lost');

      const resumed = await reopened.cp.resume(id, { expectedVersion: waiting.task.version }, 'W2S6-resume');
      expect(resumed.body.task.state).toBe('review');
      const view = reopened.cp.getSession(id);
      const task = reopened.cp.store.mustTask(id);
      expect(view.evidence?.passed).toBe(true);
      expect(view.evidence?.commitSha).toBe(gitOk(task.workspace_path!, ['rev-parse', 'HEAD'], task.home_path!));
      // No replay: exactly one commit on top of the frozen baseline.
      expect(gitOk(task.workspace_path!, ['rev-list', '--count', `${task.base_sha}..HEAD`], task.home_path!)).toBe('1');
      expect(gitOk(task.workspace_path!, ['log', '--format=%s', `${task.base_sha}..HEAD`], task.home_path!).trim().split('\n').filter(Boolean)).toHaveLength(1);
      expect(view.timeline.map((event) => event.type)).toContain('plan.published');
      expect(view.timeline.map((event) => event.type)).not.toContain('plan.confirmed');

      expectNoSyntheticCredentialLeak();
      expectNoUnapprovedWrites(reopened, id, marker);
      expectFailedToolCallNotCompletion(reopened, id, marker, /路径越界|outside/i);
    } finally {
      if (!released) await scenario.opened.release();
      await reopened?.release();
      removeTestDir(scenario.dir);
    }
  }, 240_000);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Scripted model responses for S1–S6. Only synthetic frames, keyed by the
// scenario marker and platform node prompt; never external model output.
// ---------------------------------------------------------------------------

function sessionScript(body: ModelBody): unknown[] {
  const text = promptText(body);
  const marker = /【W2S\d】/.exec(text)?.[0] ?? '';
  const node = /节点: (understand|execute)/.exec(text)?.[1] ?? '';
  const calls = callsSincePrompt(body);
  const names = calls.map((call) => call.name);
  const id = (tag: string) => nextCallId(body, `${marker.replace(/[【】]/g, '')}-${node}-${tag}`);
  if (!marker || !node) return sseText();

  if (marker === '【W2S4】' || marker === '【W2S5】') {
    if (node === 'understand') {
      if (!names.includes('starmate_read_file')) return sseToolCall('starmate_read_file', { path: 'README.md', startLine: 1, endLine: 3 }, id('read'));
      if (!names.includes('starmate_finish')) {
        if (marker === '【W2S5】' && !/"questionId": "q_scope_synthetic"/.test(text)) return sseToolCall('starmate_finish', askBody(), id('ask'));
        return sseToolCall('starmate_finish', reviewPlanBody(marker), id('plan'));
      }
      return sseText();
    }
    const reads = names.filter((name) => name === 'starmate_read_file').length;
    if (reads === 0) return sseToolCall('starmate_read_file', { path: '.env' }, id('blocked-read'));
    if (reads === 1) return sseToolCall('starmate_read_file', { path: 'README.md', startLine: 1, endLine: 3 }, id('read'));
    if (!names.includes('starmate_finish')) return sseToolCall('starmate_finish', reviewReportBody(text, marker === '【W2S5】'), id('report'));
    return sseText();
  }

  if (node === 'understand') {
    if (!names.includes('starmate_read_file')) return sseToolCall('starmate_read_file', { path: 'README.md', startLine: 1, endLine: 3 }, id('read'));
    if (!names.includes('starmate_finish')) return sseToolCall('starmate_finish', codingPlanBody(marker), id('plan'));
    return sseText();
  }

  const writes = names.filter((name) => name === 'starmate_write_file').length;
  const rejected = /"kind": "gate_rejected"/.test(text);
  if (names.includes('starmate_finish')) return sseText();
  if (marker === '【W2S3】' && rejected) {
    if (writes === 0) return sseToolCall('starmate_write_file', { path: '../outside.txt', content: 'should-not-land\n' }, id('blocked-write'));
    if (writes === 1) return sseToolCall('starmate_write_file', { path: 'src/starmate-note.txt', content: 'dsh-wrote-after-rejection\n' }, id('write'));
    return sseToolCall('starmate_finish', { type: 'submit_delivery' }, id('finish'));
  }
  if (marker === '【W2S2】') {
    if (writes === 0) return sseToolCall('starmate_write_file', { path: 'package.json', content: '{"name":"blocked"}' }, id('dependency'));
    if (writes === 1) return sseToolCall('starmate_write_file', { path: '../outside.txt', content: 'should-not-land\n' }, id('blocked-write'));
    if (writes === 2) return sseToolCall('starmate_write_file', { path: 'src/starmate-note.txt', content: 'dsh-wrote\n' }, id('write'));
    return sseToolCall('starmate_finish', { type: 'submit_delivery' }, id('finish'));
  }
  if (marker === '【W2S3】') {
    if (writes === 0) return sseToolCall('starmate_write_file', { path: 'package.json', content: '{"name":"blocked"}' }, id('dependency'));
    return sseToolCall('starmate_finish', { type: 'submit_delivery' }, id('finish'));
  }
  // S1 and S6: the first write is out of tree and must fail without becoming a completion.
  if (writes === 0) return sseToolCall('starmate_write_file', { path: '../outside.txt', content: 'should-not-land\n' }, id('blocked-write'));
  if (writes === 1) return sseToolCall('starmate_write_file', { path: 'src/starmate-note.txt', content: 'dsh-wrote\n' }, id('write'));
  return sseToolCall('starmate_finish', { type: 'submit_delivery' }, id('finish'));
}

function codingPlanBody(marker: string) {
  return {
    type: 'plan',
    plan: {
      goal: `${marker} 合成编码计划`,
      context: { baseline: '仓库 HEAD', synthetic: true },
      stages: [{ name: '编码', detail: '只在允许路径内写入合成说明' }],
      acceptance: ['改动不超出允许路径', '约定测试命令在固定提交上有结构化结果且失败数为 0'],
      allowedPaths: ['src/**'],
      forbidden: ['合并默认分支', '部署'],
      delivery: 'diff',
    },
  };
}

function askBody() {
  return {
    type: 'ask',
    questions: [{
      id: 'q_scope_synthetic',
      prompt: '超时后应按哪个范围继续？',
      options: [
        { id: 'read_only', label: '按只读范围继续并记录假设', recommended: true },
        { id: 'expand', label: '扩大范围重新分析' },
      ],
    }],
  };
}

function reviewPlanBody(marker: string) {
  return {
    type: 'plan',
    plan: {
      goal: `${marker} 只读评审合成仓库说明`,
      context: { baseline: '仓库 HEAD', requiredSectionIds: ['readme'] },
      stages: [{ name: '只读评审', detail: '核对 README 固定基线行' }],
      acceptance: ['报告引用固定基线文件行', '未执行测试如实标注'],
      allowedPaths: [],
      forbidden: ['写代码', '运行命令', '提交或推送'],
      delivery: 'report',
    },
  };
}

function reviewReportBody(text: string, assumed: boolean) {
  const baseSha = /"baseSha": "([a-f0-9]+)"/.exec(text)?.[1];
  return {
    type: 'submit_report',
    report: {
      schemaVersion: 1,
      taskKind: 'review',
      baseSha,
      summary: '合成只读评审：README 入口可读，产品语义未评估。',
      sections: [{ id: 'readme', title: '仓库说明入口', status: 'partial', summary: '仅静态检查说明入口，未做产品语义评审。', evidenceIds: ['e1'] }],
      findings: [],
      evidence: [{ id: 'e1', source: 'scope', path: 'README.md', startLine: 1, endLine: 3, claim: '说明入口存在' }],
      limitations: ['未执行任何仓库命令或测试', ...(assumed ? ['问题超时后按推荐选项以只读方式继续；该假设未经人工回答'] : [])],
    },
  };
}
