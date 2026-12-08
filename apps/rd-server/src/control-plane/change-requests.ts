import { errorSummary, log } from '../log';
import type { ControlPlaneDeps } from './deps';
import { buildPublishRequest } from './deliveries';
import { publisherForProject } from './authority';

import { ensureChangeRequestTable, type ChangeRequestState } from '../change-request-store';

export { changeRequestStateOf, ensureChangeRequestTable } from '../change-request-store';
export const CHANGE_REQUEST_SYNC_INTERVAL_MS = 10 * 60_000;
export const CHANGE_REQUEST_SYNC_LIMIT = 50;

/**
 * T19：只读核对已通过交付的 PR/MR 是否合并。每次最多核对 50 个仍未终结的，读回失败记 `unknown`，不影响其他核对。
 * 结果只用于展示与指标，不改变工作项状态。
 */
export async function syncChangeRequests(deps: ControlPlaneDeps, now: Date, limit = CHANGE_REQUEST_SYNC_LIMIT): Promise<number> {
  const db = deps.store.database;
  if (!ensureChangeRequestTable(db)) return 0;
  const staleBefore = new Date(now.getTime() - CHANGE_REQUEST_SYNC_INTERVAL_MS).toISOString();
  const candidates = db.all<{ id: string }>(`SELECT t.id FROM tasks t
    LEFT JOIN change_request_states c ON c.task_id = t.id
    WHERE EXISTS (SELECT 1 FROM reviews r WHERE r.task_id = t.id AND r.decision = 'accept')
      AND EXISTS (SELECT 1 FROM external_ops o WHERE o.idempotency_key = 'create_mr:' || t.branch AND o.state = 'done')
      AND (c.task_id IS NULL OR (c.state IN ('open','unknown') AND c.checked_at < ?))
    ORDER BY COALESCE(c.checked_at, '') LIMIT ?`, staleBefore, limit);
  let checked = 0;
  for (const { id } of candidates) {
    const task = deps.store.mustTask(id);
    const plan = task.plan_version_id ? deps.store.mustPlan(task.plan_version_id) : undefined;
    const evidence = deps.store.latestEvidence(task.id);
    let state: ChangeRequestState = 'unknown';
    let iid: number | null = null;
    if (plan && evidence) {
      try {
        const observed = await publisherForProject(deps, task.project_id).inspect(buildPublishRequest(deps, task, plan, evidence, undefined, true));
        iid = observed.mr?.iid ?? null;
        state = !observed.mr ? 'unknown' : observed.mr.state === 'merged' ? 'merged' : observed.mr.state === 'closed' ? 'closed' : 'open';
      } catch (error) {
        log.warn('change_request_sync_failed', { taskId: task.id, error: errorSummary(error) });
      }
    }
    db.run(`INSERT INTO change_request_states(task_id, iid, state, checked_at) VALUES (?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET iid=COALESCE(excluded.iid, iid), state=excluded.state, checked_at=excluded.checked_at`,
    task.id, iid, state, now.toISOString());
    checked += 1;
  }
  return checked;
}
