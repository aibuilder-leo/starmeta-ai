import { recordTaskNote } from './task-notes';
import { randomBytes, randomUUID } from 'node:crypto';
import { ErrorCodes, GroupSummary, GroupWorkPlan, RdError, requestHash, TaskNoteBody, wpsGroupProgress, wpsGroupSupplement, wpsNewTask, wpsTaskNumbers, wpsGroupUsers, type CallerContext, type GroupRecommendation, type TaskState, type WpsPilot } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { log } from '../log';
import type { WpsTransport } from '../wps-gateway-client';
import type { Store } from '../store';
import type { ReadOnlyRounds } from '../chat/discussion';
import { candidates, currentRoster, propose, recommend } from '../chat/group-planning';
import { saveGroupWork } from '../chat/group-work';
import { workById, workCommand } from '../chat/group-dispatch';
import type { ProjectAccess } from './ports';
import type { P1StartRequests } from './start-requests';
import type { ApprovalResult } from './wps-native-card';

type Input = {
  projectId: string; chatId: string; chatType: 'p2p' | 'group'; requestId: string; text: string;
  caller: CallerContext; active: (originGroup?: string) => boolean; quoteMsgId?: string; sourceMessageId?: string;
};
type Scope = { account: string; origin: string };
type Proposal = { work_id: string; group_id: string; chat_id: string; version: number; account_key: string;
  origin: string; request_id: string; input_hash: string; code: string; expires_at: number; state: string };
export type WpsGroupResult = { privateText: string; groupText?: string; groupId?: string; approvalCode?: string; outcome?: ApprovalResult };

const expired = '确认码无效、已过期或群组已更新。请重新派活。';
const progressLabels: Record<TaskState, string> = {
  queued: '正在排队', understanding: '正在分析需求', waiting: '等待处理', running: '正在执行', verifying: '正在验证',
  review: '等待验收', done: '已完成', partial: '已部分验收', failed: '执行失败', stopped: '已暂停', cancelled: '已取消',
};
const safe = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();

/**
 * Adapts an authenticated WPS group to the existing group-planning and group-work
 * tables. It deliberately keeps the WPS chat ID separate from the internal group ID.
 */
export class WpsGroupBridge {
  private readonly db: Db;
  private readonly chatDb: Db;

  constructor(private readonly options: {
    db: Db; chatDb: Db; store: Store; rounds: ReadOnlyRounds; access: ProjectAccess;
    start: Pick<P1StartRequests, 'start'>; pilot: WpsPilot; companyId: string; publicOrigin?: string;
  }) {
    this.db = options.db;
    this.chatDb = options.chatDb;
    this.db.exec(`CREATE TABLE IF NOT EXISTS wps_group_bindings (
      chat_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
      group_id TEXT NOT NULL UNIQUE REFERENCES chat_groups(id) ON DELETE CASCADE, users_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS wps_group_bindings_project ON wps_group_bindings(project_id);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS wps_group_message_map (
      message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES group_works(id) ON DELETE CASCADE
    ); CREATE INDEX IF NOT EXISTS wps_group_message_map_chat ON wps_group_message_map(chat_id,message_id);`);
    this.chatDb.exec(`CREATE TABLE IF NOT EXISTS wps_group_proposals (
      work_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, chat_id TEXT NOT NULL, version INTEGER NOT NULL,
      account_key TEXT NOT NULL, origin TEXT NOT NULL, request_id TEXT NOT NULL, input_hash TEXT NOT NULL,
      code TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'proposed',
      UNIQUE(account_key,request_id), UNIQUE(account_key,code)
    ); CREATE INDEX IF NOT EXISTS wps_group_proposal_expiry ON wps_group_proposals(expires_at,state);`);
  }

  private authorize(input: Input) {
    if (input.caller.kind !== 'user' || input.projectId !== this.options.pilot.projectId || !input.active())
      throw new RdError(ErrorCodes.forbidden, 'WPS 身份或项目权限已变化');
    this.options.access.require(input.caller, 'dispatch', { projectId: input.projectId, kind: 'project' });
  }

