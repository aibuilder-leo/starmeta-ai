import type { AgentCapability } from '@starmeta-ai/contracts/rd';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { TaskRow } from '../store';
import { p1RunAuthority } from '../p1/run-authority';
import * as shared from './shared';
import type { ControlPlaneDeps } from './deps';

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
