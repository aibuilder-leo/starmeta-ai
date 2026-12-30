import type { EmployeeAccess, ManualConfirmation } from '@starmeta-ai/contracts/rd';
import { CardSource } from '../chat/task-start';
import { readEmployeeAccess } from '../employee-access';
import { CandidateReview, projectRules } from '@starmeta-ai/contracts/rd';
import { planReplySummary } from './review-clarifications';
import { currentWorkOutput } from './work-output';
import { changeRequestStateOf } from '../change-request-store';
import { readFileSync } from 'node:fs';
import { readEmployeeTemplate, templateRoot, LEGACY_TEMPLATE_IDS } from '../agent-config';
import { sandboxAvailable, sandboxPlatform } from '../runtime-sandbox';
import type { WorkTarget } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, aggregateChildren, skillLabel, nextCronSlot, SessionActiveStates, SessionInboxStates,
  RecentStates, TaskStates, DEFAULT_SESSION_PAGE_LIMIT, type SessionListQuery, type ReadinessCheck,
  RdError, statesForView, type ProjectCommand, type AcceptanceCheck, type RuntimeBinding,
  type RuntimeLoadReceipt, type ReviewReport, type TaskListView, type TaskState, type WaitReason,
  type PlanProgress, type SessionAttention, type SessionPhase, type GateRuleId, type SessionBudget,
  type TriggerSpec,
} from '@starmeta-ai/contracts/rd';
import type { PublishResult } from '../publisher';
import type { Question } from '../runtime';
import type { EmployeeRow, EvidenceRow, GateRow, NodeRow, ProjectRow, TaskRow } from '../store';
import type { TriggerRow } from '../automation-store';
import { persistedCodingArtifacts } from '../coding-artifacts';
import { persistedTestEvidence } from '../evidence-text';
import { gateRuleLabels } from '../gates';
import * as shared from './shared';
import { inactivePrivateSkills } from './private-skill-sources';
import { publisherForProject } from './authority';
import type { ControlPlaneDeps } from './deps';
import { readRuntimeIntegrations } from '../p1/runtime-integrations';

export const shortShaOf = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : null);

/**
 * X8/Y1-8: fixed failure-attention copy per platform failure code (never the raw failure message).
 * Covers the runtime failure codes, the review-report verification codes and the platform failure
 * codes this control plane writes; any other code falls back to one generic platform sentence.
 */
export const FAILURE_ATTENTION_TEXT: Record<string, string> = {
  budget_exhausted: '预算已耗尽，需要新会话',
  execution_timeout: '执行超时已停止',
  integration_conflict: '并行子会话集成冲突',
  publish_conflict: '远端分支已被他人改动，平台未覆盖',
  fenced: '任务已停止或授权失效',
  execution_failed: '执行失败，已保留上下文，可重试或新开会话',
  verification_failed: '平台验证未通过，需要人工核对证据',
  // RuntimeFailureCode（运行时按码给出固定诊断，控制面再转成失败摘要）。
  runtime_max_tokens: '模型输出达到令牌上限，未形成交付',
  runtime_model_throttled: '模型服务限流，请稍后重试',
  runtime_model_upstream: '模型服务调用失败或上游错误，请稍后再试',
  runtime_context_exceeded: '任务上下文超过模型上限；可拆分工作项或改用更大窗口的模型',
  runtime_model_budget: '模型调用次数达到上限，需要新会话',
  runtime_missing_finish: '模型回合结束但未提交结构化交付',
  runtime_cancelled: '运行已取消',
  runtime_timeout: '运行超时已停止',
  runtime_child_exited: '运行单元提前退出',
  runtime_turn_blocked: '模型回合受阻，未形成交付',
  runtime_task_configuration_changed: '平台规则已升级，请新开会话',
  // ReviewReportError（评审报告证据校验未通过）。
  invalid_report: '评审报告格式未通过平台校验',
  baseline_mismatch: '评审报告基线与冻结基线不一致',
  invalid_evidence_path: '评审报告证据路径未通过校验',
  invalid_evidence_lines: '评审报告证据行号未通过校验',
  invalid_evidence_quote: '评审报告证据引文与基线不一致',
  missing_required_section: '评审报告缺少必需章节',
  evidence_unavailable: '评审报告证据不可用',
};

/** Y1-8: only platform-generated copy is ever shown; unknown codes never echo `failure.message`. */
export const GENERIC_FAILURE_ATTENTION_TEXT = '执行失败，可重试或新开会话';

export function failureAttentionText(code: string | undefined): string {
  return (code ? FAILURE_ATTENTION_TEXT[code] : undefined) ?? GENERIC_FAILURE_ATTENTION_TEXT;
}

/** X8: question-title prefix for the list summary; 60 characters, never the full question. */
function attentionQuestionText(prompt: string | undefined): string | null {
  const clean = prompt?.replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, 60).join('') : null;
}

export type EmployeeViewer = { userId: string; isAdmin: boolean };

export async function listEmployees(deps: ControlPlaneDeps, projectIds?: readonly string[], viewer?: EmployeeViewer) {
  if (viewer && projectIds) {
    return { employees: deps.store.listEmployees(projectIds, viewer.userId).flatMap(employee => {
      const access = readEmployeeAccess(deps.store, employee.id, viewer.userId, projectIds, viewer.isAdmin);
      return access ? [employeeJson(deps, employee, projectIds, access)] : [];
    }) };
  }
  const employees = deps.store.listEmployees(projectIds);
  if (projectIds !== undefined) return { employees: employees.map((employee) => employeeJson(deps, employee, projectIds)) };
  await Promise.all(employees.map((employee) => shared.configuration(deps, employee).catch(() => null)));
  return { employees: deps.store.listEmployees().map((employee) => employeeJson(deps, employee)) };
}

