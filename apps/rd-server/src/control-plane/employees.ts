import { researchEndpoints, researchRoles } from '../chat/research';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  readEmployeeTemplate, compileEmployeeConfiguration, loadEmployeeConfiguration, templateRoot, TEMPLATE_ROOTS,
  DEFAULT_TEMPLATE_ID, type CompiledEmployeeConfiguration,
} from '../agent-config';
import { sandboxAvailable } from '../runtime-sandbox';
import type { AgentCapability } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, templateSkills, skillLabel, canStartReplacementExecution, RdError, requestHash, transitionEmployee,
  type CreateEmployeeV2Body, type CreateEmployeeV3Body, type UpdateEmployeeSkillsBody,
} from '@starmeta-ai/contracts/rd';
import type { EmployeeRow, TaskRow } from '../store';
import { readOnlyProbe } from '../workspace';
import * as overview from './overview';
import * as shared from './shared';
import { inactivePrivateSkills } from './private-skill-sources';
import * as authority from './authority';
import type { ControlPlaneDeps } from './deps';
import { inspectAssignment, saveInspection } from './employee-projects';

async function setup(deps: ControlPlaneDeps, employee: EmployeeRow, templateVersion?: string) {
  const project = employee.project_id ? deps.store.getProject(employee.project_id) : undefined;
  const envOk = employee.environment_id === 'env_local' && (deps.runtime.id === 'fake' || sandboxAvailable());
  let message = '未绑定项目或执行环境不可用';
  let ready: boolean;
  let revisionId: string | null;
  // 失败步骤（PRD FR-3.4）：配置 → 工位 → 仓库/模型检查；失败可在原记录重试，不新增员工。
  let failedStep = 'configuration';
  try {
    let configuration: CompiledEmployeeConfiguration;
    const revision = employee.active_revision_id ? deps.store.revision(employee.active_revision_id) : undefined;
    const placeholder = revision?.template_version === 'v1' && !revision.bundle_path && !revision.files_sha256;
    if (employee.active_revision_id && !revision) throw new Error('configuration.missing');
    if (revision && !revision.bundle_path && !placeholder) throw new Error('configuration.missing');
    if (revision?.bundle_path && templateVersion === undefined) {
      revisionId = revision.id;
      configuration = await loadEmployeeConfiguration(revision.bundle_path);
      if (configuration.manifest.bundleHash !== revision.files_sha256 || configuration.manifest.employeeId !== employee.id ||
        configuration.manifest.revisionId !== revision.id || configuration.manifest.templateVersion !== revision.template_version ||
        revision.employee_id !== employee.id) throw new Error('configuration.binding_mismatch');
    } else {
      revisionId = deps.store.reserveRevision(employee.id);
      configuration = await compileEmployeeConfiguration({ employeeId: employee.id, revisionId, name: employee.name,
        scopeText: employee.scope_text, responsibility: employee.responsibility, skills: shared.parseEmployeeSkills(employee.skills_json),
        templateVersion, templateRoot: templateRoot(employee.template_id, templateVersion),
        outputRoot: join(deps.workspace.dataDir, 'employee-configs') });
      deps.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
    }
    deps.configurations.set(employee.id, configuration);
    if (employee.owner_user_id) {
      // Chat uses the employee profile alone. A failed checkout must only block work in that project.
      const projects = deps.store.activeEmployeeProjects(employee.id);
      const modelReady = deps.runtime.id !== 'dsh' || shared.modelRouteConfigured(deps);
      const results: Awaited<ReturnType<typeof inspectAssignment>>[] = [];
      for (const id of projects) {
        results.push(await inspectAssignment(deps, employee, id, projects, configuration));
      }
      return deps.store.atomic(() => {
        for (const result of results) saveInspection(deps.store, employee.id, result);
        const current = deps.store.mustEmployee(employee.id);
        const canWork = deps.store.readyEmployeeProjects(employee.id).length > 0;
        return deps.store.patchEmployee(employee.id, current.version, {
          project_id: deps.store.readyEmployeeProjects(employee.id)[0] ?? current.project_id,
          active_revision_id: configuration.manifest.revisionId,
          state: modelReady ? 'ready' : 'needs_setup',
          setup_json: JSON.stringify({ projectBound: projects.length > 0, environment: envOk, readOnlyProbe: canWork,
            failedStep: modelReady ? null : 'model', message: modelReady ? '岗位配置已就绪' : '模型路由未配置' }),
          caps_json: JSON.stringify(shared.caps(canWork, canWork)),
        });
      });
    }
    // 拉起工位（V3 步骤 3）：提供方不可用即失败，不回退到无工位执行。
    failedStep = 'workstation';
    await ensureWorkstation(deps, employee);
    failedStep = 'configuration';
    const probe = project && envOk ? readOnlyProbe(project.repo_path, project.base_branch) : { ok: false, message };
    ready = Boolean(project && envOk && probe.ok);
    message = probe.message;
    if (ready && deps.runtime.id === 'dsh') {
      if (!shared.modelRouteConfigured(deps)) { ready = false; message = '模型路由未配置'; }
      else {
        const baseSha = deps.workspace.resolveBaseline(project!.repo_path, project!.base_branch);
        const place = deps.workspace.readView({ repoPath: project!.repo_path, publicNumber: `setup-${employee.id}-${revisionId}`, baseSha });
        if (!deps.runtime.probe) throw new Error('setup.probe_unavailable');
        await deps.runtime.probe({ employeeId: employee.id, revisionId, bundlePath: configuration.bundlePath, bundleHash: configuration.manifest.bundleHash }, place.cwd);
        message = '岗位、技能、沙箱与只读启动检查通过；模型调用在任务中验证';
      }
    }
  } catch {
    ready = false;
    revisionId = employee.active_revision_id;
    deps.configurations.delete(employee.id);
    await shared.configuration(deps, employee).catch(() => null);
    message = failedStep === 'workstation' ? '工位拉起失败，可在原记录重试' : '员工配置编译或运行时检查失败，可重试';
  }
  const current = deps.store.mustEmployee(employee.id);
  return deps.store.patchEmployee(employee.id, current.version, { state: ready ? 'ready' : 'needs_setup', active_revision_id: revisionId,
    setup_json: JSON.stringify({ projectBound: Boolean(project), environment: envOk, readOnlyProbe: ready, failedStep: ready ? null : failedStep, message }),
    caps_json: JSON.stringify(shared.caps(ready, Boolean(project))) });
}

