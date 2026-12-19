import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { gitOk } from '../git';
import { sanitizeEvidenceText } from '../evidence-text';
import {
  ErrorCodes, GateAction, inferTaskKind, taskKindOf, InboundEnvelope, parseMention,
  renderGoalTemplate, resolveAssignee, canonicalJson, sha256, RdError, requestHash, transitionTask,
  transitionTrigger, requiresFirstEnableApproval, alertAnalysisCapabilities, alertRuleProblem, isInboundTriggerKind, type TriggerDefinition, WpsSettings, type WorkTarget,
  WPS_CONTEXT_HEADING, type WpsMessage, type WpsAction, type SessionBudget, type CreateTriggerBody,
  type FireTriggerBody, type RotateTriggerTokenBody, type TriggerStateBody, type TriggerSpec, type UpdateTriggerBody,
  ProposalReport, type ProposalDecisionBody,
} from '@starmeta-ai/contracts/rd';
import type { TaskRow } from '../store';
import type { TriggerRow } from '../automation-store';
import {
  ingest, ingestDirect, proposalReasonFingerprint, skipReasonText, type InboundOptions,
  type InboundResult,
} from '../inbound';
import { ingestGitlab } from '../gitlab-inbound';
import { ingestGithub } from '../github-inbound';
import { currentGatePolicy } from '../gates';
import * as overview from './overview';
import * as shared from './shared';
import type { ControlPlaneDeps } from './deps';

export function inboundSettings(deps: ControlPlaneDeps) {
  return { gitlab: { enabled: deps.store.getSetting('inbound.gitlab.enabled') === true, secretConfigured: Boolean(process.env.STARMATE_GITLAB_WEBHOOK_SECRET) },
    wps: { ...wpsSettings(deps), secretConfigured: Boolean(process.env.STARMATE_WPS_SIGNING_SECRET) } };
}

export function wpsSettings(deps: ControlPlaneDeps): WpsSettings {
  return WpsSettings.parse({ enabled: deps.store.getSetting('inbound.wps.enabled') === true,
    ownerUserIds: deps.store.getSetting('inbound.wps.ownerUserIds') ?? [],
    botName: deps.store.getSetting('inbound.wps.botName') ?? '星伴',
    chatProjects: deps.store.getSetting('inbound.wps.chatProjects') ?? {} });
}

export function updateWpsSettings(deps: ControlPlaneDeps, settings: WpsSettings) {
  for (const projectId of Object.values(settings.chatProjects)) deps.store.mustProject(projectId);
  deps.store.atomic(() => {
    deps.store.setSetting('inbound.wps.enabled', settings.enabled);
    deps.store.setSetting('inbound.wps.ownerUserIds', settings.ownerUserIds);
    deps.store.setSetting('inbound.wps.botName', settings.botName);
    deps.store.setSetting('inbound.wps.chatProjects', settings.chatProjects);
    deps.store.audit('wps.settings', '更新 WPS 模拟连接设置', {});
  });
  return inboundSettings(deps);
}

