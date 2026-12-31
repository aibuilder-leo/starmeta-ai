import type { CardSource } from '../chat/task-start';
import { randomUUID } from 'node:crypto';
import { loadEmployeeConfiguration, type CompiledEmployeeConfiguration } from '../agent-config';
import type { InboundEnvelope } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes, EmployeeSkill, EnvironmentDefinition, AgentCapability, KnowledgeBinding, RdError,
  requestHash, type KnowledgeSnapshot, type Budget, type TaskKind, type WorkKind, WorkTarget,
  type AnalysisMode, type ReviewTarget, type SessionBudget, type SourceKind,
} from '@starmeta-ai/contracts/rd';
import type { ReviewProjectSnapshot } from '../review-target';
import type { EmployeeRow, PlanRow, ProjectRow, RunRow, TaskRow } from '../store';
import type { SandboxProvider } from '../providers/sandbox';
import { isP1BoundRun } from '../p1/run-authority';
import { allowedKnowledgeBase } from '../knowledge/bindings';
import type { ControlPlaneDeps } from './deps';

export function projectKnowledge(settingsJson: string, enterpriseProjectId?: string): KnowledgeBinding | null {
  try {
    const raw = (JSON.parse(settingsJson) as { knowledge?: unknown }).knowledge;
    const parsed = KnowledgeBinding.safeParse(raw);
    if (!parsed.success || (enterpriseProjectId !== undefined &&
      parsed.data.knowledgeBaseId !== allowedKnowledgeBase(enterpriseProjectId))) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function titleOf(goal: string): string {
  const line = goal.split('\n')[0]?.trim() || '未命名任务';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

export function budgetOf(task: TaskRow): Budget & { maxModelCostMilli?: number } {
  return JSON.parse(task.budget_json) as Budget & { maxModelCostMilli?: number };
}

/** v2-lite 预置员工的固定幂等标识（创建、重启自愈识别都用它）。 */
export const PRESET_EMPLOYEE_REQUEST_ID = 'preset:fullstack-engineer';

export type PublishReconcileOutcome = 'published' | 'retried' | 'conflict' | 'still_unknown';

/** `external_ops.result_json` 中的发布核对记录（只在 waiting/publish 期间存在）。 */
export interface PublishReconcileRecord {
  operation: string;
  reconcile: { attempts: number; nextAt: string | null; lastCheckedAt: string | null; autoExhausted: boolean };
}

export function publishReconcileRecord(resultJson: string | null): PublishReconcileRecord {
  try {
    const parsed = resultJson ? JSON.parse(resultJson) as { operation?: unknown; reconcile?: Partial<PublishReconcileRecord['reconcile']> } : {};
    const reconcile = parsed.reconcile ?? {};
    return {
      operation: typeof parsed.operation === 'string' ? parsed.operation : 'publish',
      reconcile: {
        attempts: typeof reconcile.attempts === 'number' && Number.isFinite(reconcile.attempts) ? reconcile.attempts : 0,
        nextAt: typeof reconcile.nextAt === 'string' ? reconcile.nextAt : null,
        lastCheckedAt: typeof reconcile.lastCheckedAt === 'string' ? reconcile.lastCheckedAt : null,
        autoExhausted: reconcile.autoExhausted === true,
      },
    };
  } catch { return { operation: 'publish', reconcile: { attempts: 0, nextAt: null, lastCheckedAt: null, autoExhausted: false } }; }
}

export interface InsertSessionBody {
  goal: string; employeeId: string; projectId: string; requestId: string; taskKind?: TaskKind;
  sourceTaskId?: string; sourceDeliveryVersion?: number;
  /** v3 契约字段：任一出现即按 v3 工作项创建（沙箱后端）；v2-lite 不传。 */
  workKind?: WorkKind; target?: unknown; memberEmployeeIds?: string[]; mergeRequestIid?: number;
  reviewTarget?: ReviewTarget;
}

export interface SessionInsertOptions {
  desktopMapRevision?: string;
  assignment: { employeeId: string; via: string; reassignedFrom?: string; reassignReason?: string };
  runnerPref: string;
  cardSource?: CardSource;
  sourceKind?: SourceKind;
  sourceRef?: InboundEnvelope['refs'];
  inboundEventId?: string;
  triggerId?: string;
  trial?: boolean;
  budget?: SessionBudget;
  sandboxRequired?: boolean;
  teamMemberIds?: string[];
  parentTaskId?: string;
  rootTaskId?: string;
  childKey?: string;
  childScope?: string[];
  /** Company dispatch commits the task before its work sandbox is acquired. */
  p1Start?: { traceId: string; ownerId?: string; deferContextFreeze?: boolean };
}

/** 创建工作项时已拉取的沙箱；任务 id 预先分配，保证沙箱行能引用真实工作项。 */
export interface AcquiredSandbox {
  taskId: string;
  sandboxId: string;
  provider: SandboxProvider;
}

export interface PreparedSession {
  employee: EmployeeRow; project: ReviewProjectSnapshot; environment: EnvironmentDefinition;
  configuration: CompiledEmployeeConfiguration; baseSha: string; knowledge: KnowledgeSnapshot;
  analysisMode?: AnalysisMode;
  baselineRepo?: string;
}

export class IntegrationConflict extends Error {
  constructor(readonly paths: string[]) { super('integration_conflict'); }
}

export function caps(ready: boolean, projectBound: boolean) {
  const code = ready && projectBound ? 'ready' : 'missing';
  return { readCode: ready ? 'ready' : 'missing', editCode: code, runTests: code, deliverMr: code };
}

/**
 * 模拟提供方把沙箱放在本机 Git 工作区，暴露 `workspacePath` / `sandboxHome` 供模型回合
 * 的 Git 操作使用；真实提供方没有这两个方法，返回 `undefined` 时保持控制面工作区。
 */
export function sandboxLocalWorkspace(provider: SandboxProvider, sandboxId: string): { cwd: string; home: string } | undefined {
  const candidate = provider as unknown as { workspacePath?: (id: string) => string; sandboxHome?: (id: string) => string };
  if (typeof candidate.workspacePath !== 'function') return undefined;
  try {
    const cwd = candidate.workspacePath(sandboxId);
    const home = typeof candidate.sandboxHome === 'function' ? candidate.sandboxHome(sandboxId) : cwd;
    return { cwd, home };
  } catch {
    return undefined;
  }
}

/** 各工作项类型用于“是否仍具备该能力”的代表能力（与技术方案 3.2 的能力范围一致）。 */
export const WORK_KIND_CAPABILITY: Record<WorkKind, AgentCapability> = {
  code: 'edit_code', review: 'comment_mr', analysis: 'observe_systems', release: 'trigger_pipeline', proposal: 'edit_code',
};

/** 员工能力范围（v3）；空值或无法解析时按 v2 的“整模板上限”处理，避免意外扩权或崩溃。 */
export function parseEmployeeSkills(skillsJson: string | null | undefined): EmployeeSkill[] {
  if (!skillsJson) return [];
  try {
    const parsed: unknown = JSON.parse(skillsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is EmployeeSkill => typeof value === 'string' && EmployeeSkill.safeParse(value).success);
  } catch {
    return [];
  }
}

export function projectSnapshot(deps: ControlPlaneDeps, task: TaskRow): ReviewProjectSnapshot {
  return task.project_snapshot_json ? JSON.parse(task.project_snapshot_json) as ReviewProjectSnapshot : deps.store.mustProject(task.project_id);
}

export async function configuration(deps: ControlPlaneDeps, employee: EmployeeRow): Promise<CompiledEmployeeConfiguration | null> {
  const revision = employee.active_revision_id ? deps.store.revision(employee.active_revision_id) : undefined;
  if (!revision?.bundle_path) return null;
  const loaded = await loadEmployeeConfiguration(revision.bundle_path);
  deps.configurations.set(employee.id, loaded);
  return loaded;
}

/**
 * Model readiness must match the fields `modelConfigFromEnv` requires (base URL + model name).
 * An API key is optional: routes without authentication are still usable. Never infer readiness
 * from key presence alone, and share this predicate across setup and employee readiness checks.
 */
export function modelRouteConfigured(deps: ControlPlaneDeps): boolean {
  return deps.view.model?.baseConfigured === true && Boolean(deps.view.model.name);
}

export function boundP1Run(deps: ControlPlaneDeps, task: TaskRow): RunRow | undefined {
  const run = deps.store.listRuns(task.id).at(-1);
  return run && !run.ended_at && isP1BoundRun(deps.store.database, task.id, run.id) ? run : undefined;
}

export function environment(deps: ControlPlaneDeps): EnvironmentDefinition {
  return EnvironmentDefinition.parse(deps.store.getSetting('environment_local') ?? { schemaVersion: 1, environmentId: 'env_local', version: 1,
    executor: 'local', profileVersion: '1.0.0', modelRouteRef: 'default', capabilities: [...AgentCapability.options], dependencyPolicy: 'approved_commands', protectedPaths: ['.git/**'] });
}

/**
 * v3 评审工作项必须绑定一个 MR。界面只给 MR 编号（没有头提交），头提交由
 * `freezeReviewHead` 从代码托管回读并冻结；显式给出头提交时必须与回读一致。
 */
export function parseReviewTarget(target: unknown): { iid: number; headSha?: string } {
  const parsed = WorkTarget.safeParse(target);
  if (parsed.success && parsed.data.type === 'merge_request') return { iid: parsed.data.iid, headSha: parsed.data.headSha };
  const raw = target as { iid?: unknown; headSha?: unknown } | null;
  if (raw && typeof raw.iid === 'number' && Number.isInteger(raw.iid) && raw.iid > 0 &&
    (raw.headSha === undefined || (typeof raw.headSha === 'string' && /^[0-9a-f]{40,64}$/.test(raw.headSha)))) {
    return { iid: raw.iid, ...(raw.headSha === undefined ? {} : { headSha: raw.headSha as string }) };
  }
  throw new RdError(ErrorCodes.validation, '评审工作项必须绑定一个 MR');
}

/** 评审评论以该员工的账号发出（账号标识即员工 id；令牌只从服务端环境变量读取）。 */
export function reviewAccount(task: TaskRow): string {
  return task.employee_id;
}

export function reviewCommentsOpKey(taskId: string, deliveryVersion: number): string {
  return `review_comments:${taskId}:v${deliveryVersion}`;
}

export function sandboxEgress(project: ProjectRow): string[] {
  const settings = JSON.parse(project.settings_json) as { egress?: unknown };
  return Array.isArray(settings.egress) ? settings.egress.filter((value): value is string => typeof value === 'string') : [];
}

export function endRun(deps: ControlPlaneDeps, taskId: string, status: string, reason: string) {
  const run = deps.store.listRuns(taskId).filter((item) => item.ended_at === null).at(-1);
  if (!run) throw new RdError(ErrorCodes.conflict, '没有可结束的 Run');
  return deps.store.patchRun(run.id, { status, ended_at: new Date().toISOString(), end_reason: reason });
}

export function currentPlan(deps: ControlPlaneDeps, task: TaskRow): PlanRow {
  const plan = task.plan_version_id ? deps.store.getPlan(task.plan_version_id) : deps.store.latestPlan(task.id);
  if (!plan) throw new RdError(ErrorCodes.conflict, '还没有计划');
  return plan;
}

export function assertVersion(task: TaskRow, expected: number): void {
  if (task.version !== expected) {
    throw new RdError(ErrorCodes.version_conflict, '任务已被更新，请刷新后重试', { currentVersion: task.version });
  }
}

export function killSwitch(deps: ControlPlaneDeps): boolean {
  return deps.store.getSetting('kill_switch') === true;
}

export function storeId(): string {
  return `tsk_${randomUUID().slice(0, 8)}`;
}

export async function idempotent<T>(deps: Pick<ControlPlaneDeps,'store'>, key: string | undefined, body: unknown, fn: () => Promise<{ status: number; body: T }>, persisted: (value: T) => unknown = (value) => value): Promise<{ status: number; body: T }> {
  if (!key) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
  const hash = requestHash(body);
  const existing = deps.store.getIdem(key);
  if (existing) {
    if (existing.request_hash !== hash) {
      throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 的请求内容不同');
    }
    if (existing.response_json && existing.status) {
      return { status: existing.status, body: JSON.parse(existing.response_json) as T };
    }
    throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 正在处理');
  }
  try {
    deps.store.insertIdem(key, hash);
  } catch {
    throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 正在处理');
  }
  try {
    const result = await fn();
    deps.store.completeIdem(key, result.status, persisted(result.body));
    return result;
  } catch (error) {
    deps.store.deleteIdem(key);
    throw error;
  }
}