/** 幂等拉起工位并登记工位行；失败抛错由 setup 置为 needs_setup（不新增员工）。 */
async function ensureWorkstation(deps: ControlPlaneDeps, employee: EmployeeRow): Promise<void> {
  const spec = { name: employee.name, templateId: employee.template_id, projectIds: deps.store.employeeProjects(employee.id) };
  const ensured = await deps.workstationProvider().ensure(employee.id, spec);
  deps.store.v3.upsertWorkstation({ employeeId: employee.id, provider: deps.workstationProvider().id, remoteRef: ensured.remoteRef,
    state: ensured.state, spec, lastSeenAt: new Date().toISOString() });
}

/**
 * v2-lite 首包：空数据目录启动时预置唯一的“全栈研发”员工。
 * 已有员工时绝不新增或覆盖；紧急停用时不创建；固定 requestId 保证重复启动幂等。
 * 失败只写审计（不含内部细节）并保留待配置状态，不阻止服务启动。
 *
 * X3（F7）：员工表非空时不再直接返回。若预置员工停在 needs_setup（环境问题导致首次就绪检查失败），
 * 每次启动对它做一次与 retrySetup 相同的就绪检查，用户修好环境后重启即可恢复；
 * 其他员工一律不动，紧急停用开启时不重试，一次启动只重试一次、不循环。
 */
