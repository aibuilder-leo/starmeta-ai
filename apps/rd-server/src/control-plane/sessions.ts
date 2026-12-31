import { isIndependentWorkspace } from '../repositories/independent-workspace';
import { freezeLaneInputs } from './lane-inputs';
import {
  bindP1Child, bindP1ChildRetry, childReady, p1ChildBinding, rebindP1ChildParent,
} from '../p1/child-execution';
import type { CallerContext, EnvironmentDefinition, AgentCapability } from '@starmeta-ai/contracts/rd';
import { requestedMainBranch, WorkTarget } from '@starmeta-ai/contracts/rd';
import type { P1TaskActions } from '../p1/task-actions';
import type { WorkRequest } from '../p1/start-requests';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadEmployeeConfiguration } from '../agent-config';
import { ReviewReportError } from '../review-report';
import { acceptanceMappingProblem } from '../acceptance-mapping';
import { gitOk } from '../git';
import type { FrozenMemory, FrozenSkill } from '../knowledge-store';
import {
  ErrorCodes, requestsScopeChange, AnswersBody, type ExecutionCommand, AuthorizationSnapshot, degradeSnapshotReadOnly,
  chooseRunner, validateChildSessions, aggregateChildren, pathWithin, inferTaskKind, taskKindOf,
  parseMention, resolveAssignee, snapshotCapabilities, canStartReplacementExecution, budgetExceeded,
  deletionGateRules, deletionStats, nextBudgetLimit, sha256, RdError, SINGLE_NODE_TYPES,
  inheritBudget, planHash, requestHash, runOpenFor, transitionTask,
  transitionTrigger, type TaskKind, type ProjectCommand, type AcceptanceCheck, type RuntimeBinding,
  type ReviewReport, type DeliveryKind, type CreateSessionBody, type GateRuleId,
  type SetSessionRunnerBody, type ChildSessionRequest, AnalysisReport,
} from '@starmeta-ai/contracts/rd';
import type { PublishResult } from '../publisher';
import type { AttemptContext, ContextCompaction, ModelUsageSummary, PlanDraft, Question, ReviewRuntime, ToolActivity } from '../runtime';
import {
  bindReviewRepository, codeHostProjectRef, reviewSessionRequest, type ReviewProjectSnapshot,
} from '../review-target';
import { FakeRuntime, GatePendingError, RuntimeFailure } from '../runtime';
import {
  CONFIRM_ASSUMPTIONS_QUESTION, answerSummary, platformQuestion, untrustedQuestion,
  validateQuestionAnswers, type StoredQuestion,
} from '../platform-questions';
import type { PlanRow, ProjectRow, RunRow, TaskRow } from '../store';
import { checkDesktop, desktopFeedback, desktopReceipt, interruptedDesktop, reproduce } from './desktop';
import { hasDesktopMap } from '../desktop/pilot';
import { verifyCandidate, type VerifyResult } from '../verify';
import {
  describeSandboxVerifyRunner, describeSelectedRunner,
} from '../command-runners';
import { currentGatePolicy, openCandidateGates, openPlatformGate } from '../gates';
import { deletionEntriesFromCommit } from '../deletion';
import { RemoteOutcomeUnknown } from '../runners/remote';
import { FakeRemoteClient } from '../runners/fake-remote';
import { SANDBOX_LIMITS } from '../providers/sandbox';
import { bindCardTeam, CardSource, groupRequirementOf, groupTeamOf, isDiffOnlyCard, isOnboardingCard } from '../chat/task-start';
import { acceptedDesignInput } from './design-stage';
import { resolveDeliveryBaseline } from './delivery-baseline';
import { AnalysisReportFailure, ObservationFailure } from '../observations';
import { localWorkspaceBackend } from '../runtime-files';
import { buildRepoMap } from '../repo-map';
import { issueLocations } from '../intake/locations';
import { assertIntakeTask, recoveredTaskId } from '../intake/claims';
import { deployTargetOf } from '../release';
import { bundleDigest, exportBundle, importCandidate } from '../runners/bundle';
import { p1RunAuthority } from '../p1/run-authority';
import { recordFailureRetrospectiveEvent } from '../p1/failure-retrospective';
import { p1ActionReadyToResume } from '../p1/task-action-binding';
import * as team from './team';
import * as parallel from './parallel';
import { freezePosition, taskPosition, assertPositionPaths, checkPositionCandidate } from './positions';
import * as sandboxes from './sandboxes';
import * as overview from './overview';
import * as systems from './systems';
import * as memory from './memory';
import * as sessionView from './session-view';
import * as gates from './gates';
import * as release from './release';
import * as deliveries from './deliveries';
import { crossCheck } from './candidate-review';
import * as shared from './shared';
import { canReadEmployeeProject, employeeProjectPermission, ensureEmployeeProjectPermissions } from '../p1/employee-project-permissions';
import { prepareTaskSkills } from './private-skills';
import { assertCurrentPrivateSkills } from './private-skill-sources';
import * as authority from './authority';
import { checkRetryBudget, newWorkBudget } from '../work-budget';
import { capacityReason, hasRoom, projectSandboxLimit, verifyInProject } from './sandbox-budget';
import type { ControlPlaneDeps } from './deps';
import { errorSummary, log } from '../log';


export async function dispatch(deps: ControlPlaneDeps, taskId: string, epoch: number): Promise<void> {
  const task = deps.store.mustTask(taskId);
  if (task.lease_epoch !== epoch) return;
  if (deps.state.p1Active && task.parent_task_id) {
    const run = deps.store.openRun(task.id);
    if (!p1ChildBinding(deps.store.database, task.id, run.id)) {
      throw new RdError(ErrorCodes.fenced, '子任务缺少与原计划匹配的企业执行记录');
    }
    p1RunAuthority(deps.store.database, task.id, run.id);
    if (task.state === 'queued' || task.state === 'understanding') {
      const reason = childReady(deps.store.database, task, run.id, deps.workspace, shared.projectSnapshot(deps, task).repo_path);
      if (reason) {
        if (task.queue_reason !== reason) {
          deps.store.systemPatch(task.id, { queue_reason: reason });
          deps.store.event({ taskId, runId: run.id, type: 'session.queued', payload: { reason, summary: reason } });
          deps.store.event({ taskId: task.parent_task_id, runId: null, type: 'children.updated', payload: { childId: task.id, summary: reason } });
        }
        return;
      }
    }
  }
  if (task.autonomy_policy === 'v2_publish' && task.state === 'queued') {
    if (deps.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) return;
    if (shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready') return;
    if (task.parent_task_id) {
      const root = deps.store.mustTask(task.root_task_id ?? task.parent_task_id);
      if (root.stopping || ['stopped', 'failed', 'cancelled', 'done'].includes(root.state)) return;
      const dependencyKeysJson = (JSON.parse(task.source_ref_json) as { dependsOn?: string }).dependsOn;
      const required = dependencyKeysJson ? JSON.parse(dependencyKeysJson) as string[] : [];
      const siblings = deps.store.children(task.parent_task_id);
      if (required.some((key) => !siblings.some((sibling) => sibling.child_key === key && sibling.state === 'done'))) {
        if (task.queue_reason !== '等待依赖子会话') {
          deps.store.systemPatch(task.id, { queue_reason: '等待依赖子会话' });
          deps.store.event({ taskId, runId: deps.store.openRun(taskId).id, type: 'session.queued', payload: { reason: '等待依赖子会话', summary: '排队中：等待依赖子会话' } });
        }
        return;
      }
    }
    const project = deps.store.mustProject(task.project_id);
    const settings = JSON.parse(project.settings_json) as { cloudAllowed?: boolean; cloudFirstApproved?: boolean };
    const activeLocal = [...deps.drives.keys()].filter((id) => {
      const active = deps.store.getTask(id);
      return active?.autonomy_policy === 'v2_publish' && active.selected_runner === 'local';
    }).length;
    const local = deps.localRunner.health();
    const cloud = deps.remoteRunner.health();
    const activeCloud = [...deps.drives.keys()].filter((id) => {
      const active = deps.store.getTask(id);
      return active?.autonomy_policy === 'v2_publish' && active.selected_runner === 'cloud';
    }).length;
    const remoteInFlight = deps.store.executions.countRunning(deps.remoteRunner.id);
    const choice = chooseRunner({ pref: task.runner_pref as 'auto' | 'local' | 'cloud',
      projectCloudAllowed: settings.cloudAllowed === true, cloudFirstApproved: settings.cloudFirstApproved === true,
      preferCloud: Boolean(task.parent_task_id && task.runner_pref === 'auto' &&
        deps.store.children(task.parent_task_id).some((child) => child.id !== task.id && child.selected_runner === 'local')),
      local: { ...local, freeSlots: Math.min(local.freeSlots, Math.max(0, deps.localRunner.capacity - activeLocal)) },
      cloud: { ...cloud, freeSlots: Math.min(cloud.freeSlots, Math.max(0, cloud.freeSlots + remoteInFlight - activeCloud)) } });
    let reason: string | null = null;
    if (choice.kind === 'queue') reason = choice.reason === 'no_capacity' ? '运行器容量已满' : '运行器不可用';
    if (choice.kind === 'gate') reason = '等待首次上传确认';
    if (choice.kind === 'reject') reason = '该项目不允许云端运行';
    if (sandboxes.sandboxBackendOf(task) === 'sandbox' && !hasRoom(deps, task.project_id, task.id)) reason = capacityReason;
    if (!reason && task.task_kind !== 'review') {
      const holder = project.write_lock_holder_task_id;
      if (holder && holder !== (task.root_task_id ?? task.id)) reason = '项目写锁被占用';
    }
    if (reason || choice.kind !== 'run') {
      const message = reason ?? '运行器不可用';
      if (task.queue_reason !== message) {
        deps.store.systemPatch(task.id, { queue_reason: message });
        deps.store.event({ taskId, runId: deps.store.openRun(taskId).id, type: 'session.queued', payload: { reason: message, summary: `排队中：${message}` } });
      }
      return;
    }
    if (task.task_kind !== 'review' && !deps.store.acquireWriteLock(task.id, 'queued')) return;
    const event = task.resume_node === 'verify' ? 'dispatch_verify' : task.resume_node && task.resume_node !== 'understand' ? 'dispatch_execute' : 'dispatch';
    const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, queue_reason: null, selected_runner: choice.runner, resume_node: null });
    deps.store.event({ taskId, runId: deps.store.openRun(taskId).id, type: 'session.dispatched',
      payload: { runner: choice.runner, summary: choice.runner === 'cloud' ? '已派往模拟云端' : '已派往本地' } });
  }
  const previous = deps.drives.get(taskId);
  const work = (previous ?? Promise.resolve()).then(() => deps.lifecycle.drive(taskId, epoch));
  deps.drives.set(taskId, work);
  void work.finally(() => {
    if (deps.drives.get(taskId) === work) deps.drives.delete(taskId);
    if (deps.inBackground() && !deps.state.shuttingDown) void dispatchQueued(deps);
  });
  if (!deps.inBackground()) await work;
}

export async function dispatchQueued(deps: ControlPlaneDeps): Promise<void> {
  // Company dispatch has its own authorization and durable operation queue, including recovery.
  if (deps.state.p1Active) return;
  const queued = deps.store.tasksIn(['queued']).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.public_number.localeCompare(b.public_number));
  for (const task of queued) await dispatch(deps, task.id, task.lease_epoch);
}

export async function interrupt(deps: ControlPlaneDeps, taskId: string, runId?: string) {
  deps.controllers.get(taskId)?.abort();
  const epoch = deps.store.mustTask(taskId).lease_epoch;
  for (let handle of deps.store.executions.forSession(taskId).filter((item) =>
    item.runner_kind === 'cloud' && (!runId || (item.run_id === runId && item.runner_id === deps.remoteRunner.id)) && !canStartReplacementExecution(item.state))) {
    if (!handle.remote_ref || handle.state === 'submitting') continue;
    if (handle.state === 'accepted' || handle.state === 'running' || handle.state === 'reconciling') {
      handle = deps.store.executions.transition(handle.id, 'cancel');
    } else if (handle.state === 'stop_unconfirmed') {
      handle = deps.store.executions.transition(handle.id, 'lost');
      handle = deps.store.executions.transition(handle.id, 'cancel');
    }
    if (handle.state !== 'cancel_requested') continue;
    try {
      try {
        await deps.remoteRunner.client.cancel(handle.remote_ref!, runId ? Math.max(epoch, handle.epoch + 1) : epoch);
      } catch (error) {
        // A lost stop acknowledgement may still leave the old execution observably terminal.
        if (!runId) throw error;
      }
      const settled = await deps.remoteRunner.client.reconcile(handle.remote_ref!);
      if (settled.state === 'stopped_confirmed') deps.store.executions.transition(handle.id, 'confirm_stop');
      else if (settled.state === 'succeeded' || settled.state === 'failed') {
        deps.store.executions.transition(handle.id, 'lost');
        deps.store.executions.transition(handle.id, settled.state === 'succeeded' ? 'reconciled_succeeded' : 'reconciled_failed', { result: settled.result });
      } else deps.store.executions.transition(handle.id, 'stop_timeout');
    } catch {
      if (deps.store.executions.must(handle.id).state === 'cancel_requested') deps.store.executions.transition(handle.id, 'stop_timeout');
    }
  }
  await deps.runtime.stop?.(taskId);
}

/** Called once under the data-directory lock, before any new attempt is dispatched. */
export function stageP1Restart(deps: ControlPlaneDeps): void {
  const db = deps.store.database;
  for (const task of deps.store.tasksIn(['understanding', 'running', 'verifying'])) {
    const run = shared.boundP1Run(deps, task);
    if (!run) continue;
    if (team.p1TeamContinuation(deps, task) || p1ActionReadyToResume(db, task.id, run.id)) continue;
    if (!db.get('SELECT 1 FROM attempts WHERE run_id=?', run.id)) continue;
    const gateResume = db.get(`SELECT 1 FROM run_events e WHERE e.task_id=? AND e.run_id=? AND e.type='p1.gate.resume'
        AND json_extract(e.payload_json,'$.epoch')=? AND json_extract(e.payload_json,'$.version')=?
        AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.run_id=e.run_id AND a.rowid>json_extract(e.payload_json,'$.lastAttempt'))`,
    task.id, run.id, task.lease_epoch, task.version);
    if (gateResume) continue;
    deps.store.atomic(() => stageP1RestartTask(deps, task, run.id));
  }
}

/**
 * Preserve an in-flight writable task when this process is shutting down.
 *
 * A rolling deployment aborts the drive controller before the process exits. If
 * the abort falls through to the normal runtime-failure path, the task is
 * incorrectly recorded as an execution timeout. Staging the same restart state
 * used during the next boot keeps the run recoverable and lets the scheduler
 * reconcile the sandbox instead of losing the task.
 */
function stageP1RestartTask(deps: ControlPlaneDeps, task: TaskRow, runId: string): void {
  const db = deps.store.database;
  deps.store.markLostAttempts(runId);
  deps.store.executions.settleLocalAfterRestart(runId);
  const evidence = deps.store.latestEvidence(task.id);
  if (task.state === 'verifying' && evidence?.passed && evidence.delivery_version === (task.delivery_version || 1) &&
    db.get("SELECT 1 FROM run_events WHERE run_id=? AND type='verify.finished' AND json_extract(payload_json,'$.evidenceId')=?", runId, evidence.id)) {
    const key = `push:${task.branch}:${evidence.commit_sha}`;
    const op = deps.store.getOp(key);
    if (op && ['pending', 'unknown', 'done'].includes(op.state)) {
      // A done remote write can precede the local delivery transaction. Re-read it, never replay the model.
      deps.store.updateOp(key, 'unknown', { operation: 'interrupted' });
      deliveries.enterPublishWait(deps, task.id, 'interrupted');
      return;
    }
  }
  deps.store.stopAttempts(task.id, 'server_restart', runId);
  deps.store.patchRun(runId, { status: 'waiting' });
  deps.store.systemPatch(task.id, { state: 'waiting', wait_reason: 'resource', stopping: 1 });
  deps.store.event({ taskId: task.id, runId, type: 'p1.restart.interrupted', payload: { epoch: task.lease_epoch } });
  deps.store.openHuman(task.id, 'resource', { title: '服务重启，执行已暂停', message: '部署或服务重启中断了当前执行，服务恢复后会继续核对并提供恢复入口。' });
}

export async function recoverP1InterruptedWork(deps: ControlPlaneDeps): Promise<void> {
  const failures: unknown[] = [];
  for (const task of deps.store.tasksIn(['waiting', 'running'])) {
    try { await recoverP1Task(deps, task); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

async function recoverP1Task(deps: ControlPlaneDeps, task: TaskRow): Promise<void> {
  const db = deps.store.database;
  const run = shared.boundP1Run(deps, task);
  if (!run || deps.drives.has(task.id)) return;
  if (team.p1TeamContinuation(deps, task)) {
    const children = deps.store.children(task.id);
    if (aggregateChildren(children.map(child => ({ state: child.state, waitReason: child.wait_reason }))).settled) {
      p1RunAuthority(db, task.id, run.id);
      await dispatch(deps, task.id, task.lease_epoch);
    }
    return;
  }
  if (task.state !== 'waiting' || task.wait_reason !== 'resource') return;
  const interruption = db.get<{ type: string }>(`SELECT type FROM run_events WHERE run_id=?
      AND type IN ('p1.restart.interrupted','p1.action.revoked') AND json_extract(payload_json,'$.epoch')=? ORDER BY id DESC LIMIT 1`, run.id, task.lease_epoch);
  if (!interruption) return;
  // Resolve ambiguous submission by its existing operation id before asking the matching runner to stop.
  for (const handle of deps.store.executions.forSession(task.id)) {
    if (handle.run_id !== run.id || handle.runner_kind !== 'cloud' || handle.runner_id !== deps.remoteRunner.id || handle.state !== 'submitting') continue;
    const known = await deps.remoteRunner.client.lookupSubmission(handle.submission_id);
    if (known) deps.store.executions.transition(handle.id, 'accept', { remoteRef: known.executionId });
    // The simulator registers synchronously in this data directory; no previous process can submit after boot.
    else if (deps.remoteRunner.client instanceof FakeRemoteClient) deps.store.executions.transition(handle.id, 'reject');
  }
  if (deps.store.executions.forSession(task.id).some(handle =>
    handle.run_id === run.id && handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
    await interrupt(deps, task.id, run.id);
  }
  const provider = deps.sandboxProvider;
  if (!provider) return;
  // A crash can fall between Pod creation and recording its handle. Use the provider's task labels as well.
  const podProvider = provider.verificationProvider ?? provider;
  if (podProvider.listSandboxPods) {
    const pods = (await podProvider.listSandboxPods()).filter(pod => pod.taskId === task.id);
    if (pods.length) {
      for (const pod of pods) await podProvider.release(pod.sandboxId);
      return;
    }
  } else if (provider.id !== 'fake') return;
  for (const box of deps.store.v3.sandboxesForTask(task.id)) {
    if (box.state === 'released' || box.state === 'failed') continue;
    await sandboxes.releaseSandboxWithProvider(deps, provider, box);
  }
  if (deps.store.v3.sandboxesForTask(task.id).some(box => box.state !== 'released' && box.state !== 'failed') ||
    deps.store.executions.forSession(task.id).some(handle => !canStartReplacementExecution(handle.state))) return;
  const current = deps.store.mustTask(task.id);
  if (current.state !== 'waiting' || current.wait_reason !== 'resource' || current.lease_epoch !== task.lease_epoch ||
    shared.boundP1Run(deps, current)?.id !== run.id) return;
  deps.store.atomic(() => {
    deps.store.resolveHuman(task.id, 'resource');
    const revoked = interruption.type === 'p1.action.revoked';
    const reason = revoked ? 'authorization_revoked' : 'server_restart';
    deps.store.stopAttempts(task.id, reason, run.id);
    deps.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: reason });
    deps.store.systemPatch(task.id, { state: 'failed', wait_reason: null, stopping: 0,
      failure_json: JSON.stringify({ code: revoked ? reason : 'execution_failed',
        message: revoked ? '任务操作授权已变化。已回收旧执行，现任负责人可重新发起重试。' : '服务重启中断执行，旧运行已停止，可重试。',
        recoveryAction: 'retry', retryable: true, checkpoint: task.checkpoint }) });
    deps.store.releaseSlot(task.id);
    deps.store.event({ taskId: task.id, runId: run.id, type: revoked ? 'task.failed' : 'attempt.lost',
      payload: { reason, summary: '已核对中断执行并释放资源' } });
  });
  onSessionSettled(deps, task.id);
}

export async function reconcileExecutions(deps: ControlPlaneDeps, now: Date): Promise<void> {
  if (deps.state.reconciling) return deps.state.reconciling;
  deps.state.reconciling = reconcileRemoteExecutions(deps, now);
  try { await deps.state.reconciling; } finally { deps.state.reconciling = undefined; }
}

async function reconcileRemoteExecutions(deps: ControlPlaneDeps, now: Date): Promise<void> {
  for (let handle of deps.store.executions.unsettled().filter((item) => item.runner_kind === 'cloud')) {
    let task = deps.store.mustTask(handle.session_id);
    if (handle.state === 'submitting') {
      if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
        const deadline = deps.store.executions.request(handle.id).spec.deadlineAt;
        if (now.getTime() >= Date.parse(deadline)) {
          markRunnerLost(deps, task);
          task = deps.store.mustTask(task.id);
        } else {
          if (!deps.drives.has(task.id)) await dispatch(deps, task.id, task.lease_epoch);
          continue;
        }
      }
      try {
        const known = await deps.remoteRunner.client.lookupSubmission(handle.submission_id);
        if (!known) continue;
        handle = deps.store.executions.transition(handle.id, 'accept', { remoteRef: known.executionId });
      } catch {
        continue;
      }
    }
    if (!handle.remote_ref) continue;
    if (task.lease_epoch === handle.epoch && !['understanding', 'running'].includes(task.state)) {
      deps.store.bumpEpoch(task.id);
      task = deps.store.systemPatch(task.id, { stopping: 1 });
    }
    if ((handle.state === 'running' || handle.state === 'accepted') && task.lease_epoch === handle.epoch &&
      ['understanding', 'running'].includes(task.state) && (!handle.lease_until || Date.parse(handle.lease_until) > now.getTime())) {
      try {
        const lease = await deps.remoteRunner.client.renewLease(handle.remote_ref, handle.epoch);
        deps.store.executions.renew(handle.id, handle.epoch, lease.leaseUntil);
        if (!deps.drives.has(task.id) && ['understanding', 'running'].includes(task.state)) await dispatch(deps, task.id, task.lease_epoch);
        continue;
      } catch {
        if (handle.lease_until && Date.parse(handle.lease_until) > now.getTime()) {
          try {
            const remote = await deps.remoteRunner.client.reconcile(handle.remote_ref);
            if (remote.state === 'running' || remote.state === 'accepted') continue;
          } catch { continue; }
        }
      }
    }
    if (handle.state === 'accepted' || handle.state === 'running' || handle.state === 'stop_unconfirmed' || handle.state === 'cancel_requested') {
      handle = deps.store.executions.transition(handle.id, 'lost');
    }
    if (handle.state !== 'reconciling') continue;
    try {
      const remote = await deps.remoteRunner.client.reconcile(handle.remote_ref!);
      task = deps.store.mustTask(handle.session_id);
      if (remote.state === 'succeeded' || remote.state === 'failed' || remote.state === 'stopped_confirmed') {
        const event = remote.state === 'succeeded' ? 'reconciled_succeeded' : remote.state === 'failed' ? 'reconciled_failed' : 'reconciled_stopped';
        handle = deps.store.executions.transition(handle.id, event, { result: remote.result });
        if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
          if (remote.state === 'succeeded') await dispatch(deps, task.id, task.lease_epoch);
          else markRunnerLost(deps, task);
        } else sandboxes.releaseConfirmedTreeLock(deps, task);
      } else if (remote.state === 'running' || remote.state === 'accepted') {
        if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
          deps.store.executions.transition(handle.id, 'reconciled_running');
          if (!deps.drives.has(task.id)) await dispatch(deps, task.id, task.lease_epoch);
        } else {
          handle = deps.store.executions.transition(handle.id, 'cancel');
          try {
            await deps.remoteRunner.client.cancel(handle.remote_ref!, task.lease_epoch);
            const after = await deps.remoteRunner.client.reconcile(handle.remote_ref!);
            if (after.state === 'stopped_confirmed') {
              deps.store.executions.transition(handle.id, 'confirm_stop'); sandboxes.releaseConfirmedTreeLock(deps, task);
            } else deps.store.executions.transition(handle.id, 'stop_timeout');
          } catch { deps.store.executions.transition(handle.id, 'stop_timeout'); }
        }
      } else {
        deps.store.executions.transition(handle.id, 'stop_timeout');
        markRunnerLost(deps, task);
      }
    } catch {
      if (deps.store.executions.must(handle.id).state === 'reconciling') deps.store.executions.transition(handle.id, 'stop_timeout');
      markRunnerLost(deps, deps.store.mustTask(handle.session_id));
    }
  }
  for (const task of deps.store.tasksIn(['understanding', 'running'])) {
    const handle = deps.store.executions.last(task.id);
    if (handle?.runner_kind === 'cloud' && handle.state === 'succeeded' && handle.epoch === task.lease_epoch &&
      deps.store.mustAttempt(handle.attempt_id).status === 'running' && !deps.drives.has(task.id)) await dispatch(deps, task.id, task.lease_epoch);
  }
  if (deps.remoteRunner.client instanceof FakeRemoteClient) {
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    for (const handle of deps.store.executions.settledBefore(cutoff)) {
      const attempt = deps.store.mustAttempt(handle.attempt_id);
      if (!handle.remote_ref || ['starting', 'running', 'stopping'].includes(attempt.status)) continue;
      try { deps.remoteRunner.client.purge(handle.remote_ref, deps.store.executions.sourceBundlePath(handle.id)); }
      catch { /* Retain uncertain data rather than removing an unsafe path. */ }
    }
  }
}

