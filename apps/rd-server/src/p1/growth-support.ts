import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, type CallerContext, type ProjectRole } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { sanitizeEvidenceText } from '../evidence-text';
import type { MemoryRow } from '../knowledge-store';
import type { ProjectAccess } from './ports';
import { canReadEmployeeProject } from './employee-project-permissions';

export type GrowthMemoryRow = MemoryRow & { origin_project_id: string | null };

export function canUseGrowth(db: Db, projectId: string, employeeId: string) {
  return canReadEmployeeProject(db, employeeId, projectId) && Boolean(db.get(`
    SELECT 1 FROM employee_projects ep JOIN employees e ON e.id=ep.employee_id
    WHERE ep.project_id=? AND e.id=? AND ep.status='ready' AND e.state='ready'`, projectId, employeeId));
}

export { TRUSTED_MEMORY_SOURCE } from '../knowledge-access';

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
