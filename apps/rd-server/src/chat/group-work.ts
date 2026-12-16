import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ErrorCodes, GroupCandidate, GroupCandidateQuery, GroupRecommend, GroupWorkRequest, GroupWorkStart,
  RdError, requestHash, type GroupSummary,
} from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { P1Http } from '../p1/http';
import { MinuteLimit } from '../limits';
import { isIndependentWorkspace } from '../repositories/independent-workspace';
import type { ReadOnlyRounds } from './discussion';
import { candidates, currentRoster, propose, recommend } from './group-planning';
import { groupWorks, workById, workByKey, workCommand, workView } from './group-dispatch';

const works = '/api/groups/:id/works';
function available(check: () => unknown) {
  try { return Boolean(check()); } catch { return false; }
}

export function registerGroupWork(app: FastifyInstance, cp: ControlPlane, rounds: ReadOnlyRounds, p1: P1Http | undefined,
  read: (req: FastifyRequest) => GroupSummary, notify: (id: string) => void) {
  const store = cp.store, db = store.database, limit = new MinuteLimit(6);
  function dispatch(req: FastifyRequest, project: string) {
    const actor = p1?.cardDispatcher(req, project) ?? { kind: 'local' as const };
    store.mustProject(project);
    return { actor, userId: actor.kind === 'local' ? 'local' : actor.subjectId };
  }
  function check(group: GroupSummary, expected: number) {
    if (store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '紧急停用中');
    if (group.version !== expected || !group.team) throw new RdError(ErrorCodes.version_conflict, '请刷新群组并确认主 Agent 和成员');
  }
  app.get('/api/groups/candidates', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { projectId } = GroupCandidateQuery.parse(req.query);
    dispatch(req, projectId);
    const roster = await candidates(store, projectId);
    dispatch(req, projectId);
    return { employees: roster.map(({ employeeId, canLead, canDevelop, canReview }) =>
      GroupCandidate.parse({ employeeId, canLead, canDevelop, canReview })) };
  });
  app.post('/api/groups/recommend', async req => {
    const { projectId, text } = GroupRecommend.parse(req.body);
    const { userId } = dispatch(req, projectId);
    limit.take(userId);
    const roster = await candidates(store, projectId);
    const active = () => available(() => dispatch(req, projectId) && currentRoster(store, projectId, roster));
    return recommend(rounds, roster, text, active);
  });
  app.get(works, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const group = read(req);
    let dispatcher: string | undefined;
    try { dispatcher = dispatch(req, group.projectId).userId; } catch { /* Read-only members may still see group decisions. */ }
    return { works: groupWorks(store, group.id).map(row => workView(row, group, dispatcher)) };
  });
  app.post(works, async (req, reply) => {
    const body = GroupWorkRequest.parse(req.body), group = read(req);
    const { userId } = dispatch(req, group.projectId);
    const hash = requestHash(body);
    const previous = () => workByKey(store, group.id, userId, body.requestId, hash);
    const known = previous();
    if (known) return workView(known, group, userId);
    check(group, body.expectedVersion);
    limit.take(userId);
    const roster = await candidates(store, group.projectId, group.employeeIds);
    const active = () => available(() => {
      check(read(req), group.version);
      dispatch(req, group.projectId);
      return currentRoster(store, group.projectId, roster);
    });
    const { plan, revisions } = await propose(store, rounds, group, roster, body.text, active);
    if (!active()) throw new RdError(ErrorCodes.version_conflict, '群组或员工已变更');
    const replay = previous();
    if (replay) return workView(replay, group, userId);
    const diffOnly = body.diffOnly || isIndependentWorkspace(store, group.projectId);
    const id = randomUUID(), message = randomUUID(), at = new Date().toISOString();
    db.tx(() => {
      db.run(`INSERT INTO chat_group_messages(id,group_id,author_kind,author_id,text,state,request_id,created_at)
        VALUES(?,?,'user',?,?,'posted',?,?)`, message, group.id, userId, body.text, 'work:' + id, at);
      db.run(`INSERT INTO group_works(id,group_id,group_version,lead_id,author_id,request_id,input_hash,message_id,plan_json,revisions_json,diff_only)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, group.id, group.version, group.team!.leadEmployeeId, userId, body.requestId,
      hash, message, JSON.stringify(plan), JSON.stringify(revisions), Number(diffOnly));
      db.run('UPDATE chat_groups SET updated_at=? WHERE id=?', at, group.id);
      store.audit('group.work.proposed', id, {});
    });
    notify(group.id);
    return reply.code(201).send(workView(workById(store, group.id, id), group, userId));
  });
  app.post(works + '/:workId/start', async req => {
    const body = GroupWorkStart.parse(req.body);
    const group = read(req);
    const { actor, userId } = dispatch(req, group.projectId);
    const row = workById(store, group.id, (req.params as { workId: string }).workId);
    if (row.author_id !== userId) throw new RdError(ErrorCodes.forbidden, '仅需求发起人可以确认开始');
    if (row.task_id) return workView(row, group, userId);
    check(group, body.expectedVersion);
    if (row.group_version !== group.version || row.lead_id !== group.team!.leadEmployeeId)
      throw new RdError(ErrorCodes.version_conflict, '群组已更新，请在当前群组重新提需求');
    const command = workCommand(group, row, actor);
    if (p1) await p1.start(req, command.body, command.source);
    else await cp.createSession(command.body, command.body.requestId, command.source);
    notify(group.id);
    return workView(workById(store, group.id, row.id), read(req), userId);
  });
}