function markRunnerLost(deps: ControlPlaneDeps, task: TaskRow): void {
  if (!['understanding', 'running', 'verifying'].includes(task.state)) return;
  const next = transitionTask(task.state, task.wait_reason, 'runner_lost', task.autonomy_policy);
  deps.store.bumpEpoch(task.id);
  const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
  if (run) deps.store.patchRun(run.id, { status: 'paused', end_reason: 'runner_lost' });
  deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 1 });
  deps.store.event({ taskId: task.id, runId: run?.id ?? null, type: 'runner.lost',
    payload: { summary: '运行器失联，停止确认中' } });
  if (task.parent_task_id) onSessionSettled(deps, task.id);
}

/** 报告转开发：新建独立开发工作项，来源标明转入，报告作为不可信前序材料注入。 */
export async function deriveSession(deps: ControlPlaneDeps, ref: string, body: { requestId: string; employeeId?: string; goal?: string }, key?: string) {
  return shared.idempotent(deps, key, { op: 'derive_session', ref, ...body }, async () => {
    const source = deps.store.mustTaskByRef(ref);
    if (source.work_kind !== 'analysis') throw new RdError(ErrorCodes.validation, '只有分析工作项可以转为开发工作项');
    if (!['review', 'done'].includes(source.state)) throw new RdError(ErrorCodes.conflict, '分析报告尚未通过平台校验，不能转开发');
    const artifact = deps.store.artifacts(source.id).find((item) => item.kind === 'report');
    if (!artifact) throw new RdError(ErrorCodes.conflict, '分析报告不存在');
    const parsedReport = AnalysisReport.safeParse(JSON.parse(artifact.data_json));
    if (!parsedReport.success) throw new RdError(ErrorCodes.validation, '分析报告字段不合法，不能转开发');
    const report = parsedReport.data;
    const goal = body.goal?.trim() || `【转入开发】${report.conclusion}\n\n建议：${report.recommendation || '按分析结论修复'}`;
    // 转开发是独立授权的工作项：按 code 类型的正常指派规则选人（源员工可能只有 observe 能力）。
    const result = await createSession(deps, {
      requestId: body.requestId, goal, projectId: source.project_id,
      ...(body.employeeId ? { employeeId: body.employeeId } : {}),
      workKind: 'code', sourceTaskId: source.id, sourceDeliveryVersion: artifact.delivery_version, runnerPref: 'auto',
    }, `${key ?? 'derive'}:session`);
    deps.store.systemPatch(result.body.task.id, { derived_from: source.id, source_kind: 'derived',
      source_ref_json: JSON.stringify({ derivedFrom: source.id, analysisReportHash: artifact.sha256 }) });
    deps.store.event({ taskId: result.body.task.id, runId: null, type: 'session.derived',
      payload: { summary: `由分析工作项 ${source.public_number} 转入`, derivedFrom: source.id } });
    deps.store.event({ taskId: source.id, runId: null, type: 'task.derived',
      payload: { summary: `已转为开发工作项 ${result.body.task.publicNumber}`, derivedTo: result.body.task.id } });
    return result;
  });
}

export async function createTask(deps: ControlPlaneDeps, body: { goal: string; employeeId: string; projectId: string; requestId: string; taskKind?: TaskKind; sourceTaskId?: string; sourceDeliveryVersion?: number }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'create_task', ...body }, async () => {
    return insertSession(deps, body, body);
  });
}

export async function createSession(deps: ControlPlaneDeps, body: CreateSessionBody, key: string | undefined, cardSource?: CardSource) {
  return shared.idempotent(deps, key, { op: 'create_session', ...body }, async () => {
    const previous = deps.store.taskByRequest(body.requestId);
    if (previous) {
      if (cardSource && (previous.source_kind !== 'task_card' || previous.source_ref_json !== JSON.stringify(cardSource)))
        throw new RdError(ErrorCodes.idempotency_conflict, '请求编号对应的任务来源不同');
      if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
      return { status: deps.inBackground() ? 202 : 201, body: { ...overview.project(deps, previous.id), assignment: sessionAssignment(deps, previous.id) } };
    }
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能派新任务');
    const projects = deps.store.listProjects();
    const projectId = body.projectId ?? (projects.length === 1 ? projects[0]!.id : undefined);
    if (!projectId) throw new RdError(ErrorCodes.validation, '请选择项目');
    deps.store.mustProject(projectId);
    if (body.desktopMapRevision) {
      if (!deps.desktop || deps.state.p1Active || cardSource) throw new RdError(ErrorCodes.not_ready, '未启用本机桌面验收');
      const view = await deps.desktop.view(projectId);
      if (view.stale || view.busy || view.approved?.revision !== body.desktopMapRevision)
        throw new RdError(ErrorCodes.conflict, '地图已变化或验收机正忙，请刷新后重试');
    }
    const { assignedBody, assignment } = await assignSession(deps, reviewSessionRequest(body), projectId, cardSource);
    if (cardSource && assignedBody.employeeId !== body.employeeId) throw new RdError(ErrorCodes.assignment_invalid, '指定员工已无法接手');
    const result = await insertSession(deps, assignedBody, body, { assignment, desktopMapRevision: body.desktopMapRevision, runnerPref: cardSource?.groupTeam ? 'local' : body.runnerPref, ...(cardSource ? { cardSource } : { teamMemberIds: body.memberEmployeeIds }) });
    return { ...result, body: { ...result.body, assignment: sessionAssignment(deps, result.body.task.id) ?? assignment } };
  });
}

function analysisModeFor(deps: ControlPlaneDeps, projectId: string, source?: CardSource) {
  if (isOnboardingCard(source) || source?.intakeRef) return 'code_only' as const;
  return deps.store.v3.systemsForProject(projectId).some(system => system.kind === 'monitor' || system.kind === 'log') ? 'with_systems' as const : 'code_only' as const;
}

async function assignSession(deps: ControlPlaneDeps, body: CreateSessionBody, projectId: string, source?: CardSource, projectOnly = false) {
    // v3：显式 workKind 决定所需能力；缺省 taskKind 时按工作项类型推导，避免只读类型被要求写权限。
    const taskKind = body.taskKind ?? (body.workKind ? taskKindOf(body.workKind) : inferTaskKind(body.goal));
    const records = deps.store.listEmployees().filter(employee => !projectOnly || deps.store.readyEmployeeProjects(employee.id).includes(projectId));
    const employees = await Promise.all(records.map(async (employee) => {
      const configuration = await shared.configuration(deps, employee).catch(() => null);
      return { id: employee.id, name: employee.name, state: configuration ? employee.state : 'needs_setup' as const,
        projectIds: deps.store.readyEmployeeProjects(employee.id), capabilityCeiling: configuration?.template.capabilityCeiling ?? [], position: configuration?.template.position };
    }));
    // 自动指派：只选在线、已绑定项目、具备对应能力的员工；并列时取进行中工作项最少的。
    const assignment = resolveAssignee({ codeOnlyAnalysis: body.workKind === 'analysis' && analysisModeFor(deps, projectId, source) === 'code_only', goal: body.goal, explicitEmployeeId: body.employeeId, projectId, taskKind,
      workKind: body.workKind, activeCount: (employeeId) => activeWorkCount(deps, employeeId), employees });
    if (!assignment.ok) throw new RdError(ErrorCodes.not_ready, '没有可接活的员工', { reason: assignment.reason });
    const assigned = { employeeId: assignment.employeeId, via: assignment.via,
      ...(assignment.reassignedFrom ? { reassignedFrom: assignment.reassignedFrom } : {}),
      ...(assignment.reassignReason ? { reassignReason: assignment.reassignReason } : {}) };
    const mention = body.employeeId ? null : parseMention(body.goal, employees.map((employee) => employee.name));
    if (mention && !mention.goalWithoutMention) throw new RdError(ErrorCodes.validation, '请输入任务目标');
    return { assignedBody: { ...body, goal: mention?.goalWithoutMention ?? body.goal, taskKind, employeeId: assignment.employeeId, projectId },
      assignment: assigned };
}

export async function prepareP1Start(deps: ControlPlaneDeps, body: WorkRequest, caller: CallerContext, deferContextFreeze = false) {
  const linkedReview = body.commandReview && !body.cardSource && body.workKind === 'review' && !body.employeeId &&
    !body.memberEmployeeIds?.length && !body.target && body.reviewTarget?.provider === 'github' && body.reviewTarget.iid === body.mergeRequestIid;
  if (!linkedReview && ((!body.cardSource && ((body.workKind && body.workKind !== 'code') || body.taskKind === 'review' || (body.memberEmployeeIds?.length && body.workKind !== 'code'))) ||
    (body.target && body.target.type !== 'none') || body.mergeRequestIid || body.reviewTarget || body.runnerPref === 'cloud')) {
    throw new RdError(ErrorCodes.validation, '此工作台支持向单名员工派发开发任务');
  }
  const workKind = linkedReview ? 'review' : body.cardSource && body.cardSource.stage !== 'build' ? 'analysis' : 'code';
  const { assignedBody, assignment } = await assignSession(deps, { ...body, workKind, taskKind: taskKindOf(workKind) }, body.projectId, body.cardSource, true);
  if (body.cardSource && assignedBody.employeeId !== body.employeeId) throw new RdError(ErrorCodes.assignment_invalid, '指定员工已无法接手');
  const session = { assignment, runnerPref: 'local', ...(body.githubComment ? { sourceKind: 'inbound' as const, sourceRef: body.githubComment } : {}), ...(body.cardSource ? { cardSource: body.cardSource } : { teamMemberIds: body.memberEmployeeIds }), p1Start: { traceId: caller.traceId, ownerId: caller.subjectId, deferContextFreeze } };
  const prepared = await prepareSession(deps, assignedBody, session);
  const internalRequestId = 'p1:' + requestHash([body.projectId, caller.issuer, caller.subjectId, body.requestId]);
  return () => {
    const project = deps.store.mustProject(body.projectId);
    const employee = deps.store.mustEmployee(assignedBody.employeeId);
    if (employee.version !== prepared.employee.version || employee.active_revision_id !== prepared.employee.active_revision_id ||
      employee.state !== 'ready' || project.version !== prepared.project.version ||
      prepared.environment.version !== shared.environment(deps).version) throw new RdError(ErrorCodes.version_conflict, '项目或员工配置已变化，请重新派活');
    if (isIndependentWorkspace(deps.store, project.id) &&
        (!body.cardSource || linkedReview || (workKind === 'code' && !body.cardSource.diffOnly)))
      throw new RdError(ErrorCodes.unauthorized_action, '请从项目对话发起任务，独立工作区仅交付代码差异');
    authority.assertP1WorkEnvironment(deps, project, employee.id, workKind, body.cardSource);
    const task = insertPreparedSession(deps, { ...assignedBody, requestId: internalRequestId }, body, prepared, session);
    const runId = deps.store.openRun(task.id).id;
    deps.store.event({ taskId: task.id, runId, type: 'p1.start.spec', payload: { epoch: task.lease_epoch,
      projectId: project.id, employeeId: employee.id, revisionId: employee.active_revision_id, baseSha: task.base_sha } });
    return { taskId: task.id, executionSpecId: runId };
  };
}

export async function wakeP1Start(deps: ControlPlaneDeps, command: Extract<ExecutionCommand, { kind: 'start' }>): Promise<void> {
  const task = deps.store.mustTask(command.taskId);
  const run = deps.store.mustRun(command.payload.executionSpecId);
  if (task.stopping || task.project_id !== command.projectId || run.task_id !== task.id || run.ended_at ||
    deps.drives.has(task.id) || deps.state.shuttingDown || deps.store.listRuns(task.id).at(-1)?.id !== run.id) return;
  const db = deps.store.database;
  const spec = db.get(`SELECT 1 FROM run_events WHERE task_id=? AND run_id=? AND type='p1.start.spec'
      AND json_extract(payload_json,'$.epoch')=? AND json_extract(payload_json,'$.baseSha')=?
      AND json_extract(payload_json,'$.revisionId')=? AND json_extract(payload_json,'$.employeeId')=?`,
  task.id, run.id, task.lease_epoch, task.base_sha, task.revision_id, task.employee_id);
  if (!spec) throw new RdError(ErrorCodes.conflict, '派活运行与冻结执行规格不符');
  if (task.state !== 'queued' && (task.state !== 'understanding' || db.get('SELECT 1 FROM attempts WHERE run_id=?', run.id))) return;
  authority.assertP1TaskEnvironment(deps, task);
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  await dispatch(deps, task.id, task.lease_epoch);
}

/** 自动指派并列时的负载：该员工进行中（排队/理解/执行/验证）的工作项数。 */
function activeWorkCount(deps: ControlPlaneDeps, employeeId: string): number {
  return deps.store.tasksIn(['queued', 'understanding', 'running', 'verifying']).filter((task) => task.employee_id === employeeId).length;
}

function sessionAssignment(deps: ControlPlaneDeps, taskId: string) {
  const event = deps.store.eventsAfter(taskId, 0).find((item) => item.type === 'session.assigned');
  return event ? JSON.parse(event.payload_json) as { employeeId: string; via: string; reassignedFrom?: string; reassignReason?: string } : null;
}

export async function timeoutQuestions(deps: ControlPlaneDeps, now: Date, timeoutMs: number): Promise<void> {
  for (const waiting of deps.store.automation.questionWaits()) {
    if (now.getTime() - Date.parse(waiting.human_created_at) < timeoutMs) continue;
    if (shared.killSwitch(deps) || deps.store.mustEmployee(waiting.employee_id).state !== 'ready' ||
      (waiting.trigger_id && deps.store.automation.getTrigger(waiting.trigger_id)?.state === 'disabled')) continue;
    const questions = (JSON.parse(waiting.human_payload) as { questions: Question[] }).questions;
    if (!questions.length || questions.some((question) => question.noAssume || !question.options.some((option) => option.recommended))) {
      const last = deps.store.automation.lastReminderAt(waiting.id);
      if (!last || now.getTime() - Date.parse(last) >= 60 * 60 * 1000) {
        deps.store.event({ taskId: waiting.id, runId: deps.store.listRuns(waiting.id).at(-1)?.id ?? null,
          type: 'question.reminder', payload: { summary: '仍需要人工回答', reminderAt: now.toISOString() } });
      }
      continue;
    }
    const answers = questions.map((question) => ({ questionId: question.id, optionId: question.options.find((option) => option.recommended)!.id }));
    const resumed = deps.store.atomic(() => {
      const task = deps.store.mustTask(waiting.id);
      const human = deps.store.openHumanOf(task.id, 'question');
      if (task.state !== 'waiting' || task.wait_reason !== 'question' || human?.id !== waiting.human_id) return null;
      const run = deps.store.openRun(task.id);
      deps.store.saveAnswers(task.id, answers, true);
      deps.store.resolveHuman(task.id, 'question');
      const next = transitionTask(task.state, task.wait_reason, 'question_timeout', task.autonomy_policy);
      deps.store.patchNode(deps.store.nodeByType(task.id, 'understand').id, { status: 'active', ended_at: null, started_at: now.toISOString() });
      deps.store.patchRun(run.id, { status: 'running', ended_at: null });
      const updated = deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, read_only_reason: 'question_timeout' });
      deps.store.event({ taskId: task.id, runId: run.id, type: 'question.assumed', payload: {
        summary: '超时后按推荐选项作只读假设', assumptions: questions.map((question, index) => ({
          questionId: question.id, prompt: question.prompt, optionId: answers[index]!.optionId,
          label: question.options.find((option) => option.id === answers[index]!.optionId)!.label,
        })),
      } });
      return updated;
    });
    if (resumed) await dispatch(deps, resumed.id, resumed.lease_epoch);
  }
}

