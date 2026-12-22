import type { TaskCardRules, ParallelRules } from '@starmeta-ai/contracts/rd';
import { recordP1Audit } from '../p1/project-access';
import type { CallerContext, AgentCapability } from '@starmeta-ai/contracts/rd';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ErrorCodes, EnvironmentDefinition, KnowledgeBinding, RdError, requestHash, type ProjectCommand,
  type UpdateProjectCloudBody, type UpdateProjectKnowledgeBody, type UpdateProjectRetrospectiveBody,
} from '@starmeta-ai/contracts/rd';
import { contentHash } from '../runtime-files';
import { allowedKnowledgeBase } from '../knowledge/bindings';
import { configuredKnowledgeBindings } from '../p1/runtime-integrations';
import type { ProjectKnowledgeAccess } from '@starmeta-ai/contracts/rd';
import * as sandboxes from './sandboxes';
import * as overview from './overview';
import * as shared from './shared';
import * as authority from './authority';
import type { ControlPlaneDeps } from './deps';

export function registerProject(deps: ControlPlaneDeps, id: string, body: {
  requestId: string;
  name: string;
  repoPath: string;
  displayHttpUrl?: string;
  baseBranch?: string;
  commands?: ProjectCommand[];
  protectedPaths?: string[];
  conventionsRef?: string;
  conventionsText?: string;
  codeHostKind?: 'fake' | 'gitlab' | 'github';
  remoteProjectRef?: string;
}, reuseExisting = false) {
  const resolvedPath = resolve(body.repoPath.trim());
  if (!existsSync(resolvedPath)) throw new RdError(ErrorCodes.validation, '仓库本地路径不存在');
  const baseBranch = (body.baseBranch ?? 'main').trim();
  try {
    deps.workspace.resolveBaseline(resolvedPath, baseBranch);
  } catch {
    throw new RdError(ErrorCodes.validation, '无法在该路径解析有效的 Git 基线分支');
  }
  const existing = deps.store.getProject(id);
  if (existing) {
    if (!reuseExisting) throw new RdError(ErrorCodes.conflict, '项目已存在');
    return { project: overview.projectViewOf(existing), inserted: false };
  }
  const commands = body.commands ?? [{ id: 'test-1', kind: 'test' as const, command: 'node --version', cwd: '.', required: false, timeoutMs: 30000, resultFormat: 'exit_code' as const }];
  deps.store.insertProject({
    id,
    name: body.name.trim(),
    displayHttpUrl: body.displayHttpUrl?.trim() || resolvedPath,
    baseBranch,
    repoPath: resolvedPath,
    testCommands: commands.map((c) => c.command),
    protectedPaths: body.protectedPaths ?? ['.git/**'],
    conventionsRef: body.conventionsRef ?? 'README.md',
    gitlabId: body.remoteProjectRef ?? null,
    commands,
    settings: {
      ...(body.conventionsText ? { conventionsText: body.conventionsText } : {}),
      ...(body.codeHostKind ? { codeHostKind: body.codeHostKind } : {}),
      ...(body.remoteProjectRef ? { remoteProjectRef: body.remoteProjectRef } : {}),
    },
  });
  return { project: overview.projectViewOf(deps.store.mustProject(id)), inserted: true };
}

export async function createProject(deps: ControlPlaneDeps, body: Parameters<typeof registerProject>[2], key?: string) {
  return shared.idempotent(deps, key ?? body.requestId, { op: 'project.create', ...body }, async () => {
    const id = `prj_${contentHash(`${body.requestId}:${resolve(body.repoPath.trim())}`).slice(-10)}`;
    const { project, inserted } = registerProject(deps, id, body, true);
    if (inserted) recordLocalProject(deps, id, body.name);
    return { status: 201, body: { project, projects: overview.listProjects(deps).projects } };
  });
}

export function recordLocalProject(deps: ControlPlaneDeps, id: string, name: string): void {
  for (const emp of deps.store.listEmployees()) {
    if (emp.request_id === shared.PRESET_EMPLOYEE_REQUEST_ID && deps.store.employeeProjects(emp.id).length < 10 &&
      !deps.store.database.get("SELECT 1 FROM employee_skill_decisions WHERE employee_id=? AND action='adopt'", emp.id))
      deps.store.bindEmployeeProject(emp.id, id);
  }
  deps.store.audit('project.created', `接入项目 ${name.trim()}`, {});
}

export function projectKnowledgeAccess(deps: ControlPlaneDeps, id: string): ProjectKnowledgeAccess {
  const knowledgeBaseId = allowedKnowledgeBase(id, configuredKnowledgeBindings(deps.store));
  const previous = shared.projectKnowledge(deps.store.mustProject(id).settings_json);
  return { knowledgeBaseId, configured: deps.knowledge.configured, revoked: !!previous && previous.knowledgeBaseId !== knowledgeBaseId };
}

