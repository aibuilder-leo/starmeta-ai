import {
  reworkBinding, requireReworkAuthority, type DeliveryDecisionBody, type P1DecisionContext,
} from '../p1/delivery-decisions';
import { SqliteProjectAccess } from '../p1/project-access';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyReviewReport, renderReviewReport, type ReviewCheck } from '../review-report';
import { gitOk } from '../git';
import { publishDescription, reviewNotes, extractReviewMarker } from '../publish-description';
import type { WorkTarget } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, type ExecutionCommand, classifyPublish, RdError, inheritBudget, requestHash,
  runOpenFor, transitionTask, type ProjectCommand, type ReviewReport, type DeliveryKind,
  type TaskState, type WaitReason, type PublishObservation, type ReconcilePublishBody,
  AnalysisReport, analysisReportIssues, confidenceCeiling, reworkComment,
} from '@starmeta-ai/contracts/rd';
import type { PublishRequest, PublishResult } from '../publisher';
import { reviewSubject } from '../intake/ezone-publisher';
import { codeHostProjectRef } from '../review-target';
import type { ProjectSystemRow } from '../v3-store';
import type { EvidenceRow, NodeRow, PlanRow, RunRow, TaskRow } from '../store';
import { verifyInProject } from './sandbox-budget';
import { describeSandboxVerifyRunner } from '../command-runners';
import { SANDBOX_LIMITS } from '../providers/sandbox';
import {
  AnalysisReportFailure, OBSERVE_UNAVAILABLE_MESSAGE, renderAnalysisReport,
} from '../observations';
import { reviewEvidence } from './candidate-review';
import { designView } from './design-stage';
import { invalidAnalysisReference } from '../analysis-references';
import { contentHash } from '../runtime-files';
import { exportBundle } from '../runners/bundle';
import { retainAcceptedBaseline } from './delivery-baseline';
import { p1RunAuthority } from '../p1/run-authority';
import * as sandboxes from './sandboxes';
import * as overview from './overview';
import * as memory from './memory';
import * as sessionView from './session-view';
import * as gates from './gates';
import * as shared from './shared';
import * as authority from './authority';
import type { ControlPlaneDeps } from './deps';

/** R2 发布核对退避：15 s、1 min、5 min、15 min、60 min；用完 5 次后只保留手动入口。 */
const PUBLISH_RECONCILE_BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

const PUBLISH_RECONCILE_MAX_ATTEMPTS = PUBLISH_RECONCILE_BACKOFF_MS.length;

// Validate against the task's members after authorization and before recording any review or rework.
function requireReworkComment(deps: ControlPlaneDeps, task: TaskRow, comment?: string) {
  const card = designView(deps.store, task);
  const ids = new Set([task.employee_id, card?.designEmployeeId, card?.buildEmployeeId, card?.reviewEmployeeId,
    ...deps.store.v3.teamMembers(task.root_task_id ?? task.id).map(row => row.employee_id)]);
  const names = Array.from(ids, id => id ? deps.store.getEmployee(id)?.name ?? '' : '');
  if (!reworkComment(comment, names)) throw new RdError(ErrorCodes.validation, '请填写具体退回意见，不能只标注成员');
}

// Only the exact, ordered set of unchecked rows of this delivery can be attested.
function requireConfirmation(body: DeliveryDecisionBody, evidence: EvidenceRow | undefined, version: number) {
  if (body.decision !== 'accept') return;
  const confirmation = body.manualConfirmation;
  const checks: Array<{result:string}> = evidence ? JSON.parse(evidence.checks_json) : [];
  const required = checks.flatMap((row, i) => row.result === 'unverified' ? [i] : []);
  if (!required.length && !confirmation) return;
  if (!evidence || evidence.delivery_version !== version || !required.length ||
      confirmation?.evidenceId !== evidence.id || confirmation.checkIndexes.length !== required.length ||
      required.some((i, pos) => confirmation.checkIndexes[pos] !== i)) {
    throw new RdError(ErrorCodes.validation, '请逐项核对当前交付版本的人工验收条件');
  }
}

export async function decide(deps: ControlPlaneDeps, ref: string, deliveryVersion: number, body: DeliveryDecisionBody, key: string | undefined, context?: P1DecisionContext) {
  if (context) return decideP1(deps, ref, deliveryVersion, body, key, context);
  const { commentIds, recurringMemoryRevisionIds, memoryFeedback, remediationMinutes, ...legacyBody } = body;
  if (remediationMinutes !== undefined) throw new RdError(ErrorCodes.validation, '此决定尚未启用人工补救时间记录');
  if (commentIds?.length || recurringMemoryRevisionIds?.length || memoryFeedback?.length) throw new RdError(ErrorCodes.validation, '此决定尚未启用批注或经验关联');
  return shared.idempotent(deps, key, { op: 'decide', ref, ...legacyBody, deliveryVersion }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.state !== 'review' || task.delivery_version !== deliveryVersion) {
      throw new RdError(ErrorCodes.illegal_transition, '当前交付版本不能验收');
    }
    if (task.autonomy_policy === 'v2_publish' && body.decision === 'partial') throw new RdError(ErrorCodes.conflict, 'v2 会话不支持部分完成');
    if (body.decision === 'reject' && (shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready')) throw new RdError(ErrorCodes.not_ready, '员工或环境当前不能返工');
    if (body.decision === 'reject') {
      authority.assertCurrentTaskAuthorization(deps, task);
      requireReworkComment(deps, task, body.comment);
    }
    const delivery = deps.store.artifacts(task.id).find(item => item.delivery_version === deliveryVersion &&
      (item.kind === 'coding_delivery' || item.kind === 'report'));
    const evidence = delivery?.evidence_id
      ? deps.store.listEvidence(task.id).find(row => row.id === delivery.evidence_id)
      : deps.store.latestEvidence(task.id);
    if (delivery?.evidence_id && !evidence) throw new RdError(ErrorCodes.conflict, '当前交付证据缺失');
    requireConfirmation(body, evidence, deliveryVersion);
    const checks = evidence ? JSON.parse(evidence.checks_json) as Array<{ result: string }> : [];
    if (body.decision === 'partial' && !checks.some((check) => check.result === 'unverified')) {
      throw new RdError(ErrorCodes.unauthorized_action, '没有未验证项，不能标记部分完成');
    }
    deps.store.addInput(task.id, 'review', body.comment ?? body.decision);
    if (task.autonomy_policy === 'v2_publish' && body.decision === 'reject' && body.comment?.trim()) {
      deps.store.atomic(() => memory.rememberReview(deps, task, body.comment!));
    }
    deps.store.insertReview({
      taskId: task.id,
      deliveryVersion,
      evidenceId: evidence?.id ?? null,
      decision: body.decision,
      comment: body.comment ?? '',
      scopeChange: body.scopeChange ?? 'none', manualConfirmation: body.manualConfirmation,
    });
    deps.store.resolveHuman(task.id, 'review');
    if (body.decision === 'accept') {
      retainAcceptedBaseline(deps.workspace, task, evidence);
      const next = transitionTask(task.state, task.wait_reason, 'accept', task.autonomy_policy);
      shared.endRun(deps, task.id, 'succeeded', 'accept');
      deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
      deps.lifecycle.onSessionSettled(task.id);
      deps.store.audit('task.accept', '验收通过', { taskId: task.id });
      return { status: 200, body: overview.project(deps, task.id) };
    }
    if (body.decision === 'partial') {
      const next = transitionTask(task.state, task.wait_reason, 'partial', task.autonomy_policy);
      shared.endRun(deps, task.id, 'succeeded', 'partial');
      deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
      deps.store.audit('task.partial', '部分完成', { taskId: task.id });
      return { status: 200, body: overview.project(deps, task.id) };
    }
    if ((body.scopeChange ?? 'none') === 'expand') {
      await deps.lifecycle.beginScopeUpgrade(task, body.comment ?? '扩大范围');
      deps.store.audit('task.reject_expand', '扩范围打回', { taskId: task.id });
      return { status: 200, body: overview.project(deps, task.id) };
    }
    const reworked = startRework(deps, task);
    await deps.lifecycle.dispatch(task.id, reworked.lease_epoch);
    return { status: 200, body: overview.project(deps, task.id) };
  });
}

