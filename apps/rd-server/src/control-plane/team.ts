import { laneInputRepository } from './lane-inputs';
import { agentTeam } from './agent-teams';
import { groupTeamOf } from '../chat/task-start';
import { log } from '../log';
import { laneStageReporter } from './parallel';
import { adoptP1ChildTrees, p1IntegrationProof, registeredChildTasks } from '../p1/child-execution';
import { randomUUID } from 'node:crypto';
import { git, gitOk } from '../git';
import { sanitizeEvidenceText } from '../evidence-text';
import type { EnvironmentDefinition, AgentCapability } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, AuthorizationSnapshot, GateAction, aggregateChildren, pathWithin, RdError,
  transitionTask, type SetTeamBody, teamTaskIssues, type TeamTask, type TeamHandoff,
} from '@starmeta-ai/contracts/rd';
import type { AttemptContext } from '../runtime';
import type { ProjectRow, TaskRow } from '../store';
import type { TeamMemberInput, TeamTaskRow } from '../v3-store';
import type { TeamToolkit } from '../runtime-proxy';
import { p1RunAuthority } from '../p1/run-authority';
import { p1ActionReadyToResume } from '../p1/task-action-binding';
import * as sandboxes from './sandboxes';
import * as overview from './overview';
import * as memory from './memory';
import * as shared from './shared';
import * as authority from './authority';
import { assertPositionPaths } from './positions';
import type { ControlPlaneDeps } from './deps';

export async function reconcileP1Children(deps: ControlPlaneDeps): Promise<void> {
  if (!deps.state.p1Active || deps.state.shuttingDown) return;
  adoptP1ChildTrees(deps.store, (parent, runId) => {
    p1RunAuthority(deps.store.database, parent.id, runId);
    authority.assertP1StartEnvironment(deps, deps.store.mustProject(parent.project_id));
  });
  for (const id of registeredChildTasks(deps.store.database)) {
    const task = deps.store.mustTask(id);
    if (!['queued', 'understanding'].includes(task.state) || deps.drives.has(id)) continue;
    const run = deps.store.openRun(id);
    // An explicit human retry owns its workspace recovery, authorization and first wake.
    if (p1ActionReadyToResume(deps.store.database, task.id, run.id)) continue;
    try { await deps.lifecycle.dispatch(id, task.lease_epoch); }
    catch (error) {
      if (deps.store.mustTask(id).state !== task.state || deps.store.mustTask(id).lease_epoch !== task.lease_epoch) continue;
      const message = error instanceof RdError && error.code === ErrorCodes.conflict ? '前置子任务的候选无法合并' : '子任务运行授权或候选校验失败';
      deps.store.systemPatch(id, { state: 'failed', queue_reason: null, failure_json: JSON.stringify({ code: 'child_dispatch_failed', message, retryable: true }) });
      deps.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'child_dispatch_failed' });
      deps.store.event({ taskId: id, runId: run.id, type: 'task.failed', payload: { summary: message } });
      deps.lifecycle.onSessionSettled(id);
    }
  }
}

export function p1TeamContinuation(deps: ControlPlaneDeps, task: TaskRow): boolean {
  if (task.state !== 'running' || task.stopping || !deps.store.children(task.id).length) return false;
  const node = deps.store.nodes(task.id).find(item => item.status === 'active');
  // Children are durably created before the root prepares its workspace. Restarting this
  // idempotent platform step also covers a process exit while waiting for child dispatch.
  return node?.type === 'await_children' || node?.type === 'integrate' || (node?.type === 'prepare_workspace' && task.delivery_version < 2);
}

/** 团队成员、任务板与交接记录都挂在根工作项上；成员子会话通过 root_task_id 汇总。 */
export function teamRootOf(deps: ControlPlaneDeps, task: TaskRow): TaskRow {
  return task.root_task_id && task.root_task_id !== task.id ? deps.store.mustTask(task.root_task_id) : task;
}

function assertManualTeam(root: TaskRow) {
  if (groupTeamOf(root)) throw new RdError(ErrorCodes.conflict, '群任务分工已经确认，不能单独变更团队或启动其他成员');
}

