import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakePublisher } from '../src/publisher';
import { gitOk } from '../src/git';
import { FakeRuntime, type AgentRuntime, type RuntimeResult } from '../src/runtime';
import type { FakeRemoteClient } from '../src/runners/fake-remote';
import { hire, removeTestDir, tempServer } from './helpers';

async function until(predicate: () => boolean, message: string) {
  const end = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timeout: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function allowCloud(opened: ReturnType<typeof tempServer>) {
  const project = opened.cp.listProjects().projects[0]!;
  await opened.cp.updateProjectCloud(project.id, { expectedVersion: project.version, allowed: true, acknowledgeUpload: true }, 'tree-cloud');
}

function session(opened: ReturnType<typeof tempServer>, employeeId: string, goal: string, requestId: string) {
  return opened.cp.createSession({ goal, employeeId, projectId: 'prj_demo', requestId, runnerPref: 'local' }, requestId);
}

describe('parallel child sessions', () => {
  it('runs disjoint children concurrently, holds the root lock, verifies both, integrates and publishes once', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const starts = new Map<string, number>(); const ends = new Map<string, number>();
    const local = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx) => {
      if (ctx.nodeType === 'execute' && ctx.snapshot.goal === '实现后端子任务') {
        starts.set('backend', Date.now()); await hold; ends.set('backend', Date.now());
      }
      return local.run(ctx);
    } };
    const publisher = new FakePublisher();
    const opened = tempServer({ runtime, publisher, fakeCloud: true, backgroundTasks: true });
    const cloud = opened.remoteClient as FakeRemoteClient;
    const original = cloud.runtime.run.bind(cloud.runtime);
    cloud.runtime.run = async (ctx) => {
      if (ctx.nodeType === 'execute' && ctx.snapshot.goal === '实现测试子任务') {
        starts.set('tests', Date.now()); await hold; ends.set('tests', Date.now());
      }
      return original(ctx);
    };
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const parent = await session(opened, employee.id, '【并行】完成合成任务', 'tree-parent');
      const id = parent.body.task.id;
      await until(() => starts.size === 2, 'both children started');
      expect(ends.size).toBe(0);
      const children = opened.cp.store.children(id);
      expect(children).toHaveLength(2);
      expect(children.map((child) => child.selected_runner).sort()).toEqual(['cloud', 'local']);
      const other = await session(opened, employee.id, '另一个写任务', 'tree-other');
      expect(opened.cp.store.mustTask(other.body.task.id)).toMatchObject({ state: 'queued', queue_reason: '项目写锁被占用' });
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      release();
      await until(() => opened.cp.store.mustTask(id).state === 'review', 'parent review');
      expect(Math.max(...starts.values())).toBeLessThanOrEqual(Math.min(...ends.values()));
      const view = opened.cp.getSession(id);
      expect(view.session.children?.map((child) => child.state)).toEqual(['done', 'done']);
      expect(view.evidence).toMatchObject({ passed: true, rangeCheck: 'pass' });
      expect(view.evidence?.codingArtifacts?.files.map((file) => file.path).sort()).toEqual(['src/starmate-note.txt', 'test/starmate-note.txt']);
      expect(publisher.size).toBe(1);
      for (const child of opened.cp.store.children(id)) {
        const childView = opened.cp.getSession(child.id);
        expect(childView.plan?.delivery).toBe('diff'); expect(childView.evidence?.passed).toBe(true);
        expect(childView.timeline.some((event) => event.type === 'session.handed_to_parent')).toBe(true);
        expect(childView.session.parent?.id).toBe(id);
      }
      await until(() => opened.cp.store.mustTask(other.body.task.id).state !== 'queued', 'independent task dispatched');
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['overlap', 'outside'] as const)('rejects an invalid %s split and continues single-threaded', async (kind) => {
    const fake = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx) => {
      const result = await fake.run(ctx);
      if (ctx.nodeType === 'understand' && result.type === 'plan' && result.plan.children?.length) {
        result.plan.children[1]!.allowedPaths = kind === 'overlap' ? ['src/**'] : ['outside/**'];
      }
      return result;
    } };
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const created = await session(opened, employee.id, '【并行】无效分配', `split-${kind}`);
      const view = opened.cp.getSession(created.body.task.id);
      expect(view.task.state).toBe('review');
      expect(view.session.children).toHaveLength(0);
      expect(view.timeline.some((event) => event.type === 'plan.children_rejected')).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it.each(['scope', 'resplit'] as const)('fails a child that attempts %s', async (kind) => {
    const fake = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx): Promise<RuntimeResult> => {
      const result = await fake.run(ctx);
      if (ctx.nodeType === 'understand' && ctx.snapshot.goal === '实现后端子任务' && result.type === 'plan') {
        if (kind === 'scope') result.plan.allowedPaths = ['src/**', 'test/**'];
        else result.plan.children = [{ childKey: 'nested', goal: '再拆分', allowedPaths: ['src/**'], runnerPref: 'local', dependsOn: [] }];
      }
      return result;
    } };
    const opened = tempServer({ runtime, fakeCloud: true });
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】验证子会话范围', `child-${kind}`);
      const parent = opened.cp.getSession(created.body.task.id);
      const backend = parent.session.children.find((child) => child.childKey === 'backend')!;
      expect(backend.state).toBe('failed');
      expect(opened.cp.store.children(backend.id)).toHaveLength(0);
      expect(parent.task.state).toBe('running');
      expect(opened.cp.listSessions('active').tasks.find((item) => item.id === parent.task.id)?.childAttention).toBe(backend.publicNumber);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('reports integration conflicts with paths and never publishes', async () => {
    const publisher = new FakePublisher();
    let planted = false;
    const opened = tempServer({ publisher, fakeCloud: true, integrationHook: ({ parentWorkspace, home, childKey }) => {
      if (planted || childKey !== 'backend') return;
      planted = true;
      mkdirSync(join(parentWorkspace, 'src'), { recursive: true });
      writeFileSync(join(parentWorkspace, 'src', 'starmate-note.txt'), 'conflicting platform fixture\n');
      gitOk(parentWorkspace, ['add', '--', 'src/starmate-note.txt'], home);
      gitOk(parentWorkspace, ['commit', '-m', 'conflict fixture'], home);
    } });
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】验证冲突处理', 'tree-conflict');
      const parent = opened.cp.getSession(created.body.task.id);
      expect(parent.task.state).toBe('failed');
      expect(parent.failure).toMatchObject({ code: 'integration_conflict', paths: ['src/starmate-note.txt'] });
      expect(publisher.size).toBe(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('integrates remaining verified children and records an abandoned child in the delivery', async () => {
    const fake = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx) => {
      if (ctx.nodeType === 'execute' && ctx.snapshot.goal === '实现后端子任务') throw new Error('synthetic child failure');
      return fake.run(ctx);
    } };
    const opened = tempServer({ runtime, fakeCloud: true });
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】放弃一个子会话', 'tree-abandon');
      const id = created.body.task.id;
      const child = opened.cp.store.children(id).find((item) => item.child_key === 'backend')!;
      expect(child.state).toBe('failed');
      await opened.cp.stop(child.id, { expectedVersion: child.version, intent: 'cancel' }, 'abandon-backend');
      await until(() => opened.cp.store.mustTask(id).state === 'review', 'delivery with gap');
      const view = opened.cp.getSession(id);
      expect(view.evidence?.passed).toBe(true);
      expect(view.deliveries[0]).toMatchObject({ abandonedChildren: [{ childKey: 'backend', goal: '实现后端子任务' }] });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('cancels children before their parent and releases the shared lock', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const started = new Set<string>(); const stopOrder: string[] = [];
    const fake = new FakeRuntime();
    const runtime: AgentRuntime = { id: 'fake', run: async (ctx) => {
      if (ctx.nodeType === 'execute' && ctx.snapshot.goal === '实现后端子任务') {
        started.add(ctx.taskId);
        await Promise.race([hold, new Promise<void>((resolve) => ctx.signal?.addEventListener('abort', () => resolve(), { once: true }))]);
        ctx.signal?.throwIfAborted();
      }
      return fake.run(ctx);
    }, stop: async (taskId) => { stopOrder.push(taskId); } };
    const opened = tempServer({ runtime, fakeCloud: true, backgroundTasks: true });
    const cloud = opened.remoteClient as FakeRemoteClient;
    const runRemote = cloud.runtime.run.bind(cloud.runtime); const cancelRemote = cloud.cancel.bind(cloud);
    cloud.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') { started.add(ctx.taskId); await hold; } return runRemote(ctx); };
    cloud.cancel = async (id, epoch) => { stopOrder.push(`cloud:${id}`); await cancelRemote(id, epoch); };
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】取消整个会话', 'tree-cancel');
      const id = created.body.task.id;
      await until(() => started.size === 2, 'children running');
      const parent = opened.cp.store.mustTask(id);
      await opened.cp.stop(id, { expectedVersion: parent.version, intent: 'cancel' }, 'tree-cancel-all');
      const children = opened.cp.store.children(id);
      expect(children.every((child) => child.state === 'cancelled')).toBe(true);
      expect(opened.cp.store.mustTask(id).state).toBe('cancelled');
      expect(stopOrder.indexOf(id)).toBeGreaterThan(stopOrder.indexOf(children.find((child) => child.selected_runner === 'local')!.id));
      expect(stopOrder.indexOf(id)).toBeGreaterThan(stopOrder.findIndex((item) => item.startsWith('cloud:')));
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('blocks root recovery while a child stop is unconfirmed and waits for stopped children after recovery', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const cloud = opened.remoteClient as FakeRemoteClient;
    const original = cloud.runtime.run.bind(cloud.runtime);
    cloud.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await hold; return original(ctx); };
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】确认树停止', 'tree-unconfirmed');
      const id = created.body.task.id;
      await until(() => {
        const children = opened.cp.store.children(id);
        const backend = children.find((item) => item.child_key === 'backend');
        const tests = children.find((item) => item.child_key === 'tests');
        return backend?.state === 'done' && Boolean(tests && opened.cp.store.executions.last(tests.id)?.state === 'running');
      }, 'backend finished and cloud child running');
      cloud.stallCancel();
      const parent = opened.cp.store.mustTask(id);
      await opened.cp.stop(id, { expectedVersion: parent.version, intent: 'pause' }, 'pause-tree');
      expect(opened.cp.store.mustTask(id)).toMatchObject({ state: 'stopped', stopping: 1 });
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
      const version = opened.cp.store.mustTask(id).version;
      await expect(opened.cp.recoverSession(id, { expectedVersion: version }, 'blocked-root-recover')).rejects.toThrow('原执行尚未确认停止');
      await expect(opened.cp.resume(id, { expectedVersion: version }, 'blocked-root-resume')).rejects.toThrow('原执行尚未确认停止');
      cloud.releaseCancel(); release(); await opened.scheduler.tick(new Date());
      expect(opened.cp.store.mustTask(id).stopping).toBe(0);
      expect(opened.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
      await opened.cp.recoverSession(id, { expectedVersion: opened.cp.store.mustTask(id).version }, 'recover-root');
      await until(() => opened.cp.store.mustTask(id).state === 'running', 'root waiting for children');
      expect(opened.cp.getSession(id).task.currentNode?.type).toBe('await_children');
      const tests = opened.cp.store.children(id).find((item) => item.child_key === 'tests')!;
      expect(tests.state).toBe('stopped');
      await opened.cp.stop(tests.id, { expectedVersion: tests.version, intent: 'cancel' }, 'abandon-stopped-child');
      await until(() => opened.cp.store.mustTask(id).state === 'review', 'root integrates remaining child');
      expect(opened.cp.getSession(id).deliveries[0]).toMatchObject({ abandonedChildren: [{ childKey: 'tests' }] });
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });

  it('surfaces a lost child as needing attention on the running parent', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const opened = tempServer({ fakeCloud: true, backgroundTasks: true });
    const cloud = opened.remoteClient as FakeRemoteClient; const run = cloud.runtime.run.bind(cloud.runtime);
    cloud.runtime.run = async (ctx) => { if (ctx.nodeType === 'execute') await hold; return run(ctx); };
    try {
      const employee = await hire(opened.cp); await allowCloud(opened);
      const created = await session(opened, employee.id, '【并行】子会话失联', 'tree-lost');
      const id = created.body.task.id;
      await until(() => {
        const tests = opened.cp.store.children(id).find((item) => item.child_key === 'tests');
        const handle = tests && opened.cp.store.executions.last(tests.id);
        return handle?.state === 'running' && Boolean(handle.lease_until);
      }, 'cloud child running');
      const child = opened.cp.store.children(id).find((item) => item.child_key === 'tests')!;
      const handle = opened.cp.store.executions.last(child.id)!;
      cloud.dieSilently();
      await opened.scheduler.tick(new Date(Date.parse(handle.lease_until!) + 1000));
      expect(opened.cp.store.mustTask(child.id).state).toBe('stopped');
      expect(opened.cp.listSessions('active').tasks.find((item) => item.id === id)?.childAttention).toBe(child.public_number);
      expect(opened.cp.getSession(id).timeline.some((event) => event.type === 'children.updated' && event.summary.includes(child.public_number))).toBe(true);
      cloud.revive(); release(); await opened.scheduler.tick(new Date());
    } finally { release(); await opened.release(); removeTestDir(opened.dir); }
  });
});