export async function getEmployee(deps: ControlPlaneDeps, id: string, projectIds?: readonly string[], viewer?: EmployeeViewer) {
  if (projectIds !== undefined) {
    const employee = deps.store.getEmployee(id);
    if (viewer) {
      const access = employee && readEmployeeAccess(deps.store, id, viewer.userId, projectIds, viewer.isAdmin);
      if (!employee || !access) throw new RdError(ErrorCodes.not_found, '员工不存在');
      return { employee: employeeJson(deps, employee, projectIds, access) };
    }
    if (!employee || !deps.store.employeeProjects(id).some((projectId) => projectIds.includes(projectId))) throw new RdError(ErrorCodes.not_found, '员工不存在');
    return { employee: employeeJson(deps, employee, projectIds) };
  }
  await shared.configuration(deps, deps.store.mustEmployee(id));
  return { employee: employeeJson(deps, deps.store.mustEmployee(id)) };
}

/**
 * 员工“连接与权限”只读视图（PRD FR-3.11～3.13）：逐系统展示账号标识、读范围、
 * 登录状态与“不能做的事”。接口永不接收、不返回凭证；凭证只由管理员通过服务端配置。
 */
export function employeeConnections(deps: ControlPlaneDeps, id: string, visibleProjectIds?: readonly string[], authorized = false) {
  const employee = deps.store.mustEmployee(id);
  const projectIds = deps.store.employeeProjects(id).filter((projectId) => visibleProjectIds?.includes(projectId) ?? true);
  if (visibleProjectIds && !projectIds.length && !authorized) throw new RdError(ErrorCodes.not_found, '员工不存在');
  const logins = deps.store.v3.listSystemLogins(id);
  const systems = projectIds.flatMap((projectId) =>
    deps.store.v3.systemsForProject(projectId).map((system) => {
      const login = logins.find((row) => row.system_id === system.id);
      return {
        id: system.id, projectId, kind: system.kind, name: system.name, url: system.url, environment: system.environment,
        accountLabel: system.account_label, howTo: system.how_to, readOnlyConfirmed: system.read_only_confirmed === 1,
        state: login?.state ?? 'not_connected', checkedAt: login?.checked_at ?? null,
      };
    }));
  return {
    employeeId: employee.id,
    // 只读：不接受凭证，也不把凭证回传给界面。
    credentialsAccepted: false,
    codeHost: {
      mode: deps.view.publisher === 'fake' ? 'fake' : 'real',
      configured: deps.view.publisher !== 'fake',
      ...(visibleProjectIds === undefined ? {
        projectId: (deps.view.publisher === 'github' ? deps.view.github?.repo : deps.view.gitlab.projectId) || null,
        tokenPresent: deps.view.publisher === 'github' ? Boolean(deps.view.github?.tokenPresent) : deps.view.gitlab.tokenPresent,
      } : {}),
      accountLabel: null,
    },
    systems,
    cannot: ['生产发布', '合并', '推送受保护分支', '删除远端分支', '读取或输出凭证', '修改监控告警规则'],
  };
}

export function projectViewOf(project: ProjectRow, displayHttpUrl = project.display_http_url, enterprise = false) {
  const settings = JSON.parse(project.settings_json || '{}') as {
    cloudAllowed?: boolean;
    cloudFirstApproved?: boolean;
    conventionsText?: string;
    codeHostKind?: 'fake' | 'gitlab' | 'github';
    remoteProjectRef?: string | null;
    retrospective?: { enabled?: boolean; enabledAt?: string | null };
  };
  return {
    id: project.id,
    name: project.name,
    displayHttpUrl,
    ...projectRules(project.settings_json),
    baseBranch: project.base_branch,
    version: project.version,
    commands: JSON.parse(project.commands_json) as ProjectCommand[],
    protectedPaths: JSON.parse(project.protected_paths_json) as string[],
    conventionsRef: project.conventions_ref,
    conventionsText: typeof settings.conventionsText === 'string' ? settings.conventionsText : '',
    codeHostKind: settings.codeHostKind ?? null,
    remoteProjectRef: settings.remoteProjectRef === undefined ? project.gitlab_id : settings.remoteProjectRef,
    egress: shared.sandboxEgress(project),
    cloudAllowed: settings.cloudAllowed === true,
    cloudFirstApproved: settings.cloudFirstApproved === true,
    knowledge: shared.projectKnowledge(project.settings_json, enterprise ? project.id : undefined),
    // F4：开关默认关闭；enabledAt 不下发，界面按 identity.features.growth 决定是否显示。
    retrospective: { enabled: settings.retrospective?.enabled === true },
  };
}

export function listProjects(deps: ControlPlaneDeps, projectIds?: readonly string[]) {
  const projects = deps.store.listProjects(projectIds);
  const ezoneUrls = deps.repositoryConnections?.ezoneWebUrls(projects.map(project => project.id));
  return {
    projects: projects.map(project => ({ ...projectViewOf(project, ezoneUrls?.get(project.id), deps.state.p1Active),
      ...(deps.desktop?.projectId === project.id ? { desktopPilot: true } : {}) })),
  };
}

export function listRunners(deps: ControlPlaneDeps) {
  const local = deps.localRunner.health(); const cloud = deps.remoteRunner.health();
  return { local: { ...local, id: deps.localRunner.id, capacity: deps.localRunner.capacity,
    running: deps.store.executions.countRunning(deps.localRunner.id), label: '本地' },
  cloud: { ...cloud, id: deps.remoteRunner.id, label: cloud.reason === 'agentkit_not_admitted' ? 'AgentKit 未准入' : '模拟云端（开发）',
    simulated: cloud.reason !== 'agentkit_not_admitted' } };
}

export async function listTemplates() {
  const templates = [];
  for (const id of LEGACY_TEMPLATE_IDS) {
    const value = await readEmployeeTemplate(templateRoot(id));
    templates.push({ id: value.template.templateId, name: value.template.displayName, selectable: true,
      version: value.template.templateVersion, roleDocs: value.prompts, skills: value.skills });
  }
  return { templates };
}

export function listEnvironments(deps: ControlPlaneDeps) {
  const environment = shared.environment(deps);
  const ready = deps.runtime.id === 'fake' || sandboxAvailable();
  return { environments: [{ ...environment, id: 'env_local', name: '本地隔离执行环境', status: ready ? 'ready' : 'blocked',
    readiness: [{ code: 'os_sandbox', status: ready ? 'ready' : 'unsupported', message: deps.runtime.id === 'fake' ? '模拟环境' : 'macOS Seatbelt', retryable: false }] }] };
}