function teamTaskJson(row: TeamTaskRow): TeamTask {
  return {
    id: row.id,
    key: row.key,
    subject: row.subject,
    description: row.description,
    ownerEmployeeId: row.owner_employee_id,
    state: row.state,
    blockedBy: JSON.parse(row.blocked_by_json) as string[],
    writeScopes: JSON.parse(row.write_scopes_json) as string[],
    kind: row.kind,
    revision: row.revision,
  };
}

function boardFor(deps: ControlPlaneDeps, rootId: string) {
  const board = deps.store.v3.teamTasks(rootId).map(teamTaskJson);
  // Fixed parallel assignments move through the child lifecycle independently of MCP updates.
  if (board.length) {
    const lanes = deps.store.database.all<{ id: string; state: string }>(
      'SELECT l.team_task_id AS id,t.state FROM parallel_lanes l JOIN tasks t ON t.id=l.child_id WHERE l.root_id=?', rootId);
    for (const task of board) {
      const lane = lanes.find(l => l.id === task.id);
      if (lane) task.state = lane.state === 'done' ? 'done' : lane.state === 'queued' ? 'todo' : 'doing';
    }
  }
  return agentTeam(rootId, board);
}

/** 团队视图：成员（含各自沙箱）、共享任务板、交接记录与成员会话上待处理的闸门。 */
export function teamView(deps: ControlPlaneDeps, ref: string) {
  const task = deps.store.mustTaskByRef(ref);
  const root = teamRootOf(deps, task);
  const members = deps.store.v3.teamMembers(root.id).map((row) => {
    const employee = deps.store.mustEmployee(row.employee_id);
    return {
      employeeId: row.employee_id,
      name: employee.name,
      duty: employee.responsibility || '',
      position: deps.configurations.get(employee.id)?.template.position ?? 'engineer',
      positionName: deps.configurations.get(employee.id)?.template.displayName ?? employee.template_id,
      role: row.role,
      memberSessionId: row.member_task_id,
      state: row.state,
      sandboxes: row.member_task_id ? deps.store.v3.sandboxesForTask(row.member_task_id).map((sandbox) => sandboxes.sandboxView(sandbox)) : [],
    };
  });
  const memberIds = new Set(members.map((member) => member.memberSessionId).filter((id): id is string => Boolean(id)));
  const gates = [...memberIds].flatMap((sessionId) => deps.store.gates(sessionId)
    .filter((gate) => gate.state === 'pending')
    .map((gate) => ({ employeeId: deps.store.mustTask(sessionId).employee_id, sessionId, gateId: gate.id,
      ruleId: gate.rule_id, summary: JSON.parse(gate.summary_json) as unknown, action: GateAction.parse(JSON.parse(gate.action_json)),
      createdAt: gate.created_at })));
  return {
    rootTaskId: root.id,
    workKind: root.work_kind,
    members,
    tasks: boardFor(deps, root.id).views(),
    handoffs: deps.store.v3.teamHandoffs(root.id).map((row): TeamHandoff => ({
      id: row.id, fromEmployeeId: row.from_employee_id, toEmployeeId: row.to_employee_id,
      text: row.text, ref: row.ref, at: row.at,
    })),
    gates,
  };
}

