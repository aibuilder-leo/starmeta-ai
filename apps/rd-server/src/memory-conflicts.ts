import type { Db } from './db';
import type { MemoryRow } from './knowledge-store';

// Keep the original edges. If two suggestions disagree with the same old memory,
// accepting the first must not silently unblock the second, even after a restart.
export function activeMemoryConflict(db: Db, memoryId: string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_task_learnings'")) return;
  return db.get<MemoryRow & { origin_project_id: string }>(`
    WITH RECURSIVE connected(id, project_id) AS (
      SELECT id, origin_project_id FROM memories WHERE id=? AND origin_project_id IS NOT NULL
      UNION
      SELECT l.conflict_memory_id, c.project_id FROM connected c
        JOIN p1_task_learnings l ON l.memory_id=c.id AND l.project_id=c.project_id
        WHERE l.state='pending_conflict' AND l.conflict_memory_id IS NOT NULL
      UNION
      SELECT l.memory_id, c.project_id FROM connected c
        JOIN p1_task_learnings l ON l.conflict_memory_id=c.id AND l.project_id=c.project_id
        WHERE l.state='pending_conflict' AND l.memory_id IS NOT NULL
    )
    SELECT m.* FROM connected c JOIN memories m ON m.id=c.id AND m.origin_project_id=c.project_id
    WHERE m.id<>? AND m.state='active' AND m.purge_pending=0 ORDER BY m.id LIMIT 1`, memoryId, memoryId);
}
