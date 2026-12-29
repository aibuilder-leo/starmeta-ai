import { agentName } from './parts';
import type { TeamTimelineItem as Item, TeamTaskView, TaskState } from '@starmeta-ai/contracts/rd/browser';
import type { V3Employee, V3Session } from '../types';
import { userStateLabelOf } from '../status';

const hues = ['var(--tr-lead)', 'var(--tr-dev)', 'var(--tr-test)', 'var(--tr-review)'];
export const actionName: Record<Item['kind'], string> = {
  request: '需求', message: '补充', plan: '计划', gate: '审批', decision: '决定', delivery: '验证',
  review: '评审', question: '提问', handoff: '交接', failure: '失败', status: '状态', activity: '工作',
};

export function when(at: string) {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map(n => String(n).padStart(2, '0')).join(':');
}

function stateLabel(state: TaskState, reason: V3Session['task']['waitReason']) {
  if (state === 'waiting' && reason === 'gate') return '等待审批';
  if (state === 'waiting' && reason === 'question') return '等待答复';
  if (state === 'waiting' && reason === 'resource') return '等待资源';
  if (state === 'waiting') return '等待处理';
  return userStateLabelOf(state, reason);
}

export function workLabel(task: TeamTaskView, board: TeamTaskView[]) {
  if (task.state === 'done') return '已完成';
  if (task.state === 'doing') return '进行中';
  const waits = task.blockedBy.map(id => board.find(t => t.id === id || t.key === id)).filter(t => t?.state !== 'done');
  if (waits.length) return '等待 ' + waits.map(t => t?.key ?? '前置任务').join('、');
  return task.ready ? '可开始' : '待开始';
}

/** Retain the authorized roster. A proposed role or an unassigned card never creates a live worker. */
export function crewFor(data: V3Session, employees: V3Employee[]) {
  const { task, session } = data;
  const team = session.team;
  const board = team?.tasks ?? [];
  const lead = team?.members?.find(person => person.role === 'lead');
  const leadId = lead?.employeeId ?? task.employeeId;
  const people = (team?.members ?? []).filter(person => person.state !== 'left' && person.employeeId !== leadId);
  const ids = new Set(leadId ? [leadId] : []);
  for (const member of people) ids.add(member.employeeId);
  for (const lane of session.parallel?.lanes ?? []) ids.add(lane.ownerEmployeeId);
  return Array.from(ids, (id, index) => {
    const main = id === leadId;
    const employee = employees.find(e => e.id === id);
    const member = main ? lead : people.find(e => e.employeeId === id);
    const lane = session.parallel?.lanes.find(l => l.ownerEmployeeId === id);
    const taskId = main ? team?.rootTaskId ?? task.id : lane?.childTaskId ?? member?.memberSessionId;
    const child = session.children?.find(c => c.id === taskId);
    const work = taskId === task.id ? task : child;
    const assigned = board.filter(t => t.ownerEmployeeId === id);
    const job = assigned.find(t => t.state === 'doing') ?? assigned.find(t => t.ready) ?? assigned.find(t => t.state === 'todo') ?? assigned.at(-1);
    const waiting = team?.gates?.some(gate => gate.employeeId === id);
    const state = work?.state ?? lane?.state;
    const active = !waiting && (state === 'running' || state === 'understanding' || state === 'verifying');
    const label = waiting ? '等待审批' : work ? stateLabel(work.state, work.waitReason)
      : lane ? stateLabel(lane.state, null) : job ? workLabel(job, board)
      : member?.state === 'done' ? '已完成' : member?.state === 'idle' ? '空闲' : taskId ? '已派发' : '待派发';
    return {
      id, main, taskId, active, label, tint: hues[index % hues.length]!,
      name: agentName(member?.name ?? employee?.name ?? (main ? task.employeeName : undefined) ?? (main ? '牵头员工' : '协作员工')),
      role: main ? '牵头' : member?.positionName ?? '协作',
      subject: lane?.subject ?? job?.subject ?? child?.goal ?? (main ? task.title : member?.duty || '等待分工'),
      step: child?.queueReason ?? (lane?.state === 'running' ? lane.currentStep : null),
      progress: lane?.progress, state, assigned,
    };
  });
}
export type Person = ReturnType<typeof crewFor>[number];

export function activityFor(items: Item[], crew: Person[]) {
  const members = new Map(crew.map(person => [person.id, person]));
  const tasks = new Map(crew.filter(person => person.taskId).map(person => [person.taskId, person]));
  return items.map((item, index) => {
    const actor = item.actor;
    const person = actor.kind === 'employee' ? members.get(actor.id) : tasks.get(item.taskId);
    const recipient = item.recipientEmployeeId ? members.get(item.recipientEmployeeId) : undefined;
    const name = actor.kind === 'employee' ? agentName(actor.name) : actor.kind === 'platform' ? '平台' : '用户';
    const title = recipient ? name + ' → ' + recipient.name : actor.kind === 'platform' && person && !person.main ? name + ' · ' + person.name : name;
    return { ...item, index, person, recipient, title, time: Date.parse(item.at) };
  });
}
export type Activity = ReturnType<typeof activityFor>[number];
