import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ErrorCodes, GROUP_USER_LIMIT, GroupCreate, GroupInviteChoices, GroupInviteQuery, GroupPatch, GroupPost, GroupSummary, RdError, requestHash, type GroupMessage } from '@starmeta-ai/contracts/rd';
import type { Store } from '../store';
import type { ControlPlane } from '../control-plane';
import { registerGroupWork } from './group-work';
import { candidates, requireLead } from './group-planning';
import type { P1Http } from '../p1/http';
import { MinuteLimit } from '../limits';
import { mentions, recentMessages, type ReadOnlyRounds } from './discussion';
import { groupMeetingContext, searchMeetingKnowledge } from '../knowledge/meetings';

type GroupRow = { id: string; project_id: string; name: string; version: number; created_by: string; updated_at: string; input_hash: string };
type Person = { userId: string; active: () => boolean; canRead: (projectId: string) => boolean };
const missing = (): never => { throw new RdError(ErrorCodes.not_found, '群组不存在'); };
const route = '/api/groups/:id';
const columns = 'seq,id,author_id AS authorId,author_kind AS authorKind,reply_to AS replyTo,state,created_at AS createdAt,text';
const groupId = (req: FastifyRequest) => (req.params as { id: string }).id;

export function memberContext(req: FastifyRequest, store: Store, p1?: P1Http): Person {
  const identity = p1?.collaborationIdentity(req);
  return { userId: identity?.userId ?? 'local', active: identity?.active ?? (() => true),
    canRead(projectId) {
      try { return Boolean(store.getProject(projectId)) && (!p1 || p1.projectScope(req).includes(projectId)); }
      catch { return false; }
    } };
}