/** 设置团队成员（组长固定为根工作项员工）；成员必须就绪并绑定同一项目。 */
export async function setTeam(deps: ControlPlaneDeps, ref: string, body: SetTeamBody, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'set_team', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能组队');
    const task = deps.store.mustTaskByRef(ref);
    shared.assertVersion(task, body.expectedVersion);
    const root = teamRootOf(deps, task);
    assertManualTeam(root);
    if (root.id !== task.id) throw new RdError(ErrorCodes.unauthorized_action, '只能在根工作项上设置团队');
    if (!['queued', 'understanding', 'running', 'verifying', 'waiting', 'review'].includes(root.state)) {
      throw new RdError(ErrorCodes.conflict, '当前状态不能组队');
    }
    const memberIds = [...new Set(body.memberEmployeeIds)].filter((employeeId) => employeeId !== root.employee_id);
    const members: TeamMemberInput[] = [
      { employeeId: root.employee_id, role: 'lead', state: 'working' },
    ];
    for (const employeeId of memberIds) {
      const employee = deps.store.mustEmployee(employeeId);
      if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '成员尚未就绪，不能加入团队', { employeeId });
      if (!deps.store.readyEmployeeProjects(employee.id).includes(root.project_id)) throw new RdError(ErrorCodes.unauthorized_action, '成员未绑定该项目', { employeeId });
      const configuration = await shared.configuration(deps, employee);
      if (!configuration) throw new RdError(ErrorCodes.not_ready, '成员配置尚未编译', { employeeId });
      members.push({ employeeId, role: 'member', state: 'invited' });
    }
    if (deps.store.database.get('SELECT 1 FROM parallel_plans WHERE root_id=?', root.id))
      throw new RdError(ErrorCodes.conflict, '已发布的并行计划固定了团队成员');
    // `setTeamMembers` 自带事务（整体替换），不能再包一层事务。
    if (members.some(member => !deps.store.readyEmployeeProjects(member.employeeId).includes(root.project_id)))
      throw new RdError(ErrorCodes.unauthorized_action, '成员的项目授权已变化');
    deps.store.v3.setTeamMembers(root.id, members);
    deps.store.event({ taskId: root.id, runId: null, type: 'team.updated', payload: { summary: `团队已设置：${members.length} 人`, memberEmployeeIds: memberIds } });
    deps.store.audit('team.set', '设置团队成员', { taskId: root.id });
    return { status: 200, body: teamView(deps, root.id) };
  });
}

/** 成员能力必须覆盖任务类型所需能力（成员能力 ∩ 根工作项授权能力）。 */
async function assertTeamTaskCapability(deps: ControlPlaneDeps, root: TaskRow, kind: TeamTask['kind'], ownerEmployeeId: string | null): Promise<void> {
  if (!ownerEmployeeId) return;
  const employee = deps.store.mustEmployee(ownerEmployeeId);
  const configuration = await shared.configuration(deps, employee);
  const position = configuration?.template.position ?? 'engineer';
  if ((position === 'test' && kind !== 'test' && kind !== 'other') || (position === 'review' && kind !== 'review' && kind !== 'other'))
    throw new RdError(ErrorCodes.unauthorized_action, '任务板分工不在员工岗位范围内');
  const required: AgentCapability = kind === 'build' ? 'edit_code' : kind === 'review' ? 'submit_report' : kind === 'test' ? 'run_tests' : 'read_code';
  const plan = root.plan_version_id ? deps.store.getPlan(root.plan_version_id) : undefined;
  const authorization = plan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : undefined;
  const ceiling = configuration?.template.capabilityCeiling ?? [];
  const allowed = ceiling.includes(required) && (!authorization || authorization.capabilities.includes(required));
  if (!allowed) throw new RdError(ErrorCodes.unauthorized_action, `成员能力不包含 ${required}，不能分配该任务`, { employeeId: ownerEmployeeId, required, kind });
}

/** 任务写入范围必须落在根计划范围内；团队任务板本身再校验重叠、依赖与复核人。 */
function assertTeamWriteScopes(deps: ControlPlaneDeps, root: TaskRow, scopes: string[]): void {
  const plan = root.plan_version_id ? deps.store.getPlan(root.plan_version_id) : undefined;
  const planPaths = plan ? JSON.parse(plan.allowed_paths_json) as string[] : [];
  if (planPaths.length === 0) return;
  for (const scope of scopes) {
    if (!pathWithin(scope.endsWith('/**') ? scope.slice(0, -3) : scope, planPaths)) {
      throw new RdError(ErrorCodes.unauthorized_action, '写入范围超出根工作项计划范围', { scope, allowedPaths: planPaths });
    }
  }
}

