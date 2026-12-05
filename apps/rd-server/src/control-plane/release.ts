import {
  ErrorCodes, RdError, transitionTask, type DeployTarget, type ReleaseRecord,
} from '@starmeta-ai/contracts/rd';
import type { AttemptContext } from '../runtime';
import { GatePendingError } from '../runtime';
import type { TaskRow } from '../store';
import { releaseView, type ReleaseToolkit, type ReleaseView } from '../release';
import * as shared from './shared';
import { shortShaOf } from './overview';
import type { ControlPlaneDeps } from './deps';

/** 发布工具注入模型回合；只有发布类工作项才有句柄。 */
export function attachReleaseToolkit(deps: ControlPlaneDeps, context: AttemptContext, task: TaskRow): void {
  const toolkit = releaseToolkitFor(deps, task);
  if (toolkit) (context as AttemptContext & { release?: ReleaseToolkit }).release = toolkit;
}

export function releaseToolkitFor(deps: ControlPlaneDeps, task: TaskRow): ReleaseToolkit | undefined {
  if (task.work_kind !== 'release') return undefined;
  return {
    request: async (input) => {
      const result = await requestRelease(deps, task.id, { targetId: input.targetId, sha: input.sha });
      return {
        releaseId: result.body.release.id, state: result.body.release.state,
        pipelineId: result.body.release.pipelineId, gatePending: result.status === 202, outcomeUnknown: result.body.release.state === 'unknown',
      };
    },
    status: async (input) => {
      const view = getRelease(deps, input.releaseId).release;
      return { releaseId: view.id, state: view.state, pipelineId: view.pipelineId, observation: view.observed };
    },
    targets: () => deps.releases.targets(task.project_id).filter((target) => target.class === 'nonprod')
      .map((target) => ({ id: target.id, name: target.name, ref: target.trigger.ref })),
  };
}

/** 项目发布环境清单（只读）；Web 发布目标核对卡片据此渲染，生产目标不可发布。 */
export function listDeployTargets(deps: ControlPlaneDeps, projectId: string) {
  deps.store.mustProject(projectId);
  return {
    targets: deps.releases.targets(projectId).map((target) => ({
      id: target.id, name: target.name, class: target.class, ref: target.trigger.ref,
      watchSystemIds: target.watch.systemIds, watchMinutes: target.watch.minutes, autoApprove: target.autoApprove,
    })),
  };
}

/** 整体替换发布环境清单（S4）；`expectedVersion` 是项目版本，避免覆盖别人的清单。 */
export async function replaceDeployTargets(deps: ControlPlaneDeps, projectId: string, body: { expectedVersion: number; targets: DeployTarget[] }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'replace_deploy_targets', projectId, ...body }, async () => {
    const project = deps.store.mustProject(projectId);
    if (project.version !== body.expectedVersion) {
      throw new RdError(ErrorCodes.version_conflict, '项目配置已变化，请刷新后重试', { currentVersion: project.version });
    }
    const names = body.targets.map((target) => target.name);
    if (new Set(names).size !== names.length) throw new RdError(ErrorCodes.validation, '发布环境名称不能重复');
    deps.store.v3.replaceDeployTargets(projectId, body.targets.map((target) => ({
      id: target.id, name: target.name, class: target.class, trigger: target.trigger, watch: target.watch, autoApprove: target.autoApprove,
    })));
    deps.store.audit('project.deploy_targets', '更新发布环境清单', { employeeId: null });
    return { status: 200, body: listDeployTargets(deps, projectId) };
  });
}

/** 发布记录视图：目标是清单里的条目；清单被删时按存储值展示，不伪造清单内。 */
export function getRelease(deps: ControlPlaneDeps, releaseId: string): { release: ReleaseView } {
  const row = deps.store.v3.mustRelease(releaseId);
  return { release: releaseView(row, deps.store.v3.getDeployTarget(row.target_id) ?? null) };
}

/**
 * 请求发布（技术方案 7.4）：
 * 1. 清单外 / 生产 / 未验证提交 / 不可达提交一律拒绝，流水线触发次数为 0；
 * 2. `autoApprove=false` 时开 `nonprod_release` 闸门（卡片字段全部由平台生成），未批准不触发；
 * 3. 写发布记录后触发；结果不明进入 `waiting/publish`，先只读回读，不重复触发。
 */
