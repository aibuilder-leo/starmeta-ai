import type { CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';

export function p1ActionReadyToResume(db: Db, taskId: string, runId: string, operationId?: string): boolean {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_task_actions'")) return false;
  return Boolean(db.get(`SELECT 1 FROM p1_task_actions a JOIN tasks t ON t.id=a.task_id AND t.lease_epoch=a.epoch
    JOIN runs r ON r.id=a.run_id AND r.task_id=t.id AND r.ended_at IS NULL
    WHERE t.id=? AND r.id=? AND (? IS NULL OR a.operation_id=?) AND t.stopping=0 AND t.state IN ('queued','running','verifying','understanding')
      AND NOT EXISTS(SELECT 1 FROM attempts WHERE run_id=r.id AND rowid>a.last_attempt)
      AND NOT EXISTS(SELECT 1 FROM runs newer WHERE newer.task_id=t.id AND newer.seq>r.seq)`, taskId, runId, operationId ?? null, operationId ?? null));
}

export function p1RetryBinding(db: Db, taskId: string, runId: string): { sourceRunId: string; actor: CallerContext; epoch: number } | undefined {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_task_actions'")) return;
  const row = db.get<{ sourceRunId: string; actor: string; issuer: string; operationId: string; epoch: number }>(`
    SELECT a.source_run_id AS sourceRunId, a.actor_id AS actor, a.issuer, a.operation_id AS operationId, a.epoch
    FROM p1_task_actions a JOIN runs r ON r.id=a.run_id AND r.task_id=a.task_id AND r.trigger='retry'
      AND r.parent_run_id=a.source_run_id JOIN tasks t ON t.id=a.task_id AND t.project_id=a.project_id
      AND t.base_sha IS a.base_sha AND t.revision_id IS a.revision_id
    JOIN run_events e ON e.task_id=a.task_id AND e.run_id=r.id AND e.type='p1.retry.bound'
      AND json_extract(e.payload_json,'$.operationId')=a.operation_id AND json_extract(e.payload_json,'$.epoch')=a.epoch
    WHERE a.kind='retry' AND a.task_id=? AND a.run_id=?`, taskId, runId);
  return row && { sourceRunId: row.sourceRunId, epoch: row.epoch,
    actor: { kind: 'user', subjectId: row.actor, issuer: row.issuer, traceId: row.operationId } };
}