export async function prepareSession(deps: ControlPlaneDeps, body: shared.InsertSessionBody, session?: shared.SessionInsertOptions): Promise<shared.PreparedSession> {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能派新任务');
    // The lead retains a work lease while waiting for its children. Even a serial
    // delegation needs room for one child plus an independent verifier.
    const team = session?.cardSource?.groupTeam;
    if ((team?.delegates.length || team?.assistantTask) && projectSandboxLimit() < 3)
      throw new RdError(ErrorCodes.not_ready, '群内委派需要主 Agent、组员和独立验证各一个沙箱。请将项目沙箱上限调至至少 3 后重试。');
    const employee = deps.store.mustEmployee(body.employeeId);
    if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工尚未就绪，不能派代码任务', { state: employee.state });
    const registeredProject = deps.store.mustProject(body.projectId);
    if (!deps.store.readyEmployeeProjects(employee.id).includes(registeredProject.id)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目');
    const project = session?.cardSource?.latestBranch && !body.reviewTarget ? registeredProject
      : bindReviewRepository(registeredProject, body.reviewTarget, authority.codeHostForProject(deps, registeredProject.id)?.mode);
    const environment = shared.environment(deps);
    // v3 分析类工作项需要观察系统的能力；评审只读，编码需要写入与测试能力；发布需要触发流水线。
    const workKind = body.workKind ?? (body.taskKind === 'review' ? 'review' : 'code');
    ensureEmployeeProjectPermissions(deps.store.database);
    const projectPermission = employeeProjectPermission(deps.store.database, employee.id, project.id);
    if (!projectPermission.read) throw new RdError(ErrorCodes.unauthorized_action, '员工没有该仓库的读取权限');
    if ((workKind === 'code' && !projectPermission.write) || (workKind === 'release' && !projectPermission.publish) ||
        (workKind === 'code' && !projectPermission.test)) {
      throw new RdError(ErrorCodes.unauthorized_action, workKind === 'code'
        ? (projectPermission.write ? '员工没有该仓库的测试权限' : '员工没有该仓库的写入权限')
        : '员工没有该仓库的发布权限');
    }
    const analysisMode = workKind === 'analysis' ? analysisModeFor(deps, project.id, session?.cardSource) : undefined;
    const analysisCapabilities: AgentCapability[] = analysisMode === 'code_only' ? ['read_code', 'submit_report'] : ['read_code', 'submit_report', 'observe_systems'];
    const required: AgentCapability[] = workKind === 'analysis' ? analysisCapabilities
      : workKind === 'release' ? ['read_code', 'submit_report', 'observe_systems', 'trigger_pipeline']
        // 提案由平台起草：只需要读代码能力（提案本身不改代码、不发布）。
        : workKind === 'proposal' ? ['read_code']
          : body.taskKind === 'review' ? ['read_code', 'submit_report'] : ['read_code', 'edit_code'];
    if (body.taskKind !== 'review' && (environment.dependencyPolicy !== 'approved_commands' || !environment.capabilities.includes('run_tests') || !(JSON.parse(project.commands_json) as ProjectCommand[]).some((command) => command.kind === 'test' && command.required))) throw new RdError(ErrorCodes.not_ready, '编码任务需要环境执行授权和必需测试命令');
    if (!required.every((capability) => environment.capabilities.includes(capability))) throw new RdError(ErrorCodes.not_ready, '环境没有当前任务需要的能力');
    const configuration = await shared.configuration(deps, employee);
    if (!configuration || !employee.active_revision_id) throw new RdError(ErrorCodes.not_ready, '员工配置尚未编译');
    const ceiling: AgentCapability[] = workKind === 'analysis' ? analysisCapabilities
      : workKind === 'release' ? ['read_code', 'submit_report', 'observe_systems', 'trigger_pipeline']
        : workKind === 'proposal' ? ['read_code']
          : body.taskKind === 'review' ? ['read_code', 'submit_report'] : ['read_code', 'edit_code', 'run_tests'];
    if (!ceiling.every((capability) => configuration.template.capabilityCeiling.includes(capability as AgentCapability))) throw new RdError(ErrorCodes.not_ready, '员工岗位没有当前任务需要的能力');
    if (body.sourceTaskId) {
      const source = deps.store.mustTaskByRef(body.sourceTaskId);
      if (body.taskKind === 'review' || source.task_kind !== 'review' || source.project_id !== project.id || !deps.store.artifacts(source.id).some((item) => item.kind === 'report' && item.delivery_version === body.sourceDeliveryVersion)) throw new RdError(ErrorCodes.validation, '关联报告不存在或项目不匹配');
    }
    // v3 评审：创建时由 CodeHost 回读 MR 并冻结头提交，工作沙箱只读检出该提交。
    const selectedBaseline = session?.cardSource?.baseline;
    if (selectedBaseline && (workKind !== 'code' || body.taskKind !== 'coding' || !session?.cardSource?.diffOnly))
      throw new RdError(ErrorCodes.validation, '所选交付基线只用于仅交付差异的开发任务');
    const inherited = selectedBaseline ? resolveDeliveryBaseline(deps.store, deps.workspace, project.id, selectedBaseline) : undefined;
    if (inherited && inherited.baseline.commitSha !== selectedBaseline?.commitSha)
      throw new RdError(ErrorCodes.version_conflict, '所选交付版本已变化，请重新打开任务卡');
    let verifiedHead: { sha: string; repoPath: string } | undefined;
    if (session?.cardSource?.latestBranch) {
      const named = requestedMainBranch(body.goal);
      if (workKind!=='analysis' || session.cardSource.stage!=='analysis' || !deps.repositoryConnections ||
          (named && named!==project.base_branch))
        throw new RdError(ErrorCodes.not_ready,'无法核实指定的最新主分支，请核对 GitHub 连接和项目分支。未使用旧版本。');
      verifiedHead = await deps.repositoryConnections.analysisHead(project);
      if (deps.store.mustProject(project.id).version!==project.version) throw new RdError(ErrorCodes.version_conflict,'项目配置已变化，请重新核对');
    }
    const baseSha = verifiedHead?.sha ?? inherited?.baseline.commitSha ?? (body.workKind === 'review'
      ? await freezeReviewHead(deps, project, shared.parseReviewTarget(body.mergeRequestIid ? { iid: body.mergeRequestIid } : body.target))
      : deps.workspace.resolveBaseline(project.repo_path, project.base_branch));
    // K1 只读知识：绑定与快照在创建时冻结，之后的绑定变化只影响新会话。
    const knowledge = await memory.knowledgeForSession(deps, project, body, session);
    const prepared = await prepareTaskSkills(deps, employee, project.id, configuration);
    return { ...prepared, project: verifiedHead ? { ...project, repo_path: verifiedHead.repoPath } : project,
      environment, baseSha, knowledge, analysisMode,
      ...(inherited ? { baselineRepo: inherited.repo } : {}) };
}

/**
 * 创建评审工作项时冻结 MR 头提交（技术方案 7.2 第 1 条）：只读回读确认 MR 仍打开，
 * 且头提交与调用方给出的一致；头提交已变化即失败，避免评审错提交。
 */
async function freezeReviewHead(deps: ControlPlaneDeps, project: ReviewProjectSnapshot, target: { iid: number; headSha?: string }): Promise<string> {
  const codeHost = authority.codeHostForProject(deps, project.id);
  if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，未创建工作项', { reason: 'code_host_not_configured' });
  let mergeRequest: { state: string; headSha: string };
  try {
    mergeRequest = await codeHost.mergeRequest(codeHostProjectRef(project), target.iid);
  } catch (error) {
    if (error instanceof RdError) throw error;
    throw new RdError(ErrorCodes.conflict, '读取 MR 失败，未创建工作项');
  }
  if (mergeRequest.state !== 'opened') throw new RdError(ErrorCodes.conflict, 'MR 已关闭或合并，不能创建评审工作项');
  if (target.headSha !== undefined && mergeRequest.headSha !== target.headSha) {
    throw new RdError(ErrorCodes.conflict, 'MR 头提交已变化，请刷新后重新创建评审', { expected: target.headSha, actual: mergeRequest.headSha });
  }
  return mergeRequest.headSha;
}

/**
 * `starmate_mr_read` 的只读数据：冻结的 MR 与 diff 由 CodeHost 回读，平台验证结果取
 * 该工作项最近一次证据（没有则 `not_run`）。评审类不注册写入 / 命令工具。
 */
async function reviewRuntime(deps: ControlPlaneDeps, task: TaskRow): Promise<ReviewRuntime | undefined> {
  if (task.work_kind !== 'review' || sandboxes.sandboxBackendOf(task) !== 'sandbox') return undefined;
  const codeHost = authority.codeHostForProject(deps, task.project_id);
  if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能读取评审 MR', { reason: 'code_host_not_configured' });
  const target = shared.parseReviewTarget(task.target_json ? JSON.parse(task.target_json) : null);
  const project = shared.projectSnapshot(deps, task);
  const projectRef = codeHostProjectRef(project);
  const [mergeRequest, diff] = await Promise.all([
    codeHost.mergeRequest(projectRef, target.iid),
    codeHost.mergeRequestDiff(projectRef, target.iid),
  ]);
  if (target.headSha && mergeRequest.headSha !== target.headSha) throw new RdError(ErrorCodes.conflict, '评审目标提交已变化，请重新发起评审');
  const evidence = deps.store.latestEvidence(task.id);
  return {
    ...(codeHost.mode==='github' ? {inlineSide:'RIGHT' as const} : {}),
    mergeRequest: {
      iid: mergeRequest.iid, title: mergeRequest.title, description: mergeRequest.description,
      sourceBranch: mergeRequest.sourceBranch, targetBranch: mergeRequest.targetBranch, headSha: mergeRequest.headSha,
      state: mergeRequest.state, author: mergeRequest.author,
    },
    diff: { files: diff.files },
    verification: evidence
      ? { status: evidence.passed === 1 ? 'passed' : 'failed', tests: JSON.parse(evidence.tests_json) as unknown[], evidenceId: evidence.id }
      : { status: 'not_run', tests: [], evidenceId: null },
  };
}

async function insertSession(deps: ControlPlaneDeps, body: shared.InsertSessionBody, request: unknown, session?: shared.SessionInsertOptions) {
    const previous = deps.store.taskByRequest(body.requestId);
    if (previous) {
      if (previous.request_hash !== requestHash(request)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
      return { status: deps.inBackground() ? 202 : 201, body: overview.project(deps, previous.id) };
    }
    const prepared = await prepareSession(deps, body, session);
    const raced = deps.store.taskByRequest(body.requestId);
    if (raced) {
      if (raced.request_hash !== requestHash(request)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
      return { status: deps.inBackground() ? 202 : 201, body: overview.project(deps, raced.id) };
    }
    // v3 工作项：先拉取沙箱并导入基线，再落工作项；失败即失败，不回退本机后端。
    const sandbox = await sandboxes.acquireSessionSandbox(deps, body, prepared, session?.cardSource?.intakeRef?.baseSha);
    let task: TaskRow;
    try {
      const needsSandbox = !sandbox && sandboxes.requestedSandbox(body) && body.workKind !== 'proposal';
      if (needsSandbox && !session) throw new RdError(ErrorCodes.not_ready, capacityReason);
      task = deps.store.atomic(() => insertPreparedSession(deps, body, request, prepared,
        needsSandbox && session ? { ...session, sandboxRequired: true } : session, sandbox));
    } catch (error) {
      if (sandbox) await sandboxes.releaseSandboxWithProvider(deps, sandbox.provider, deps.store.v3.mustSandbox(sandbox.sandboxId)).catch(() => undefined);
      throw error;
    }
    await dispatch(deps, task.id, task.lease_epoch);
    return { status: deps.inBackground() ? 202 : 201, body: overview.project(deps, task.id) };
}

export function insertPreparedSession(deps: ControlPlaneDeps, body: shared.InsertSessionBody, request: unknown, prepared: shared.PreparedSession, session?: shared.SessionInsertOptions, sandbox?: shared.AcquiredSandbox): TaskRow {
    const { employee, project, environment, configuration, baseSha } = prepared;
    const current = deps.store.mustEmployee(employee.id);
    if (current.state !== 'ready' || current.active_revision_id !== employee.active_revision_id ||
      configuration.manifest.employeeId !== current.id || configuration.manifest.revisionId !== current.active_revision_id ||
      !deps.store.readyEmployeeProjects(employee.id).includes(project.id) ||
      !canReadEmployeeProject(deps.store.database, employee.id, project.id))
      throw new RdError(ErrorCodes.assignment_invalid, '员工或项目授权已变化，请重新选择');
    assertCurrentPrivateSkills(deps.store, configuration, project.id);
    if (session?.runnerPref === 'cloud' && (JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
      throw new RdError(ErrorCodes.conflict, '该项目不允许云端运行');
    }
    const publicNumber = deps.store.nextPublicNumber();
    const task = deps.store.insertTask({
      id: sandbox?.taskId ?? recoveredTaskId(deps.store.database, session?.cardSource) ?? shared.storeId(),
      ...(session?.parentTaskId && groupTeamOf(deps.store.mustTask(session.parentTaskId)) ? { modelSourceTaskId: session.parentTaskId } : {}),
      public_number: publicNumber,
      title: shared.titleOf(body.goal),
      goal: body.goal,
      employee_id: employee.id,
      project_id: project.id,
      revision_id: employee.active_revision_id,
      state: session ? 'queued' : 'understanding',
      wait_reason: null,
      plan_version_id: null,
      delivery_version: 0,
      base_sha: baseSha,
      branch: `starmate/${publicNumber}`,
      trace_id: session?.p1Start?.traceId ?? randomUUID(),
      budget_json: JSON.stringify(newWorkBudget(deps.store, employee.id, session?.p1Start?.ownerId, session?.budget, session?.parentTaskId)),
      workspace_path: null,
      home_path: null,
      task_kind: body.taskKind ?? 'coding', request_id: body.requestId, request_hash: requestHash(request),
      project_snapshot_json: JSON.stringify({ ...project, environment }),
    });
    deps.store.systemPatch(task.id, { runtime_binding_json: JSON.stringify({ employeeId: employee.id, revisionId: employee.active_revision_id,
      bundlePath: configuration.bundlePath, bundleHash: configuration.manifest.bundleHash, environmentVersion: String(environment.version), profileVersion: environment.profileVersion,
      // v3 会话标记：只有显式沙箱后端的会话才注入 `workspaceBackend`（缺失即本机后端）。
      workspaceBackend: sandbox || session?.p1Start || session?.sandboxRequired ? 'sandbox' : 'local' }),
      ...(prepared.analysisMode ? { analysis_mode: prepared.analysisMode } : {}),
      ...(sandboxes.requestedSandbox(body) ? { work_kind: body.workKind ?? (body.taskKind === 'review' ? 'review' : 'code'),
        // 评审只给 MR 编号时，存下创建时冻结的头提交（= baseSha），理解与执行阶段据此绑定同一个 MR。
        target_json: JSON.stringify(body.workKind === 'review' && body.mergeRequestIid
          ? { type: 'merge_request', iid: body.mergeRequestIid, headSha: baseSha }
          : body.target ?? { type: 'none' }) } : {}),
      // `runner_pref` 是 NOT NULL 列；直接调用控制面（不经 HTTP 解析）时缺省为 auto。
      ...(session ? { autonomy_policy: 'v2_publish', runner_pref: session.runnerPref ?? 'auto', root_task_id: session.rootTaskId ?? task.id,
        parent_task_id: session.parentTaskId ?? null, child_key: session.childKey ?? null,
        child_scope_json: session.childScope ? JSON.stringify(session.childScope) : null,
        source_kind: session.sourceKind ?? 'web', source_ref_json: JSON.stringify(session.sourceRef ?? {}),
        inbound_event_id: session.inboundEventId ?? null, trigger_id: session.triggerId ?? null, trial: session.trial ? 1 : 0 } : {}) });
    if (session && !session.p1Start?.deferContextFreeze) deps.store.knowledge.freeze(task.id, { projectId: project.id, employeeId: employee.id,
      templateId: employee.template_id, rootId: session.rootTaskId });
    const knowledgeSnapshot = deps.store.knowledgeSnapshots.insert(task.id, project.id, prepared.knowledge);
    const { snapshot } = knowledgeSnapshot;
    deps.store.audit('knowledge.retrieved', `冻结本次会话知识快照（外部库${knowledgeStatusText[snapshot.status] ?? '状态未知'}，${snapshot.hits.length} 段，项目纪要 ${snapshot.meetings?.hits.length ?? 0} 段）`,
      { taskId: task.id });
    if (body.sourceTaskId || session?.cardSource?.designTaskId) {
      const input = session?.cardSource?.designTaskId
        ? acceptedDesignInput(deps.store, project.id, session.cardSource, body.sourceTaskId, body.sourceDeliveryVersion)
        : { taskId: body.sourceTaskId, deliveryVersion: body.sourceDeliveryVersion };
      deps.store.addInput(task.id, 'source_report', JSON.stringify(input));
    }
    freezePosition(deps.store, task.id, configuration, session?.cardSource?.intakeRef?.repairPaths);
    if (session?.teamMemberIds?.length) {
      const memberIds = [...new Set(session.teamMemberIds)].filter(id => id !== employee.id);
      if (memberIds.length > 3) throw new RdError(ErrorCodes.validation, '团队最多可有三名成员');
      for (const id of [employee.id, ...memberIds]) {
        const who = deps.store.mustEmployee(id);
        if (who.state !== 'ready' || !deps.store.readyEmployeeProjects(id).includes(project.id)) throw new RdError(ErrorCodes.not_ready, '所选成员不可用');
        const lead = id === employee.id;
        deps.store.database.run('INSERT INTO team_members(root_task_id,employee_id,role,state,joined_at) VALUES(?,?,?,?,?)',
          task.id, id, lead ? 'lead' : 'member', lead ? 'working' : 'invited', new Date().toISOString());
        if (!lead) deps.store.database.run('INSERT INTO session_team_selection VALUES(?,?)', task.id, id);
      }
    }
    if (session?.desktopMapRevision) {
      if (!deps.desktop || sandbox || session.p1Start) throw new RdError(ErrorCodes.not_ready, '本机桌面验收不可用');
      deps.desktop.bind(deps.store.mustTask(task.id), session.desktopMapRevision);
    }
    if (session?.cardSource) bindCardTeam(deps.store, deps.store.mustTask(task.id), session.cardSource);
    deps.store.createWorkflow(task.id, SINGLE_NODE_TYPES);
    const run = deps.store.insertRun({ taskId: task.id, parentRunId: null, trigger: runOpenFor('create').trigger ?? 'start' });
    if (session) deps.store.event({ taskId: task.id, runId: run.id, type: 'session.assigned', payload: session.assignment });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: { runId: run.id, parentRunId: null, trigger: 'start', summary: '开始理解' } });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary: '正在理解目标', stage: 'understand' } });
    deps.store.automation.enqueue(deps.store.mustTask(task.id), 'session.created', '1', '会话已创建');
    if (!session?.p1Start) deps.store.audit('task.create', `派活 ${publicNumber}`, { taskId: task.id, employeeId: employee.id });
    return deps.store.mustTask(task.id);
}

/** Persist the answer and continue the same run. Dispatch happens only after commit. */
export function applyP1Answer(deps: ControlPlaneDeps, task: TaskRow, answers: AnswersBody['answers'], assumed: boolean, now: Date): void {
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  applyAnswer(deps, task, answers, assumed, now);
}

function applyAnswer(deps: ControlPlaneDeps, task: TaskRow, answers: AnswersBody['answers'], assumed: boolean, now: Date) {
  if (task.stopping || task.state !== 'waiting' || task.wait_reason !== 'question') {
    throw new RdError(ErrorCodes.illegal_transition, '当前不是在等澄清');
  }
  if (runOpenFor('answer').newRun) throw new RdError(ErrorCodes.conflict, '回答问题不能新开 Run');
  const human = deps.store.openHumanOf(task.id, 'question');
  const questions = human ? (JSON.parse(human.payload_json) as { questions: StoredQuestion[] }).questions : [];
  if (!questions.length) throw new RdError(ErrorCodes.validation, '当前没有待回答的问题');
  const { confirmsAssumptions } = validateQuestionAnswers(questions, answers);
  const assumptions = assumed ? questions.map((question) => {
    const answer = answers.find((item) => item.questionId === question.id);
    const option = answer && 'optionId' in answer && !question.noAssume
      ? question.options.find((item) => item.id === answer.optionId && item.recommended) : undefined;
    if (!option) throw new RdError(ErrorCodes.validation, '超时只能使用允许假设的推荐选项');
    return { questionId: question.id, prompt: question.prompt, optionId: option.id, label: option.label };
  }) : undefined;

  const run = deps.store.openRun(task.id);
  deps.store.saveAnswers(task.id, answers, assumed);
  deps.store.resolveHuman(task.id, 'question');
  const next = transitionTask(task.state, task.wait_reason, assumed ? 'question_timeout' : 'resume_understand', task.autonomy_policy);
  deps.store.patchNode(deps.store.nodeByType(task.id, 'understand').id, { status: 'active', ended_at: null, started_at: now.toISOString() });
  deps.store.patchRun(run.id, { status: 'running', ended_at: null });
  const updated = deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason,
    ...(assumed ? { read_only_reason: 'question_timeout' } : confirmsAssumptions && task.read_only_reason === 'question_timeout' ? { read_only_reason: null } : {}) });
  const summary = assumed ? '超时后按推荐选项作只读假设'
    : answerSummary(answers, '已收到澄清，继续整理计划');
  if (assumptions) {
    deps.store.event({ taskId: task.id, runId: run.id, type: 'question.assumed', payload: { summary, assumptions } });
  } else {
    deps.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary, runId: run.id } });
  }
  return { updated, summary };
}

