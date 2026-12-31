import { DEFAULT_PERSONAL_LIMITS, ErrorCodes, initialBudget, PersonalBudgetChange, PersonalLimits, RdError,
  TaskBudgetChange, requestHash, type Budget, type CallerContext, type SessionBudget, type PersonalBudgetView, type TaskBudgetView } from '@starmeta-ai/contracts/rd';
import { recordP1Audit } from './p1/project-access';
import type { Store, TaskRow } from './store';

type Owner = string | undefined; // Undefined only in the single-user workbench.
const key = (owner: Owner) => 'work-budget:' + (owner === undefined ? 'local' : requestHash(['account', owner]));

export function budgetSettings(store: Store, owner: Owner) {
  const raw = store.getSetting(key(owner)) as { version: number; limits: unknown } | null;
  if (!raw) return { version: 0, limits: DEFAULT_PERSONAL_LIMITS };
  return { version: raw.version, limits: PersonalLimits.parse(raw.limits) };
}

// Use the same seven-day window and task states for display and admission.
// A user's allowance does not grant another employee, project or sandbox slot.
function usage(store: Store, owner: Owner, employeeId?: string, now = new Date()) {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const rows = store.database.all<{ employeeId: string; active: number; spentMs: number }>(
    `SELECT employee_id AS employeeId,
      sum(state IN ('queued','understanding','running','verifying')) AS active,
      sum(CASE WHEN updated_at>=? AND json_valid(budget_json)
        THEN max(0,coalesce(json_extract(budget_json,'$.spentMs'),0)) ELSE 0 END) AS spentMs
      FROM tasks WHERE (updated_at>=? OR state IN ('queued','understanding','running','verifying'))
      ${owner === undefined ? '' : `AND responsible_user_id=? AND EXISTS (
        SELECT 1 FROM p1_project_members m WHERE m.project_id=tasks.project_id AND m.user_id=tasks.responsible_user_id)`}
      ${employeeId ? 'AND employee_id=?' : ''} GROUP BY employee_id ORDER BY employee_id`,
    since, since, ...(owner === undefined ? [] : [owner]), ...(employeeId ? [employeeId] : []));
  return rows;
}

export function readPersonalBudget(store: Store, owner: Owner, runtimeTimeoutMs: number | null): PersonalBudgetView {
  return { ...budgetSettings(store, owner), runtimeTimeoutMs, usage: usage(store, owner) };
}

export function updatePersonalBudget(store: Store, owner: Owner, input: unknown, runtimeTimeoutMs: number | null) {
  const parsed = PersonalBudgetChange.safeParse(input);
  if (!parsed.success) throw new RdError(ErrorCodes.validation, '请确认工时、并发数和执行超时均在允许范围内');
  const { expectedVersion, limits } = parsed.data;
  return store.database.tx(() => {
    if (budgetSettings(store, owner).version !== expectedVersion)
      throw new RdError(ErrorCodes.version_conflict, '预算已在其他窗口更新，请重新读取');
    store.setSetting(key(owner), { version: expectedVersion + 1, limits });
    return readPersonalBudget(store, owner, runtimeTimeoutMs);
  });
}

function admission(store: Store, owner: Owner, employeeId: string) {
  const { limits, version } = budgetSettings(store, owner);
  // Previously only automatic triggers used these caps. Preserve manual FIFO
  // and explicit trigger budgets until the owner confirms personal settings.
  if (!version) return;
  const used = usage(store, owner, employeeId)[0];
  if (used && used.active >= limits.maxConcurrentWorkItems)
    throw new RdError(ErrorCodes.conflict, '这名员工已达到你的并发上限，请等待任务结束或在设置中调整预算');
  if (used && used.spentMs >= limits.weeklyWallMs)
    throw new RdError(ErrorCodes.conflict, '这名员工近 7 天的工时已达到你的上限，请在设置中核对预算');
  return limits;
}