export async function createTeamTask(deps: ControlPlaneDeps, ref: string, body: { key?: string; subject: string; description: string; kind: TeamTask['kind'];
  ownerEmployeeId?: string | null; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'create_team_task', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    const root = teamRootOf(deps, task);
    assertManualTeam(root);
    const team = deps.store.v3.teamMembers(root.id);
    if (team.length === 0) throw new RdError(ErrorCodes.conflict, '还没有团队，不能创建共享任务');
    let recommended: string | null = null;
    if (!body.ownerEmployeeId && (body.kind === 'test' || body.kind === 'review')) {
      const candidates = await Promise.all(team.filter(member => member.state !== 'left').map(async member => {
        const employee = deps.store.mustEmployee(member.employee_id);
        if (employee.state !== 'ready' || !deps.store.readyEmployeeProjects(employee.id).includes(root.project_id)) return null;
        const config = await shared.configuration(deps, employee);
        return config?.template.position === body.kind ? employee.id : null;
      }));
      const eligible = candidates.filter((id): id is string => id !== null);
      if (eligible.length === 1) recommended = eligible[0]!;
    }
    const owner = body.ownerEmployeeId ?? recommended;
    if (owner && !team.some((member) => member.employee_id === owner)) throw new RdError(ErrorCodes.validation, '负责人不是团队成员');
    await assertTeamTaskCapability(deps, root, body.kind, owner);
    const writeScopes = body.writeScopes ?? [];
    if (owner) assertPositionPaths({ writablePaths: (await shared.configuration(deps, deps.store.mustEmployee(owner)))?.template.writablePaths ?? null }, writeScopes);
    assertTeamWriteScopes(deps, root, writeScopes);
    const existing = deps.store.v3.teamTasks(root.id).map((row) => teamTaskJson(row));
    const teamKey = body.key?.trim() || `T${existing.length + 1}`;
    const draft: TeamTask = { id: `draft_${randomUUID()}`, key: teamKey, subject: body.subject, description: body.description,
      ownerEmployeeId: owner, state: 'todo', blockedBy: body.blockedBy ?? [], writeScopes, kind: body.kind, revision: 1 };
    const issues = teamTaskIssues([...existing, draft]);
    if (issues.length) throw new RdError(ErrorCodes.validation, '团队任务板校验未通过', { issues });
    const row = deps.store.v3.insertTeamTask({ rootTaskId: root.id, key: teamKey, subject: body.subject, description: body.description,
      ownerEmployeeId: owner, state: 'todo', blockedBy: body.blockedBy ?? [], writeScopes, kind: body.kind });
    deps.store.event({ taskId: root.id, runId: null, type: 'team.task_created', payload: { taskKey: row.key, subject: row.subject, summary: `新建团队任务 ${row.key}${recommended ? '，按岗位分配给 ' + deps.store.mustEmployee(recommended).name : ''}` } });
    return { status: 201, body: { task: teamTaskJson(row), team: teamView(deps, root.id) } };
  });
}

export async function updateTeamTask(deps: ControlPlaneDeps, ref: string, teamTaskId: string, body: { expectedRevision: number; subject?: string; description?: string;
  ownerEmployeeId?: string | null; state?: TeamTask['state']; kind?: TeamTask['kind']; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'update_team_task', ref, teamTaskId, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    const root = teamRootOf(deps, task);
    assertManualTeam(root);
    const current = deps.store.v3.mustTeamTask(teamTaskId);
    if (current.root_task_id !== root.id) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
    const team = deps.store.v3.teamMembers(root.id);
    if (body.ownerEmployeeId && !team.some((member) => member.employee_id === body.ownerEmployeeId)) {
      throw new RdError(ErrorCodes.validation, '负责人不是团队成员');
    }
    const writeScopes = body.writeScopes ?? (JSON.parse(current.write_scopes_json) as string[]);
    const nextOwner = body.ownerEmployeeId === undefined ? current.owner_employee_id : body.ownerEmployeeId;
    if (nextOwner && (body.kind || body.ownerEmployeeId)) await assertTeamTaskCapability(deps, root, body.kind ?? current.kind, nextOwner);
    if (nextOwner) assertPositionPaths({ writablePaths: (await shared.configuration(deps, deps.store.mustEmployee(nextOwner)))?.template.writablePaths ?? null }, writeScopes);
    if (body.writeScopes) assertTeamWriteScopes(deps, root, writeScopes);
    const merged = teamTaskJson({ ...current, ...(body.state ? { state: body.state } : {}) });
    const draft: TeamTask = { ...merged, writeScopes, blockedBy: body.blockedBy ?? merged.blockedBy,
      kind: body.kind ?? merged.kind,
      ownerEmployeeId: body.ownerEmployeeId === undefined ? merged.ownerEmployeeId : body.ownerEmployeeId };
    const board = deps.store.v3.teamTasks(root.id).map(row => row.id === current.id ? draft : teamTaskJson(row));
    const issues = teamTaskIssues(board);
    if (issues.length) throw new RdError(ErrorCodes.validation, '团队任务板校验未通过', { issues });
    if (draft.state !== 'todo' && !agentTeam(root.id, board).dependenciesDone(current.id)) {
      throw new RdError(ErrorCodes.conflict, '前置任务尚未完成');
    }
    const row = deps.store.v3.updateTeamTask(teamTaskId, body.expectedRevision, {
      ...(body.subject === undefined ? {} : { subject: body.subject }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.ownerEmployeeId === undefined ? {} : { ownerEmployeeId: body.ownerEmployeeId }),
      ...(body.state === undefined ? {} : { state: body.state }),
      ...(body.writeScopes === undefined ? {} : { writeScopes: body.writeScopes }),
      ...(body.blockedBy === undefined ? {} : { blockedBy: body.blockedBy }),
      ...(body.kind === undefined ? {} : { kind: body.kind }),
    });
    deps.store.event({ taskId: root.id, runId: null, type: 'team.task_updated', payload: { taskKey: row.key, state: row.state, summary: `更新团队任务 ${row.key}` } });
    return { status: 200, body: { task: teamTaskJson(row), team: teamView(deps, root.id) } };
  });
}

