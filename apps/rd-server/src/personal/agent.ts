import { randomUUID } from 'node:crypto';
import {
  ErrorCodes, hasPersonalMaterial, PersonalItem, PersonalSource, PersonalWatchSummary, RdError, requestHash, type PersonalWatch,
  type CallerContext, type PersonalCommand, type PersonalCreate, type PersonalTask,
} from '@starmeta-ai/contracts/rd';
import type { MeetingNotes } from '../chat/meeting-notes';
import type { MeetingWatch, MeetingAction } from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from '../chat/discussion';
import type { Db } from '../db';
import { MinuteLimit } from '../limits';
import type { P1HttpOptions } from '../p1/http';
import { ProjectAccessError } from '../p1/project-access';
import type { Store } from '../store';
import { assertPersonalTextSafe, discoverPersonal } from './discovery';
import { listPersonalTasks, personalEvidence, personalTask } from './evidence';

export type PersonalViewer = { issuer: string; user: string; active: () => boolean };
type Owner = Pick<PersonalViewer, 'issuer' | 'user'>;
type RecordRow = Owner & { data: string; input_hash: string; grant_version: number; failures: number };
type Entry = { item: PersonalItem; grant: number; failures: number };
const missing = (): never => { throw new RdError(ErrorCodes.not_found, '事项或工作项不可见'); };
const stale = (): never => { throw new RdError(ErrorCodes.version_conflict, '跟进已变化，请刷新核对'); };
const interval = 30 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const finished = (item: PersonalItem) => item.state === 'resolved' || item.state === 'stopped';

function record(item: PersonalItem, at: string, message: string, notify = false) {
  item.events = [...item.events.slice(-49), { at, message }];
  item.updatedAt = at;
  if (notify) item.notice = message;
}

function schedule(item: PersonalItem, now: number) {
  if (item.state !== 'watching' || !item.dueAt) { item.nextCheckAt = null; return; }
  item.nextCheckAt = iso(Math.min(Date.parse(item.dueAt), item.remindAt ? Date.parse(item.remindAt) : Infinity,
    item.task || item.meeting ? now + interval : Infinity));
}

function validateWatch(watch:PersonalWatch, now:number) {
  const end=Date.parse(watch.dueAt);
  if (end<=now || end>now+366*86400000 || (watch.remindAt && Date.parse(watch.remindAt)<=now))
    throw new RdError(ErrorCodes.validation,'请设置未来一年内的截止和提醒时间');
}

// Old work pages supplied this sentence when the user did not provide any material.
const legacyTaskRequest = '请核对所选工作项的交付、验收情况和仍需确认的内容。';

function taskSummary(evidence: PersonalItem['evidence']) {
  return {
    summary: evidence?.summary ?? '当前没有关联工作项。',
    replyDraft: evidence?.replyDraft ?? '请先关联工作项或补充个人材料。',
    findings: [], checklist: [],
  };
}

// Keep the existing response shape. Never store a second copy of task evidence in private notes.
function present(item: PersonalItem): PersonalItem {
  if (hasPersonalMaterial(item.source)) return item;
  return { ...item, discovery: taskSummary(item.evidence) };
}

function detach(item: PersonalItem, at: string, revoked: boolean) {
  item.task = item.evidence = item.checkedAt = item.nextCheckAt = item.remindAt = item.notice = null;
  item.dueAt = null;
  if (!finished(item)) item.state = revoked ? 'revoked' : 'once';
  record(item, at, revoked ? '工作项不可访问，已移除相关依据并停止检查' : '已解除关联并停止检查', revoked);
}