export async function updateProjectKnowledge(deps: ControlPlaneDeps, id: string, body: UpdateProjectKnowledgeBody, key?: string, caller?: CallerContext) {
  if (deps.state.p1Active && !caller) throw new RdError(ErrorCodes.forbidden, '需要项目负责人');
  if (caller && body.knowledgeBaseId !== null) {
    if (body.knowledgeBaseId !== allowedKnowledgeBase(id, configuredKnowledgeBindings(deps.store))) throw new RdError(ErrorCodes.forbidden, '项目未获准接入该知识库');
    if (body.enabled && !deps.knowledge.configured) throw new RdError(ErrorCodes.conflict, '知识库服务尚未配置');
    if (body.enabled && !body.acknowledgeExternalContent) throw new RdError(ErrorCodes.unauthorized_action, '启用知识库前需要确认内容会发送到外部服务');
  }
  const operationKey = caller && key ? 'p1.knowledge.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
  return shared.idempotent(deps, operationKey, { op: 'project.knowledge', id, ...body }, async () => {
    const current = deps.store.mustProject(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化');
    const settings = JSON.parse(current.settings_json) as Record<string, unknown>;
    if (body.knowledgeBaseId === null) {
      delete settings.knowledge;
    } else {
      const existing = shared.projectKnowledge(current.settings_json);
      const destinationChanged = existing?.knowledgeBaseId !== body.knowledgeBaseId;
      const acknowledged = body.acknowledgeExternalContent === true || (!destinationChanged && existing?.externalContentAcknowledged === true);
      if (body.enabled && !acknowledged) throw new RdError(ErrorCodes.unauthorized_action, '启用知识库前需要确认内容会发送到外部服务');
      settings.knowledge = KnowledgeBinding.parse({
        provider: 'agentkit', knowledgeBaseId: body.knowledgeBaseId, enabled: body.enabled,
        externalContentAcknowledged: acknowledged,
      });
    }
    const summary = body.knowledgeBaseId ? (body.enabled ? '确认外发检索内容并启用知识库' : '停用知识库') : '解除知识库绑定';
    deps.store.atomic(() => {
      const updated = deps.store.updateProject(id, body.expectedVersion, { settings });
      if (caller) recordP1Audit(deps.store.database, caller, { projectId: id, action: 'project.knowledge', targetType: 'project',
        targetId: id, version: updated.version, summary }, new Date().toISOString());
      else deps.store.audit('project.knowledge', summary, {});
    });
    return { status: 200, body: { project: overview.listProjects(deps, [id]).projects[0] } };
  });
}

export async function updateProjectCloud(deps: ControlPlaneDeps, id: string, body: UpdateProjectCloudBody, key?: string, caller?: CallerContext) {
  const operationKey = caller && key ? 'p1.cloud.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
  return shared.idempotent(deps, operationKey, { op: 'project.cloud', id, ...body }, async () => {
    const current = deps.store.mustProject(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化');
    const settings = JSON.parse(current.settings_json) as Record<string, unknown>;
    if (body.allowed && settings.cloudAllowed !== true && body.acknowledgeUpload !== true) {
      throw new RdError(ErrorCodes.unauthorized_action, '首次上传需要确认');
    }
    const updated = deps.store.atomic(() => {
      const project = deps.store.updateProject(id, body.expectedVersion, { settings: { ...settings, cloudAllowed: body.allowed,
        cloudFirstApproved: body.allowed ? true : settings.cloudFirstApproved === true } });
      if (caller) recordP1Audit(deps.store.database, caller, { projectId: id, action: 'project.cloud', targetType: 'project',
        targetId: id, version: project.version, summary: body.allowed ? '确认项目云端检出' : '撤销项目云端检出' }, new Date().toISOString());
      return project;
    });
    if (body.allowed && body.acknowledgeUpload) deps.store.audit('project.cloud_upload_ack', '确认上传项目代码到运行器', {});
    if (!body.allowed) {
      const active = deps.store.tasksIn(['understanding', 'running', 'verifying'])
        .filter((task) => task.project_id === id && task.selected_runner === 'cloud')
        .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
      const roots = [...new Set(active.map((task) => task.root_task_id ?? task.id))];
      for (const root of roots) authority.fenceTreeRoot(deps, root);
      for (const root of roots) {
        const fresh = deps.store.mustTask(root);
        if (['understanding', 'running', 'verifying'].includes(fresh.state)) {
          await deps.lifecycle.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `cloud-off-${randomUUID()}`);
        }
      }
    }
    deps.store.audit('project.cloud', body.allowed ? '允许云端运行' : '项目改为仅本地', {});
    return { status: 200, body: { project: overview.listProjects(deps).projects.find((item) => item.id === updated.id) } };
  });
}

/**
 * 交付后复盘开关（F4）。企业模式下由项目负责人开启；关闭时保留 enabledAt，
 * 再从关到开时刷新为当下，因此关闭期间的决定不会被补做。
 */
export async function updateProjectRetrospective(deps: ControlPlaneDeps, id: string, body: UpdateProjectRetrospectiveBody, key?: string, caller?: CallerContext) {
  const operationKey = caller && key ? 'p1.retrospective.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
  return shared.idempotent(deps, operationKey, { op: 'project.retrospective', id, ...body }, async () => {
    const current = deps.store.mustProject(id);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化');
    const settings = JSON.parse(current.settings_json) as Record<string, unknown>;
    const previous = settings.retrospective as { enabled?: boolean; enabledAt?: string | null } | undefined;
    const at = new Date().toISOString();
    const retrospective = {
      enabled: body.enabled,
      // 从关到开刷新 enabledAt；关闭时保留原值，避免重开后补做旧决定。
      enabledAt: body.enabled && previous?.enabled !== true ? at : (previous?.enabledAt ?? null),
    };
    const updated = deps.store.atomic(() => {
      const project = deps.store.updateProject(id, body.expectedVersion, { settings: { ...settings, retrospective } });
      if (caller) recordP1Audit(deps.store.database, caller, { projectId: id, action: 'project.retrospective', targetType: 'project',
        targetId: id, version: project.version, summary: body.enabled ? '开启交付后复盘' : '关闭交付后复盘' }, at);
      return project;
    });
    deps.store.audit('project.retrospective', body.enabled ? '开启交付后复盘' : '关闭交付后复盘', {});
    return { status: 200, body: { project: overview.listProjects(deps).projects.find((item) => item.id === updated.id) } };
  });
}

export async function updateEnvironment(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number; dependencyPolicy?: 'none' | 'approved_commands'; capabilities?: AgentCapability[]; protectedPaths?: string[] }, key?: string) {
  return shared.idempotent(deps, key, { id, ...body }, async () => {
    if (id !== 'env_local') throw new RdError(ErrorCodes.not_found, '环境不存在');
    const current = shared.environment(deps);
    if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '环境配置已更新，请刷新');
    const next = EnvironmentDefinition.parse({ ...current, version: current.version + 1,
      dependencyPolicy: body.dependencyPolicy ?? current.dependencyPolicy, capabilities: body.capabilities ?? current.capabilities,
      protectedPaths: [...new Set(['.git/**', ...(body.protectedPaths ?? current.protectedPaths)])] });
    deps.store.setSetting('environment_local', next);
    const reduced = current.capabilities.some((capability) => !next.capabilities.includes(capability)) || (current.dependencyPolicy === 'approved_commands' && next.dependencyPolicy === 'none') || next.protectedPaths.some((path) => !current.protectedPaths.includes(path));
    if (reduced) {
      const active = deps.store.tasksIn(['understanding', 'running', 'verifying'])
        .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
      for (const task of active) {
        deps.store.bumpEpoch(task.id);
        deps.store.stopAttempts(task.id, 'environment_authorization_reduced');
        deps.store.releaseSlot(task.id);
        const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
        if (run) deps.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'environment_authorization_reduced' });
        deps.store.systemPatch(task.id, { state: 'stopped', wait_reason: null, stopping: 1 });
      }
      for (const task of active) await deps.lifecycle.interrupt(task.id);
      for (const task of active) sandboxes.releaseConfirmedTreeLock(deps, deps.store.mustTask(task.id));
    }
    return { status: 200, body: overview.listEnvironments(deps) };
  });
}

