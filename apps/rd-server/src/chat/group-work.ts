import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ErrorCodes, GroupAutoRequest, GroupCandidate, GroupCandidateQuery, GroupRecommend, GroupWorkRequest, GroupWorkStart,
  RdError, projectRules, requestHash, requestsDiffOnly, type GroupSummary,
} from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import { projectSandboxLimit } from '../control-plane/sandbox-budget';
import type { Store } from '../store';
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

/** Shared persistence boundary for browser-created and WPS-created group work. */
export function saveGroupWork(store: Store, group: GroupSummary, userId: string,
  body: { text: string; requestId: string; diffOnly?: boolean }, hash: string,
  draft: Awaited<ReturnType<typeof propose>>, create?: () => void) {
  const db = store.database;
  const diffOnly = draft.plan.workKind !== 'analysis' && (body.diffOnly || isIndependentWorkspace(store, group.projectId));
  const id = randomUUID(), message = randomUUID(), at = new Date().toISOString();
  db.tx(() => {
    create?.();
    db.run(`INSERT INTO chat_group_messages(id,group_id,author_kind,author_id,text,state,request_id,created_at)
      VALUES(?,?,'user',?,?,'posted',?,?)`, message, group.id, userId, body.text, 'work:' + id, at);
    db.run(`INSERT INTO group_works(id,group_id,group_version,lead_id,author_id,request_id,input_hash,message_id,plan_json,revisions_json,diff_only)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, group.id, group.version, group.team!.leadEmployeeId, userId, body.requestId,
    hash, message, JSON.stringify(draft.plan), JSON.stringify(draft.revisions), Number(diffOnly));
    db.run('UPDATE chat_groups SET updated_at=? WHERE id=?', at, group.id);
    store.audit('group.work.proposed', id, {});
  });
  return workById(store, group.id, id);
}

export function registerGroupWork(app: FastifyInstance, cp: ControlPlane, rounds: ReadOnlyRounds, p1: P1Http | undefined,
  read: (req: FastifyRequest, id?: string) => GroupSummary, notify: (id: string) => void,
  insert: (req: FastifyRequest, group: GroupSummary, key: string, hash: string) => void) {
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

  async function start(req: FastifyRequest, group: GroupSummary, row: ReturnType<typeof workById>, expectedVersion: number) {
    const { actor, userId } = dispatch(req, group.projectId);
    if (row.author_id !== userId) throw new RdError(ErrorCodes.forbidden, '仅需求发起人可以确认开始');
    if (row.task_id) return workView(row, group, userId);
    check(group, expectedVersion);
    if (row.group_version !== group.version || row.lead_id !== group.team!.leadEmployeeId)
      throw new RdError(ErrorCodes.version_conflict, '群组已更新，请在当前群组重新提需求');
    const command = workCommand(group, row, actor);
    if (p1) await p1.start(req, command.body, command.source);
    else await cp.createSession(command.body, command.body.requestId, command.source);
    notify(group.id);
    const current = read(req, group.id);
    return workView(workById(store, current.id, row.id), current, userId);
  }

  function save(group: GroupSummary, userId: string, body: { text: string; requestId: string; diffOnly?: boolean },
    hash: string, { plan, revisions }: Awaited<ReturnType<typeof propose>>, create?: () => void) {
    const id = saveGroupWork(store, group, userId, body, hash, { plan, revisions }, create).id;
    notify(group.id);
    return workById(store, group.id, id);
  }

  // Never read chat history here. Nothing is shared or persisted until both model
  // rounds succeed. A failed start can resume the same immutable work on retry.
  app.post('/api/groups/auto', async (req, reply) => {
    const body = GroupAutoRequest.parse(req.body);
    const { projectId, requestId, text } = body;
    const { userId } = dispatch(req, projectId);
    const key = 'auto:' + requestId, hash = requestHash({ auto: body });
    const existing = () => {
      const known = db.get<{ id: string; input_hash: string }>(
        'SELECT id,input_hash FROM chat_groups WHERE created_by=? AND request_id=?', userId, key);
      if (!known) return;
      if (known.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '组队编号已使用');
      const group = read(req, known.id);
      const row = workByKey(store, group.id, userId, requestId, hash);
      if (!row) throw new RdError(ErrorCodes.version_conflict, '原始需求已不可用');
      return start(req, group, row, 1);
    };
    const prior = existing();
    if (prior) return prior;
    limit.take(userId);
    const roster = await candidates(store, projectId);
    const active = () => available(() => !store.getSetting('kill_switch') &&
      dispatch(req, projectId).userId === userId && currentRoster(store, projectId, roster));
    const parallel = projectRules(store.mustProject(projectId).settings_json).parallel;
    const team = await recommend(rounds, roster, text, active, {
      leadEmployeeId: body.leadEmployeeId, maxDelegates: parallel.enabled ? parallel.maxLanes : 0,
    });
    const group: GroupSummary = {
      id: randomUUID(), name: team.name, projectId, version: 1, updatedAt: new Date().toISOString(), canManage: true,
      team: { mode: 'smart', leadEmployeeId: team.leadEmployeeId }, employeeIds: team.employeeIds, userIds: [userId],
    };
    const draft = await propose(store, rounds, group, roster.filter(e => group.employeeIds.includes(e.employeeId)), text, active,
      { allowAssistant: projectSandboxLimit() >= 3 });
    if (!active()) throw new RdError(ErrorCodes.version_conflict, '项目权限或员工已变更');
    const replay = existing();
    if (replay) return replay;
    const row = save(group, userId, requestsDiffOnly(text) ? { ...body, diffOnly: true } : body, hash, draft,
      () => insert(req, group, key, hash));
    const work = await start(req, read(req, group.id), row, 1);
    return reply.code(201).send(work);
  });

  app.post(works, async (req, reply) => {
    const body = GroupWorkRequest.parse(req.body), group = read(req);
    const { userId } = dispatch(req, group.projectId);
    const hash = requestHash(body);
    const previous = () => workByKey(store, group.id, userId, body.requestId, hash);
    const result = (row: ReturnType<typeof workById>) => body.autoStart ? start(req, group, row, body.expectedVersion) : workView(row, group, userId);
    const known = previous();
    if (known) return result(known);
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
    if (replay) return result(replay);
    const work = await result(save(group, userId, body, hash, { plan, revisions }));
    return reply.code(201).send(work);
  });
  app.post(works + '/:workId/start', async req => {
    const body = GroupWorkStart.parse(req.body);
    const group = read(req);
    return start(req, group, workById(store, group.id, (req.params as { workId: string }).workId), body.expectedVersion);
  });
}
