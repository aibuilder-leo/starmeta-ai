import { replyStyle } from '../plain-language';
import { deliveryReceipt } from './meeting-receipts';
import { randomUUID } from 'node:crypto';
import { ErrorCodes, MeetingAction, MeetingActionOwner, MeetingNote, MeetingSummary, RdError, requestHash,
  type MeetingActionPatch, type MeetingActionRef, type MeetingSource } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { changeTracking, tracking, visibleTracking, type MeetingActor, type MeetingDirectory } from './meeting-tracking';
import type { Db } from '../db';
import type { Store } from '../store';
import type { ReadOnlyRounds } from './discussion';
import { groupMeetingContext, indexMeeting, meetingKnowledgeEnabled, searchMeetingKnowledge } from '../knowledge/meetings';

type NoteRow = { created_by: string; id: string; title: string; text: string; project_id: string; summary_json: string; created_at: string; simulated: number;
  input_hash: string; source: MeetingSource | null; indexed: number };
type ActionRow = { id: string; note_id: string; project_id: string; text: string; kind: MeetingAction['kind']; owner: string | null; due: string | null;
  state: 'open' | 'done' | 'dropped'; version: number };
type LinkedTask = { delivery_version: number | null; id: string; public_number: string; state: string; action_id: string; stage: string };
type Detail = { text: string; owner: string | null; due: string | null };
export type NewNote = { projectId: string; title: string; text: string; userId: string; requestId: string; source?: MeetingSource;
  /** 会议发生的时间，用来换算“周五前”这类相对日期。 */
  at?: Date; includeInKnowledge?: boolean };

const NOTES = `SELECT n.*,s.kind AS source,EXISTS(SELECT 1 FROM meeting_knowledge k WHERE k.note_id=n.id) AS indexed
  FROM visible_meeting_notes n LEFT JOIN meeting_note_sources s ON s.note_id=n.id`;
const looseDetail = z.object({ text: z.string(), owner: z.string().nullish(), due: z.string().nullish() });
const instructions = '整理会议。只输出 JSON 对象，discussion 讨论要点、decisions 已决定事项、todos 待办、candidates 研发需求候选。每项是至多16条、每条不超过500字的字符串数组。无依据时用空数组。' +
  '先写会上明确做出的决定。同一结论只写一次，把条件和结果写在一起。建议、风险和没定的事只放进 discussion，不能把假设写成已经发生的故障。' +
  'candidates 只放能单独交给研发的具体改动。用一两句短话写清改什么、什么情况下会怎样、什么不能变。同一结果只说一次，不堆同义句。保留明确说过的例外和限制，因为转任务时只会带入这一条。' +
  '同一需求有概括和具体分工时，以具体分工为准，不要再列一个笼统的总任务。有明确负责人的开发也放在 candidates，姓名写在 details 的 owner 里，不要在动作前重复姓名。' +
  'todos 只放约定要做的其他事情，如请谁确认、准备资料和人工复测。不要和 candidates 重复。不要把其他排期自动列为本次任务。' +
  '另加 details 数组，为有明确负责人或截止时间的 todos、candidates 条目给出 {text, owner, due}：text 与条目原文完全一致，owner 是原文出现的人名，due 是 YYYY-MM-DD（按 date 换算相对日期）。没有明说的填 null，不要推测。';

function mockSummary(text: string): MeetingSummary & { details: Detail[] } {
  const rows = text.split(/[\n。；]+/u).map(row => row.trim().slice(0, 500)).filter(Boolean).slice(0, 16);
  const decisions = rows.filter(row => /决定|确定|同意|选定/.test(row));
  const todos = rows.filter(row => /需要|完成|负责|待办|跟进|新增|修复/.test(row));
  const details = todos.map(row => ({ text: row, owner: /由([\p{Script=Han}\w]{2,8})负责/u.exec(row)?.[1] ?? null, due: /\d{4}-\d{2}-\d{2}/.exec(row)?.[0] ?? null }));
  return { discussion: rows, decisions, todos, candidates: todos.length ? todos : rows.slice(0, 1), details };
}

