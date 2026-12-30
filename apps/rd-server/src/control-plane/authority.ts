import { assertIndependentWorkspace, isIndependentWorkspace } from '../repositories/independent-workspace';
import { githubConnectorActor } from '../repositories/github-connector';
import { personalCheckout } from '../repositories/connections';
import { isModelPause } from './parallel';
import { assertIntakeTask } from '../intake/claims';
import { desktopRevision, hasDesktopMap } from '../desktop/pilot';
import { CardSource, isDiffOnlyCard } from '../chat/task-start';
import { git } from '../git';
import type { EnvironmentDefinition, AgentCapability } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, AuthorizationSnapshot, gateActionDigest, RdError, type DeliveryKind, type GateRuleId,
} from '@starmeta-ai/contracts/rd';
import type { EvidenceRow, PlanRow, ProjectRow, TaskRow } from '../store';
import { currentGatePolicy } from '../gates';
import { p1RunAuthority } from '../p1/run-authority';
import { canReadEmployeeProject, employeeProjectPermission } from '../p1/employee-project-permissions';
import { hasPurgedPrivateSkill } from '../private-skill-lineage';
import * as shared from './shared';
import { taskPosition } from './positions';
import type { ControlPlaneDeps } from './deps';

export function intakeForTask(task: TaskRow) {
  if (task.source_kind === 'task_card')
    return CardSource.parse(JSON.parse(task.source_ref_json)).intakeRef;
}

