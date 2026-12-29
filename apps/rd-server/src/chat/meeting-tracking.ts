import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, requestHash, type MeetingFollow, type MeetingMember, type MeetingTracking } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { OutboxRow } from '../automation-store';
import { OutboxCancelledError, OutboxUnknownError, type OutboxChannel } from '../outbox';

export type MeetingActor = { userId: string; canEdit: boolean };
export type MeetingDirectory = (projectId: string) => MeetingMember[];
type Tracking = MeetingTracking & { taskVersion: string | null };
type Entry = Tracking & { id: string; projectId: string; noteId: string; host: string; text: string; version: number };

const fields = 't.user_id AS userId,t.phase,t.deadline,t.evidence,t.reason,t.updated_at AS updatedAt,t.task_version AS taskVersion';
const entries = `SELECT ${fields},a.id,a.project_id AS projectId,a.note_id AS noteId,n.created_by AS host,a.text,a.version
  FROM meeting_tracking t JOIN meeting_actions a ON a.id=t.action_id JOIN visible_meeting_notes n ON n.id=a.note_id`;
const channel = 'meeting_followup';
const hour = 3600_000;
const day = 24 * hour;
const clock = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short', hour12: false }).format(new Date(value));

export function tracking(db: Db, id: string) {
  return db.get<Tracking>(`SELECT ${fields} FROM meeting_tracking t WHERE action_id=?`, id);
}
export function visibleTracking(db: Db, id: string): MeetingTracking | undefined {
  const entry = tracking(db, id);
  if (!entry) return;
  const notice = db.get<{ state: string }>('SELECT state FROM outbox WHERE channel=? AND session_id=? ORDER BY rowid DESC LIMIT 1', channel, id);
  const state = notice?.state;
  const { userId, phase, deadline, evidence, reason, updatedAt } = entry;
  return { userId, phase, deadline, evidence, reason, updatedAt, ...(state ? { delivery: state === 'sent' || state === 'unknown' ? state :
    state === 'failed_final' ? 'failed' : 'pending' } : {}) };
}

const forbidden = () => new RdError(ErrorCodes.forbidden, '仅纪要发起人和指定负责人可以执行相应操作');
const conflict = () => new RdError(ErrorCodes.conflict, '行动项状态已变化，请刷新后再操作');
export function changeTracking(db: Db, id: string, command: MeetingFollow, actor: MeetingActor, members: MeetingMember[],
  task: { id: string; stage: string; state: string; delivery_version: number | null } | undefined) {
  const item = db.get<{ host: string; state: string }>(`SELECT n.created_by AS host,a.state FROM meeting_actions a
    JOIN visible_meeting_notes n ON n.id=a.note_id WHERE a.id=?`, id)!;
  const host = actor.userId === item.host && actor.canEdit;
  const current = tracking(db, id);
  const now = new Date();
  const at = now.toISOString();
  const taskVersion = task ? JSON.stringify([task.id, task.delivery_version]) : null;
  if (command.op === 'assign' || command.op === 'reschedule') {
    if (Date.parse(command.deadline) <= now.getTime()) throw new RdError(ErrorCodes.validation, '请设置未来的截止时间');
  }
  if (command.op === 'assign') {
    if (!host) throw forbidden();
    if (item.state !== 'open' || current?.phase === 'submitted') throw conflict();
    const person = members.find(m => m.userId === command.userId);
    if (!person || !members.some(m => m.userId === item.host)) throw new RdError(ErrorCodes.forbidden, '请核对双方的 WPS 绑定和项目权限');
    db.run(`INSERT INTO meeting_tracking(action_id,user_id,deadline,phase,updated_at) VALUES(?,?,?,'offered',?)
      ON CONFLICT(action_id) DO UPDATE SET user_id=excluded.user_id,deadline=excluded.deadline,phase='offered',
      evidence=NULL,reason=NULL,task_version=NULL,updated_at=excluded.updated_at`, id, person.userId, command.deadline, at);
    db.run('UPDATE meeting_actions SET owner=? WHERE id=?', person.displayName, id);
  } else {
    if (!current) throw conflict();
    const owner = current.userId === actor.userId && members.some(m => m.userId === actor.userId);
    const working = current.phase === 'offered' || current.phase === 'claimed';
    const next = { ...current };
    switch (command.op) {
      case 'claim':
        if (!owner) throw forbidden();
        if (current.phase !== 'offered') throw conflict();
        next.phase = 'claimed';
        break;
      case 'reschedule':
        if (!owner && !host) throw forbidden();
        if (!working) throw conflict();
        next.deadline = command.deadline;
        break;
      case 'submit':
        if (!owner) throw forbidden();
        if (current.phase !== 'claimed') throw conflict();
        if (task && (task.stage === 'design' || task.state !== 'done'))
          throw new RdError(ErrorCodes.conflict, '请先完成关联开发任务');
        next.evidence = command.evidence;
        next.reason = null;
        next.taskVersion = taskVersion;
        next.phase = 'submitted';
        break;
      case 'accept':
      case 'return':
        if (!host) throw forbidden();
        if (current.phase !== 'submitted') throw conflict();
        if (command.op === 'accept' && (taskVersion !== current.taskVersion || (task && task.state !== 'done')))
          throw new RdError(ErrorCodes.conflict, '交付版本或状态已变化，请退回后重新提交');
        next.phase = command.op === 'accept' ? 'accepted' : 'claimed';
        next.reason = command.op === 'return' ? command.reason : null;
        break;
      case 'withdraw':
        if (!host) throw forbidden();
        if (!working || task) throw conflict();
        next.phase = 'withdrawn';
        break;
    }
    db.run('UPDATE meeting_tracking SET phase=?,deadline=?,evidence=?,reason=?,task_version=?,updated_at=? WHERE action_id=?',
      next.phase, next.deadline, next.evidence, next.reason, next.taskVersion, at, id);
  }
  const entry = db.get<Entry>(entries + ' WHERE a.id=?', id)!;
  const date = new Date(Date.parse(entry.deadline) + 8 * hour).toISOString().slice(0, 10);
  const state = entry.phase === 'accepted' ? 'done' : entry.phase === 'withdrawn' ? 'dropped' : 'open';
  db.run('UPDATE meeting_actions SET due=?,state=?,version=version+1,updated_at=? WHERE id=?', date, state, at, id);
  entry.version++;
  const recipient = actor.userId === entry.host ? entry.userId : entry.host;
  enqueue(db, entry, command.op, recipient, at);
}