export async function ingestWps(deps: ControlPlaneDeps, message: WpsMessage): Promise<InboundResult> {
  const settings = wpsSettings(deps);
  if (!settings.ownerUserIds.includes(message.sender.userId)) {
    deps.store.atomic(() => {
      const key = `im_wps:${message.messageId}`;
      if (deps.store.automation.inboundByKey(key)) return;
      const envelope = InboundEnvelope.parse({ source: 'im_wps', dedupeKey: key, occurredAt: message.sentAt,
        actor: { kind: 'im_user', externalId: message.sender.userId }, text: '', refs: { chatId: message.chatId, messageId: message.messageId } });
      const inbound = deps.store.automation.insertInbound(envelope, null, new Date().toISOString(), sha256(canonicalJson(message.context)));
      deps.store.automation.setInboundOutcome(inbound.id, 'ignored', null);
      deps.store.audit('wps.ignored', '忽略未映射的 WPS 发送者', {});
    });
    return { outcome: 'ignored' };
  }
  const employees = deps.store.listEmployees();
  const allowedNames = [settings.botName, ...employees.map((employee) => employee.name)]
    .filter((name) => message.mentions.some((mention) => mention.name === name));
  const mention = parseMention(message.text, allowedNames);
  const projectId = Object.prototype.hasOwnProperty.call(settings.chatProjects, message.chatId) ? settings.chatProjects[message.chatId] :
    deps.store.listProjects().length === 1 ? deps.store.listProjects()[0]!.id : undefined;
  const original = mention?.goalWithoutMention.trim() ?? '';
  // The synthetic sender supplies only pre-mention context; every line remains untrusted data.
  const lines = message.context.slice(-20).map((item) => {
    const name = typeof item.sender === 'string' ? item.sender : item.sender.name;
    return sanitizeEvidenceText(`${name}: ${item.text}`, { maxBytes: 17000 }).text.replace(/[\r\n]+/g, ' ').slice(0, 200);
  });
  const goal = `${original}${lines.length ? `\n\n${WPS_CONTEXT_HEADING}\n${lines.join('\n')}` : ''}`.slice(0, 4000);
  const envelope = InboundEnvelope.parse({ source: 'im_wps', dedupeKey: `im_wps:${message.messageId}`, occurredAt: message.sentAt,
    actor: { kind: 'im_user', externalId: message.sender.userId }, text: goal, refs: { chatId: message.chatId, messageId: message.messageId },
    ...(projectId ? { projectHint: projectId } : {}) });
  const contextDigest = sha256(canonicalJson(message.context));
  const explicit = mention && mention.name !== settings.botName ? employees.find((employee) => employee.name === mention.name) : undefined;
  const disposition = !mention || !original ? 'ignored' : !projectId ? 'needs_project' : 'create';
  return ingestDirect({
    store: deps.store, killSwitch: () => shared.killSwitch(deps),
    authorized: () => {
      const current = wpsSettings(deps);
      return current.enabled && current.ownerUserIds.includes(message.sender.userId);
    },
    prepare: async () => {
      const taskKind = inferTaskKind(original);
      const candidates = await Promise.all(deps.store.listEmployees().map(async (employee) => {
        const configuration = await shared.configuration(deps, employee).catch(() => null);
        return { id: employee.id, name: employee.name, state: configuration ? employee.state : 'needs_setup' as const,
          projectIds: deps.store.readyEmployeeProjects(employee.id), capabilityCeiling: configuration?.template.capabilityCeiling ?? [], position: configuration?.template.position };
      }));
      const assignment = resolveAssignee({ goal: '', intentText: original, explicitEmployeeId: explicit?.id, projectId: projectId!, taskKind, employees: candidates });
      if (!assignment.ok) throw new RdError(ErrorCodes.not_ready, '没有可接活的员工');
      const body: shared.InsertSessionBody = { goal, employeeId: assignment.employeeId, projectId: projectId!, taskKind, requestId: `inbound:${envelope.dedupeKey}` };
      const assigned = { employeeId: assignment.employeeId, via: assignment.via,
        ...(assignment.reassignedFrom ? { reassignedFrom: assignment.reassignedFrom } : {}),
        ...(assignment.reassignReason ? { reassignReason: assignment.reassignReason } : {}) };
      return { body, assignment: assigned, prepared: await deps.lifecycle.prepareSession(body) };
    },
    insert: (prepared, inboundId) => {
      const employee = deps.store.mustEmployee(prepared.body.employeeId);
      const current = wpsSettings(deps);
      const projects = deps.store.listProjects();
      const currentProject = Object.prototype.hasOwnProperty.call(current.chatProjects, message.chatId) ? current.chatProjects[message.chatId] :
        projects.length === 1 ? projects[0]!.id : undefined;
      if (employee.state !== 'ready' || employee.active_revision_id !== prepared.prepared.employee.active_revision_id ||
        currentProject !== prepared.body.projectId ||
        !deps.store.readyEmployeeProjects(employee.id).includes(prepared.body.projectId) ||
        deps.store.mustProject(prepared.body.projectId).version !== prepared.prepared.project.version ||
        shared.environment(deps).version !== prepared.prepared.environment.version) throw new RdError(ErrorCodes.version_conflict, '来源配置已变化，请重试');
      return deps.lifecycle.insertPreparedSession(prepared.body, prepared.body, prepared.prepared, {
        assignment: prepared.assignment, runnerPref: 'auto', sourceKind: 'im_wps', sourceRef: envelope.refs, inboundEventId: inboundId,
      });
    },
    dispatch: (task) => deps.lifecycle.dispatch(task.id, task.lease_epoch),
  }, envelope, contextDigest, disposition);
}

export async function actWps(deps: ControlPlaneDeps, action: WpsAction) {
  if (!wpsSettings(deps).ownerUserIds.includes(action.sender.userId)) {
    const key = `wps-action:${action.actionId}`;
    if (!deps.store.getIdem(key)) {
      await shared.idempotent(deps, key, action, async () => {
        deps.store.audit('wps.action_ignored', '忽略未映射的 WPS 操作', {});
        return { status: 200, body: { outcome: 'ignored' } };
      });
    }
    return { outcome: 'ignored' };
  }
  const result = await shared.idempotent<{ outcome: string; summary?: string }>(deps, `wps-action:${action.actionId}`, action, async () => {
    if (shared.killSwitch(deps) || !wpsSettings(deps).enabled || !wpsSettings(deps).ownerUserIds.includes(action.sender.userId)) {
      return { status: 200, body: { outcome: 'ignored' } };
    }
    const task = deps.store.mustTaskByRef(action.sessionId);
    if (task.source_kind !== 'im_wps') throw new RdError(ErrorCodes.unauthorized_action, '来源不支持 WPS 操作');
    const cardKey = action.kind === 'gate_decision' ? `${task.id}:gate.opened:${action.gateId}` :
      deps.store.automation.outboxForSession(task.id).filter((row) => row.kind === 'question.asked').at(-1)?.dedupe_key ?? '';
    const knownMessage = action.messageId && deps.store.automation.outboxForSession(task.id)
      .some((row) => row.dedupe_key === cardKey && row.external_ref === action.messageId) ? action.messageId : undefined;
    let outcome = 'applied';
    if (action.kind === 'gate_decision') {
      const gate = deps.store.gates(task.id).find((item) => item.id === action.gateId);
      if (!gate || gate.state !== 'pending' || gate.epoch !== task.lease_epoch || task.version !== action.expectedVersion ||
        task.state !== 'waiting' || task.wait_reason !== 'gate') outcome = 'stale';
      else {
        const rules = (JSON.parse(gate.summary_json) as { ruleIds: string[] }).ruleIds;
        const gateAction = GateAction.parse(JSON.parse(gate.action_json));
        if (rules.includes('out_of_scope') || gateAction.kind === 'push' || gateAction.kind === 'delete_paths' || gateAction.kind === 'budget') outcome = 'web_required';
      }
    }
    if (outcome === 'applied') {
      try {
        if (action.kind === 'gate_decision') await deps.lifecycle.decideGate(task.id, action.gateId,
          { expectedVersion: action.expectedVersion, decision: action.decision, note: action.note }, `wps-gate:${action.actionId}`, 'im_wps');
        else await deps.lifecycle.answer(task.id, { expectedVersion: action.expectedVersion, answers: action.answers }, `wps-answer:${action.actionId}`);
      } catch (error) {
        if (error instanceof RdError && ['version_conflict', 'conflict', 'illegal_transition', 'fenced'].includes(error.code)) outcome = 'stale';
        else throw error;
      }
    }
    const summary = outcome === 'stale' ? '状态已变化，请到 Web 查看' : outcome === 'web_required' ? '请到 Web 处理' : '已处理';
    deps.store.automation.enqueueWpsUpdate(task, action.actionId, knownMessage, cardKey, summary);
    deps.store.audit('wps.action', summary, { taskId: task.id });
    return { status: 200, body: { outcome, summary } };
  });
  return result.body;
}