export async function answer(deps: ControlPlaneDeps, ref: string, input: AnswersBody, key: string | undefined) {
  const parsed = AnswersBody.safeParse(input);
  if (!parsed.success) throw new RdError(ErrorCodes.validation, '回答格式无效');
  const body = parsed.data;
  return shared.idempotent(deps, key, { op: 'answer', ref, ...body }, async () => {
    const task = deps.store.atomic(() => {
      const current = deps.store.mustTaskByRef(ref);
      shared.assertVersion(current, body.expectedVersion);
      authority.assertCurrentTaskAuthorization(deps, current);
      const { updated, summary } = applyAnswer(deps, current, body.answers, false, new Date());
      deps.store.audit('question.answer', summary, { taskId: current.id });
      return updated;
    });
    await dispatch(deps, task.id, task.lease_epoch);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function savePlan(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; acceptance?: string[]; acceptanceChecks?: AcceptanceCheck[]; allowedPaths?: string[]; delivery?: DeliveryKind }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'save_plan', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (!(task.state === 'waiting' && task.wait_reason === 'plan')) {
      throw new RdError(ErrorCodes.illegal_transition, '当前不能修改计划');
    }
    const plan = shared.currentPlan(deps, task);
    if (plan.status !== 'draft') throw new RdError(ErrorCodes.conflict, '计划已锁定');
    const acceptance = body.acceptance ?? JSON.parse(plan.acceptance_json) as string[];
    const acceptanceChecks = body.acceptanceChecks ?? JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[];
    const allowedPaths = body.allowedPaths ?? JSON.parse(plan.allowed_paths_json) as string[];
    const delivery = body.delivery ?? plan.delivery as DeliveryKind;
    assertPositionPaths(taskPosition(deps.store, task), allowedPaths);
    authority.assertDelivery(deps, task, delivery);
    if (task.task_kind === 'review' && (delivery !== (task.work_kind === 'analysis' ? 'analysis_report'
      : task.work_kind === 'release' ? 'release_record' : 'report') || allowedPaths.length > 0)) throw new RdError(ErrorCodes.unauthorized_action, '只读任务只能交付报告，编码请新建关联任务');
    if (task.task_kind === 'coding' && delivery === 'report') throw new RdError(ErrorCodes.validation, '编码任务不能改为报告任务');
    const mappingProblem = acceptanceMappingProblem(acceptance, acceptanceChecks,
      (runtimeSnapshot(deps, task).commands ?? []).map((command) => command.id));
    if (mappingProblem) throw new RdError(ErrorCodes.validation, mappingProblem);
    const hash = planHash({
      goal: plan.goal,
      context: JSON.parse(plan.context_json) as unknown,
      stages: JSON.parse(plan.stages_json) as unknown,
      acceptance,
      acceptanceChecks,
      allowedPaths,
      forbidden: JSON.parse(plan.forbidden_json) as unknown,
      delivery,
    });
    deps.store.updatePlan(plan.id, { acceptance, acceptanceChecks, allowedPaths, delivery, planHash: hash });
    deps.store.patchTask(task.id, task.version, { plan_version_id: plan.id });
    const run = deps.store.openRun(task.id);
    deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.drafted', payload: { planId: plan.id, planHash: hash, summary: '已保存计划草稿' } });
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function start(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; planVersionId: string }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'start', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能开始执行');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    authority.assertCurrentTaskAuthorization(deps, task);
    if (!(task.state === 'waiting' && task.wait_reason === 'plan')) {
      throw new RdError(ErrorCodes.illegal_transition, '当前不能确认计划');
    }
    if (deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能开始执行');
    const plan = shared.currentPlan(deps, task);
    if (plan.id !== body.planVersionId) {
      throw new RdError(ErrorCodes.version_conflict, '计划已变化，请刷新后重试', { currentVersion: task.version });
    }
    authority.assertDelivery(deps, task, plan.delivery as DeliveryKind);
    if (runOpenFor('confirm').newRun) throw new RdError(ErrorCodes.conflict, '确认计划不能新开 Run');
    const run = deps.store.openRun(task.id);
    deps.store.insertApproval({ taskId: task.id, planVersionId: plan.id, planHash: plan.plan_hash });
    deps.store.updatePlan(plan.id, { planHash: plan.plan_hash, status: 'confirmed', confirmedAt: new Date().toISOString() });
    deps.store.patchNode(deps.store.nodeByType(task.id, 'await_plan_approval').id, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.patchNode(deps.store.nodeByType(task.id, task.workspace_path ? 'execute' : 'prepare_workspace').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    deps.store.resolveHuman(task.id, 'plan');
    const next = transitionTask(task.state, task.wait_reason, 'confirm', task.autonomy_policy);
    deps.store.patchRun(run.id, { status: 'running', ended_at: null });
    deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, plan_version_id: plan.id });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.confirmed', payload: { planHash: plan.plan_hash, planVersion: plan.version, runId: run.id, summary: '计划已确认' } });
    deps.store.audit('task.confirm', `确认计划 ${plan.plan_hash}`, { taskId: task.id });
    await dispatch(deps, task.id, deps.store.mustTask(task.id).lease_epoch);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function message(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; text: string; upgrade?: boolean; openRelated?: boolean; forceContinue?: boolean }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'message', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    const expand = requestsScopeChange(body.text);
    if (body.forceContinue) {
      deps.store.audit('task.force_continue_rejected', '真实模式拒绝未经升级的扩范围执行', { taskId: task.id });
      throw new RdError(ErrorCodes.unauthorized_action, '真实模式拒绝在未升级计划时强制扩大范围');
    }
    if (expand && !body.upgrade && !body.openRelated) {
      deps.store.addInput(task.id, 'pending_scope', body.text);
      return { status: 200, body: { ...overview.project(deps, task.id), requires: 'plan_upgrade' } };
    }
    if (body.openRelated) {
      return { status: 200, body: { ...overview.project(deps, task.id), relatedTaskOffer: { suggestedGoal: body.text } } };
    }
    if (body.upgrade || expand) {
      await beginScopeUpgrade(deps, task, body.text);
      deps.store.addInput(task.id, 'approved_scope', body.text);
      return { status: 200, body: overview.project(deps, task.id) };
    }
    deps.store.addInput(task.id, 'note', body.text);
    const run = deps.store.listRuns(task.id).at(-1);
    deps.store.patchTask(task.id, task.version, { stopping: task.stopping });
    deps.store.event({ taskId: task.id, runId: run?.id ?? null, type: 'timeline.step', payload: { summary: '已记录补充说明', stage: 'note' } });
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function stop(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'stop', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (!task.parent_task_id) {
      authority.fenceTreeRoot(deps, task.id);
      for (const child of deps.store.children(task.id).filter((item) => !['done', 'cancelled'].includes(item.state) && !(body.intent === 'pause' && ['failed', 'stopped'].includes(item.state)))) {
        await stop(deps, child.id, { expectedVersion: child.version, intent: body.intent }, `tree-stop-${randomUUID()}`);
      }
      // AC-V3-22：已终态的成员子会话不会再次进入 stop，回收其沙箱并等待确认。
      for (const child of deps.store.children(task.id)) await sandboxes.scheduleSandboxRelease(deps, child.id);
    }
    if (body.intent === 'pause') {
      const next = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
      const stoppingEpoch = deps.store.bumpEpoch(task.id);
      await interrupt(deps, task.id);
      if (deps.store.mustTask(task.id).lease_epoch !== stoppingEpoch) return { status: 200, body: overview.project(deps, task.id) };
      deps.store.stopAttempts(task.id, 'pause');
      deps.store.releaseSlot(task.id);
      const run = deps.store.openRun(task.id);
      deps.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'pause' });
      // 停止触发沙箱回收；未确认时保持写锁，由调度器重试（技术方案 5.1 / 9.3）。
      await sandboxes.scheduleSandboxRelease(deps, task.id);
      const unconfirmed = sandboxes.replacementBlocked(deps, deps.store.mustTask(task.id));
      deps.store.patchTask(task.id, deps.store.mustTask(task.id).version, { state: next.state, wait_reason: next.waitReason, stopping: unconfirmed ? 1 : 0 });
      if (!unconfirmed) sandboxes.releaseConfirmedTreeLock(deps, deps.store.mustTask(task.id));
      if (task.parent_task_id) onSessionSettled(deps, task.id);
      deps.store.event({ taskId: task.id, runId: run.id, type: 'task.updated', payload: { state: 'stopped', runId: run.id, summary: unconfirmed ? '停止确认中' : '已暂停' } });
      deps.store.audit('task.pause', '暂停', { taskId: task.id });
      return { status: 200, body: overview.project(deps, task.id) };
    }
    const next = transitionTask(task.state, task.wait_reason, 'cancel', task.autonomy_policy);
    const stoppingEpoch = deps.store.bumpEpoch(task.id);
      await interrupt(deps, task.id);
      if (deps.store.mustTask(task.id).lease_epoch !== stoppingEpoch) return { status: 200, body: overview.project(deps, task.id) };
    deps.store.stopAttempts(task.id, 'cancel');
    deps.store.releaseSlot(task.id);
    const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
    if (run) deps.store.patchRun(run.id, { status: 'cancelled', ended_at: new Date().toISOString(), end_reason: 'cancel' });
    deps.store.resolveHuman(task.id);
    for (const node of deps.store.nodes(task.id)) {
      if (node.status === 'pending' || node.status === 'active' || node.status === 'waiting') {
        deps.store.patchNode(node.id, { status: 'cancelled', ended_at: new Date().toISOString() });
      }
    }
    // 停止触发沙箱回收；未确认时保持写锁，由调度器重试（技术方案 5.1 / 9.3）。
    await sandboxes.scheduleSandboxRelease(deps, task.id);
    const unconfirmed = sandboxes.replacementBlocked(deps, deps.store.mustTask(task.id));
    deps.store.patchTask(task.id, deps.store.mustTask(task.id).version, { state: next.state, wait_reason: next.waitReason, stopping: unconfirmed ? 1 : 0 });
    if (!unconfirmed) sandboxes.releaseConfirmedTreeLock(deps, deps.store.mustTask(task.id));
    deps.store.audit('task.cancel', '取消', { taskId: task.id });
    if (task.parent_task_id) onSessionSettled(deps, task.id);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function resume(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'resume', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能继续');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    authority.assertCurrentTaskAuthorization(deps, task);
    if (task.autonomy_policy === 'v2_publish' && sandboxes.replacementBlocked(deps, task)) {
      throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
    }
    if (task.autonomy_policy === 'v2_publish' && deps.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) {
      throw new RdError(ErrorCodes.conflict, '记忆清除中，请等待停止确认');
    }
    const event = task.checkpoint === 'understand' ? 'resume_understand' : task.checkpoint === 'verify' ? 'resume_verify' : 'resume';
    const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
    if (runOpenFor('resume').newRun) throw new RdError(ErrorCodes.conflict, '继续不能新开 Run');
    const employee = deps.store.mustEmployee(task.employee_id);
    if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务', { state: employee.state });
    const run = deps.store.openRun(task.id);
    deps.store.patchRun(run.id, { status: 'running', ended_at: null });
    deps.store.resolveHuman(task.id, 'resource');
    deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, stopping: 0, failure_json: null });
    gates.renewAuthorization(deps, deps.store.mustTask(task.id), run.id);
    deps.store.audit('task.resume', '继续', { taskId: task.id });
    await dispatch(deps, task.id, deps.store.mustTask(task.id).lease_epoch);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function retry(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number }, key: string | undefined) {
  if (deps.store.mustTaskByRef(ref).autonomy_policy === 'v2_publish') return recoverSession(deps, ref, body, key);
  return shared.idempotent(deps, key, { op: 'retry', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能重试');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    authority.assertCurrentTaskAuthorization(deps, task);
    checkRetryBudget(deps.store, task, deps.state.p1Active);
    const retryNode = task.checkpoint === 'understand' ? 'understand' : task.checkpoint === 'verify' ? 'verify' : task.checkpoint === 'prepare' || !task.workspace_path ? 'prepare_workspace' : 'execute';
    const next = transitionTask(task.state, task.wait_reason, retryNode === 'understand' ? 'retry_understand' : retryNode === 'verify' ? 'retry_verify' : 'retry', task.autonomy_policy);
    const open = runOpenFor('retry');
    const previous = deps.store.listRuns(task.id).at(-1);
    const budget = inheritBudget(shared.budgetOf(task));
    if (budgetExceeded(budget).length) throw new RdError(ErrorCodes.unauthorized_action, '任务累计预算已耗尽，需要新任务授权');
    if (deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能重试');
    budget.humanRetries += 1;
    const run = deps.store.insertRun({ taskId: task.id, parentRunId: previous?.id ?? null, trigger: open.trigger ?? 'retry' });
    deps.store.patchNode(deps.store.nodeByType(task.id, retryNode).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
    deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, budget_json: JSON.stringify(budget) });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: { runId: run.id, parentRunId: previous?.id ?? null, trigger: 'retry', summary: '失败重试' } });
    deps.store.audit('task.retry', '重试', { taskId: task.id });
    await dispatch(deps, task.id, deps.store.mustTask(task.id).lease_epoch);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

const LIFECYCLE_TERMINAL_STATES = new Set(['failed', 'done', 'partial', 'cancelled']);

function lifecycleActor(actor: string | undefined): string {
  return actor?.trim() || 'local';
}

/** 归档保留任务、运行记录和审计，只从默认工作列表移除。 */
export async function archive(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number }, key: string | undefined, actor?: string) {
  return shared.idempotent(deps, key, { op: 'archive', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.deleted_at) return { status: 200, body: overview.project(deps, task.id) };
    if (task.archived_at) return { status: 200, body: overview.project(deps, task.id) };
    if (!LIFECYCLE_TERMINAL_STATES.has(task.state)) throw new RdError(ErrorCodes.conflict, '只有已结束的任务才能归档');
    const at = new Date().toISOString(), by = lifecycleActor(actor);
    deps.store.atomic(() => {
      const current = deps.store.mustTask(task.id);
      shared.assertVersion(current, body.expectedVersion);
      deps.store.patchTask(task.id, current.version, { archived_at: at, archived_by: by });
      deps.store.audit('task.archived', `归档任务 ${task.public_number}`, { taskId: task.id });
    });
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

/** 删除采用软删除，审计与工作回放仍然可回读，避免破坏可追溯性。 */
export async function remove(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; confirm: true }, key: string | undefined, actor?: string) {
  return shared.idempotent(deps, key, { op: 'delete', ref, ...body }, async () => {
    if (body.confirm !== true) throw new RdError(ErrorCodes.validation, '删除任务需要明确确认');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.deleted_at) return { status: 200, body: overview.project(deps, task.id) };
    if (!LIFECYCLE_TERMINAL_STATES.has(task.state)) throw new RdError(ErrorCodes.conflict, '只有已结束的任务才能删除');
    const at = new Date().toISOString(), by = lifecycleActor(actor);
    deps.store.atomic(() => {
      const current = deps.store.mustTask(task.id);
      shared.assertVersion(current, body.expectedVersion);
      deps.store.patchTask(task.id, current.version, { archived_at: at, archived_by: by, deleted_at: at, deleted_by: by });
      deps.store.audit('task.deleted', `删除任务 ${task.public_number}（保留审计与工作记录）`, { taskId: task.id });
    });
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

/** 解散任务群只关闭群交互，任务和群时间线继续保留。 */
export async function dissolveGroup(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number }, key: string | undefined, actor?: string) {
  return shared.idempotent(deps, key, { op: 'dissolve_group', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.group_dissolved_at) return { status: 200, body: overview.project(deps, task.id) };
    const at = new Date().toISOString(), by = lifecycleActor(actor);
    deps.store.atomic(() => {
      const current = deps.store.mustTask(task.id);
      shared.assertVersion(current, body.expectedVersion);
      deps.store.patchTask(task.id, current.version, { group_dissolved_at: at, group_dissolved_by: by });
      deps.store.audit('group.dissolved', `解散任务群 ${task.public_number}`, { taskId: task.id });
    });
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

export async function setSessionRunner(deps: ControlPlaneDeps, ref: string, body: SetSessionRunnerBody, key: string | undefined) {
  return recoverSession(deps, ref, { expectedVersion: body.expectedVersion, runner: body.runner }, key);
}

function retryableFailure(failure: { code?: string; retryable?: boolean; recoveryAction?: string } | undefined): boolean {
  // Older timeout records were persisted with retryable=false even though their
  // recoveryAction was retry. Keep those records actionable after deployment.
  return failure?.retryable === true || (failure?.code === 'execution_timeout' && failure.recoveryAction === 'retry');
}

export function canRetryP1(deps: ControlPlaneDeps, task: TaskRow): boolean {
  const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string; retryable?: boolean; recoveryAction?: string } : undefined;
  return task.autonomy_policy === 'v2_publish' && task.state === 'failed' && !task.stopping &&
    retryableFailure(failure) && failure?.code !== 'publish_conflict' && failure?.code !== 'budget_exhausted' &&
    !shared.killSwitch(deps) && deps.store.mustEmployee(task.employee_id).state === 'ready' &&
    !budgetExceeded(shared.budgetOf(task)).length && !sandboxes.replacementBlocked(deps, task);
}

/** Called inside the same transaction as the retry operation. Workspace and sandbox IO happens after commit. */
export function applyP1Retry(deps: ControlPlaneDeps, task: TaskRow, previous: RunRow, operationId: string): { runId: string; sourceEvidenceId: string | null } {
  if (!canRetryP1(deps, task) || !previous.ended_at || previous.status !== 'failed' ||
      deps.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) {
    throw new RdError(ErrorCodes.conflict, '当前工作项不能重试，请先核对原执行');
  }
  authority.assertCurrentTaskAuthorization(deps, task);
  authority.assertP1TaskEnvironment(deps, task);
  checkRetryBudget(deps.store, task, deps.state.p1Active);
  const failure = JSON.parse(task.failure_json!) as { code: string };
  const source = sandboxes.failedP1Candidate(deps, task, previous.id);
  if (failure.code === 'verification_failed' && !source) throw new RdError(ErrorCodes.fenced, '未找到该运行的失败候选');
  const children = deps.store.children(task.id);
  const node = !task.plan_version_id || task.checkpoint === 'understand' ? 'understand' : !task.workspace_path ? 'prepare_workspace'
    : task.delivery_version < 2 && children.length ? (aggregateChildren(children.map(child => ({ state: child.state, waitReason: child.wait_reason }))).settled ? 'integrate' : 'await_children')
    : 'execute';
  const run = deps.store.insertRun({ taskId: task.id, parentRunId: previous.id, trigger: 'retry' });
  const epoch = deps.store.bumpEpoch(task.id);
  const resumed = transitionTask(task.state, task.wait_reason, node === 'understand' ? 'retry_understand' : 'retry', task.autonomy_policy);
  const queued = transitionTask(resumed.state, resumed.waitReason, 'requeue', task.autonomy_policy);
  for (const old of deps.store.nodes(task.id).filter(n => n.status === 'active' || n.status === 'waiting')) {
    deps.store.patchNode(old.id, { status: 'pending', ended_at: null });
  }
  deps.store.patchNode(deps.store.nodeByType(task.id, node).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
  const budget = inheritBudget(shared.budgetOf(task));
  budget.humanRetries++;
  const current = deps.store.systemPatch(task.id, { state: queued.state, wait_reason: queued.waitReason, resume_node: node,
    failure_json: null, stopping: 0, budget_json: JSON.stringify(budget) });
  gates.renewAuthorization(deps, current, run.id, true);
  if (task.parent_task_id) bindP1ChildRetry(deps.store.database, task.id, previous.id, run.id, epoch);
  if (children.length) rebindP1ChildParent(deps.store.database, task.id, previous.id, run.id, epoch);
  deps.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: {
    runId: run.id, parentRunId: previous.id, trigger: 'retry', summary: '按本次授权重试' } });
  deps.store.event({ taskId: task.id, runId: run.id, type: 'p1.retry.bound', payload: { operationId, epoch, sourceRunId: previous.id } });
  const prior = previous.trigger === 'retry' ? deps.store.database.get<{ source_evidence_id: string | null }>(
    "SELECT source_evidence_id FROM p1_task_actions WHERE kind='retry' AND task_id=? AND run_id=?", task.id, previous.id) : undefined;
  return { runId: run.id, sourceEvidenceId: source?.id ?? prior?.source_evidence_id ?? null };
}

export async function wakeP1TaskAction(deps: ControlPlaneDeps, taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
  const task = deps.store.mustTask(taskId);
  if (deps.state.shuttingDown || deps.drives.has(task.id) || task.stopping || task.lease_epoch !== epoch ||
      !p1ActionReadyToResume(deps.store.database, taskId, runId, operationId)) return;
  authority.assertP1TaskEnvironment(deps, task);
  authority.assertEpoch(deps, task.id, epoch);
  if (task.queue_reason && task.state !== 'queued') deps.store.systemPatch(task.id, { queue_reason: null });
  if (task.state === 'queued' && task.resume_node !== 'understand' && task.workspace_path && task.home_path &&
      deps.store.mustRun(runId).trigger === 'retry') {
    const sha = sandboxes.p1RetrySeedSha(deps, task, runId);
    const recovered = deps.workspace.recover({ source: task.workspace_path, publicNumber: task.public_number,
      sha, branch: task.branch, epoch, readOnly: task.task_kind === 'review' });
    if (task.workspace_path !== recovered.cwd) deps.store.systemPatch(task.id, { workspace_path: recovered.cwd, home_path: recovered.home });
  }
  await dispatch(deps, task.id, epoch);
}

export async function retireP1TaskAction(deps: ControlPlaneDeps, taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
  const db = deps.store.database;
  const stopped = db.tx(() => {
    const task = deps.store.mustTask(taskId);
    if (deps.drives.has(taskId) || task.lease_epoch !== epoch || !p1ActionReadyToResume(db, taskId, runId, operationId)) return;
    deps.store.patchRun(runId, { status: 'waiting' });
    const waiting = deps.store.systemPatch(taskId, { state: 'waiting', wait_reason: 'resource', stopping: 1 });
    deps.store.event({ taskId, runId, type: 'p1.action.revoked', payload: { operationId, epoch, summary: '原操作授权已变化，正在回收旧执行' } });
    deps.store.openHuman(taskId, 'resource', { title: '操作授权已变化，正在核对工作沙箱' });
    return waiting;
  });
  if (stopped) await recoverP1Task(deps, stopped);
}

export async function autoRetryFailedP1(deps: ControlPlaneDeps, now = new Date(),
  actions?: Pick<P1TaskActions, 'retryAutomatically'>): Promise<number> {
  // An enterprise run cannot be resumed through the standalone checkpoint path.
  if (deps.state.p1Active && !actions) return 0;
  let retried = 0;
  for (const task of deps.store.tasksIn(['failed'])) {
    const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string } : undefined;
    if (!parallel.isModelPause(failure?.code) && failure?.code !== 'execution_timeout') continue;
    const budget = shared.budgetOf(task);
    // Retry transient execution failures automatically. Policy fences, budget exhaustion,
    // publish conflicts and a disabled employee remain human decisions. Three attempts is
    // the upper bound per task, including manual retries, so the scheduler cannot loop.
    if (!canRetryP1(deps, task) || (budget.humanRetries ?? 0) >= 3 ||
        now.getTime() - Date.parse(task.updated_at) < 15_000) continue;
    if (actions) {
      if (actions.retryAutomatically(task.id, task.version, now)) retried += 1;
      continue;
    }
    try {
      checkRetryBudget(deps.store, task, deps.state.p1Active);
      // recoverSession preserves the checkpoint but deliberately does not charge a
      // manual retry. Charge automatic recovery here so the scheduler has a hard
      // three-attempt bound even when recovery is repeatedly fenced downstream.
      const current = deps.store.mustTask(task.id);
      const budget = shared.budgetOf(current);
      budget.humanRetries = (budget.humanRetries ?? 0) + 1;
      const bumped = deps.store.systemPatch(current.id, { budget_json: JSON.stringify(budget) });
      await deps.lifecycle.recover(current.id, { expectedVersion: bumped.version }, 'auto-retry:' + current.id + ':' + bumped.version);
      retried += 1;
    } catch (error) {
      if (!(error instanceof RdError)) throw error;
    }
  }
  return retried;
}

export async function recoverSession(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; runner?: 'local' | 'cloud' }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'session.recover', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能恢复');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.autonomy_policy !== 'v2_publish' || !['stopped', 'failed'].includes(task.state)) throw new RdError(ErrorCodes.illegal_transition, '当前会话不能从检查点恢复');
    if (sandboxes.replacementBlocked(deps, task)) {
      throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
    }
    if (deps.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) throw new RdError(ErrorCodes.conflict, '记忆清除中，请等待停止确认');
    const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string } : null;
    // R2: a remote publish conflict must be resolved by a human; retrying would bypass the fence.
    if (failure?.code === 'publish_conflict') {
      throw new RdError(ErrorCodes.unauthorized_action, '远端分支已被他人改动，平台未覆盖；请人工处理后新开会话');
    }
    if (failure?.code === 'budget_exhausted' || budgetExceeded(inheritBudget(shared.budgetOf(task))).length) {
      throw new RdError(ErrorCodes.unauthorized_action, '任务累计预算已耗尽，需要新会话授权');
    }
    authority.assertCurrentTaskAuthorization(deps, task);
    if (deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务');
    const target = body.runner ?? task.selected_runner ?? (task.runner_pref === 'cloud' ? 'cloud' : 'local');
    checkRetryBudget(deps.store, task, deps.state.p1Active);
    if (target !== 'local' && hasDesktopMap(deps.store, task.id))
      throw new RdError(ErrorCodes.unauthorized_action, '桌面验收仅支持本地执行');
    const project = deps.store.mustProject(task.project_id);
    if (target === 'cloud' && (JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
      throw new RdError(ErrorCodes.conflict, '该项目不允许云端运行');
    }
    const latest = deps.store.checkpoints(task.id).filter((item) => item.kind !== 'before_runner_switch').at(-1);
    const plan = task.plan_version_id ? deps.store.getPlan(task.plan_version_id) : undefined;
    const children = deps.store.children(task.id);
    // A failed replacement may still have the rejected delivery's verify_done.
    const resumeVerification = plan && latest && latest.planHash === plan.plan_hash
      && ((task.checkpoint === 'verify' && latest.kind === 'verify_done')
        || (plan.delivery === 'diff' && interruptedDesktop(deps, task, latest)));
    const nodeType = !plan || task.checkpoint === 'understand' ? 'understand'
      : resumeVerification ? 'verify' : task.workspace_path
        ? (children.length ? (aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled ? 'integrate' : 'await_children') : 'execute')
        : 'prepare_workspace';
    const previous = deps.store.listRuns(task.id).at(-1);
    const run = task.state === 'failed'
      ? deps.store.insertRun({ taskId: task.id, parentRunId: previous?.id ?? null, trigger: 'retry' })
      : deps.store.openRun(task.id);
    deps.store.bumpEpoch(task.id);
    let current = deps.store.mustTask(task.id);
    gates.checkpoint(deps, current, run.id, 'before_runner_switch', latest?.stageIndex ?? 0, plan?.plan_hash ?? sha256('no-plan'));
    let workspace: { cwd: string; home: string } | undefined;
    if (current.workspace_path && current.home_path && nodeType !== 'understand') {
      const head = gitOk(current.workspace_path, ['rev-parse', 'HEAD'], current.home_path);
      workspace = deps.workspace.recover({ source: current.workspace_path, publicNumber: current.public_number,
        branch: current.branch, sha: head, epoch: current.lease_epoch, readOnly: current.task_kind === 'review' });
    }
    const next = task.state === 'failed'
      ? transitionTask(task.state, task.wait_reason, nodeType === 'understand' ? 'retry_understand' : nodeType === 'verify' ? 'retry_verify' : 'retry', task.autonomy_policy)
      : transitionTask(task.state, task.wait_reason, 'recover', task.autonomy_policy);
    const resumed = task.state === 'stopped' && nodeType === 'understand' ? transitionTask(next.state, next.waitReason, 'recover_understand', task.autonomy_policy)
      : task.state === 'stopped' && nodeType === 'verify' ? transitionTask(next.state, next.waitReason, 'recover_verify', task.autonomy_policy) : next;
    const queued = transitionTask(resumed.state, resumed.waitReason, 'requeue', task.autonomy_policy);
    for (const node of deps.store.nodes(task.id).filter((item) => item.status === 'active' || item.status === 'waiting')) {
      deps.store.patchNode(node.id, { status: 'pending', ended_at: null });
    }
    deps.store.patchNode(deps.store.nodeByType(task.id, nodeType).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
    deps.store.patchRun(run.id, { status: 'running', ended_at: null, end_reason: null });
    current = deps.store.systemPatch(task.id, { state: queued.state, wait_reason: queued.waitReason, runner_pref: target,
      selected_runner: target, resume_node: nodeType, stopping: 0, failure_json: null,
      ...(workspace ? { workspace_path: workspace.cwd, home_path: workspace.home } : {}) });
    gates.renewAuthorization(deps, current, run.id);
    deps.store.event({ taskId: task.id, runId: run.id, type: 'session.recovered',
      payload: { runner: target, checkpoint: latest?.kind ?? 'understand', summary: '从检查点恢复' } });
    deps.store.audit(body.runner ? 'session.runner_switch' : 'session.recover', '从检查点恢复会话', { taskId: task.id });
    await dispatch(deps, task.id, deps.store.mustTask(task.id).lease_epoch);
    return { status: 200, body: sessionView.getSession(deps, task.id) };
  });
}

export function isDrivingTask(deps: ControlPlaneDeps, taskId: string): boolean {
  return deps.drives.has(taskId);
}

/**
 * 创建后 1 分钟内改正工作项类型（FR-5.4，复核 F15）：只允许 v3 工作项、尚未公示计划、
 * 且类型映射后的`taskKind`与当前一致或可安全转换；改类型只影响之后的理解与执行。
 */
export async function changeWorkKind(deps: ControlPlaneDeps, ref: string, body: { expectedVersion: number; workKind: 'code' | 'review' | 'analysis'; mergeRequestIid?: number }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'session.work_kind', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.source_kind === 'task_card' || deps.store.database.get('SELECT 1 FROM parallel_lanes WHERE child_id=? UNION ALL SELECT 1 FROM parallel_plans WHERE root_id=?', task.id, task.id)) {
      throw new RdError(ErrorCodes.conflict, '任务卡阶段和并行分工的工作项类型已经固定');
    }
    if (Date.now() - Date.parse(task.created_at) > 60_000) throw new RdError(ErrorCodes.conflict, '只能在创建后 1 分钟内改正工作项类型');
    if (!['understanding', 'queued', 'waiting', 'running', 'review'].includes(task.state)) throw new RdError(ErrorCodes.conflict, '工作项已结束，不能改正类型');
    // 计划已公示时改正类型会作废旧计划：清空计划并回到理解阶段重新公示，避免用旧类型继续执行。
    const discardPlan = Boolean(task.plan_version_id);
    const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as { workspaceBackend?: string } : null;
    if (binding?.workspaceBackend !== 'sandbox') throw new RdError(ErrorCodes.validation, '只有 v3 工作项可以改正类型');
    const workKind = body.workKind;
    // 评审绑定的是 MR 头提交而不是项目基线，原地改正需要换基线并重新导入沙箱；
    // 因此涉及评审的改正一律拒绝，改为新建评审工作项。
    if (workKind === 'review' || task.work_kind === 'review') {
      throw new RdError(ErrorCodes.conflict, '评审工作项绑定的是 MR 头提交，不能与其他类型互相改正；请新建一个评审工作项');
    }
    // 改正类型后仍必须落在员工能力范围内（能力交集，不能靠改类型扩权）。
    const mode = workKind === 'analysis' ? (task.work_kind === 'analysis' ? task.analysis_mode ?? 'with_systems' : analysisModeFor(deps, task.project_id)) : null;
    const requiredSkill = workKind === 'code' ? 'code' : 'observe';
    const employee = deps.store.mustEmployee(task.employee_id);
    const configuration = await shared.configuration(deps, employee);
    if (mode === 'code_only' ? !configuration?.template.capabilityCeiling.includes('submit_report') :
      !shared.parseEmployeeSkills(employee.skills_json).includes(requiredSkill)) {
      throw new RdError(ErrorCodes.not_ready, `员工不具备${requiredSkill === 'code' ? '开发' : '观察分析'}能力，不能改正为该类型`);
    }
    const updated = deps.store.systemPatch(task.id, {
      analysis_mode: mode,
      work_kind: workKind, task_kind: workKind === 'code' ? 'coding' : 'review',
      ...(discardPlan ? { plan_version_id: null, state: 'understanding', wait_reason: null, checkpoint: 'understand' } : {}),
    });
    deps.store.event({ taskId: task.id, runId: null, type: 'session.work_kind_changed', payload: { summary: `工作项类型已改为${workKind === 'code' ? '开发' : '分析'}`, workKind } });
    deps.store.audit('task.work_kind', `工作项类型改为 ${workKind}`, { taskId: task.id });
    return { status: 200, body: overview.project(deps, updated.id) };
  });
}