async function decideP1(deps: ControlPlaneDeps, ref: string, deliveryVersion: number, body: DeliveryDecisionBody, key: string | undefined, context: P1DecisionContext) {
  let task!: TaskRow;
  let evidenceId: string | null = null;
  const saved = context.decisions.commit(deps.store.database, context.caller, key, body, () => {
    task = deps.store.mustTaskByRef(ref);
    const delivery = deps.store.artifacts(task.id).find((item) => item.delivery_version === deliveryVersion &&
      (item.kind === 'coding_delivery' || item.kind === 'report'));
    if (!delivery) throw new RdError(ErrorCodes.not_found, '交付版本不存在');
    evidenceId = delivery.evidence_id;
    const { responsible_user_id } = task as TaskRow & { responsible_user_id?: string | null };
    return { taskId: task.id, projectId: task.project_id, deliveryVersion, evidenceId, responsibleUserId: responsible_user_id ?? null };
  }, (_target, at, operationId) => {
    shared.assertVersion(task, body.expectedVersion);
    if (task.state !== 'review' || task.delivery_version !== deliveryVersion) {
      throw new RdError(ErrorCodes.version_conflict, '当前交付版本不能验收', { currentVersion: task.version });
    }
    if (task.autonomy_policy === 'v2_publish' && body.decision === 'partial') throw new RdError(ErrorCodes.conflict, 'v2 会话不支持部分完成');
    if (body.decision === 'reject') {
      if (body.scopeChange === 'expand') throw new RdError(ErrorCodes.validation, '扩大范围需要新的授权，不能作为普通返工提交');
      if (shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工或环境当前不能返工');
      authority.assertCurrentTaskAuthorization(deps, task);
      requireReworkComment(deps, task, body.comment);
    }
    if (body.decision === 'accept') {
      const evidence = deps.store.listEvidence(task.id).find(row => row.id === evidenceId);
      if (evidenceId && !evidence) throw new RdError(ErrorCodes.conflict, '当前交付证据缺失');
      requireConfirmation(body, evidence, deliveryVersion);
      retainAcceptedBaseline(deps.workspace, task, evidence);
    }
    if (body.decision === 'partial') {
      const evidence = deps.store.latestEvidence(task.id);
      const checks = evidence?.id === evidenceId && evidence ? JSON.parse(evidence.checks_json) as Array<{ result: string }> : [];
      if (!checks.some((check) => check.result === 'unverified')) throw new RdError(ErrorCodes.unauthorized_action, '没有未验证项，不能标记部分完成');
    }
    deps.store.addInput(task.id, 'review', body.comment ?? body.decision);
    if (!context.growth && task.autonomy_policy === 'v2_publish' && body.decision === 'reject' && body.comment?.trim()) {
      memory.rememberReview(deps, task, body.comment);
    }
    const decisionId = deps.store.insertReview({
      taskId: task.id, deliveryVersion, evidenceId, decision: body.decision, manualConfirmation: body.manualConfirmation,
      comment: body.comment ?? '', scopeChange: body.scopeChange ?? 'none', decidedBy: context.caller.subjectId, decidedAt: at,
    });
    if (body.memoryFeedback && body.recurringMemoryRevisionIds) throw new RdError(ErrorCodes.validation, '不可重复提交退回原因');
    const feedback = body.memoryFeedback ?? body.recurringMemoryRevisionIds;
    if (feedback?.length) {
      if (!context.growth || body.decision !== 'reject') throw new RdError(ErrorCodes.validation, '只有退回时可登记经验反馈');
      context.growth.recordRecurrences(context.caller, decisionId, feedback);
    }
    deps.store.resolveHuman(task.id, 'review');
    if (body.decision === 'reject') {
      if (!operationId) throw new RdError(ErrorCodes.conflict, '返工决定缺少操作号');
      startRework(deps, task, true, { operationId, decisionId });
    } else {
      const next = transitionTask(task.state, task.wait_reason, body.decision, task.autonomy_policy);
      shared.endRun(deps, task.id, 'succeeded', body.decision);
      deps.store.patchTask(task.id, body.expectedVersion, { state: next.state, wait_reason: next.waitReason });
    }
    return { decisionId, response: overview.project(deps, task.id) };
  });
  if (!saved.replay && saved.operationId) await context.decisions.dispatchAfterCommit(saved.operationId);
  if (!saved.replay && body.decision !== 'reject') await sandboxes.releaseTaskSandboxes(deps, task.id, true);
  return { status: 200, body: saved.body };
}

function startRework(deps: ControlPlaneDeps, task: TaskRow, inTransaction = false, binding?: { operationId: string; decisionId: string }, endedRun?: RunRow): TaskRow {
  const next = transitionTask(task.state, task.wait_reason, endedRun ? 'resume' : 'rework', task.autonomy_policy);
  const pending = binding ? transitionTask(next.state, next.waitReason, 'block', task.autonomy_policy) : next;
  const epoch = deps.store.bumpEpoch(task.id);
  const previous = endedRun ?? shared.endRun(deps, task.id, 'failed', 'rework');
  const open = runOpenFor('rework');
  const budget = inheritBudget(shared.budgetOf(deps.store.mustTask(task.id)));
  const run = deps.store.insertRun({ taskId: task.id, parentRunId: previous.id, trigger: open.trigger ?? 'rework' });
  const priorReviewNode = deps.store.nodeByType(task.id, 'await_review').id;
  deps.store.appendNodes(task.id, priorReviewNode, ['execute', 'verify', 'publish', 'await_review'], 'active');
  deps.store.patchNode(priorReviewNode, { status: 'succeeded', ended_at: new Date().toISOString() });
  deps.store.patchTask(task.id, deps.store.mustTask(task.id).version, {
    state: pending.state, wait_reason: pending.waitReason, delivery_version: task.delivery_version + 1,
    checkpoint: 'execute', budget_json: JSON.stringify(budget),
  });
  gates.renewAuthorization(deps, deps.store.mustTask(task.id), run.id, inTransaction);
  deps.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: {
    runId: run.id, parentRunId: previous.id, trigger: 'rework', summary: '按原授权返工', ...(binding && { ...binding, epoch }),
  } });
  deps.store.audit('task.rework', '纯纠错打回', { taskId: task.id });
  return deps.store.mustTask(task.id);
}

/** Upgrade queued intents from the previous P1 format before their first dispatch. Historical uncertain writes stay in reconciliation. */
export function bindLegacyQueuedRework(deps: ControlPlaneDeps, command: Extract<ExecutionCommand, { kind: 'rework' }>): void {
  const db = deps.store.database;
  if (!db.raw.isTransaction) throw new RdError(ErrorCodes.conflict, '返工绑定需要待派发事务');
  if (reworkBinding(db, command)) return;
  const intent = db.get(`SELECT 1 FROM p1_rework_commands c
      JOIN p1_delivery_decision_requests d ON d.decision_id=c.decision_id
      WHERE c.operation_id=? AND c.state='queued' AND c.receipt_json IS NULL AND c.request_hash=?
        AND d.project_id=? AND d.task_id=? AND d.decision_id=? AND d.delivery_version=?`,
    command.operationId, requestHash(command), command.projectId, command.taskId, command.payload.decisionId, command.deliveryVersion);
  const task = deps.store.mustTask(command.taskId);
  const last = deps.store.listRuns(task.id).at(-1);
  if (!intent || task.project_id !== command.projectId || task.state !== 'waiting' || task.wait_reason !== 'resource' ||
    task.stopping || task.delivery_version !== command.deliveryVersion || !last?.ended_at || last.end_reason !== 'rework') {
    throw new RdError(ErrorCodes.conflict, '旧返工指令与当前任务状态不匹配');
  }
  requireReworkAuthority(db, new SqliteProjectAccess(db), command);
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  authority.assertCurrentTaskAuthorization(deps, task);
  startRework(deps, task, true, { operationId: command.operationId, decisionId: command.payload.decisionId }, last);
}

/** Claim the transaction-bound run. A restart can resume an acknowledged run only before its first attempt. */
export async function wakeP1Rework(deps: ControlPlaneDeps, command: ExecutionCommand): Promise<void> {
  if (command.kind !== 'rework') throw new RdError(ErrorCodes.validation, '操作类型不匹配');
  const db = deps.store.database;
  const epoch = db.tx(() => {
    const binding = reworkBinding(db, command);
    if (!binding) throw new RdError(ErrorCodes.conflict, '未找到返工决定对应的运行');
    const task = deps.store.mustTask(command.taskId);
    const run = deps.store.mustRun(binding.runId);
    if (task.lease_epoch !== binding.epoch || task.stopping || run.ended_at ||
      task.delivery_version !== command.deliveryVersion + 1 || deps.store.openRun(task.id).id !== run.id) return;
    const woken = db.get("SELECT id FROM run_events WHERE task_id=? AND run_id=? AND type='p1.rework.woken'", task.id, run.id);
    const waitingForLock = woken && task.state === 'waiting' && task.wait_reason === 'resource' && task.checkpoint === 'execute' &&
      db.get("SELECT 1 FROM attempts WHERE run_id=? AND status='exited' AND end_reason='lock'", run.id) &&
      !db.get("SELECT 1 FROM attempts WHERE run_id=? AND (status<>'exited' OR COALESCE(end_reason,'')<>'lock')", run.id);
    if (woken) {
      if (deps.drives.has(task.id) || (!waitingForLock && (task.state !== 'running' || task.checkpoint !== 'execute' ||
        db.get('SELECT 1 FROM attempts WHERE run_id=? LIMIT 1', run.id)))) return;
    } else if (task.state !== 'waiting' || task.wait_reason !== 'resource') return;
    requireReworkAuthority(db, new SqliteProjectAccess(db), command);
    authority.assertEpoch(deps, task.id, binding.epoch);
    authority.assertCurrentTaskAuthorization(deps, task);
    if (task.task_kind !== 'review' && !deps.store.acquireWriteLock(task.id, run.id)) return;
    if (!woken || waitingForLock) {
      const next = transitionTask(task.state, task.wait_reason, 'resume', task.autonomy_policy);
      deps.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
      if (waitingForLock) deps.store.resolveHuman(task.id, 'resource');
    }
    if (!woken) {
      deps.store.event({ taskId: task.id, runId: run.id, type: 'p1.rework.woken', payload: {
        operationId: command.operationId, decisionId: command.payload.decisionId, epoch: binding.epoch,
      } });
    }
    return binding.epoch;
  });
  if (epoch !== undefined) await deps.lifecycle.dispatch(command.taskId, epoch);
}