export function getWpsSource(deps: ControlPlaneDeps, ref: string) {
  const task = deps.store.mustTaskByRef(ref);
  if (task.source_kind !== 'im_wps') throw new RdError(ErrorCodes.not_found, '没有 WPS 来源');
  const source = JSON.parse(task.source_ref_json) as { chatId: string; messageId: string };
  const inbound = task.inbound_event_id ? deps.store.automation.inboundById(task.inbound_event_id) : undefined;
  return { source: { ...source, sentAt: inbound?.occurred_at ?? task.created_at, goal: task.goal },
    cards: deps.store.automation.outboxForSession(task.id).map((row) => ({ kind: row.kind, state: row.state,
      at: row.created_at, summary: (JSON.parse(row.payload_json) as { summary: string }).summary,
      card: JSON.parse(row.payload_json) as unknown })) };
}

export async function createTrigger(deps: ControlPlaneDeps, body: CreateTriggerBody, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'create_trigger', ...body }, async () => {
    const previous = deps.store.automation.triggerByRequest(body.requestId);
    if (previous) {
      if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同规则');
      return { status: 201, body: { trigger: overview.triggerJson(deps, previous), apiToken: undefined as string | undefined } };
    }
    const employee = deps.store.mustEmployee(body.employeeId);
    deps.store.mustProject(body.projectId);
    if (!deps.store.readyEmployeeProjects(employee.id).includes(body.projectId)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目');
    const alertProblem = alertRuleProblem(body);
    if (alertProblem) throw new RdError(ErrorCodes.validation, alertProblem);
    if (body.spec.kind === 'alert') await assertAlertAnalyst(deps, employee.id, body.projectId);
    const token = isInboundTriggerKind(body.spec.kind) ? randomBytes(32).toString('base64url') : undefined;
    const created = deps.store.atomic(() => {
      const trigger = deps.store.automation.insertTrigger(body, body.requestId, requestHash(body), token ? sha256(token) : null);
      deps.store.automation.triggerEvent(trigger.id, 'trigger.created', { state: 'draft' });
      deps.store.audit('trigger.create', `创建自动规则 ${trigger.name}`, { employeeId: employee.id });
      return trigger;
    });
    return { status: 201, body: { trigger: overview.triggerJson(deps, created), apiToken: token } };
  }, ({ trigger }) => ({ trigger }));
}