export async function setKillSwitch(deps: ControlPlaneDeps, enabled: boolean, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'kill_switch', enabled }, async () => {
    deps.store.setSetting('kill_switch', enabled);
    if (enabled) {
      const active = deps.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting'])
        .filter((task) => task.autonomy_policy === 'v2_publish'
          ? task.state !== 'waiting' || Boolean(task.parent_task_id) || deps.store.children(task.id).length > 0 ||
            deps.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state))
          : ['understanding', 'running', 'verifying'].includes(task.state))
        .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
      for (const id of new Set(active.map((task) => task.root_task_id ?? task.id))) authority.fenceTreeRoot(deps, id);
      for (const task of active) {
        if (task.state === 'waiting' && task.wait_reason !== 'question' && task.wait_reason !== 'gate') continue;
        deps.store.bumpEpoch(task.id);
        deps.store.stopAttempts(task.id, 'kill_switch');
        deps.store.releaseSlot(task.id);
        const next = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
        const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
        if (run) deps.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'kill_switch' });
        deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 1 });
      }
      for (const task of active) await interrupt(deps, task.id);
      // 紧急停用：逐个回收沙箱并等待确认；未确认的保持写锁并显示为停止未完成（技术方案 9.3）。
      for (const task of active) await sandboxes.scheduleSandboxRelease(deps, task.id);
      for (const item of active) {
        const current = deps.store.mustTask(item.id);
        if (current.state !== 'stopped') continue;
        const unconfirmed = sandboxes.replacementBlocked(deps, current);
        deps.store.systemPatch(current.id, { stopping: unconfirmed ? 1 : 0 });
        if (!unconfirmed) sandboxes.releaseConfirmedTreeLock(deps, current);
      }
    }
    deps.store.audit('kill_switch', enabled ? '紧急停用' : '解除紧急停用', {});
    return { status: 200, body: { killSwitch: enabled } };
  });
}

function attemptTiming(task: TaskRow) {
  const { maxWallMs, spentMs, attemptTimeoutMs } = shared.budgetOf(task);
  return { deadlineAt: new Date(Date.now() + Math.max(1, maxWallMs - spentMs)).toISOString(),
    ...(attemptTimeoutMs && { attemptTimeoutMs }) };
}

export async function drive(deps: ControlPlaneDeps, taskId: string, epoch: number): Promise<void> {
  if (deps.store.mustTask(taskId).lease_epoch !== epoch) return;
  const controller = new AbortController();
  deps.controllers.set(taskId, controller);
  const started = Date.now();
  const budget = shared.budgetOf(deps.store.mustTask(taskId));
  const remaining = budget.maxWallMs - budget.spentMs;
  const timer = setTimeout(() => { deps.budgetAborts.set(taskId, 'wall_ms'); controller.abort(); }, Math.max(1, remaining));
  try {
    deps.budgetAborts.delete(taskId);
    if (remaining <= 0) {
      deps.budgetAborts.set(taskId, 'wall_ms');
      throw new Error('budget.exhausted');
    }
    await driveSteps(deps, taskId, epoch);
  } catch (error) {
    // Capture the timer marker before cloud-stop reconciliation can clear it. A
    // stalled remote cancellation may otherwise surface as `fenced` even though
    // the wall-clock budget timer was the original cause.
    const budgetAbortRequested = deps.budgetAborts.has(taskId);
    let task = deps.store.mustTask(taskId);
    if (task.lease_epoch !== epoch || !['understanding', 'running', 'verifying'].includes(task.state)) return;
    if (deps.state.shuttingDown && deps.state.p1Active) {
      const run = shared.boundP1Run(deps, task);
      if (run) {
        deps.store.atomic(() => stageP1RestartTask(deps, task, run.id));
        return;
      }
    }
    if (deps.state.shuttingDown && deps.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) return;
    if (error instanceof RemoteOutcomeUnknown) {
      deps.store.event({ taskId, runId: null, type: 'runner.connection_lost',
        payload: { summary: '运行器连接中断，等待租约与停止确认' } });
      return;
    }
    if (deps.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
      const stoppingEpoch = deps.store.bumpEpoch(taskId);
      try { await interrupt(deps, taskId); } catch { /* An unknown stop outcome retains the execution lock. */ }
      task = deps.store.mustTask(taskId);
      if (task.lease_epoch !== stoppingEpoch || !['understanding', 'running', 'verifying'].includes(task.state)) return;
    }
    // A budget gate is only valid after the execution has been confirmed stopped. If a remote
    // run's stop is still unconfirmed after `interrupt()`, fall through to the existing failure
    // path (task failed, stopping retained) instead of opening a gate.
    if (deps.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
      deps.budgetAborts.delete(taskId);
    }
    // Budget exhaustion is handled only after the execution has been confirmed stopped.
    const budgetDimension = task.autonomy_policy === 'v2_publish' ? deps.budgetAborts.get(taskId) : undefined;
    deps.budgetAborts.delete(taskId);
    let budgetExhausted = false;
    if (budgetDimension) {
      const currentBudget = shared.budgetOf(deps.store.mustTask(taskId));
      const rule = currentGatePolicy(deps.store).rules.find((item) => item.id === 'budget_exceed');
      const maxExtensions = typeof rule?.params.maxExtensions === 'number' && Number.isFinite(rule.params.maxExtensions) ? rule.params.maxExtensions : 0;
      budgetExhausted = rule?.level === 'forbid' || (currentBudget.budgetExtensions ?? 0) >= maxExtensions;
      if (!budgetExhausted) {
        deps.store.stopAttempts(taskId, 'budget_exceeded');
        const activeNode = deps.store.nodes(taskId).find((node) => node.status === 'active');
        if (activeNode) deps.store.patchNode(activeNode.id, { status: 'waiting', ended_at: null });
        const open = deps.store.listRuns(taskId).find((item) => item.ended_at === null);
        if (open) {
          const phase = task.checkpoint.startsWith('verify') ? 'verify' as const : 'execute' as const;
          try {
            openPlatformGate({
              store: deps.store, task, runId: open.id,
              action: { kind: 'budget', dimension: budgetDimension, limit: nextBudgetLimit(currentBudget, budgetDimension) },
              ruleIds: ['budget_exceed'], phase,
              checkpoint: () => gates.checkpoint(deps, deps.store.mustTask(taskId), open.id, 'before_gate', phase === 'verify' ? 3 : 2),
            });
            return;
          } catch { budgetExhausted = true; }
        }
      }
    }
    deps.store.stopAttempts(taskId, 'runtime_failure');
    deps.store.releaseSlot(taskId);
    // 失败关闭也要回收工作沙箱；候选检测拒绝时保留沙箱供返工（技术方案 7.1）。
    // 未确认时保持 release_unconfirmed 并保留写锁，由调度器重试。
    const activeParallel = error instanceof RuntimeFailure && parallel.isModelPause(error.code) && deps.store.database.get(
      'SELECT 1 FROM parallel_plans WHERE root_id=?', task.id);
    const keepForRework = activeParallel || deps.store.artifacts(taskId).some((item) => item.kind === 'candidate_rejected');
    if (!keepForRework) void sandboxes.scheduleSandboxRelease(deps, taskId).catch(() => undefined);
    const next = transitionTask(task.state, task.wait_reason, 'runtime_fail', task.autonomy_policy);
    // Only the wall-clock/model budget timer is a platform execution timeout. A controller can
    // also be aborted by a rolling deployment, an explicit pause, or an authorization fence.
    // Those paths must keep their own recovery state and must never be shown as
    // "执行超过剩余预算".
    const budgetAbort = Boolean(budgetDimension) || budgetAbortRequested;
    const code = budgetExhausted ? 'budget_exhausted' : budgetAbort ? 'execution_timeout' : error instanceof shared.IntegrationConflict ? 'integration_conflict' : error instanceof RdError || error instanceof ReviewReportError || error instanceof RuntimeFailure ? error.code : 'execution_failed';
    log.warn('attempt_failed', { taskId, code, error: errorSummary(error) });
    // Y1-10: a task binding to older platform rules cannot be retried in place, because the
    // retried attempt would run under different platform rules than the frozen plan.
    const needsNewSession = code === 'runtime_task_configuration_changed';
    const failure = { code, message: budgetExhausted ? '预算已耗尽，需要新会话授权' : budgetAbort ? '执行超过剩余预算，已停止' : error instanceof shared.IntegrationConflict ? '子会话集成存在冲突' : error instanceof ReviewReportError || error instanceof RuntimeFailure || error instanceof ObservationFailure || error instanceof AnalysisReportFailure ? error.message : '执行失败；已保留上下文，可修复配置后重试', retryable: budgetExhausted || needsNewSession ? false : true, recoveryAction: budgetExhausted || needsNewSession ? 'new_session' : 'retry', checkpoint: task.checkpoint,
      ...(error instanceof shared.IntegrationConflict ? { paths: error.paths } : {}) };
    if (parallel.isModelPause(code) && parallel.canSplit(deps.store, task)) {
      log.warn('parallel.paused', { rootTaskId: taskId, reason: 'model_unavailable', lanes: deps.store.children(taskId).length });
      deps.store.event({ taskId, runId: null, type: 'parallel.paused', payload: { reason: 'model_unavailable', summary: '牵头模型暂不可用，新的分路已暂停' } });
    }
    if (error instanceof shared.IntegrationConflict && deps.store.database.get('SELECT 1 FROM parallel_plans WHERE root_id=?', taskId)) {
      const summary = '合并冲突：' + error.paths.length + ' 个文件，已退回牵头员工处理';
      deps.store.atomic(() => {
        log.warn('parallel.conflict', { rootTaskId: taskId, reason: 'integration_conflict', lanes: deps.store.children(taskId).length });
        deps.store.addInput(taskId, 'parallel_conflict', JSON.stringify({ type: 'parallel_conflict', paths: error.paths, summary }));
        deps.store.event({ taskId, runId: null, type: 'parallel.conflict', payload: { paths: error.paths, summary } });
      });
    }
    shared.endRun(deps, taskId, 'failed', code);
    const failed = deps.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason, failure_json: JSON.stringify(failure),
      stopping: sandboxes.replacementBlocked(deps, task) ? 1 : 0 });
    if (!sandboxes.replacementBlocked(deps, failed)) sandboxes.releaseConfirmedTreeLock(deps, failed);
    onSessionSettled(deps, taskId);
    deps.store.event({ taskId, runId: null, type: 'task.updated', payload: { summary: failure.message, code } });
  } finally {
    clearTimeout(timer);
    if (deps.controllers.get(taskId) === controller) deps.controllers.delete(taskId);
    const fresh = deps.store.mustTask(taskId);
    const spent = shared.budgetOf(fresh);
    spent.spentMs += Date.now() - started;
    const settled = deps.store.systemPatch(taskId, { budget_json: JSON.stringify(spent) });
    if (settled.source_kind === 'im_wps' && settled.state === 'waiting') {
      if (settled.wait_reason === 'gate') {
        const gate = deps.store.gates(taskId).find((item) => item.state === 'pending' && item.epoch === settled.lease_epoch);
        if (gate) deps.store.automation.enqueue(settled, 'gate.opened', gate.id, '需要人工确认', { gateId: gate.id });
      } else if (settled.wait_reason === 'question') {
        const human = deps.store.openHumanOf(taskId, 'question');
        if (human) deps.store.automation.enqueue(settled, 'question.asked', String(settled.version), '需要澄清', JSON.parse(human.payload_json) as unknown);
      }
    }
  }
}