/** Private notes are in the account database. Only the selected task is read from the control plane. */
export class PersonalAgent {
  private readonly quota = new MinuteLimit(10);
  private readonly changed = new Set<string>();
  private readonly main: Db;
  constructor(private readonly db: Db, private readonly store: Store, private readonly rounds: ReadOnlyRounds,
    private readonly access?: P1HttpOptions['access'], private readonly meetings?:MeetingNotes) {
    this.main = store.database;
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_followups (
        id TEXT PRIMARY KEY, issuer TEXT NOT NULL, user TEXT NOT NULL, request_id TEXT NOT NULL, input_hash TEXT NOT NULL,
        data TEXT NOT NULL, version INTEGER NOT NULL, grant_version INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
        next_at TEXT, updated_at TEXT NOT NULL, unread INTEGER NOT NULL, UNIQUE(issuer,user,request_id)
      );
      CREATE INDEX IF NOT EXISTS personal_due ON personal_followups(next_at) WHERE next_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS personal_owner ON personal_followups(issuer,user,updated_at);
      CREATE INDEX IF NOT EXISTS personal_subscription ON personal_followups(json_extract(data,'$.task.id')) WHERE next_at IS NOT NULL;
    `);
    // Never read or notify inside a task transaction. Coalesce bursts, with the periodic check as fallback.
    store.onTaskChange = id => { if (this.changed.size < 256) this.changed.add(id); };
  }
  private enabled() { return this.store.getSetting('kill_switch') !== true; }

  // A fresh membership after revocation must not silently reactivate a previous delegation.
  private grant(owner: Owner, projectId: string, taskId?: string): number | undefined {
    if (!this.access) return !owner.issuer && owner.user === 'local' && this.store.getProject(projectId) ? 0 : undefined;
    if (!owner.issuer) return undefined;
    const caller: CallerContext = { kind: 'user', subjectId: owner.user, issuer: owner.issuer, traceId: randomUUID() };
    try {
      this.access.require(caller, 'read', taskId ? { kind: 'task', projectId, taskId } : { kind: 'project', projectId });
      if (taskId) this.access.assertTaskRelationships(taskId, projectId);
    } catch (e) {
      if (e instanceof ProjectAccessError) return undefined;
      throw e;
    }
    return this.main.get<{ rev: number }>(`SELECT COALESCE(MAX(target_version),0) AS rev FROM audit_log
      WHERE project_id=? AND target_type='member' AND target_id=? AND action='member.revoke'`, projectId, owner.user)!.rev;
  }

  tasks(owner: Owner, projectId: string, selected?: string) {
    if (this.grant(owner, projectId) === undefined) return missing();
    const tasks = listPersonalTasks(this.main, projectId).filter(task => this.grant(owner, projectId, task.id) !== undefined);
    if (selected && !tasks.some(t => t.id === selected) && this.grant(owner, projectId, selected) !== undefined) {
      const older = personalTask(this.main, projectId, selected);
      if (older) tasks.unshift(older);
    }
    return tasks;
  }

  private save(owner: Owner, entry: Entry, advance = true) {
    const { item } = entry;
    const version = item.version;
    if (advance) item.version++;
    const changed = this.db.run(`UPDATE personal_followups SET data=?,version=?,grant_version=?,failures=?,next_at=?,updated_at=?,unread=?
      WHERE id=? AND issuer=? AND user=? AND version=?`, JSON.stringify(PersonalItem.parse(item)), item.version, entry.grant,
      entry.failures, item.nextCheckAt, item.updatedAt, Number(Boolean(item.notice)), item.id, owner.issuer, owner.user, version);
    if (!changed.changes) return stale();
    return present(item);
  }

  private load(row: RecordRow): Entry {
    const item = PersonalItem.parse(JSON.parse(row.data));
    if (item.task && item.source.text === legacyTaskRequest && !item.source.previous && !item.source.goal) {
      item.source.text = '';
      item.discovery = taskSummary(null);
    }
    const entry = { item, grant: row.grant_version, failures: row.failures };
    if (item.meeting && (this.grant(row,item.meeting.projectId)!==item.meeting.grant ||
        !this.main.get('SELECT 1 FROM meeting_actions a JOIN visible_meeting_notes n ON n.id=a.note_id WHERE a.id=? AND n.id=? AND n.project_id=? AND n.created_by=?',
         item.meeting.actionId,item.meeting.noteId,item.meeting.projectId,row.user))) {
      delete item.meeting;
      item.title='已失效的会议跟进'; item.source={text:''}; item.discovery=taskSummary(null); item.events=[]; item.outcome=null;
      detach(item,iso(Date.now()),true);
      this.save(row,entry);
    } else if (item.task && this.grant(row, item.task.projectId, item.task.id) !== entry.grant) {
      detach(item, iso(Date.now()), true);
      this.save(row, entry);
    }
    return entry;
  }

  private one(owner: Owner, id: string) {
    const row = this.db.get<RecordRow>('SELECT * FROM personal_followups WHERE issuer=? AND user=? AND id=?', owner.issuer, owner.user, id);
    return this.load(row ?? missing());
  }

  list(owner: Owner) {
    return this.db.all<RecordRow>('SELECT * FROM personal_followups WHERE issuer=? AND user=? ORDER BY unread DESC, updated_at DESC',
      owner.issuer, owner.user).map(row => present(this.load(row).item));
  }

  unread(owner: Owner) {
    return this.db.get<{ unread: number }>('SELECT count(*) AS unread FROM personal_followups WHERE issuer=? AND user=? AND unread=1',
      owner.issuer, owner.user)!.unread;
  }

  watch(owner:Owner, projectId:string, taskId:string) {
    if (this.grant(owner,projectId,taskId)===undefined || !personalTask(this.main,projectId,taskId)) return missing();
    const rows=this.db.all<RecordRow>(`SELECT * FROM personal_followups WHERE issuer=? AND user=? AND next_at IS NOT NULL
      AND json_extract(data,'$.task.id')=? ORDER BY updated_at DESC`,owner.issuer,owner.user,taskId);
    for (const row of rows) {
      const {item}=this.load(row);
      if (item.state==='watching' && item.task?.projectId===projectId)
        return PersonalWatchSummary.parse({id:item.id,version:item.version,dueAt:item.dueAt,nextCheckAt:item.nextCheckAt});
    }
    return null;
  }

  private startWatch(owner:Owner, item:PersonalItem, watch:PersonalWatch, now:number) {
    validateWatch(watch,now);
    const reschedule=item.state==='watching';
    if (item.task && !reschedule && this.watch(owner,item.task.projectId,item.task.id))
      throw new RdError(ErrorCodes.version_conflict,'已在跟进这个工作项，请打开原事项查看或改期。');
    item.state='watching';
    item.dueAt=iso(Date.parse(watch.dueAt));
    item.remindAt=watch.remindAt ? iso(Date.parse(watch.remindAt)) : null;
    schedule(item,now);
    record(item,iso(now),reschedule ? '已更新跟进时间' : item.meeting ? '已开始跟进会议行动项' : item.task ? '已开始定期核对工作项' : '已设站内提醒，不读取项目');
  }

  private link(owner: Owner, entry: Entry, task: Pick<PersonalTask, 'id' | 'projectId'>, now: number) {
    const { item } = entry;
    entry.grant = this.grant(owner, task.projectId, task.id) ?? missing();
    item.task = personalTask(this.main, task.projectId, task.id) ?? missing();
    item.evidence = personalEvidence(this.main, task.projectId, task.id) ?? missing();
    item.checkedAt = iso(now);
    item.state = 'once';
    item.dueAt = item.nextCheckAt = item.remindAt = null;
    record(item, iso(now), '已按本次授权核对工作项');
  }

  private async analyze(viewer: PersonalViewer, source: PersonalSource, allowed: () => boolean, linked: boolean) {
    const active = () => viewer.active() && this.enabled() && allowed();
    if (!active()) return missing();
    this.quota.take(requestHash([viewer.issuer, viewer.user]));
    if (!hasPersonalMaterial(source)) return taskSummary(null);
    const result = await discoverPersonal(this.rounds, source, active, linked);
    if (!active()) return missing();
    return result;
  }

  private meetingState(action:MeetingAction) {
    const phase=action.tracking?.phase;
    const status=phase ? {offered:'待认领',claimed:'已认领',submitted:'待验收',accepted:'已验收',withdrawn:'已撤回'}[phase] :
      {open:'待处理',doing:'进行中',done:'已完成',dropped:'已取消'}[action.state];
    const receipt=action.receipt;
    return {fingerprint:requestHash([action.version,action.task,receipt]),status:[status,action.owner,action.due,action.task?.publicNumber,
      receipt?.merge==='merged'?'已合入':'',receipt?.tests==='passed'?'测试通过':'',
      receipt?.releases.length?'有发布记录，请核对环境':''].filter(Boolean).join(' · ')};
  }

  async watchMeeting(viewer:PersonalViewer,form:MeetingWatch,notes:MeetingNotes) {
    const {projectId,noteId,actionId,dueAt,requestId}=form;
    const grant=this.grant(viewer,projectId)??missing();
    const find=()=>notes.owned(projectId,viewer.user,noteId).actions?.find(a=>a.id===actionId);
    const action=find()??missing();
    if (action.version!==form.version || !['open','doing'].includes(action.state)) return stale();
    const prior=this.db.get<RecordRow>(`SELECT * FROM personal_followups WHERE issuer=? AND user=? AND next_at IS NOT NULL
      AND json_extract(data,'$.meeting.actionId')=?`,viewer.issuer,viewer.user,actionId);
    if (prior) return present(this.load(prior).item);
    const source={text:action.text,title:action.text.slice(0,100),requestId:'meeting:'+requestId,watch:{dueAt}};
    const meeting={projectId,noteId,actionId,grant,...this.meetingState(action)};
    const valid=()=>viewer.active() && this.grant(viewer,projectId)===grant && find()?.version===form.version;
    return this.create({...viewer,active:valid},source,meeting);
  }

  async create(viewer: PersonalViewer, body: PersonalCreate, meeting?:PersonalItem['meeting']) {
    const hash = requestHash(meeting?{body,meeting}:body);
    const replay = () => {
      const row = this.db.get<RecordRow>('SELECT * FROM personal_followups WHERE issuer=? AND user=? AND request_id=?',
        viewer.issuer, viewer.user, body.requestId);
      if (row && row.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已使用');
      return row && present(this.load(row).item);
    };
    const existing = replay();
    if (existing) return existing;
    const { task, requestId, title, watch, ...source } = body;
    if (task && source.text === legacyTaskRequest) source.text = '';
    if (watch) validateWatch(watch,Date.now());
    assertPersonalTextSafe(title);
    const grant = task ? this.grant(viewer, task.projectId, task.id) ?? missing() : 0;
    const discovery = await this.analyze(viewer, source, () => !task || this.grant(viewer, task.projectId, task.id) === grant, !!task);
    if (meeting && !viewer.active()) return missing();
    const concurrent = replay();
    if (concurrent) return concurrent;
    if (meeting && this.db.get(`SELECT 1 FROM personal_followups WHERE issuer=? AND user=? AND next_at IS NOT NULL
      AND json_extract(data,'$.meeting.actionId')=?`,viewer.issuer,viewer.user,meeting.actionId)) return stale();
    const now = Date.now();
    const item = PersonalItem.parse({
      ...(meeting?{meeting}:{}),
      id: randomUUID(), version: 1, title, source, discovery, simulated: this.rounds.simulated,
      task: null, evidence: null, state: 'once', createdAt: iso(now), updatedAt: iso(now), checkedAt: null,
      nextCheckAt: null, dueAt: null, remindAt: null, notice: null, outcome: null, events: [],
    });
    if (hasPersonalMaterial(source)) record(item, iso(now), '已整理私人材料，未分享或派活');
    if (task) this.link(viewer, { item, grant, failures: 0 }, task, now);
    // No await after checking the active watch. A retry or another tab cannot schedule the task twice.
    if (watch) this.startWatch(viewer,item,watch,now);
    this.db.run(`INSERT INTO personal_followups(id,issuer,user,request_id,input_hash,data,version,grant_version,updated_at,unread,next_at)
      VALUES(?,?,?,?,?,?,1,?,?,0,?)`, item.id, viewer.issuer, viewer.user, requestId, hash, JSON.stringify(item), grant, item.updatedAt, item.nextCheckAt);
    return present(item);
  }

  private check(entry: Entry, now: number, automatic: boolean) {
    const { item } = entry;
    const task = item.task;
    if (item.meeting && this.meetings) {
      const {projectId,noteId,actionId}=item.meeting;
      const owner=this.main.get<{user:string}>('SELECT created_by AS user FROM visible_meeting_notes WHERE id=? AND project_id=?',noteId,projectId);
      const action=owner && this.meetings.owned(projectId,owner.user,noteId).actions?.find(a=>a.id===actionId);
      if (!action) return stale();
      const current=this.meetingState(action);
      if (current.fingerprint!==item.meeting.fingerprint) {
        Object.assign(item.meeting,current);
        record(item,iso(now),'行动项进展 · '+current.status,automatic);
      } else if (!automatic && !task) record(item,iso(now),'已核对会议行动项，暂无变化');
      item.checkedAt=iso(now);
      entry.failures=0;
      if (action.state==='done'||action.state==='dropped') {item.state='resolved';item.outcome=current.status;item.nextCheckAt=item.remindAt=null;}
    }
    if (!task) return;
    const proof = personalEvidence(this.main, task.projectId, task.id);
    if (!proof) { detach(item, iso(now), true); return; }
    const before = item.evidence;
    item.checkedAt = iso(now);
    entry.failures = 0;
    item.evidence = proof;
    if (before?.fingerprint !== proof.fingerprint) {
      const change = before?.deliveryVersion !== proof.deliveryVersion ? '交付版本已变化，请以新版本依据为准' : '工作项依据已变化，核对结果与答复草稿已更新';
      record(item, iso(now), change, automatic);
    } else if (!automatic) record(item, iso(now), '已核对，暂无新依据');
  }

  async command(viewer: PersonalViewer, id: string, command: PersonalCommand) {
    const entry = this.one(viewer, id);
    const { item } = entry;
    if (item.version !== command.expectedVersion) return stale();
    const action = command.action;
    if (finished(item) && action !== 'read' && action !== 'unlink') return stale();
    if (!this.enabled() && !['read', 'unlink', 'pause', 'stop'].includes(action))
      throw new RdError(ErrorCodes.forbidden, '当前已紧急停用');
    const now = Date.now(), at = iso(now);
    item.notice = null;
    switch (command.action) {
      case 'link':
        if (item.task) return stale();
        this.link(viewer, entry, command.task, now);
        break;
      case 'unlink':
        if (!item.task) return stale();
        detach(item, at, false);
        break;
      case 'check':
        if (!item.task && !item.meeting) return stale();
        this.check(entry, now, false);
        break;
      case 'watch': {
        if (item.meeting && !item.task) { this.check(entry,now,false); if (finished(item)) return stale(); }
        if (item.task) {
          this.check(entry, now, false);
          if (!item.task) return stale();
        }
        this.startWatch(viewer,item,command,now);
        break;
      }
      case 'append': {
        if (item.source.text === command.text || item.source.text.endsWith('\n\n' + command.text)) return present(this.one(viewer, id).item);
        const source = PersonalSource.parse({ ...item.source, text: [item.source.text, command.text].filter(Boolean).join('\n\n') });
        const result = await this.analyze(viewer, source, () => this.db.get<{ version: number }>(
          'SELECT version FROM personal_followups WHERE id=?', id)?.version === item.version, !!item.task);
        const fresh = this.one(viewer, id);
        if (fresh.item.version !== item.version) return stale();
        // A silent check may have advanced the clock without changing the visible version.
        item.checkedAt = fresh.item.checkedAt;
        item.nextCheckAt = fresh.item.nextCheckAt;
        entry.failures = fresh.failures;
        item.simulated = this.rounds.simulated;
        item.source = source;
        item.discovery = result;
        const updated = Date.now();
        record(item, iso(updated), '已合并新材料，更新核对清单和草稿');
        if (item.state === 'watching' && result.findings.some(f => f.kind === 'withdrawal' && command.text.includes(f.quote))) {
          item.state = 'paused';
          item.nextCheckAt = null;
          record(item, iso(updated), '新材料涉及撤回，已暂停，请确认是否继续', true);
        }
        break;
      }
      case 'pause':
        if (item.state !== 'watching') return stale();
        item.state = 'paused';
        item.nextCheckAt = null;
        record(item, at, '已暂停检查与提醒');
        break;
      case 'resolve':
      case 'stop':
        if (command.action === 'resolve') assertPersonalTextSafe(command.outcome);
        item.state = command.action === 'resolve' ? 'resolved' : 'stopped';
        item.outcome = command.action === 'resolve' ? command.outcome : null;
        item.remindAt = item.nextCheckAt = null;
        record(item, at, item.outcome ? '本人已确认解决' : '本人已停止跟进，未改动原任务');
        break;
      case 'read': break;
    }
    return this.save(viewer, entry);
  }

  delete(owner: Owner, id: string, version: number) {
    if (this.one(owner, id).item.version !== version) return stale();
    this.db.run('DELETE FROM personal_followups WHERE issuer=? AND user=? AND id=?', owner.issuer, owner.user, id);
  }

  /** Called even by the enterprise maintenance loop. A missed deadline never extends a read grant. */
  tick(now: number) {
    const at = iso(now), running = this.enabled();
    const enterprise = Number(Boolean(this.access));
    const rows = this.db.all<RecordRow>(`SELECT * FROM personal_followups WHERE next_at IS NOT NULL
      AND (issuer<>'')=? AND next_at<=? ORDER BY next_at LIMIT 64`, enterprise, running ? at : '9999');
    if (running && this.changed.size) {
      rows.push(...this.db.all<RecordRow>(`SELECT * FROM personal_followups WHERE next_at IS NOT NULL AND next_at>?
        AND (issuer<>'')=? AND json_extract(data,'$.task.id') IN (SELECT value FROM json_each(?))
        ORDER BY next_at LIMIT 64`, at, enterprise, JSON.stringify([...this.changed])));
    }
    this.changed.clear();
    for (const row of rows) {
      const entry = this.load(row), { item } = entry;
      if (item.state !== 'watching' || !item.dueAt) continue;
      if (!running) {
        item.state = 'paused';
        record(item, at, '系统停用，跟进已暂停', true);
      } else if (now >= Date.parse(item.dueAt)) {
        item.state = 'expired';
        item.remindAt = null;
        record(item, at, '已到截止时间，已停止检查，请确认结果或重新委托', true);
      } else {
        try { this.check(entry, now, true); }
        catch {
          if (++entry.failures >= 3) item.state = 'paused';
          record(item, at, entry.failures >= 3 ? '连续核对失败，已暂停' : '本次核对失败，保留上次依据', entry.failures >= 3);
        }
        if (item.state === 'watching' && item.remindAt && now >= Date.parse(item.remindAt)) {
          item.remindAt = null;
          record(item, at, '到约定提醒时间了，请核对进展并确认下一步', true);
        }
      }
      const previous = item.nextCheckAt;
      schedule(item, now);
      // An early hint must never postpone the regular check (even if the write rolled back).
      if (running && previous && previous > at && item.nextCheckAt && item.nextCheckAt > previous) item.nextCheckAt = previous;
      this.save(row, entry, item.updatedAt === at);
    }
  }
}
