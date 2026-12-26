import type { Db } from './db';

/** Read-only checks also run on pre-permission databases. Do not migrate from a projection. */
export function canReadEmployeeProject(db: Db, employeeId: string, projectId: string): boolean {
  return !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='employee_project_permissions'") ||
    !db.get('SELECT 1 FROM employee_project_permissions WHERE employee_id=? AND project_id=? AND can_read=0', employeeId, projectId);
}

/** v13 的来源可信条件：手写，或存在审阅来源。 */
export const TRUSTED_SOURCE_V13 = `(m.source_kind='manual' OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=m.origin_project_id))`;

/** v15 加入复盘来源，查询与 FTS 触发器共用此条件。 */
export const TRUSTED_MEMORY_SOURCE = `(m.source_kind='manual'
  OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=m.origin_project_id)
  OR EXISTS(SELECT 1 FROM p1_retrospective_sources rs WHERE rs.memory_id=m.id AND rs.project_id=m.origin_project_id))`;

/** Legacy databases predate project source records. Once available, use the matching attribution policy. */
export function trustedMemorySourceFilter(db: Db): string {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_retrospective_sources'")) return TRUSTED_MEMORY_SOURCE;
  return db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_sources'") ? TRUSTED_SOURCE_V13 : '1';
}