export async function updateTrigger(deps: ControlPlaneDeps, id: string, body: UpdateTriggerBody, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'update_trigger', id, ...body }, async () => {
    const current = deps.store.automation.mustTrigger(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
    if (current.state === 'disabled') throw new RdError(ErrorCodes.illegal_transition, '已停用的规则不能修改');
    if (body.spec && body.spec.kind !== current.kind) throw new RdError(ErrorCodes.validation, '改变规则类型需要新建规则');
    const alertProblem = alertRuleProblem({ spec: { kind: current.kind }, taskKind: current.task_kind,
      workKind: body.workKind ?? current.work_kind ?? undefined, mode: body.mode ?? current.mode });
    if (alertProblem) throw new RdError(ErrorCodes.validation, alertProblem);
    const patch: Record<string, string | number | null> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.spec !== undefined) { patch.spec_json = JSON.stringify(body.spec); patch.next_run_at = null; }
    if (body.goalTemplate !== undefined) patch.goal_template = body.goalTemplate;
    if (body.runnerPref !== undefined) patch.runner_pref = body.runnerPref;
    if (body.budget !== undefined) patch.budget_json = JSON.stringify(body.budget);
    if (body.dailyLimit !== undefined) patch.daily_limit = body.dailyLimit;
    if (body.maxConcurrency !== undefined) patch.max_concurrency = body.maxConcurrency;
    if (body.consecutiveFailureLimit !== undefined) patch.consecutive_failure_limit = body.consecutiveFailureLimit;
    // v3 值守字段：类型、处理方式（直接做 / 只提议）与是否算值守职责。
    // 工作类型决定权限模式：两者同步更新，否则改成评审的旧编码规则仍会按编码执行。
    if (body.workKind !== undefined) { patch.work_kind = body.workKind; patch.task_kind = taskKindOf(body.workKind); }
    if (body.mode !== undefined) patch.mode = body.mode;
    if (body.duty !== undefined) patch.duty = body.duty ? 1 : 0;
    // 已启用的规则改配置后，原来或修改后需要首次确认（自动改代码、发布）的都先暂停，等人重新确认。
    const next = { workKind: (body.workKind ?? current.work_kind ?? undefined), taskKind: (patch.task_kind as TaskRow['task_kind'] | undefined) ?? current.task_kind,
      mode: body.mode ?? current.mode } as TriggerDefinition;
    if (current.state === 'enabled' && (current.task_kind === 'coding' || requiresFirstEnableApproval(next))) {
      patch.state = 'paused'; patch.state_reason = 'needs_reconfirm';
    }
    const updated = deps.store.atomic(() => {
      const rule = deps.store.automation.patchTrigger(id, current.version, patch);
      deps.store.automation.triggerEvent(id, 'trigger.config_updated', { version: rule.version, state: rule.state });
      deps.store.audit('trigger.update', '更新自动规则', { employeeId: rule.employee_id });
      return rule;
    });
    return { status: 200, body: { trigger: overview.triggerJson(deps, updated, true) } };
  });
}

/**
 * 重新签发入站令牌：没有令牌的旧告警职责、或令牌泄露时使用。旧令牌立即失效；新令牌只在这次响应里出现，
 * 幂等重放不会再返回它。
 */
export async function rotateTriggerToken(deps: ControlPlaneDeps, id: string, body: RotateTriggerTokenBody, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'rotate_trigger_token', id, ...body }, async () => {
    const current = deps.store.automation.mustTrigger(id);
    if (!isInboundTriggerKind(current.kind)) throw new RdError(ErrorCodes.validation, '只有 API 和告警规则有入站令牌');
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
    if (current.state === 'disabled') throw new RdError(ErrorCodes.illegal_transition, '已停用的规则不能签发令牌');
    const token = randomBytes(32).toString('base64url');
    const updated = deps.store.atomic(() => {
      // 换令牌不是配置变更：已批准的版本随之顺延，暂停后仍能直接恢复。
      const rule = deps.store.automation.patchTrigger(id, current.version, { api_token_hash: sha256(token),
        ...(current.approved_version === current.version ? { approved_version: current.version + 1 } : {}) });
      deps.store.automation.triggerEvent(id, 'trigger.token_rotated', { version: rule.version });
      deps.store.audit('trigger.token_rotate', `重新签发入站令牌 ${rule.name}`, { employeeId: rule.employee_id });
      return rule;
    });
    return { status: 200, body: { trigger: overview.triggerJson(deps, updated, true), apiToken: token as string | undefined } };
  }, ({ trigger }) => ({ trigger }));
}

