import { ErrorCodes, RdError, canonicalJson, sha256, skillSetHash, type MemoryRecord } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import type { FrozenMemory, FrozenSkill, KnowledgeStore } from '../knowledge-store';

const memoryList = z.array(z.strictObject({
  id: z.string().min(1), revision: z.number().int().positive(), scope: z.enum(['project', 'employee']), text: z.string().max(500),
})).max(20);
const skillList = z.array(z.strictObject({
  skillId: z.string(), version: z.string(), contentHash: z.string(), source: z.enum(['catalog', 'local']),
}));

interface TaskSnapshotRow {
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
interface FrozenContext {
  memories: FrozenMemory[];
  memorySetHash: string;
  skills: FrozenSkill[];
  skillSetHash: string;
}
interface SelectorInput { projectId: string; employeeId: string; goal: string; paths: string[]; publishedPlan?: string }

function memoryDigest(memories: FrozenMemory[]): string {
  return sha256(canonicalJson(memories.map(({ id, revision }) => ({ id, revision })).sort((a, b) => a.id.localeCompare(b.id))));
}

function findTask(db: Db, id: string): TaskSnapshotRow | undefined {
  return db.get<TaskSnapshotRow>(`
    SELECT t.id,t.project_id,t.employee_id,e.template_id,t.root_task_id,t.goal,t.state,t.plan_version_id,t.memory_set_json,
      t.memory_set_hash,t.skill_set_json,t.skill_set_hash
    FROM tasks t JOIN employees e ON e.id=t.employee_id
    JOIN employee_projects p ON p.project_id=t.project_id AND p.employee_id=t.employee_id WHERE t.id=?`, id);
}

function task(db: Db, id: string): TaskSnapshotRow {
  const row = findTask(db, id);
  if (!row) throw new RdError(ErrorCodes.not_found, '工作项不存在或员工未绑定该项目');
  return row;
}

function sealed(db: Db, row: TaskSnapshotRow): FrozenContext | undefined {
  const marker = db.get<{ project_id: string; root_task_id: string }>(
    'SELECT project_id,root_task_id FROM p1_growth_freezes WHERE task_id=?', row.id);
  if (!marker) return undefined;
  if (marker.project_id !== row.project_id || marker.root_task_id !== (row.root_task_id ?? row.id)) {
    throw new RdError(ErrorCodes.conflict, '工作项目记忆归属已变化');
  }
  try {
    const memories = memoryList.parse(JSON.parse(row.memory_set_json));
    const skills = skillList.parse(JSON.parse(row.skill_set_json));
    const memorySetHash = memoryDigest(memories);
    const frozenSkillsHash = skillSetHash(skills);
    if (memorySetHash === row.memory_set_hash && frozenSkillsHash === row.skill_set_hash) {
      return { memories, memorySetHash, skills, skillSetHash: frozenSkillsHash };
    }
  } catch { /* A malformed historical snapshot is never replaced with fresh data. */ }
  throw new RdError(ErrorCodes.conflict, '已冻结的工作项记忆或技能摘要不一致');
}

function textArray(value: string): string[] {
  return z.array(z.string()).parse(JSON.parse(value));
}

function inputs(db: Db, row: TaskSnapshotRow): SelectorInput {
  const scope = { projectId: row.project_id, employeeId: row.employee_id, goal: row.goal };
  const plan = db.get<{ goal: string; allowed_paths_json: string; stages_json: string; acceptance_json: string }>(`
    SELECT goal,allowed_paths_json,stages_json,acceptance_json FROM plan_versions WHERE id=? AND task_id=? AND status='published'`,
  row.plan_version_id, row.id);
  if (!plan) return { ...scope, paths: [] };
  try {
    const stages = z.array(z.object({ title: z.string().optional(), name: z.string().optional(), detail: z.string().optional() }))
      .parse(JSON.parse(plan.stages_json));
    const publishedPlan = [plan.goal, ...stages.flatMap(({ title, name, detail }) => [title ?? name, detail]),
      ...textArray(plan.acceptance_json)].join(' ');
    return { ...scope, paths: textArray(plan.allowed_paths_json), publishedPlan };
  } catch {
    throw new RdError(ErrorCodes.conflict, '已公示计划的记忆检索字段不完整');
  }
}

function activeSkills(knowledge: KnowledgeStore, row: TaskSnapshotRow): FrozenSkill[] {
  const selected = new Map<string, FrozenSkill>();
  for (const skill of knowledge.installed()) {
    if (skill.scope !== 'global' && !(skill.scope === 'project' && skill.scope_ref === row.project_id) &&
        !(skill.scope === 'engineer_config' && skill.scope_ref === row.template_id)) continue;
    selected.set(`${skill.skill_id}:${skill.version}:${skill.content_hash}`,
      { skillId: skill.skill_id, version: skill.version, contentHash: skill.content_hash, source: skill.source });
  }
  return [...selected.values()];
}

function scopedEntries(db: Db, row: TaskSnapshotRow, source: TaskSnapshotRow, entries: FrozenMemory[]): FrozenMemory[] {
  return entries.filter((entry) => Boolean(db.get(`
    SELECT m.id FROM memories m
    JOIN memory_revisions r ON r.memory_id=m.id AND r.revision=? AND r.scope=m.scope AND r.scope_ref=m.scope_ref AND r.text=?
    JOIN memory_uses u ON u.memory_id=r.memory_id AND u.revision=r.revision AND u.session_id=?
    WHERE m.id=? AND m.origin_project_id=? AND m.state='active' AND m.purge_pending=0 AND m.scope=?
      AND ((m.scope='project' AND m.scope_ref=?) OR (m.scope='employee' AND m.scope_ref=? AND ?=?))
      AND (m.source_kind='manual' OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=m.origin_project_id))`,
  entry.revision, entry.text, source.id, entry.id, row.project_id, entry.scope, row.project_id, row.employee_id, row.employee_id, source.employee_id)));
}

/** Used only after authorizing the task. A missing, legacy or inconsistent snapshot yields no memory text. */
export function visibleGrowthMemories(db: Db, taskId: string): FrozenMemory[] {
  const row = findTask(db, taskId);
  if (!row) return [];
  const root = row.root_task_id && row.root_task_id !== row.id ? findTask(db, row.root_task_id) : row;
  if (!root || root.project_id !== row.project_id || (root.root_task_id && root.root_task_id !== root.id)) return [];
  try {
    const snapshot = sealed(db, row);
    return snapshot ? scopedEntries(db, row, row, snapshot.memories) : [];
  } catch (error) {
    if (error instanceof RdError && error.code === ErrorCodes.conflict) return [];
    throw error;
  }
}

/** Replace the legacy combined freeze only for newly created work in an admitted P1 project. */
export function freezeGrowthTask(
  db: Db, knowledge: KnowledgeStore, taskId: string, select: (input: SelectorInput) => MemoryRecord[], now: () => string,
): FrozenContext {
  const freeze = () => {
    const row = task(db, taskId);
    const previous = sealed(db, row);
    if (previous) return previous;
    if (row.state !== 'queued' || row.memory_set_hash !== null || row.skill_set_hash !== null) {
      throw new RdError(ErrorCodes.conflict, '不能覆盖旧版或已经开始的工作项快照');
    }
    const rootId = row.root_task_id ?? row.id;
    let memories: FrozenMemory[];
    let skills: FrozenSkill[];
    if (rootId === row.id) {
      memories = memoryList.parse(select(inputs(db, row)).map(({ id, revision, scope, text }) => ({ id, revision, scope, text })));
      skills = activeSkills(knowledge, row);
    } else {
      const root = task(db, rootId);
      if (root.project_id !== row.project_id || (root.root_task_id !== null && root.root_task_id !== root.id)) {
        throw new RdError(ErrorCodes.not_found, '无法继承其他项目或非根工作项的记忆');
      }
      const snapshot = sealed(db, root);
      if (!snapshot) throw new RdError(ErrorCodes.conflict, '根工作项没有可信的项目记忆快照');
      memories = scopedEntries(db, row, root, snapshot.memories);
      skills = snapshot.skills;
    }
    const at = now();
    const memorySetHash = memoryDigest(memories);
    const frozenSkillsHash = skillSetHash(skills);
    db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES (?,?,?)', row.id, row.project_id, rootId);
    for (const entry of memories) {
      const inserted = db.run('INSERT OR IGNORE INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,?,?,?)',
        entry.id, entry.revision, row.id, at);
      if (inserted.changes) db.run('UPDATE memories SET use_count=use_count+1,last_used_at=? WHERE id=?', at, entry.id);
    }
    db.run('UPDATE tasks SET memory_set_json=?,memory_set_hash=?,skill_set_json=?,skill_set_hash=? WHERE id=?',
      JSON.stringify(memories), memorySetHash, JSON.stringify(skills), frozenSkillsHash, row.id);
    return { memories, memorySetHash, skills, skillSetHash: frozenSkillsHash };
  };
  return db.raw.isTransaction ? freeze() : db.tx(freeze);
}
