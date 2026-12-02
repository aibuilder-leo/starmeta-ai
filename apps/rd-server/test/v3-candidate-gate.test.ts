import { dirname, join, basename } from 'node:path';
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import type { FakePublisher } from '../src/publisher';
import { GatePendingError, type AgentRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { acknowledgeCloud, hire, removeTestDir, tempServer } from './helpers';

type Opened = ReturnType<typeof tempServer>;

interface GateView {
  id: string;
  ruleId: string;
  state: string;
  summary: { ruleIds?: string[]; phase?: string };
}

interface SessionView {
  task: { id: string; state: string; version: number; failure?: { code?: string } | null };
  session: { gates: GateView[]; plan: { authorization?: { approvedGateIds?: string[] } } | null };
}

/**
 * 测试用脚本化运行时：理解阶段只读 exec，执行阶段修改 `package.json` 并提交候选。
 * - `exec-bypass`：直接写沙箱文件，模拟模型用 `starmate_exec` 绕过写入时检测；
 * - `write-gate`：经 `workspaceBackend` 写入，触发写入时检测点一。
 */
class PackageChangeRuntime implements AgentRuntime {
  readonly id = 'fake' as const;
  constructor(private readonly mode: 'exec-bypass' | 'write-gate') {}

  async run(ctx: AttemptContext): Promise<RuntimeResult> {
    try {
      const sandbox = ctx.sandbox;
      if (ctx.nodeType === 'understand') {
        if (!sandbox) throw new Error('sandbox missing');
        await sandbox.provider.exec(sandbox.sandboxId, { shell: 'git log --oneline -3', cwd: '.', timeoutMs: 5000, readOnly: true }, () => undefined);
        return { type: 'plan', plan: {
          goal: ctx.snapshot.goal, context: { source: 'synthetic' },
          stages: [{ name: '改依赖', detail: '修改 package.json 增加依赖' }],
          acceptance: ['约定测试命令有结构化结果且失败数为 0'],
          allowedPaths: ['package.json', 'src/**'], forbidden: [], delivery: 'merge_request',
        } };
      }
      if (!sandbox || !ctx.snapshot.planConfirmed) throw new Error('unexpected execute');
      const workspace = sandbox.provider.workspacePath?.(sandbox.sandboxId);
      const home = sandbox.provider.sandboxHome?.(sandbox.sandboxId);
      if (!workspace || !home) throw new Error('sandbox workspace missing');
      const content = '{\n  "name": "synthetic",\n  "version": "1.0.0",\n  "dependencies": {\n    "left-pad": "1.0.0"\n  }\n}\n';
      if (this.mode === 'exec-bypass') await sandbox.provider.writeFile(sandbox.sandboxId, 'package.json', content);
      else await ctx.workspaceBackend!.writeFile('package.json', content);
      // 闸门批准/拒绝后执行节点可能重跑：候选已提交时不再产生空提交。
      const claimedSha = gitOk(workspace, ['status', '--porcelain'], home) === ''
        ? gitOk(workspace, ['rev-parse', 'HEAD'], home)
        : (gitOk(workspace, ['add', '--', 'package.json'], home), gitOk(workspace, ['commit', '-m', 'change deps'], home), gitOk(workspace, ['rev-parse', 'HEAD'], home));
      return { type: 'submit_delivery', claimedSha, changedPaths: ['package.json'] };
    } catch (error) {
      if (error instanceof GatePendingError) return { type: 'gate_pending', gateId: error.gateId };
      throw error;
    }
  }
}

async function setup(opened: Opened, key: string): Promise<string> {
  const created = await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
    requestId: `req-${key}`, name: '小云', responsibility: '实现接口', skills: ['code'], projectIds: ['prj_demo'],
  }), `emp-${key}`);
  // 固定基线里先提交一个 package.json，候选提交在它上面修改依赖。
  const repo = opened.cp.store.mustProject('prj_demo').repo_path;
  const home = join(dirname(repo), `${basename(repo)}-home`);
  writeFileSync(join(repo, 'package.json'), '{\n  "name": "synthetic",\n  "version": "1.0.0"\n}\n');
  gitOk(repo, ['add', '.'], home);
  gitOk(repo, ['commit', '-m', 'base package'], home);
  return created.body.employee.id;
}

