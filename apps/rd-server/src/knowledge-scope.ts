import { ErrorCodes, RdError, memorySetHash, skillSetHash } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from './db';
import type { FrozenMemory, FrozenSkill, KnowledgeStore } from './knowledge-store';
import { canReadEmployeeProject, trustedMemorySourceFilter } from './knowledge-access';

export interface TaskSnapshotRow {
  id: string;
  project_id: string;
  employee_id: string;
  template_id: string;
  root_task_id: string | null;
  goal: string;
  state: string;
  plan_version_id: string | null;
  memory_set_json: string;
  memory_set_hash: string | null;
  skill_set_json: string;
  skill_set_hash: string | null;
}

export function findKnowledgeTask(db: Db, id: string): TaskSnapshotRow | undefined {
  const row = db.get<TaskSnapshotRow>(`
    SELECT t.id,t.project_id,t.employee_id,e.template_id,t.root_task_id,t.goal,t.state,t.plan_version_id,t.memory_set_json,
      t.memory_set_hash,t.skill_set_json,t.skill_set_hash
    FROM tasks t JOIN employees e ON e.id=t.employee_id AND e.state='ready'
    JOIN employee_projects p ON p.project_id=t.project_id AND p.employee_id=t.employee_id AND p.status='ready' WHERE t.id=?`, id);
  if (!row || !canReadEmployeeProject(db, row.employee_id, row.project_id)) return;
  // A newly inserted P1 child inherits its responsible user after the freeze. Its root is checked separately.
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_project_members'") && db.get(`
    SELECT 1 FROM tasks t WHERE t.id=? AND (t.created_by_user_id IS NOT NULL OR t.responsible_user_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM p1_project_members m WHERE m.project_id=t.project_id AND m.user_id=t.responsible_user_id)`, id)) return;
  if (row.root_task_id && row.root_task_id !== row.id && db.get(`
    SELECT 1 FROM tasks r WHERE r.id=? AND r.employee_id<>?
      AND EXISTS (SELECT 1 FROM team_members m WHERE m.root_task_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.root_task_id=r.id AND m.employee_id=? AND m.state!='left'
        AND (m.member_task_id IS NULL OR m.member_task_id=?))`, row.root_task_id, row.employee_id, row.employee_id, row.id)) return;
  return row;
}

export function knowledgeTask(db: Db, id: string): TaskSnapshotRow {
  const row = findKnowledgeTask(db, id);
  if (!row) throw new RdError(ErrorCodes.not_found, '工作项不存在或员工未绑定该项目');
  return row;
}

export function knowledgeRoot(db: Db, row: TaskSnapshotRow): TaskSnapshotRow | undefined {
  if (!row.root_task_id || row.root_task_id === row.id) return row;
  const root = findKnowledgeTask(db, row.root_task_id);
  if (root && root.project_id === row.project_id && (root.root_task_id ?? root.id) === root.id) return root;
}

/** An employee ID alone never proves that a lesson belongs to this project. */
export function employeeMemoryProjectFilter(db: Db): string {
  const source = 'SELECT 1 FROM tasks t WHERE t.id=m.source_session_id AND t.employee_id=m.scope_ref AND t.project_id=';
  return db.get("SELECT 1 FROM pragma_table_info('memories') WHERE name='origin_project_id'")
    ? `m.origin_project_id=? AND (m.source_session_id IS NULL OR EXISTS(${source}m.origin_project_id))`
    : `EXISTS(${source}?)`;
}

export function activeSkills(knowledge: KnowledgeStore, row: TaskSnapshotRow): FrozenSkill[] {
  const selected = new Map<string, FrozenSkill>();
  for (const skill of knowledge.installed()) {
    if (skill.scope !== 'global' && !(skill.scope === 'project' && skill.scope_ref === row.project_id) &&
        !(skill.scope === 'engineer_config' && skill.scope_ref === row.template_id)) continue;
    selected.set(`${skill.skill_id}:${skill.version}:${skill.content_hash}`,
      { skillId: skill.skill_id, version: skill.version, contentHash: skill.content_hash, source: skill.source });
  }
  return [...selected.values()];
}

export function inheritedSkills(knowledge: KnowledgeStore, row: TaskSnapshotRow, root: TaskSnapshotRow, skills: FrozenSkill[]): FrozenSkill[] {
  if (row.employee_id === root.employee_id) return skills;
  const eligible = activeSkills(knowledge, row);
  return skills.filter(item => eligible.some(skill => skill.skillId === item.skillId && skill.version === item.version &&
    skill.contentHash === item.contentHash && skill.source === item.source));
}

/** A child may only narrow its parent's selection. Keep the frozen revision for an in-scope correction. */
export function scopedEntries(db: Db, row: TaskSnapshotRow, source: TaskSnapshotRow, entries: FrozenMemory[], growth: boolean): FrozenMemory[] {
  if (row.project_id !== source.project_id) return [];
  const employeeProject = employeeMemoryProjectFilter(db);
  const trusted = trustedMemorySourceFilter(db);
  return entries.filter((entry) => Boolean(db.get(`
    SELECT m.id FROM memories m
    JOIN memory_revisions r ON r.memory_id=m.id AND r.revision=? AND r.scope=m.scope AND r.scope_ref IS m.scope_ref AND r.text=?
    JOIN memory_uses u ON u.memory_id=r.memory_id AND u.revision=r.revision AND u.session_id=?
    WHERE m.id=? AND m.state='active' AND m.purge_pending=0 AND m.scope=?
      AND ((m.scope='project' AND m.scope_ref=?) OR (m.scope='employee' AND m.scope_ref=? AND ?=? AND ${employeeProject})
        ${growth ? '' : "OR (m.scope='global' AND m.scope_ref IS NULL)"})
      AND ${trusted} ${growth ? 'AND m.origin_project_id=?' : ''}`,
  entry.revision, entry.text, source.id, entry.id, entry.scope, row.project_id, row.employee_id, row.employee_id, source.employee_id,
  row.project_id, ...(growth ? [row.project_id] : []))));
}

const memories = z.array(z.strictObject({
  id: z.string().min(1), revision: z.number().int().positive(), scope: z.enum(['global', 'project', 'employee']), text: z.string().max(500),
})).max(20);
const skills = z.array(z.strictObject({
  skillId: z.string(), version: z.string(), contentHash: z.string(), source: z.enum(['catalog', 'local']),
}));

export function readKnowledgeSnapshot(row: TaskSnapshotRow, growth: boolean) {
  try {
    const entries = memories.parse(JSON.parse(row.memory_set_json));
    const installed = skills.parse(JSON.parse(row.skill_set_json));
    const digest = memorySetHash(entries);
    const skillsDigest = skillSetHash(installed);
    if ((!growth || entries.every(item => item.scope !== 'global')) && digest === row.memory_set_hash && skillsDigest === row.skill_set_hash)
      return { memories: entries, memorySetHash: digest, skills: installed, skillSetHash: skillsDigest };
  } catch { /* A malformed historical snapshot must not be replaced with fresh data. */ }
  throw new RdError(ErrorCodes.conflict, '已冻结的工作项记忆或技能摘要不一致');
}

export function markedSnapshot(db: Db, row: TaskSnapshotRow) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_growth_freezes'")) return;
  const marker = db.get<{ project_id: string; root_task_id: string }>(
    'SELECT project_id,root_task_id FROM p1_growth_freezes WHERE task_id=?', row.id);
  if (!marker) return;
  if (marker.project_id !== row.project_id || marker.root_task_id !== (row.root_task_id ?? row.id))
    throw new RdError(ErrorCodes.conflict, '工作项目记忆归属已变化');
  return readKnowledgeSnapshot(row, true);
}

/** Preserve the root's attribution format when a generic dispatcher creates a child. */
export function saveKnowledgeSnapshot(db: Db, knowledge: KnowledgeStore, row: TaskSnapshotRow,
  memories: FrozenMemory[], skills: FrozenSkill[], at: string, growth: boolean) {
  const snapshot = { memories, memorySetHash: memorySetHash(memories), skills, skillSetHash: skillSetHash(skills) };
  const save = () => {
    if (growth) {
      if (row.state !== 'queued') throw new RdError(ErrorCodes.conflict, '不能覆盖已经开始的工作项快照');
      db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES (?,?,?)',
        row.id, row.project_id, row.root_task_id ?? row.id);
    }
    for (const item of memories) knowledge.recordSelection(row.id, item, at);
    db.run('UPDATE tasks SET memory_set_json=?,memory_set_hash=?,skill_set_json=?,skill_set_hash=? WHERE id=?',
      JSON.stringify(memories), snapshot.memorySetHash, JSON.stringify(skills), snapshot.skillSetHash, row.id);
    return snapshot;
  };
  return db.raw.isTransaction ? save() : db.tx(save);
}
