import type { Db } from '../db';
import type { P1GateTransitionInput } from '../p1/gate-decisions';
import { randomUUID } from 'node:crypto';
import { gitOk } from '../git';
import {
  ErrorCodes, AuthorizationSnapshot, GateAction, type GatePolicy, pathWithin,
  validatePolicyTightening, transitionGate, canonicalJson, sha256, RdError, planHash, runOpenFor,
  transitionTask, transitionTrigger, type GateDecisionBody, type GateRuleId, type Checkpoint,
  type ChildSessionRequest,
} from '@starmeta-ai/contracts/rd';
import type { TaskRow } from '../store';
import { currentGatePolicy, gateForAttempt } from '../gates';
import * as sessionView from './session-view';
import * as shared from './shared';
import * as authority from './authority';
import { taskPosition, assertPositionPaths } from './positions';
import type { ControlPlaneDeps } from './deps';

export function getGatePolicy(deps: ControlPlaneDeps) { return currentGatePolicy(deps.store); }

export async function updateGatePolicy(deps: ControlPlaneDeps, policy: GatePolicy, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'gate_policy.update', policy }, async () => {
    const previous = currentGatePolicy(deps.store);
    const validation = validatePolicyTightening(previous, policy);
    if (!validation.ok) throw new RdError(ErrorCodes.validation, '闸门策略不能放宽', { issues: validation.issues });
    deps.store.atomic(() => {
      deps.store.setSetting('gate_policy', policy);
      if (policy.rules.find((rule) => rule.id === 'first_coding_trigger')?.level === 'forbid') {
        for (const trigger of deps.store.automation.triggers().filter((item) => item.state === 'enabled' && item.task_kind === 'coding')) {
          deps.store.automation.patchTrigger(trigger.id, trigger.version, { state: transitionTrigger(trigger.state, 'pause'),
            state_reason: 'policy_forbidden', approved_version: trigger.approved_version === trigger.version ? trigger.version + 1 : trigger.approved_version });
          deps.store.automation.triggerEvent(trigger.id, 'trigger.policy_paused', { reason: 'policy_forbidden' });
          deps.store.audit('trigger.policy_pause', '闸门策略禁止自动改代码', { employeeId: trigger.employee_id });
        }
      }
      deps.store.audit('gate_policy.update', '更新闸门策略', {});
    });
    if (canonicalJson(previous) !== canonicalJson(policy)) {
      const roots = [...new Set(deps.store.executions.unsettled().filter((handle) => handle.runner_kind === 'cloud')
        .map((handle) => {
          const task = deps.store.mustTask(handle.session_id);
          return task.root_task_id ?? task.id;
        }))];
      for (const root of roots) authority.fenceTreeRoot(deps, root);
      for (const root of roots) {
        const task = deps.store.mustTask(root);
        if (['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(task.state) &&
          (task.state !== 'waiting' || task.wait_reason === 'gate' || task.wait_reason === 'question')) {
          await deps.lifecycle.stop(task.id, { expectedVersion: task.version, intent: 'pause' }, `policy-tighten-${randomUUID()}`);
        }
      }
    }
    return { status: 200, body: policy };
  });
}

export async function decideGate(deps: ControlPlaneDeps, ref: string, gateId: string, body: GateDecisionBody, key: string | undefined, via: 'web' | 'im_wps' = 'web') {
  return shared.idempotent(deps, key, { op: 'gate.decide', ref, gateId, ...body, via }, async () => {
    const result = deps.store.atomic(() => applyWorkflowGate(deps, ref, gateId, body, via));
    if (result.stopped) deps.lifecycle.onSessionSettled(result.taskId);
    else await deps.lifecycle.dispatch(result.taskId, result.epoch);
    return { status: 200, body: sessionView.getSession(deps, result.taskId) };
  });
}