export function registerGroups(app: FastifyInstance, cp: ControlPlane, rounds: ReadOnlyRounds, p1?: P1Http,
  wpsGroups?: { source(groupId: string): GroupSummary['wps'] }) {
  const store = cp.store;
  const db = store.database;
  const person = (req: FastifyRequest) => memberContext(req, store, p1);
  const limit = new MinuteLimit(20);
  const watchers = new Map<string, Set<() => void>>();
  const notify = (group: string) => { for (const update of watchers.get(group) ?? []) update(); };
  db.run("UPDATE chat_group_messages SET state='failed' WHERE state='running'");
  function read(id: string, who: Person) {
    const row = db.get<GroupRow>("SELECT g.* FROM chat_groups g JOIN chat_group_members m ON g.id=m.group_id WHERE g.id=? AND archived=0 AND m.member_kind='user' AND m.member_id=?", id, who.userId);
    if (!row || !who.active() || !who.canRead(row.project_id)) return missing();
    const members = db.all<{ member_kind: string; member_id: string }>('SELECT member_kind,member_id FROM chat_group_members WHERE group_id=? ORDER BY rowid', id);
    const ids = (kind: string) => members.filter(m => m.member_kind === kind).map(m => m.member_id);
    const employeeIds = ids('employee').filter(e => store.activeEmployeeProjects(e).includes(row.project_id));
    const team = db.get<{ leadEmployeeId: string }>('SELECT mode,lead_id AS leadEmployeeId FROM group_teams WHERE group_id=?', id);
    return GroupSummary.parse({ id, projectId: row.project_id, name: row.name, wps: wpsGroups?.source(id), updatedAt: row.updated_at, version: row.version, archived: false,
      team: team && employeeIds.includes(team.leadEmployeeId) ? team : null, canManage: row.created_by === who.userId, employeeIds, userIds: ids('user') });
  }
  registerGroupWork(app, cp, rounds, p1, (req, id = groupId(req)) => read(id, person(req)), notify,
    (req, group, requestId, hash) => insertGroup(person(req), group.id, group, requestId, hash));

  function insertGroup(who: Person, id: string, body: Pick<GroupSummary, 'projectId'|'name'|'userIds'|'employeeIds'|'team'>,
    requestId: string, hash: string) {
    const at = new Date().toISOString();
    db.run('INSERT INTO chat_groups(id,project_id,name,created_by,created_at,updated_at,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?)',
      id, body.projectId, body.name, who.userId, at, at, requestId, hash);
    membership(id, body.projectId, who, body.userIds, body.employeeIds);
    setLead(id, body.team);
    store.audit('group.created', id, {});
  }

  async function checkLead(projectId: string, team: GroupSummary['team'], employees: string[]) {
    if (!team) return;
    if (!employees.includes(team.leadEmployeeId)) throw new RdError(ErrorCodes.assignment_invalid, '请重新指定群内的主 Agent');
    requireLead(await candidates(store, projectId, [team.leadEmployeeId]), team.leadEmployeeId);
  }
  function setLead(groupId: string, team: GroupSummary['team']) {
    db.run('DELETE FROM group_teams WHERE group_id=?', groupId);
    if (team) db.run('INSERT INTO group_teams(group_id,mode,lead_id) VALUES(?,?,?)', groupId, team.mode, team.leadEmployeeId);
  }
  function membership(id: string, projectId: string, who: Person, userIds: string[], employeeIds: string[]) {
    const users = new Set([who.userId, ...userIds]);
    if (users.size > GROUP_USER_LIMIT) throw new RdError(ErrorCodes.validation, '群组成员人数已达上限');
    db.run('DELETE FROM chat_group_members WHERE group_id=?', id);
    for (const user of users) {
      if (p1 ? !db.get('SELECT 1 FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, user) : user !== 'local') missing();
      db.run("INSERT INTO chat_group_members VALUES(?,'user',?)", id, user);
    }
    for (const emp of new Set(employeeIds)) {
      if (!store.activeEmployeeProjects(emp).includes(projectId) || store.mustEmployee(emp).state !== 'ready') missing();
      db.run("INSERT INTO chat_group_members VALUES(?,'employee',?)", id, emp);
    }
  }
  function respond(who: Person, group: GroupSummary, employeeId: string, reply: string, source: string) {
    const active = () => {
      try {
        const latest = read(group.id, who);
        return latest.version === group.version && latest.employeeIds.includes(employeeId) && store.mustEmployee(employeeId).state === 'ready';
      } catch { return false; }
    };
    const persona = rounds.persona(employeeId, group.projectId);
    if (!persona || !active()) {
      db.run("UPDATE chat_group_messages SET state='failed' WHERE id=? AND state='running'", reply);
      return notify(group.id);
    }
    const recent = db.all<GroupMessage>('SELECT ' + columns + " FROM chat_group_messages WHERE group_id=? AND state='posted' AND seq<=(SELECT seq FROM chat_group_messages WHERE id=?) ORDER BY seq DESC LIMIT 30", group.id, source).reverse();
    let citations: string[] = [];
    const hits = searchMeetingKnowledge(db, group.projectId, recent.at(-1)?.text ?? '');
    const finish = (text?: string) => {
      const success = text && active() && !store.getSetting('kill_switch');
      db.tx(() => {
        db.run("UPDATE chat_group_messages SET state=?,text=? WHERE id=? AND state='running'", success ? 'posted' : 'failed', success ? text : '', reply);
        if (success && citations.length) db.run('INSERT OR IGNORE INTO chat_group_sources VALUES(?,?)', reply, JSON.stringify(citations));
        if (success && hits.length) db.run('INSERT INTO chat_group_meeting_sources VALUES(?,?)', reply,
          JSON.stringify(hits.map(hit => ({ noteId: hit.documentId, title: hit.title, locator: hit.locator }))));
      });
      notify(group.id);
    };
    void rounds.run('group', persona + '\n在项目群里只讨论本条提问。需要实际操作时请建议用户整理成任务。' + groupMeetingContext(hits), recentMessages(recent), active,
      () => '本地模拟 · 我收到了这条讨论。可以先列出预期行为、影响范围和验收条件，再整理成任务。', { id: employeeId, query: recent.at(-1)?.text ?? '', cite: urls => { citations = urls; } })
      .then(finish, () => finish());
  }

  app.get('/api/groups', async req => {
    const who = person(req);
    const groups: GroupSummary[] = [];
    const rows = db.all<{ id: string; project_id: string }>("SELECT g.id,g.project_id FROM chat_groups g JOIN chat_group_members m ON m.group_id=g.id WHERE archived=0 AND member_kind='user' AND member_id=? ORDER BY g.updated_at DESC", who.userId);
    for (const row of rows) if (who.canRead(row.project_id)) groups.push(read(row.id, who));
    return { groups };
  });
  app.post('/api/groups', async (req, reply) => {
    const body = GroupCreate.parse(req.body), who = person(req);
    if (!who.canRead(body.projectId)) return missing();
    p1?.cardDispatcher(req, body.projectId);
    const known = db.get<GroupRow>('SELECT * FROM chat_groups WHERE created_by=? AND request_id=?', who.userId, body.requestId);
    if (known) {
      if (known.input_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已使用');
      return read(known.id, who);
    }
    if (body.team) {
      await checkLead(body.projectId, body.team, body.employeeIds);
      p1?.cardDispatcher(req, body.projectId);
      const raced = db.get<GroupRow>('SELECT * FROM chat_groups WHERE created_by=? AND request_id=?', who.userId, body.requestId);
      if (raced) {
        if (raced.input_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已使用');
        return read(raced.id, who);
      }
    }
    const id = randomUUID();
    db.tx(() => insertGroup(who, id, body, body.requestId, requestHash(body)));
    return reply.code(201).send(read(id, who));
  });
  // Use the same project authority as creating a group. Membership administration stays owner-only.
  if (p1) app.get('/api/groups/invitees', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { projectId, query } = GroupInviteQuery.parse(req.query);
    const who = person(req);
    if (!who.active() || !who.canRead(projectId)) return missing();
    p1.cardDispatcher(req, projectId);
    const rows = db.all(
      'SELECT m.user_id AS userId,u.display_name AS displayName FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id ' +
      'WHERE m.project_id=? AND m.user_id<>? AND instr(lower(u.display_name),lower(?))>0 ' +
      'ORDER BY u.display_name COLLATE NOCASE,m.user_id LIMIT ?', projectId, who.userId, query, GROUP_USER_LIMIT + 1);
    return GroupInviteChoices.parse({ projectId, members: rows.slice(0, GROUP_USER_LIMIT), more: rows.length > GROUP_USER_LIMIT });
  });
  app.get(route, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const group = read(groupId(req), person(req));
    if (!p1) return group;
    const people = db.all(
      'SELECT m.user_id AS userId,u.display_name AS displayName FROM chat_group_members g ' +
      'JOIN p1_project_members m ON m.project_id=? AND m.user_id=g.member_id JOIN auth_users u ON u.id=m.user_id ' +
      "WHERE g.group_id=? AND g.member_kind='user' ORDER BY g.rowid", group.projectId, group.id);
    return GroupSummary.parse({ ...group, people });
  });
  app.patch(route, async req => {
    const who = person(req), group = read(groupId(req), who), body = GroupPatch.parse(req.body);
    if (!group.canManage) throw new RdError(ErrorCodes.forbidden, '只有创建人可修改群组');
    p1?.cardDispatcher(req, group.projectId);
    if (group.wps === 'linked' && body.name && body.name !== group.name)
      throw new RdError(ErrorCodes.validation, '群名称与 WPS 协作同步，请在 WPS 中修改');
    const team = body.team === undefined ? group.team : body.team;
    if (!body.archived && team && (body.team || body.employeeIds)) {
      await checkLead(group.projectId, team, body.employeeIds ?? group.employeeIds);
      read(group.id, who);
      p1?.cardDispatcher(req, group.projectId);
    }
    db.tx(() => {
      if (body.employeeIds || body.userIds) membership(group.id, group.projectId, who, body.userIds ?? group.userIds, body.employeeIds ?? group.employeeIds);
      if (body.team !== undefined) setLead(group.id, team);
      if (!db.run('UPDATE chat_groups SET name=coalesce(?,name),archived=?,updated_at=?,version=version+1 WHERE id=? AND version=?',
        group.wps === 'linked' ? null : body.name ?? null, body.archived ? 1 : 0, new Date().toISOString(), group.id, body.expectedVersion).changes)
        throw new RdError(ErrorCodes.version_conflict, '群组已更新');
      store.audit(body.archived ? 'group.dissolved' : 'group.changed', body.archived ? `解散群组 ${group.name}` : group.id, {});
    });
    notify(group.id);
    return body.archived ? { archived: true } : read(group.id, who);
  });
  app.get(route + '/messages', async req => {
    const who = person(req), group = read(groupId(req), who);
    const { after } = z.strictObject({ after: z.coerce.number().int().nonnegative().optional() }).parse(req.query);
    const messages = after === undefined
      ? db.all<GroupMessage>('SELECT ' + columns + ' FROM chat_group_messages WHERE group_id=? ORDER BY seq DESC LIMIT 100', group.id).reverse()
      : db.all<GroupMessage>('SELECT ' + columns + ' FROM chat_group_messages WHERE group_id=? AND seq>? ORDER BY seq LIMIT 100', group.id, after);
    if (messages.length) {
      const byId = new Map(messages.map(item => [item.id, item]));
      const sources = db.all<{message_id:string;urls_json:string}>('SELECT * FROM chat_group_sources WHERE message_id IN (' + messages.map(() => '?').join(',') + ')', ...byId.keys());
      for (const row of sources) byId.get(row.message_id)!.sources = JSON.parse(row.urls_json) as string[];
      const meetings = db.all<{ message_id: string; citations_json: string }>(
        'SELECT * FROM chat_group_meeting_sources WHERE message_id IN (' + messages.map(() => '?').join(',') + ')', ...byId.keys());
      for (const row of meetings) byId.get(row.message_id)!.meetingSources = JSON.parse(row.citations_json);
    }
    return { messages };
  });
  app.post(route + '/messages', async (req, reply) => {
    const who = person(req), group = read(groupId(req), who), body = GroupPost.parse(req.body);
    const key = requestHash([who.userId, body.requestId]);
    const existing = db.get<{ id: string; text: string }>('SELECT id,text FROM chat_group_messages WHERE group_id=? AND request_id=?', group.id, key);
    if (existing) {
      if (existing.text !== body.text) throw new RdError(ErrorCodes.idempotency_conflict, '消息编号已使用');
      return { id: existing.id };
    }
    if (store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '紧急停用中');
    const targets = mentions(body.text, group.employeeIds.map(id => store.mustEmployee(id)));
    if ((body.expectedVersion !== undefined && body.expectedVersion !== group.version)
      || (body.mentionIds && (targets.length !== body.mentionIds.length || body.mentionIds.some((id, i) => id !== targets[i])))) {
      throw new RdError(ErrorCodes.version_conflict, '群成员已变更，请刷新后重新确认点名对象');
    }
    if (targets.some(id => store.mustEmployee(id).state !== 'ready')) {
      throw new RdError(ErrorCodes.conflict, '被点名的员工暂未上线，请重新选择');
    }
    limit.take(who.userId);
    const id = randomUUID(), at = new Date().toISOString();
    const responses = targets.map(emp => ({ emp, id: randomUUID() }));
    db.tx(() => {
      db.run("INSERT INTO chat_group_messages(id,group_id,author_kind,author_id,text,state,request_id,created_at) VALUES(?,?,'user',?,?,'posted',?,?)",
        id, group.id, who.userId, body.text, key, at);
      for (const item of responses) db.run("INSERT INTO chat_group_messages(id,group_id,author_kind,author_id,text,reply_to,state,request_id,created_at) VALUES(?,?,'employee',?,'',?,'running',?,?)",
        item.id, group.id, item.emp, id, item.id, at);
      db.run('UPDATE chat_groups SET updated_at=? WHERE id=?', at, group.id);
      store.audit('group.message', id, {});
    });
    notify(group.id);
    for (const response of responses) respond(who, group, response.emp, response.id, id);
    return reply.code(202).send({ id });
  });
  app.post(route + '/messages/:messageId/retry', async req => {
    const who = person(req), group = read(groupId(req), who);
    const id = (req.params as { messageId: string }).messageId;
    const failed = db.get<GroupMessage>('SELECT ' + columns + " FROM chat_group_messages WHERE id=? AND group_id=? AND state='failed' AND author_kind='employee'", id, group.id);
    if (!failed?.replyTo || !group.employeeIds.includes(failed.authorId)) return missing();
    limit.take(who.userId);
    db.run("UPDATE chat_group_messages SET state='running' WHERE id=?", id);
    store.audit('group.retry', id, {});
    notify(group.id);
    respond(who, group, failed.authorId, id, failed.replyTo);
    return { id };
  });
  const streams = new Set<() => void>();
  app.addHook('preClose', async () => { for (const end of streams) end(); });
  app.get(route + '/stream', { exposeHeadRoute: false }, async (req, reply) => {
    const who = person(req), group = read(groupId(req), who);
    reply.hijack();
    reply.raw.writeHead(200, { 'X-Starmate-API': '1', 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no' });
    const listeners = watchers.get(group.id) ?? new Set<() => void>();
    const end = () => reply.raw.end();
    let knownVersion = group.version;
    const emit = (data = true) => {
      try {
        const current = read(group.id, who);
        // Project membership changes can be committed outside this router.
        if (current.version !== knownVersion) { knownVersion = current.version; data = true; }
        if (reply.raw.writableLength > 1048576) return end();
        reply.raw.write(data ? 'event: change\ndata: {}\n\n' : ': heartbeat\n\n');
      } catch { end(); }
    };
    streams.add(end);
    watchers.set(group.id, listeners);
    listeners.add(emit);
    const timer = setInterval(() => emit(false), 5000);
    timer.unref();
    reply.raw.on('close', () => { streams.delete(end); clearInterval(timer); listeners.delete(emit); if (!listeners.size) watchers.delete(group.id); });
    emit();
  });
}
