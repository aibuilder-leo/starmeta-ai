import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../git';
import {
  ErrorCodes, RdError, sameOrigin, ProjectSystem, type SystemKind, type SystemLoginState,
} from '@starmeta-ai/contracts/rd';
import type { TaskRow } from '../store';
import { BrowserProviderError } from '../providers/browser';
import { ObservationFailure, type ObserveRuntime } from '../observations';
import type { ProjectSystemRow } from '../v3-store';
import * as shared from './shared';
import type { ControlPlaneDeps } from './deps';

function projectSystemView(system: ProjectSystemRow) {
  return {
    id: system.id, projectId: system.project_id, kind: system.kind, name: system.name, url: system.url,
    environment: system.environment, accountLabel: system.account_label, howTo: system.how_to,
    readOnlyConfirmed: Boolean(system.read_only_confirmed), version: system.version,
    createdAt: system.created_at, updatedAt: system.updated_at,
  };
}

/** 契约校验（https、monitor / log 必须只读确认）+ 同项目名称唯一。 */
function projectSystemInput(deps: ControlPlaneDeps, projectId: string, input: {
  kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
}, selfId?: string): ProjectSystem {
  const result = ProjectSystem.safeParse({ id: selfId ?? 'pending', ...input });
  if (!result.success) {
    throw new RdError(ErrorCodes.validation, '系统登记字段不正确', {
      issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    });
  }
  const parsed = result.data;
  const duplicate = deps.store.v3.systemsForProject(projectId).find((system) => system.name === parsed.name && system.id !== (selfId ?? ''));
  if (duplicate) throw new RdError(ErrorCodes.conflict, '同一项目内系统名称不能重复', { systemId: duplicate.id });
  return parsed;
}

function mustProjectSystem(deps: ControlPlaneDeps, projectId: string, systemId: string): ProjectSystemRow {
  const system = deps.store.v3.mustSystem(systemId);
  if (system.project_id !== projectId) throw new RdError(ErrorCodes.not_found, '系统登记不存在');
  return system;
}

/** 提供方只需要登记字段；数据库行不进入提供方接口。 */
function clientSystem(row: ProjectSystemRow): ProjectSystem {
  return {
    id: row.id, kind: row.kind, name: row.name, url: row.url, environment: row.environment,
    accountLabel: row.account_label, howTo: row.how_to, readOnlyConfirmed: Boolean(row.read_only_confirmed),
  };
}

export function listProjectSystems(deps: ControlPlaneDeps, projectId: string) {
  deps.store.mustProject(projectId);
  return { systems: deps.store.v3.systemsForProject(projectId).map((system) => projectSystemView(system)) };
}

export async function createProjectSystem(deps: ControlPlaneDeps, projectId: string, body: {
  kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
}, key?: string) {
  return shared.idempotent(deps, key, { op: 'create_project_system', projectId, ...body }, async () => {
    deps.store.mustProject(projectId);
    const parsed = projectSystemInput(deps, projectId, body);
    const row = deps.store.v3.insertSystem({ projectId, kind: parsed.kind, name: parsed.name, url: parsed.url,
      environment: parsed.environment, accountLabel: parsed.accountLabel, howTo: parsed.howTo, readOnlyConfirmed: parsed.readOnlyConfirmed });
    deps.store.audit('project.system.create', `登记系统 ${parsed.name}`, {});
    return { status: 201, body: projectSystemView(row) };
  });
}

export async function updateProjectSystem(deps: ControlPlaneDeps, projectId: string, systemId: string, body: { expectedVersion: number } & Partial<{
  kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
}>, key?: string) {
  return shared.idempotent(deps, key, { op: 'update_project_system', projectId, systemId, ...body }, async () => {
    const current = mustProjectSystem(deps, projectId, systemId);
    // 合并后再整体校验：只读确认不能通过只改 kind 绕过。
    const merged = projectSystemInput(deps, projectId, {
      kind: body.kind ?? current.kind, name: body.name ?? current.name, url: body.url ?? current.url,
      environment: body.environment ?? current.environment, accountLabel: body.accountLabel ?? current.account_label,
      howTo: body.howTo ?? current.how_to, readOnlyConfirmed: body.readOnlyConfirmed ?? Boolean(current.read_only_confirmed),
    }, systemId);
    const row = deps.store.v3.updateSystem(systemId, body.expectedVersion, { kind: merged.kind, name: merged.name, url: merged.url,
      environment: merged.environment, accountLabel: merged.accountLabel, howTo: merged.howTo, readOnlyConfirmed: merged.readOnlyConfirmed });
    deps.store.audit('project.system.update', `修改系统登记 ${merged.name}`, {});
    return { status: 200, body: projectSystemView(row) };
  });
}