/** 成员消息（send_message）：落到 `team_handoffs`，由成员会话的下一个回合作为不可信同事消息注入。 */
export async function teamHandoff(deps: ControlPlaneDeps, ref: string, body: { fromEmployeeId: string; toEmployeeId: string; text: string; ref?: string | null }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'team_handoff', ref, ...body }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    const root = teamRootOf(deps, task);
    const team = new Set(deps.store.v3.teamMembers(root.id).map((member) => member.employee_id));
    if (!team.has(body.fromEmployeeId) || !team.has(body.toEmployeeId)) throw new RdError(ErrorCodes.validation, '消息双方必须是团队成员');
    if (body.fromEmployeeId === body.toEmployeeId) throw new RdError(ErrorCodes.validation, '不能给自己发消息');
    const text = sanitizeEvidenceText(body.text.trim(), { maxBytes: 4000, paths: [deps.workspace.dataDir] }).text;
    if (!text) throw new RdError(ErrorCodes.validation, '消息不能为空');
    const row = deps.store.v3.insertTeamHandoff({ rootTaskId: root.id, fromEmployeeId: body.fromEmployeeId, toEmployeeId: body.toEmployeeId, text, ref: body.ref ?? null });
    deps.store.event({ taskId: root.id, runId: null, type: 'team.handoff', payload: { fromEmployeeId: body.fromEmployeeId, toEmployeeId: body.toEmployeeId, summary: '成员消息已记录' } });
    return { status: 201, body: { handoff: { id: row.id, fromEmployeeId: row.from_employee_id, toEmployeeId: row.to_employee_id, text: row.text, ref: row.ref, at: row.at } } };
  });
}

/**
 * 为团队成员创建子会话（spawn_teammate）：员工是成员自己，授权快照取
 * “成员能力 ∩ 任务写入范围 ∩ 根工作项计划范围”，在自己的沙箱里执行。
 */