export async function ensurePresetEmployee(deps: ControlPlaneDeps): Promise<void> {
  const preset = deps.store.employeeByRequest(shared.PRESET_EMPLOYEE_REQUEST_ID);
  if (deps.store.listEmployees().length > 0) {
    if (preset?.state === 'needs_setup' && !shared.killSwitch(deps)) await retryPresetSetup(deps, preset);
    return;
  }
  try {
    if (shared.killSwitch(deps)) return;
    const projectIds = deps.store.listProjects().map((project) => project.id);
    if (projectIds.length === 0) return;
    await createEmployee(deps, {
      requestId: shared.PRESET_EMPLOYEE_REQUEST_ID,
      name: '全栈研发',
      responsibility: '负责全栈研发：编码实现与交付、代码评审、基于监控与日志的运行问题分析。',
      skills: ['code', 'review', 'observe'],
      projectIds,
    }, shared.PRESET_EMPLOYEE_REQUEST_ID);
  } catch {
    // Startup must survive a failed preset; the employee (if created) stays needs_setup.
    deps.store.audit('employee.preset_failed', '预置员工创建失败，员工停在待配置状态', {});
  }
}

/**
 * X3: one startup attempt to re-check the preset employee's readiness (same path as retrySetup).
 * Never throws to the caller and writes one audit without internal error detail on failure.
 */
async function retryPresetSetup(deps: ControlPlaneDeps, employee: EmployeeRow): Promise<void> {
  try {
    const settled = await attemptSetup(deps, employee);
    deps.store.audit(settled.state === 'ready' ? 'employee.preset_retry_ready' : 'employee.preset_retry_failed',
      settled.state === 'ready' ? '预置员工就绪检查通过，已自动恢复为就绪' : '预置员工就绪检查仍未通过，保持待配置',
      { employeeId: employee.id });
  } catch {
    // A thrown setup must not block startup; keep the employee retryable for the next restart.
    deps.store.audit('employee.preset_retry_failed', '预置员工就绪检查仍未通过，保持待配置', { employeeId: employee.id });
    try {
      const current = deps.store.getEmployee(employee.id);
      if (current?.state === 'creating') deps.store.patchEmployee(current.id, current.version, { state: 'needs_setup' });
    } catch { /* A concurrent change or write wins; boot() still repairs `creating` on the next start. */ }
  }
}

/** Shared by retrySetup and the X3 startup retry: needs_setup → creating → readiness check. */
async function attemptSetup(deps: ControlPlaneDeps, employee: EmployeeRow): Promise<EmployeeRow> {
  transitionEmployee(employee.state, 'retry');
  const creating = deps.store.patchEmployee(employee.id, employee.version, { state: 'creating' });
  return setup(deps, creating);
}

/**
 * 创建员工（PRD FR-3.1～3.4）。同时接受 v2 与 v3 请求体：v3 带 `skills`（能力范围）
 * 与 `responsibility`（职责细化），模板只作为上限；重复提交按 requestId 幂等，
 * 任一步失败都在原记录上重试，不会多出一名员工。
 */