function checkedSandbox(deps: ControlPlaneDeps, project: ProjectRow) {
  if ((JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
    throw new RdError(ErrorCodes.conflict, '项目未确认代码会检出到云端沙箱', { reason: 'cloud_upload_not_confirmed' });
  }
  if (!deps.sandboxProvider?.health().available) throw new RdError(ErrorCodes.not_ready, '工作沙箱不可用');
  if (!(deps.sandboxProvider.verificationProvider ?? deps.sandboxProvider).health('verify').available)
    throw new RdError(ErrorCodes.not_ready, '当前沙箱提供方尚不支持独立候选验证');
  return deps.sandboxProvider;
}

/** Validate source access independently of publishing. Does not grant a task or a write capability. */
export function assertP1DiscoveryRead(deps: ControlPlaneDeps, project: ProjectRow, employeeId: string) {
  const sandbox = checkedSandbox(deps,project);
  if (!deps.state.p1Active || deps.runtime.id!=='dsh' || sandbox.id==='fake' ||
      !deps.store.readyEmployeeProjects(employeeId).includes(project.id) ||
      !employeeProjectPermission(deps.store.database,employeeId,project.id).read)
    throw new RdError(ErrorCodes.unauthorized_action,'当前环境或员工未获准读取项目源码');
  deps.repositoryConnections?.requireRead(project.id);
  const connection = deps.repositoryConnections?.connection(project.id);
  if (!connection || isIndependentWorkspace(deps.store,project.id)) return assertP1StartEnvironment(deps,project);
  const settings = JSON.parse(project.settings_json) as { codeHostKind?:string; remoteProjectRef?:string };
  const origin = git(project.repo_path,['remote','get-url','origin'],deps.workspace.dataDir);
  if (personalCheckout(connection) || !connection.repository || connection.repository!==project.gitlab_id ||
      settings.remoteProjectRef!==connection.repository || origin.status!==0 || origin.stdout.trim()!==connection.remote ||
      (connection.source==='ezone-token' ? !!settings.codeHostKind : settings.codeHostKind!=='github'))
    throw new RdError(ErrorCodes.unauthorized_action,'项目与只读仓库连接不匹配');
}

export function assertP1WorkEnvironment(deps: ControlPlaneDeps, project: ProjectRow, employeeId: string,
  workKind: TaskRow['work_kind'], source?: CardSource) {
  // Only the verified, read-only analysis path may use the connector without a publisher.
  if (workKind === 'analysis' && source?.stage === 'analysis' && source.latestBranch && !source.intakeRef &&
      deps.repositoryConnections?.connection(project.id)?.actor === githubConnectorActor)
    return assertP1DiscoveryRead(deps, project, employeeId);
  assertP1StartEnvironment(deps, project, source?.intakeRef);
}

export function assertP1TaskEnvironment(deps: ControlPlaneDeps, task: TaskRow) {
  const source = task.source_kind === 'task_card' ? CardSource.parse(JSON.parse(task.source_ref_json)) : undefined;
  assertP1WorkEnvironment(deps, deps.store.mustProject(task.project_id), task.employee_id, task.work_kind, source);
}

export function assertP1StartEnvironment(deps: ControlPlaneDeps, project: ProjectRow, intake?: CardSource['intakeRef']): void {
  const sandbox = checkedSandbox(deps,project);
  if (isIndependentWorkspace(deps.store, project.id)) {
    if (deps.runtime.id !== 'dsh' || sandbox.id === 'fake')
      throw new RdError(ErrorCodes.not_ready, '独立工作区需要真实模型和已准入的云端沙箱');
    assertIndependentWorkspace(deps.store, project, deps.workspace.dataDir);
    return;
  }
  if (deps.repositoryConnections?.connected(project.id)) {
    deps.repositoryConnections.requireRead(project.id);
    if (!intake?.baseSha) {
      const row=deps.repositoryConnections.connected(project.id)!;
      const remote=git(project.repo_path,['remote','get-url','origin'],deps.workspace.dataDir);
      if (deps.runtime.id!=='dsh'||sandbox.id==='fake'||remote.status!==0||remote.stdout.trim()!==row.remote||project.gitlab_id!==row.repository)
        throw new RdError(ErrorCodes.unauthorized_action,'受托项目检出与登记仓库不匹配');
      return;
    }
  }
  if (intake?.baseSha) {
    const row = deps.repositoryConnections?.connection(project.id);
    const origin = git(project.repo_path, ['remote','get-url','origin'], deps.workspace.dataDir);
    if (deps.runtime.id !== 'dsh' || sandbox.id === 'fake' || row?.source !== 'ezone-token' ||
        origin.status !== 0 || row.remote !== origin.stdout.trim() ||
        (intake.repairTarget && !deps.repositoryConnections?.intakePublisher(project.id)?.matchesRepository?.(
          project.gitlab_id ?? '', row.remote)))
      throw new RdError(ErrorCodes.unauthorized_action, '自动接单需要匹配的 EzOne 检出和真实沙箱');
    return;
  }
  assertP1Repository(deps, project);
}

export function publisherForProject(deps: ControlPlaneDeps, projectId: string) {
  if (isIndependentWorkspace(deps.store, projectId))
    throw new RdError(ErrorCodes.unauthorized_action, '独立工作区没有发布连接');
  const bound = deps.repositoryConnections?.intakePublisher(projectId) ?? deps.repositoryConnections?.githubPublisher(projectId);
  if (!bound) return deps.publisher;
  if (!deps.state.p1Active || deps.runtime.id !== 'dsh' || !deps.sandboxProvider || deps.sandboxProvider.id === 'fake') {
    throw new RdError(ErrorCodes.not_ready, '真实仓库交付需要企业工作台和已准入的真实沙箱');
  }
  return bound;
}

export function codeHostForProject(deps: ControlPlaneDeps, projectId: string) {
  if (isIndependentWorkspace(deps.store, projectId)) return undefined;
  return deps.repositoryConnections?.githubCodeHost(projectId) ?? deps.codeHost;
}

export function assertP1Repository(deps: ControlPlaneDeps, project: ProjectRow, task?: TaskRow): void {
  const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
  deps.repositoryConnections?.requireRead(project.id,true,task?.id);
  const publisher = publisherForProject(deps, project.id);
  if (publisher.mode === 'fake') {
    if (settings.codeHostKind === 'github' || settings.codeHostKind === 'gitlab' || settings.remoteProjectRef) {
      throw new RdError(ErrorCodes.not_ready, '项目已登记远端仓库，请配置对应的代码发布连接');
    }
    return;
  }
  const origin = git(project.repo_path, ['remote', 'get-url', 'origin'], deps.workspace.dataDir);
  if (publisher.mode === 'ezone') {
    const connection = deps.repositoryConnections?.connection(project.id);
    if (!task || task.project_id !== project.id || task.parent_task_id ||
        intakeForTask(task)?.repairTarget !== 'ezone-review' || !assertIntakeTask(deps.store.database,task) ||
        !employeeProjectPermission(deps.store.database,task.employee_id,project.id).publish ||
        connection?.source !== 'ezone-token' || connection.remote !== origin.stdout.trim() || settings.codeHostKind ||
        deps.repositoryConnections?.intakePublisher(project.id) !== publisher)
      throw new RdError(ErrorCodes.unauthorized_action, '只允许已授权的 Galaxy 修复提交 EzOne 评审');
  }
  if (deps.runtime.id !== 'dsh' || !deps.sandboxProvider || deps.sandboxProvider.id === 'fake' ||
    (publisher.mode !== 'ezone' && settings.codeHostKind !== publisher.mode) || !project.gitlab_id || project.gitlab_id !== settings.remoteProjectRef ||
    origin.status !== 0 || !publisher.matchesRepository?.(project.gitlab_id, origin.stdout.trim())) {
    throw new RdError(ErrorCodes.unauthorized_action, '项目仓库、真实运行环境与发布连接尚未匹配');
  }
}

export function assertP1PublishActor(deps: ControlPlaneDeps, task: TaskRow): void {
  const run = deps.store.openRun(task.id);
  p1RunAuthority(deps.store.database, task.id, run.id);
}

/** Publish authorization shared by the normal verify path and the publish reconciliation path. */
export function assertPlanAuthorization(deps: ControlPlaneDeps, task: TaskRow, plan: PlanRow, evidence: EvidenceRow): void {
  const current = deps.store.mustTask(task.id);
  if (!deps.store.readyEmployeeProjects(current.employee_id).includes(current.project_id))
    throw new RdError(ErrorCodes.forbidden, '员工的项目授权已撤回，无法发布');
  if (current.autonomy_policy === 'v2_publish') {
    if (plan.status !== 'published' || current.plan_version_id !== plan.id || evidence.plan_version_id !== plan.id || !plan.authorization_json) {
      throw new RdError(ErrorCodes.plan_not_confirmed, '公示计划已失效');
    }
    const authorization = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json));
    if (authorization.planHash !== plan.plan_hash || authorization.epoch !== current.lease_epoch) {
      throw new RdError(ErrorCodes.unauthorized_action, '授权哈希或租约与计划不一致');
    }
    const level = currentGatePolicy(deps.store).rules.find((rule) => rule.id === 'push_branch')?.level;
    if (!level || level === 'forbid') throw new RdError(ErrorCodes.unauthorized_action, '推送已被策略禁止');
    if (level === 'confirm') {
      const digest = gateActionDigest({ kind: 'push', branch: current.branch });
      const approved = deps.store.gates(task.id).find((gate) => gate.epoch === current.lease_epoch &&
        gate.action_digest === digest && ['approved', 'approved_with_changes'].includes(gate.state) &&
        (JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[] }).ruleIds.includes('push_branch'));
      if (!approved) throw new RdError(ErrorCodes.unauthorized_action, '推送尚未确认');
    }
  } else {
    if (plan.status !== 'confirmed') throw new RdError(ErrorCodes.plan_not_confirmed, '计划未确认，不能推送');
    const approval = deps.store.activeApproval(task.id);
    if (!approval || approval.plan_hash !== plan.plan_hash) throw new RdError(ErrorCodes.unauthorized_action, '授权哈希与计划不一致');
  }
}

