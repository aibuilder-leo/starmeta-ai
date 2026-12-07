import { AttentionHandlers, type CallerContext, type ProjectAction, type ProjectAccessResource, type ProjectRole } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { SqliteProjectAccess } from './project-access';

type Member = { userId: string; issuer: string; displayName: string; role: ProjectRole };
type TaskFacts = { id: string; project_id: string; state: string; wait_reason: string | null; updated_at: string; created_by_user_id: string | null; responsible_user_id: string | null };

const MAX_HANDLERS = 20;
export const MAX_ATTENTION_ITEMS = 100;

/**
 * 计算待处理事项的可处理人。角色规则只在 `SqliteProjectAccess` 中：这里对项目成员逐个调用 `allows`，
 * 不比较角色名。一个实例只用于一次请求，项目成员在实例内缓存。
 */
export class P1Attention {
  private readonly members = new Map<string, Member[]>();

  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess) {}

  private projectMembers(projectId: string): Member[] {
    let members = this.members.get(projectId);
    if (!members) {
      members = this.db.all<Member>(`SELECT m.user_id AS userId, u.issuer, COALESCE(u.display_name, '') AS displayName, m.role
        FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id WHERE m.project_id=? ORDER BY m.role, u.display_name, m.user_id`, projectId);
      this.members.set(projectId, members);
    }
    return members;
  }

  forTask(caller: CallerContext, taskId: string): AttentionHandlers | undefined {
    const task = this.db.get<TaskFacts>(`SELECT id, project_id, state, wait_reason, updated_at, created_by_user_id, responsible_user_id
      FROM tasks WHERE id=?`, taskId);
    if (!task) return undefined;
    const pending = this.pendingOf(task);
    if (!pending) return undefined;
    const resource: ProjectAccessResource = { projectId: task.project_id, kind: pending.kind === 'gate' ? 'gate' : 'task', taskId: task.id,
      ...(pending.gateId ? { resourceId: pending.gateId } : {}) };
    const can = (who: CallerContext) => this.access.allows(who, pending.action, resource);
    const handlers = this.projectMembers(task.project_id)
      .filter((member) => can({ kind: 'user', subjectId: member.userId, issuer: member.issuer, traceId: caller.traceId }))
      .slice(0, MAX_HANDLERS).map(({ userId, displayName, role }) => ({ userId, displayName, role }));
    const actionableByMe = can(caller);
    const reason = actionableByMe ? undefined
      : pending.kind === 'gate' && pending.initiator === caller.subjectId ? 'initiator_cannot_approve' as const
        : pending.action === 'operate_task' || (pending.action === 'decide_delivery' && task.responsible_user_id) ? 'responsible_only' as const
          : 'role_required' as const;
    return AttentionHandlers.parse({ kind: pending.kind, since: new Date(pending.since).toISOString(), actionableByMe, handlers, ...(reason ? { reason } : {}) });
  }

  private pendingOf(task: TaskFacts): { kind: AttentionHandlers['kind']; action: ProjectAction; since: string; gateId?: string; initiator?: string | null } | undefined {
    const opened = (type: string) => this.db.get<{ created_at: string }>(
      "SELECT created_at FROM human_requests WHERE task_id=? AND type=? AND status='open' ORDER BY created_at DESC LIMIT 1", task.id, type)?.created_at;
    if (task.state === 'waiting' && task.wait_reason === 'gate') {
      const gate = this.db.get<{ id: string; created_at: string; initiator_user_id: string | null }>(
        "SELECT id, created_at, initiator_user_id FROM gates WHERE session_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1", task.id);
      if (!gate) return undefined;
      return { kind: 'gate', action: 'approve_gate', since: gate.created_at, gateId: gate.id, initiator: gate.initiator_user_id ?? task.created_by_user_id };
    }
    if (task.state === 'review' || (task.state === 'waiting' && task.wait_reason === 'review')) {
      return { kind: 'review', action: 'decide_delivery', since: opened('review') ?? task.updated_at };
    }
    if (task.state === 'waiting' && (task.wait_reason === 'question' || task.wait_reason === 'publish')) {
      return { kind: task.wait_reason, action: 'operate_task', since: opened(task.wait_reason) ?? task.updated_at };
    }
    if (task.state === 'failed') return { kind: 'failed', action: 'operate_task', since: task.updated_at };
    return undefined;
  }
}
