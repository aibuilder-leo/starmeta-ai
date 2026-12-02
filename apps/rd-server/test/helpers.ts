import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openServer, type OpenedServer } from '../src/boot';
import type { FakeRuntime } from '../src/runtime';

export function tempServer(opts: Parameters<typeof openServer>[1] = {}): OpenedServer & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-rd-'));
  const opened = openServer(dir, opts);
  return { ...opened, dir };
}

/** v3 验收：合成演示项目先确认“代码会检出到云端沙箱”（AC-V3-12 的真实入口由前端确认按钮触发）。 */
export function acknowledgeCloud(opened: OpenedServer): void {
  const project = opened.cp.store.mustProject('prj_demo');
  const settings = JSON.parse(project.settings_json) as Record<string, unknown>;
  opened.cp.store.updateProject(project.id, project.version, { settings: { ...settings, cloudAllowed: true, cloudFirstApproved: true } });
}

export async function hire(cp: OpenedServer['cp'], name = '阿程') {
  const created = await cp.createEmployee({
    requestId: `req_${name}`,
    name,
    templateId: 'backend-engineer',
    scopeText: '工单平台后端',
    projectId: 'prj_demo',
    environmentId: 'env_local',
  }, `emp_${name}`);
  return created.body.employee;
}

export async function toPlan(cp: OpenedServer['cp'], employeeId: string, goal = '修复 CSV 导出中文乱码') {
  const created = await cp.createTask({
    goal,
    employeeId,
    projectId: 'prj_demo',
    requestId: `req_${goal}`,
  }, `task_${goal}_${employeeId}`);
  const taskId = created.body.task.id;
  const runId = created.body.task.runId;
  const answered = await cp.answer(taskId, {
    expectedVersion: created.body.task.version,
    answers: [{ questionId: 'q_delivery', optionId: 'merge_request' }],
  }, `ans_${taskId}`);
  return { created, answered, taskId, runId };
}

export function asFake(runtime: OpenedServer['runtime']): FakeRuntime {
  return runtime as FakeRuntime;
}

/** Test-only cleanup: production configuration bundles deliberately remain read-only. */
export function removeTestDir(path: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      chmodSync(path, 0o700);
      for (const entry of readdirSync(path)) removeTestDir(join(path, entry));
    }
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}