export function reworkFromInbound(deps: ControlPlaneDeps, task: TaskRow, text: string): TaskRow {
  if (task.state !== 'review' || shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '当前不能返工');
  authority.assertCurrentTaskAuthorization(deps, task);
  const evidence = deps.store.latestEvidence(task.id);
  deps.store.addInput(task.id, 'review', text);
  deps.store.insertReview({ taskId: task.id, deliveryVersion: task.delivery_version, evidenceId: evidence?.id ?? null, decision: 'reject', comment: text, scopeChange: 'none' });
  deps.store.resolveHuman(task.id, 'review');
  return startRework(deps, task, true);
}

export async function replayPublish(deps: ControlPlaneDeps, ref: string, key: string | undefined) {
  return shared.idempotent(deps, key, { ref, op: 'publish' }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    if (task.autonomy_policy === 'v2_publish') throw new RdError(ErrorCodes.unauthorized_action, 'v2 发布对账暂不可用');
    if (shared.killSwitch(deps) || !['verifying', 'review'].includes(task.state)) throw new RdError(ErrorCodes.unauthorized_action, '当前不能发布对账');
    const evidence = deps.store.latestEvidence(task.id);
    if (!evidence) throw new RdError(ErrorCodes.conflict, '还没有可对账的证据');
    const plan = shared.currentPlan(deps, task);
    const result = await reconcilePublish(deps, task, plan, evidence);
    return { status: 200, body: { mr: result, runId: deps.store.listRuns(task.id).at(-1)?.id ?? null } };
  });
}

/** Shared delivery tail: frozen artifacts, nodes, Run, review hand-off. `publishedAlready` is used after an out-of-band publish confirmation. */
export function finishCodingDelivery(deps: ControlPlaneDeps, fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, run: RunRow, node: NodeRow,
  mr: PublishResult | null, deliveryVersion: number, publishedAlready = false): void {
  const frozenEvidence = overview.evidenceJson(deps, evidence);
  const candidateReview = fresh.source_kind === 'task_card'
    ? reviewEvidence(deps.store, fresh.id, evidence.id, deliveryVersion, evidence.commit_sha) : undefined;
  const abandonedChildren = deps.store.children(fresh.id).filter((child) => child.state === 'cancelled')
    .map((child) => ({ childKey: child.child_key, goal: child.goal }));
  deps.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'coding_delivery', path: '', sha256: evidence.commit_sha, baseSha: fresh.base_sha!,
    data: { mr, evidence: frozenEvidence, ...(candidateReview ? {candidateReview} : {}), codingArtifacts: frozenEvidence.codingArtifacts, ...(abandonedChildren.length ? { abandonedChildren } : {}) } });
  deps.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
  const publish = deps.store.nodeByType(fresh.id, 'publish');
  deps.store.patchNode(publish.id, { status: plan.delivery === 'diff' ? 'skipped' : 'succeeded', ended_at: new Date().toISOString() });
  const review = deps.store.nodeByType(fresh.id, 'await_review');
  deps.store.patchNode(review.id, { status: 'waiting', started_at: new Date().toISOString(), ended_at: null });
  const passed = publishedAlready
    ? { state: 'review' as TaskState, waitReason: 'review' as WaitReason }
    : transitionTask(deps.store.mustTask(fresh.id).state, null, 'verify_pass', fresh.autonomy_policy);
  const runRow = deps.store.openRun(fresh.id);
  deps.store.patchRun(runRow.id, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(fresh.id);
  deps.store.systemPatch(fresh.id, { state: passed.state, wait_reason: passed.waitReason, delivery_version: deliveryVersion });
  if (fresh.parent_task_id) {
    const done = transitionTask(passed.state, passed.waitReason, 'mark_done', fresh.autonomy_policy);
    deps.store.patchNode(review.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.patchRun(runRow.id, { status: 'succeeded', ended_at: new Date().toISOString(), end_reason: 'handed_to_parent' });
    deps.store.systemPatch(fresh.id, { state: done.state, wait_reason: done.waitReason });
    deps.store.audit('session.handed_to_parent', '已将验证通过的候选交回父会话', { taskId: fresh.id });
    deps.store.event({ taskId: fresh.id, runId: run.id, type: 'session.handed_to_parent', payload: { summary: '已交回父会话', evidenceId: evidence.id } });
    deps.lifecycle.onSessionSettled(fresh.id);
    return;
  }
  deps.store.openHuman(fresh.id, 'review', { title: '待验收', evidenceId: evidence.id });
  if (mr) {
    deps.store.event({
      taskId: fresh.id,
      runId: run.id,
      type: 'mr.updated',
      payload: { iid: mr.iid, url: mr.url, simulated: mr.simulated, sha: mr.sha, summary: mr.simulated ? '已记录模拟 MR' : '已创建或更新 MR' },
    });
  }
  deps.store.event({ taskId: fresh.id, runId: run.id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '待验收' } });
}