async function v3Session(opened: Opened, key: string): Promise<SessionView> {
  const created = await opened.cp.createSession({ requestId: key, goal: '升级依赖到 left-pad 1.0.0', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, key);
  return opened.cp.getSession(created.body.task.id) as unknown as SessionView;
}

function workSandbox(opened: Opened, taskId: string) {
  return opened.cp.store.v3.sandboxesForTask(taskId).find((row) => row.purpose === 'work');
}

function verifySandboxes(opened: Opened, taskId: string) {
  return opened.cp.store.v3.sandboxesForTask(taskId).filter((row) => row.purpose === 'verify');
}

describe('V5 检测点二：exec 绕过写入时检测后，候选导入时开闸门', () => {
  it('starmate_exec 改 package.json → dependency_change 闸门；未批准时发布会话数为 0', async () => {
    const opened = tempServer({ runtime: new PackageChangeRuntime('exec-bypass') });
    acknowledgeCloud(opened);
    try {
      await setup(opened, 'bypass');
      const view = await v3Session(opened, 'req-candidate-gate');
      expect(view.task.state).toBe('waiting');
      const gate = view.session.gates[0]!;
      expect(gate.ruleId).toBe('dependency_change');
      expect(gate.summary.ruleIds).toEqual(['dependency_change']);
      expect(gate.summary.phase).toBe('verify');
      // 候选检测发生在验证之前：未申请验证沙箱，也没有发布。
      expect(verifySandboxes(opened, view.task.id)).toEqual([]);
      expect((opened.publisher as FakePublisher).writeCalls).toBe(0);
      expect(opened.cp.store.latestEvidence(view.task.id)).toBeUndefined();

      // 批准后继续验证并发布。
      const approved = await opened.cp.decideGate(view.task.id, gate.id,
        { expectedVersion: view.task.version, decision: 'approve' }, 'approve-candidate');
      expect(approved.body.task.state).toBe('review');
      expect((opened.publisher as FakePublisher).writeCalls).toBe(2);
      expect(opened.cp.store.latestEvidence(view.task.id)?.passed).toBe(1);
      const verify = verifySandboxes(opened, view.task.id);
      expect(verify).toHaveLength(1);
      expect(verify[0]!.state).toBe('released');
      expect(gate.summary.phase).toBe('verify');
      expect((opened.cp.getSession(view.task.id) as unknown as SessionView).session.gates[0]?.state).toBe('approved');
      expect(workSandbox(opened, view.task.id)?.state).toBe('ready');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('拒绝候选检测闸门：候选作废（candidate_rejected 记录）、发布次数 0、工作沙箱保留', async () => {
    const opened = tempServer({ runtime: new PackageChangeRuntime('exec-bypass') });
    acknowledgeCloud(opened);
    try {
      await setup(opened, 'reject');
      const view = await v3Session(opened, 'req-candidate-reject');
      const gate = view.session.gates[0]!;
      const rejected = await opened.cp.decideGate(view.task.id, gate.id,
        { expectedVersion: view.task.version, decision: 'reject', note: '不允许升级依赖' }, 'reject-candidate');
      expect(rejected.body.task.state).toBe('failed');
      expect((opened.publisher as FakePublisher).writeCalls).toBe(0);
      expect(opened.cp.store.artifacts(view.task.id).map((artifact) => artifact.kind)).toContain('candidate_rejected');
      expect((opened.cp.getSession(view.task.id) as unknown as SessionView).session.gates[0]?.state).toBe('rejected');
      const events = opened.cp.store.eventsAfter(view.task.id, 0).map((event) => event.type);
      expect(events).toContain('candidate.rejected');
      // 沙箱保留供返工（不回收、不新增验证沙箱）。
      expect(workSandbox(opened, view.task.id)?.state).toBe('ready');
      expect(verifySandboxes(opened, view.task.id)).toEqual([]);
      expect(opened.cp.store.latestEvidence(view.task.id)).toBeUndefined();
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

describe('V5 检测点二：写入时已批准的同一规则同一范围不重复询问', () => {
  it('写入时批准 dependency_change 后，候选检测直接放行，只开过一次闸门', async () => {
    const opened = tempServer({ runtime: new PackageChangeRuntime('write-gate') });
    acknowledgeCloud(opened);
    try {
      await setup(opened, 'write-gate');
      const view = await v3Session(opened, 'req-write-approved');
      expect(view.task.state).toBe('waiting');
      const gate = view.session.gates[0]!;
      expect(gate.ruleId).toBe('dependency_change');
      expect(gate.summary.phase).toBe('execute');
      expect((opened.publisher as FakePublisher).writeCalls).toBe(0);

      const approved = await opened.cp.decideGate(view.task.id, gate.id,
        { expectedVersion: view.task.version, decision: 'approve' }, 'approve-write');
      expect(approved.body.task.state).toBe('review');
      expect((opened.publisher as FakePublisher).writeCalls).toBe(2);
      expect(opened.cp.store.latestEvidence(view.task.id)?.passed).toBe(1);
      // 同一规则同一范围只问过一次。
      expect((opened.cp.getSession(view.task.id) as unknown as SessionView).session.gates).toHaveLength(1);
      expect(verifySandboxes(opened, view.task.id)).toHaveLength(1);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('非 v3 会话保持本机验证：没有验证沙箱，跑 seatbelt-single 执行单元', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'req-v2-verify', goal: '修复导出乱码', projectId: 'prj_demo', employeeId: employee.id, runnerPref: 'auto' }, 'v2-verify');
      const view = await opened.cp.getSession(created.body.task.id) as unknown as SessionView;
      expect(view.task.state).toBe('review');
      expect(opened.cp.store.v3.sandboxesForTask(view.task.id)).toEqual([]);
      expect(opened.cp.store.latestEvidence(view.task.id)?.passed).toBe(1);
      expect(opened.cp.audit(view.task.id).items.some((item) => item.summary.includes('seatbelt-single'))).toBe(true);
      expect((opened.publisher as FakePublisher).writeCalls).toBe(2);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});
