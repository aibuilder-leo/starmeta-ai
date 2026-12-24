import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, type CallerContext, type ProjectRole } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { sanitizeEvidenceText } from '../evidence-text';
import type { MemoryRow } from '../knowledge-store';
import type { ProjectAccess } from './ports';

export type GrowthMemoryRow = MemoryRow & { origin_project_id: string | null };

/**
 * 来源可信：手写，或有审阅来源，或有复盘来源。`m` 为 memories 别名；v15 起使用，
 * 三处查询与 v15 的 FTS 触发器共用同一段条件。
 */
export const TRUSTED_MEMORY_SOURCE = `(m.source_kind='manual'
  OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=m.origin_project_id)
  OR EXISTS(SELECT 1 FROM p1_retrospective_sources rs WHERE rs.memory_id=m.id AND rs.project_id=m.origin_project_id))`;

export function growthText(raw: string): string {
  return sanitizeEvidenceText(raw, { maxBytes: 2000 }).text.trim().slice(0, 500);
}

export function growthTerms(input: string): string[] {
  const normalized = input.toLowerCase();
  const terms = new Set<string>();
  for (const chunk of normalized.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []) {
    if (!/\p{Script=Han}/u.test(chunk)) {
      if (chunk.length > 1) terms.add(chunk);
      continue;
    }
    const letters = Array.from(chunk);
    for (let i = 1; i < letters.length; i += 1) terms.add(letters[i - 1]! + letters[i]!);
  }
  return [...terms];
}

export function projectRole(access: ProjectAccess, caller: CallerContext, projectId: string, roles: readonly ProjectRole[]): ProjectRole {
  const { role } = access.require(caller, 'read', { kind: 'project', projectId });
  if (caller.kind !== 'user' || !roles.includes(role)) throw new RdError(ErrorCodes.forbidden, '当前身份无权处理项目经验');
  return role;
}

export function growthMemory(db: Db, projectId: string, memoryId: string): GrowthMemoryRow {
  const memory = db.get<GrowthMemoryRow>(`SELECT * FROM memories WHERE id=? AND origin_project_id=?
    AND (scope='employee' OR (scope='project' AND scope_ref=origin_project_id))`, memoryId, projectId);
  if (!memory) throw new RdError(ErrorCodes.not_found, '记忆不存在或不可见');
  return memory;
}

export interface GrowthActivity {
  projectId: string;
  employeeId: string | null;
  memoryId: string;
  revision: number;
  taskId: string | null;
  kind: string;
  at: string;
}

export function recordGrowthActivity(db: Db, entry: GrowthActivity): void {
  db.run(`INSERT INTO p1_growth_activity(id,project_id,employee_id,memory_id,revision,task_id,kind,at) VALUES (?,?,?,?,?,?,?,?)`,
    'growth_' + randomUUID(), entry.projectId, entry.employeeId, entry.memoryId, entry.revision, entry.taskId, entry.kind, entry.at);
}

export function memoryEmployee(db: Db, memory: GrowthMemoryRow): string | null {
  if (memory.scope === 'employee') return memory.scope_ref;
  if (!memory.source_session_id) return db.get<{ employee_id: string }>(
    "SELECT employee_id FROM p1_growth_activity WHERE project_id=? AND memory_id=? AND kind='memory.proposed'",
    memory.origin_project_id, memory.id)?.employee_id ?? null;
  return db.get<{ employee_id: string }>('SELECT employee_id FROM tasks WHERE id=? AND project_id=?', memory.source_session_id, memory.origin_project_id)?.employee_id ?? null;
}