export function triggerJson(deps: ControlPlaneDeps, trigger: TriggerRow, detail = false) {
  const employee = deps.store.getEmployee(trigger.employee_id);
  const project = deps.store.getProject(trigger.project_id);
  const runs = deps.store.automation.runs(trigger.id);
  const spec = JSON.parse(trigger.spec_json) as TriggerSpec;
  return {
    id: trigger.id, name: trigger.name, kind: trigger.kind, spec, taskKind: trigger.task_kind, hasInboundToken: Boolean(trigger.api_token_hash),
    employeeId: trigger.employee_id, employee: employee ? { id: employee.id, name: employee.name, color: employee.color } : null,
    projectId: trigger.project_id, project: project ? { id: project.id, name: project.name } : null,
    goalTemplate: trigger.goal_template, runnerPref: trigger.runner_pref, budget: JSON.parse(trigger.budget_json) as SessionBudget,
    dailyLimit: trigger.daily_limit, maxConcurrency: trigger.max_concurrency, consecutiveFailureLimit: trigger.consecutive_failure_limit,
    state: trigger.state, stateReason: trigger.state_reason, nextRunAt: trigger.next_run_at,
    nextRunPreview: spec.kind === 'schedule' ? nextCronSlot(spec.cron, new Date(), spec.timeZone)?.toISOString() ?? null : null,
    consecutiveFailures: trigger.consecutive_failures, approvedVersion: trigger.approved_version, version: trigger.version,
    todayCount: deps.store.automation.dailyCreated(trigger.id, new Date()), lastRun: runs[0] ?? null,
    createdAt: trigger.created_at, updatedAt: trigger.updated_at,
    ...(detail ? { runs, events: deps.store.automation.triggerEvents(trigger.id).map((event) => ({
      id: event.id, type: event.type, payload: JSON.parse(event.payload_json) as unknown, at: event.at,
    })) } : {}),
  };
}

export function listTriggers(deps: ControlPlaneDeps) { return { triggers: deps.store.automation.triggers().map((trigger) => triggerJson(deps, trigger)) }; }

export function getTrigger(deps: ControlPlaneDeps, id: string) { return { trigger: triggerJson(deps, deps.store.automation.mustTrigger(id), true) }; }

export function getTask(deps: ControlPlaneDeps, ref: string) {
  return project(deps, deps.store.mustTaskByRef(ref).id);
}

export function listTasks(deps: ControlPlaneDeps, view: TaskListView, projectIds?: readonly string[]) {
  const tasks = deps.store.listTasks(statesForView(view), { projectIds });
  return {
    view,
    tasks: tasks.map((task) => taskCard(deps, task)),
  };
}

export function listSessions(deps: ControlPlaneDeps, value: TaskListView | SessionListQuery, projectIds?: readonly string[]) {
  const { view, employeeId, before, limit: requestedLimit } = typeof value === 'string' ? { view: value } : value;
  const states = view === 'all' ? TaskStates : view === 'inbox' ? SessionInboxStates : view === 'active' ? SessionActiveStates : RecentStates;
  const paged = view === 'all' || employeeId !== undefined || before !== undefined || requestedLimit !== undefined;
  const limit = requestedLimit ?? DEFAULT_SESSION_PAGE_LIMIT;
  const rows = deps.store.listTasks(states, { employeeId, before, limit: paged ? limit + 1 : undefined, projectIds });
  const page = paged ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  const nextBefore = rows.length > page.length && last ? JSON.stringify({ updatedAt: last.updated_at, id: last.id }) : null;
  return { view, ...(paged ? { nextBefore } : {}), tasks: page.map((task) => {
    const employee = deps.store.mustEmployee(task.employee_id);
    const children = deps.store.children(task.id).filter((child) => projectIds === undefined || child.project_id === task.project_id);
    const aggregate = aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason })));
    const attention = sessionAttention(deps, task);
    const trigger = task.trigger_id ? deps.store.automation.getTrigger(task.trigger_id) : undefined;
    const scopedTrigger = projectIds === undefined || trigger?.project_id === task.project_id;
    const scopedParent = projectIds === undefined || (task.parent_task_id ? deps.store.getTask(task.parent_task_id)?.project_id === task.project_id : true);
    return { ...taskCard(deps, task), autonomyPolicy: task.autonomy_policy, sourceKind: task.source_kind,
      sourceRef: scopedTrigger ? JSON.parse(task.source_ref_json) as unknown : null, triggerId: scopedTrigger ? task.trigger_id : null,
      triggerName: scopedTrigger ? trigger?.name ?? null : null, trial: Boolean(task.trial),
      runnerPref: task.runner_pref, runner: task.selected_runner, queueReason: task.queue_reason,
      parentId: scopedParent ? task.parent_task_id : null, childKey: scopedParent ? task.child_key : null,
      childAttention: children.length && aggregate.needsAttention
        ? children.find((child) => child.state === 'waiting' || child.state === 'failed' || child.state === 'stopped')?.public_number ?? null : null,
      ...(attention ? { attention } : {}),
      employee: { id: employee.id, name: employee.name, color: employee.color } };
  }) };
}

export function pending(deps: ControlPlaneDeps, projectIds?: readonly string[]) {
  const items = deps.store.pending(projectIds).map((row) => {
    const payload = JSON.parse(row.payload_json) as { title?: string };
    const wait = Math.max(0, Math.round((Date.now() - Date.parse(row.created_at)) / 60000));
    return {
      id: row.id,
      taskId: row.task_id,
      publicNumber: row.public_number,
      type: row.type,
      title: payload.title ?? row.title,
      waitMinutes: wait,
    };
  });
  return { items, count: items.length };
}

export function eventsAfter(deps: ControlPlaneDeps, ref: string, afterId: number) {
  const task = deps.store.mustTaskByRef(ref);
  return deps.store.eventsAfter(task.id, afterId).map((event) => ({
    id: event.id,
    type: event.type,
    payload: JSON.parse(event.payload_json) as unknown,
  }));
}

/**
 * 工作台一次读取（复核 F7）：把会话、员工、项目、连接、值守与“等你处理”聚合成一个响应，
 * 并带每名有在途工作项的员工的终端末 4 行。只读；任何子读取失败都只影响对应字段。
 */