export async function spawnTeammate(deps: ControlPlaneDeps, ref: string, body: { employeeId: string; requestId?: string; taskId?: string }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'spawn_teammate', ref, ...body }, async () => {
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能启动成员');
    const task = deps.store.mustTaskByRef(ref);
    const root = teamRootOf(deps, task);
    assertManualTeam(root);
    const member = deps.store.v3.teamMembers(root.id).find((row) => row.employee_id === body.employeeId);
    if (!member || member.role !== 'member') throw new RdError(ErrorCodes.validation, '只能启动团队成员');
    const employee = deps.store.mustEmployee(body.employeeId);
    const configuration = await shared.configuration(deps, employee);
    if (!configuration || employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '成员尚未就绪', { employeeId: employee.id });
    const teamTask = body.taskId ? deps.store.v3.mustTeamTask(body.taskId) : undefined;
    if (teamTask && teamTask.root_task_id !== root.id) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
    await assertTeamTaskCapability(deps, root, teamTask?.kind ?? 'build', employee.id);
    if (teamTask && !boardFor(deps, root.id).dependenciesDone(teamTask.id)) {
      throw new RdError(ErrorCodes.conflict, '前置任务尚未完成');
    }
    const plan = root.plan_version_id ? deps.store.getPlan(root.plan_version_id) : undefined;
    const planPaths = plan ? JSON.parse(plan.allowed_paths_json) as string[] : [];
    const taskScopes = teamTask ? JSON.parse(teamTask.write_scopes_json) as string[] : planPaths;
    const childScope = taskScopes.filter((scope) => planPaths.length === 0 ||
      pathWithin(scope.endsWith('/**') ? scope.slice(0, -3) : scope, planPaths));
    assertPositionPaths({ writablePaths: configuration.template.writablePaths ?? null }, childScope);
    if (taskScopes.length > 0 && childScope.length === 0) throw new RdError(ErrorCodes.unauthorized_action, '任务写入范围超出根工作项计划范围');
    const project = shared.projectSnapshot(deps, root);
    const environment = (project as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? shared.environment(deps);
    // 成员子会话复用根工作项的知识快照（K1：快照在创建时冻结，绑定变化只影响新会话）。
    const knowledge = await memory.knowledgeForSession(deps, project,
      { goal: teamTask?.subject ?? root.goal, taskKind: root.task_kind } as shared.InsertSessionBody,
      { rootTaskId: root.id } as shared.SessionInsertOptions);
    const prepared: shared.PreparedSession = { employee, project, environment, configuration, baseSha: root.base_sha!, knowledge };
    const provider = deps.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能启动成员', { reason: 'sandbox_provider_not_configured' });
    if (!provider.health().available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能启动成员', { reason: provider.health().reason ?? 'sandbox_provider_unavailable' });
    const taskId = shared.storeId();
    const sandboxId = await sandboxes.provisionSandbox(deps, { taskId, employeeId: employee.id, project, baseSha: root.base_sha!, epoch: 1 });
    const sandbox: shared.AcquiredSandbox = { taskId, sandboxId, provider };
    const insertBody: shared.InsertSessionBody = {
      goal: teamTask?.subject ?? `团队任务：${root.goal}`,
      employeeId: employee.id,
      projectId: root.project_id,
      requestId: body.requestId ?? `team:${root.id}:${employee.id}:${teamTask?.id ?? 'general'}`,
      taskKind: root.task_kind,
      workKind: root.work_kind,
      target: root.target_json ? JSON.parse(root.target_json) as unknown : { type: 'none' },
      memberEmployeeIds: [],
    };
    const inserted = deps.lifecycle.insertPreparedSession(insertBody, insertBody, prepared, {
      assignment: { employeeId: employee.id, via: 'explicit' },
      runnerPref: 'auto',
      sourceKind: 'parent',
      sourceRef: teamTask ? { taskId: teamTask.id } : {},
      parentTaskId: root.id,
      rootTaskId: root.id,
      childKey: teamTask?.key ?? employee.id,
      childScope,
      trial: Boolean(root.trial),
    }, sandbox);
    deps.store.v3.updateTeamMember(root.id, employee.id, { memberTaskId: inserted.id, state: 'working' });
    deps.store.event({ taskId: root.id, runId: null, type: 'team.member_spawned', payload: { employeeId: employee.id, childTaskId: inserted.id, summary: `已启动成员 ${employee.name}` } });
    await deps.lifecycle.dispatch(inserted.id, inserted.lease_epoch);
    return { status: 201, body: { ...overview.project(deps, inserted.id), team: teamView(deps, root.id) } };
  });
}

/** 把团队工具注入模型回合；只有团队成员存在时才有句柄（S5）。 */
export function attachTeamToolkit(deps: ControlPlaneDeps, context: AttemptContext, task: TaskRow, propose?: TeamToolkit['proposeParallel']): void {
  const toolkit = teamToolkitFor(deps, task);
  if (!toolkit) return;
  const reportStage = context.nodeType === 'execute' ? laneStageReporter(deps.store, task, context.runId) : undefined;
  (context as AttemptContext & { team?: TeamToolkit }).team = { ...toolkit, ...(propose ? { proposeParallel: propose } : {}),
    ...(reportStage ? { reportStage: (stage: number) => { context.fence(context.epoch); return reportStage(stage); } } : {}) };
}