/** Accumulates server-metered model cost and aborts the attempt when its cost budget is exceeded. */
function meterModelCost(deps: ControlPlaneDeps, taskId: string, modelCostMilli: number): void {
  const task = deps.store.mustTask(taskId);
  if (task.autonomy_policy !== 'v2_publish') return;
  const budget = shared.budgetOf(task);
  budget.spentModelCostMilli = (budget.spentModelCostMilli ?? 0) + Math.max(0, Math.round(modelCostMilli));
  budget.costUnknown = false;
  deps.store.systemPatch(taskId, { budget_json: JSON.stringify(budget) });
  if (!deps.budgetAborts.has(taskId) && budgetExceeded(budget).includes('model_cost')) {
    deps.budgetAborts.set(taskId, 'model_cost');
    deps.controllers.get(taskId)?.abort();
  }
}

/** 告警排查的定位信息：编号来自入站，系统只取本项目登记过的，名称随登记记录给出。 */
function alertInput(deps: ControlPlaneDeps, task: TaskRow): { alert?: { alertId: string; systemId?: string; systemName?: string } } {
  const target = task.target_json ? WorkTarget.safeParse(JSON.parse(task.target_json)) : undefined;
  if (!target?.success || target.data.type !== 'alert') return {};
  const { externalId, systemId } = target.data;
  const system = systemId ? deps.store.v3.systemsForProject(task.project_id).find((item) => item.id === systemId) : undefined;
  return { alert: { alertId: externalId, ...(system ? { systemId: system.id, systemName: system.name } : {}) } };
}

function runtimeSnapshot(deps: ControlPlaneDeps, task: TaskRow, plan?: PlanRow): AttemptContext['snapshot'] {
  const project = shared.projectSnapshot(deps, task);
  const environment = (project as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? shared.environment(deps);
  const currentEnvironment = shared.environment(deps);
  const desktopPilot = hasDesktopMap(deps.store, task.id);
  const diffOnly = isDiffOnlyCard(task) || desktopPilot;
  const analysisCard = task.work_kind === 'analysis' && task.analysis_mode === 'code_only' && task.source_kind === 'task_card'
    ? CardSource.parse(JSON.parse(task.source_ref_json)) : undefined;
  const onboarding = isOnboardingCard(analysisCard);
  const intake = Boolean(analysisCard?.intakeRef);
  const authorization = task.autonomy_policy === 'v2_publish' && plan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : undefined;
  const position = taskPosition(deps.store, task);
  const previousReport = task.task_kind === 'review' ? deps.store.artifacts(task.id).find((item) => item.kind === 'report' && item.base_sha === task.base_sha && item.delivery_version < task.delivery_version) : undefined;
  const inputs = deps.store.inputs(task.id);
  // Group notes (including old rows) and proposed changes stay on the timeline.
  // Only an explicit decision can put user feedback into a new attempt.
  const notes: unknown[] = inputs.filter(item => ['gate_approved', 'approved_scope', 'source_report', 'gate_rejected', 'parallel_conflict', 'parallel_context'].includes(item.kind));
  const requirement = groupRequirementOf(task);
  const goal = plan?.goal ?? requirement?.goal.text ?? task.goal;
  if (requirement) notes.push({ kind: 'group_requirement', acceptance: requirement.acceptance,
    ...(goal !== requirement.goal.text && { goal: requirement.goal.text }) });
  return {
    // Published v2 plans are authorized for execution, not v1 confirmations.
    goal, planHash: plan?.plan_hash ?? null, planConfirmed: plan?.status === 'confirmed' || (task.autonomy_policy === 'v2_publish' && plan?.status === 'published'),
    allowedPaths: authorization?.allowedPaths ?? (plan ? JSON.parse(plan.allowed_paths_json) as string[] : task.child_scope_json ? JSON.parse(task.child_scope_json) as string[] : []), answers: deps.store.answers(task.id),
    delivery: plan ? plan.delivery as DeliveryKind : null, publicNumber: task.public_number,
    taskKind: task.task_kind, workKind: task.work_kind, baseSha: task.base_sha ?? undefined,
    configBinding: task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : undefined,
    plan: plan ? { goal: plan.goal, context: JSON.parse(plan.context_json) as Record<string, unknown>, stages: JSON.parse(plan.stages_json) as PlanDraft['stages'],
      acceptance: JSON.parse(plan.acceptance_json) as string[], allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
      forbidden: JSON.parse(plan.forbidden_json) as string[], delivery: plan.delivery as DeliveryKind,
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
      children: (JSON.parse(plan.extras_json) as { children?: ChildSessionRequest[] }).children ?? [] } : undefined,
    notes, rework: inputs.filter(item => item.kind === 'review'),
    previousReport: previousReport ? { source: 'untrusted_previous_report', deliveryVersion: previousReport.delivery_version, reportHash: previousReport.sha256, report: JSON.parse(previousReport.data_json) as ReviewReport } : undefined,
    ...(desktopPilot ? { desktopPilot: true as const } : {}),
    failureEvidence: { ...(desktopPilot ? { desktop: desktopFeedback(deps, task) } : {}), evidence: deps.store.latestEvidence(task.id) ?? null, failure: task.failure_json ? JSON.parse(task.failure_json) as unknown : null },
    memories: deps.store.knowledge.frozenMemories(task.id).map(({ id, revision, text }) => ({ id, revision, text })),
    skills: (JSON.parse(task.skill_set_json) as FrozenSkill[]).map((item) => deps.skillCatalog.load(item)),
    // v3 分析 / 发布：把登记系统（只含 id、类别、名称）放进任务输入，模型才能选择 systemId。
    ...(task.work_kind === 'analysis' || task.work_kind === 'release' ? {
      ...(task.work_kind === 'analysis' ? { analysisMode: task.analysis_mode ?? 'with_systems' } : {}),
      ...(onboarding ? { onboarding: true as const } : {}),
      ...(intake ? { intake: true as const } : {}),
      systems: task.analysis_mode === 'code_only' ? [] : deps.store.v3.systemsForProject(task.project_id)
        .filter((system) => system.kind === 'monitor' || system.kind === 'log')
        .map((system) => ({ id: system.id, kind: system.kind, name: system.name })),
      ...alertInput(deps, task),
    } : {}),
    // v3 发布：非生产发布环境清单（只含 id、名称、目标分支）；生产目标不出现。
    ...(task.work_kind === 'release' ? {
      deployTargets: deps.store.v3.deployTargets(task.project_id)
        .map((row) => deployTargetOf(row))
        .filter((target) => target.class === 'nonprod')
        .map((target) => ({ id: target.id, name: target.name, ref: target.trigger.ref })),
    } : {}),
    // K1 只读知识：命中项作为不可信数据进入任务输入（不能改变权限与闸门）。
    knowledge: memory.knowledgeHits(deps, task),
    ...((() => {
      const ct = (JSON.parse(project.settings_json || '{}') as { conventionsText?: unknown }).conventionsText;
      return typeof ct === 'string' && ct.trim() ? { conventionsText: ct.trim() } : {};
    })()),
    environmentCapabilities: environment.capabilities.filter((capability) => currentEnvironment.capabilities.includes(capability) && (!authorization || authorization.capabilities.includes(capability)) &&
      (position?.position !== 'repair' || position.ceiling.includes(capability)) &&
      (!(onboarding || intake) || capability === 'read_code' || capability === 'submit_report') &&
      (!diffOnly || !['publish_branch', 'create_mr'].includes(capability)) &&
      (!task.read_only_reason || !['edit_code', 'run_tests', 'publish_branch', 'create_mr'].includes(capability))),
    ...(position?.position === 'repair' ? {intakeRepair:true as const} : {}),
    ...(position?.writablePaths ? { positionWritablePaths: position.writablePaths } : {}),
    ...(task.autonomy_policy === 'v2_publish' ? { publisherCapabilities: onboarding || intake || diffOnly || position?.position === 'repair' || task.trial || task.read_only_reason || task.parent_task_id ? [] :
      environment.capabilities.filter(capability => currentEnvironment.capabilities.includes(capability) && (!position || position.ceiling.includes(capability))) } : {}),
    protectedPaths: [...new Set([...JSON.parse(project.protected_paths_json) as string[], ...environment.protectedPaths, ...currentEnvironment.protectedPaths, ...(authorization?.protectedPaths ?? [])])],
    commands: !onboarding && !intake && environment.dependencyPolicy === 'approved_commands' && currentEnvironment.dependencyPolicy === 'approved_commands' ? (JSON.parse(project.commands_json) as ProjectCommand[]).filter((command) => !authorization || authorization.commands.includes(command.id)) : [],
    ...(task.autonomy_policy === 'v2_publish' ? {
      autonomyPolicy: task.autonomy_policy,
      authorization,
      gateDecisions: {
        approved: deps.store.gates(task.id).filter((gate) => gate.epoch === task.lease_epoch && ['approved', 'approved_with_changes'].includes(gate.state) &&
          (JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[] }).ruleIds.every((ruleId) =>
            currentGatePolicy(deps.store).rules.find((rule) => rule.id === ruleId)?.level !== 'forbid')).map((gate) => gate.action_digest),
        rejected: deps.store.gates(task.id).filter((gate) => gate.epoch === task.lease_epoch && gate.state === 'rejected').map((gate) => gate.action_digest),
      },
      migrationDirs: (JSON.parse(project.settings_json) as { migrationDirs?: string[] }).migrationDirs ?? [],
    } : {}),
  };
}

async function driveSteps(deps: ControlPlaneDeps, taskId: string, epoch: number): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    const task = deps.store.mustTask(taskId);
    if (task.lease_epoch !== epoch) return;
    if (task.state === 'understanding') {
      await runUnderstand(deps, freezeLaneInputs(deps, task));
      continue;
    }
    if (task.state === 'running') {
      const node = deps.store.nodes(task.id).find((item) => item.status === 'active');
      if (!node) return;
      if (node.type === 'prepare_workspace') {
        await prepare(deps, task, node.id);
        continue;
      }
      if (node.type === 'execute') {
        const deferred = await runExecute(deps, task, node.id);
        if (deferred) return;
        continue;
      }
      if (node.type === 'await_children') {
        const children = deps.store.children(task.id);
        if (!children.length || !aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled) return;
        transitionTask(task.state, task.wait_reason, 'children_settled', task.autonomy_policy);
        deps.store.atomic(() => {
          deps.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
          deps.store.patchNode(deps.store.nodeByType(task.id, 'integrate').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
        });
        continue;
      }
      if (node.type === 'integrate') {
        team.integrateChildren(deps, task, node.id);
        continue;
      }
      return;
    }
    if (task.state === 'verifying') {
      await runVerify(deps, task);
      continue;
    }
    return;
  }
}

async function runUnderstand(deps: ControlPlaneDeps, task: TaskRow): Promise<void> {
  const run = deps.store.openRun(task.id);
  const node = deps.store.nodeByType(task.id, 'understand');
  const runner = task.autonomy_policy === 'v2_publish' && task.selected_runner === 'cloud' ? deps.remoteRunner : deps.localRunner;
  const resumable = runner.kind === 'cloud' ? resumableHandle(deps, task, node.id) : undefined;
  const attempt = resumable ? deps.store.mustAttempt(resumable.attempt_id) : deps.store.insertAttempt({
    taskId: task.id, runId: run.id, nodeId: node.id, kind: 'agent', epoch: task.lease_epoch,
    ...(task.autonomy_policy === 'v2_publish' ? { location: runner.kind, runnerId: runner.id } : {}) });
  deps.store.systemPatch(task.id, { checkpoint: 'understand' });
  const ask = (questions: StoredQuestion[], title: string) => {
    deps.store.finishAttempt(attempt.id, 'exited', 'ask');
    deps.store.patchNode(node.id, { status: 'waiting', ended_at: null });
    enterWait(deps, task.id, 'ask');
    deps.store.openHuman(task.id, 'question', { title, questions });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'question.asked', payload: { questions, runId: run.id, summary: '提出澄清问题' } });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'question', summary: title } });
  };
  const clarification = await reproduce(deps, task);
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  if (clarification) return ask([clarification], '请补充 Studio 复现条件');
  const project = shared.projectSnapshot(deps, task);
  const place = deps.workspace.readView({ repoPath: sandboxes.childInputRepository(deps, task, project), publicNumber: task.public_number, baseSha: task.base_sha! });
  const rememberEnabled = await memory.canRemember(task);
  // v3：理解阶段只读访问沙箱；提供方不可用时在模型回合前失败关闭。
  const sandbox = await sandboxes.attemptSandbox(deps, task);
  const review = await reviewRuntime(deps, task);
  const context: AttemptContext = {
    attemptId: attempt.id,
    taskId: task.id,
    runId: run.id,
    epoch: task.lease_epoch,
    nodeType: 'understand',
    cwd: place.cwd, home: place.home,
    ...attemptTiming(task),
    signal: deps.controllers.get(task.id)?.signal,
    meter: (input) => meterModelCost(deps, task.id, input.modelCostMilli),
    modelBudgetBlocked: () => deps.budgetAborts.get(task.id) === 'model_cost',
    gatePolicy: currentGatePolicy(deps.store),
    onLoadReceipt: (receipt) => { authority.assertEpoch(deps, task.id, task.lease_epoch); deps.store.saveRuntimeReceipt(task.id, attempt.id, receipt); },
    onToolActivity: (activity) => recordToolActivity(deps, task.id, run.id, activity),
    onModelUsage: (usage) => recordModelUsage(deps, task.id, run.id, usage),
    onDesktopReceipt: desktopReceipt(deps, task, attempt.id, 'understand'),
    onContextCompacted: (event) => recordContextCompaction(deps, task.id, run.id, event),
    ...(rememberEnabled ? { remember: (text: string, scope: 'project' | 'employee', callId: string) => memory.remember(deps, task, run.id, text, scope, callId) } : {}),
    snapshot: runtimeSnapshot(deps, deps.store.mustTask(task.id)),
    fence: (epoch) => authority.assertEpoch(deps, task.id, epoch),
    ...((task.work_kind === 'analysis' && task.analysis_mode !== 'code_only') || task.work_kind === 'release' ? { observe: systems.observeRuntime(deps, task) } : {}),
    ...(review ? { review } : {}),
  };
  if (sandbox) sandboxes.attachSandboxContext(deps, context, sandbox);
  if (runner.kind === 'local') {
    const files = context.workspaceBackend ?? localWorkspaceBackend(context);
    const issue = context.snapshot.intakeRepair && !context.workspaceBackend
      ? assertIntakeTask(deps.store.database, task) : undefined;
    const locations = issue && context.snapshot.positionWritablePaths
      ? await issueLocations(files, context.snapshot.positionWritablePaths, issue.title + '\n' + issue.description) : undefined;
    context.snapshot.repoMap = await buildRepoMap(files, locations);
    context.fence(context.epoch);
    context.signal?.throwIfAborted();
  }
  const group = groupTeamOf(task);
  if (group) await parallel.attachGroupPlanning(deps, task, context);
  const soloRepair = context.snapshot.intakeRepair;
  const proposal = !soloRepair && !group && !task.parent_task_id && task.work_kind === 'code' && !task.read_only_reason && task.autonomy_policy === 'v2_publish'
    && runner.kind === 'local' && deps.store.v3.teamMembers(task.id).filter(m => m.role === 'member' && !m.member_task_id).length >= 2
    ? parallel.parallelProposal(deps, task) : undefined;
  if (!soloRepair) team.attachTeamToolkit(deps, context, task, proposal?.propose);
  release.attachReleaseToolkit(deps, context, task);
  const result = resumable ? await deps.remoteRunner.resume(context, resumable.id)
    : await (task.autonomy_policy === 'v2_publish' ? runner : deps.runtime).run(context);
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  if (result.type === 'ask') {
    const trustedRuntime = runner.kind === 'cloud' ? deps.remoteRunner.client instanceof FakeRemoteClient : deps.runtime instanceof FakeRuntime;
    const questions = result.questions.slice(0, 3).map((question) =>
      (trustedRuntime ? platformQuestion(question) : undefined) ?? untrustedQuestion(question));
    return ask(questions, '需要你澄清');
  }
  if (result.type !== 'plan') throw new RdError(ErrorCodes.unauthorized_action, '理解阶段不能改代码或提交交付');
  deps.store.finishAttempt(attempt.id, 'exited', 'plan');
  let draft = { ...result.plan };
  const desktopTask = hasDesktopMap(deps.store, task.id);
  if (desktopTask) draft.delivery = 'diff';
  if (isDiffOnlyCard(task) && (draft.delivery === 'push' || draft.delivery === 'merge_request')) draft.delivery = 'diff';
  // The worker only proposes a diff. Freely supplied model plans cannot grant publication.
  if (soloRepair && !task.parent_task_id && draft.delivery === 'diff' && authority.intakeForTask(task)?.repairTarget === 'ezone-review')
    draft.delivery = 'merge_request';
  delete draft.parallel;
  const acceptedParallel = desktopTask ? undefined : context.resolveDelegation?.(draft) ?? proposal?.finish(draft.allowedPaths);
  if (desktopTask || soloRepair || proposal || group) delete draft.children;
  if (acceptedParallel) draft = { ...draft, parallel: acceptedParallel, children: acceptedParallel.lanes.map(lane => ({
    childKey: lane.key, goal: lane.subject, allowedPaths: lane.writeScopes, dependsOn: lane.dependsOn, runnerPref: 'local',
  })) };
  if (task.parent_task_id) {
    if (draft.children?.length) throw new RdError(ErrorCodes.unauthorized_action, '子会话不能继续拆分');
    const scope = JSON.parse(task.child_scope_json ?? '[]') as string[];
    if (draft.allowedPaths.some((path) => !pathWithin(path.endsWith('/**') ? path.slice(0, -3) : path, scope))) {
      throw new RdError(ErrorCodes.unauthorized_action, '子会话计划超出分配范围');
    }
    draft = { ...draft, delivery: 'diff' };
  } else if (draft.children?.length) {
    try {
      validateChildSessions({ allowedPaths: draft.allowedPaths, depth: 0, isChild: false }, draft.children);
      const project = deps.store.mustProject(task.project_id);
      if ((JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true &&
        draft.children.some((child) => child.runnerPref === 'cloud')) throw new Error('cloud_not_allowed');
      if (task.read_only_reason) throw new Error('assumptions_not_confirmed');
    } catch (error) {
      if (group) throw error;
      deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.children_rejected', payload: { summary: '子会话范围或运行器不符合约束，继续单线程执行' } });
      draft = { ...draft, children: [], parallel: undefined };
    }
  }
  // X4 fix: unmatchable acceptance mappings are rejected here for non-DSH/API paths as well;
  // the DSH tool gateway rejects them earlier so the model can correct the plan in-turn.
  const mappingProblem = acceptanceMappingProblem(draft.acceptance, draft.acceptanceChecks,
    (runtimeSnapshot(deps, task).commands ?? []).map((command) => command.id));
  if (mappingProblem) throw new RdError(ErrorCodes.validation, mappingProblem);
  const plan = insertDraft(deps, task, draft);
  deps.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
  const awaitNode = deps.store.nodeByType(task.id, 'await_plan_approval');
  if (task.autonomy_policy === 'v2_publish') {
    const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : null;
    if (!binding) throw new RdError(ErrorCodes.not_ready, '员工配置尚未编译');
    const configuration = await loadEmployeeConfiguration(binding.bundlePath);
    if (configuration.manifest.bundleHash !== binding.bundleHash) throw new RdError(ErrorCodes.unauthorized_action, '员工配置摘要不一致');
    const snapshot = runtimeSnapshot(deps, task, plan);
    const budget = shared.budgetOf(deps.store.mustTask(task.id));
    const parent = task.parent_task_id ? deps.store.mustTask(task.parent_task_id) : undefined;
    const parentPlan = parent?.plan_version_id ? deps.store.getPlan(parent.plan_version_id) : undefined;
    const parentAuthorization = parentPlan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(parentPlan.authorization_json)) : undefined;
    // Agent capabilities are separate from platform publisher authority.
    const proposed = AuthorizationSnapshot.parse({
      schemaVersion: 1, taskKind: task.task_kind, planHash: plan.plan_hash, epoch: task.lease_epoch,
      capabilities: snapshotCapabilities(task.task_kind, configuration.template.capabilityCeiling, snapshot.environmentCapabilities ?? [],
        ...(parentAuthorization ? [parentAuthorization.capabilities] : [])),
      allowedPaths: draft.allowedPaths, protectedPaths: snapshot.protectedPaths ?? [],
      commands: task.task_kind === 'review' ? [] : (snapshot.commands ?? []).map((command) => command.id)
        .filter((id) => !parentAuthorization || parentAuthorization.commands.includes(id)),
      networkAllow: [], budget: { maxWallMs: budget.maxWallMs, maxModelCostMilli: budget.maxModelCostMilli ?? 0, maxRetries: budget.maxVerifyFails },
      gatePolicyVersion: currentGatePolicy(deps.store).version, approvedGateIds: [],
    });
    const authorization = task.read_only_reason === 'question_timeout' ? degradeSnapshotReadOnly(proposed, 'question_timeout') : proposed;
    const split = draft.parallel;
    const extras = { riskyActions: draft.riskyActions ?? [], assumptions: draft.assumptions ?? [], apiChanges: draft.apiChanges ?? [], children: draft.children ?? [],
      ...(split ? { parallel: split } : {}) };
    const laneOwners = new Map<string, shared.PreparedSession>();
    for (const lane of split?.lanes ?? []) {
      const prepared = await prepareSession(deps, { goal: lane.subject, taskKind: 'coding', workKind: 'code', requestId: 'child:' + task.id + ':' + lane.key,
        employeeId: lane.ownerEmployeeId, projectId: task.project_id }, { assignment: { via: 'explicit', employeeId: lane.ownerEmployeeId }, runnerPref: 'local', rootTaskId: task.id });
      laneOwners.set(lane.key, prepared);
    }
    authority.assertEpoch(deps, task.id, task.lease_epoch);
    const childIds: string[] = [];
    deps.store.atomic(() => {
      deps.store.publishPlan(plan.id, authorization, extras);
      deps.store.patchNode(awaitNode.id, { status: 'skipped', ended_at: new Date().toISOString() });
      const next = transitionTask(task.state, task.wait_reason, 'publish_plan', task.autonomy_policy);
      deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, plan_version_id: plan.id });
      gates.checkpoint(deps, deps.store.mustTask(task.id), run.id, 'plan_published', 0, plan.plan_hash);
      deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.published', payload: { planId: plan.id, planHash: plan.plan_hash, summary: `计划分 ${draft.stages.length} 步，按 ${draft.acceptance.length} 项条件验收。`, riskyActions: extras.riskyActions, assumptions: extras.assumptions } });
      if (extras.children.length) {
        deps.store.convertToTree(task.id);
        const budget = shared.budgetOf(deps.store.mustTask(task.id));
        const share = Math.max(1, Math.floor((budget.maxWallMs - budget.spentMs) / (extras.children.length + 1)));
        const cost = Math.floor((budget.maxModelCostMilli ?? 0) / (extras.children.length + 1));
        deps.store.systemPatch(task.id, { budget_json: JSON.stringify({ ...budget, maxWallMs: budget.spentMs + share, maxModelCostMilli: cost }) });
        const projectSnapshot = shared.projectSnapshot(deps, task);
        const frozenEnvironment = (projectSnapshot as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? shared.environment(deps);
        const employee = { ...deps.store.mustEmployee(task.employee_id), active_revision_id: task.revision_id };
        const rootKnowledge = deps.store.knowledgeSnapshots.forTask(task.id);
        if (!rootKnowledge) throw new RdError(ErrorCodes.conflict, '根会话知识快照缺失');
        const prepared: shared.PreparedSession = { employee, project: projectSnapshot, environment: frozenEnvironment, configuration,
          baseSha: task.base_sha!, knowledge: rootKnowledge.snapshot };
        const taskIds = split ? parallel.recordPlan(deps.store, task, split, plan.plan_hash, laneOwners) : null;
        for (const child of extras.children) {
          const lane = split?.lanes.find(l => l.key === child.childKey);
          const owner = laneOwners.get(child.childKey);
          const frozen = owner ? { ...prepared, employee: owner.employee, configuration: owner.configuration } : prepared;
          const body: shared.InsertSessionBody = { goal: child.goal, employeeId: frozen.employee.id, projectId: task.project_id,
            taskKind: task.task_kind, ...(deps.state.p1Active || lane ? { workKind: 'code' as const } : {}), requestId: `child:${task.id}:${child.childKey}` };
          const inserted = insertPreparedSession(deps, body, body, frozen, { assignment: { employeeId: frozen.employee.id, via: 'explicit' }, sandboxRequired: Boolean(lane),
            runnerPref: deps.state.p1Active ? 'local' : child.runnerPref, sourceKind: 'parent', sourceRef: { dependsOn: JSON.stringify(child.dependsOn) },
            ...(deps.state.p1Active ? { p1Start: { traceId: task.trace_id } } : {}),
            parentTaskId: task.id, rootTaskId: task.root_task_id ?? task.id, childKey: child.childKey, childScope: child.allowedPaths,
            trial: Boolean(task.trial), budget: { maxWallMs: share, maxModelCostMilli: cost, maxRetries: budget.maxVerifyFails } });
          if (lane && taskIds) parallel.linkLane(deps.store, task, lane, inserted, taskIds.get(lane.key)!);
          if (deps.state.p1Active) {
            p1RunAuthority(deps.store.database, task.id, run.id);
            bindP1Child(deps.store.database, task, run.id, inserted, deps.store.openRun(inserted.id).id, child);
          }
          childIds.push(inserted.id);
        }
        deps.store.event({ taskId: task.id, runId: run.id, type: 'children.created', payload: { count: childIds.length, summary: '已创建并行子会话' } });
      }
      if (task.read_only_reason === 'question_timeout' && task.task_kind === 'coding') {
        const question = platformQuestion(CONFIRM_ASSUMPTIONS_QUESTION)!;
        deps.store.patchNode(node.id, { status: 'waiting', ended_at: null });
        const waiting = transitionTask(next.state, next.waitReason, 'ask', task.autonomy_policy);
        deps.store.systemPatch(task.id, { state: waiting.state, wait_reason: waiting.waitReason });
        deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
        deps.store.openHuman(task.id, 'question', { title: '确认超时假设', questions: [question] });
        deps.store.event({ taskId: task.id, runId: run.id, type: 'question.asked', payload: { questions: [question], summary: '写入前需要确认假设' } });
        deps.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'question', summary: '确认超时假设' } });
      } else {
        deps.store.patchNode(deps.store.nodeByType(task.id, 'prepare_workspace').id, { status: 'active', started_at: new Date().toISOString() });
      }
    });
    if (childIds.length) {
      if (deps.state.p1Active) await team.reconcileP1Children(deps);
      else {
        await Promise.all(childIds.map((id) => dispatch(deps, id, deps.store.mustTask(id).lease_epoch)));
        await dispatchQueued(deps);
      }
    }
    return;
  }
  deps.store.patchNode(awaitNode.id, { status: 'waiting', started_at: new Date().toISOString(), ended_at: null });
  enterWait(deps, task.id, 'draft_plan', { plan_version_id: plan.id });
  deps.store.openHuman(task.id, 'plan', { title: '确认执行计划', planId: plan.id });
  deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.drafted', payload: { planId: plan.id, planHash: plan.plan_hash, summary: '已提出执行计划' } });
  deps.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'plan', summary: '确认执行计划' } });
}