  private readGroup(input: Input, chatId = input.chatId): GroupSummary | undefined {
    const users = wpsGroupUsers(this.options.pilot, chatId).map(user => user.userId);
    if (!input.active(chatId) || !users.includes(input.caller.subjectId) || users.some(user =>
      !this.db.get('SELECT 1 FROM p1_project_members WHERE project_id=? AND user_id=?', input.projectId, user)))
      throw new RdError(ErrorCodes.forbidden, '请核对 WPS 群名单和项目成员');
    const binding = this.boundGroup(chatId, input.projectId, users);
    if (!binding) return;
    const { row, ids } = binding;
    const employeeIds = ids('employee').filter(id => this.options.store.activeEmployeeProjects(id).includes(row.project_id));
    const team = this.db.get<{ mode: 'smart'|'manual'; leadEmployeeId: string }>(
      'SELECT mode,lead_id AS leadEmployeeId FROM group_teams WHERE group_id=?', row.id);
    return GroupSummary.parse({ id: row.id, projectId: row.project_id, name: row.name, updatedAt: row.updated_at,
      version: row.version, canManage: row.created_by === input.caller.subjectId,
      team: team && employeeIds.includes(team.leadEmployeeId) ? team : null,
      employeeIds, userIds: ids('user') });
  }

  private boundGroup(chatId: string, projectId: string, users: string[]) {
    const row = this.db.get<{ id: string; project_id: string; name: string; version: number; created_by: string; updated_at: string;
      archived: number; company_id: string; bound_project: string; users_json: string }>(
      `SELECT g.id,g.project_id,g.name,g.version,g.created_by,g.updated_at,g.archived,b.company_id,b.project_id AS bound_project,b.users_json
        FROM wps_group_bindings b JOIN chat_groups g ON g.id=b.group_id WHERE b.chat_id=?`, chatId);
    if (!row) return;
    const members = this.db.all<{ member_kind: string; member_id: string }>(
      'SELECT member_kind,member_id FROM chat_group_members WHERE group_id=? ORDER BY rowid', row.id);
    const ids = (kind: string) => members.filter(item => item.member_kind === kind).map(item => item.member_id);
    // Adding members to an existing group would also grant access to its history.
    // Keep both the original binding and the current internal membership pinned.
    const matches = (ids: unknown) => Array.isArray(ids) && ids.length === users.length && users.every(id => ids.includes(id));
    let bound: unknown;
    try { bound = JSON.parse(row.users_json); } catch { bound = null; }
    if (row.archived || row.company_id !== this.options.companyId || row.bound_project !== projectId ||
        row.project_id !== projectId || !matches(bound) || !matches(ids('user')))
      throw new RdError(ErrorCodes.forbidden, 'WPS 群绑定已变化，请核对原群名单或使用新群');
    return { row, ids };
  }

  source(groupId: string): GroupSummary['wps'] {
    const row = this.db.get<{ chat_id: string; company_id: string; project_id: string }>(
      'SELECT chat_id,company_id,project_id FROM wps_group_bindings WHERE group_id=?', groupId);
    if (!row) return;
    const { pilot, companyId } = this.options;
    return row.company_id === companyId && row.project_id === pilot.projectId && pilot.groups.includes(row.chat_id) ? 'linked' : 'history';
  }

  nextNameSync = 0;