/** 负责人必须在原文出现、日期必须有效；不合格的字段按未提及处理，不影响纪要本身。 */
function detailsOf(value: unknown, original: string) {
  const details = new Map<string, Pick<Detail, 'owner' | 'due'>>();
  if (!Array.isArray(value)) return details;
  for (const item of value) {
    const detail = looseDetail.safeParse(item).data;
    if (!detail) continue;
    const owner = MeetingActionOwner.safeParse(detail.owner).data ?? null;
    details.set(detail.text.trim(), { owner: owner && original.includes(owner) ? owner : null, due: z.iso.date().safeParse(detail.due).data ?? null });
  }
  return details;
}

/** 以最新的任务为准：它被取消或删除后行动项重新可派，不会退回到更早的方案任务。 */
function linkedTasks(db: Db, projectId: string) {
  const rows = db.all<LinkedTask & { gone: number }>(`SELECT id,public_number,state,delivery_version,json_extract(source_ref_json,'$.meetingAction.id') AS action_id,
      json_extract(source_ref_json,'$.stage') AS stage,
      (state='cancelled' OR deleted_at IS NOT NULL) AS gone FROM tasks
    WHERE project_id=? AND source_kind='task_card' AND json_extract(source_ref_json,'$.meetingAction.id') IS NOT NULL ORDER BY created_at,rowid`, projectId);
  const latest = new Map(rows.map(row => [row.action_id, row]));
  for (const [id, row] of latest) if (row.gone) latest.delete(id);
  return latest;
}

function view(db: Db, row: ActionRow, task: LinkedTask | undefined, owner=true): MeetingAction {
  // 方案完成只是中间阶段，后续开发任务完成才算闭环。
  const follow = visibleTracking(db, row.id);
  const receipt = owner && task && deliveryReceipt(db,row.project_id,task.id);
  const state = follow ? (row.state === 'open' && (task || follow.phase !== 'offered') ? 'doing' : row.state) : task ? task.state === 'done' && task.stage !== 'design' ? 'done' : 'doing' : row.state;
  return MeetingAction.parse({ id: row.id, ...(receipt ? {receipt} : {}), ...(follow ? { tracking: follow } : {}), text: row.text, kind: row.kind, owner: row.owner, due: row.due, state, version: row.version,
    task: task ? { id: task.id, publicNumber: task.public_number, state: task.state } : null });
}

/** 行动项可以整理成任务：属于当前项目、没有关闭，也没有正在进行或已完成的任务。 */
export function availableAction(db: Db, projectId: string, id: string, userId: string): MeetingActionRef {
  const row = db.get<ActionRow & { title: string }>(
    'SELECT a.*,n.title FROM meeting_actions a JOIN visible_meeting_notes n ON n.id=a.note_id WHERE a.id=? AND a.project_id=? AND n.created_by=?', id, projectId, userId);
  if (!row) throw new RdError(ErrorCodes.not_found, '会议行动项不存在');
  const task = linkedTasks(db, projectId).get(id);
  if (task) throw new RdError(ErrorCodes.conflict, `这条行动项已有任务 ${task.public_number}`);
  if (row.state !== 'open') throw new RdError(ErrorCodes.conflict, '这条行动项已关闭，请先重新打开');
  const follow = tracking(db, id);
  if (follow && follow.phase !== 'claimed') throw new RdError(ErrorCodes.conflict, '请先认领行动项，提交结果后不能再派发');
  return { id: row.id, noteId: row.note_id, noteTitle: '个人纪要' };
}

/** 项目会议纪要与行动项。网页和 WPS 共用；调用方负责校验身份和项目权限。 */
export class MeetingNotes {
  private readonly db: Db;
  directory: MeetingDirectory = () => [];