async function prepare(deps: ControlPlaneDeps, task: TaskRow, nodeId: string): Promise<void> {
  const project = shared.projectSnapshot(deps, task);
  const run = deps.store.openRun(task.id);
  deps.store.systemPatch(task.id, { checkpoint: 'prepare' });
  const attempt = deps.store.insertAttempt({ taskId: task.id, runId: run.id, nodeId, kind: 'worker', epoch: task.lease_epoch });
  if (task.task_kind !== 'review' && !deps.store.acquireWriteLock(task.id, attempt.id)) {
    deps.store.finishAttempt(attempt.id, 'exited', 'lock');
    enterWait(deps, task.id, 'block');
    deps.store.openHuman(task.id, 'resource', { title: '项目写锁被占用', message: '同一项目同时只允许一个写任务' });
    return;
  }
  const repoPath = sandboxes.childInputRepository(deps, task, project);
  const place = task.task_kind === 'review' ? deps.workspace.readView({ repoPath, publicNumber: task.public_number, baseSha: task.base_sha! }) : deps.workspace.prepare({ repoPath, publicNumber: task.public_number, branch: task.branch, baseSha: task.base_sha! });
  deps.store.atomic(() => {
    deps.store.finishAttempt(attempt.id, 'exited', 'prepared');
    deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.patchNode(deps.store.nodeByType(task.id, deps.store.children(task.id).length ? 'await_children' : 'execute').id,
      { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    deps.store.systemPatch(task.id, { workspace_path: place.cwd, home_path: place.home, base_sha: place.baseSha });
    gates.checkpoint(deps, deps.store.mustTask(task.id), run.id, 'stage_done', 1);
    deps.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary: '已准备隔离工作区', stage: 'prepare', runId: run.id } });
  });
}

async function runExecute(deps: ControlPlaneDeps, task: TaskRow, nodeId: string): Promise<boolean> {
  const fresh = deps.store.mustTask(task.id);
  const run = deps.store.openRun(fresh.id);
  const plan = shared.currentPlan(deps, fresh);
  const runner = fresh.autonomy_policy === 'v2_publish' && fresh.selected_runner === 'cloud' ? deps.remoteRunner : deps.localRunner;
  const resumable = runner.kind === 'cloud' ? resumableHandle(deps, fresh, nodeId) : undefined;
  const attempt = resumable ? deps.store.mustAttempt(resumable.attempt_id) : deps.store.insertAttempt({
    taskId: fresh.id, runId: run.id, nodeId, kind: 'agent', epoch: fresh.lease_epoch,
    ...(fresh.autonomy_policy === 'v2_publish' ? { location: runner.kind, runnerId: runner.id } : {}) });
  if (fresh.task_kind !== 'review' && !deps.store.acquireWriteLock(fresh.id, attempt.id)) {
    deps.store.finishAttempt(attempt.id, 'exited', 'lock');
    enterWait(deps, fresh.id, 'block');
    deps.store.openHuman(fresh.id, 'resource', { title: '项目写锁被占用', message: '同一项目同时只允许一个写任务' });
    return true;
  }
  deps.store.systemPatch(fresh.id, { checkpoint: 'execute' });
  const rememberEnabled = await memory.canRemember(fresh);
  // v3：执行阶段的文件写入与命令都在沙箱内；提供方不可用时在模型回合前失败关闭。
  await reproduce(deps, fresh);
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  const reworkSeed = sandboxes.reworkSandboxSeed(deps, fresh, run);
  const sandbox = await sandboxes.attemptSandbox(deps, fresh, reworkSeed);
  const review = await reviewRuntime(deps, fresh);
  const context: AttemptContext = {
    attemptId: attempt.id,
    taskId: fresh.id,
    runId: run.id,
    epoch: fresh.lease_epoch,
    nodeType: 'execute',
    cwd: fresh.workspace_path,
    home: fresh.home_path,
    ...attemptTiming(fresh),
    signal: deps.controllers.get(fresh.id)?.signal,
    meter: (input) => meterModelCost(deps, fresh.id, input.modelCostMilli),
    modelBudgetBlocked: () => deps.budgetAborts.get(fresh.id) === 'model_cost',
    gatePolicy: currentGatePolicy(deps.store),
    onLoadReceipt: (receipt) => { authority.assertEpoch(deps, fresh.id, fresh.lease_epoch); deps.store.saveRuntimeReceipt(fresh.id, attempt.id, receipt); },
    onToolActivity: (activity) => recordToolActivity(deps, fresh.id, run.id, activity),
    onModelUsage: (usage) => recordModelUsage(deps, fresh.id, run.id, usage),
    onDesktopReceipt: desktopReceipt(deps, fresh, attempt.id, 'execute'),
    onContextCompacted: (event) => recordContextCompaction(deps, fresh.id, run.id, event),
    ...(rememberEnabled ? { remember: (text: string, scope: 'project' | 'employee', callId: string) => memory.remember(deps, fresh, run.id, text, scope, callId) } : {}),
    snapshot: runtimeSnapshot(deps, fresh, plan),
    fence: (epoch) => authority.assertEpoch(deps, fresh.id, epoch),
    ...(fresh.autonomy_policy === 'v2_publish' ? { gate: gates.gate(deps, fresh, run.id) } : {}),
    ...((fresh.work_kind === 'analysis' && fresh.analysis_mode !== 'code_only') || fresh.work_kind === 'release' ? { observe: systems.observeRuntime(deps, fresh) } : {}),
    ...(review ? { review } : {}),
  };
  if (sandbox) sandboxes.attachSandboxContext(deps, context, sandbox);
  team.attachTeamToolkit(deps, context, task);
  release.attachReleaseToolkit(deps, context, fresh);
  const result = resumable ? await deps.remoteRunner.resume(context, resumable.id)
    : await (fresh.autonomy_policy === 'v2_publish' ? runner : deps.runtime).run(context);
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  if (result.type === 'deferred') return true;
  if (result.type === 'submit_release') {
    // 发布记录：平台核对目标、提交与回看观察；没有成功观察时记录只能是异常。
    deps.store.finishAttempt(attempt.id, 'exited', 'submit_release');
    gates.checkpoint(deps, fresh, run.id, 'stage_done', 2);
    release.finishRelease(deps, fresh, result.record, run.id, nodeId);
    return true;
  }
  if (result.type === 'gate_pending') {
    deps.store.finishAttempt(attempt.id, 'exited', 'gate');
    deps.store.patchNode(nodeId, { status: 'waiting', ended_at: null });
    deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
    deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
    deps.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: result.gateId } });
    return true;
  }
  if (result.type === 'submit_analysis') {
    // 分析报告先落草稿，由 `verifyReport` 做平台引用与可信度校验后才成为交付。
    if (fresh.work_kind !== 'analysis') throw new RdError(ErrorCodes.unauthorized_action, '只有分析类工作项可以提交分析报告');
    deps.store.finishAttempt(attempt.id, 'exited', 'submit_analysis');
    gates.checkpoint(deps, fresh, run.id, 'stage_done', 2);
    deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'report_draft', path: '', sha256: '', baseSha: fresh.base_sha!, data: result.report });
    deps.store.patchNode(deps.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    deps.store.systemPatch(fresh.id, { state: 'verifying', wait_reason: null, checkpoint: 'verify' });
    deps.store.event({ taskId: fresh.id, runId: run.id, type: 'timeline.step', payload: { summary: '分析报告写好了，平台正在核对引用。', stage: 'execute', runId: run.id } });
    return false;
  }
  if (result.type === 'submit_report' && fresh.task_kind === 'review' && fresh.work_kind !== 'release') {
    deps.store.finishAttempt(attempt.id, 'exited', 'submit_report');
    gates.checkpoint(deps, fresh, run.id, 'stage_done', 2);
    deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'report_draft', path: '', sha256: '', baseSha: fresh.base_sha!, data: result.report });
    deps.store.patchNode(deps.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    deps.store.systemPatch(fresh.id, { state: 'verifying', wait_reason: null, checkpoint: 'verify' });
    return false;
  }
  if (fresh.task_kind === 'review' || result.type !== 'submit_delivery') throw new RdError(ErrorCodes.unauthorized_action, '执行节点必须提交交付意图');
  // v3：候选从沙箱导出，校验摘要后导入控制面工作区；发布路径（验证、发布器）保持不变。
  let actualSha: string;
  if (sandbox) {
    const exported = await sandbox.provider.exportCandidate(sandbox.sandboxId, fresh.base_sha!);
    if (bundleDigest(exported.bundlePath) !== exported.digest) throw new RdError(ErrorCodes.validation, '候选摘要校验失败');
    if (exported.headSha !== result.claimedSha) throw new RdError(ErrorCodes.validation, '提交与沙箱内实际提交不匹配');
    actualSha = importCandidate({ path: exported.bundlePath, digest: exported.digest, cwd: fresh.workspace_path!, home: fresh.home_path!,
      expectedCurrent: reworkSeed?.sha ?? fresh.base_sha! });
  } else {
    actualSha = gitOk(fresh.workspace_path!, ['rev-parse', 'HEAD'], fresh.home_path!);
  }
  if (actualSha !== result.claimedSha) throw new RdError(ErrorCodes.validation, '提交与实际工作区不匹配');
  checkPositionCandidate(context.snapshot.positionWritablePaths, fresh.workspace_path!, fresh.home_path!, fresh.base_sha!, actualSha);
  deps.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'candidate', path: '', sha256: '', baseSha: fresh.base_sha!, data: { claimedSha: result.claimedSha } });
  deps.store.finishAttempt(attempt.id, 'exited', 'submit_delivery');
  gates.checkpoint(deps, fresh, run.id, 'stage_done', 2);
  deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString(), output: { claimedSha: result.claimedSha, changedPaths: result.changedPaths } });
  deps.store.patchNode(deps.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
  const next = transitionTask(deps.store.mustTask(fresh.id).state, deps.store.mustTask(fresh.id).wait_reason, 'start_verify', fresh.autonomy_policy);
  deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'verify' });
  deps.store.event({ taskId: fresh.id, runId: run.id, type: 'timeline.step', payload: { summary: '改动已提交给平台检查，结果还没出来。', stage: 'execute', runId: run.id } });
  deps.store.event({ taskId: fresh.id, runId: run.id, type: 'verify.started', payload: { claimedSha: result.claimedSha, summary: '开始平台验证' } });
  return false;
}