export function newWorkBudget(store: Store, employeeId: string, owner: Owner, cap?: SessionBudget, parentId?: string): Budget {
  // Child allocations are already charged against their parent's frozen allowance.
  const limits = parentId ? JSON.parse(store.mustTask(parentId).budget_json) as Budget : admission(store, owner, employeeId);
  return initialBudget({
    maxWallMs: cap && limits ? Math.min(limits.maxWallMs, cap.maxWallMs) : cap?.maxWallMs ?? limits?.maxWallMs,
    ...(cap && { maxVerifyFails: cap.maxRetries, maxModelCostMilli: cap.maxModelCostMilli }),
    ...(limits?.attemptTimeoutMs && { attemptTimeoutMs: limits.attemptTimeoutMs }),
  });
}

export function checkRetryBudget(store: Store, task: TaskRow, enterprise: boolean) {
  if (task.parent_task_id) return;
  const owner = enterprise ? store.database.get<{ id: string }>(
    'SELECT responsible_user_id AS id FROM tasks WHERE id=?', task.id)?.id : undefined;
  // Unassigned pre-P1 work keeps its existing task and project authorization.
  if (enterprise && !owner) return;
  admission(store, owner, task.employee_id);
}

function locked(store: Store, task: TaskRow) {
  if (task.stopping || task.archived_at || task.deleted_at || task.group_dissolved_at || task.read_only_reason ||
    ['review', 'done', 'cancelled'].includes(task.state)) return '当前任务已关闭、只读或正在交付，不能调整预算。';
  if (task.failure_json && JSON.parse(task.failure_json).code === 'budget_exhausted')
    return '累计预算已耗尽，请按原审批规则新建工作项。';
  if (task.trial || task.parent_task_id || store.database.get('SELECT 1 FROM tasks WHERE parent_task_id=? LIMIT 1', task.id))
    return '试验和已分配到子任务的预算不能单独调整。';
  if (task.wait_reason === 'gate' || task.wait_reason === 'publish' || store.gates(task.id).some(g => g.state === 'pending'))
    return '当前有待审批或待发布操作，请先处理。';
  return null;
}

export function readTaskBudget(store: Store, ref: string, runtimeTimeoutMs: number | null): TaskBudgetView {
  const task = store.mustTaskByRef(ref);
  const { maxWallMs, spentMs, attemptTimeoutMs } = JSON.parse(task.budget_json) as Budget;
  return { id: task.id, version: task.version, maxWallMs, spentMs, attemptTimeoutMs: attemptTimeoutMs ?? null,
    runtimeTimeoutMs, reason: locked(store, task), active: ['understanding', 'running', 'verifying'].includes(task.state) };
}

export function updateTaskBudget(store: Store, ref: string, input: unknown, runtimeTimeoutMs: number | null, caller?: CallerContext) {
  const parsed = TaskBudgetChange.safeParse(input);
  if (!parsed.success) throw new RdError(ErrorCodes.validation, '请确认工作项时长和单次执行超时');
  const { expectedVersion, limits } = parsed.data;
  return store.database.tx(() => {
    const task = store.mustTaskByRef(ref);
    const reason = locked(store, task);
    if (reason) throw new RdError(ErrorCodes.conflict, reason);
    const budget = JSON.parse(task.budget_json) as Budget;
    if (limits.maxWallMs <= budget.spentMs) throw new RdError(ErrorCodes.validation, '新上限须大于累计已用时长');
    if (task.trigger_id && limits.maxWallMs > budget.maxWallMs)
      throw new RdError(ErrorCodes.validation, '自动工作项不能超过原定的总时长');
    budget.maxWallMs = limits.maxWallMs;
    if (limits.attemptTimeoutMs === null) delete budget.attemptTimeoutMs;
    else budget.attemptTimeoutMs = limits.attemptTimeoutMs;
    const updated = store.patchTask(task.id, expectedVersion, { budget_json: JSON.stringify(budget) });
    const action = 'task.budget_changed';
    const summary = '负责人调整了工作项执行预算';
    if (caller) recordP1Audit(store.database, caller, { action, summary, taskId: task.id, projectId: task.project_id,
      targetType: 'task', targetId: task.id, version: updated.version }, new Date().toISOString());
    else store.audit(action, summary, { taskId: task.id });
    return readTaskBudget(store, task.id, runtimeTimeoutMs);
  });
}