  async refreshNames(read: NonNullable<WpsTransport['groupName']>, active: (chatId: string) => boolean) {
    const { pilot } = this.options;
    this.nextNameSync = Date.now() + 5 * 60_000;
    const bindings = this.db.all<{ chat_id: string }>(
      'SELECT b.chat_id FROM wps_group_bindings b JOIN chat_groups g ON g.id=b.group_id WHERE g.archived=0 AND b.project_id=? AND b.company_id=?',
      pilot.projectId, this.options.companyId);
    for (const { chat_id: chatId } of bindings) {
      if (!pilot.groups.includes(chatId)) continue;
      const users = wpsGroupUsers(pilot, chatId).map(user => user.userId);
      const current = () => active(chatId) && users.length ? this.boundGroup(chatId, pilot.projectId, users)?.row : undefined;
      try {
        const before = current();
        if (!before) continue;
        const { name } = await read({ chatId });
        const after = current();
        if (after?.id !== before.id || after.name === name) continue;
        // Display metadata only. A rename must not reorder chats or invalidate a pending dispatch.
        this.db.run('UPDATE chat_groups SET name=? WHERE id=? AND archived=0', name, after.id);
      } catch {
        // Keep the last verified name on revocation, a gateway upgrade or a temporary outage.
        log.warn('wps_group_name_unavailable');
      }
    }
  }

  private namedEmployee(roster: Awaited<ReturnType<typeof candidates>>, text: string) {
    const matches = roster.filter(item => item.name.trim() && text.toLocaleLowerCase().includes(item.name.toLocaleLowerCase()));
    if (matches.length > 1) throw new RdError(ErrorCodes.validation, '群内点名存在重名，请在星伴工作台选择主 Agent');
    return matches[0]?.employeeId;
  }

  private async teamFor(input: Input, text: string, existing: GroupSummary | undefined) {
    const all = await candidates(this.options.store, input.projectId);
    const hinted = this.namedEmployee(all, text);
    const existingReady = existing?.team && existing.employeeIds.every(id => all.some(item => item.employeeId === id))
      && all.some(item => item.employeeId === existing.team!.leadEmployeeId);
    if (existingReady && !hinted) return { roster: all.filter(item => existing!.employeeIds.includes(item.employeeId)), team: undefined };
    const active = () => input.active() && currentRoster(this.options.store, input.projectId, all);
    const team = await recommend(this.options.rounds, all, text, active, hinted ? { leadEmployeeId: hinted } : undefined);
    return { roster: all.filter(item => team.employeeIds.includes(item.employeeId)), team };
  }

  private persistGroup(input: Input, existing: GroupSummary | undefined, team: GroupRecommendation | undefined): GroupSummary {
    const current = this.readGroup(input);
    if (current?.id !== existing?.id || current?.version !== existing?.version) throw new RdError(ErrorCodes.version_conflict, expired);
    if (existing && !team) return existing;
    const employeeIds = team?.employeeIds ?? existing?.employeeIds ?? [];
    const lead = team?.leadEmployeeId ?? existing?.team?.leadEmployeeId;
    if (!lead || !employeeIds.includes(lead)) throw new RdError(ErrorCodes.assignment_invalid, '没有可用的主 Agent');
    const at = new Date().toISOString();
    if (!existing) {
      const id = randomUUID();
      const users = wpsGroupUsers(this.options.pilot, input.chatId).map(user => user.userId);
      this.db.tx(() => {
        this.db.run('INSERT INTO chat_groups(id,project_id,name,created_by,created_at,updated_at,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?)',
          id, input.projectId, 'WPS 群协作', input.caller.subjectId, at, at, 'wps:' + input.chatId, requestHash([this.options.companyId, input.chatId]));
        for (const user of users) this.db.run("INSERT INTO chat_group_members VALUES(?,'user',?)", id, user);
        for (const employee of new Set(employeeIds)) this.db.run("INSERT INTO chat_group_members VALUES(?,'employee',?)", id, employee);
        this.db.run('INSERT INTO group_teams(group_id,mode,lead_id) VALUES(?,?,?)', id, 'smart', lead);
        this.db.run('INSERT INTO wps_group_bindings(chat_id,company_id,project_id,group_id,users_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
          input.chatId, this.options.companyId, input.projectId, id, JSON.stringify(users), at, at);
      });
      this.nextNameSync = 0;
      return this.readGroup(input)!;
    }
    this.db.tx(() => {
      this.db.run('DELETE FROM group_teams WHERE group_id=?', existing.id);
      this.db.run('INSERT INTO group_teams(group_id,mode,lead_id) VALUES(?,?,?)', existing.id, 'smart', lead);
      for (const employee of new Set(employeeIds)) this.db.run("INSERT OR IGNORE INTO chat_group_members VALUES(?,'employee',?)", existing.id, employee);
      this.db.run('UPDATE chat_groups SET version=version+1,updated_at=? WHERE id=?', at, existing.id);
      this.db.run('UPDATE wps_group_bindings SET updated_at=? WHERE chat_id=?', at, input.chatId);
    });
    return this.readGroup(input)!;
  }