export function applyP1Gate(deps: ControlPlaneDeps, db: Db, input: Readonly<P1GateTransitionInput>): number {
  if (db !== deps.store.database || !db.raw.isTransaction) throw new Error('p1_gate_transaction_required');
  const result = applyWorkflowGate(deps, input.taskId, input.gateId, input.request, 'web', input);
  const task = deps.store.mustTask(input.taskId);
  if (!result.stopped) {
    const runId = deps.store.openRun(task.id).id;
    const lastAttempt = db.get<{ id: number }>('SELECT COALESCE(MAX(rowid),0) AS id FROM attempts WHERE run_id=?', runId)!.id;
    deps.store.event({ taskId: task.id, runId, type: 'p1.gate.resume',
      payload: { gateId: input.gateId, version: task.version, epoch: task.lease_epoch, lastAttempt } });
  }
  return task.version;
}

export async function wakeP1Gate(deps: ControlPlaneDeps, taskId: string, version: number, epoch: number): Promise<void> {
  const task = deps.store.mustTask(taskId);
  if (deps.state.shuttingDown || deps.drives.has(taskId) || task.stopping || task.version !== version ||
    task.lease_epoch !== epoch || !['running', 'verifying'].includes(task.state) || shared.killSwitch(deps) ||
    deps.store.mustEmployee(task.employee_id).state !== 'ready') return;
  authority.assertEpoch(deps, taskId, epoch);
  await deps.lifecycle.dispatch(taskId, epoch);
}