export async function requestRelease(deps: ControlPlaneDeps, ref: string, body: { targetId: string; sha: string; expectedVersion?: number }): Promise<{
  status: number; body: { release: ReleaseView };
}> {
  if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能发布');
  const task = deps.store.mustTaskByRef(ref);
  if (body.expectedVersion !== undefined) shared.assertVersion(task, body.expectedVersion);
  const employee = deps.store.mustEmployee(task.employee_id);
  if (employee.state !== 'ready') throw new RdError(ErrorCodes.unauthorized_action, '员工不在线，不能发布', { state: employee.state });
  const authorization = await deps.releases.authorize({ task, targetId: body.targetId, sha: body.sha });
  const existing = authorization.existing;
  // 同一 (taskId, targetId, sha) 已有记录：只回读，不再触发（幂等键就是发布粒度）。
  if (existing) {
    if (existing.state === 'conflict') throw new RdError(ErrorCodes.conflict, '发布记录已标记冲突，不能再次触发', { releaseId: existing.id });
    if (existing.state !== 'not_triggered' && existing.state !== 'failed') {
      return { status: 200, body: getRelease(deps, existing.id) };
    }
  }
  const openRun = deps.store.listRuns(task.id).find((item) => item.ended_at === null) ?? deps.store.openRun(task.id);
  if (!authorization.target.autoApprove) {
    // 未设免确认：开闸门。批准前不会有发布记录，也不会有任何流水线调用。
    // 闸门打开后工作项进入 waiting/gate；无论调用方是模型工具还是接口，状态都一致。
    try {
      deps.lifecycle.gate(task, openRun.id)({ action: { kind: 'release', targetId: authorization.target.id, sha: body.sha }, ruleIds: ['nonprod_release'] });
    } catch (error) {
      if (!(error instanceof GatePendingError)) throw error;
      const current = deps.store.mustTask(task.id);
      if (!['waiting', 'stopped', 'failed'].includes(current.state)) {
        const next = transitionTask(current.state, current.wait_reason, 'gate_open', current.autonomy_policy);
        deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason });
      }
      deps.store.patchNode(deps.store.nodeByType(task.id, 'execute').id, { status: 'waiting', ended_at: null });
      deps.store.patchRun(openRun.id, { status: 'waiting', ended_at: null });
      deps.store.event({ taskId: task.id, runId: openRun.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
      throw error;
    }
  }
  const record = deps.releases.createRecord({ task, target: authorization.target, sha: body.sha, opKey: authorization.opKey });
  deps.store.event({ taskId: task.id, runId: openRun.id, type: 'release.requested',
    payload: { summary: `请求发布到 ${authorization.target.name}`, releaseId: record.id, targetId: authorization.target.id, sha: shortShaOf(body.sha) } });
  const triggered = await deps.releases.triggerRecord({
    task, target: authorization.target, release: record, account: shared.reviewAccount(task),
  });
  if (triggered.unknown) {
    enterReleaseWait(deps, task.id, record.id, openRun.id);
    return { status: 202, body: getRelease(deps, record.id) };
  }
  deps.store.event({ taskId: task.id, runId: openRun.id, type: 'release.triggered',
    payload: { summary: `已触发发布到 ${authorization.target.name}`, releaseId: record.id, pipelineId: triggered.pipelineId } });
  deps.store.audit('release.triggered', '触发非生产发布', { taskId: task.id });
  return { status: 201, body: getRelease(deps, record.id) };
}

/** 触发结果不明：进入 `waiting/publish`，先只读回读；不重试触发。 */
function enterReleaseWait(deps: ControlPlaneDeps, taskId: string, releaseId: string, runId: string): void {
  const task = deps.store.mustTask(taskId);
  const next = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
  deps.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason });
  deps.store.patchRun(runId, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(taskId);
  deps.store.openHuman(taskId, 'publish', { title: '发布结果待核对', releaseId, operation: 'release' });
  deps.store.event({ taskId, runId, type: 'release.unknown', payload: { summary: '发布结果尚未确认，先核对远端状态', releaseId } });
  deps.store.event({ taskId, runId, type: 'request.opened', payload: { type: 'publish', summary: '发布结果待核对' } });
}

/**
 * 只读核对：`in_progress` / `succeeded` 视为已触发，不重复触发；`conflict` 失败；
 * `not_triggered` 才允许重新请求。
 */