export async function deleteProjectSystem(deps: ControlPlaneDeps, projectId: string, systemId: string, body: { expectedVersion: number }, key?: string) {
  return shared.idempotent(deps, key, { op: 'delete_project_system', projectId, systemId, ...body }, async () => {
    const current = mustProjectSystem(deps, projectId, systemId);
    deps.store.v3.deleteSystem(systemId, body.expectedVersion);
    deps.store.audit('project.system.delete', `删除系统登记 ${current.name}`, {});
    return { status: 200, body: { ok: true, systemId } };
  });
}

function activeLogin(deps: ControlPlaneDeps, projectId: string, employeeId: string, version?: number) {
  const current = deps.store.getEmployee(employeeId);
  return current?.state === 'ready' && (version === undefined || version === current.version) &&
    deps.store.readyEmployeeProjects(employeeId).includes(projectId);
}

/** 一次性登录会话地址：只给人打开，不进入模型输入，也不保存任何凭证。 */
export async function systemLoginSession(deps: ControlPlaneDeps, projectId: string, systemId: string) {
  const system = mustProjectSystem(deps, projectId, systemId);
  const employee = deps.store.listEmployees([projectId]).find(item => activeLogin(deps, projectId, item.id));
  if (!employee) throw new RdError(ErrorCodes.not_ready, '项目没有绑定员工，不能创建登录会话');
  const session = await deps.browserProvider.loginSession(employee.id, clientSystem(system));
  if (!activeLogin(deps, projectId, employee.id, employee.version)) throw new RdError(ErrorCodes.forbidden, '员工的项目授权已变更');
  deps.store.audit('project.system.login_session', `打开系统登录会话 ${system.name}`, { employeeId: employee.id });
  return { systemId, url: session.url, expiresAt: session.expiresAt, simulated: deps.browserProvider.id === 'fake' };
}

