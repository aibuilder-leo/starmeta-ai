import type { SessionWorkOutput } from '@starmeta-ai/contracts/rd';
import type { Store } from '../store';

/** 理解、执行可能复用同一工作沙箱。每次换运行或换沙箱，只记录一次输出起点。 */
export function bindWorkOutput(store: Store, taskId: string, runId: string, sandboxId: string): void {
  const previous = store.database.get<{ sandboxId: string }>(
    `SELECT json_extract(payload_json,'$.sandboxId') AS sandboxId FROM run_events
     WHERE task_id=? AND run_id=? AND type='sandbox.work.bound' ORDER BY id DESC LIMIT 1`, taskId, runId);
  if (previous?.sandboxId === sandboxId) return;
  const afterSeq = store.database.get<{ cursor: number }>(
    'SELECT COALESCE(MAX(seq), 0) AS cursor FROM sandbox_output WHERE sandbox_id=?', sandboxId)!.cursor;
  store.event({ taskId, runId, type: 'sandbox.work.bound', payload: { sandboxId, afterSeq, summary: '已连接本轮工作沙箱' } });
}

/** 尚未接入新沙箱时，不能用上一轮仍为 ready 的沙箱补位。 */
export function currentWorkOutput(store: Store, taskId: string, runId: string | null): SessionWorkOutput | null {
  if (!runId) return null;
  const bound = store.database.get<{ sandboxId: string; afterSeq: number }>(
    `SELECT s.id AS sandboxId, json_extract(e.payload_json,'$.afterSeq') AS afterSeq
     FROM run_events e JOIN sandboxes s ON s.id=json_extract(e.payload_json,'$.sandboxId')
     WHERE e.task_id=? AND e.run_id=? AND e.type='sandbox.work.bound' AND s.task_id=e.task_id AND s.purpose='work'
     ORDER BY e.id DESC LIMIT 1`, taskId, runId);
  if (bound) return { runId, ...bound };

  // 升级前的历史记录没有绑定事件。仅回看首次执行或在本轮新建的工作沙箱。
  const legacy = store.database.get<{ sandboxId: string }>(
    `SELECT s.id AS sandboxId FROM runs r JOIN sandboxes s ON s.task_id=r.task_id
     WHERE r.task_id=? AND r.id=? AND s.purpose='work' AND (r.seq=1 OR s.created_at>r.started_at)
       AND (r.ended_at IS NULL OR s.created_at<=r.ended_at)
       AND NOT EXISTS (SELECT 1 FROM run_events WHERE task_id=r.task_id AND type='sandbox.work.bound')
     ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1`, taskId, runId);
  return legacy ? { runId, sandboxId: legacy.sandboxId, afterSeq: 0 } : null;
}