function applyWorkflowGate(deps: ControlPlaneDeps, ref: string, gateId: string, body: GateDecisionBody, via: 'web' | 'im_wps', p1?: Readonly<P1GateTransitionInput>) {
  if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能批准');
  const task = deps.store.mustTaskByRef(ref);
  shared.assertVersion(task, body.expectedVersion);
  authority.assertCurrentTaskAuthorization(deps, task);
  if (deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务');
  if (runOpenFor('gate_decision').newRun) throw new RdError(ErrorCodes.conflict, '闸门决定不能新开 Run');
  const gate = deps.store.mustGate(gateId);
  if (task.state !== 'waiting' || task.wait_reason !== 'gate' || gate.state !== (p1?.state ?? 'pending') || gate.session_id !== task.id || gate.epoch !== task.lease_epoch) throw new RdError(ErrorCodes.conflict, '闸门已失效');
  const plan = shared.currentPlan(deps, task);
  if (gate.plan_hash !== plan.plan_hash) throw new RdError(ErrorCodes.conflict, '闸门计划已失效');
  const run = deps.store.openRun(task.id);
  const action = GateAction.parse(JSON.parse(gate.action_json));
  const summary = JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[]; phase?: 'execute' | 'verify' };
  const ruleIds = summary.ruleIds;
  // A child may extend its budget only within the parent's remaining share; otherwise treat the request as rejected.
  let budgetCapReason: string | null = null;
  if (body.decision !== 'reject' && action.kind === 'budget') {
    if (action.dimension === 'retries') throw new RdError(ErrorCodes.validation, '重试次数预算不支持追加');
    if (task.parent_task_id) {
      const parentBudget = shared.budgetOf(deps.store.mustTask(task.parent_task_id));
      const remaining = action.dimension === 'wall_ms'
        ? Math.max(0, parentBudget.maxWallMs - parentBudget.spentMs)
        : Math.max(0, (parentBudget.maxModelCostMilli ?? 0) - (parentBudget.spentModelCostMilli ?? 0));
      const budget = shared.budgetOf(task);
      const base = action.dimension === 'wall_ms'
        ? budget.baseWallMs ?? budget.maxWallMs
        : budget.baseModelCostMilli ?? budget.maxModelCostMilli ?? 0;
      // Cumulative extensions, not just this approval, must stay within the parent's remaining share.
      const cumulative = Math.max(0, action.limit - base);
      if (cumulative > remaining) budgetCapReason = '子会话追加预算不能超过父会话剩余份额';
    }
  }
  const approved = body.decision !== 'reject' && !budgetCapReason;
  const effectiveDecision = body.decision !== 'reject' && budgetCapReason ? 'reject' as const : body.decision;
  const decisionNote = budgetCapReason ? (body.note ?? budgetCapReason) : body.note;
  if (p1 && budgetCapReason) throw new RdError(ErrorCodes.validation, budgetCapReason);
  if (!p1) deps.store.decideGate(gate.id, transitionGate(gate.state, effectiveDecision), decisionNote, via);
  deps.store.resolveHuman(task.id, 'gate');
  let planId = plan.id;
  let budgetJson: string | null = null;
  if (approved && action.kind === 'budget') {
    const budget = shared.budgetOf(task);
    const nextBudget = { ...budget, budgetExtensions: (budget.budgetExtensions ?? 0) + 1 };
    if (action.dimension === 'wall_ms') nextBudget.maxWallMs = action.limit;
    else nextBudget.maxModelCostMilli = action.limit;
    budgetJson = JSON.stringify(nextBudget);
  }
  if (approved && ruleIds.includes('out_of_scope')) {
    if (action.kind !== 'write_paths' && action.kind !== 'delete_paths') throw new RdError(ErrorCodes.validation, '闸门不含路径');
    const allowedPaths = [...new Set([...(JSON.parse(plan.allowed_paths_json) as string[]), ...action.paths])];
    assertPositionPaths(taskPosition(deps.store, task), allowedPaths);
    if (task.parent_task_id) {
      const scope = JSON.parse(task.child_scope_json ?? '[]') as string[];
      if (allowedPaths.some((path) => !pathWithin(path.endsWith('/**') ? path.slice(0, -3) : path, scope))) {
        throw new RdError(ErrorCodes.unauthorized_action, '子会话不能扩大分配范围');
      }
    }
    const draft = { goal: plan.goal, context: JSON.parse(plan.context_json) as unknown,
      stages: JSON.parse(plan.stages_json) as unknown, acceptance: JSON.parse(plan.acceptance_json) as unknown,
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as unknown, allowedPaths,
      forbidden: JSON.parse(plan.forbidden_json) as unknown, delivery: plan.delivery,
      children: (JSON.parse(plan.extras_json) as { children?: ChildSessionRequest[] }).children ?? [] };
    const hash = planHash(draft);
    const oldAuthorization = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json ?? 'null'));
    const authorization = AuthorizationSnapshot.parse({ ...oldAuthorization, planHash: hash, allowedPaths,
      approvedGateIds: [...new Set([...oldAuthorization.approvedGateIds, gate.id])] });
    const revised = deps.store.insertPlan({ taskId: task.id, ...draft, planHash: hash, status: 'published',
      authorization, extras: JSON.parse(plan.extras_json) as unknown });
    planId = revised.id;
    deps.store.supersedeGates(task.id);
    deps.store.event({ taskId: task.id, runId: run.id, type: 'plan.revised',
      payload: { fromPlanId: plan.id, toPlanId: revised.id, planHash: hash, reason: 'gate_approved', gateId: gate.id } });
  }
  if (body.note) deps.store.addInput(task.id, approved ? 'gate_approved' : 'gate_rejected', body.note);
  if (action.kind === 'budget' && !approved) {
    const stopped = transitionTask(task.state, task.wait_reason, 'budget_stop', task.autonomy_policy);
    const reason = budgetCapReason ?? '预算追加被拒绝';
    deps.store.patchTask(task.id, task.version, { state: stopped.state, wait_reason: stopped.waitReason,
      failure_json: JSON.stringify({ code: 'budget_exhausted', message: reason, retryable: false, recoveryAction: 'new_session', checkpoint: task.checkpoint }) });
    deps.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'budget_exhausted' });
    deps.store.releaseSlot(task.id);
    deps.store.event({ taskId: task.id, runId: run.id, type: 'budget.rejected', payload: {
      dimension: action.dimension, reason, summary: budgetCapReason ?? '预算追加被拒绝' } });
    deps.store.event({ taskId: task.id, runId: run.id, type: 'task.updated', payload: { summary: reason, code: 'budget_exhausted' } });
    deps.store.audit('gate.budget_stop', '拒绝预算追加，任务结束', { taskId: task.id });
    return { taskId: task.id, epoch: task.lease_epoch, stopped: true };
  }
  const next = transitionTask(task.state, task.wait_reason, approved ? 'gate_approve' : 'gate_reject', task.autonomy_policy);
  deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, plan_version_id: planId,
    ...(budgetJson ? { budget_json: budgetJson } : {}) });
  if (budgetJson) {
    deps.store.event({ taskId: task.id, runId: run.id, type: 'budget.extended', payload: {
      dimension: action.kind === 'budget' ? action.dimension : null,
      limit: action.kind === 'budget' ? action.limit : null, summary: '已追加预算' } });
  }
  deps.store.patchRun(run.id, { status: 'running', ended_at: null });
  const verify = approved && (summary.phase === 'verify' || (summary.phase === undefined && action.kind === 'push'));
  // Resume the node that was suspended, so budget gates opened during understand/prepare continue correctly.
  const resumeNode = verify ? 'verify'
    : task.checkpoint === 'understand' ? 'understand'
      : task.checkpoint === 'prepare' ? 'prepare_workspace' : 'execute';
  deps.store.patchNode(deps.store.nodeByType(task.id, resumeNode).id, { status: 'active', ended_at: null });
  if (verify) {
    const verifying = transitionTask('running', null, 'start_verify', task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: verifying.state, wait_reason: verifying.waitReason });
  }
  deps.store.event({ taskId: task.id, runId: run.id, type: 'gate.decided', payload: { gateId, decision: effectiveDecision, summary: '已处理闸门' } });
  if (!p1) deps.store.audit('gate.decide', '处理闸门', { taskId: task.id });
  return { taskId: task.id, epoch: task.lease_epoch, stopped: false };
}