/** 团队工具名到平台团队权威的映射；成员名必须是名单内成员。 */
export function teamToolkitFor(deps: ControlPlaneDeps, task: TaskRow): TeamToolkit | undefined {
  const root = teamRootOf(deps, task);
  const members = deps.store.v3.teamMembers(root.id);
  if (members.length === 0) return undefined;
  const ref = root.id;
  const employeeIdOf = (nameOrId: string): string => {
    const member = members.find((row) => row.employee_id === nameOrId) ??
      members.find((row) => deps.store.mustEmployee(row.employee_id).name === nameOrId);
    if (!member) throw new RdError(ErrorCodes.validation, '成员不在团队名单内', { target: nameOrId });
    return member.employee_id;
  };
  return {
    fixedAssignments: Boolean(groupTeamOf(root)),
    listAgents: () => teamView(deps, ref),
    spawnTeammate: async (input) => spawnTeammate(deps, ref, { employeeId: employeeIdOf(input.name) }, `team-spawn-${randomUUID()}`),
    sendMessage: async (input) => teamHandoff(deps, ref, { fromEmployeeId: task.employee_id,
      toEmployeeId: employeeIdOf(input.target), text: input.message }, `team-msg-${randomUUID()}`),
    waitAgent: async (input) => {
      const deadline = Date.now() + Math.max(10_000, Math.min(60_000, input.timeoutMs));
      const live = ['queued', 'understanding', 'running', 'verifying'];
      while (Date.now() < deadline) {
        const running = teamView(deps, ref).members.filter((member) => member.memberSessionId &&
          live.includes(deps.store.mustTask(member.memberSessionId).state));
        if (running.length === 0) return { noProgress: true, message: '没有活跃成员，请检查报告或发送消息唤醒成员' };
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return { noProgress: true, message: '等待超时，稍后再试' };
    },
    createTask: async (input) => createTeamTask(deps, ref, { subject: input.subject, description: input.description,
      kind: 'build', blockedBy: input.blockedBy, writeScopes: input.writeScopes }, `team-task-${randomUUID()}`),
    listTasks: () => boardFor(deps, ref).views(),
    getTask: (teamTaskId) => {
      const view = boardFor(deps, ref).views().find(t => t.id === teamTaskId);
      if (!view) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
      return view;
    },
    updateTask: async (input) => {
      const current = deps.store.v3.mustTeamTask(input.taskId);
      if (current.root_task_id !== root.id) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
      if (task.id !== root.id && current.owner_employee_id !== task.employee_id && input.action !== 'claim') {
        throw new RdError(ErrorCodes.unauthorized_action, '只有牵头人或当前负责人可以更新团队任务');
      }
      const fields: Parameters<typeof updateTeamTask>[3] = { expectedRevision: input.expectedRevision };
      if (input.action === 'claim') {
        const view = boardFor(deps, ref).views().find(t => t.id === input.taskId);
        if (!view?.ready || (view.ownerEmployeeId && view.ownerEmployeeId !== task.employee_id)) {
          throw new RdError(ErrorCodes.conflict, '任务已分配、已开始或前置任务尚未完成');
        }
        fields.ownerEmployeeId = task.employee_id;
        fields.state = 'doing';
      } else if (input.action === 'release') {
        if (current.state !== 'doing') throw new RdError(ErrorCodes.conflict, '只能释放执行中的任务');
        fields.ownerEmployeeId = null;
        fields.state = 'todo';
      }
      else if (input.action === 'complete') fields.state = 'done';
      else if (input.action === 'reopen') fields.state = 'todo';
      else if (input.action === 'reassign') fields.ownerEmployeeId = input.owner ? employeeIdOf(input.owner) : null;
      else if (input.action === 'edit') {
        if (input.subject) fields.subject = input.subject;
        if (input.description) fields.description = input.description;
      } else if (input.action === 'set_dependencies') fields.blockedBy = input.blockedBy ?? [];
      if (input.action === 'edit' && input.writeScopes) fields.writeScopes = input.writeScopes;
      return updateTeamTask(deps, ref, current.id, fields, `team-task-update-${randomUUID()}`);
    },
  };
}

export function integrateChildren(deps: ControlPlaneDeps, task: TaskRow, nodeId: string): void {
  if (!task.workspace_path || !task.home_path || !task.base_sha) throw new RdError(ErrorCodes.conflict, '父会话工作区缺失');
  const children = deps.store.children(task.id);
  const plannedLanes = deps.store.database.get('SELECT 1 FROM parallel_plans WHERE root_id=?', task.id);
  if ((deps.state.p1Active || plannedLanes) && children.some(child => child.state !== 'done')) {
    throw new RdError(ErrorCodes.conflict, '子任务尚未全部交付，无法发布父任务');
  }
  if (!children.length || !aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled) {
    throw new RdError(ErrorCodes.conflict, '子会话尚未全部完成或放弃');
  }
  const done = children.filter((child) => child.state === 'done');
  const pending = [...done]; const integrated = new Set(children.filter((child) => child.state === 'cancelled').map((child) => child.child_key));
  const ordered: TaskRow[] = [];
  while (pending.length) {
    const index = pending.findIndex((child) => {
      const encoded = (JSON.parse(child.source_ref_json) as { dependsOn?: string }).dependsOn;
      return (encoded ? JSON.parse(encoded) as string[] : []).every((key) => integrated.has(key));
    });
    if (index < 0) throw new RdError(ErrorCodes.validation, '子会话依赖无法集成');
    const [child] = pending.splice(index, 1);
    ordered.push(child!); integrated.add(child!.child_key);
  }
  for (const child of ordered) {
    const evidence = deps.store.latestEvidence(child.id);
    if (!child.workspace_path || !evidence?.passed) throw new RdError(ErrorCodes.conflict, '子会话缺少可信验证结果');
    if (deps.state.p1Active) {
      const proof = p1IntegrationProof(deps.store.database, child, deps.store.openRun(task.id).id);
      if (!proof || proof.sha !== evidence.commit_sha || proof.repo !== child.workspace_path || evidence.base_sha !== child.base_sha) {
        throw new RdError(ErrorCodes.conflict, '子会话缺少独立验证回执');
      }
    } else {
      const seeded = plannedLanes && laneInputRepository(deps,child);
      if (evidence.base_sha !== (seeded ? child.base_sha : task.base_sha))
        throw new RdError(ErrorCodes.conflict, '子会话缺少可信验证结果');
    }
    deps.integrationHook?.({ parentWorkspace: task.workspace_path, home: task.home_path, childKey: child.child_key ?? '' });
    gitOk(task.workspace_path, ['fetch', '--no-tags', '--', child.workspace_path, evidence.commit_sha], task.home_path);
    if (gitOk(task.workspace_path, ['rev-parse', 'FETCH_HEAD^{commit}'], task.home_path) !== evidence.commit_sha) throw new Error('integration.sha_mismatch');
    const merge = git(task.workspace_path, ['merge', '--no-ff', '-m', `integrate ${child.child_key}`, 'FETCH_HEAD'], task.home_path);
    if (merge.status !== 0) {
      const paths = git(task.workspace_path, ['diff', '--name-only', '--diff-filter=U'], task.home_path).stdout.trim().split('\n').filter(Boolean);
      git(task.workspace_path, ['merge', '--abort'], task.home_path);
      if (paths.length) throw new shared.IntegrationConflict(paths);
      throw new Error('integration.failed');
    }
  }
  const sha = gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path);
  const baseSha = task.base_sha;
  deps.store.atomic(() => {
    deps.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'candidate', path: '',
      sha256: '', baseSha, data: { claimedSha: sha } });
    const abandoned = children.filter((child) => child.state === 'cancelled').map((child) => child.child_key);
    if (deps.store.database.get('SELECT 1 FROM parallel_plans WHERE root_id=?', task.id)) {
      log.info(abandoned.length ? 'parallel.paused' : 'parallel.done', { rootTaskId: task.id, lanes: ordered.length, reason: abandoned.length ? 'partial' : undefined });
    }
    deps.store.event({ taskId: task.id, runId: deps.store.openRun(task.id).id, type: 'children.integrated',
      payload: { sha, abandoned, summary: abandoned.length ? '已集成完成的子会话，部分子任务已放弃' : '已集成子会话候选' } });
    deps.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    deps.store.patchNode(deps.store.nodeByType(task.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    const next = transitionTask(task.state, task.wait_reason, 'start_verify', task.autonomy_policy);
    deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'verify' });
  });
}