export async function setTriggerState(deps: ControlPlaneDeps, id: string, body: TriggerStateBody, key: string | undefined) {
  return shared.idempotent<{ trigger: ReturnType<typeof overview.triggerJson>; trial?: InboundResult }>(deps, key, { op: 'trigger_state', id, ...body }, async () => {
    const current = deps.store.automation.mustTrigger(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
    if (body.event === 'start_trial') {
      transitionTrigger(current.state, body.event);
      const spec = JSON.parse(current.spec_json) as TriggerSpec;
      const now = new Date();
      const envelope = InboundEnvelope.parse({
        source: spec.kind === 'alert' ? 'api' : spec.kind, dedupeKey: `trial:${id}:${current.version + 1}`, occurredAt: now.toISOString(),
        actor: { kind: 'local_user', externalId: 'owner' },
        text: spec.kind === 'schedule' ? '' : body.sample?.text ?? '', refs: body.sample?.refs ?? {}, triggerId: id,
      });
      const result = await ingestEnvelope(deps, envelope, id, { trial: true, expectedVersion: current.version, now });
      return { status: 200, body: { trigger: overview.triggerJson(deps, deps.store.automation.mustTrigger(id), true), trial: result } };
    }
    const next = transitionTrigger(current.state, body.event);
    const enabling = next === 'enabled';
    // 启用前复查：创建后项目可能新登记了监控或日志，员工也可能换了岗位。
    if (enabling && current.kind === 'alert') await assertAlertAnalyst(deps, current.employee_id, current.project_id);
    // 首次启用需要人确认：只有“直接做且会改代码”的职责或发布职责（技术方案 3.7）。
    // 只提议（mode='propose'）不写代码、不发布，因此不需要这次确认。
    const needsApproval = requiresFirstEnableApproval({
      workKind: current.work_kind ?? undefined, taskKind: current.task_kind, mode: current.mode,
    } as TriggerDefinition);
    if (enabling && needsApproval && current.work_kind !== 'release' &&
      currentGatePolicy(deps.store).rules.find((rule) => rule.id === 'first_coding_trigger')?.level !== 'confirm') {
      throw new RdError(ErrorCodes.unauthorized_action, '自动改代码已被闸门策略禁止');
    }
    const needsAck = enabling && needsApproval && current.approved_version !== current.version;
    if (needsAck && body.acknowledgeCodingAutonomy !== true) throw new RdError(ErrorCodes.unauthorized_action, '启用自动改代码规则需要确认自主执行');
    const approved = current.approved_version === current.version || (needsAck && body.acknowledgeCodingAutonomy === true);
    const interrupted: string[] = [];
    const updated = deps.store.atomic(() => {
      const rule = deps.store.automation.patchTrigger(id, current.version, {
        state: next, state_reason: body.event === 'auto_pause' ? 'consecutive_failures' : null,
        approved_version: approved ? current.version + 1 : current.approved_version,
      });
      deps.store.automation.triggerEvent(id, 'trigger.state_changed', { state: next, event: body.event });
      if (needsAck) {
        // first_coding_trigger is rule-bound, so its approval is audited rather than stored in session gates.
        deps.store.audit('trigger.coding_enable_ack', '已确认自动改代码', { employeeId: current.employee_id });
        deps.store.automation.triggerEvent(id, 'trigger.coding_enable_ack', { version: rule.version });
      }
      deps.store.audit('trigger.state', `规则状态 ${next}`, { employeeId: current.employee_id });
      if (next === 'disabled') {
        const affected = deps.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting', 'review', 'failed', 'stopped'])
          .filter((task) => task.trigger_id === id);
        for (const task of affected) {
          deps.store.bumpEpoch(task.id);
          if (['understanding', 'running', 'verifying'].includes(task.state)) {
            const stopped = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
            deps.store.stopAttempts(task.id, 'trigger_disabled');
            deps.store.releaseSlot(task.id);
            const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
            if (run) deps.store.patchRun(run.id, { status: 'paused', end_reason: 'trigger_disabled' });
            deps.store.systemPatch(task.id, { state: stopped.state, wait_reason: stopped.waitReason, stopping: 0 });
            interrupted.push(task.id);
          }
          deps.store.event({ taskId: task.id, runId: null, type: 'trigger.disabled', payload: { summary: '来源规则已停用，自动授权已撤回' } });
        }
      }
      return rule;
    });
    await Promise.all(interrupted.map((taskId) => deps.lifecycle.interrupt(taskId)));
    return { status: 200, body: { trigger: overview.triggerJson(deps, updated, true) } };
  });
}

export function verifyTriggerToken(deps: ControlPlaneDeps, triggerId: string, token: string, localToken: string): boolean {
  const trigger = deps.store.automation.getTrigger(triggerId);
  if (!token || token === localToken || !trigger || !isInboundTriggerKind(trigger.kind) || !trigger.api_token_hash) return false;
  const actual = Buffer.from(sha256(token)); const expected = Buffer.from(trigger.api_token_hash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function fireTrigger(deps: ControlPlaneDeps, triggerId: string, body: FireTriggerBody) {
  const trigger = deps.store.automation.mustTrigger(triggerId);
  if (!isInboundTriggerKind(trigger.kind)) throw new RdError(ErrorCodes.validation, '该规则不是 API 或告警规则');
  // 告警编号与系统由平台写入引用，覆盖正文里的同名字段。
  const alert = trigger.kind === 'alert' ? { alertId: body.externalId, ...(body.systemId ? { systemId: body.systemId } : {}) } : {};
  const envelope = InboundEnvelope.parse({
    source: 'api', dedupeKey: `api:${triggerId}:${body.externalId}`, occurredAt: new Date().toISOString(),
    actor: { kind: 'api_client', externalId: triggerId }, text: body.text,
    refs: { ...body.refs, ...(body.targetRef !== undefined ? { targetRef: body.targetRef } : {}), ...alert }, triggerId,
  });
  return ingestEnvelope(deps, envelope, triggerId);
}

/**
 * 告警排查需要的能力：项目登记了监控或日志时要能读取这些系统，否则至少能读代码并提交报告。
 * 与派发分析工作项时的检查一致，避免规则能启用、告警来了却建不出任务。
 */
async function assertAlertAnalyst(deps: ControlPlaneDeps, employeeId: string, projectId: string) {
  const employee = deps.store.mustEmployee(employeeId);
  const withSystems = deps.store.v3.systemsForProject(projectId).some((system) => system.kind === 'monitor' || system.kind === 'log');
  const required = alertAnalysisCapabilities(withSystems);
  const environment = shared.environment(deps);
  const ceiling = (await shared.configuration(deps, employee))?.template.capabilityCeiling ?? [];
  if (!required.every((capability) => environment.capabilities.includes(capability) && ceiling.includes(capability))) {
    throw new RdError(ErrorCodes.not_ready, withSystems ? '负责员工不能读取项目登记的监控和日志，无法排查告警' : '负责员工不能提交只读分析报告，无法排查告警');
  }
}

/**
 * 告警工作项的目标：告警编号取平台写入的引用；系统只认本项目登记过的，
 * 这样分析阶段会把它列为必需读取的系统，未登记的不会被当成证据来源。
 */
function alertTarget(deps: ControlPlaneDeps, projectId: string, event: InboundEnvelope): WorkTarget {
  const systemId = event.refs.systemId;
  const registered = systemId && deps.store.v3.systemsForProject(projectId).some((system) => system.id === systemId);
  return { type: 'alert', externalId: (event.refs.alertId || event.dedupeKey).slice(0, 200), ...(registered ? { systemId } : {}) };
}

export async function ingestEnvelope(deps: ControlPlaneDeps, envelope: InboundEnvelope, triggerId: string, options: InboundOptions = {}) {
  return ingest({
    store: deps.store,
    killSwitch: () => shared.killSwitch(deps),
    prepare: async (trigger, event) => {
      const goal = renderGoalTemplate(trigger.goal_template, { text: event.text, ...event.refs });
      if (!goal.trim()) throw new RdError(ErrorCodes.validation, '自动规则生成的目标不能为空');
      // 工作项类型只来自规则配置：事件正文是外部数据，不能改变类型或权限（AC-V3-16）。
      const mergeRequestIid = event.refs.mergeRequestIid ? Number(event.refs.mergeRequestIid) : undefined;
      const body: shared.InsertSessionBody = { goal, employeeId: trigger.employee_id, projectId: trigger.project_id,
        // 只提议的职责把提案本身作为工作项（只读类型）；直接做则用规则配置的工作项类型。
        taskKind: trigger.mode === 'propose' ? taskKindOf('proposal') : trigger.task_kind, requestId: `inbound:${event.dedupeKey}`,
        ...(trigger.mode === 'propose' ? { workKind: 'proposal' as const } : trigger.work_kind ? { workKind: trigger.work_kind } : {}),
        ...(mergeRequestIid && Number.isInteger(mergeRequestIid) && mergeRequestIid > 0 ? { mergeRequestIid } : {}),
        ...(trigger.kind === 'alert' && trigger.mode !== 'propose' ? { target: alertTarget(deps, trigger.project_id, event) } : {}) };
      return { body, prepared: await deps.lifecycle.prepareSession(body) };
    },
    insert: (trigger, event, prepared, inboundId, trial) => {
      const task = deps.lifecycle.insertPreparedSession(prepared.body, prepared.body, prepared.prepared, {
        assignment: { employeeId: trigger.employee_id, via: 'explicit' }, runnerPref: trigger.runner_pref,
        sourceKind: event.source, sourceRef: { ...event.refs, ...(trigger.mode === 'propose' ? { reasonFingerprint: proposalReasonFingerprint(event) } : {}) },
        inboundEventId: inboundId, triggerId: trigger.id, trial,
        budget: JSON.parse(trigger.budget_json) as SessionBudget,
      });
      // 只提议：平台按固定结构起草提案，工作项停在“等你决定”，不跑模型回合、不写代码、不发布。
      if (trigger.mode === 'propose') recordProposal(deps, task, trigger, event);
      return task;
    },
    rework: (task, text) => deps.lifecycle.reworkFromInbound(task, text),
    dispatch: (task) => deps.lifecycle.dispatch(task.id, task.lease_epoch),
  }, envelope, triggerId, options);
}

/** 值守页：职责总表（FR-7.5）。只读；连续失败与最近一次运行一起返回。 */
export function listDuties(deps: ControlPlaneDeps, projectIds?: readonly string[]) {
  const duties = deps.store.automation.triggers().filter((trigger) => trigger.duty === 1 && (projectIds?.includes(trigger.project_id) ?? true));
  return {
    duties: duties.map((trigger) => {
      const employee = deps.store.getEmployee(trigger.employee_id);
      const project = deps.store.getProject(trigger.project_id);
      const runs = deps.store.automation.runs(trigger.id, projectIds === undefined ? undefined : trigger.project_id);
      return {
        id: trigger.id, name: trigger.name, kind: trigger.kind, spec: JSON.parse(trigger.spec_json) as TriggerSpec, hasInboundToken: Boolean(trigger.api_token_hash),
        taskKind: trigger.task_kind,
        goalTemplate: trigger.goal_template,
        workKind: trigger.work_kind, mode: trigger.mode, duty: trigger.duty === 1, state: trigger.state,
        stateReason: trigger.state_reason,
        employeeId: trigger.employee_id, employeeName: employee?.name ?? null,
        projectId: trigger.project_id, projectName: project?.name ?? null,
        dailyLimit: trigger.daily_limit, maxConcurrency: trigger.max_concurrency,
        consecutiveFailureLimit: trigger.consecutive_failure_limit, consecutiveFailures: trigger.consecutive_failures,
        todayCount: deps.store.automation.dailyCreated(trigger.id, new Date()),
        nextRunAt: trigger.next_run_at, lastRun: runs[0] ?? null, version: trigger.version,
      };
    }),
  };
}

/** 提案视图（FR-6.26 的固定结构由平台生成并校验）。 */
export function proposalView(deps: ControlPlaneDeps, task: TaskRow) {
  const artifact = deps.store.artifacts(task.id).find((item) => item.kind === 'proposal');
  const report = artifact ? ProposalReport.safeParse(JSON.parse(artifact.data_json)) : null;
  const refs = JSON.parse(task.source_ref_json) as { reasonFingerprint?: string; targetRef?: string; event?: string };
  return {
    id: task.id, publicNumber: task.public_number, title: task.title, state: task.state,
    triggerId: task.trigger_id, employeeId: task.employee_id,
    source: { kind: task.source_kind, targetRef: refs.targetRef ?? null, event: refs.event ?? null },
    reasonFingerprint: report?.success ? report.data.reasonFingerprint : refs.reasonFingerprint ?? null,
    report: report?.success ? report.data : null,
    version: task.version, createdAt: task.created_at,
  };
}

/** 待处理提案：未处理期间同一事由不重复提案（FR-6.28）。 */
export function listProposals(deps: ControlPlaneDeps) {
  return { proposals: deps.store.tasksIn(['understanding', 'waiting', 'review', 'running'])
    .filter((task) => task.work_kind === 'proposal')
    .sort((a, b) => b.created_at.localeCompare(a.created_at)).map((task) => proposalView(deps, task)) };
}

/**
 * 平台起草提案（FR-6.26 / FR-6.27）：固定结构，正文只作不可信引用；
 * 工作项停在 `review` 等人决定，**不写代码、不发布**。重复提案由 `openProposal` 去重。
 */
function recordProposal(deps: ControlPlaneDeps, task: TaskRow, trigger: TriggerRow, envelope: InboundEnvelope): void {
  const project = deps.store.getProject(trigger.project_id);
  let matchedPaths: string[] = [];
  if (project?.repo_path && existsSync(project.repo_path)) {
    try {
      const files = gitOk(project.repo_path, ['ls-files'], deps.workspace.dataDir).split('\n').filter(Boolean);
      const tokens = `${trigger.goal_template} ${envelope.text}`.toLowerCase().match(/[a-z0-9_.-]{3,40}/g) ?? [];
      const needleSet = new Set(tokens);
      matchedPaths = files.filter((file) => {
        const lower = file.toLowerCase();
        const base = lower.split('/').at(-1)?.replace(/\.[a-z0-9]+$/, '') ?? '';
        return (base.length >= 3 && needleSet.has(base)) || [...needleSet].some((tok) => tok.includes('/') && lower.includes(tok));
      }).slice(0, 6);
    } catch { /* fallback to metadata-only impact */ }
  }
  const impactSuffix = matchedPaths.length ? `；关联代码文件：${matchedPaths.join('、')}` : '';
  const report: ProposalReport = {
    title: shared.titleOf(trigger.name),
    reason: `来源：${envelope.source}${envelope.refs.targetRef ? ` ${envelope.refs.targetRef}` : ''}。${envelope.text.trim().slice(0, 500) || '事件未提供正文'}`.slice(0, 2000),
    impact: `项目：${project?.name ?? trigger.project_id}；规则：${trigger.name}${impactSuffix}`.slice(0, 2000),
    action: renderGoalTemplate(trigger.goal_template, { text: envelope.text, ...envelope.refs }).slice(0, 2000) || '按事由评估后开工',
    risk: '需要人决定是否开工；提案本身不改代码、不发布。',
    done: '没有改代码，也没有发布。',
    reasonFingerprint: proposalReasonFingerprint(envelope),
  };
  deps.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'proposal', path: '', sha256: '',
    baseSha: task.base_sha ?? '', data: report });
  // 第一条过程记录写明来源与原始链接（FR-7.3）。
  deps.store.event({ taskId: task.id, runId: null, type: 'session.source',
    payload: { summary: `来源：${envelope.source}${envelope.refs.targetRef ? ` ${envelope.refs.targetRef}` : ''}`, source: envelope.source, targetRef: envelope.refs.targetRef ?? null } });
  deps.store.event({ taskId: task.id, runId: null, type: 'proposal.drafted', payload: { summary: '已起草提案，等你决定', reasonFingerprint: report.reasonFingerprint } });
  deps.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', work_kind: 'proposal' });
  const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
  if (run) deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
  deps.store.openHuman(task.id, 'review', { title: '提案待你决定' });
  deps.store.event({ taskId: task.id, runId: null, type: 'request.opened', payload: { type: 'review', summary: '提案待你决定' } });
  deps.store.audit('proposal.drafted', `起草提案 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
}

/**
 * 提案决定（FR-6.27）：同意开工生成独立的开发工作项（独立授权与计划）；不做则关闭。
 * 两种决定都不改提案本身的工作项类型，也不产生仓库写入。
 */
export async function decideProposal(deps: ControlPlaneDeps, ref: string, body: ProposalDecisionBody, key: string | undefined): Promise<{
  status: number; body: { proposal: ReturnType<typeof proposalView>; session: unknown };
}> {
  return shared.idempotent<{ proposal: ReturnType<typeof proposalView>; session: unknown }>(deps, key, { op: 'proposal.decide', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    if (task.work_kind !== 'proposal') throw new RdError(ErrorCodes.validation, '只有提案可以这样处理');
    if (!['review', 'waiting'].includes(task.state)) throw new RdError(ErrorCodes.conflict, '提案已处理，请刷新后重试');
    const artifact = deps.store.artifacts(task.id).find((item) => item.kind === 'proposal');
    const report = artifact ? ProposalReport.safeParse(JSON.parse(artifact.data_json)) : null;
    if (body.decision === 'reject') {
      const cancelled = transitionTask(task.state, task.wait_reason, 'cancel', task.autonomy_policy);
      deps.store.resolveHuman(task.id, 'review');
      deps.store.systemPatch(task.id, { state: cancelled.state, wait_reason: cancelled.waitReason });
      deps.store.event({ taskId: task.id, runId: null, type: 'proposal.rejected', payload: { summary: '提案不做，已关闭', note: body.note?.slice(0, 1000) ?? '' } });
      deps.store.audit('proposal.reject', `提案不做 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
      return { status: 200, body: { proposal: proposalView(deps, deps.store.mustTask(task.id)), session: null } };
    }
    const goal = report?.success
      ? `【由提案 ${task.public_number} 开工】${report.data.title}

${report.data.action}`
      : `【由提案 ${task.public_number} 开工】${task.goal}`;
    // 同意开工：新建独立的开发工作项（独立授权与计划），来源标明由提案转入。
    const derived = await deps.lifecycle.createSession({ requestId: `proposal:${task.id}`, goal: goal.slice(0, 4000),
      projectId: task.project_id, workKind: 'code', runnerPref: 'auto' }, `${key ?? 'proposal'}:session`);
    deps.store.systemPatch(derived.body.task.id, { derived_from: task.id, source_kind: 'derived',
      source_ref_json: JSON.stringify({ derivedFrom: task.id, proposalId: task.id }) });
    deps.store.event({ taskId: derived.body.task.id, runId: null, type: 'session.derived',
      payload: { summary: `由提案 ${task.public_number} 开工`, derivedFrom: task.id } });
    deps.store.resolveHuman(task.id, 'review');
    deps.store.event({ taskId: task.id, runId: null, type: 'proposal.accepted',
      payload: { summary: `同意开工，已转为开发工作项 ${derived.body.task.publicNumber}`, derivedTo: derived.body.task.id } });
    const done = transitionTask(deps.store.mustTask(task.id).state, 'review', 'mark_done', task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
    deps.store.audit('proposal.accept', `同意开工 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
    return { status: 200, body: { proposal: proposalView(deps, deps.store.mustTask(task.id)), session: derived.body.task } };
  });
}

/** 统一入站入口（S2）：GitLab 事件由合成验签、去重后按规则映射；正文只作数据。 */
export async function ingestGitlabInbound(deps: ControlPlaneDeps, payload: unknown, eventType: string, uuid: string) {
  return ingestGitlab(deps.inbound, payload, eventType, uuid);
}

/** GitHub Webhook 入站入口：HMAC-SHA256 验签后按同一去重/限流/类型锁规则投递。 */
export async function ingestGithubInbound(deps: ControlPlaneDeps, payload: unknown, eventType: string, deliveryId: string) {
  return ingestGithub(deps.inbound, payload, eventType, deliveryId);
}

/**
 * 值守轮询（FR-7.6）：连续失败达到规则的连续失败上限时自动暂停，由人恢复；
 * 成功一次即清零。只改规则状态，不重跑失败的工作项。
 */
export async function patrolTriggerFailures(deps: ControlPlaneDeps): Promise<void> {
  for (const trigger of deps.store.automation.triggers()) {
    const failures = deps.store.automation.consecutiveFailures(trigger.id);
    if (trigger.state === 'enabled' && failures >= trigger.consecutive_failure_limit) {
      deps.store.atomic(() => {
        const current = deps.store.automation.mustTrigger(trigger.id);
        if (current.state !== 'enabled') return;
        const next = transitionTrigger(current.state, 'auto_pause');
        deps.store.automation.patchTrigger(trigger.id, current.version, { state: next, state_reason: 'consecutive_failures',
          consecutive_failures: failures, next_run_at: null });
        deps.store.automation.triggerEvent(trigger.id, 'trigger.auto_paused', { failures, limit: current.consecutive_failure_limit });
        deps.store.audit('trigger.auto_pause', '连续失败已自动暂停', { employeeId: current.employee_id });
      });
      continue;
    }
    if (trigger.consecutive_failures !== failures) {
      deps.store.atomic(() => {
        const current = deps.store.automation.mustTrigger(trigger.id);
        if (current.consecutive_failures === failures) return;
        deps.store.automation.patchTrigger(trigger.id, current.version, { consecutive_failures: failures });
      });
    }
  }
}

/** 跳过的定时只记一次运行记录，不补跑（FR-7.8）：调度器在没有可创建工作项时调用。 */
export function recordMissedSlot(deps: ControlPlaneDeps, trigger: TriggerRow, slotKey: string, at: Date): void {
  deps.store.atomic(() => {
    const inbound = deps.store.automation.inboundByKey(slotKey);
    if (inbound) return;
    const envelope = InboundEnvelope.parse({ source: 'schedule', dedupeKey: slotKey, occurredAt: at.toISOString(),
      actor: { kind: 'system', externalId: 'scheduler' }, text: '', refs: { scheduledAt: at.toISOString() }, triggerId: trigger.id });
    const row = deps.store.automation.insertInbound(envelope, trigger.id, new Date().toISOString());
    deps.store.automation.setInboundOutcome(row.id, 'skipped_missed', null, 'skipped_missed');
    deps.store.automation.insertRun({ triggerId: trigger.id, inboundId: row.id, outcome: 'skipped_missed', at: new Date().toISOString() });
    deps.store.automation.triggerEvent(trigger.id, 'trigger.limit', { outcome: 'skipped_missed' });
    deps.store.audit('trigger.limit', skipReasonText('skipped_missed'), { employeeId: trigger.employee_id });
  });
}
