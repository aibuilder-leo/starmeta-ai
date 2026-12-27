import { z } from 'zod';
import { RepositoryPath } from './evidence';

const laneKey = z.string().regex(/^[a-z][a-z0-9-]{1,19}$/);
export const ParallelPlan = z.strictObject({
  reason: z.string().trim().min(1).max(200),
  lanes: z.array(z.strictObject({
    key: laneKey, subject: z.string().trim().min(1).max(80),
    writeScopes: z.array(RepositoryPath).min(1).max(10), ownerEmployeeId: z.string().min(1),
    dependsOn: z.array(laneKey).max(3).default([]),
  })).min(2).max(3),
});
export type ParallelPlan = z.infer<typeof ParallelPlan>;
// A group may ask a single specialist to implement part of a lead's request.
export const GroupDelegationPlan = ParallelPlan.extend({ lanes: z.array(ParallelPlan.shape.lanes.element).min(1).max(3) });

export const ParallelLaneView = z.strictObject({
  key: laneKey, subject: z.string(), teamTaskId: z.string(), childTaskId: z.string().nullable(), ownerEmployeeId: z.string(),
  state: z.enum(['queued','running','waiting','done','failed','cancelled']),
  progress: z.strictObject({ done: z.number().int().nonnegative(), total: z.number().int().positive() }).nullable(),
  currentStep: z.string().nullable(),
});
export const ParallelView = z.strictObject({
  reason: z.string(), lanes: z.array(ParallelLaneView), state: z.enum(['running','integrating','conflict','done','paused']),
  pausedReason: z.string().nullable(),
});
export type ParallelView = z.infer<typeof ParallelView>;


export const TeamRole = z.enum(['lead', 'member']);
export type TeamRole = z.infer<typeof TeamRole>;

export const TeamMember = z.object({
  employeeId: z.string().min(1),
  role: TeamRole,
  memberSessionId: z.string().nullable(),
  state: z.enum(['invited', 'working', 'idle', 'left']),
}).strict();
export type TeamMember = z.infer<typeof TeamMember>;

export const TeamTask = z.object({
  id: z.string().min(1),
  key: z.string().regex(/^T\d{1,3}$/),
  subject: z.string().max(200),
  description: z.string().max(2000),
  ownerEmployeeId: z.string().nullable(),
  state: z.enum(['todo', 'doing', 'done']),
  blockedBy: z.array(z.string()),
  writeScopes: z.array(z.string()).max(20),
  kind: z.enum(['build', 'review', 'test', 'other']),
  revision: z.number().int().positive(),
}).strict();
export type TeamTask = z.infer<typeof TeamTask>;

/** Only a pending task with all dependencies complete is ready. No execution permission is implied. */
export const TeamTaskView = TeamTask.extend({
  ready: z.boolean(),
  writeScopeWarnings: z.array(z.string()),
});
export type TeamTaskView = z.infer<typeof TeamTaskView>;

export const TeamHandoff = z.object({
  id: z.string().min(1),
  fromEmployeeId: z.string().min(1),
  toEmployeeId: z.string().min(1),
  text: z.string().max(1000),
  ref: z.string().max(100).nullable(),
  at: z.string().datetime(),
}).strict();
export type TeamHandoff = z.infer<typeof TeamHandoff>;

export const TeamTimelineQuery = z.object({
  after: z.string().max(200).optional(),
  before: z.string().max(200).optional(),
  view: z.enum(['conversation', 'work']).default('conversation'),
}).refine(q => !(q.before && q.after));

export type TeamTimelineActor = { kind: 'user' } | { kind: 'employee'; id: string; name: string } | { kind: 'platform' };
export interface TeamTimelineItem {
  id: string; at: string; actor: TeamTimelineActor;
  supplement?: 'note' | 'pending_scope' | 'approved_scope' | 'rework';
  kind: 'request' | 'message' | 'plan' | 'gate' | 'decision' | 'delivery' | 'review' | 'question' | 'handoff' | 'failure' | 'status' | 'activity';
  text: string; taskId: string; publicNumber: string;
  /** Only a recorded point-to-point handoff has a recipient. */
  recipientEmployeeId?: string;
}

