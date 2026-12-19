import * as authority from './authority';
import { codeHostProjectRef } from '../review-target';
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
      const recent = await recentChangesFor(deps, task, hours);
      // 平台记录“模型实际看到过的变更”，分析报告只能引用这些 ref。
      for (const change of recent) { changes.add(change.ref); changes.add(change.sha); }
      return recent;
    },
  };
}

type RecentChange = { ref: string; title: string; mergedAt: string; sha: string; timeBasis: 'merged' | 'committed' };

/**
 * 近期变更：项目基线分支最近 N 小时进入的变更（只读），合并两种来源并按提交去重：
 * 真实代码托管的合并记录（合并时间）与本地基线分支的提交（直接推送也在内）。本地优先按分支记录
 * （reflog）里指针移动的时间计算，快进合入的旧提交也按合入时间算；没有分支记录时退回提交时间并标明口径。
 * 不返回合成记录，读不到时为空。
 */
async function recentChangesFor(deps: ControlPlaneDeps, task: TaskRow, hours: number): Promise<RecentChange[]> {
  const project = deps.store.mustProject(task.project_id);
  const window = Math.max(1, Math.min(Math.trunc(hours) || 24, 168));
  const since = Date.now() - window * 3_600_000;
  const bySha = new Map<string, RecentChange>();
  for (const change of localRecentChanges(deps, project.repo_path, project.base_branch, window, since)) bySha.set(change.sha, change);
  const host = authority.codeHostForProject(deps, project.id);
  if (host && host.mode !== 'fake') {
    try {
      const merged = await host.recentChanges(codeHostProjectRef(project), new Date(since).toISOString());
      const branch = project.base_branch.replace(/^refs\/heads\//, '');
      // 有确切合并时间的托管记录覆盖本地推算的时间。
      for (const change of merged) if (change.ref === branch && Date.parse(change.mergedAt) >= since) {
        bySha.set(change.sha, { ref: change.sha.slice(0, 12), title: change.title.slice(0, 200), sha: change.sha, mergedAt: new Date(change.mergedAt).toISOString(), timeBasis: 'merged' });
      }
    } catch { /* 代码托管暂时不可用时只用本地分支记录。 */ }
  }
  // 按实际时间排序后再截取：本地与托管的时间可能带不同时区偏移。
  return [...bySha.values()].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)).slice(0, 20);
}

/** 本地候选先多取一些，与托管记录合并、按时间排序后再截到 20 条。 */
const LOCAL_CANDIDATES = 100;

function localRecentChanges(deps: ControlPlaneDeps, repo: string, base: string, window: number, since: number): RecentChange[] {
  const home = join(deps.workspace.dataDir, 'platform-home');
  mkdirSync(home, { recursive: true });
  // 选项必须在 --end-of-options 之前，之后的参数只当作版本范围。
  const commits = (limit: number, range: string[], options: string[] = []) => {
    const result = git(repo, ['log', '--first-parent', '-n', String(limit), ...options, '--format=%H%x1f%cI%x1f%s', '--end-of-options', ...range], home);
    if (result.status !== 0) return [];
    return result.stdout.split('\n').filter(Boolean).flatMap((line) => {
      const [sha, committedAt, title] = line.split('\x1f');
      return sha && /^[a-f0-9]{40,64}$/.test(sha) && committedAt ? [{ sha, committedAt, title: (title ?? '').slice(0, 200) }] : [];
    });
  };
  // 基线可以登记成短分支名或完整引用；分支记录要用解析出的完整引用读取。
  // rev-parse 在部分 Git 版本里会把 --end-of-options 原样输出，这里改为拒绝以 - 开头的基线。
  const resolved = base.startsWith('-') ? undefined : git(repo, ['rev-parse', '--symbolic-full-name', base], home);
  const fullRef = resolved?.status === 0 ? resolved.stdout.trim() : '';
  const reflog = fullRef.startsWith('refs/') ? git(repo, ['reflog', 'show', '--date=unix', '--format=%H%x1f%gd%x1f%gs', '--end-of-options', fullRef], home) : undefined;
  const moves = reflog?.status === 0 ? reflog.stdout.split('\n').filter(Boolean).flatMap((line) => {
    const [sha, selector, subject] = line.split('\x1f');
    const at = Number(/@\{(\d+)\}$/.exec(selector ?? '')?.[1]);
    return sha && Number.isFinite(at) ? [{ sha, at: at * 1000, subject: subject ?? '' }] : [];
  }) : [];
  if (moves.length) {
    const seen = new Set<string>();
    const recent: RecentChange[] = [];
    // 分支记录从新到旧：每次移动带来的提交是“上一位置..本次位置”的第一父链。最早一条记录只有是
    // 仓库的首笔提交时才算进入分支；克隆、建分支或日志过期留下的记录不代表合入时间。
    moves.forEach((move, index) => {
      if (move.at < since) return;
      const previous = moves[index + 1]?.sha;
      if (!previous && !move.subject.startsWith('commit (initial)')) return;
      for (const commit of previous ? commits(LOCAL_CANDIDATES, [`${previous}..${move.sha}`]) : commits(1, [move.sha])) {
        if (seen.has(commit.sha) || recent.length >= LOCAL_CANDIDATES) continue;
        seen.add(commit.sha);
        recent.push({ ref: commit.sha.slice(0, 12), title: commit.title, sha: commit.sha, mergedAt: new Date(move.at).toISOString(), timeBasis: 'merged' });
      }
    });
    return recent;
  }
  return commits(LOCAL_CANDIDATES, [`${base}^{commit}`], [`--since=${window} hours ago`]).map((commit) => ({
    ref: commit.sha.slice(0, 12), title: commit.title, sha: commit.sha, mergedAt: new Date(commit.committedAt).toISOString(), timeBasis: 'committed' as const }));
}