export async function overview(deps: ControlPlaneDeps, projectIds?: readonly string[], viewer?: EmployeeViewer) {
  const [employees, projects, triggers] = await Promise.all([
    listEmployees(deps, projectIds, viewer), listProjects(deps, projectIds),
    Promise.resolve(projectIds === undefined ? listTriggers(deps) : { triggers: [] }),
  ]);
  const inbox = listSessions(deps, 'inbox', projectIds);
  const active = listSessions(deps, 'active', projectIds);
  const recent = listSessions(deps, 'recent', projectIds);
  const pendingItems = pending(deps, projectIds);
  const terminals: Record<string, { sessionId: string; publicNumber: string; tail: string[] }> = {};
  const overview = {
    killSwitch: shared.killSwitch(deps),
    sessions: { inbox: inbox.tasks, active: active.tasks, recent: recent.tasks },
    employees: employees.employees, projects: projects.projects, triggers: triggers.triggers,
    pending: { count: pendingItems.count, items: pendingItems.items.slice(0, 5) }, terminals,
  };
  if (projectIds !== undefined) return { ...overview, runtime: undefined, sandbox: undefined, model: undefined, publisher: undefined };
  for (const employee of employees.employees) {
    const session = [...inbox.tasks, ...active.tasks].find((item) => item.employee.id === employee.id);
    if (!session) continue;
    const output = currentWorkOutput(deps.store, session.id, session.runId);
    if (!output) continue;
    const tail = deps.store.database.all<{ stream: string; text: string }>(
      'SELECT stream, text FROM sandbox_output WHERE sandbox_id=? AND seq>? ORDER BY seq DESC LIMIT 4',
      output.sandboxId, output.afterSeq);
    terminals[employee.id] = {
      sessionId: session.id, publicNumber: session.publicNumber,
      tail: tail.reverse().map((row) => `${row.stream === 'cmd' ? '$ ' : ''}${row.text}`),
    };
  }
  return {
    ...overview,
    ...runtimeStatus(deps),
    model: deps.view.model,
  };
}

export function runtimeStatus(deps: ControlPlaneDeps) {
  const sandbox = deps.sandboxProvider?.describe();
  const model = deps.runtime.id === 'dsh' ? deps.view.model : undefined;
  const integrations = readRuntimeIntegrations({ store: deps.store, knowledge: deps.knowledge, sandboxProvider: deps.sandboxProvider });
  return {
    runtime: { id: deps.runtime.id, simulated: deps.runtime.id === 'fake' },
    sandbox: sandbox ? { id: sandbox.id, version: sandbox.version, isolation: sandbox.isolation, network: sandbox.network } : null,
    ...(model ? { model: { name: model.name, baseConfigured: model.baseConfigured } } : {}),
    publisher: deps.view.publisher,
    capabilities: {
      knowledge: { provider: integrations.knowledge.provider, configured: integrations.knowledge.configured, bindingCount: Object.keys(integrations.knowledge.bindings).length },
      memory: { provider: integrations.memory.provider, configured: integrations.memory.configured, bindingCount: Object.keys(integrations.memory.bindings).length },
      sandbox: { configured: integrations.sandbox.configured, provider: sandbox?.id ?? integrations.sandbox.provider,
        ...(integrations.sandbox.desired?.namespace ? { namespace: integrations.sandbox.desired.namespace } : {}),
        ...(integrations.sandbox.desired?.projectLimit ? { projectLimit: integrations.sandbox.desired.projectLimit } : {}) },
    },
  };
}

/** 分析工作项的页面观察留存（复核 F10）：文字只作数据返回，截图给 artifact 引用。 */
export function listObservations(deps: ControlPlaneDeps, ref: string) {
  const task = deps.store.mustTaskByRef(ref);
  return {
    observations: deps.store.v3.observationsForTask(task.id).map((row) => ({
      id: row.id, systemId: row.system_id, url: row.url, capturedAt: row.captured_at,
      textDigest: row.text_digest, textBytes: row.text_bytes, screenshotArtifactId: row.screenshot_artifact_id, successful: Boolean(row.text_path),
      // 失败观察没有页面文字（text_path 为空），不能按路径读文件。
      text: row.text_path ? readFileSync(row.text_path, 'utf8') : '',
    })),
  };
}

export function connections(deps: ControlPlaneDeps) {
  return {
    productName: process.env.PRODUCT_NAME || '星伴',
    gitlab: {
      mode: deps.view.publisher === 'gitlab' ? 'real' : 'fake',
      configured: deps.view.publisher === 'gitlab',
      baseUrl: deps.view.gitlab.baseUrl || null,
      projectId: deps.view.gitlab.projectId || null,
      tokenPresent: deps.view.gitlab.tokenPresent,
      httpRemoteConfigured: deps.view.gitlab.httpRemoteConfigured,
      probe: deps.view.publisher === 'gitlab' ? 'configured' : 'fake',
    },
    github: {
      mode: deps.view.publisher === 'github' ? 'real' : 'fake',
      configured: deps.view.publisher === 'github',
      baseUrl: deps.view.github?.baseUrl || null,
      repo: deps.view.github?.repo || null,
      tokenPresent: Boolean(deps.view.github?.tokenPresent),
      httpRemoteConfigured: Boolean(deps.view.github?.httpRemoteConfigured),
      probe: deps.view.publisher === 'github' ? 'configured' : 'fake',
    },
    modelProxy: {
      configured: deps.view.model?.baseConfigured === true,
      mode: deps.view.runtime,
      name: deps.view.model?.name ?? null,
      apiKeyPresent: deps.view.model?.apiKeyPresent === true,
    },
    environment: { id: 'env_local', status: 'ready' },
    wps: { connected: false, simulated: true, status: 'WPS 未连接' },
    knowledge: { provider: 'agentkit', configured: deps.view.knowledge?.configured === true },
    killSwitch: shared.killSwitch(deps),
    runtime: deps.view.runtime,
    reserved: { rbac: 'reserved', im: 'reserved', team: 'reserved' },
  };
}

export function audit(deps: ControlPlaneDeps, taskId?: string) {
  return { items: deps.store.listAudit(taskId) };
}

