import { describe, expect, it } from 'vitest';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import type { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import type { SandboxView } from '@starmeta-ai/contracts/rd';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { bindWorkOutput, currentWorkOutput } from '../src/control-plane/work-output';

const headers = (key: string) => ({ authorization: 'Bearer dev-session', 'idempotency-key': key });
const TOKEN = `glpat-${'a1B2c3D4e5'.repeat(3)}`;
type Opened = ReturnType<typeof tempServer>;

interface SessionView {
  task: { id: string; state: string; deliveryVersion: number; version: number; workspace_path: string | null };
  session: { sandboxes: SandboxView[] };
}

async function setup(opened: Opened): Promise<{ employeeId: string }> {
  const created = await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
    requestId: 'req-sandbox-employee', name: '小云', responsibility: '实现接口',
    skills: ['code', 'review'], projectIds: ['prj_demo'],
  }), 'sandbox-employee');
  return { employeeId: created.body.employee.id };
}

async function v3Session(opened: Opened, key: string, goal = '实现一个健康检查接口'): Promise<SessionView> {
  const created = await opened.cp.createSession({ requestId: key, goal, projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, key);
  return opened.cp.getSession(created.body.task.id) as unknown as SessionView;
}

function providerOf(opened: Opened): FakeSandboxProvider {
  return opened.sandboxProvider as FakeSandboxProvider;
}

describe('V4 沙箱生命周期：申请、执行与回收', () => {
  it('v3 会话在执行沙箱内跑命令并交付候选，v2 会话保持本机后端', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const { employeeId } = await setup(opened);
      const session = await v3Session(opened, 'req-v3-session');
      expect(session.task.state).toBe('review');
      // v3 会话有两类沙箱：工作沙箱保持 ready 供返工，验证沙箱在验证完成后 released。
      expect(session.session.sandboxes.filter((item) => item.purpose === 'work')).toHaveLength(1);
      expect(session.session.sandboxes.find((item) => item.purpose === 'verify')).toMatchObject({ state: 'released' });
      expect(session.session.sandboxes.find((item) => item.purpose === 'work')).toMatchObject({ state: 'ready', employeeId, hasTerminal: true });
      const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work')!;

      const task = opened.cp.store.mustTask(session.task.id);
      expect(JSON.parse(task.runtime_binding_json!)).toMatchObject({ workspaceBackend: 'sandbox' });
      expect(task.work_kind).toBe('code');
      // 理解阶段只读执行，执行阶段写文件并跑测试；验证在独立沙箱内跑项目命令。全部经提供方回放。
      expect(providerOf(opened).execLog()).toEqual([
        { command: 'git log --oneline -3', readOnly: true, cwd: '.' },
        { command: 'npm test', readOnly: false, cwd: '.' },
        { command: 'node test/check.mjs', readOnly: false, cwd: '.' },
      ]);
      const stored = opened.cp.store.v3.sandboxOutput(sandbox.id).map((row) => row.text).join('');
      expect(stored).toContain('$ git log --oneline -3');
      expect(stored).toContain('$ npm test');
      // 候选从沙箱导出并导入控制面工作区，交付版本与证据落库。
      expect(session.task.deliveryVersion).toBe(1);
      expect(opened.cp.store.artifacts(session.task.id).some((artifact) => artifact.kind === 'candidate')).toBe(true);

      const v2 = await opened.cp.createSession({ requestId: 'req-v2-session', goal: '实现一个小功能', projectId: 'prj_demo', employeeId, runnerPref: 'auto' }, 'v2-session');
      const v2View = opened.cp.getSession(v2.body.task.id) as unknown as SessionView;
      expect(v2View.session.sandboxes).toEqual([]);
      expect(JSON.parse(opened.cp.store.mustTask(v2.body.task.id).runtime_binding_json!)).toMatchObject({ workspaceBackend: 'local' });
      // v2 会话不申请沙箱：执行日志仍只有 v3 会话的三条（v2 验证保持本机运行器）。
      expect(providerOf(opened).execLog()).toHaveLength(3);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('项目未确认“代码会检出到云端沙箱”时拒绝创建 v3 工作项（AC-V3-12）', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const project = opened.cp.store.mustProject('prj_demo');
      opened.cp.store.updateProject(project.id, project.version, { settings: { cloudAllowed: false } });
      await expect(opened.cp.createSession({ requestId: 'req-no-cloud', goal: '实现接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'no-cloud'))
        .rejects.toMatchObject({ code: 'conflict', details: { reason: 'cloud_upload_not_confirmed' } });
      expect(opened.cp.store.taskByRequest('req-no-cloud')).toBeUndefined();
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('工作台一次读取返回会话、员工、终端末行与运行时信息（复核 F7）', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      await v3Session(opened, 'req-overview');
      const overview = await opened.cp.overview();
      expect(overview.runtime).toMatchObject({ id: 'fake', simulated: true });
      expect([...overview.sessions.inbox, ...overview.sessions.active, ...overview.sessions.recent].some((task) => task.publicNumber)).toBe(true);
      expect(overview.employees.length).toBeGreaterThan(0);
      const terminals = Object.values(overview.terminals);
      expect(terminals.length).toBeGreaterThan(0);
      expect(terminals[0]!.tail.join('\n')).toContain('$ npm test');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('提供方不可用时创建工作项失败，不回退本机后端', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      providerOf(opened).setFaults({ unreachable: true });
      await expect(opened.cp.createSession({ requestId: 'req-unavailable', goal: '实现接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'unavailable'))
        .rejects.toMatchObject({ code: 'not_ready', details: { reason: 'sandbox.simulated_unavailable' } });
      expect(opened.cp.store.taskByRequest('req-unavailable')).toBeUndefined();
      expect(opened.cp.store.v3.sandboxesInStates(['acquiring', 'ready', 'releasing', 'release_unconfirmed'])).toEqual([]);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('换运行先清空实况，复用工作沙箱只读取新输出，独立验证不覆盖工作沙箱', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const { task } = await v3Session(opened, 'req-output-cursor');
      const store = opened.cp.store;
      const first = opened.cp.getSession(task.id).session.workOutput!;
      const before = store.v3.sandboxOutputStats(first.sandboxId).lastSeq;
      expect(before).toBeGreaterThan(0);
      expect(first.afterSeq).toBe(0);
      store.patchRun(first.runId, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'rework' });
      const run = store.insertRun({ taskId: task.id, parentRunId: first.runId, trigger: 'rework' });
      expect(currentWorkOutput(store, task.id, run.id)).toBeNull();
      bindWorkOutput(store, task.id, run.id, first.sandboxId);
      store.v3.appendSandboxOutput({ sandboxId: first.sandboxId, stream: 'stdout', text: 'new round' });
      bindWorkOutput(store, task.id, run.id, first.sandboxId);
      const second = currentWorkOutput(store, task.id, run.id)!;
      expect(second).toEqual({ ...first, runId: run.id, afterSeq: before });
      expect(opened.cp.sandboxOutputView(task.id, second.sandboxId, second.afterSeq).chunks.map(c => c.text)).toEqual(['new round']);
      expect(currentWorkOutput(store, task.id, first.runId)).toEqual(first);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('终端输出入库前脱敏、可分页读取，diff 相对固定基线', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      providerOf(opened).setReplay({ 'npm test': { stdout: [`token=${TOKEN}`, 'STARMATE_RESULT passed=1 failed=0'] } });
      const session = await v3Session(opened, 'req-redact');
      const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work')!;

      const page = opened.cp.sandboxOutputView(session.task.id, sandbox.id, 0);
      const text = page.chunks.map((chunk) => chunk.text).join('');
      expect(text).toContain('[REDACTED]');
      expect(text).not.toContain(TOKEN);
      expect(text).toContain('STARMATE_RESULT passed=1 failed=0');
      expect(page.stats.bytes).toBeGreaterThan(0);

      const after = opened.cp.sandboxOutputView(session.task.id, sandbox.id, page.chunks[0]!.seq);
      expect(after.chunks.every((chunk) => chunk.seq > page.chunks[0]!.seq)).toBe(true);

      const diff = opened.cp.sandboxDiff(session.task.id, sandbox.id);
      expect(diff.baseSha).toMatch(/^[0-9a-f]{40}$/);
      expect(diff.files).toEqual([expect.objectContaining({ path: 'src/starmate-note.txt', additions: 3 })]);
      expect(diff.patch).toContain('starmate-note');
      expect(diff.patch).not.toContain(TOKEN);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

describe('V4 回收确认与对账', () => {
  it('confirms work sandbox release after a baseline import failure', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const provider = providerOf(opened);
      provider.setFaults({ pullFailed: true });
      await expect(v3Session(opened, 'req-import-failed'))
        .rejects.toMatchObject({ code: 'not_ready', details: { reason: 'sandbox_import_failed' } });
      expect(opened.cp.store.taskByRequest('req-import-failed')).toBeUndefined();
      const rows = opened.cp.store.v3.sandboxesInStates(['released']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ purpose: 'work', released_at: expect.any(String) });
      expect(await provider.reconcile(rows[0]!.remote_ref!)).toBe('gone');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('retries work sandbox cleanup after an import failure without a persisted task', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const provider = providerOf(opened);
      provider.setFaults({ pullFailed: true, releaseUnconfirmed: true });
      await expect(v3Session(opened, 'req-import-unconfirmed'))
        .rejects.toMatchObject({ code: 'not_ready', details: { reason: 'sandbox_import_failed' } });
      expect(opened.cp.store.taskByRequest('req-import-unconfirmed')).toBeUndefined();
      const pending = opened.cp.store.v3.sandboxesInStates(['release_unconfirmed']);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ purpose: 'work', released_at: null });
      const sandbox = pending[0]!;

      provider.setFaults({});
      await opened.cp.reconcileSandboxes(new Date(Date.now() + 2 * 60_000));
      expect(opened.cp.store.v3.mustSandbox(sandbox.id)).toMatchObject({ state: 'released', released_at: expect.any(String) });
      expect(await provider.reconcile(sandbox.remote_ref!)).toBe('gone');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('回收未确认时保持写锁，确认后释放', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const session = await v3Session(opened, 'req-release');
      const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work')!;

      providerOf(opened).setFaults({ releaseUnconfirmed: true });
      const stopped = await opened.cp.stop(session.task.id, { expectedVersion: opened.cp.store.mustTask(session.task.id).version, intent: 'cancel' }, 'stop-cancel');
      expect(stopped.body.task.state).toBe('cancelled');
      expect(opened.cp.store.v3.mustSandbox(sandbox.id).state).toBe('release_unconfirmed');
      expect(opened.cp.store.mustTask(session.task.id).stopping).toBe(1);

      providerOf(opened).setFaults({});
      await opened.cp.reconcileSandboxes(new Date(Date.now() + 10 * 60_000));
      expect(opened.cp.store.v3.mustSandbox(sandbox.id).state).toBe('released');
      expect(opened.cp.store.mustTask(session.task.id).stopping).toBe(0);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('工作项终态后的孤儿沙箱被调度器回收', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const session = await v3Session(opened, 'req-orphan');
      const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work')!;
      opened.cp.store.systemPatch(session.task.id, { state: 'done' });
      await opened.cp.reclaimOrphanSandboxes();
      expect(opened.cp.store.v3.mustSandbox(sandbox.id).state).toBe('released');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

describe('V4 沙箱实况接口（HTTP）', () => {
  it('分页读取、SSE 重放与 diff 都可用，跨会话沙箱返回 404', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      await setup(opened);
      const session = await v3Session(opened, 'req-http');
      const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work')!;

      const output = await opened.app.inject({ method: 'GET', url: `/api/sessions/${session.task.id}/sandboxes/${sandbox.id}/output?after=0`, headers: headers('output') });
      expect(output.statusCode).toBe(200);
      expect(output.json().chunks.length).toBeGreaterThan(0);
      expect(output.json().sandbox).toMatchObject({ id: sandbox.id, state: 'ready' });

      const diff = await opened.app.inject({ method: 'GET', url: `/api/sessions/${session.task.id}/sandboxes/${sandbox.id}/diff`, headers: headers('diff') });
      expect(diff.statusCode).toBe(200);
      expect(diff.json().files).toEqual([expect.objectContaining({ path: 'src/starmate-note.txt' })]);

      const stream = await opened.app.inject({ method: 'GET', url: `/api/sessions/${session.task.id}/sandboxes/${sandbox.id}/stream?replay=1`, headers: headers('stream') });
      expect(stream.statusCode).toBe(200);
      expect(stream.headers['content-type']).toContain('text/event-stream');
      expect(stream.body).toContain('event: state');
      expect(stream.body).toContain('event: output');

      const other = await v3Session(opened, 'req-http-other');
      const cross = await opened.app.inject({ method: 'GET', url: `/api/sessions/${other.task.id}/sandboxes/${sandbox.id}/output`, headers: headers('cross') });
      expect(cross.statusCode).toBe(404);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});