export function checkpoint(deps: ControlPlaneDeps, task: TaskRow, runId: string, kind: Checkpoint['kind'], stageIndex: number, hash?: string): void {
  if (task.autonomy_policy !== 'v2_publish') return;
  const planHashValue = hash ?? shared.currentPlan(deps, task).plan_hash;
  const head = task.workspace_path && task.home_path ? gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) : null;
  const digest = head === null ? sha256('no-workspace') : deps.workspace.digest(task.workspace_path!, task.home_path!);
  deps.store.insertCheckpoint(task.id, runId, task.lease_epoch, kind, head, digest, planHashValue, stageIndex);
}

export function renewAuthorization(deps: ControlPlaneDeps, task: TaskRow, runId: string, inTransaction = false): void {
  if (task.autonomy_policy !== 'v2_publish' || !task.plan_version_id) return;
  const plan = shared.currentPlan(deps, task);
  if (!plan.authorization_json) return;
  const previous = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json));
  if (previous.epoch === task.lease_epoch) return;
  const env = shared.environment(deps);
  const authorization = AuthorizationSnapshot.parse({ ...previous, epoch: task.lease_epoch,
    capabilities: previous.capabilities.filter((capability) => env.capabilities.includes(capability)),
    protectedPaths: [...new Set([...previous.protectedPaths, ...env.protectedPaths])],
    commands: env.dependencyPolicy === 'approved_commands' ? previous.commands : [], approvedGateIds: [] });
  const revise = () => {
    const revised = deps.store.insertPlan({ taskId: task.id, goal: plan.goal, context: JSON.parse(plan.context_json) as unknown,
      stages: JSON.parse(plan.stages_json) as unknown, acceptance: JSON.parse(plan.acceptance_json) as unknown,
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as unknown, allowedPaths: JSON.parse(plan.allowed_paths_json) as unknown,
      forbidden: JSON.parse(plan.forbidden_json) as unknown, delivery: plan.delivery, planHash: plan.plan_hash,
      status: 'published', authorization, extras: JSON.parse(plan.extras_json) as unknown });
    deps.store.systemPatch(task.id, { plan_version_id: revised.id });
    deps.store.event({ taskId: task.id, runId, type: 'plan.revised', payload: { fromPlanId: plan.id, toPlanId: revised.id, planHash: plan.plan_hash, reason: 'epoch_renewed' } });
  };
  if (inTransaction) revise(); else deps.store.atomic(revise);
}

export function gate(deps: ControlPlaneDeps, task: TaskRow, runId: string, allowVerifying = false) {
  return gateForAttempt({ store: deps.store, taskId: task.id, runId, epoch: task.lease_epoch, allowVerifying,
    checkpoint: () => checkpoint(deps, deps.store.mustTask(task.id), runId, 'before_gate', allowVerifying ? 3 : 2),
    fence: () => authority.assertEpoch(deps, task.id, task.lease_epoch) });
}
