import { log } from '../log';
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
const instructions = [
  '写一份半分钟能看完的会后纪要。只输出一个 JSON，无其他内容。先找会上实际拍板、分工、争议的事。附件是参考资料，只用来补全这些事的条件；不复述附件，不把附件中的功能当成会上新增的决定、分工或问题。',
  'decisions 用短句列本次决定。先说范围和轻重缓急，再说关键决定。同一规则的对象、条件和持续时间合成一句，不分两条重复说。discussion 只列会上明确提出的风险和没定的事。假设不写成故障。各用 1 到 4 条，没提就用 []。',
  'candidates 只列会上具体交给研发的改动，先列已分工的。已经分到人的部分不要再提一个总任务。仅提到排期或优先级的事放进 decisions 就够了。todos 列其余明确的分工，如谁要准备什么、核对什么。不要自拟待办、拆出零散步骤或复制产品清单。每组最多 16 条，没有就用 []。',
  '两组分工都写成 {"text":"动作和预期结果","owner":null,"due":null}。只填明确指定的人和日期，日期用 date 换算 YYYY-MM-DD。text 不重复人名。',
  '每一条分工都要能独立转发。接手人看不到 decisions 和其他任务。请把与这条分工有关的决定直接写进 text，包括谁有权操作、哪一步前后各是什么效果、例外情况怎么处理。原话只说“不影响原有行为”时，从会上已定的内容补全原有行为和适用期限。未定的事项单独放 discussion，除非会上明确要求某人跟进。不要给既定的分工加前提或自定顺序。每条最多 500 字。',
].join('\n');

function mockSummary(text: string) {
  const rows = text.split(/[\n。；]+/u).map(row => row.trim().slice(0, 500)).filter(Boolean).slice(0, 16);
  const decisions = rows.filter(row => /决定|确定|同意|选定/.test(row));
  const todos = rows.filter(row => /需要|完成|负责|待办|跟进|新增|修复/.test(row));
  const actions = todos.map(row => ({ text: row, owner: /由([\p{Script=Han}\w]{2,8})负责/u.exec(row)?.[1] ?? null, due: /\d{4}-\d{2}-\d{2}/.exec(row)?.[0] ?? null }));
  return { discussion: rows, decisions, todos: actions, candidates: todos.length ? actions : rows.slice(0, 1) };
}

// Keep the stored summary format. The model writes each action once, with its own attribution.
const items = z.array(z.union([z.string(), looseDetail])).max(16);
const minutes = MeetingSummary.extend({ todos: items, candidates: items, details: z.array(z.unknown()).optional() });
function parseMinutes(output: string, original: string) {
  const { decisions, discussion, todos, candidates, details: legacy = [] } = minutes.parse(JSON.parse(output));
  const details = new Map<string, Pick<Detail, 'owner' | 'due'>>();
  for (const item of [...legacy, ...todos, ...candidates]) {
    if (typeof item === 'string') continue;
    const detail = looseDetail.safeParse(item).data;
    if (!detail) continue;
    const owner = MeetingActionOwner.safeParse(detail.owner).data;
    details.set(detail.text.trim(), { owner: owner && original.includes(owner) ? owner : null, due: z.iso.date().safeParse(detail.due).data ?? null });
  }
  const text = (item: (typeof todos)[number]) => typeof item === 'string' ? item : item.text;
  const summary = MeetingSummary.parse({ decisions, discussion, todos: todos.map(text), candidates: candidates.map(text) });
  return { summary, details };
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
  private readonly activeByOwner = new Map<string, number>();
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

  private insertActions(noteId: string, projectId: string, summary: MeetingSummary, details: ReturnType<typeof parseMinutes>['details'], at: string) {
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

  /** Completed requests stay readable after a restart, subject to current ownership and trash. */
  byRequest(userId: string, requestId: string, hash?: string) {
    const existing = this.db.get<NoteRow>(NOTES + ' WHERE n.created_by=? AND n.request_id=?', userId, requestId);
    if (hash && existing && existing.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '这个编号已用于另一份纪要。请重新提交。');
    if (hash && !existing && this.db.get('SELECT 1 FROM meeting_notes n JOIN meeting_trash t ON n.id=t.note_id WHERE n.created_by=? AND n.request_id=?',userId,requestId))
      throw new RdError(ErrorCodes.conflict,'会议纪要已删除，可在回收站恢复');
    return existing && this.present([existing])[0];
  }

  /** admit 只在真正需要整理时扣减额度；active 在模型返回后、写入前再核对一次。 */
  async create(input: NewNote, active: () => boolean, admit?: () => void): Promise<{ note: MeetingNote; created: boolean }> {
    const { projectId, title, text, userId, requestId } = input;
    const hash = requestHash({ projectId, title, text, requestId });
    const known = () => this.byRequest(userId, requestId, hash);
    const previous = known();
    if (previous) return { note: previous, created: false };
    // The existing six-per-minute allowance must not stack across long model rounds.
    const count = this.activeByOwner.get(userId) ?? 0;
    if (count >= 6) throw new RdError(ErrorCodes.not_ready, '还有多份纪要正在整理，请等一份完成后再试。');
    admit?.();
    const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full' }).format(input.at ?? new Date());
    const started = Date.now();
    let phase = 'model';
    this.activeByOwner.set(userId, count + 1);
    let summary: MeetingSummary, details: ReturnType<typeof parseMinutes>['details'];
    try {
      const output = await this.rounds.run('minutes', instructions, JSON.stringify({ date, title, content: text }), active,
        () => JSON.stringify(mockSummary(text)));
      phase = 'format';
      ({ summary, details } = parseMinutes(output, title + '\n' + text));
    } catch {
      // The raw model response and validation errors can both contain meeting text.
      log.warn('meeting.failed', { phase, ms: Date.now() - started });
      throw new RdError(ErrorCodes.not_ready, '这次没整理出纪要，请用原文重试。');
    } finally {
      const left = this.activeByOwner.get(userId)! - 1;
      if (left) this.activeByOwner.set(userId, left);
      else this.activeByOwner.delete(userId);
    }
    if (!active() || this.store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '项目访问权限已变更');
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