/** getSession 的 publishReconcile 视图：只在 waiting/publish 时非空。 */
export function publishReconcileView(deps: ControlPlaneDeps, task: TaskRow): { operation: string; attempts: number; nextAt: string | null; lastCheckedAt: string | null; autoExhausted: boolean } | null {
  if (task.autonomy_policy !== 'v2_publish' || task.state !== 'waiting' || task.wait_reason !== 'publish') return null;
  const evidence = deps.store.latestEvidence(task.id);
  if (!evidence) return null;
  const op = deps.store.getOp(task.work_kind === 'review'
    ? shared.reviewCommentsOpKey(task.id, task.delivery_version || 1)
    : `push:${task.branch}:${evidence.commit_sha}`);
  const record = shared.publishReconcileRecord(op?.result_json ?? null);
  return { operation: record.operation, ...record.reconcile };
}

// Report the selected project's configuration only. Dispatch and publishing still validate the remote and current grants.
function projectPublisherStatus(deps:ControlPlaneDeps, project?:ProjectRow) {
  const blocked = { configured:false, simulated:false, label:'当前项目尚无可用的交付连接' };
  if (!project) return blocked;
  try {
    if (deps.repositoryConnections?.connected(project.id)) {
      const grant=deps.repositoryConnections.requireRead(project.id);
      if(!grant?.publish) return {...blocked,label:'仓库只读 · 仅交付差异'};
    }
    const publisher=publisherForProject(deps,project.id);
    const settings=JSON.parse(project.settings_json) as {codeHostKind?:string;remoteProjectRef?:string};
    if (publisher.mode==='fake') return settings.remoteProjectRef ? blocked : {configured:false,simulated:true,label:'当前使用模拟交付'};
    if (publisher.mode==='ezone') return {configured:true,simulated:false,label:'EzOne · 仅限已授权的 Galaxy 修复评审'};
    const label=publisher.mode==='github'?'GitHub':'GitLab';
    const connection = publisher===deps.publisher
      ? publisher.mode==='github' ? deps.view.github?.repo : deps.view.gitlab.projectId
      : project.gitlab_id;
    if (settings.codeHostKind!==publisher.mode || !settings.remoteProjectRef || settings.remoteProjectRef!==connection ||
      (deps.state.p1Active && project.gitlab_id!==connection))
      return {...blocked,label:label+' 连接与当前项目尚未匹配'};
    return {configured:true,simulated:false,label};
  } catch { return blocked; }
}

export function employeeJson(deps: ControlPlaneDeps, employee: EmployeeRow, allowedProjects?: readonly string[], scopedAccess?: EmployeeAccess) {
  const configuration = deps.configurations.get(employee.id);
  const inactive = allowedProjects === undefined && configuration ? inactivePrivateSkills(deps.store, configuration) : undefined;
  const access = scopedAccess ?? (allowedProjects === undefined
    ? readEmployeeAccess(deps.store, employee.id, 'local', [], false) : undefined);
  const projectIds = access?.projectReadiness.map(row => row.projectId)
    ?? deps.store.employeeProjects(employee.id).filter((id) => allowedProjects === undefined || allowedProjects.includes(id));
  const projectId = access?.projectReadiness.find(item => item.status === 'ready')?.projectId ??
    (employee.project_id && projectIds.includes(employee.project_id) ? employee.project_id : (projectIds[0] ?? null));
  const project = projectId ? deps.store.getProject(projectId) : undefined;
  const environment = shared.environment(deps);
  const commands = project ? JSON.parse(project.commands_json) as ProjectCommand[] : [];
  const skills = shared.parseEmployeeSkills(employee.skills_json);
  const ready = employee.state === 'ready' && Boolean(project) && (!access ||
    access.projectReadiness.some(item => item.projectId === projectId && item.status === 'ready'));
  const readReady = ready && environment.capabilities.includes('read_code');
  const testsReady = ready && environment.capabilities.includes('run_tests') && environment.dependencyPolicy === 'approved_commands' && commands.some((command) => command.kind === 'test' && command.required);
  const ceiling = configuration?.template.capabilityCeiling;
  const allows = (capability: string) => !ceiling || (ceiling as readonly string[]).includes(capability);
  const publisher = projectPublisherStatus(deps,project);
  const publisherReady = ready && skills.includes('code') && allows('create_mr') &&
    environment.capabilities.includes('create_mr') && publisher.configured;
  const readiness: ReadinessCheck[] = [
    { code: 'configuration', status: configuration ? 'ready' : 'blocked', message: configuration ? '岗位与技能版本已校验' : '配置包尚不可用', retryable: true },
    { code: 'repository', status: project ? 'ready' : 'blocked', message: project ? '已绑定项目仓库' : '未绑定仓库', retryable: true },
    { code: 'sandbox', status: deps.runtime.id === 'fake' ? 'unchecked' : sandboxAvailable() ? 'ready' : 'unsupported', message: deps.runtime.id === 'fake' ? '模拟执行环境' : sandboxPlatform() === 'linux-bwrap' ? 'Linux bubblewrap' : 'macOS Seatbelt', retryable: false },
    { code: 'model', status: shared.modelRouteConfigured(deps) ? 'ready' : 'unchecked', message: shared.modelRouteConfigured(deps) ? '模型路由已配置，实际调用以任务回执为准' : '模型路由未配置', retryable: true },
    { code: 'tests', status: testsReady ? 'ready' : 'blocked', message: testsReady ? '已配置必需测试命令，结果以平台复跑为准' : '缺少必需命令或环境执行授权', retryable: true },
    { code: 'publisher', status: publisherReady ? 'ready' : publisher.simulated ? 'unchecked' : 'blocked',
      message: publisher.configured && !publisherReady ? publisher.label + ' 已配置，当前岗位或环境不具备提交权限' : publisherReady ? publisher.label + ' 已配置，交付结果以平台回读为准' : publisher.label, retryable: true },
  ];
  return {
    id: employee.id,
    name: employee.name,
    ...access,
    templateId: employee.template_id,
    position: configuration?.template.position ?? 'engineer',
    templateName: configuration?.template.displayName ?? employee.template_id,
    positionName: configuration?.template.displayName ?? employee.template_id,
    state: employee.state,
    projectId,
    projectIds,
    defaultRunner: employee.default_runner,
    color: employee.color,
    bio: employee.bio,
    environmentId: employee.environment_id,
    scopeText: employee.scope_text,
    // v3 员工档案：职责只说明分工，能力范围决定上限（技能文本不授予权限）。
    responsibility: employee.responsibility,
    skills,
    skillLabel: skillLabel(skills),
    version: employee.version,
    // 环境支持且员工冻结岗位的权限上限也包含时才算就绪（只读岗位不会显示可写代码）。
    caps: { readCode: readReady ? 'ready' : 'missing', editCode: readReady && environment.capabilities.includes('edit_code') && allows('edit_code') ? 'ready' : 'missing', runTests: testsReady && allows('run_tests') ? 'ready' : 'missing', submitReport: readReady && environment.capabilities.includes('submit_report') ? 'ready' : 'missing', deliverMr: publisherReady && allows('create_mr') ? 'ready' : 'missing' },
    readiness,
    setup: employee.setup_json ? JSON.parse(employee.setup_json) as unknown : null,
    configuration: allowedProjects === undefined && configuration ? { manifest: configuration.manifest, roleDocs: configuration.prompts,
      skills: configuration.skills.filter(item => !inactive?.has(item.manifest.skillId))
        .map((item) => ({ ...item.manifest, content: item.content, loaded: false, used: false })) } : null,
    activeTaskCount: deps.store.listTasks(['understanding', 'waiting', 'running', 'verifying', 'review', 'stopped'], { projectIds: allowedProjects && projectIds, employeeId: employee.id })
      .filter((task) => task.employee_id === employee.id).length,
  };
}