  constructor(private readonly store: Store, private readonly rounds: ReadOnlyRounds) {
    this.db = store.database;
    this.backfill();
  }

  /** Use an isolated group turn, so WPS project evidence never enters a personal thread. */
  async answer(projectId: string, userId: string, question: string, active: () => boolean, admit: () => void) {
    if (!active()) throw new RdError(ErrorCodes.forbidden, '无法查看项目资料');
    const hits = searchMeetingKnowledge(this.db, projectId, question, userId);
    if (!hits.length) return;
    admit();
    const text = await this.rounds.run('group', replyStyle + '\n根据下方纪要回答群里的问题，先说已经决定的事，再说还有哪些没定。' + groupMeetingContext(hits),
      question, active, () => '本地模拟 · ' + hits[0]!.text + ' [纪要1]');
    return { text, hits };
  }

  /** 升级前的纪要没有行动项，按已有的待办和需求候选补齐。 */
  private backfill() {
    const rows = this.db.all<NoteRow>(`${NOTES} WHERE NOT EXISTS(SELECT 1 FROM meeting_actions a WHERE a.note_id=n.id)`);
    if (!rows.length) return;
    this.db.tx(() => { for (const row of rows) this.insertActions(row.id, row.project_id, MeetingSummary.parse(JSON.parse(row.summary_json)), new Map(), row.created_at); });
  }