  private preview(group: GroupSummary, text: string, work: ReturnType<typeof workById>) {
    const lead = this.options.store.mustEmployee(work.lead_id).name;
    const plan = GroupWorkPlan.parse(JSON.parse(work.plan_json));
    const delivery = plan.workKind === 'analysis' ? '只读分析，仅交付报告' : work.diff_only ? '仅交付代码差异' : '按项目设置交付代码';
    const delegates = plan.delegates.map(item => this.options.store.mustEmployee(item.employeeId).name);
    const reviewer = plan.reviewEmployeeId ? this.options.store.mustEmployee(plan.reviewEmployeeId).name : undefined;
    const groupText = `已生成群协作任务草稿，主责 ${safe(lead)}${delegates.length ? `，协作 ${delegates.map(safe).join('、')}` : ''}${reviewer ? `，交叉评审 ${safe(reviewer)}` : ''}。请在与星伴的私聊中确认后启动。`;
    const privateText = ['群协作任务草稿（未启动）', '需求 · ' + safe(text), '交付 · ' + delivery, '主责 · ' + safe(lead),
      delegates.length ? '协作 · ' + delegates.map(safe).join('、') : '协作 · 无', reviewer ? '交叉评审 · ' + safe(reviewer) : '',
      '验收条件', ...plan.acceptance.map((item, i) => `${i + 1}. ${safe(item)}`)].filter(Boolean).join('\n');
    return { groupText, privateText };
  }

  /** Resolve within the currently authorized group. Never fall back to a project-wide search. */
  private async follow(input: Input, groupId: string | undefined, scope: Scope): Promise<WpsGroupResult> {
    const missing = {privateText:'未找到唯一的群任务。请回复原派活消息，或写明本群工作项编号，例如「T-1001 查看进度」。'};
    const numbers = wpsTaskNumbers(input.text);
    if (!groupId || numbers.length>1) return missing;
    const quoted = input.quoteMsgId && this.db.get<{work_id:string}>(
      'SELECT work_id FROM wps_group_message_map WHERE message_id=? AND chat_id=?',input.quoteMsgId,input.chatId);
    if (input.quoteMsgId && !quoted) return missing;
    const rows = this.db.all<{id:string}>(`SELECT w.id FROM group_works w LEFT JOIN tasks t ON t.id=w.task_id
      WHERE w.group_id=? AND (? IS NULL OR w.id=?) AND (? IS NULL OR t.public_number=?)
      AND t.archived_at IS NULL AND t.deleted_at IS NULL AND t.group_dissolved_at IS NULL LIMIT 2`,
      groupId,quoted?quoted.work_id:null,quoted?quoted.work_id:null,numbers[0]??null,numbers[0]??null);
    if (rows.length!==1) return missing;
    const work=workById(this.options.store,groupId,rows[0]!.id);
    const task=work.task_id ? this.options.store.mustTask(work.task_id) : undefined;
    if (task) {
      if (task.project_id!==input.projectId) return missing;
      this.options.access.require(input.caller,'read',{kind:'task',projectId:input.projectId,taskId:task.id});
    }
    const number=task?.public_number || task?.id;
    if (wpsGroupSupplement(input.text)) {
      if (!quoted && !numbers.length) return missing;
      if (!task) return {privateText:'原任务还未启动。请先取消原草稿，再把补充条件和完整要求一起发来。'};
      const body=TaskNoteBody.safeParse({expectedVersion:task.version,text:input.text});
      if (!body.success) return {privateText:'请将变更建议整理到 2000 字内，再引用原任务补充。'};
      await recordTaskNote(this.options.store,this.options.access,input.caller,task.id,body.data,'wps',
        requestHash([scope.origin,input.sourceMessageId??input.requestId]));
      const link=this.options.publicOrigin ? '\n'+this.options.publicOrigin.replace(/\/$/u,'')+'/#/v3/g/'+encodeURIComponent(task.id)+'?shell=3' : '';
      const status=`工作项 ${number} 已收到变更建议，尚未修改计划或启动返工。`;
      return {privateText:status+'\n本次补充：'+safe(body.data.text)+'\n请在任务群核对，待审时可将它用作退回意见。'+link,
        groupText:status,groupId:input.chatId};
    }
    if (!wpsGroupProgress(input.text)) return {privateText:'请说明要「查看进度」「补充验收条件」还是「另开任务」。未新建任务。'};
    const proposal=this.chatDb.get<Proposal>('SELECT * FROM wps_group_proposals WHERE work_id=?',work.id);
    const version=task && task.delivery_version>0 ? `，交付版本 v${task.delivery_version}` : '';
    const status=task ? `工作项 ${number} ${progressLabels[task.state]}${version}。详情请在星伴工作台查看。` :
      proposal?.state==='cancelled' ? '该群协作草稿已取消，未启动工作项。' :
      !proposal || proposal.expires_at<=Date.now() ? '该群协作草稿已过期，未启动工作项。' :
      '该群协作草稿仍待发起人私聊确认，尚未启动工作项。';
    return {privateText:status,groupText:status,groupId:input.chatId};
  }