export const SetTeamBody = z.object({
  expectedVersion: z.number().int().positive(),
  memberEmployeeIds: z.array(z.string().min(1)).max(3),
}).strict();
export type SetTeamBody = z.infer<typeof SetTeamBody>;

const TEAM_ISSUE_CODES = ['write_scope_overlap', 'dependency_cycle', 'unknown_blocked_by', 'reviewer_is_owner', 'duplicate_key'] as const;

/** 写入范围按仓库相对路径前缀比较：`src` 覆盖 `src/a`，末尾 `/**` 与 `/` 等价。 */
function normalizeWriteScope(scope: string): string {
  const withoutGlob = scope.endsWith('/**') ? scope.slice(0, -3) : scope;
  return withoutGlob.replace(/\/+$/, '');
}

function writeScopesOverlap(left: string, right: string): boolean {
  const a = normalizeWriteScope(left);
  const b = normalizeWriteScope(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * 团队任务板校验（技术方案 7.6）：写入范围不能重叠、依赖无环、依赖必须是已知任务、
 * 复核人不能是被复核 build 任务的负责人，任务 key 唯一。返回稳定的问题代码数组，
 * 空数组表示通过；调用方按固定顺序展示，不依赖遍历顺序。
 */
export function teamTaskIssues(tasks: TeamTask[]): string[] {
  const found = new Set<string>();
  const byId = new Map<string, TeamTask>();
  const keys = new Set<string>();
  for (const task of tasks) {
    if (keys.has(task.key)) found.add('duplicate_key');
    keys.add(task.key);
    byId.set(task.id, task);
  }
  tasks.forEach((left, index) => {
    for (const right of tasks.slice(index + 1)) {
      if (left.writeScopes.some((scope) => right.writeScopes.some((other) => writeScopesOverlap(scope, other)))) {
        found.add('write_scope_overlap');
      }
    }
  });
  for (const task of tasks) {
    for (const dependencyId of task.blockedBy) {
      if (!byId.has(dependencyId)) found.add('unknown_blocked_by');
    }
  }
  // 未知依赖已单独报告，不参与环判断；三色 DFS 用显式栈，避免任务数大时爆栈。
  const dependencies = new Map<string, string[]>();
  for (const task of tasks) dependencies.set(task.id, task.blockedBy.filter((id) => byId.has(id)));
  const color = new Map<string, 1 | 2>();
  const visit = (startId: string): boolean => {
    const stack: { id: string; next: number }[] = [{ id: startId, next: 0 }];
    color.set(startId, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (!frame) break;
      const pending = dependencies.get(frame.id) ?? [];
      if (frame.next >= pending.length) {
        color.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const dependencyId = pending[frame.next];
      frame.next += 1;
      if (dependencyId === undefined) continue;
      const state = color.get(dependencyId);
      if (state === 1) return true;
      if (state === 2) continue;
      color.set(dependencyId, 1);
      stack.push({ id: dependencyId, next: 0 });
    }
    return false;
  };
  for (const task of tasks) {
    if ((color.get(task.id) ?? 0) !== 0) continue;
    if (visit(task.id)) {
      found.add('dependency_cycle');
      break;
    }
  }
  for (const task of tasks) {
    if (task.kind !== 'review' && task.kind !== 'test') continue;
    if (task.ownerEmployeeId === null) continue;
    for (const dependencyId of task.blockedBy) {
      const dependency = byId.get(dependencyId);
      if (dependency?.kind === 'build' && dependency.ownerEmployeeId === task.ownerEmployeeId) {
        found.add('reviewer_is_owner');
      }
    }
  }
  return [...TEAM_ISSUE_CODES].filter((code) => found.has(code));
}
