import { ErrorCodes, RdError, type MemoryRecord } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import type { FrozenMemory, FrozenSkill, KnowledgeStore } from '../knowledge-store';
import { activeSkills, findKnowledgeTask, inheritedSkills, knowledgeRoot, knowledgeTask, markedSnapshot, saveKnowledgeSnapshot, scopedEntries,
  type TaskSnapshotRow } from '../knowledge-scope';

const memoryList = z.array(z.strictObject({
  id: z.string().min(1), revision: z.number().int().positive(), scope: z.enum(['project', 'employee']), text: z.string().max(500),
})).max(20);
interface FrozenContext {
  memories: FrozenMemory[];
  memorySetHash: string;
  skills: FrozenSkill[];
  skillSetHash: string;
}
interface SelectorInput { projectId: string; employeeId: string; goal: string; paths: string[]; publishedPlan?: string }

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

/** Used only after authorizing the task. A missing, legacy or inconsistent snapshot yields no memory text. */
export function visibleGrowthMemories(db: Db, taskId: string): FrozenMemory[] {
  const row = findKnowledgeTask(db, taskId);
  if (!row || !knowledgeRoot(db, row)) return [];
  try {
    const snapshot = markedSnapshot(db, row);
    return snapshot ? scopedEntries(db, row, row, snapshot.memories, true) : [];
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
    const row = knowledgeTask(db, taskId);
    const root = knowledgeRoot(db, row);
    if (!root) throw new RdError(ErrorCodes.not_found, '无法继承其他项目或非根工作项的记忆');
    const previous = markedSnapshot(db, row);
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
      const snapshot = markedSnapshot(db, root);
      if (!snapshot) throw new RdError(ErrorCodes.conflict, '根工作项没有可信的项目记忆快照');
      memories = scopedEntries(db, row, root, snapshot.memories, true);
      skills = inheritedSkills(knowledge, row, root, snapshot.skills);
    }
    return saveKnowledgeSnapshot(db, knowledge, row, memories, skills, now(), true);
  };
  return db.raw.isTransaction ? freeze() : db.tx(freeze);
}