/** 登录状态：每次读取都更新 `system_logins`，不可用时返回明确状态而不是缓存。 */
export async function systemLoginState(deps: ControlPlaneDeps, projectId: string, systemId: string, employeeId: string) {
  const system = mustProjectSystem(deps, projectId, systemId);
  const employee = deps.store.mustEmployee(employeeId);
  if (!activeLogin(deps, projectId, employeeId)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目或未就绪');
  const state = await deps.browserProvider.loginState(employeeId, clientSystem(system));
  if (!activeLogin(deps, projectId, employeeId, employee.version)) throw new RdError(ErrorCodes.forbidden, '员工的项目授权已变更');
  const row = deps.store.v3.setSystemLogin({ systemId, employeeId, state });
  return { systemId, employeeId, state: row.state, checkedAt: row.checked_at };
}

/** 每 10 分钟一次登录状态巡检（技术方案 9.2）；调度器按节拍调用。 */
export async function patrolSystemLogins(deps: ControlPlaneDeps, now = new Date()): Promise<void> {
  if (deps.state.lastLoginPatrolAt && now.getTime() - deps.state.lastLoginPatrolAt.getTime() < 10 * 60_000) return;
  deps.state.lastLoginPatrolAt = now;
  for (const project of deps.store.listProjects()) {
    const employees = deps.store.listEmployees([project.id]);
    for (const system of deps.store.v3.systemsForProject(project.id)) {
      for (const employee of employees) {
        if (!activeLogin(deps, project.id, employee.id, employee.version)) continue;
        let state: SystemLoginState;
        try { state = await deps.browserProvider.loginState(employee.id, clientSystem(system)); }
        catch { state = 'unreachable'; }
        if (!activeLogin(deps, project.id, employee.id, employee.version)) continue;
        deps.store.v3.setSystemLogin({ systemId: system.id, employeeId: employee.id, state, checkedAt: now.toISOString() });
      }
    }
  }
}

/**
 * 页面观察工具的运行期句柄：每次 `open` / `act` 后检查同源；跳出即关闭页面并记
 * 失败观察。模型只能引用平台留存的观察 id，不能自造。
 */
export function observeRuntime(deps: ControlPlaneDeps, task: TaskRow): ObserveRuntime {
  const employeeId = task.employee_id;
  const projectId = task.project_id;
  let refs = deps.recentChangeRefs.get(task.id);
  if (!refs) { refs = new Set<string>(); deps.recentChangeRefs.set(task.id, refs); }
  const changes = refs;
  const pages = new Map<string, ProjectSystemRow>();
  const systemOfPage = (pageId: string): ProjectSystemRow => {
    if (!activeLogin(deps, projectId, employeeId)) throw new RdError(ErrorCodes.forbidden, '员工的项目授权已变更');
    const system = pages.get(pageId);
    if (!system) throw new RdError(ErrorCodes.not_found, '页面不存在或已关闭');
    return system;
  };
  /** 读取失败也留一条失败观察（文字为空），并返回固定错误；调用方不得把失败当成功。 */
  const failObservation = (system: ProjectSystemRow, url: string, reason: string): RdError => {
    deps.observations.recordFailure({ taskId: task.id, systemId: system.id, url, reason });
    const summary = reason === 'cross_origin'
      ? '页面跳出已登记系统的同源范围，已关闭并记录失败观察'
      : `系统页面读取失败（${reason}），已记录失败观察`;
    deps.store.event({ taskId: task.id, runId: null, type: 'observe.failed', payload: { summary, systemId: system.id } });
    return new ObservationFailure(summary);
  };
  const assertObservedOrigin = async (system: ProjectSystemRow, pageId: string, url: string, login?: SystemLoginState): Promise<void> => {
    if (!activeLogin(deps, projectId, employeeId)) {
      await deps.browserProvider.close(pageId).catch(() => undefined);
      pages.delete(pageId);
      throw new RdError(ErrorCodes.forbidden, '员工的项目授权已变更');
    }
    const same = sameOrigin(system.url, url);
    const loginOk = login === undefined || login === 'ok';
    if (same && loginOk) {
      deps.store.v3.setSystemLogin({ systemId: system.id, employeeId, state: 'ok' });
      return;
    }
    await deps.browserProvider.close(pageId).catch(() => undefined);
    pages.delete(pageId);
    throw failObservation(system, url, same ? `login_${login}` : 'cross_origin');
  };
  const providerReason = (error: unknown): string => error instanceof BrowserProviderError ? error.code : 'provider_failed';
  return {
    systems: async () => deps.store.v3.systemsForProject(projectId)
      .map((system) => ({ id: system.id, kind: system.kind, name: system.name, environment: system.environment })),
    open: async ({ systemId, pathAndQuery }) => {
      if (!activeLogin(deps, projectId, employeeId)) throw new RdError(ErrorCodes.forbidden, '员工的项目授权已变更');
      const system = mustProjectSystem(deps, projectId, systemId);
      let page;
      try { page = await deps.browserProvider.open(employeeId, clientSystem(system), pathAndQuery ?? '/'); }
      catch (error) { throw failObservation(system, system.url, providerReason(error)); }
      await assertObservedOrigin(system, page.pageId, page.url, page.login);
      pages.set(page.pageId, system);
      return page;
    },
    act: async ({ pageId, action }) => {
      const system = systemOfPage(pageId);
      let result;
      try { result = await deps.browserProvider.act(pageId, action); }
      catch (error) {
        await deps.browserProvider.close(pageId).catch(() => undefined);
        pages.delete(pageId);
        throw failObservation(system, system.url, providerReason(error));
      }
      await assertObservedOrigin(system, pageId, result.url);
      pages.set(pageId, system);
      return result;
    },
    capture: async ({ pageId }) => {
      const system = systemOfPage(pageId);
      let captured;
      try { captured = await deps.browserProvider.capture(pageId); }
      catch (error) { throw failObservation(system, system.url, providerReason(error)); }
      await assertObservedOrigin(system, pageId, captured.url);
      pages.set(pageId, system);
      const stored = deps.observations.capture({ taskId: task.id, systemId: system.id, url: captured.url,
        text: captured.text, screenshotPath: captured.screenshotPath });
      deps.store.v3.setSystemLogin({ systemId: system.id, employeeId, state: 'ok' });
      return { observationId: stored.row.id, url: captured.url, modelText: stored.modelText, textBytes: stored.textBytes, truncated: stored.truncated };
    },
    changesRecent: async ({ hours }) => {
      const recent = recentChangesFor(deps, task, hours);
      // 平台记录“模型实际看到过的变更”，分析报告只能引用这些 ref。
      for (const change of recent) { changes.add(change.ref); changes.add(change.sha); }
      return recent;
    },
  };
}

/**
 * 近期变更：读取项目基线分支上最近 N 小时进入的提交（只读、第一父链）。不再返回合成记录，
 * 这样分析报告和复盘只会引用真实存在的变更；读不到时返回空列表。
 */
function recentChangesFor(deps: ControlPlaneDeps, task: TaskRow, hours: number): Array<{ ref: string; title: string; mergedAt: string; sha: string }> {
  const project = deps.store.mustProject(task.project_id);
  const home = join(deps.workspace.dataDir, 'platform-home');
  mkdirSync(home, { recursive: true });
  const window = Math.max(1, Math.min(Math.trunc(hours) || 24, 168));
  const result = git(project.repo_path, ['log', '--first-parent', '-n', '20', `--since=${window} hours ago`,
    '--format=%H%x1f%cI%x1f%s', '--end-of-options', `${project.base_branch}^{commit}`], home);
  if (result.status !== 0) return [];
  return result.stdout.split('\n').filter(Boolean).flatMap((line) => {
    const [sha, mergedAt, title] = line.split('\x1f');
    return sha && /^[a-f0-9]{40,64}$/.test(sha) && mergedAt ? [{ ref: sha.slice(0, 12), title: (title ?? '').slice(0, 200), mergedAt, sha }] : [];
  });
}