export function evidenceJson(deps: ControlPlaneDeps, evidence: EvidenceRow) {
  const coding = deps.store.mustTask(evidence.task_id).task_kind === 'coding';
  const snapshot = coding ? deps.store.artifacts(evidence.task_id).find((item) => item.kind === 'coding_diff' && item.evidence_id === evidence.id) : undefined;
  const codingArtifacts = coding ? persistedCodingArtifacts(snapshot ? JSON.parse(snapshot.data_json) as unknown : undefined, evidence.base_sha, evidence.commit_sha) : undefined;
  return { id: evidence.id, deliveryVersion: evidence.delivery_version, planVersionId: evidence.plan_version_id, commitSha: evidence.commit_sha, baseSha: evidence.base_sha,
    rangeCheck: evidence.range_check, tests: persistedTestEvidence(JSON.parse(evidence.tests_json)), checks: JSON.parse(evidence.checks_json) as unknown, replayCmd: evidence.replay_cmd, passed: evidence.passed === 1,
    ...(codingArtifacts ? { codingArtifacts } : {}) };
}

function frozenCodingDelivery(dataJson: string, baseSha: string, commitSha: string, version: number, evidenceId: string | null) {
  const data = JSON.parse(dataJson) as Record<string, unknown>;
  const evidence = data.evidence as (Record<string, unknown> & { baseSha: string; commitSha: string; tests: unknown }) | undefined;
  const codingArtifacts = persistedCodingArtifacts(data.codingArtifacts ?? evidence?.codingArtifacts, baseSha, commitSha);
  const bound = evidence?.baseSha === baseSha && evidence?.commitSha === commitSha;
  const verifiedArtifacts = bound ? codingArtifacts : persistedCodingArtifacts({}, baseSha, commitSha);
  const review = CandidateReview.safeParse(data.candidateReview);
  if (!(bound && evidence?.passed === true && evidence.deliveryVersion === version && evidence.id === evidenceId &&
    review.success && review.data.commitSha === commitSha && review.data.evidenceId === evidenceId && review.data.deliveryVersion === version))
    delete data.candidateReview;
  return { ...data, codingArtifacts: verifiedArtifacts,
    ...(evidence ? { evidence: { ...evidence, tests: persistedTestEvidence(evidence.tests), codingArtifacts: verifiedArtifacts } } : {}) };
}

/**
 * X8: coarse progress for the read-only view. `checkpoint.stageIndex` counts internal nodes
 * (prepare=1, execute=2), not plan stage indexes, and one execution node covers every plan stage,
 * so the platform exposes one phase instead of ticking steps. Never model-reported.
 */
function planProgress(task: TaskRow, current: NodeRow | null): PlanProgress | null {
  if (['review', 'done', 'partial', 'failed', 'stopped', 'cancelled'].includes(task.state)) return null;
  const byNode: Record<string, SessionPhase> = {
    understand: 'understanding', await_plan_approval: 'understanding',
    prepare_workspace: 'executing', execute: 'executing', await_children: 'executing', integrate: 'executing',
    verify: 'verifying', publish: 'publishing',
  };
  const fromNode = current ? byNode[current.type] : undefined;
  if (fromNode) return { phase: fromNode };
  if (task.wait_reason === 'publish') return { phase: 'publishing' };
  const byCheckpoint: Record<string, SessionPhase> = {
    understand: 'understanding', plan: 'understanding', prepare: 'executing',
    execute: 'executing', verify: 'verifying', publish: 'publishing',
  };
  const fromCheckpoint = byCheckpoint[task.checkpoint];
  if (fromCheckpoint) return { phase: fromCheckpoint };
  switch (task.state) {
    case 'understanding': return { phase: 'understanding' };
    case 'running': return { phase: 'executing' };
    case 'verifying': return { phase: 'verifying' };
    default: return null;
  }
}

/**
 * X8: one-line "needs you" text for the session list, computed in the list query. Only
 * platform-generated fields: gate rule names, the first question's title prefix (60 chars),
 * a fixed failure copy per failure code and the fixed publish copy.
 */