export async function verifyReport(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, nodeId: string, attemptId: string) {
  if (task.work_kind === 'analysis') {
    await verifyAnalysisReport(deps, task, plan, nodeId, attemptId);
    return;
  }
  // v3 评审工作项（沙箱后端）：平台验证 + 分级报告 + 发布评论；v2 只读评审保持原语义。
  const v3Review = sandboxes.sandboxBackendOf(task) === 'sandbox' && task.work_kind === 'review';
  const draft = deps.store.artifacts(task.id).find((item) => item.kind === 'report_draft');
  if (!draft || !task.base_sha || !task.workspace_path || !task.home_path) throw new Error('report.missing');
  if (gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path) || gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== task.base_sha) throw new Error('report.workspace_modified');
  const context = JSON.parse(plan.context_json) as { requiredSectionIds?: unknown };
  const requiredSectionIds = Array.isArray(context.requiredSectionIds) && context.requiredSectionIds.every((value) => typeof value === 'string') ? context.requiredSectionIds as string[] : undefined;
  if (!requiredSectionIds?.length) throw new RdError(ErrorCodes.validation, '评审计划缺少必需覆盖章节');
  deps.store.systemPatch(task.id, { checkpoint: 'execute' });
  const platform = v3Review ? await verifyReviewPlatform(deps, task) : undefined;
  const result = await verifyReviewReport({
    report: JSON.parse(draft.data_json) as ReviewReport, repoPath: task.workspace_path, baseSha: task.base_sha, home: task.home_path,
    requiredSectionIds, requireFindingLevels: v3Review,
  });
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  const deliveryVersion = task.delivery_version || 1;
  const evidence = deps.store.insertEvidence({ taskId: task.id, deliveryVersion, planVersionId: plan.id, commitSha: task.base_sha, baseSha: task.base_sha,
    tests: platform?.tests ?? [], rangeCheck: 'pass', checks: [...(platform?.checks ?? []), ...result.checks],
    replayCmd: platform ? '(平台在独立验证沙箱运行项目验证命令)' : '(只读审查，不执行仓库命令)', passed: true });
  const directory = join(deps.workspace.dataDir, 'artifacts', task.public_number, `v${deliveryVersion}`);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'review.json');
  writeFileSync(path, JSON.stringify(result.report, null, 2), { mode: 0o600 });
  writeFileSync(join(directory, 'review.md'), renderReviewReport(result.report), { mode: 0o600 });
  deps.store.putArtifact({ taskId: task.id, evidenceId: evidence.id, deliveryVersion, kind: 'report', path, sha256: result.reportHash, baseSha: task.base_sha, data: result.report });
  deps.store.finishAttempt(attemptId, 'exited', 'report_integrity_pass');
  deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
  deps.store.patchNode(deps.store.nodeByType(task.id, 'publish').id, { status: 'skipped', ended_at: new Date().toISOString() });
  const reviewNode = deps.store.nodeByType(task.id, 'await_review');
  deps.store.patchNode(reviewNode.id, { status: 'waiting', started_at: new Date().toISOString() });
  deps.store.patchRun(deps.store.openRun(task.id).id, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(task.id);
  if (v3Review) {
    // 评论发布期间保持 `verifying`；结果不明先只读回读，再只补缺失的（技术方案 7.2 第 5 步）。
    const target = shared.parseReviewTarget(task.target_json ? JSON.parse(task.target_json) : null);
    let comments: number;
    try {
      comments = await publishReviewComments(deps, task, target, result.report, deliveryVersion);
    } catch (error) {
      if (error instanceof RdError && error.details?.outcome === 'unknown') {
        enterPublishWait(deps, task.id, 'post_review');
        return;
      }
      throw error;
    }
    // 评审类默认不需要人审：评论发出后到 done，保留可写返工意见的入口。
    deps.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
    deps.store.patchNode(reviewNode.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.resolveHuman(task.id, 'review');
    const done = transitionTask('review', 'review', 'mark_done', task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
    recordReviewPublication(deps, task.id, target.iid, comments, evidence.id, false);
    deps.lifecycle.onSessionSettled(task.id);
    return;
  }
  deps.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
  deps.store.openHuman(task.id, 'review', { title: '审查报告待验收', evidenceId: evidence.id });
  deps.store.event({ taskId: task.id, runId: deps.store.openRun(task.id).id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '已核对报告引用的文件和行号。请判断评审意见是否成立。' } });
}

/**
 * 评审的平台验证（PRD FR-6.7 / 技术方案 7.2 第 2 条）：在独立的验证沙箱对冻结的
 * MR 头提交运行项目 test 命令，结果作为证据提供给员工。提供方不可用即失败关闭。
 */
async function verifyReviewPlatform(deps: ControlPlaneDeps, task: TaskRow): Promise<{ tests: unknown[]; checks: ReviewCheck[] }> {
  const project = shared.projectSnapshot(deps, task);
  const commands = JSON.parse(project.commands_json) as ProjectCommand[];
  if (!commands.some((command) => command.kind === 'test')) {
    return { tests: [], checks: [{ text: '平台验证', result: 'unverified', basis: '项目没配置验证命令。这次只检查了代码。' }] };
  }
  const provider = deps.sandboxProvider?.verificationProvider ?? deps.sandboxProvider;
  if (!provider) throw new RdError(ErrorCodes.not_ready, '验证沙箱提供方不可用，评审不能验证', { reason: 'sandbox_provider_not_configured' });
  if (!task.base_sha || !task.workspace_path || !task.home_path) throw new RdError(ErrorCodes.conflict, '工作区缺失，不能验证');
  const bundle = exportBundle(task.workspace_path, task.home_path, deps.workspace.dataDir, task.base_sha);
  const result = await verifyInProject(deps, task.project_id, {
    provider, taskId: task.id, employeeId: task.employee_id, epoch: task.lease_epoch,
    egress: shared.sandboxEgress(project), limits: SANDBOX_LIMITS,
    baseSha: task.base_sha, candidateSha: task.base_sha, bundle, commands,
    acceptance: [], acceptanceChecks: [], allowedPaths: ['**'], protectedPaths: [],
    controlPlane: { cwd: task.workspace_path, home: task.home_path },
    signal: deps.controllers.get(task.id)?.signal,
    hooks: {
      onAcquired: (handle) => { deps.store.v3.insertSandbox({ id: handle.sandboxId, taskId: task.id, employeeId: task.employee_id, purpose: 'verify',
        provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: task.base_sha! });
        sandboxes.recordReworkSandbox(deps, task.id, task.lease_epoch, handle.sandboxId); },
      onReady: (sandboxId) => { deps.store.v3.updateSandbox(sandboxId, { state: 'ready' }); },
      onImportFailed: (sandboxId) => { deps.store.v3.updateSandbox(sandboxId, { state: 'failed', releasedAt: new Date().toISOString() }); },
      onReleased: (sandboxId, confirmed) => {
        deps.store.v3.updateSandbox(sandboxId, { state: confirmed ? 'released' : 'release_unconfirmed', releasedAt: confirmed ? new Date().toISOString() : null });
      },
    },
  });
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  if (result.unavailable) throw new RdError(ErrorCodes.not_ready, '验证沙箱不可用，评审未通过', { reason: 'sandbox_provider_unavailable' });
  const runner = describeSandboxVerifyRunner(provider);
  deps.store.audit('verify.runner', `项目命令执行单元 ${runner.id}@${runner.version}（评审：独立验证沙箱）`, { taskId: task.id });
  const testIds = new Set(commands.filter((command) => command.kind === 'test').map((command) => command.id));
  const tests = result.tests.filter((record) => testIds.has(record.commandId));
  const testsPassed = tests.length > 0 && tests.every((test) => test.status === 'pass') && result.checks.at(-1)?.result === 'pass';
  return {
    tests: result.tests,
    checks: [{
      text: '在独立环境检查本次提交',
      result: tests.some((test) => test.status === 'fail') ? 'fail' : testsPassed ? 'pass' : 'unverified',
      basis: '这里只列出实际运行的检查。评审结论还需要人工确认。',
    }, ...result.checks],
  };
}

function recordReviewPublication(deps: ControlPlaneDeps, taskId: string, iid: number, comments: number, evidenceId: string | null, reconciled: boolean) {
  const mode = deps.codeHost?.mode;
  const remote = mode === 'github' || mode === 'gitlab';
  const summary = !comments ? '评审完成，没有需要发布的意见。'
    : !remote ? '模拟发送了 ' + comments + ' 条评审意见。'
    : reconciled ? '已核对远端记录，' + comments + ' 条评审意见都已发出。'
    : '员工已发出 ' + comments + ' 条评审意见。';
  // A versioned publication must mean at least one comment reached a real code host.
  deps.store.event({ taskId, runId: null, type: 'review.published',
    payload: { iid, comments, summary, ...(remote && comments > 0 && evidenceId ? { evidenceId } : {}) } });
  deps.store.audit('review.published', (mode === 'github' ? 'PR #' : 'MR !') + iid + ' ' + summary, { taskId });
}

/**
 * 发布评审意见：先按平台 `mr_comments` 幂等记录补发缺失的评论（同一 finding key 不重复），
 * 结果不明抛 `conflict{outcome:'unknown'}`，由 waiting/publish 的只读核对补齐。
 */
async function publishReviewComments(deps: ControlPlaneDeps, task: TaskRow, target: { iid: number; headSha?: string }, report: ReviewReport, deliveryVersion: number): Promise<number> {
  const codeHost = deps.codeHost;
  if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能发布评审意见', { reason: 'code_host_not_configured' });
  const project = shared.projectSnapshot(deps, task);
  const projectRef = codeHostProjectRef(project);
  const notes = reviewNotes({ publicNumber: task.public_number, deliveryVersion, report });
  const existing = new Set(deps.store.v3.mrComments(task.id, deliveryVersion).map((row) => row.finding_key));
  const missing = notes.filter((note) => !existing.has(note.key));
  const opKey = shared.reviewCommentsOpKey(task.id, deliveryVersion);
  deps.store.upsertOp({ taskId: task.id, kind: 'review_comments', key: opKey, requestHash: requestHash({ taskId: task.id, deliveryVersion, keys: notes.map((note) => note.key).sort() }), state: 'pending', result: null });
  try {
    const posted = missing.length ? await codeHost.postReview(projectRef, target.iid, target.headSha!, missing, shared.reviewAccount(task)) : [];
    for (const note of posted) deps.store.v3.insertMrComment({ taskId: task.id, deliveryVersion, findingKey: note.key, remoteNoteId: note.noteId });
    deps.store.updateOp(opKey, 'done', { operation: 'post_review', comments: notes.length });
    return notes.length;
  } catch (error) {
    const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
    deps.store.updateOp(opKey, unknown ? 'unknown' : 'failed', { operation: 'post_review' });
    throw error;
  }
}

/** 分析工作项的必需系统：项目下全部 monitor / log 记录 + 告警来源的 systemId（技术方案 7.3 第 1 条）。 */
function requiredSystemIds(systems: ProjectSystemRow[], task: TaskRow): string[] {
  const ids = systems
    .filter((system) => system.kind === 'monitor' || system.kind === 'log').map((system) => system.id);
  const target = task.target_json ? JSON.parse(task.target_json) as WorkTarget : null;
  if (target?.type === 'alert' && target.systemId && !ids.includes(target.systemId)) ids.push(target.systemId);
  return ids;
}

/**
 * 分析报告的平台校验（技术方案 7.3）：引用必须是平台留存的观察 / 固定基线的代码位置 /
 * 平台读到过的变更；可信度不高于平台上限；`unreadSystems` 由平台填写；全部必需系统
 * 都失败时工作项失败并写“没有结论”。
 */
async function verifyAnalysisReport(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, nodeId: string, attemptId: string): Promise<void> {
  const draft = deps.store.artifacts(task.id).find((item) => item.kind === 'report_draft');
  if (!draft) throw new Error('report.missing');
  const parsed = AnalysisReport.safeParse(JSON.parse(draft.data_json));
  if (!parsed.success) throw new AnalysisReportFailure('validation', `分析报告字段不合法：${parsed.error.issues.map((issue) => issue.message).join('；')}`);
  const report = parsed.data;
  deps.store.systemPatch(task.id, { checkpoint: 'execute' });
  const codeOnly = task.analysis_mode === 'code_only';
  const systems = codeOnly ? [] : deps.store.v3.systemsForProject(deps.store.mustProject(task.project_id).id);
  const requiredSystems = codeOnly ? [] : requiredSystemIds(systems, task);
  if (!codeOnly && requiredSystems.length === 0) throw new AnalysisReportFailure('validation', '项目没有登记监控 / 日志系统，没有可分析的必需系统');
  const observations = deps.observations.successfulObservationIds(task.id);
  const changes = deps.recentChangeRefs.get(task.id) ?? new Set<string>();
  const issues = analysisReportIssues(report, { observations, changes });
  if (codeOnly) {
    const project = shared.projectSnapshot(deps, task);
    const protectedPaths = [...JSON.parse(project.protected_paths_json) as string[], ...shared.environment(deps).protectedPaths];
    if (invalidAnalysisReference(report, task.workspace_path, task.home_path, task.base_sha, protectedPaths)) issues.push('code_ref_invalid');
  }
  if (issues.length) throw new AnalysisReportFailure('validation', `分析报告引用校验未通过（${issues.join('、')}）：已确认结论只能引用平台留存的观察、固定基线的代码位置或平台读到过的变更`);
  const readSystems = deps.observations.readSystems(task.id);
  // 引用校验通过后，先确认实际读取过必需系统。全部未读时不采纳模型自评或生成报告。
  if (!codeOnly && !readSystems.some((systemId) => requiredSystems.includes(systemId))) {
    throw new AnalysisReportFailure('observe_unavailable', OBSERVE_UNAVAILABLE_MESSAGE);
  }
  const ceiling = confidenceCeiling({ requiredSystems, readSystems, claims: report.claims });
  const confidenceRank = { low: 0, medium: 1, high: 2 } as const;
  if (!codeOnly && confidenceRank[report.confidence] > confidenceRank[ceiling]) throw new AnalysisReportFailure('validation', `分析结论可信度 ${report.confidence} 超过平台上限 ${ceiling}`);
  const uncertainty = '未读取监控与日志，线上表现未验证';
  const platformReport: AnalysisReport = codeOnly ? {
    ...report, confidence: ceiling === 'low' || report.confidence === 'low' ? 'low' : 'medium',
    notRuledOut: [...report.notRuledOut.filter(item => item !== uncertainty).slice(0, 7), uncertainty],
    unreadSystems: ['monitor', 'log'],
  } : { ...report, unreadSystems: requiredSystems.filter((systemId) => !readSystems.includes(systemId)) };
  const deliveryVersion = task.delivery_version || 1;
  const evidence = deps.store.insertEvidence({
    taskId: task.id, deliveryVersion, planVersionId: plan.id, commitSha: task.base_sha!, baseSha: task.base_sha!,
    tests: [], rangeCheck: 'pass', checks: [], replayCmd: '(只读分析，不执行仓库命令)', passed: true,
  });
  const directory = join(deps.workspace.dataDir, 'artifacts', task.public_number, `v${deliveryVersion}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'analysis.json');
  const serialized = JSON.stringify(platformReport, null, 2);
  writeFileSync(path, serialized, { mode: 0o600 });
  writeFileSync(join(directory, 'analysis.md'), renderAnalysisReport(platformReport, systems), { mode: 0o600 });
  deps.store.putArtifact({ taskId: task.id, evidenceId: evidence.id, deliveryVersion, kind: 'report', path, sha256: contentHash(serialized), baseSha: task.base_sha!, data: platformReport });
  deps.store.finishAttempt(attemptId, 'exited', 'analysis_report_integrity_pass');
  deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
  deps.store.patchNode(deps.store.nodeByType(task.id, 'publish').id, { status: 'skipped', ended_at: new Date().toISOString() });
  deps.store.patchNode(deps.store.nodeByType(task.id, 'await_review').id, { status: 'waiting', started_at: new Date().toISOString() });
  deps.store.patchRun(deps.store.openRun(task.id).id, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(task.id);
  deps.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
  deps.store.openHuman(task.id, 'review', { title: '分析报告待验收', evidenceId: evidence.id });
  deps.store.event({ taskId: task.id, runId: deps.store.openRun(task.id).id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '已核对分析报告的引用。请根据这些记录判断结论是否成立。' } });
}

/** The exact publish request and live fence used by both `reconcilePublish` and the R2 reconcile path. */
/** Pure construction of the publish request; read-only inspection uses it without the writable guard. */
/** `readOnly`：只读核对（如合并状态同步）不需要上一版评审记录，也不能打开运行。 */
export function buildPublishRequest(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, evidence: EvidenceRow, guard?: () => void, readOnly = false): PublishRequest {
  const fresh = deps.store.mustTask(task.id);
  if (!fresh.workspace_path) throw new RdError(ErrorCodes.conflict, '没有工作区，不能推送');
  const project = shared.projectSnapshot(deps, fresh);
  let previousReview: PublishRequest['previousReview'];
  const intake = authority.intakeForTask(fresh);
  if (!readOnly && plan.delivery === 'merge_request' && evidence.delivery_version > 1 && deps.store.database.get(
    "SELECT 1 FROM run_events WHERE task_id=? AND run_id=? AND type='run.opened' AND json_extract(payload_json,'$.operationId') IS NOT NULL",
    fresh.id, deps.store.openRun(fresh.id).id,
  )) {
    const prior = deps.store.artifacts(fresh.id).find(a => a.kind === 'coding_delivery' && a.delivery_version === evidence.delivery_version - 1);
    const mr = prior && JSON.parse(prior.data_json).mr as PublishResult | null;
    if (!prior || !mr || typeof mr.url !== 'string' || !mr.url || !mr.iid || mr.sha !== prior.sha256) {
      throw new RdError(ErrorCodes.conflict, '找不到上一版的评审记录，请先核对上次提交。');
    }
    previousReview = { iid: mr.iid, url: mr.url, sha: mr.sha };
  }
  return {
    ...(previousReview ? { previousReview } : {}),
    ...(guard ? { guard } : {}),
    signal: deps.controllers.get(task.id)?.signal,
    taskId: fresh.id,
    publicNumber: fresh.public_number,
    branch: fresh.branch,
    sha: evidence.commit_sha,
    title: fresh.title,
    // 平台生成的验证记录（方案第 7 章）：只用证据字段，确定性，便于 R2 对账比较。
    description: intake?.repairTarget === 'ezone-review' ? reviewSubject(intake.issue,fresh.public_number) : publishDescription({
      publicNumber: fresh.public_number,
      planHash: plan.plan_hash,
      baseSha: evidence.base_sha,
      commitSha: evidence.commit_sha,
      rangeCheck: evidence.range_check,
      passed: evidence.passed === 1,
      testsJson: evidence.tests_json,
      checksJson: evidence.checks_json,
      evidenceId: evidence.id,
    }),
    delivery: plan.delivery as DeliveryKind,
    targetBranch: project.base_branch,
    repoPath: project.repo_path,
    cwd: fresh.workspace_path,
  };
}

function publishRequest(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, evidence: EvidenceRow, authorize?: () => void) {
  const publisher = authority.publisherForProject(deps, task.project_id);
  const guard = () => {
    authorize?.();
    authority.assertEpoch(deps, task.id, task.lease_epoch);
    authority.assertDelivery(deps, task, plan.delivery as DeliveryKind);
    const current = deps.store.mustTask(task.id);
    if (deps.state.p1Active) authority.assertP1PublishActor(deps, current);
    if (deps.state.p1Active && publisher.mode !== 'fake') {
      if (sandboxes.sandboxBackendOf(current) !== 'sandbox') throw new RdError(ErrorCodes.unauthorized_action, '此交付未绑定独立工作沙箱');
      authority.assertP1Repository(deps, shared.projectSnapshot(deps, current), current);
      authority.assertP1Repository(deps, deps.store.mustProject(current.project_id), current);
    }
    if (!['verifying', 'review'].includes(current.state) || deps.store.mustEmployee(current.employee_id).state !== 'ready') throw new RdError(ErrorCodes.unauthorized_action, '当前任务不可发布');
    if (deps.store.latestEvidence(task.id)?.id !== evidence.id || (current.delivery_version || 1) !== evidence.delivery_version) throw new RdError(ErrorCodes.fenced, '交付已有新版本，旧证据不可发布');
    authority.assertPlanAuthorization(deps, task, plan, evidence);
  };
  guard();
  return { request: buildPublishRequest(deps, task, plan, evidence, guard), guard, publisher };
}

export async function reconcilePublish(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, evidence: EvidenceRow, authorize?: () => void): Promise<PublishResult> {
  if (task.trial || task.read_only_reason) throw new RdError(ErrorCodes.unauthorized_action, '试运行或只读假设会话不能发布');
  authority.assertDelivery(deps, task, plan.delivery as DeliveryKind);
  if (plan.delivery !== 'push' && plan.delivery !== 'merge_request') {
    throw new RdError(ErrorCodes.unauthorized_action, '计划未授权推送');
  }
  authority.assertPlanAuthorization(deps, task, plan, evidence);
  if (evidence.passed !== 1 || evidence.range_check !== 'pass') {
    throw new RdError(ErrorCodes.unauthorized_action, '验证未通过，不能推送');
  }
  const tests = JSON.parse(evidence.tests_json) as Array<{ unknown: number; failed: number; exitCode: number | null }>;
  if ((!tests.length && authority.intakeForTask(task)?.repairTarget) ||
      tests.some((test) => test.unknown > 0 || test.failed > 0 || test.exitCode !== 0)) {
    throw new RdError(ErrorCodes.unauthorized_action, '存在未执行或失败的检查，不能推送');
  }
  const fresh = deps.store.mustTask(task.id);
  const { request, guard, publisher } = publishRequest(deps, task, plan, evidence, authorize);
  const pushKey = `push:${fresh.branch}:${evidence.commit_sha}`;
  const pushHash = requestHash({ key: pushKey, sha: evidence.commit_sha });
  const seenPush = deps.store.getOp(pushKey);
  if (seenPush?.state !== 'done') {
    deps.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'pending', result: null });
  }
  const publish = async () => {
    try {
      const result = await publisher.publish(request);
      try { guard(); } catch (error) {
        if (deps.state.p1Active) throw new RdError(ErrorCodes.conflict, '发布回执需要核对', { outcome: 'unknown', operation: 'verify_push' });
        throw error;
      }
      return result;
    }
    catch (error) {
      const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
      deps.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: unknown ? 'unknown' : 'failed', result: { operation: error instanceof RdError ? error.details?.operation ?? 'publish' : 'publish' } });
      if (plan.delivery === 'merge_request') deps.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: `create_mr:${fresh.branch}`, requestHash: requestHash({ branch: fresh.branch }), state: unknown ? 'unknown' : 'failed', result: null });
      throw error;
    }
  };
  if (plan.delivery === 'push') {
    const result = await publish();
    deps.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'done', result });
    return result;
  }
  const mrKey = `create_mr:${fresh.branch}`;
  const existing = deps.store.getOp(mrKey);
  if (existing?.state === 'done' && existing.result_json && (JSON.parse(existing.result_json) as PublishResult).sha === evidence.commit_sha) return JSON.parse(existing.result_json) as PublishResult;
  deps.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: mrKey, requestHash: requestHash({ branch: fresh.branch }), state: 'pending', result: null });
  const result = await publish();
  deps.store.atomic(() => {
    deps.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'done', result: { pushed: true, sha: evidence.commit_sha } });
    deps.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: mrKey, requestHash: requestHash({ branch: fresh.branch }), state: 'done', result });
  });
  return result;
}

/** 手动入口：POST /api/sessions/:id/publish/reconcile（需要 Idempotency-Key）。 */
export async function reconcilePublishSession(deps: ControlPlaneDeps, ref: string, body: ReconcilePublishBody, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'publish.reconcile', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    const outcome = task.work_kind === 'review' ? await reconcileReviewComments(deps, task, 'manual') : await reconcileUnknownPublish(deps, task, 'manual');
    return { status: 200, body: { ...sessionView.getSession(deps, task.id), outcome } };
  });
}

export async function reconcileP1PublishSession(deps: ControlPlaneDeps, ref: string, body: ReconcilePublishBody, key: string | undefined, authorize: () => void) {
  authorize();
  const task = deps.store.mustTaskByRef(ref);
  if (!key) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
  const opKey = 'manual:' + task.id + ':' + key;
  const digest = requestHash({ taskId: task.id, ...body });
  const db = deps.store.database;
  const prior = db.get<{ request_hash: string; result_json: string }>(
    "SELECT request_hash,result_json FROM external_ops WHERE idempotency_key=? AND kind='p1_publish_reconcile' AND task_id=?", opKey, task.id);
  if (prior && prior.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '核对请求已变化');
  type Intent = { runId: string; epoch: number; evidenceId: string; outcome?: shared.PublishReconcileOutcome };
  let intent: Intent;
  if (prior) {
    intent = JSON.parse(prior.result_json) as Intent;
    if (intent.outcome) return { status: 200, body: { outcome: intent.outcome } };
  } else {
    shared.assertVersion(task, body.expectedVersion);
    const run = shared.boundP1Run(deps, task);
    const evidence = deps.store.latestEvidence(task.id);
    if (!run || !evidence || task.state !== 'waiting' || task.wait_reason !== 'publish') throw new RdError(ErrorCodes.conflict, '当前没有待核对的发布');
    intent = { runId: run.id, epoch: task.lease_epoch, evidenceId: evidence.id };
    deps.store.upsertOp({ taskId: task.id, kind: 'p1_publish_reconcile', key: opKey, requestHash: digest, state: 'pending', result: intent });
  }
  const run = deps.store.mustRun(intent.runId);
  let outcome: shared.PublishReconcileOutcome;
  if (db.get("SELECT 1 FROM artifacts WHERE task_id=? AND evidence_id=? AND kind='coding_delivery'", task.id, intent.evidenceId) &&
    db.get("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('request.opened','session.handed_to_parent') AND json_extract(payload_json,'$.evidenceId')=?", run.id, intent.evidenceId)) {
    outcome = 'published';
  } else if (run.end_reason === 'publish_conflict') {
    outcome = 'conflict';
  } else {
    if (shared.boundP1Run(deps, task)?.id !== run.id || task.lease_epoch !== intent.epoch || deps.store.latestEvidence(task.id)?.id !== intent.evidenceId) {
      throw new RdError(ErrorCodes.fenced, '核对的交付版本已变化');
    }
    outcome = await reconcileUnknownPublish(deps, task, 'manual', new Date(), authorize);
  }
  authorize();
  deps.store.updateOp(opKey, 'done', { ...intent, outcome });
  return { status: 200, body: { outcome } };
}

/** 自动核对：对到期的 waiting/publish 会话做只读核对（Scheduler 在 reconcileExecutions 之后调用）。 */
export async function reconcilePublishes(deps: ControlPlaneDeps, now: Date, p1Only = false): Promise<void> {
  const failures: unknown[] = [];
  for (const task of deps.store.tasksIn(['waiting'])) {
    if (task.autonomy_policy !== 'v2_publish' || task.wait_reason !== 'publish') continue;
    try {
      if (p1Only && !shared.boundP1Run(deps, task)) continue;
      const view = overview.publishReconcileView(deps, task);
      if (!view || view.autoExhausted || view.attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS) continue;
      if (view.nextAt && Date.parse(view.nextAt) > now.getTime()) continue;
      if (deps.publishReconciles.has(task.id)) continue;
      if (task.work_kind === 'review') await reconcileReviewComments(deps, task, 'auto', now);
      else await reconcileUnknownPublish(deps, task, 'auto', now);
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

/**
 * 评审评论结果不明时的只读核对（技术方案 7.2 第 5 步）：用 `listOwnNotes` 回读自己的
 * 去重标记，只补发缺失的评论；补齐后评审完成（`review:review:mark_done`）。
 * 读取或写入仍不明时按退避重试，达到上限后只保留手动入口。
 */
async function reconcileReviewComments(deps: ControlPlaneDeps, task: TaskRow, reason: 'auto' | 'manual', now = new Date()): Promise<shared.PublishReconcileOutcome> {
  const running = deps.publishReconciles.get(task.id);
  if (running) await running.catch(() => undefined);
  const work = runReviewReconcile(deps, task, reason, now);
  deps.publishReconciles.set(task.id, work);
  try { return await work; } finally { if (deps.publishReconciles.get(task.id) === work) deps.publishReconciles.delete(task.id); }
}

async function runReviewReconcile(deps: ControlPlaneDeps, task: TaskRow, reason: 'auto' | 'manual', now: Date): Promise<shared.PublishReconcileOutcome> {
  const fresh = deps.store.mustTask(task.id);
  if (fresh.work_kind !== 'review' || fresh.state !== 'waiting' || fresh.wait_reason !== 'publish') {
    throw new RdError(ErrorCodes.conflict, '当前会话不在评审意见待核对状态');
  }
  const codeHost = deps.codeHost;
  if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能核对评审意见', { reason: 'code_host_not_configured' });
  const target = shared.parseReviewTarget(fresh.target_json ? JSON.parse(fresh.target_json) : null);
  const reportArtifact = deps.store.artifacts(fresh.id).find((item) => item.kind === 'report');
  if (!reportArtifact) throw new RdError(ErrorCodes.conflict, '评审报告缺失，不能核对评论');
  const deliveryVersion = fresh.delivery_version || 1;
  const report = JSON.parse(reportArtifact.data_json) as ReviewReport;
  const notes = reviewNotes({ publicNumber: fresh.public_number, deliveryVersion, report });
  const project = shared.projectSnapshot(deps, fresh);
  const projectRef = codeHostProjectRef(project);
  const account = shared.reviewAccount(fresh);
  const opKey = shared.reviewCommentsOpKey(fresh.id, deliveryVersion);
  const op = deps.store.getOp(opKey);
  const record = shared.publishReconcileRecord(op?.result_json ?? null);
  let own: Array<{ noteId: string; marker: string }>;
  try {
    own = await codeHost.listOwnNotes(projectRef, target.iid, account);
  } catch {
    return recordPublishReconcileAttempt(deps, fresh, opKey, op?.state ?? 'unknown', record, now, reason);
  }
  const markers = new Set(own.map((note) => note.marker));
  const missing = notes.filter((note) => !markers.has(extractReviewMarker(note.body) ?? ''));
  // 回读到的评论也要落平台幂等记录（只补缺失，不重复发）。
  const keyByMarker = new Map(notes.map((note) => [extractReviewMarker(note.body) ?? '', note.key]));
  for (const ownNote of own) {
    const key = keyByMarker.get(ownNote.marker);
    if (key) deps.store.v3.insertMrComment({ taskId: fresh.id, deliveryVersion, findingKey: key, remoteNoteId: ownNote.noteId });
  }
  try {
    const posted = missing.length ? await codeHost.postReview(projectRef, target.iid, target.headSha!, missing, account) : [];
    for (const note of posted) deps.store.v3.insertMrComment({ taskId: fresh.id, deliveryVersion, findingKey: note.key, remoteNoteId: note.noteId });
  } catch (error) {
    const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
    deps.store.updateOp(opKey, unknown ? 'unknown' : 'failed', { operation: 'post_review' });
    if (unknown) return recordPublishReconcileAttempt(deps, fresh, opKey, 'unknown', record, now, reason);
    throw error;
  }
  deps.store.atomic(() => {
    const current = deps.store.mustTask(fresh.id);
    authority.assertEpoch(deps, current.id, current.lease_epoch);
    deps.store.updateOp(opKey, 'done', { operation: 'post_review', comments: notes.length });
    deps.store.resolveHuman(current.id, 'publish');
    deps.store.patchNode(deps.store.nodeByType(current.id, 'await_review').id, { status: 'succeeded', ended_at: new Date().toISOString() });
    // waiting/publish → review → done；评审类默认不需要人审。
    deps.store.systemPatch(current.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
    const done = transitionTask('review', 'review', 'mark_done', current.autonomy_policy);
    deps.store.systemPatch(current.id, { state: done.state, wait_reason: done.waitReason });
    recordReviewPublication(deps, current.id, target.iid, notes.length, reportArtifact.evidence_id, true);
    deps.lifecycle.onSessionSettled(current.id);
  });
  return 'published';
}

/** 同一会话同时只允许一个核对；手动与自动入口共用。 */
async function reconcileUnknownPublish(deps: ControlPlaneDeps, task: TaskRow, reason: 'auto' | 'manual', now = new Date(), authorize?: () => void): Promise<shared.PublishReconcileOutcome> {
  const running = deps.publishReconciles.get(task.id);
  if (running) { const outcome = await running; authorize?.(); return outcome; }
  const work = runPublishReconcile(deps, task, reason, now, authorize);
  deps.publishReconciles.set(task.id, work);
  try { return await work; } finally { if (deps.publishReconciles.get(task.id) === work) deps.publishReconciles.delete(task.id); }
}

async function runPublishReconcile(deps: ControlPlaneDeps, task: TaskRow, reason: 'auto' | 'manual', now: Date, authorize?: () => void): Promise<shared.PublishReconcileOutcome> {
  const fresh = deps.store.mustTask(task.id);
  // 前置校验：任一不满足都抛 conflict，且不改状态。
  if (fresh.autonomy_policy !== 'v2_publish' || fresh.state !== 'waiting' || fresh.wait_reason !== 'publish') {
    throw new RdError(ErrorCodes.conflict, '当前会话不在发布待核对状态');
  }
  const plan = shared.currentPlan(deps, fresh);
  const evidence = deps.store.latestEvidence(fresh.id);
  if (!evidence) throw new RdError(ErrorCodes.conflict, '没有可核对的发布证据');
  if ((fresh.delivery_version || 1) !== evidence.delivery_version) throw new RdError(ErrorCodes.conflict, '交付版本已变化，不能自动核对');
  const pushKey = `push:${fresh.branch}:${evidence.commit_sha}`;
  const op = deps.store.getOp(pushKey);
  if (!op || !['unknown', 'pending'].includes(op.state)) throw new RdError(ErrorCodes.conflict, '没有待核对的推送记录');
  authority.assertPlanAuthorization(deps, fresh, plan, evidence);
  const check = () => {
    authorize?.();
    if (deps.state.p1Active) {
      const run = shared.boundP1Run(deps, fresh);
      if (!run) throw new RdError(ErrorCodes.fenced, '当前运行缺少企业授权记录');
      p1RunAuthority(deps.store.database, fresh.id, run.id);
      authority.assertP1Repository(deps, shared.projectSnapshot(deps, fresh), fresh);
      authority.assertP1Repository(deps, deps.store.mustProject(fresh.project_id), fresh);
      const current = deps.store.mustTask(fresh.id);
      if (current.lease_epoch !== fresh.lease_epoch || deps.store.latestEvidence(fresh.id)?.id !== evidence.id ||
        current.state !== fresh.state || current.wait_reason !== fresh.wait_reason) throw new RdError(ErrorCodes.fenced, '发布上下文已变化');
      authority.assertPlanAuthorization(deps, fresh, plan, evidence);
    }
  };
  check();
  const record = shared.publishReconcileRecord(op.result_json);
  // 只读请求：不调用可写 guard；读取失败按退避重试，绝不因此写远端。
  const request = buildPublishRequest(deps, fresh, plan, evidence);
  const checkedAt = now;
  let observed: PublishObservation;
  try { observed = await authority.publisherForProject(deps, fresh.project_id).inspect(request); }
  catch { check(); return recordPublishReconcileAttempt(deps, fresh, pushKey, op.state, record, checkedAt, reason); }
  check();
  if (request.previousReview && (observed.mr?.iid !== request.previousReview.iid || observed.mr.url !== request.previousReview.url ||
    (observed.branchSha !== request.previousReview.sha && observed.branchSha !== evidence.commit_sha))) {
    return failPublishConflict(deps, fresh, pushKey, record, observed, checkedAt);
  }
  const priorShas = deps.store.externalOps(fresh.id, 'push').filter((item) => item.state === 'done')
    .map((item) => /^push:.*:([0-9a-f]{40,64})$/.exec(item.idempotency_key)?.[1])
    .filter((sha): sha is string => Boolean(sha));
  const verdict = classifyPublish({ delivery: plan.delivery as 'push' | 'merge_request', expectedSha: evidence.commit_sha,
    expectedDescription: request.description, priorShas, observed });
  if (deps.state.p1Active && verdict === 'published' && plan.delivery === 'merge_request' && !observed.mr?.url) {
    return recordPublishReconcileAttempt(deps, fresh, pushKey, op.state, record, checkedAt, reason);
  }
  if (verdict === 'published') return confirmPublish(deps, fresh, plan, evidence, pushKey, record, observed);
  if (verdict === 'conflict') return failPublishConflict(deps, fresh, pushKey, record, observed, checkedAt);
  return retryPublish(deps, fresh, plan, evidence, pushKey, op.state, record, checkedAt, reason, authorize);
}

/** published：记录已确认的远端结果，走交付收尾（不再跑 verify），进入待审。 */
function confirmPublish(deps: ControlPlaneDeps, fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string,
  record: shared.PublishReconcileRecord, observed: PublishObservation): shared.PublishReconcileOutcome {
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  // Record the remote operation and move the session in one transaction: a crash must not leave
  // waiting/publish with a finished push record that the next reconcile would reject forever.
  deps.store.atomic(() => confirmPublishInTransaction(deps, fresh, plan, evidence, pushKey, record, observed));
  return 'published';
}

function confirmPublishInTransaction(deps: ControlPlaneDeps, fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string,
  record: shared.PublishReconcileRecord, observed: PublishObservation): void {
  const current = deps.store.mustTask(fresh.id);
  const mrKey = `create_mr:${fresh.branch}`;
  const priorMrOp = deps.store.getOp(mrKey);
  let priorMr: Partial<PublishResult> | null = null;
  if (priorMrOp?.result_json) {
    try { priorMr = JSON.parse(priorMrOp.result_json) as Partial<PublishResult>; } catch { priorMr = null; }
  }
  const iid = plan.delivery === 'merge_request' ? observed.mr?.iid ?? null : null;
  const url = observed.mr?.url ?? (priorMr && priorMr.iid === iid && typeof priorMr.url === 'string' ? priorMr.url : null);
  const mr: PublishResult = { simulated: authority.publisherForProject(deps, fresh.project_id).mode === 'fake', pushed: true, iid, url: iid ? url : null, sha: evidence.commit_sha };
  deps.store.updateOp(pushKey, 'done', plan.delivery === 'push' ? mr : { pushed: true, sha: evidence.commit_sha });
  if (plan.delivery === 'merge_request') {
    // 结果写入观察到的 MR 信息；观察不到的 URL 保留原值（可能为 null），不猜测。
    deps.store.updateOp(mrKey, 'done', { ...mr, ...(observed.mr ? { description: observed.mr.description, state: observed.mr.state } : {}) });
  }
  const confirmed = transitionTask(current.state, current.wait_reason, 'publish_confirmed', current.autonomy_policy);
  deps.store.systemPatch(current.id, { state: confirmed.state, wait_reason: confirmed.waitReason });
  deps.store.resolveHuman(current.id, 'publish');
  const run = deps.store.openRun(current.id);
  deps.store.event({ taskId: current.id, runId: run.id, type: 'publish.confirmed',
    payload: { operation: record.operation, sha: overview.shortShaOf(evidence.commit_sha), summary: '发布结果已确认' } });
  finishCodingDelivery(deps, current, plan, evidence, run, deps.store.nodeByType(current.id, 'verify'), mr, evidence.delivery_version, true);
}

/** conflict：远端被他人改动/任务 MR 已关闭或多个 MR。只记录，不推送、不改 MR。 */
function failPublishConflict(deps: ControlPlaneDeps, fresh: TaskRow, pushKey: string, record: shared.PublishReconcileRecord,
  observed: PublishObservation, checkedAt: Date): shared.PublishReconcileOutcome {
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  deps.store.atomic(() => failPublishConflictInTransaction(deps, fresh, pushKey, record, observed, checkedAt));
  return 'conflict';
}

function failPublishConflictInTransaction(deps: ControlPlaneDeps, fresh: TaskRow, pushKey: string, record: shared.PublishReconcileRecord,
  observed: PublishObservation, checkedAt: Date): void {
  const current = deps.store.mustTask(fresh.id);
  const reason = observed.multipleOpenMrs ? 'multiple_mrs'
    : observed.mr && observed.mr.state !== 'opened' ? 'mr_closed' : 'remote_diverged';
  const message = reason === 'multiple_mrs' ? '远端存在多个任务 MR，平台未覆盖；请人工处理后新开会话'
    : reason === 'mr_closed' ? '任务 MR 已关闭、合并或锁定，平台未覆盖；请人工处理后新开会话'
      : '远端分支已被他人改动，平台未覆盖；请人工处理后新开会话';
  deps.store.updateOp(pushKey, 'failed', { operation: record.operation, reason });
  deps.store.resolveHuman(current.id, 'publish');
  const nowIso = checkedAt.toISOString();
  deps.store.patchNode(deps.store.nodeByType(current.id, 'publish').id, { status: 'failed', ended_at: nowIso });
  const run = deps.store.listRuns(current.id).find((item) => item.ended_at === null);
  if (run) deps.store.patchRun(run.id, { status: 'failed', ended_at: nowIso, end_reason: 'publish_conflict' });
  deps.store.releaseSlot(current.id);
  const failed = transitionTask(current.state, current.wait_reason, 'publish_conflict', current.autonomy_policy);
  deps.store.systemPatch(current.id, { state: failed.state, wait_reason: failed.waitReason,
    failure_json: JSON.stringify({ code: 'publish_conflict', message, retryable: false, recoveryAction: 'manual', checkpoint: current.checkpoint }) });
  deps.store.event({ taskId: current.id, runId: run?.id ?? null, type: 'publish.conflict', payload: { summary: message, reason } });
  deps.store.audit('publish.conflict', '发布核对发现远端冲突，未覆盖远端', { taskId: current.id });
  deps.lifecycle.onSessionSettled(current.id);
}

/** absent/partial：紧急停用或员工未就绪时只读核对并顺延；否则用同一份证据补发（不重跑验证、不递增 epoch）。 */
async function retryPublish(deps: ControlPlaneDeps, fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string, opState: string,
  record: shared.PublishReconcileRecord, checkedAt: Date, reason: 'auto' | 'manual', authorize?: () => void): Promise<shared.PublishReconcileOutcome> {
  if (shared.killSwitch(deps) || deps.store.mustEmployee(fresh.employee_id).state !== 'ready') {
    return recordPublishReconcileAttempt(deps, fresh, pushKey, opState, record, checkedAt, reason);
  }
  authority.assertEpoch(deps, fresh.id, fresh.lease_epoch);
  const verifying = transitionTask(fresh.state, fresh.wait_reason, 'publish_retry', fresh.autonomy_policy);
  deps.store.systemPatch(fresh.id, { state: verifying.state, wait_reason: verifying.waitReason });
  deps.store.resolveHuman(fresh.id, 'publish');
  let mr: PublishResult;
  try {
    // 直接复用 reconcilePublish：同一证据、同一份授权与推送闸门，不调用 verifyCandidate，不递增 epoch。
    mr = await reconcilePublish(deps, deps.store.mustTask(fresh.id), plan, evidence, authorize);
  } catch (error) {
    if (error instanceof RdError && error.details?.outcome === 'unknown') {
      enterPublishWait(deps, fresh.id, typeof error.details.operation === 'string' ? error.details.operation : 'publish');
      if (deps.state.p1Active) return recordPublishReconcileAttempt(deps, fresh, pushKey, 'unknown', record, checkedAt, reason);
      return 'still_unknown';
    }
    failPublishRetry(deps, fresh.id, error);
    throw error;
  }
  const current = deps.store.mustTask(fresh.id);
  deps.store.atomic(() => finishCodingDelivery(deps, current, plan, evidence, deps.store.openRun(current.id),
    deps.store.nodeByType(current.id, 'verify'), mr, evidence.delivery_version));
  return 'retried';
}

/** 补发时遇到明确的拒绝/异常：按现有失败语义收尾，避免会话卡在 verifying。 */
function failPublishRetry(deps: ControlPlaneDeps, taskId: string, error: unknown): void {
  const current = deps.store.mustTask(taskId);
  if (current.state !== 'verifying') return;
  const code = error instanceof RdError ? error.code : 'execution_failed';
  deps.store.releaseSlot(taskId);
  const run = deps.store.listRuns(taskId).find((item) => item.ended_at === null);
  if (run) deps.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'publish_retry_failed' });
  const failed = transitionTask(current.state, null, 'runtime_fail', current.autonomy_policy);
  deps.store.systemPatch(taskId, { state: failed.state, wait_reason: failed.waitReason,
    failure_json: JSON.stringify({ code, message: '发布补发失败；已保留验证证据，可重试', retryable: true, recoveryAction: 'retry', checkpoint: current.checkpoint }) });
  deps.lifecycle.onSessionSettled(taskId);
  deps.store.event({ taskId, runId: run?.id ?? null, type: 'task.updated', payload: { summary: '发布补发失败', code } });
}

/** 仍未确认（读取失败、紧急停用、员工未就绪）：写入退避记录，达到上限后只保留手动入口。 */
function recordPublishReconcileAttempt(deps: ControlPlaneDeps, fresh: TaskRow, pushKey: string, opState: string,
  record: shared.PublishReconcileRecord, checkedAt: Date, reason: 'auto' | 'manual'): shared.PublishReconcileOutcome {
  const attempts = record.reconcile.attempts + 1;
  const exhausted = attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS && !record.reconcile.autoExhausted;
  const nextAt = attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS
    ? null : new Date(checkedAt.getTime() + PUBLISH_RECONCILE_BACKOFF_MS[attempts - 1]!).toISOString();
  deps.store.updateOp(pushKey, opState, {
    operation: record.operation,
    reconcile: { attempts, nextAt, lastCheckedAt: checkedAt.toISOString(), autoExhausted: record.reconcile.autoExhausted || exhausted },
  });
  if (exhausted) {
    deps.store.event({ taskId: fresh.id, runId: null, type: 'publish.auto_reconcile_exhausted',
      payload: { attempts, summary: '自动核对已达上限，请到 Web 手动核对' } });
    deps.store.audit('publish.auto_reconcile_exhausted', reason === 'auto' ? '发布自动核对达到上限' : '发布手动核对达到上限', { taskId: fresh.id });
  }
  return 'still_unknown';
}

/** 进入 waiting/publish：节点与 Run 等待、释放槽位、人工待办、事件与 WPS 卡片。 */
export function enterPublishWait(deps: ControlPlaneDeps, taskId: string, operation: string): void {
  const task = deps.store.mustTask(taskId);
  const evidence = deps.store.latestEvidence(taskId);
  const now = new Date();
  if (evidence) {
    // 评审评论与推送使用各自的幂等记录键；结果不明时都先只读核对。
    const opKey = task.work_kind === 'review'
      ? shared.reviewCommentsOpKey(task.id, evidence.delivery_version)
      : `push:${task.branch}:${evidence.commit_sha}`;
    const existing = deps.store.getOp(opKey);
    deps.store.updateOp(opKey, existing?.state ?? 'unknown', {
      operation,
      reconcile: { attempts: 0, nextAt: new Date(now.getTime() + PUBLISH_RECONCILE_BACKOFF_MS[0]).toISOString(), lastCheckedAt: null, autoExhausted: false },
    });
  }
  deps.store.patchNode(deps.store.nodeByType(taskId, 'verify').id, { status: 'succeeded', ended_at: now.toISOString() });
  deps.store.patchNode(deps.store.nodeByType(taskId, 'publish').id, { status: 'waiting', ended_at: null });
  const run = deps.store.listRuns(taskId).find((item) => item.ended_at === null);
  if (run) deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
  deps.store.releaseSlot(taskId);
  const next = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
  deps.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason });
  deps.store.openHuman(taskId, 'publish', { title: '发布结果待核对', operation, sha: evidence?.commit_sha ?? null });
  // 只记录操作、分支与短 SHA；绝不记录远端错误文本。
  deps.store.event({ taskId, runId: run?.id ?? null, type: 'publish.unknown',
    payload: { operation, branch: task.branch, sha: overview.shortShaOf(evidence?.commit_sha) } });
  deps.store.event({ taskId, runId: run?.id ?? null, type: 'request.opened', payload: { type: 'publish', summary: '发布结果待核对' } });
  const current = deps.store.mustTask(taskId);
  if (current.source_kind === 'im_wps') deps.store.automation.enqueue(current, 'publish.unknown', String(current.version), '发布结果待核对');
}

/** 重启检测：verifying 会话存在待确认的推送 / 评审评论记录。 */
export function interruptedPublishOp(deps: ControlPlaneDeps, task: TaskRow): boolean {
  const evidence = deps.store.latestEvidence(task.id);
  if (!evidence) return false;
  const op = deps.store.getOp(task.work_kind === 'review'
    ? shared.reviewCommentsOpKey(task.id, task.delivery_version || 1)
    : `push:${task.branch}:${evidence.commit_sha}`);
  return Boolean(op && (op.state === 'pending' || op.state === 'unknown'));
}
