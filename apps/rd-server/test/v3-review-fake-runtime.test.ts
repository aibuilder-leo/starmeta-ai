import { afterEach, describe, expect, it } from 'vitest';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

/**
 * 默认模拟运行时（FakeRuntime）+ 本地演示仓库预置的示例 MR !1：评审工作项必须能从 HTTP 入口走到成果。
 * 2026-11-12 复核发现：此路径在理解阶段以 validation 失败，且既有评审测试使用自定义运行时没有覆盖到。
 */
describe('v3 评审：默认模拟运行时端到端', () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) removeTestDir(dir); });

  it('派活带 MR !1 的评审工作项走到报告', async () => {
    const opened = tempServer({ presetEmployee: true });
    dirs.push(opened.dir);
    await opened.ready;
    acknowledgeCloud(opened);
    const response = await opened.app.inject({ method: 'POST', url: '/api/sessions',
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'rv-1' },
      payload: { requestId: 'rv-1', goal: '评审一下 MR !1', workKind: 'review', mergeRequestIid: 1 } });
    expect(response.statusCode, response.body).toBeLessThan(400);
    const id = (response.json() as { task: { id: string } }).task.id;
    let view = opened.cp.getSession(id) as { task: { state: string; failure?: unknown }; timeline: Array<{ type: string; summary: string }> };
    for (let i = 0; i < 50 && !['review', 'done', 'failed'].includes(view.task.state); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      view = opened.cp.getSession(id) as typeof view;
    }
    expect(view.task.state, JSON.stringify(view.timeline.slice(-3))).not.toBe('failed');
    await opened.release();
  });
});

describe('v3 工作项类型改正：不涉及评审', () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) removeTestDir(dir); });

  it('开发改为评审被拒绝，提示新建评审工作项', async () => {
    const opened = tempServer({ presetEmployee: true });
    dirs.push(opened.dir);
    await opened.ready;
    acknowledgeCloud(opened);
    const created = await opened.app.inject({ method: 'POST', url: '/api/sessions',
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'ck-1' },
      payload: { requestId: 'ck-1', goal: '修复导出缺少表头', workKind: 'code' } });
    expect(created.statusCode, created.body).toBeLessThan(400);
    const task = (created.json() as { task: { id: string; version: number } }).task;
    const changed = await opened.app.inject({ method: 'POST', url: `/api/sessions/${task.id}/work-kind`,
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'ck-2' },
      payload: { expectedVersion: opened.cp.store.mustTask(task.id).version, workKind: 'review', mergeRequestIid: 1 } });
    expect(changed.statusCode).toBe(409);
    expect(changed.body).toContain('请新建一个评审工作项');
    await opened.release();
  });
});