function sessionAttention(deps: ControlPlaneDeps, task: TaskRow): SessionAttention | null {
  if (task.state === 'waiting' && task.wait_reason === 'gate') {
    const gate = deps.store.gates(task.id).find((row) => row.state === 'pending');
    const names = gate ? gateRuleNames(gate) : [];
    return { kind: 'gate', text: names.length ? names.join('、') : '需要你确认的高风险操作' };
  }
  if (task.state === 'waiting' && task.wait_reason === 'question') {
    const open = deps.store.openHumanOf(task.id, 'question');
    const questions = open ? (JSON.parse(open.payload_json) as { questions?: Question[] }).questions ?? [] : [];
    return { kind: 'question', text: attentionQuestionText(questions[0]?.prompt) ?? '需要你回答的阻塞问题' };
  }
  if (task.state === 'waiting' && task.wait_reason === 'publish') return { kind: 'publish', text: '发布结果待核对' };
  if (task.state === 'review') return { kind: 'review', text: `交付 v${task.delivery_version} 待你审阅` };
  if (task.state === 'failed') {
    const code = task.failure_json ? (JSON.parse(task.failure_json) as { code?: string }).code : undefined;
    return { kind: 'failed', text: failureAttentionText(code) };
  }
  return null;
}

/** Platform-owned Chinese rule names for the pending gate (never model text). */
function gateRuleNames(gate: GateRow): string[] {
  const summary = JSON.parse(gate.summary_json) as { ruleIds?: GateRuleId[] };
  const ids = summary.ruleIds?.length ? summary.ruleIds : [gate.rule_id];
  return ids.map((id) => gateRuleLabels[id]).filter(Boolean);
}

function taskCard(deps: ControlPlaneDeps, task: TaskRow) {
  const full = project(deps, task.id);
  return full.task;
}

function retryableFailure(failure: { code?: string; retryable?: boolean; recoveryAction?: string } | null): boolean {
  return failure?.retryable !== false || (failure?.code === 'execution_timeout' && failure.recoveryAction === 'retry');
}

function sessionActions(deps: ControlPlaneDeps, task: TaskRow): string[] {
  // R2: waiting/publish 只允许取消或手动核对（不能 pause/message）。
  if (task.state === 'waiting' && task.wait_reason === 'publish') return ['cancel', 'reconcile_publish'];
  const actions: string[] = [];
  if (!['done', 'partial', 'cancelled'].includes(task.state)) actions.push('cancel', 'message');
  if (task.trigger_id && deps.store.automation.getTrigger(task.trigger_id)?.state === 'disabled') {
    if (task.state === 'review') actions.push('accept');
    return actions;
  }
  if (['queued', 'understanding', 'running', 'verifying'].includes(task.state)) actions.push('pause');
  if (task.state === 'stopped' || (task.state === 'waiting' && task.wait_reason === 'resource')) actions.push('resume');
  if (task.state === 'failed') {
    const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string; retryable?: boolean; recoveryAction?: string } : null;
    if (retryableFailure(failure)) actions.push('retry');
  }
  if (task.state === 'waiting' && task.wait_reason === 'question') actions.push('answer');
  if (task.state === 'waiting' && task.wait_reason === 'gate') actions.push('decide_gate');
  if (task.state === 'review') actions.push('accept', 'reject');
  return actions;
}