export async function updateProject(deps: ControlPlaneDeps, id: string, body: {
  taskCard?: TaskCardRules;
  parallel?: ParallelRules;
  expectedVersion: number;
  name?: string;
  baseBranch?: string;
  commands?: ProjectCommand[];
  protectedPaths?: string[];
  egress?: string[];
  conventionsText?: string;
  codeHostKind?: 'fake' | 'gitlab' | 'github';
  remoteProjectRef?: string | null;
}, key?: string, caller?: CallerContext) {
  const operationKey = caller && key ? 'p1.project.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
  return shared.idempotent(deps, operationKey, { id, ...body }, async () => {
    const current = deps.store.mustProject(id);
    if (body.baseBranch) deps.workspace.resolveBaseline(current.repo_path, body.baseBranch);
    const settings = JSON.parse(current.settings_json || '{}') as Record<string, unknown>;
    const nextSettings = {
      ...settings,
      ...(body.taskCard ? { taskCard: body.taskCard } : {}),
      ...(body.parallel ? { parallel: body.parallel } : {}),
      ...(body.egress !== undefined ? { egress: body.egress } : {}),
      ...(body.conventionsText !== undefined ? { conventionsText: body.conventionsText } : {}),
      ...(body.codeHostKind !== undefined ? { codeHostKind: body.codeHostKind } : {}),
      ...(body.remoteProjectRef !== undefined ? { remoteProjectRef: body.remoteProjectRef } : {}),
    };
    deps.store.atomic(() => {
      const updated = deps.store.updateProject(id, body.expectedVersion, {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.baseBranch !== undefined ? { baseBranch: body.baseBranch } : {}),
        ...(body.commands !== undefined ? { commands: body.commands } : {}),
        ...(body.protectedPaths !== undefined ? { protectedPaths: body.protectedPaths } : {}),
        settings: nextSettings,
      });
      if (caller) recordP1Audit(deps.store.database, caller, { projectId: id, action: 'project.config', targetType: 'project',
        targetId: id, version: updated.version, summary: '更新项目配置' }, new Date().toISOString());
    });
    return { status: 200, body: overview.listProjects(deps, caller ? [id] : undefined) };
  });
}
