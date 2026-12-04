import { git } from '../git';
import type { AgentCapability } from '@starmeta-ai/contracts/rd';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { ProjectRow, TaskRow } from '../store';
import { p1RunAuthority } from '../p1/run-authority';
import * as shared from './shared';
import type { ControlPlaneDeps } from './deps';

export function assertP1StartEnvironment(deps: ControlPlaneDeps, project: ProjectRow): void {
  if ((JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
    throw new RdError(ErrorCodes.conflict, '项目未确认代码会检出到云端沙箱', { reason: 'cloud_upload_not_confirmed' });
  }
  if (!deps.sandboxProvider?.health().available) throw new RdError(ErrorCodes.not_ready, '工作沙箱不可用');
  if (!deps.sandboxProvider.health('verify').available) throw new RdError(ErrorCodes.not_ready, '当前沙箱提供方尚不支持独立候选验证');
  assertP1Repository(deps, project);
}

export function assertP1Repository(deps: ControlPlaneDeps, project: ProjectRow): void {
  const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
  if (deps.publisher.mode === 'fake') {
    if (settings.codeHostKind === 'github' || settings.codeHostKind === 'gitlab' || settings.remoteProjectRef) {
      throw new RdError(ErrorCodes.not_ready, '项目已登记远端仓库，请配置对应的代码发布连接');
    }
    return;
  }
  const origin = git(project.repo_path, ['remote', 'get-url', 'origin'], deps.workspace.dataDir);
  if (deps.runtime.id !== 'dsh' || !deps.sandboxProvider || deps.sandboxProvider.id === 'fake' ||
    settings.codeHostKind !== deps.publisher.mode || !project.gitlab_id || project.gitlab_id !== settings.remoteProjectRef ||
    origin.status !== 0 || !deps.publisher.matchesRepository?.(project.gitlab_id, origin.stdout.trim())) {
    throw new RdError(ErrorCodes.unauthorized_action, '项目仓库、真实运行环境与发布连接尚未匹配');
  }
}

export function fenceTreeRoot(deps: ControlPlaneDeps, rootId: string): void {
  const root = deps.store.mustTask(rootId);
  if (!deps.store.children(rootId).length || root.stopping || !['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(root.state)) return;
  deps.store.bumpEpoch(rootId);
  deps.controllers.get(rootId)?.abort();
  deps.store.systemPatch(rootId, { stopping: 1 });
}

export function assertCurrentTaskAuthorization(deps: ControlPlaneDeps, task: TaskRow): void {
  if (task.trigger_id && deps.store.automation.getTrigger(task.trigger_id)?.state === 'disabled') {
    throw new RdError(ErrorCodes.not_ready, '来源规则已停用，自动授权已撤回');
  }
  const current = shared.environment(deps);
  const required: AgentCapability[] = task.task_kind === 'review'
    ? (task.work_kind === 'analysis' ? ['read_code', 'submit_report', 'observe_systems'] : ['read_code', 'submit_report'])
    : ['read_code', 'edit_code', 'run_tests'];
  if (!required.every((capability) => current.capabilities.includes(capability)) || (task.task_kind === 'coding' && current.dependencyPolicy !== 'approved_commands')) throw new RdError(ErrorCodes.not_ready, '当前环境授权已收紧，任务不能继续');
}

export function assertEpoch(deps: ControlPlaneDeps, taskId: string, epoch: number): void {
  const task = deps.store.mustTask(taskId);
  if (deps.state.p1Active && task.parent_task_id) {
    const parent = deps.store.mustTask(task.parent_task_id);
    if (parent.stopping || !['understanding', 'running', 'verifying'].includes(parent.state)) {
      throw new RdError(ErrorCodes.fenced, '父任务已暂停或结束');
    }
    p1RunAuthority(deps.store.database, task.id, deps.store.openRun(task.id).id);
  }
  assertCurrentTaskAuthorization(deps, task);
  if (task.lease_epoch !== epoch || shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready' || deps.controllers.get(taskId)?.signal.aborted) throw new RdError(ErrorCodes.fenced, '租约已失效', { epoch: task.lease_epoch });
}