async function runVerify(deps: ControlPlaneDeps, task: TaskRow): Promise<void> {
  const fresh = deps.store.mustTask(task.id);
  const plan = shared.currentPlan(deps, fresh);
  const project = shared.projectSnapshot(deps, fresh);
  const run = deps.store.openRun(fresh.id);
  const node = deps.store.nodeByType(fresh.id, 'verify');
  const attempt = deps.store.insertAttempt({ taskId: fresh.id, runId: run.id, nodeId: node.id, kind: 'verify', epoch: fresh.lease_epoch });
  if (!fresh.workspace_path || !fresh.home_path || !fresh.base_sha) {
    throw new RdError(ErrorCodes.conflict, '工作区缺失，不能验证');
  }
  deps.store.systemPatch(fresh.id, { checkpoint: 'verify' });
  if (fresh.task_kind === 'review') {
    try { await deliveries.verifyReport(deps, fresh, plan, node.id, attempt.id); gates.checkpoint(deps, fresh, run.id, 'verify_done', 3); }
    catch (error) {
      if (!(error instanceof ReviewReportError)) throw error;
      authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
      gates.checkpoint(deps, fresh, run.id, 'verify_done', 3);
      const budget = inheritBudget(shared.budgetOf(deps.store.mustTask(fresh.id)));
      budget.verifyFails += 1;
      deps.store.finishAttempt(attempt.id, 'exited', error.code);
      deps.store.systemPatch(fresh.id, { budget_json: JSON.stringify(budget), checkpoint: 'execute', failure_json: JSON.stringify({ code: error.code, message: error.message, retryable: true, recoveryAction: 'retry' }) });
      if (budget.verifyFails >= budget.maxVerifyFails) throw error;
      deps.store.patchNode(node.id, { status: 'pending', ended_at: null });
      deps.store.patchNode(deps.store.nodeByType(fresh.id, 'execute').id, { status: 'active', ended_at: null });
      deps.store.systemPatch(fresh.id, { state: 'running', wait_reason: null });
    }
    return;
  }
  const candidate = deps.store.artifacts(fresh.id).find((item) => item.kind === 'candidate');
  const claimedSha = candidate ? (JSON.parse(candidate.data_json) as { claimedSha: string }).claimedSha : undefined;
  const attemptSnapshot = runtimeSnapshot(deps, fresh, plan);
  let result: VerifyResult;
  checkPositionCandidate(attemptSnapshot.positionWritablePaths, fresh.workspace_path, fresh.home_path, fresh.base_sha, claimedSha);
  if (sandboxes.sandboxBackendOf(fresh) === 'sandbox') {
    // v3：检测点二（候选导入时，权威检测点）→ 独立验证沙箱执行项目命令；控制面本机不运行候选代码。
    if (!claimedSha) throw new RdError(ErrorCodes.conflict, '候选缺失，不能验证');
    if (fresh.autonomy_policy === 'v2_publish') {
      try {
        openCandidateGates({ repoPath: fresh.workspace_path, home: fresh.home_path, baseSha: fresh.base_sha, candidateSha: claimedSha,
          allowedPaths: JSON.parse(plan.allowed_paths_json) as string[], protectedPaths: attemptSnapshot.protectedPaths,
          migrationDirs: attemptSnapshot.migrationDirs, policy: currentGatePolicy(deps.store),
          gate: gates.gate(deps, fresh, run.id, true) });
      } catch (error) {
        if (error instanceof GatePendingError) {
          deps.store.patchNode(node.id, { status: 'waiting', ended_at: null });
          deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
          const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
          deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
          deps.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
          return;
        }
        if (error instanceof RdError && error.code === ErrorCodes.unauthorized_action) {
          // 拒绝后候选作废（保留拒绝记录），沙箱不在此处回收，供返工。
          deps.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'candidate_rejected', path: '',
            sha256: '', baseSha: fresh.base_sha!, data: { claimedSha, reason: error.message } });
          deps.store.event({ taskId: fresh.id, runId: run.id, type: 'candidate.rejected', payload: { claimedSha, summary: '这版改动未获批准，已作废。工作环境已保留，可以返工。' } });
          deps.store.audit('candidate.rejected', '候选检测未获批准，候选作废，沙箱保留供返工', { taskId: fresh.id });
        }
        throw error;
      }
    }
    const provider = deps.sandboxProvider?.verificationProvider ?? deps.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '验证沙箱提供方不可用，不能验证', { reason: 'sandbox_provider_not_configured' });
    const bundle = exportBundle(fresh.workspace_path, fresh.home_path, deps.workspace.dataDir, claimedSha,
      provider.supportsShallowImport ? authority.intakeForTask(fresh)?.baseSha : undefined);
    let verifySandboxId: string | undefined;
    const sandboxResult = await verifyInProject(deps, fresh.project_id, {
      provider, taskId: fresh.id, employeeId: fresh.employee_id, epoch: fresh.lease_epoch,
      egress: shared.sandboxEgress(project), limits: SANDBOX_LIMITS,
      baseSha: fresh.base_sha, candidateSha: claimedSha, bundle,
      commands: attemptSnapshot.commands ?? [], acceptance: JSON.parse(plan.acceptance_json) as string[],
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
      allowedPaths: JSON.parse(plan.allowed_paths_json) as string[], protectedPaths: attemptSnapshot.protectedPaths,
      positionWritablePaths: attemptSnapshot.positionWritablePaths,
      controlPlane: { cwd: fresh.workspace_path, home: fresh.home_path },
      signal: deps.controllers.get(fresh.id)?.signal,
      hooks: {
        onAcquired: (handle) => {
          verifySandboxId = deps.store.v3.insertSandbox({ id: handle.sandboxId, taskId: fresh.id, employeeId: fresh.employee_id, purpose: 'verify',
            provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: fresh.base_sha! }).id;
          sandboxes.recordReworkSandbox(deps, fresh.id, fresh.lease_epoch, verifySandboxId);
        },
        onReady: (sandboxId) => { deps.store.v3.updateSandbox(sandboxId, { state: 'ready' }); },
        onImportFailed: (sandboxId) => { deps.store.v3.updateSandbox(sandboxId, { state: 'failed', releasedAt: new Date().toISOString() }); },
        onReleased: (sandboxId, confirmed) => {
          deps.store.v3.updateSandbox(sandboxId, { state: confirmed ? 'released' : 'release_unconfirmed', releasedAt: confirmed ? new Date().toISOString() : null });
        },
      },
    });
    result = sandboxResult;
    authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
    const sandboxRunner = describeSandboxVerifyRunner(provider);
    deps.store.audit('verify.runner', `项目命令执行单元 ${sandboxRunner.id}@${sandboxRunner.version}（${sandboxResult.unavailable ? '提供方不可用，未回退本机' : '独立验证沙箱'}）`, { taskId: fresh.id });
    if (verifySandboxId) {
      deps.store.event({ taskId: fresh.id, runId: run.id, type: 'sandbox.verified', payload: {
        sandboxId: verifySandboxId, passed: sandboxResult.passed, released: sandboxResult.released,
        summary: sandboxResult.unavailable ? '验证沙箱不可用，验证失败关闭' : sandboxResult.passed ? '验证沙箱通过' : '验证沙箱未通过' } });
    }
  } else {
    // Authoritative mass-deletion detection on the candidate commit, before independent verification runs.
    if (fresh.autonomy_policy === 'v2_publish') {
      const candidateSha = claimedSha ?? gitOk(fresh.workspace_path, ['rev-parse', 'HEAD'], fresh.home_path);
      const deletion = deletionStats(deletionEntriesFromCommit({ repoPath: fresh.workspace_path, home: fresh.home_path, baseSha: fresh.base_sha, candidateSha }));
      const rules = deletionGateRules(deletion, currentGatePolicy(deps.store), attemptSnapshot.protectedPaths ?? []);
      if (rules.length && deletion.files.length) {
        try {
          gates.gate(deps, fresh, run.id, true)({ action: { kind: 'delete_paths', paths: deletion.files, deletedLines: deletion.deletedLines }, ruleIds: rules });
        } catch (error) {
          if (!(error instanceof GatePendingError)) throw error;
          deps.store.patchNode(node.id, { status: 'waiting', ended_at: null });
          deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
          const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
          deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
          deps.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
          return;
        }
      }
    }
    result = await verifyCandidate({ repoPath: project.repo_path, worktree: fresh.workspace_path, home: fresh.home_path,
      baseSha: fresh.base_sha, claimedSha, allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
      positionWritablePaths: attemptSnapshot.positionWritablePaths, protectedPaths: attemptSnapshot.protectedPaths, acceptance: JSON.parse(plan.acceptance_json) as string[],
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
      commands: attemptSnapshot.commands, cacheRoot: join(deps.workspace.dataDir, 'dependency-cache', project.id), environmentVersion: attemptSnapshot.configBinding?.environmentVersion, testCommands: JSON.parse(project.test_commands_json) as string[],
      signal: deps.controllers.get(fresh.id)?.signal });
    authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
    // X5: record which execution unit served the verification. The runner description is not part
    // of the evidence contract yet (X6); it is only written to the server-side audit log.
    const selectedRunner = describeSelectedRunner();
    deps.store.audit('verify.runner', `项目命令执行单元 ${selectedRunner.id}@${selectedRunner.version}`, { taskId: fresh.id });
  }
  const desktopBlock = await checkDesktop(deps, fresh, result);
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  const deliveryVersion = fresh.delivery_version > 0 ? fresh.delivery_version : 1;
  const evidence = deps.store.insertEvidence({
    taskId: fresh.id,
    deliveryVersion,
    planVersionId: plan.id,
    commitSha: result.commitSha,
    baseSha: result.baseSha,
    tests: result.tests,
    rangeCheck: result.rangeCheck,
    checks: result.checks,
    replayCmd: result.replayCmd,
    passed: result.passed,
  });
  deps.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'coding_diff', path: '', sha256: evidence.commit_sha, baseSha: evidence.base_sha, data: result.codingArtifacts });
  if (result.dependencyCache) deps.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'dependency_cache', path: '', sha256: result.dependencyCache.restore.key, baseSha: fresh.base_sha, data: result.dependencyCache });
  deps.store.finishAttempt(attempt.id, 'exited', result.passed ? 'pass' : 'fail');
  gates.checkpoint(deps, fresh, run.id, 'verify_done', 3);
  deps.store.event({
    taskId: fresh.id,
    runId: run.id,
    type: 'verify.finished',
    payload: {
      sha: result.commitSha,
      rangeCheck: result.rangeCheck,
      tests: result.tests,
      passed: result.passed,
      evidenceId: evidence.id,
      summary: desktopBlock ? '验证环境受阻 · ' + desktopBlock : result.passed ? '平台验证通过' : '平台验证未通过',
    },
  });
  if (desktopBlock) throw new RdError(ErrorCodes.not_ready, desktopBlock);
  if (!result.passed) {
    const budget = inheritBudget(shared.budgetOf(fresh));
    budget.verifyFails += 1;
    const auto = budget.verifyFails < budget.maxVerifyFails;
    deps.store.systemPatch(fresh.id, { budget_json: JSON.stringify(budget), delivery_version: deliveryVersion });
    if (auto) {
      const next = transitionTask('verifying', null, 'verify_retry', fresh.autonomy_policy);
      deps.store.patchNode(node.id, { status: 'pending', ended_at: null });
      // Enterprise rework edits the rejected aggregate in the root sandbox. Its old
      // children describe the first delivery, not the newer candidate being repaired.
      const treeDelivery = (!deps.state.p1Active || deliveryVersion === 1) && deps.store.children(fresh.id).length > 0;
      deps.store.patchNode(deps.store.nodeByType(fresh.id, treeDelivery ? 'integrate' : 'execute').id,
        { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'execute' });
      return;
    }
    const failed = transitionTask('verifying', null, 'verify_fail', fresh.autonomy_policy);
    deps.store.patchNode(node.id, { status: 'failed', ended_at: new Date().toISOString() });
    shared.endRun(deps, fresh.id, 'failed', 'verify');
    deps.store.releaseSlot(fresh.id);
    // Y1-8: record a platform failure code so the home failure summary says "验证未通过" with
    // fixed copy instead of the generic sentence. Retry stays available (retryable: true).
    deps.store.systemPatch(fresh.id, { state: failed.state, wait_reason: failed.waitReason,
      failure_json: JSON.stringify({ code: 'verification_failed', message: '这版没通过平台验证。请先查看验证记录，再决定是否重试。',
        retryable: true, recoveryAction: 'retry', checkpoint: fresh.checkpoint }) });
    onSessionSettled(deps, fresh.id);
    deps.store.audit('task.verify_failed', '验证失败，已交给人', { taskId: fresh.id });
    return;
  }
  if (fresh.source_kind === 'task_card') {
    await crossCheck(deps, fresh, evidence);
    authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
    if (deps.state.p1Active) authority.assertP1PublishActor(deps, fresh);
  }
  let mr: PublishResult | null = null;
  if (plan.delivery === 'push' || plan.delivery === 'merge_request') {
    if (fresh.autonomy_policy === 'v2_publish') {
      try {
        gates.gate(deps, fresh, run.id, true)({ action: { kind: 'push', branch: fresh.branch }, ruleIds: ['push_branch'] });
      } catch (error) {
        if (!(error instanceof GatePendingError)) throw error;
        deps.store.patchNode(node.id, { status: 'waiting', ended_at: null });
        deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
        const next = transitionTask('verifying', null, 'gate_open', fresh.autonomy_policy);
        deps.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
        deps.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
        return;
      }
    }
    if (fresh.autonomy_policy === 'v2_publish') {
      try {
        mr = await deliveries.reconcilePublish(deps, fresh, plan, evidence);
      } catch (error) {
        // R2: an unknown publish outcome is a dedicated wait state, not an execution failure.
        if (!(error instanceof RdError) || error.details?.outcome !== 'unknown') throw error;
        deliveries.enterPublishWait(deps, fresh.id, typeof error.details.operation === 'string' ? error.details.operation : 'publish');
        return;
      }
    } else {
      mr = await deliveries.reconcilePublish(deps, fresh, plan, evidence);
    }
  }
  deps.store.atomic(() => deliveries.finishCodingDelivery(deps, fresh, plan, evidence, run, node, mr, deliveryVersion));
}

export async function beginScopeUpgrade(deps: ControlPlaneDeps, task: TaskRow, comment: string): Promise<void> {
  const current = deps.store.mustTask(task.id);
  const next = transitionTask(current.state, current.wait_reason, 'scope_upgrade', current.autonomy_policy);
  const scopeEpoch = deps.store.bumpEpoch(current.id);
  await interrupt(deps, current.id);
  if (deps.store.mustTask(current.id).lease_epoch !== scopeEpoch) throw new RdError(ErrorCodes.fenced, '范围升级已被新操作取代');
  deps.store.stopAttempts(current.id, 'scope_upgrade');
  for (const node of deps.store.nodes(current.id)) {
    if (node.status === 'active' || node.status === 'waiting') deps.store.patchNode(node.id, { status: 'cancelled', ended_at: new Date().toISOString() });
  }
  const previous = shared.endRun(deps, current.id, 'failed', 'scope_upgrade');
  deps.store.supersedeApprovals(current.id);
  const plan = shared.currentPlan(deps, current);
  deps.store.supersedePlan(plan.id);
  const open = runOpenFor('scope_upgrade');
  const run = deps.store.insertRun({ taskId: current.id, parentRunId: previous.id, trigger: open.trigger ?? 'scope_upgrade' });
  const draft = insertDraft(deps, current, {
    goal: `${plan.goal}\n\n补充：${comment}`,
    context: JSON.parse(plan.context_json) as Record<string, unknown>,
    stages: JSON.parse(plan.stages_json) as PlanDraft['stages'],
    acceptance: JSON.parse(plan.acceptance_json) as string[],
    acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[],
    allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
    forbidden: JSON.parse(plan.forbidden_json) as string[],
    delivery: plan.delivery as DeliveryKind,
  });
  const anchor = deps.store.nodes(current.id).filter((node) => node.type === 'await_review').at(-1) ?? deps.store.nodeByType(current.id, 'await_plan_approval');
  deps.store.appendNodes(current.id, anchor.id, ['await_plan_approval', 'execute', 'verify', 'publish', 'await_review'], 'waiting');
  deps.store.releaseSlot(current.id);
  deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
  deps.store.patchTask(current.id, deps.store.mustTask(current.id).version, {
    state: next.state,
    wait_reason: next.waitReason,
    plan_version_id: draft.id,
    budget_json: JSON.stringify(inheritBudget(shared.budgetOf(current))),
  });
  deps.store.openHuman(current.id, 'plan', { title: '确认升级后的计划', planId: draft.id });
  deps.store.event({
    taskId: current.id,
    runId: run.id,
    type: 'run.opened',
    payload: { runId: run.id, parentRunId: previous.id, trigger: 'scope_upgrade', summary: '范围升级，需要重新确认计划' },
  });
}

function insertDraft(deps: ControlPlaneDeps, task: TaskRow, draft: PlanDraft): PlanRow {
  assertPositionPaths(taskPosition(deps.store, task), draft.allowedPaths);
  authority.assertDelivery(deps, task, draft.delivery);
  // v3 只读类型：分析交付分析报告，发布交付发布记录，评审交付评审报告。三者都不得申请
  // 写入权限；只有评审报告用 `requiredSectionIds` 声明必需覆盖章节。
  if (task.task_kind === 'review') {
    const readOnlyDelivery: DeliveryKind = task.work_kind === 'analysis' ? 'analysis_report'
      : task.work_kind === 'release' ? 'release_record' : 'report';
    if (draft.delivery !== readOnlyDelivery || draft.allowedPaths.length > 0) throw new RdError(ErrorCodes.unauthorized_action, '只读任务计划不得申请写入权限');
    if (task.work_kind !== 'analysis' && task.work_kind !== 'release' &&
      (!Array.isArray(draft.context.requiredSectionIds) || draft.context.requiredSectionIds.length === 0)) throw new RdError(ErrorCodes.validation, '评审计划必须列出必需覆盖章节');
  }
  if (task.task_kind === 'coding' && draft.delivery === 'report') throw new RdError(ErrorCodes.validation, '编码任务交付类型不匹配');
  const hash = planHash(draft);
  return deps.store.insertPlan({
    taskId: task.id,
    goal: draft.goal,
    context: draft.context,
    stages: draft.stages,
    acceptance: draft.acceptance,
    acceptanceChecks: draft.acceptanceChecks,
    allowedPaths: draft.allowedPaths,
    forbidden: draft.forbidden,
    delivery: draft.delivery,
    planHash: hash,
    status: 'draft',
  });
}

function enterWait(deps: ControlPlaneDeps, taskId: string, event: 'ask' | 'draft_plan' | 'block', extra?: Record<string, string | number | null>): void {
  const task = deps.store.mustTask(taskId);
  const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
  const run = deps.store.openRun(taskId);
  deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(taskId);
  deps.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason, ...(extra ?? {}) });
}

export function onSessionSettled(deps: ControlPlaneDeps, taskId: string): void {
  const task = deps.store.mustTask(taskId);
  if (deps.state.p1Active && task.state === 'failed') {
    try {
      recordFailureRetrospectiveEvent(deps.store.database, task, deps.store.listRuns(taskId).at(-1));
    } catch {
      // Learning is best-effort and must never change the execution result or block recovery.
      log.warn('failure_retrospective.snapshot_failed', { taskId });
    }
  }
  // 终态（完成 / 部分完成 / 取消）回收沙箱；失败与停止保留沙箱供返工。
  if (['done', 'partial', 'cancelled'].includes(task.state)) void sandboxes.scheduleSandboxRelease(deps, taskId);
  if (task.parent_task_id) {
    parallel.laneSettled(deps.store, task);
    const parent = deps.store.mustTask(task.parent_task_id);
    const children = deps.store.children(parent.id);
    const aggregate = aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason })));
    deps.store.event({ taskId: parent.id, runId: deps.store.listRuns(parent.id).at(-1)?.id ?? null,
      type: 'children.updated', payload: { childId: task.id, state: task.state, needsAttention: aggregate.needsAttention,
        summary: aggregate.needsAttention ? `需要你处理（子会话 ${task.public_number}）` : '子会话状态已更新' } });
    // A successful handoff is still inside the delivery transaction. The next
    // child needs a committed proof and its own transaction to bind the seed.
    if (deps.inBackground()) queueMicrotask(() => {
      if (!deps.state.shuttingDown) void (deps.state.p1Active ? team.reconcileP1Children(deps) : dispatchQueued(deps));
    });
    if (aggregate.settled && parent.state === 'running' && !parent.stopping && !deps.drives.has(parent.id)) {
      if (!deps.state.p1Active || deps.store.listRuns(task.id).some(run => p1ChildBinding(deps.store.database, task.id, run.id))) {
        void dispatch(deps, parent.id, parent.lease_epoch);
      }
    }
  }
  if (task.state === 'failed') deps.store.automation.enqueue(task, 'session.failed', String(task.version), '会话执行失败');
  if (!task.trigger_id || !['failed', 'done'].includes(task.state)) return;
  const trigger = deps.store.automation.getTrigger(task.trigger_id);
  if (!trigger) return;
  const failures = task.state === 'done' ? 0 : trigger.consecutive_failures + 1;
  const autoPause = task.state === 'failed' && failures >= trigger.consecutive_failure_limit && ['enabled', 'trial'].includes(trigger.state);
  const approved = trigger.approved_version === trigger.version ? trigger.version + 1 : trigger.approved_version;
  const updated = deps.store.automation.patchTrigger(trigger.id, trigger.version, {
    consecutive_failures: failures, approved_version: approved,
    ...(autoPause ? { state: transitionTrigger(trigger.state, 'auto_pause'), state_reason: 'consecutive_failures' } : {}),
  });
  if (autoPause) {
    deps.store.automation.triggerEvent(trigger.id, 'trigger.auto_paused', { reason: 'consecutive_failures', count: failures });
    deps.store.event({ taskId, runId: null, type: 'trigger.auto_paused', payload: { summary: '规则因连续失败自动暂停' } });
    deps.store.audit('trigger.auto_pause', '规则因连续失败自动暂停', { taskId, employeeId: updated.employee_id });
  }
}

function resumableHandle(deps: ControlPlaneDeps, task: TaskRow, nodeId: string) {
  const handle = deps.store.executions.last(task.id);
  if (!handle || handle.runner_kind !== 'cloud' || handle.epoch !== task.lease_epoch) return undefined;
  const attempt = deps.store.mustAttempt(handle.attempt_id);
  if (attempt.node_id !== nodeId || attempt.status !== 'running') return undefined;
  if (['submitting', 'accepted', 'running', 'succeeded'].includes(handle.state)) return handle;
  throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
}

const knowledgeStatusText: Record<string, string> = { ready: '已检索', empty: '无命中', not_configured: '未配置知识库', disabled: '已关闭', unavailable: '知识库不可用' };

const toolActivityText = { read: '查看', search: '搜索', write: '写入', command: '运行命令' } as const;

/** 工具活动写入时间线（T17）：只记类别、路径、命令 ID 与退出码。 */
function recordModelUsage(deps: ControlPlaneDeps, taskId: string, runId: string, usage: ModelUsageSummary): void {
  const prompt = usage.unknownUsageCalls < usage.calls ? `，单次输入最多约 ${Math.max(1, Math.round(usage.promptTokensMax / 1000))}K tokens` : '';
  deps.store.event({ taskId, runId, type: 'model.usage', payload: { summary: `本次尝试调用模型 ${usage.calls} 次${prompt}`, ...usage } });
}

function recordContextCompaction(deps: ControlPlaneDeps, taskId: string, runId: string, event: ContextCompaction): void {
  const size = event.freedTokens ? `约 ${Math.max(1, Math.round(event.freedTokens / 1000))}K tokens 的` : '';
  const how = event.kind === 'prune' ? '截短了' : '摘要了';
  deps.store.event({ taskId, runId, type: 'runtime.context_compacted', payload: { summary: `上下文已整理：${how}${size}较早内容`, ...event } });
}

function recordToolActivity(deps: ControlPlaneDeps, taskId: string, runId: string, activity: ToolActivity): void {
  const target = activity.path ?? activity.commandId ?? '';
  const exit = activity.exitCode === undefined || activity.exitCode === null ? '' : `（退出码 ${activity.exitCode}）`;
  deps.store.event({ taskId, runId, type: 'agent.action', payload: {
    summary: `${toolActivityText[activity.tool]}${target ? ' ' + target : ''}${exit}${activity.failed ? '，失败' : ''}`, ...activity } });
}
