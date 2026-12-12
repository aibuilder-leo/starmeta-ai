import { ProjectMemoryTrail, memorySetHash } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import type { FrozenMemory } from './knowledge-store';

type TrailTask = ProjectMemoryTrail['source'];
interface Use extends TrailTask { snapshot: string; hash: string | null }
interface Lesson extends TrailTask { memoryId: string; revision: number; text: string }
interface EnterpriseFilter {
  canRead: (taskId: string) => boolean;
  visible: (taskId: string) => FrozenMemory[];
}

function describes(lesson: Lesson, row: Use, enterprise?: EnterpriseFilter): boolean {
  if (!row.hash || enterprise && !enterprise.canRead(row.taskId)) return false;
  let entries: FrozenMemory[];
  if (enterprise) entries = enterprise.visible(row.taskId);
  else {
    try {
      entries = JSON.parse(row.snapshot) as FrozenMemory[];
      if (!Array.isArray(entries) || memorySetHash(entries) !== row.hash) return false;
    } catch { return false; }
  }
  return entries.some(m => m.scope === 'project' && m.id === lesson.memoryId
    && m.revision === lesson.revision && m.text === lesson.text);
}

const fields = 't.id AS taskId,t.public_number AS publicNumber,t.title,t.employee_id AS employeeId';
const use = `SELECT ${fields}, t.memory_set_json AS snapshot,t.memory_set_hash AS hash
  FROM memory_uses u JOIN tasks t ON t.id=u.session_id
  WHERE u.memory_id=? AND u.revision=? AND t.project_id=?`;

function link({ taskId, publicNumber, title, employeeId }: TrailTask): TrailTask {
  return { taskId, publicNumber, title: title.slice(0, 200), employeeId };
}

/** Link only current, confirmed lessons to matching usage receipts and frozen snapshots.
 * Never infer use from similarity of task descriptions or expose another task's snapshot. */
export function memoryTrails(db: Db, projectId: string, taskId: string, enterprise?: EnterpriseFilter): ProjectMemoryTrail[] {
  if (enterprise && !enterprise.canRead(taskId)) return [];
  const lineage = enterprise ? `AND m.origin_project_id=t.project_id AND (
    EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=t.project_id AND s.source_task_id=t.id)
    OR EXISTS(SELECT 1 FROM p1_retrospective_sources s WHERE s.memory_id=m.id AND s.project_id=t.project_id AND s.source_task_id=t.id))` : '';
  const lessons = db.all<Lesson>(`SELECT ${fields},m.id AS memoryId,m.revision,m.text
    FROM memories m JOIN tasks t ON t.id=m.source_session_id AND m.scope_ref=t.project_id
    WHERE t.project_id=? AND m.scope='project' AND m.state='active' AND m.purge_pending=0
    AND (t.id=? OR EXISTS (SELECT 1 FROM memory_uses u WHERE u.session_id=? AND u.memory_id=m.id AND u.revision=m.revision))
    ${lineage} ORDER BY m.updated_at DESC,m.id LIMIT 40`, projectId, taskId, taskId);
  const results: ProjectMemoryTrail[] = [];
  for (const lesson of lessons) {
    if (enterprise && !enterprise.canRead(lesson.taskId)) continue;
    const { memoryId, revision } = lesson;
    if (taskId !== lesson.taskId) {
      const current = db.get<Use>(use + ' AND t.id=?', memoryId, revision, projectId, taskId);
      if (!current || !describes(lesson, current, enterprise)) continue;
    }
    const uses = db.all<Use>(use + ` AND t.id<>? AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id
      ORDER BY u.at DESC,t.id DESC LIMIT 10`, memoryId, revision, projectId, lesson.taskId);
    const recent: TrailTask[] = [];
    for (const receipt of uses) {
      if (describes(lesson, receipt, enterprise)) recent.push(link(receipt));
      if (recent.length === 5) break;
    }
    const trail = ProjectMemoryTrail.safeParse({ memoryId, revision, source: link(lesson), recent });
    if (trail.success) results.push(trail.data);
  }
  return results;
}