  private insertActions(noteId: string, projectId: string, summary: MeetingSummary, details: ReturnType<typeof detailsOf>, at: string) {
    // 同一件事常常同时出现在待办和需求候选里，只记一条，并保留“可转任务”。
    const development = new Set(summary.candidates);
    [...new Set([...summary.todos, ...summary.candidates])].forEach((text, position) => {
      const detail = details.get(text);
      this.db.run('INSERT INTO meeting_actions(id,note_id,project_id,position,text,kind,owner,due,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        randomUUID(), noteId, projectId, position, text, development.has(text) ? 'development' : 'todo', detail?.owner ?? null, detail?.due ?? null, at);
    });
  }

  private present(rows: NoteRow[]): MeetingNote[] {
    const first = rows[0];
    if (!first) return [];
    const tasks = linkedTasks(this.db, first.project_id);
    return rows.map(row => MeetingNote.parse({ id: row.id, title: row.title, text: row.text, projectId: row.project_id, summary: JSON.parse(row.summary_json),
      createdBy: row.created_by, createdAt: row.created_at, simulated: Boolean(row.simulated), source: row.source ?? 'manual',
      ...(row.indexed && meetingKnowledgeEnabled() ? { knowledgeIndexed: true } : {}),
      actions: this.db.all<ActionRow>('SELECT * FROM meeting_actions WHERE note_id=? ORDER BY position', row.id).map(action => view(this.db, action, tasks.get(action.id))) }));
  }

  trash(projectId:string,userId:string) {
    return this.db.all<{id:string;title:string}>(`SELECT n.id,n.title FROM meeting_trash t JOIN meeting_notes n ON n.id=t.note_id
      WHERE n.project_id=? AND n.created_by=? ORDER BY t.deleted_at DESC`,projectId,userId);
  }

  setDeleted(projectId:string,userId:string,id:string,deleted:boolean) {
    this.db.tx(()=>{
      if(!this.db.get('SELECT 1 FROM meeting_notes WHERE id=? AND project_id=? AND created_by=?',id,projectId,userId))
        throw new RdError(ErrorCodes.not_found,'纪要不存在');
      if(deleted){
        if(this.db.get(`SELECT 1 FROM meeting_actions a JOIN meeting_tracking t ON t.action_id=a.id
          WHERE a.note_id=? AND t.phase NOT IN ('accepted','withdrawn')`,id))
          throw new RdError(ErrorCodes.conflict,'请先撤回或验收已指派的行动项');
        this.db.run('INSERT OR IGNORE INTO meeting_trash VALUES(?,?)',id,new Date().toISOString());
        this.db.run('DELETE FROM meeting_excerpts WHERE note_id=?',id);
      }else this.db.run('DELETE FROM meeting_trash WHERE note_id=?',id);
      this.store.audit(deleted?'meeting.trash':'meeting.restore',id,{});
    });
  }

  owned(projectId:string,userId:string,id:string) {
    const row=this.db.get<NoteRow>(NOTES+' WHERE n.project_id=? AND n.created_by=? AND n.id=?',projectId,userId,id);
    if (!row) throw new RdError(ErrorCodes.not_found,'纪要不存在或无权查看');
    return this.present([row])[0]!;
  }

  /** 只向被指派人返回这一条，不能通过行动项读取纪要或其他条目。 */
  assigned(projectId: string, userId: string) {
    const tasks = linkedTasks(this.db, projectId);
    return this.db.all<ActionRow>(`SELECT a.* FROM meeting_actions a JOIN meeting_tracking t ON a.id=t.action_id
      JOIN visible_meeting_notes n ON n.id=a.note_id WHERE a.project_id=? AND t.user_id=? AND n.created_by<>? AND t.phase<>'withdrawn'
      ORDER BY a.state='open' DESC,t.deadline`, projectId, userId, userId).map(a => view(this.db, a, tasks.get(a.id),false));
  }

  /** 我的最近 30 份及更早的未结事项，直链同样校验本人。 */
  list(projectId: string, userId: string, noteId?: string) {
    const recent = this.db.all<NoteRow>(`${NOTES} WHERE n.project_id=? AND n.created_by=? ORDER BY n.created_at DESC,n.rowid DESC LIMIT 30`, projectId, userId);
    const extra = noteId && !recent.some(n => n.id === noteId);
    const selected = extra ? this.db.get<NoteRow>(`${NOTES} WHERE n.project_id=? AND n.created_by=? AND n.id=?`, projectId, userId, noteId) : undefined;
    if (extra && !selected) throw new RdError(ErrorCodes.not_found, '纪要不存在或无权查看');
    if (recent.length < 30) return this.present(recent);
    const older = this.db.all<NoteRow>(`${NOTES} WHERE n.project_id=? AND n.created_by=? AND n.id NOT IN (SELECT id FROM visible_meeting_notes WHERE project_id=? AND created_by=? ORDER BY created_at DESC,rowid DESC LIMIT 30)
      AND EXISTS(SELECT 1 FROM meeting_actions a WHERE a.note_id=n.id AND a.state='open') ORDER BY n.created_at DESC,n.rowid DESC`, projectId, userId, projectId, userId);
    const listed = [...this.present(recent), ...this.present(older).filter(note => note.actions?.some(action => action.state === 'open' || action.state === 'doing'))];
    if (selected && !listed.some(note => note.id === selected.id)) listed.push(...this.present([selected]));
    return listed;
  }

  /** admit 只在真正需要整理时扣减额度；active 在模型返回后、写入前再核对一次。 */
  async create(input: NewNote, active: () => boolean, admit?: () => void): Promise<{ note: MeetingNote; created: boolean }> {
    const { projectId, title, text, userId, requestId } = input;
    const hash = requestHash({ projectId, title, text, requestId });
    const known = () => {
      if(this.db.get('SELECT 1 FROM meeting_notes n JOIN meeting_trash t ON n.id=t.note_id WHERE n.created_by=? AND n.request_id=?',userId,requestId))
        throw new RdError(ErrorCodes.conflict,'会议纪要已删除，可在回收站恢复');
      const existing = this.db.get<NoteRow>(`${NOTES} WHERE n.created_by=? AND n.request_id=?`, userId, requestId);
      if (existing && existing.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已使用');
      return existing && this.present([existing])[0];
    };
    const previous = known();
    if (previous) return { note: previous, created: false };
    admit?.();
    const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full' }).format(input.at ?? new Date());
    let summary: MeetingSummary, details: ReturnType<typeof detailsOf>;
    try {
      const raw: unknown = JSON.parse(await this.rounds.run('meeting', instructions, JSON.stringify({ date, title, content: text }), active,
        () => JSON.stringify(mockSummary(text))));
      const { details: extra, ...rest } = z.looseObject({ details: z.unknown() }).parse(raw);
      summary = MeetingSummary.parse(rest);
      details = detailsOf(extra, title + '\n' + text);
    } catch { throw new RdError(ErrorCodes.not_ready, '会议纪要未能整理，请稍后重试'); }
    if (!active()) throw new RdError(ErrorCodes.forbidden, '项目访问权限已变更');
    const raced = known();
    if (raced) return { note: raced, created: false };
    const id = randomUUID(), at = new Date().toISOString();
    this.db.tx(() => {
      this.db.run('INSERT INTO meeting_notes(id,project_id,title,text,summary_json,created_by,created_at,simulated,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
        id, projectId, title, text, JSON.stringify(summary), userId, at, Number(this.rounds.simulated), requestId, hash);
      if (input.source && input.source !== 'manual') this.db.run('INSERT INTO meeting_note_sources(note_id,kind) VALUES(?,?)', id, input.source);
      this.insertActions(id, projectId, summary, details, at);
      if ((input.source === 'wps_meeting' || input.source === 'wps_host_import') && input.includeInKnowledge && meetingKnowledgeEnabled())
        indexMeeting(this.db, projectId, id, title, summary, input.at ?? new Date(at));
      this.store.audit('meeting.created', id, {});
    });
    return { note: known()!, created: true };
  }

  actionProject(id: string) {
    return this.db.get<{ project_id: string }>('SELECT project_id FROM meeting_actions WHERE id=?', id)?.project_id;
  }

  update(id: string, patch: MeetingActionPatch, actor: MeetingActor): MeetingAction {
    return this.db.tx(() => {
      const row = this.db.get<ActionRow>('SELECT * FROM meeting_actions WHERE id=?', id);
      if (!row) throw new RdError(ErrorCodes.not_found, '会议行动项不存在');
      const own = this.db.get('SELECT 1 FROM visible_meeting_notes WHERE id=? AND created_by=?', row.note_id, actor.userId);
      if (!own && (!this.db.get('SELECT 1 FROM visible_meeting_notes WHERE id=?',row.note_id) || !patch.follow || tracking(this.db, id)?.userId !== actor.userId))
        throw new RdError(ErrorCodes.not_found, '会议行动项不存在');
      const task = linkedTasks(this.db, row.project_id).get(id);
      if (row.version !== patch.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '行动项已被更新，请刷新后重试');
      if (patch.follow) {
        changeTracking(this.db, id, patch.follow, actor, this.directory(row.project_id), task);
        this.store.audit('meeting.action_' + patch.follow.op, id, {});
        return view(this.db, this.db.get<ActionRow>('SELECT * FROM meeting_actions WHERE id=?', id)!, task,Boolean(own));
      }
      if (!actor.canEdit) throw new RdError(ErrorCodes.forbidden, '需要项目派活权限');
      if (tracking(this.db, id)) throw new RdError(ErrorCodes.conflict, '已指派的行动项请通过认领、提交和验收更新');
      if (task && patch.state !== undefined) throw new RdError(ErrorCodes.conflict, `状态随任务 ${task.public_number} 更新，请在任务里处理`);
      const next = { ...row, state: patch.state ?? row.state, version: row.version + 1,
        owner: patch.owner === undefined ? row.owner : patch.owner, due: patch.due === undefined ? row.due : patch.due };
      this.db.run('UPDATE meeting_actions SET state=?,owner=?,due=?,version=?,updated_at=? WHERE id=?',
        next.state, next.owner, next.due, next.version, new Date().toISOString(), id);
      this.store.audit('meeting.action_updated', id, {});
      return view(this.db, next, task);
    });
  }
}