export function fenceTreeRoot(deps: ControlPlaneDeps, rootId: string): void {
  const root = deps.store.mustTask(rootId);
  if (!deps.store.children(rootId).length || root.stopping || !['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(root.state)) return;
  deps.store.bumpEpoch(rootId);
  deps.controllers.get(rootId)?.abort();
  deps.store.systemPatch(rootId, { stopping: 1 });
}

export function assertDelivery(deps: ControlPlaneDeps, task: TaskRow, delivery: DeliveryKind): void {
  if (delivery !== 'diff' && hasDesktopMap(deps.store, task.id))
    throw new RdError(ErrorCodes.unauthorized_action, '桌面试点仅交付代码差异');
  if (delivery==='push'||delivery==='merge_request') deps.repositoryConnections?.requireRead(task.project_id,true,task.id);
  if (delivery !== 'diff' && task.task_kind === 'coding' &&
    (isIndependentWorkspace(deps.store, task.project_id) || isDiffOnlyCard(task) || (task.parent_task_id && isDiffOnlyCard(deps.store.mustTask(task.parent_task_id)))))
    throw new RdError(ErrorCodes.unauthorized_action, '任务卡限定仅交付代码差异');
  const role = taskPosition(deps.store, task);
  const repairReview = role?.position === 'repair' && delivery === 'merge_request' && deps.state.p1Active &&
    !task.parent_task_id && intakeForTask(task)?.repairTarget === 'ezone-review' &&
    deps.repositoryConnections?.intakePublisher(task.project_id)?.mode === 'ezone';
  if (((role?.position === 'test' || role?.position === 'repair') && delivery !== 'diff' && !repairReview) || (role?.position === 'review' && !['analysis_report','report'].includes(delivery)))
    throw new RdError(ErrorCodes.unauthorized_action, '岗位不允许此交付方式');
  if ((task.trial || task.read_only_reason) && (delivery === 'push' || delivery === 'merge_request')) throw new RdError(ErrorCodes.unauthorized_action, '试运行或只读假设会话不能发布');
  // v3：分析类交付分析报告，发布类交付发布记录，评审类交付评审报告；都必须是只读类型。
  if (task.task_kind === 'review' && (task.work_kind === 'analysis' ? delivery !== 'analysis_report'
    : task.work_kind === 'release' ? delivery !== 'release_record' : delivery !== 'report')) throw new RdError(ErrorCodes.unauthorized_action, '只读任务禁止代码发布');
  const environment = (shared.projectSnapshot(deps, task) as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? shared.environment(deps);
  const current = shared.environment(deps);
  if ((delivery === 'push' || delivery === 'merge_request') && (!environment.capabilities.includes('publish_branch') || !current.capabilities.includes('publish_branch'))) throw new RdError(ErrorCodes.unauthorized_action, '任务环境未授权推送分支');
  if (delivery === 'merge_request' && (!environment.capabilities.includes('create_mr') || !current.capabilities.includes('create_mr'))) throw new RdError(ErrorCodes.unauthorized_action, '任务环境未授权创建 MR');
}

export function assertCurrentTaskAuthorization(deps: ControlPlaneDeps, task: TaskRow): void {
  deps.repositoryConnections?.requireRead(task.project_id,false,task.id);
  assertIntakeTask(deps.store.database, task);
  const revision = desktopRevision(deps.store, task.id);
  if (revision && (deps.desktop?.projectId !== task.project_id || !deps.desktop.approved(revision)))
    throw new RdError(ErrorCodes.forbidden, '桌面地图授权已撤回或已变更');
  if (!deps.store.readyEmployeeProjects(task.employee_id).includes(task.project_id) ||
      !canReadEmployeeProject(deps.store.database, task.employee_id, task.project_id))
    throw new RdError(ErrorCodes.forbidden, '员工的项目授权已撤回或尚未就绪');
  if (hasPurgedPrivateSkill(deps.store.database, task.revision_id))
    throw new RdError(ErrorCodes.conflict, '任务配置引用了已清除或正在清除的技能来源，请新建工作项');
  if (task.parent_task_id && deps.store.database.get('SELECT 1 FROM parallel_lanes WHERE child_id=?', task.id)) {
    const member = deps.store.v3.teamMembers(task.parent_task_id).find(m => m.employee_id === task.employee_id && m.member_task_id === task.id);
    if (!member || member.state === 'left')
      throw new RdError(ErrorCodes.forbidden, '分路的项目或团队授权已撤回');
  }
  if (task.trigger_id && deps.store.automation.getTrigger(task.trigger_id)?.state === 'disabled') {
    throw new RdError(ErrorCodes.not_ready, '来源规则已停用，自动授权已撤回');
  }
  const current = shared.environment(deps);
  const required: AgentCapability[] = task.task_kind === 'review'
    ? (task.work_kind === 'analysis' && task.analysis_mode !== 'code_only' ? ['read_code', 'submit_report', 'observe_systems'] : ['read_code', 'submit_report'])
    : ['read_code', 'edit_code', 'run_tests'];
  if (!required.every((capability) => current.capabilities.includes(capability)) || (task.task_kind === 'coding' && current.dependencyPolicy !== 'approved_commands')) throw new RdError(ErrorCodes.not_ready, '当前环境授权已收紧，任务不能继续');
}

export function assertEpoch(deps: ControlPlaneDeps, taskId: string, epoch: number): void {
  const task = deps.store.mustTask(taskId);
  if (deps.state.p1Active && task.parent_task_id) {
    const parent = deps.store.mustTask(task.parent_task_id);
    const activeLane = parent.state === 'failed' && parent.failure_json && isModelPause(JSON.parse(parent.failure_json).code)
      && ['understanding','running','verifying'].includes(task.state) && deps.store.database.get(
        'SELECT 1 FROM parallel_lanes WHERE root_id=? AND child_id=?', parent.id, task.id);
    if (parent.stopping || (!activeLane && !['understanding', 'running', 'verifying'].includes(parent.state))) {
      throw new RdError(ErrorCodes.fenced, '父任务已暂停或结束');
    }
    p1RunAuthority(deps.store.database, task.id, deps.store.openRun(task.id).id);
  }
  assertCurrentTaskAuthorization(deps, task);
  if (task.lease_epoch !== epoch || shared.killSwitch(deps) || deps.store.mustEmployee(task.employee_id).state !== 'ready' || deps.controllers.get(taskId)?.signal.aborted) throw new RdError(ErrorCodes.fenced, '租约已失效', { epoch: task.lease_epoch });
}