const labels = {
  assign: '请认领会议行动项', claim: '负责人已认领', reschedule: '行动项已改期', submit: '已提交结果，请验收',
  return: '请按反馈补充结果', accept: '行动项已验收', withdraw: '行动项已撤回',
  soon: '行动项即将到期', overdue: '行动项已逾期，请反馈进展', escalate: '行动项逾期未完成，请跟进',
  unclaimed: '行动项仍未认领，请跟进', review: '结果仍待验收',
};
type Event = keyof typeof labels;
// The same owner and deadline should receive at most one reminder, even after a review return.
function noticeKey(row: Entry, kind: Event, userId: string) {
  const byDeadline = kind === 'soon' || kind === 'overdue' || kind === 'escalate';
  return requestHash([channel, row.id, byDeadline ? row.deadline : row.version, kind, userId]);
}
function enqueue(db: Db, row: Entry, kind: Event, userId: string, at: string) {
  const key = noticeKey(row, kind, userId);
  db.run(`INSERT INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(dedupe_key) DO NOTHING`, 'out_' + randomUUID(), channel, row.id,
    kind, JSON.stringify({ userId }), JSON.stringify({ version: row.version }), key, at, at);
}

export class MeetingNotifications implements OutboxChannel {
  readonly name = channel;
  constructor(private db: Db, private project: string, private members: MeetingDirectory,
    private notify: (id: string, message: string, path: string, allowed: () => boolean) => Promise<{messageId: string}>) {}

  poll(now: Date) {
    const at = now.toISOString();
    const rows = this.db.all<Entry>(entries + " WHERE a.project_id=? AND t.phase IN ('offered','claimed','submitted')", this.project);
    for (const row of rows) {
      const age = now.getTime() - Date.parse(row.updatedAt);
      const remaining = Date.parse(row.deadline) - now.getTime();
      if (row.phase === 'submitted') {
        if (age >= day) enqueue(this.db, row, 'review', row.host, at);
      } else if (remaining <= 0) {
        enqueue(this.db, row, 'overdue', row.userId, at);
        if (remaining <= -day && row.host !== row.userId) enqueue(this.db, row, 'escalate', row.host, at);
      } else {
        if (remaining <= hour && remaining <= age) enqueue(this.db, row, 'soon', row.userId, at);
        if (row.phase === 'offered' && age >= day && row.host !== row.userId) enqueue(this.db, row, 'unclaimed', row.host, at);
      }
    }
  }

  async send(out: OutboxRow) {
    const row = this.db.get<Entry>(entries + ' WHERE a.id=? AND a.project_id=?', out.session_id, this.project);
    const { userId } = JSON.parse(out.target_json) as { userId: string };
    const kind = out.kind as Event;
    if (!row || !Object.hasOwn(labels, kind) || ![row.host, row.userId].includes(userId) ||
        out.dedupe_key !== noticeKey(row, kind, userId) ||
        (['soon', 'overdue', 'escalate'].includes(kind) && row.phase !== 'claimed' && row.phase !== 'offered')) throw new OutboxCancelledError();
    const allowed = () => this.members(this.project).some(m => m.userId === userId) &&
      !!this.db.get('SELECT 1 FROM meeting_actions WHERE id=? AND version=?', row.id, row.version) &&
      (kind !== 'soon' || Date.parse(row.deadline) > Date.now());
    if (!allowed()) throw new OutboxCancelledError();
    const total = this.db.get<{ total: number; done: number; review: number }>(`SELECT count(*) total,sum(t.phase='accepted') done,
      sum(t.phase='submitted') review FROM meeting_tracking t JOIN meeting_actions a ON a.id=t.action_id
      WHERE a.note_id=? AND t.phase!='withdrawn'`, row.noteId)!;
    const progress = userId === row.host && total.total ? '\n本场已指派 ' + total.total + ' 项，待验收 ' + total.review + ' 项，已完成 ' + total.done + ' 项' : '';
    const message = labels[kind] + ' · ' + row.text.replace(/[\p{C}\s]+/gu, ' ').slice(0, 160) + '\n截止 ' + clock(row.deadline) + '（北京时间）' + progress;
    const path = '/#/v3/meetings/' + encodeURIComponent(this.project) + '?shell=3' +
      (userId === row.host ? '&noteId=' + row.noteId : '');
    const result = await this.notify(userId, message, path, allowed);
    return { externalRef: result.messageId };
  }
  async reconcile(): Promise<never> { throw new OutboxUnknownError('wps_delivery_unknown'); }
}