export async function reconcileRelease(deps: ControlPlaneDeps, releaseId: string, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'reconcile_release', releaseId }, async () => {
    const release = deps.store.v3.mustRelease(releaseId);
    const task = deps.store.mustTask(release.task_id);
    const { result, observation, release: updated } = await deps.releases.reconcile({ task, release });
    const runId = deps.store.listRuns(task.id).find((item) => item.ended_at === null)?.id ?? task.id;
    deps.store.event({ taskId: task.id, runId, type: 'release.reconciled',
      payload: { summary: `发布核对结果：${result}`, releaseId, result } });
    if (result === 'conflict' && !['failed', 'done', 'cancelled'].includes(task.state)) {
      const next = transitionTask(task.state, task.wait_reason, 'publish_conflict', task.autonomy_policy);
      deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason });
      deps.store.event({ taskId: task.id, runId, type: 'release.conflict',
        payload: { summary: '流水线运行的提交与批准的提交不一致', releaseId, observationSha: shortShaOf(observation.sha ?? '') } });
    }
    return { status: 200, body: { release: releaseView(updated, deps.store.v3.getDeployTarget(release.target_id) ?? null), result } };
  });
}

/**
 * 回看（技术方案 7.4 第 5 条）：至少一条成功的观察才算正常；否则记录只能是
 * `anomaly` 并转“等你处理”。回看不改变已发布的提交，也不调用回滚。
 */
export async function watchRelease(deps: ControlPlaneDeps, releaseId: string, body: { observationIds: string[]; note?: string }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'watch_release', releaseId, ...body }, async () => {
    const release = deps.store.v3.mustRelease(releaseId);
    const task = deps.store.mustTask(release.task_id);
    const { release: updated, outcome, missingSystemIds } = deps.releases.watch({
      task, release, observationIds: body.observationIds, ...(body.note === undefined ? {} : { note: body.note }),
    });
    const runId = deps.store.listRuns(task.id).find((item) => item.ended_at === null)?.id ?? task.id;
    if (outcome === 'ok') {
      deps.store.event({ taskId: task.id, runId, type: 'release.watched',
        payload: { summary: '发布后回看正常', releaseId, observationIds: body.observationIds.length } });
    } else {
      deps.store.openHuman(task.id, 'publish', { title: '发布后回看没有成功的观察', releaseId, missingSystemIds });
      deps.store.event({ taskId: task.id, runId, type: 'release.anomaly',
        payload: { summary: '没有一条成功的回看观察，发布记录记为异常', releaseId, missingSystemIds } });
    }
    return { status: 200, body: { release: releaseView(updated, deps.store.v3.getDeployTarget(release.target_id) ?? null), outcome, missingSystemIds } };
  });
}

/** 发布记录提交（`starmate_finish(release_record)`）：平台核对目标、提交与回看观察后才落记录。 */
export function finishRelease(deps: ControlPlaneDeps, task: TaskRow, record: ReleaseRecord, runId: string, nodeId: string): void {
  if (task.work_kind !== 'release') throw new RdError(ErrorCodes.unauthorized_action, '只有发布类工作项可以提交发布记录');
  const accepted = deps.releases.acceptRecord({ task, record });
  deps.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'release_record', path: '', sha256: '',
    baseSha: task.base_sha!, data: accepted.record });
  deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
  deps.store.event({ taskId: task.id, runId, type: 'release.recorded',
    payload: { summary: accepted.record.outcome === 'ok' ? '发布记录已提交' : '发布记录记为异常，等你处理', releaseId: accepted.release.id } });
  if (accepted.record.outcome === 'ok') {
    const done = transitionTask('review', 'review', 'mark_done', task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
    deps.store.releaseSlot(task.id);
    deps.store.event({ taskId: task.id, runId, type: 'task.updated', payload: { summary: '发布工作项已完成' } });
    return;
  }
  // 回看没有成功的观察：记录只能是异常并转“等你处理”，不能写成正常完成。
  const waiting = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
  deps.store.systemPatch(task.id, { state: waiting.state, wait_reason: waiting.waitReason });
  deps.store.releaseSlot(task.id);
  deps.store.openHuman(task.id, 'publish', { title: '发布后回看没有成功的观察', releaseId: accepted.release.id });
  deps.store.event({ taskId: task.id, runId, type: 'request.opened', payload: { type: 'publish', summary: '发布后回看没有成功的观察' } });
}