export async function createEmployee(deps: ControlPlaneDeps, body: {
  requestId: string;
  name: string;
  templateId: string;
  scopeText?: string;
  templateVersion?: string;
  projectId: string;
  environmentId: string;
} | CreateEmployeeV2Body | CreateEmployeeV3Body, key: string | undefined, ownerUserId?: string, guard?: () => void) {
  return shared.idempotent(deps, key, { op: 'create_employee', ...body }, async () => {
    // v3 请求体带 `skills`；v2 请求体带 `projectIds`（v1 用 projectId）。
    const v3: CreateEmployeeV3Body | undefined = 'skills' in body ? body as CreateEmployeeV3Body : undefined;
    const v2: CreateEmployeeV2Body | undefined = !v3 && 'projectIds' in body ? body as CreateEmployeeV2Body : undefined;
    const projectId = (v2 ?? v3)?.projectIds[0] ?? ('projectId' in body ? body.projectId : null);
    const owner = ownerUserId ?? (v3 && !projectId && !deps.state.p1Active ? 'local' : undefined);
    if (!projectId && !owner) throw new RdError(ErrorCodes.validation, '需要员工所有者');
    const environmentId = 'environmentId' in body ? body.environmentId ?? 'env_local' : 'env_local';
    const templateId = ('templateId' in body ? body.templateId : undefined) ?? DEFAULT_TEMPLATE_ID;
    const templateVersion = 'templateVersion' in body ? body.templateVersion : undefined;
    if (v2) for (const id of v2.projectIds) deps.store.mustProject(id);
    if (v3) for (const id of v3.projectIds) deps.store.mustProject(id);
    if (researchRoles.includes(templateId) ? (!v3 || v3.skills.join() !== 'research' || !researchEndpoints().length) : v3?.skills.includes('research'))
      throw new RdError(ErrorCodes.validation, '调研岗位仅支持已配置代理的只读检索');
    if (!Object.hasOwn(TEMPLATE_ROOTS, templateId)) {
      throw new RdError(ErrorCodes.validation, '岗位模板不存在');
    }
    if (shared.killSwitch(deps)) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能创建员工');
    const previous = deps.store.employeeByRequest(body.requestId);
    if (previous) {
      if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
      await shared.configuration(deps, previous);
      return { status: 201, body: { employee: overview.employeeJson(deps, previous) } };
    }
    if (v3 && (templateId === 'test-engineer' || (templateId === 'review-engineer' && templateVersion))) {
      const { template } = await readEmployeeTemplate(templateRoot(templateId, templateVersion));
      if ((templateVersion && templateVersion !== template.templateVersion) || v3.skills.some(skill => !templateSkills(template).includes(skill)))
        throw new RdError(ErrorCodes.validation, '所选技能或修订超出岗位范围');
    }
    const created = deps.store.atomic(() => {
      guard?.();
      const employee = deps.store.insertEmployee({ name: body.name, templateId, scopeText: 'scopeText' in body ? body.scopeText ?? '' : '',
        projectId, ...(owner ? { ownerUserId: owner } : {}), environmentId, state: 'creating', setup: null,
        caps: shared.caps(false, false), requestId: body.requestId, requestHash: requestHash(body) });
      if (v2) deps.store.setEmployeeV2(employee.id, v2);
      if (v3) {
        deps.store.setEmployeeV2(employee.id, { projectIds: v3.projectIds, defaultRunner: 'auto' });
        if (owner) deps.store.database.run("UPDATE employee_projects SET status='needs_setup', message='等待检查' WHERE employee_id=?", employee.id);
        return deps.store.patchEmployee(employee.id, employee.version, { responsibility: v3.responsibility, skills_json: JSON.stringify(v3.skills) });
      }
      return employee;
    });
    const employee = await setup(deps, created, templateVersion);
    deps.store.audit('employee.create', `创建员工 ${employee.name}（${employeeStateText(employee.state)}）`, { employeeId: employee.id });
    return { status: 201, body: { employee: overview.employeeJson(deps, employee) } };
  });
}

export async function retrySetup(deps: ControlPlaneDeps, id: string, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'retry_setup', id }, async () => {
    const current = deps.store.mustEmployee(id);
    const employee = await attemptSetup(deps, current);
    return { status: 200, body: { employee: overview.employeeJson(deps, employee) } };
  });
}

export async function setEmployeeState(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }, key: string | undefined) {
  return shared.idempotent(deps, key, { op: 'employee_state', id, ...body }, async () => {
    const current = deps.store.mustEmployee(id);
    if (current.version !== body.expectedVersion) {
      throw new RdError(ErrorCodes.version_conflict, '员工已被更新，请刷新后重试', { currentVersion: current.version });
    }
    // v3：offline 是工位失联状态，恢复在线走 go_online，其余迁移沿用 pause/disable/resume。
    const event = body.state === 'paused' ? 'pause' : body.state === 'disabled' ? 'disable' : current.state === 'offline' ? 'go_online' : 'resume';
    const state = transitionEmployee(current.state, event);
    const employee = deps.store.patchEmployee(id, current.version, { state });
    if (state !== 'ready') {
      const tasks = activeSessionsOf(deps, id);
      for (const id of new Set(tasks.map((task) => task.root_task_id ?? task.id))) authority.fenceTreeRoot(deps, id);
      for (const task of tasks) {
        const fresh = deps.store.mustTask(task.id);
        if (!['stopped', 'failed', 'done', 'cancelled'].includes(fresh.state)) await deps.lifecycle.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `employee-${randomUUID()}`);
      }
    }
    deps.store.audit('employee.state', `员工状态改为${employeeStateText(state)}`, { employeeId: id });
    return { status: 200, body: { employee: overview.employeeJson(deps, employee) } };
  });
}

