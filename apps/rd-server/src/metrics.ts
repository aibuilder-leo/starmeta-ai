import { ensureChangeRequestTable } from './change-request-store';
import { budgetSettings } from './work-budget';
import { METRICS_MIN_RATIO_SAMPLE, type MetricsQuery, type MetricsView } from '@starmeta-ai/contracts/rd';
import { queryFalsePassMetrics } from './p1/false-pass';
import type { Store } from './store';

interface ReviewMetrics {
  reviewed: number;
  accepted: number;
  firstPassed: number;
  averageReworkRounds: number | null;
  unassisted: number;
}

type Filter = Pick<MetricsQuery, 'employeeId' | 'projectId'>;
type MetricsInput = MetricsQuery & { now: Date; authorizedProjectIds?: readonly string[]; includeFalsePass?: boolean };
export type ScopedMetricsView = MetricsView & { falsePass: ReturnType<typeof queryFalsePassMetrics> };

function rootScope({ employeeId, projectId }: Filter, authorizedProjectIds?: readonly string[]) {
  const clauses = ['t.parent_task_id IS NULL'];
  const params: string[] = [];
  if (employeeId !== undefined) {
    clauses.push('t.employee_id = ?');
    params.push(employeeId);
  }
  if (projectId !== undefined) {
    clauses.push('t.project_id = ?');
    params.push(projectId);
  }
  if (authorizedProjectIds !== undefined) {
    clauses.push('t.project_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(authorizedProjectIds));
  }
  return { where: clauses.join(' AND '), params };
}

export function measuredCost(budgets: Array<{ budget_json: string }>): number | null {
  let modelCostMilli = 0;
  for (const row of budgets) {
    try {
      const budget = JSON.parse(row.budget_json) as { costUnknown?: unknown; spentModelCostMilli?: unknown } | null;
      const amount = budget?.spentModelCostMilli;
      if (budget?.costUnknown !== false || typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
      modelCostMilli += amount;
    } catch { return null; }
  }
  return Number.isFinite(modelCostMilli) ? modelCostMilli : null;
}

export function computeMetrics(store: Store, input: MetricsInput & { authorizedProjectIds: readonly string[]; includeFalsePass?: true }): ScopedMetricsView;
export function computeMetrics(store: Store, input: MetricsInput): MetricsView;
export function computeMetrics(store: Store, {
  days, employeeId, projectId, authorizedProjectIds, now, includeFalsePass = true,
}: MetricsInput): MetricsView | ScopedMetricsView {
  const through = now.toISOString();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const scoped = authorizedProjectIds !== undefined;
  const { where, params } = rootScope({ employeeId, projectId }, authorizedProjectIds);
  const childScope = scoped ? 'AND child.project_id = c.project_id' : '';
  const review = store.database.get<ReviewMetrics>(`
    WITH cohort AS (
      SELECT t.id, t.project_id, MIN(CASE WHEN r.decision = 'accept' THEN r.decided_at END) AS accepted_at
      FROM reviews r JOIN tasks t ON t.id = r.task_id
      WHERE r.decided_at BETWEEN ? AND ? AND r.decision IN ('accept', 'reject', 'partial') AND ${where}
      GROUP BY t.id
    )
    SELECT COUNT(*) AS reviewed, COUNT(c.accepted_at) AS accepted,
      COALESCE(SUM((SELECT r.decision = 'accept' FROM reviews r WHERE r.task_id = c.id ORDER BY r.rowid LIMIT 1)), 0) AS firstPassed,
      AVG(CASE WHEN c.accepted_at IS NOT NULL THEN (SELECT COUNT(*) FROM reviews r
        WHERE r.task_id = c.id AND r.decision = 'reject' AND r.decided_at <= c.accepted_at) END) AS averageReworkRounds,
      COUNT(CASE WHEN c.accepted_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM gates g WHERE g.created_at <= c.accepted_at AND
          (g.session_id = c.id OR g.session_id IN (SELECT child.id FROM tasks child WHERE child.root_task_id = c.id ${childScope}))
      ) AND NOT EXISTS (
        SELECT 1 FROM human_requests h WHERE h.type = 'question' AND h.created_at <= c.accepted_at AND
          (h.task_id = c.id OR h.task_id IN (SELECT child.id FROM tasks child WHERE child.root_task_id = c.id ${childScope}))
      ) THEN 1 END) AS unassisted
    FROM cohort c
  `, since, through, ...params)!;
  const merge = !ensureChangeRequestTable(store.database) ? { merged: 0, awaiting: 0, unmerged: 0 } : store.database.get<{ merged: number; awaiting: number; unmerged: number }>(`
    WITH accepted AS (
      SELECT DISTINCT t.id FROM reviews r JOIN tasks t ON t.id = r.task_id
      WHERE r.decided_at BETWEEN ? AND ? AND r.decision = 'accept' AND ${where}
        AND EXISTS (SELECT 1 FROM external_ops o WHERE o.idempotency_key = 'create_mr:' || t.branch AND o.state = 'done')
    )
    SELECT COUNT(CASE WHEN c.state = 'merged' THEN 1 END) AS merged,
      COUNT(CASE WHEN c.state IS NULL OR c.state IN ('open', 'unknown') THEN 1 END) AS awaiting,
      COUNT(CASE WHEN c.state IS NULL OR c.state <> 'merged' THEN 1 END) AS unmerged
    FROM accepted a LEFT JOIN change_request_states c ON c.task_id = a.id
  `, since, through, ...params)!;
  const budgets = store.database.all<{ budget_json: string }>(`
    SELECT t.budget_json FROM tasks t WHERE t.updated_at BETWEEN ? AND ? AND ${where}
  `, since, through, ...params);
  // The employee-wide enforcement counter is only available to legacy callers without a project scope.
  const showsWeeklyBudget = !scoped && employeeId !== undefined && projectId === undefined;
  const metrics: MetricsView = {
    windowDays: days, generatedAt: through,
    sampleSize: { reviewed: review.reviewed, accepted: review.accepted },
    // T19 口径：有 PR/MR 的交付以合并为准；没有合并请求的交付（报告等）按验收决定计。
    acceptedCount: Math.max(0, review.accepted - merge.unmerged),
    ...(merge.merged + merge.awaiting > 0 ? { mergedCount: merge.merged, acceptedAwaitingMerge: merge.awaiting } : {}),
    firstPassRate: review.reviewed < METRICS_MIN_RATIO_SAMPLE ? null : review.firstPassed / review.reviewed,
    averageReworkRounds: review.averageReworkRounds,
    noInterventionRate: review.accepted < METRICS_MIN_RATIO_SAMPLE ? null : review.unassisted / review.accepted,
    weeklyWallMs: showsWeeklyBudget ? store.automation.employeeWeeklyWallMs(employeeId, now) : null,
    weeklyWallLimitMs: showsWeeklyBudget ? budgetSettings(store, undefined).limits.weeklyWallMs : null,
    modelCostMilli: measuredCost(budgets),
  };
  if (!scoped || !includeFalsePass) return metrics;
  const projects = projectId === undefined ? authorizedProjectIds : authorizedProjectIds.filter((id) => id === projectId);
  const falsePass = projects.length === 0 ? { workItemCount: 0, deliveryVersionCount: 0, deliveries: [], truncated: false }
    : queryFalsePassMetrics(store.database, projects, { since, until: through, employeeId });
  return { ...metrics, falsePass } satisfies ScopedMetricsView;
}
