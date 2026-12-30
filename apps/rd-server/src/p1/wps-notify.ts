import { randomUUID } from 'node:crypto';
import { requestHash, WpsNotification, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { OutboxRow } from '../automation-store';
import type { Db } from '../db';
import { OutboxCancelledError, OutboxUnknownError, type OutboxChannel } from '../outbox';
import { P1Attention } from './attention';
import { SqliteProjectAccess } from './project-access';

type Notify = (caller: CallerContext, card: { summary: string; path: string },
  stillAllowed: () => boolean) => Promise<{ messageId: string }>;

const labels: Record<WpsNotification['kind'], string> = {
  gate: '请审批这项操作', review: '请验收这次交付', question: '有个问题需要你确认', publish: '请核对发布结果',
  failed: '执行失败，请查看原因', done: '已完成', partial: '已部分验收', cancelled: '已取消',
};

// Only this running pilot observes changes. The markers survive a restart between a task commit
// and the scheduler tick. A task already waiting at activation never generates a notification.
function watchTasks(db: Db, projectId: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p1_wps_notify_changes (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, since TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS p1_wps_notify_pending ON p1_wps_notify_changes(task_id) WHERE dirty=1;
    CREATE TEMP TABLE IF NOT EXISTS wps_notify_scope (project_id TEXT PRIMARY KEY);
    DELETE FROM wps_notify_scope;
  `);
  db.run('INSERT INTO wps_notify_scope VALUES (?)', projectId);
  const capture = `
    NEW.project_id IN (SELECT project_id FROM wps_notify_scope)
    AND NEW.state IN ('waiting','review','failed','done','partial','cancelled')
    BEGIN
      INSERT INTO p1_wps_notify_changes(task_id,since,dirty) VALUES(NEW.id,NEW.updated_at,1)
        ON CONFLICT(task_id) DO UPDATE SET since=excluded.since, revision=revision+1, dirty=1;
    END;`;
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS wps_notify_insert AFTER INSERT ON main.tasks WHEN ${capture}
    CREATE TEMP TRIGGER IF NOT EXISTS wps_notify_update AFTER UPDATE OF state,wait_reason,delivery_version ON main.tasks
      WHEN (OLD.state IS NOT NEW.state OR OLD.wait_reason IS NOT NEW.wait_reason OR OLD.delivery_version IS NOT NEW.delivery_version)
      AND ${capture}
  `);
}

export class WpsNotifications implements OutboxChannel {
  readonly name = 'wps_notify';
  private readonly access: SqliteProjectAccess;

  constructor(private readonly db: Db, private readonly projectId: string,
    private readonly members: () => CallerContext[], private readonly notify: Notify) {
    this.access = new SqliteProjectAccess(db);
    watchTasks(db, projectId);
  }

  private current(caller: CallerContext, taskId: string) {
    const projectId = this.projectId;
    if (caller.kind !== 'user' || !this.access.allows(caller, 'read', { projectId, kind: 'task', taskId })) return;
    const task = this.db.get<{
      public_number: string; state: string; parent_task_id: string | null; responsible_user_id: string | null;
      created_by_user_id: string | null; since: string; revision: number;
    }>(`SELECT t.public_number,t.state,t.parent_task_id,t.responsible_user_id,t.created_by_user_id,n.since,n.revision
      FROM tasks t JOIN p1_wps_notify_changes n ON n.task_id=t.id WHERE t.id=? AND t.project_id=?`, taskId, projectId);
    if (!task || !/^[a-z0-9_-]{1,100}$/iu.test(task.public_number)) return;
    let kind: WpsNotification['kind'];
    let since = task.since;
    if (task.state === 'done' || task.state === 'partial' || task.state === 'cancelled') {
      if (task.parent_task_id || (task.responsible_user_id ?? task.created_by_user_id) !== caller.subjectId ||
        !this.access.allows(caller, 'operate_task', { projectId, kind: 'task', taskId })) return;
      kind = task.state;
    } else {
      const pending = new P1Attention(this.db, this.access).forTask(caller, taskId);
      if (!pending?.actionableByMe) return;
      kind = pending.kind;
      if (kind !== 'failed') since = pending.since;
    }
    const notice = WpsNotification.parse({ taskId, userId: caller.subjectId, projectId, kind, since });
    // Two successive attempts can enter the same state in the same millisecond.
    const key = 'wps-notify:' + requestHash([caller.issuer, notice, task.revision]);
    return { notice, key, number: task.public_number };
  }

  poll(): void {
    const members = this.members();
    const now = new Date().toISOString();
    this.db.tx(() => {
      const changes = this.db.all<{ task_id: string }>(`UPDATE p1_wps_notify_changes SET dirty=0 WHERE task_id IN
        (SELECT task_id FROM p1_wps_notify_changes WHERE dirty=1 ORDER BY task_id LIMIT 50) RETURNING task_id`);
      for (const { task_id } of changes) {
        for (const caller of members) {
          const event = this.current(caller, task_id);
          if (!event) continue;
          this.db.run(`INSERT INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(dedupe_key) DO NOTHING`, 'out_' + randomUUID(), this.name,
          task_id, event.notice.kind, JSON.stringify({ userId: caller.subjectId }), JSON.stringify(event.notice), event.key, now, now);
        }
      }
    });
  }

  async send(row: OutboxRow): Promise<{ externalRef: string }> {
    let notice: WpsNotification;
    try { notice = WpsNotification.parse(JSON.parse(row.payload_json)); }
    catch { throw new OutboxCancelledError(); }
    const recipient = () => this.members().find((member) => member.kind === 'user' && member.subjectId === notice.userId);
    const caller = recipient();
    const event = caller && this.current(caller, notice.taskId);
    if (!caller || !event || event.key !== row.dedupe_key || notice.projectId !== this.projectId ||
      notice.taskId !== row.session_id || event.notice.kind !== notice.kind ||
      event.notice.since !== notice.since) throw new OutboxCancelledError();
    const stillAllowed = () => recipient()?.issuer === caller.issuer && this.current(caller, notice.taskId)?.key === row.dedupe_key;
    const result = await this.notify(caller, {
      summary: `${event.number} ${labels[event.notice.kind]}`, path: '/#/v3/w/' + encodeURIComponent(event.number),
    }, stillAllowed);
    return { externalRef: result.messageId };
  }

  async reconcile(): Promise<never> {
    // WPS has no receipt lookup by dedupe key. An unknown delivery is not safe to repeat.
    throw new OutboxUnknownError('wps_delivery_unknown');
  }
}