export function project(deps: ControlPlaneDeps, taskId: string) {
  const task = deps.store.mustTask(taskId);
  const runs = deps.store.listRuns(task.id);
  const run = runs.filter((item) => item.ended_at === null).at(-1) ?? runs.at(-1);
  const nodes = deps.store.nodes(task.id);
  const current = nodes.find((node) => node.status === 'active' || node.status === 'waiting') ?? null;
  const plan = task.plan_version_id ? deps.store.getPlan(task.plan_version_id) : deps.store.latestPlan(task.id);
  const question = deps.store.openHumanOf(task.id, 'question');
  const questions = question ? (JSON.parse(question.payload_json) as { questions?: Question[] }).questions ?? [] : [];
  const pendingRow = deps.store.pending().find((item) => item.task_id === task.id);
  const evidence = deps.store.latestEvidence(task.id);
  const mrOp = deps.store.getOp(`create_mr:${task.branch}`);
  const mr = mrOp?.state === 'done' && mrOp.result_json ? JSON.parse(mrOp.result_json) as PublishResult : null;
  const receipt = deps.store.latestRuntimeReceipt(task.id) as RuntimeLoadReceipt | null;
  const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : null;
  const artifacts = deps.store.artifacts(task.id);
  const reviews = deps.store.reviews(task.id);
  // X2 F4 read-only view addition: bind timeline events and deliveries to their own evidence/version.
  const evidenceById = new Map(deps.store.listEvidence(task.id).map((row) => [row.id, row]));
  const reportArtifact = artifacts.find((item) => item.kind === 'report');
  const history = deps.store.eventsAfter(task.id, 0);
  const confirmations = new Map<string, ManualConfirmation>();
  for (const event of history) if (event.type === 'delivery.manual_checked') {
    const { reviewId, confirmation } = JSON.parse(event.payload_json);
    confirmations.set(reviewId, confirmation);
  }
  const replySummary = plan && plan.task_id === task.id && plan.id === task.plan_version_id
    && history.some(event => event.type === 'question.asked') ? planReplySummary(deps.store, plan) : undefined;
  const employee = deps.store.mustEmployee(task.employee_id);
  const project = deps.store.mustProject(task.project_id);
  const source = task.source_kind === 'task_card' ? CardSource.safeParse(JSON.parse(task.source_ref_json)) : undefined;
  const baseline = source?.success ? source.data.baseline : undefined;
  const parsedFailure = task.failure_json ? JSON.parse(task.failure_json) as { code: string; message: string; retryable: boolean; recoveryAction: string } : null;
  const failure = parsedFailure && retryableFailure(parsedFailure) && parsedFailure.retryable === false
    ? { ...parsedFailure, retryable: true } : parsedFailure;
  return {
    ...(deps.desktop ? { desktop: deps.desktop.forTask(task) } : {}),
    ...(task.autonomy_policy === 'v2_publish' ? { allowedActions: sessionActions(deps, task) } : {}),
    ...(task.autonomy_policy === 'v2_publish' ? { publishReconcile: publishReconcileView(deps, task) } : {}),
    task: {
      id: task.id,
      publicNumber: task.public_number,
      title: task.title,
      kind: task.task_kind, baseSha: task.base_sha,
      ...(baseline ? { baseline } : {}),
      // v3 只读字段：工作项类型与目标；v2 会话的 target 为 null。
      workKind: task.work_kind,
      ...(task.work_kind === 'analysis' ? { analysisMode: task.analysis_mode ?? 'with_systems' as const } : {}),
      target: task.target_json ? JSON.parse(task.target_json) as WorkTarget : null,
      configuration: binding ? { revisionId: binding.revisionId, bundleHash: binding.bundleHash, environmentId: employee.environment_id, environmentVersion: Number(binding.environmentVersion ?? 1), projectVersion: shared.projectSnapshot(deps, task).version, profileVersion: binding.profileVersion, engineVersion: receipt?.engineVersion, loaded: Boolean(receipt), simulated: deps.runtime.id === 'fake' } : null,
      goal: task.goal,
      state: task.state as TaskState,
      waitReason: task.wait_reason as WaitReason | null,
      employeeId: task.employee_id,
      employeeName: employee.name,
      projectId: task.project_id,
      projectName: project.name,
      planVersion: plan?.version ?? null,
      planVersionId: plan?.id ?? null,
      deliveryVersion: task.delivery_version,
      version: task.version,
      archivedAt: task.archived_at,
      deletedAt: task.deleted_at,
      groupDissolvedAt: task.group_dissolved_at,
      updatedAt: task.updated_at,
      location: task.selected_runner === 'cloud' ? '模拟云端' : deps.view.runtime === 'fake' ? '本机 · FakeRuntime' : '本机 · DSH',
      runner: task.selected_runner, queueReason: task.queue_reason, parentId: task.parent_task_id, childKey: task.child_key,
      runId: run?.id ?? null,
      runStatus: run?.status ?? null,
      parentRunId: run?.parent_run_id ?? null,
      branch: task.branch,
      stopping: task.stopping === 1,
      currentNode: current ? { id: current.id, type: current.type, status: current.status } : null,
      budget: shared.budgetOf(task),
    },
    plan: plan ? {
      id: plan.id,
      version: plan.version,
      status: plan.status,
      progress: planProgress(task, current),
      ...(replySummary ? { replySummary } : {}),
      planHash: plan.plan_hash,
      goal: plan.goal,
      context: JSON.parse(plan.context_json) as Record<string, unknown>,
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[],
      stages: JSON.parse(plan.stages_json) as unknown,
      acceptance: JSON.parse(plan.acceptance_json) as string[],
      allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
      forbidden: JSON.parse(plan.forbidden_json) as string[],
      delivery: plan.delivery,
    } : null,
    notes: deps.store.inputs(task.id).map((item) => ({ ...item, createdAt: item.at })),
    failure,
    runtimeReceipt: receipt,
    report: reportArtifact ? JSON.parse(reportArtifact.data_json) as ReviewReport : null,
    deliveries: artifacts.filter((item) => ['report', 'coding_delivery'].includes(item.kind)).map((item) => {
      const review = reviews.find((entry) => entry.delivery_version === item.delivery_version);
      const rework = reviews.find((entry) => entry.delivery_version === item.delivery_version && entry.decision === 'reject');
      const checked = review?.decision === 'accept' ? confirmations.get(review.id) : undefined;
      const submittedAt = (item.evidence_id ? evidenceById.get(item.evidence_id)?.created_at : undefined) ?? null;
      return {
        version: item.delivery_version,
        kind: item.kind === 'report' ? 'report' : 'coding',
        status: ({ accept: 'accepted', reject: 'rejected', partial: 'partial' } as Record<string, string>)[review?.decision ?? ''] ?? 'submitted',
        baseSha: item.base_sha,
        reportHash: item.sha256,
        submittedAt,
        reworkComment: rework?.comment?.trim() ? rework.comment : null,
        report: item.kind === 'report' ? JSON.parse(item.data_json) as ReviewReport : null,
        ...(item.kind === 'report' ? {} : frozenCodingDelivery(item.data_json, item.base_sha, item.sha256, item.delivery_version, item.evidence_id)),
        ...(item.kind === 'coding_delivery' && !task.parent_task_id && item.evidence_id && review?.decision === 'accept' &&
          review.evidence_id === item.evidence_id && evidenceById.get(item.evidence_id)?.passed === 1
          ? { continuationEvidenceId: item.evidence_id } : {}),
        ...(checked && checked.evidenceId === item.evidence_id ? { manualConfirmation: checked } : {}),
      };
    }),
    questions,
    answers: deps.store.answers(task.id),
    timeline: history.map((event) => {
      const payload = JSON.parse(event.payload_json) as { summary?: string; evidenceId?: string; tool?: unknown; path?: unknown; exitCode?: unknown; failed?: unknown; ruleIds?: unknown };
      const deliveryVersion = (event.type === 'verify.finished' || event.type === 'review.published') && typeof payload.evidenceId === 'string'
        ? evidenceById.get(payload.evidenceId)?.delivery_version : undefined;
      const activity = event.type === 'agent.action' && typeof payload.tool === 'string' ? { tool: payload.tool,
        ...(typeof payload.path === 'string' ? { path: payload.path } : {}),
        ...(typeof payload.exitCode === 'number' ? { exitCode: payload.exitCode } : {}),
        ...(payload.failed === true ? { failed: true } : {}) } : undefined;
      return { eventId: event.id, type: event.type, summary: payload.summary ?? event.type, at: event.at,
        ...(deliveryVersion === undefined ? {} : { deliveryVersion }), ...(activity ? { activity } : {}),
        ...(event.type === 'gate.opened' && Array.isArray(payload.ruleIds) ? { ruleIds: payload.ruleIds.filter((id): id is string => typeof id === 'string') } : {}) };
    }),
    evidence: evidence ? evidenceJson(deps, evidence) : null,
    mr: mr ? { iid: mr.iid, url: mr.url, simulated: mr.simulated, sha: mr.sha, ...(changeRequestStateOf(deps.store.database, task.id) ? { changeRequest: changeRequestStateOf(deps.store.database, task.id) } : {}) } : null,
    pending: pendingRow ? { type: pendingRow.type, title: (JSON.parse(pendingRow.payload_json) as { title?: string }).title ?? pendingRow.title } : null,
  };
}
