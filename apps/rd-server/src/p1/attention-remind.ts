import { issueApprovalCard } from './wps-cards';
import { randomUUID } from 'node:crypto';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { P1Attention } from './attention';
import type { ProjectIntegrationPort } from './ports';
import { ProjectAccessError, recordP1Audit, type SqliteProjectAccess } from './project-access';

export const REMIND_INTERVAL_MS = 30 * 60_000;
const kindText = { gate: '高风险操作待审批', review: '成果待审阅', question: '有问题待回答', publish: '发布结果待核对', failed: '工作项失败待处理' } as const;

export interface RemindResult { recipients: number; deduplicated: boolean; remindedAt: string; nextAllowedAt: string }

/** 提醒可处理人（T14）：经发件箱向已核验 WPS 收件身份的处理人发卡片，同一次等待 30 分钟内只发一次。 */
export class P1AttentionRemind {
  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly port: ProjectIntegrationPort,
    private readonly attention: () => P1Attention, private readonly now: () => Date = () => new Date()) {
    db.exec(`CREATE TABLE IF NOT EXISTS p1_attention_reminders (
      task_id TEXT NOT NULL REFERENCES tasks(id), since TEXT NOT NULL, reminded_at TEXT NOT NULL, recipients INTEGER NOT NULL,
      actor_id TEXT NOT NULL, PRIMARY KEY(task_id, since))`);
  }

  /** 项目已连接 WPS 卡片时才提供提醒。 */
  available(projectId: string): boolean {
    try { return this.port.readBinding(this.db, { kind: 'wps', projectId })?.view.state === 'ready'; } catch { return false; }
  }

  remind(caller: CallerContext, taskId: string): RemindResult {
    const task = this.access.task(taskId);
    this.access.require(caller, 'read', { projectId: task.project_id, kind: 'task', taskId: task.id });
    if (!this.available(task.project_id)) throw new ProjectAccessError('not_found');
    const handling = this.attention().forTask(caller, task.id);
    if (!handling || handling.actionableByMe) throw new ProjectAccessError('validation');
    const now = this.now();
    const previous = this.db.get<{ reminded_at: string; recipients: number }>(
      'SELECT reminded_at, recipients FROM p1_attention_reminders WHERE task_id=? AND since=?', task.id, handling.since);
    if (previous && now.getTime() - Date.parse(previous.reminded_at) < REMIND_INTERVAL_MS) {
      return { recipients: previous.recipients, deduplicated: true, remindedAt: previous.reminded_at,
        nextAllowedAt: new Date(Date.parse(previous.reminded_at) + REMIND_INTERVAL_MS).toISOString() };
    }
    const wps = this.port.readBinding(this.db, { kind: 'wps', projectId: task.project_id })?.view;
    const tenantId = wps && 'tenantId' in wps ? wps.tenantId : undefined;
    const meta = this.db.get<{ public_number: string | null }>('SELECT public_number FROM tasks WHERE id=?', task.id);
    const number = meta?.public_number ?? task.id;
    const at = now.toISOString();
    let recipients = 0;
    for (const handler of handling.handlers) {
      let member;
      try { member = this.port.readBinding(this.db, { kind: 'wps_member', projectId: task.project_id, userId: handler.userId }); } catch { continue; }
      if (member?.view.state !== 'verified' || !('wpsUserId' in member.view) || member.view.tenantId !== tenantId
        || member.wpsBindingVersion !== wps?.version) continue;
      const approval = issueApprovalCard(this.db, task.id, handling.kind, handler.userId, wps!.version, now.getTime());
      // 卡片只含平台生成的一句话与链接，不带用户输入原文。
      this.db.run(`INSERT OR IGNORE INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,attempts,next_attempt_at,created_at,updated_at)
        VALUES(?,'im_wps',?,'attention.remind',?,?,?,'pending',0,?,?,?)`, 'out_' + randomUUID(), task.id,
      JSON.stringify({ tenantId, wpsUserId: member.view.wpsUserId }),
      JSON.stringify({ ...(approval ? { approval } : {}), kind: 'attention.remind', summary: `${number} ${kindText[handling.kind]}，请到星伴处理`, path: `/#/v3/w/${encodeURIComponent(number)}` }),
      `remind:${task.id}:${handling.since}:${handler.userId}:${at}`, at, at, at);
      recipients += 1;
    }
    this.db.run(`INSERT INTO p1_attention_reminders(task_id, since, reminded_at, recipients, actor_id) VALUES (?,?,?,?,?)
      ON CONFLICT(task_id, since) DO UPDATE SET reminded_at=excluded.reminded_at, recipients=excluded.recipients, actor_id=excluded.actor_id`,
    task.id, handling.since, at, recipients, caller.subjectId);
    recordP1Audit(this.db, caller, { projectId: task.project_id, taskId: task.id, action: 'p1.attention_remind', targetType: 'task',
      targetId: task.id, summary: `提醒 ${recipients} 名处理人：${kindText[handling.kind]}` }, at);
    return { recipients, deduplicated: false, remindedAt: at, nextAllowedAt: new Date(now.getTime() + REMIND_INTERVAL_MS).toISOString() };
  }
}