  async propose(input: Input, scope: Scope): Promise<WpsGroupResult> {
    if (input.chatType !== 'group') throw new RdError(ErrorCodes.forbidden, '请在已接入的 WPS 群中派活');
    if (input.caller.kind!=='user' || input.projectId!==this.options.pilot.projectId || !input.active())
      throw new RdError(ErrorCodes.forbidden, 'WPS 身份或项目权限已变化');
    this.options.access.require(input.caller,'read',{projectId:input.projectId,kind:'project'});
    const existing = this.readGroup(input);
    if (!wpsNewTask.test(input.text) && (input.quoteMsgId || wpsTaskNumbers(input.text).length ||
      wpsGroupProgress(input.text) || wpsGroupSupplement(input.text))) return this.follow(input,existing?.id,scope);
    this.authorize(input);
    input = {...input,text:input.text.replace(wpsNewTask,'').trim()};
    if (!input.text) return {privateText:'请在「另开任务」之后写明需求和验收条件。'};
    const hash = requestHash({ projectId: input.projectId, chatId: input.chatId, requestId: input.requestId, text: input.text });
    const prior = this.chatDb.get<Proposal>('SELECT * FROM wps_group_proposals WHERE account_key=? AND request_id=?', scope.account, input.requestId);
    if (prior) {
      if (prior.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, 'WPS 消息编号已使用');
      if (!existing || existing.id !== prior.group_id || existing.version !== prior.version) throw new RdError(ErrorCodes.version_conflict, expired);
      return { ...this.preview(existing, input.text, workById(this.options.store, existing.id, prior.work_id)), groupId: input.chatId };
    }
    const prepared = await this.teamFor(input, input.text, existing);
    this.authorize(input);
    const group = this.persistGroup(input, existing, prepared.team);
    const roster = prepared.roster.length ? prepared.roster : await candidates(this.options.store, input.projectId, group.employeeIds);
    const active = () => input.active() && currentRoster(this.options.store, input.projectId, roster);
    const draft = await propose(this.options.store, this.options.rounds, group, roster, input.text, active);
    this.authorize(input);
    const current = this.readGroup(input);
    if (current?.id !== group.id || current.version !== group.version) throw new RdError(ErrorCodes.version_conflict, expired);
    const work = saveGroupWork(this.options.store, group, input.caller.subjectId,
      { text: input.text, requestId: 'wps:' + input.requestId }, hash, draft);
    if (input.sourceMessageId) this.db.run('INSERT OR REPLACE INTO wps_group_message_map(message_id,chat_id,work_id) VALUES(?,?,?)',
      input.sourceMessageId, input.chatId, work.id);
    const code = randomBytes(4).toString('hex').toUpperCase();
    const expires = Date.now() + 30 * 60_000;
    this.chatDb.run('INSERT INTO wps_group_proposals(work_id,group_id,chat_id,version,account_key,origin,request_id,input_hash,code,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      work.id, group.id, input.chatId, group.version, scope.account, scope.origin, input.requestId, hash, code, expires);
    const preview = this.preview(group, input.text, work);
    return { privateText: preview.privateText + `\n请本人在 30 分钟内回复「确认 ${code}」启动，或回复「取消 ${code}」放弃。`,
      approvalCode: code, groupText: preview.groupText, groupId: input.chatId };
  }

  async decide(input: Input, scope: Scope, code: string, confirm: boolean): Promise<WpsGroupResult | undefined> {
    this.authorize(input);
    const row = this.chatDb.get<Proposal>(`SELECT * FROM wps_group_proposals WHERE account_key=? AND code=?
      AND (origin=? OR ?='p2p')`, scope.account, code, scope.origin, input.chatType);
    if (!row) return;
    if (input.chatType === 'group' && input.chatId !== row.chat_id) return { privateText: expired };
    if (row.state === 'confirmed') return { privateText: '该草稿已确认，不会重复启动工作项。' };
    if (row.state === 'cancelled') return { privateText: '该草稿已取消，未启动工作项。' };
    if (row.expires_at <= Date.now() || row.state === 'expired') {
      this.chatDb.run("UPDATE wps_group_proposals SET state='expired' WHERE work_id=? AND state='proposed'", row.work_id);
      return { privateText: '该群协作草稿已过期，未启动工作项。请重新派活。', outcome: 'expired' };
    }
    const group = this.readGroup(input, row.chat_id);
    if (!group || group.id !== row.group_id || group.version !== row.version) return { privateText: expired, outcome: 'expired' };
    const work = workById(this.options.store, group.id, row.work_id);
    if (work.author_id !== input.caller.subjectId) return { privateText: expired };
    if (!confirm) {
      this.chatDb.run("UPDATE wps_group_proposals SET state='cancelled' WHERE work_id=? AND state='proposed'", row.work_id);
      return { privateText: '已取消群协作任务草稿，未启动工作项。', outcome: 'cancelled' };
    }
    const guard = () => {
      this.authorize(input);
      const current = this.readGroup(input, row.chat_id);
      if (Date.now() >= row.expires_at || current?.id !== group.id || current.version !== row.version)
        throw new RdError(ErrorCodes.forbidden, expired);
    };
    if (!work.task_id) {
      const command = workCommand(group, work, { kind: 'user', issuer: input.caller.issuer, subjectId: input.caller.subjectId });
      await this.options.start.start(input.caller, { ...command.body, projectId: input.projectId, cardSource: command.source },
        command.body.requestId, guard, 'im_wps');
    }
    const current = workById(this.options.store, group.id, row.work_id);
    const task = current.task_id ? this.options.store.mustTask(current.task_id) : undefined;
    if (!task) throw new RdError(ErrorCodes.version_conflict, '群协作工作项尚未创建');
    this.chatDb.run("UPDATE wps_group_proposals SET state='confirmed' WHERE work_id=? AND state='proposed'", row.work_id);
    const number = task.public_number || task.id;
    return { privateText: `工作项 ${number} 已创建，后续审批、执行和验收请在星伴处理。` +
        (this.options.publicOrigin ? `\n${this.options.publicOrigin.replace(/\/$/u, '')}/#/v3/w/${encodeURIComponent(number)}` : ''),
      outcome: 'confirmed', groupText: task.work_kind === 'analysis' ? `只读分析工作项 ${number} 已启动，将交付分析报告。` :
        `群协作工作项 ${number} 已启动，主责和专家团将按任务卡继续跟进。`, groupId: row.chat_id };
  }
}