export async function updateEmployee(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number; name?: string; scopeText?: string; templateVersion?: string }, key?: string) {
  return shared.idempotent(deps, key, { id, ...body }, async () => {
    const current = deps.store.mustEmployee(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
    const revisionId = deps.store.reserveRevision(id);
    let configuration: CompiledEmployeeConfiguration;
    try {
      const active = current.active_revision_id ? deps.store.revision(current.active_revision_id) : undefined;
      const placeholder = active?.template_version === 'v1' && !active.bundle_path && !active.files_sha256;
      if (current.active_revision_id && !active) throw new Error('configuration.missing');
      if (active && !active.bundle_path && !placeholder) throw new Error('configuration.missing');
      const previous = active?.bundle_path && (body.templateVersion === undefined || body.templateVersion === active.template_version) ? active : undefined;
      let omitPrivateSkills: ReadonlySet<string> | undefined;
      if (previous?.bundle_path) {
        const frozen = await loadEmployeeConfiguration(previous.bundle_path);
        if (frozen.manifest.bundleHash !== previous.files_sha256 || frozen.manifest.employeeId !== id ||
          frozen.manifest.revisionId !== previous.id || frozen.manifest.templateVersion !== previous.template_version ||
          previous.employee_id !== id) throw new Error('configuration.binding_mismatch');
        omitPrivateSkills = inactivePrivateSkills(deps.store, frozen);
      }
      configuration = await compileEmployeeConfiguration({ employeeId: id, revisionId, name: body.name ?? current.name, scopeText: body.scopeText ?? current.scope_text,
        responsibility: current.responsibility, skills: shared.parseEmployeeSkills(current.skills_json),
        templateVersion: body.templateVersion, baseBundlePath: previous?.bundle_path ?? undefined, omitPrivateSkills,
        outputRoot: join(deps.workspace.dataDir, 'employee-configs') });
    } catch { throw new RdError(ErrorCodes.validation, '配置升级失败，当前生效版本保持不变'); }
    if (deps.store.mustEmployee(id).version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
    deps.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
    const employee = deps.store.patchEmployee(id, body.expectedVersion, { name: body.name ?? current.name, scope_text: body.scopeText ?? current.scope_text, active_revision_id: revisionId });
    deps.configurations.set(id, configuration);
    return { status: 200, body: { employee: overview.employeeJson(deps, employee) } };
  });
}

/**
 * 修改能力范围（PRD FR-3.8、FR-3.10）：生成新的配置版本，只影响之后的新工作项。
 * 收紧立即生效——失去所需能力的在途工作项在下一个检查点被围栏停止（复用撤权/停用路径）；
 * 放宽不改变在途工作项，只对新工作项生效。
 */
export async function updateEmployeeSkills(deps: ControlPlaneDeps, id: string, body: UpdateEmployeeSkillsBody, key?: string, guard?: () => void) {
  if (researchRoles.includes(deps.store.mustEmployee(id).template_id) || body.skills.includes('research'))
    throw new RdError(ErrorCodes.validation, '调研能力不能与其他岗位混用');
  return shared.idempotent(deps, key, { op: 'employee_skills', id, ...body }, async () => {
    const current = deps.store.mustEmployee(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
    const revisionId = deps.store.reserveRevision(id);
    let configuration: CompiledEmployeeConfiguration;
    try {
      const active = current.active_revision_id ? deps.store.revision(current.active_revision_id) : undefined;
      const placeholder = active?.template_version === 'v1' && !active.bundle_path && !active.files_sha256;
      if (current.active_revision_id && !active) throw new Error('configuration.missing');
      if (active && !active.bundle_path && !placeholder) throw new Error('configuration.missing');
      const frozen = active?.bundle_path ? await loadEmployeeConfiguration(active.bundle_path) : undefined;
      if (frozen && (frozen.manifest.bundleHash !== active!.files_sha256 || frozen.manifest.employeeId !== id ||
        frozen.manifest.revisionId !== active!.id || frozen.manifest.templateVersion !== active!.template_version ||
        active!.employee_id !== id)) throw new Error('configuration.binding_mismatch');
      configuration = await compileEmployeeConfiguration({ employeeId: id, revisionId,
        name: frozen?.employee.name ?? current.name,
        scopeText: frozen?.employee.scopeText ?? current.scope_text,
        responsibility: frozen?.employee.responsibility ?? current.responsibility,
        skills: body.skills, baseBundlePath: frozen?.bundlePath,
        omitPrivateSkills: frozen ? inactivePrivateSkills(deps.store, frozen) : undefined,
        outputRoot: join(deps.workspace.dataDir, 'employee-configs') });
    } catch { throw new RdError(ErrorCodes.validation, '配置升级失败，当前生效版本保持不变'); }
    guard?.();
    if (deps.store.mustEmployee(id).version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
    deps.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
    const employee = deps.store.patchEmployee(id, body.expectedVersion, { skills_json: JSON.stringify(body.skills), active_revision_id: revisionId });
    deps.configurations.set(id, configuration);
    await revokeSessionsLosingCapability(deps, id, configuration.template.capabilityCeiling);
    deps.store.audit('employee.skills', `员工能力范围更新为 ${skillLabel(body.skills)}`, { employeeId: id });
    return { status: 200, body: { employee: overview.employeeJson(deps, employee) } };
  });
}

/** 该员工进行中的工作项；停用/撤权/收紧能力共用同一筛选。 */
function activeSessionsOf(deps: ControlPlaneDeps, employeeId: string): TaskRow[] {
  return deps.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting'])
    .filter((item) => item.employee_id === employeeId && (item.autonomy_policy === 'v2_publish'
      ? item.state !== 'waiting' || Boolean(item.parent_task_id) || deps.store.children(item.id).length > 0 ||
        deps.store.executions.forSession(item.id).some((handle) => !canStartReplacementExecution(handle.state))
      : ['understanding', 'running', 'verifying'].includes(item.state)))
    .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
}

function retainsTaskCapabilities(task: TaskRow, ceiling: readonly AgentCapability[]): boolean {
  // A read-only onboarding report never consults project monitoring systems.
  if (task.work_kind === 'analysis' && task.analysis_mode === 'code_only')
    return ceiling.includes('read_code') && ceiling.includes('submit_report');
  if (task.work_kind === 'code' && task.task_kind === 'review') return ceiling.includes('submit_report');
  return ceiling.includes(shared.WORK_KIND_CAPABILITY[task.work_kind]);
}

/** 收紧能力范围：围栏并停止失去所需能力的在途工作项；放宽不触碰在途。 */
async function revokeSessionsLosingCapability(deps: ControlPlaneDeps, employeeId: string, ceiling: readonly AgentCapability[]): Promise<void> {
  const losing = activeSessionsOf(deps, employeeId).filter((task) => !retainsTaskCapabilities(task, ceiling));
  for (const rootId of new Set(losing.map((task) => task.root_task_id ?? task.id))) authority.fenceTreeRoot(deps, rootId);
  for (const task of losing) {
    const fresh = deps.store.mustTask(task.id);
    if (!['stopped', 'failed', 'done', 'cancelled'].includes(fresh.state)) {
      await deps.lifecycle.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `employee-capability-${randomUUID()}`);
    }
  }
}

const employeeStateWords: Record<string, string> = {
  creating: '创建中', needs_setup: '未就绪', ready: '在线', paused: '已暂停', offline: '离线', stopped: '已停止', disabled: '已停用',
};
function employeeStateText(state: string): string {
  return employeeStateWords[state] ?? '状态未知';
}
