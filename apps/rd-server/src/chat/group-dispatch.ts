import { ErrorCodes, GroupWork, GroupWorkPlan, RdError, requestHash, type GroupSummary, type CreateSessionBody } from '@starmeta-ai/contracts/rd';
import type { Store } from '../store';
import type { CardActor, CardSource } from './task-start';
import { isIndependentWorkspace } from '../repositories/independent-workspace';

type WorkRow = {
  id: string; group_id: string; group_version: number; lead_id: string; author_id: string;
  message_id: string; text: string; created_at: string; plan_json: string; revisions_json: string; diff_only: number;
  task_id: string | null; state: string | null; delivery_version: number | null; input_hash: string;
};
const selectWork = `SELECT w.*,m.text,m.created_at,t.state,t.delivery_version FROM group_works w
  JOIN chat_group_messages m ON w.message_id=m.id AND m.group_id=w.group_id
  LEFT JOIN tasks t ON t.id=w.task_id WHERE w.group_id=?`;

export function groupWorks(store: Store, group: string) {
  return store.database.all<WorkRow>(selectWork + ' ORDER BY m.seq DESC LIMIT 100', group);
}
export function workById(store: Store, group: string, id: string) {
  const row = store.database.get<WorkRow>(selectWork + ' AND w.id=?', group, id);
  if (!row) throw new RdError(ErrorCodes.not_found, '群需求不存在');
  return row;
}
export function workByKey(store: Store, group: string, author: string, key: string, hash: string) {
  const row = store.database.get<WorkRow>(selectWork + ' AND w.author_id=? AND w.request_id=?', group, author, key);
  if (row && row.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '需求编号已使用');
  return row;
}

export function workView(row: WorkRow, group: GroupSummary, dispatcher?: string): GroupWork {
  return GroupWork.parse({ id: row.id, groupId: row.group_id, groupVersion: row.group_version,
    authorId: row.author_id, text: row.text, messageId: row.message_id, createdAt: row.created_at,
    canStart: !row.task_id && row.author_id === dispatcher && group.version === row.group_version && row.lead_id === group.team?.leadEmployeeId,
    leadEmployeeId: row.lead_id, plan: JSON.parse(row.plan_json), taskId: row.task_id, state: row.state ?? 'proposed',
    deliveryVersion: row.delivery_version ?? 0, diffOnly: Boolean(row.diff_only) });
}

export function workCommand(group: GroupSummary, row: WorkRow, startedBy: CardActor) {
  const plan = GroupWorkPlan.parse(JSON.parse(row.plan_json));
  const analysis = plan.workKind === 'analysis';
  const source: CardSource = {
    cardId: 'group-' + row.id, stage: analysis ? 'analysis' : 'build',
    buildEmployeeId: analysis ? null : row.lead_id, designEmployeeId: analysis ? row.lead_id : null,
    reviewEmployeeId: plan.reviewEmployeeId, startedBy, title: plan.summary, acceptance: plan.acceptance,
    ...(row.diff_only ? { diffOnly: true as const } : {}),
    groupTeam: { groupId: group.id, groupVersion: group.version, workId: row.id, delegates: plan.delegates, assistantTask: plan.assistantTask },
  };
  const body: CreateSessionBody = {
    projectId: group.projectId, requestId: source.cardId, employeeId: row.lead_id, workKind: plan.workKind ?? 'code', runnerPref: 'auto',
    memberEmployeeIds: plan.delegates.map(d => d.employeeId), goal: row.text,
  };
  return { body, source };
}

/** Executed in the root work item's creation transaction, after all asynchronous preparation. */
export function assertGroupDispatch(store: Store, source: CardSource, taskId: string) {
  const team = source.groupTeam;
  if (!team) return;
  const task = store.mustTask(taskId);
  const row = workById(store, team.groupId, team.workId);
  const author = source.startedBy.kind === 'user' ? source.startedBy.subjectId : 'local';
  const db = store.database;
  const valid = db.get(`SELECT 1 FROM chat_groups g JOIN group_teams t ON g.id=t.group_id
    JOIN chat_group_members m ON m.group_id=g.id AND m.member_kind='user' AND m.member_id=?
    WHERE g.id=? AND g.project_id=? AND g.archived=0 AND g.version=? AND t.lead_id=?`,
    author, team.groupId, task.project_id, row.group_version, row.lead_id);
  const plan = GroupWorkPlan.parse(JSON.parse(row.plan_json));
  const analysis = plan.workKind === 'analysis';
  if (!valid || author !== row.author_id || row.task_id || row.group_version !== team.groupVersion ||
    row.text !== task.goal || requestHash(plan.acceptance) !== requestHash(source.acceptance) ||
    task.work_kind !== (plan.workKind ?? 'code') || source.stage !== (analysis ? 'analysis' : 'build') ||
    row.lead_id !== task.employee_id || row.lead_id !== (analysis ? source.designEmployeeId : source.buildEmployeeId) ||
    plan.reviewEmployeeId !== source.reviewEmployeeId ||
    plan.assistantTask !== team.assistantTask || requestHash(plan.delegates) !== requestHash(team.delegates) ||
    Boolean(source.diffOnly) !== Boolean(row.diff_only) ||
    (analysis ? Boolean(row.diff_only) : !row.diff_only && isIndependentWorkspace(store, task.project_id))) {
    throw new RdError(ErrorCodes.version_conflict, '群组或需求已更新，请重新确认');
  }
  const revisions = JSON.parse(row.revisions_json) as Record<string, string>;
  for (const id of [row.lead_id, ...team.delegates.map(d => d.employeeId), plan.reviewEmployeeId]) {
    if (!id) continue;
    const e = store.getEmployee(id);
    if (!e || !revisions[id] || e.state !== 'ready' || e.active_revision_id !== revisions[id] ||
      !store.readyEmployeeProjects(id).includes(task.project_id) ||
      !db.get("SELECT 1 FROM chat_group_members WHERE group_id=? AND member_kind='employee' AND member_id=?", team.groupId, id))
      throw new RdError(ErrorCodes.assignment_invalid, '参与员工或岗位已变化，请重新提需求');
  }
  db.run('UPDATE group_works SET task_id=? WHERE id=?', taskId, row.id);
  store.audit('group.work.started', row.id, { taskId });
}
