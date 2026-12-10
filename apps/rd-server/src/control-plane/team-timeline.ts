import type { TaskRow } from '../store';
import type { ControlPlaneDeps } from './deps';
import { teamRootOf } from './team';

/**
 * 任务群时间线（只读）：把根工作项及其子项的需求、补充说明、计划、闸门、交付、评审、成员交接合成一条，
 * 供三栏外壳的“任务群”展示。不改变任何状态；平台噪音事件（逐步进度、调度）不进入群时间线。
 */
export type TeamTimelineActor = { kind: 'user' } | { kind: 'employee'; id: string; name: string } | { kind: 'platform' };
export interface TeamTimelineItem {
  id: string; at: string; actor: TeamTimelineActor;
  kind: 'request' | 'message' | 'plan' | 'gate' | 'decision' | 'delivery' | 'review' | 'question' | 'handoff' | 'failure' | 'status';
  text: string; taskId: string; publicNumber: string;
}

const eventKinds: Record<string, { kind: TeamTimelineItem['kind']; by: 'employee' | 'platform' }> = {
  'plan.published': { kind: 'plan', by: 'employee' },
  'plan.revised': { kind: 'plan', by: 'employee' },
  'gate.opened': { kind: 'gate', by: 'platform' },
  'gate.decided': { kind: 'decision', by: 'platform' },
  'question.asked': { kind: 'question', by: 'employee' },
  'verify.finished': { kind: 'delivery', by: 'platform' },
  'review.published': { kind: 'review', by: 'employee' },
  'task.updated': { kind: 'status', by: 'platform' },
  'task.failed': { kind: 'failure', by: 'platform' },
  'children.updated': { kind: 'status', by: 'platform' },
};

const MAX_ITEMS = 500;

export function teamTimeline(deps: ControlPlaneDeps, ref: string): { rootTaskId: string; items: TeamTimelineItem[] } {
  const root = teamRootOf(deps, deps.store.mustTaskByRef(ref));
  const tasks: TaskRow[] = [root, ...deps.store.children(root.id)];
  const employee = (task: TaskRow): TeamTimelineActor => ({ kind: 'employee', id: task.employee_id, name: deps.store.mustEmployee(task.employee_id).name });
  const items: TeamTimelineItem[] = [];
  const base = (task: TaskRow) => ({ taskId: task.id, publicNumber: task.public_number });
  items.push({ id: `request:${root.id}`, at: root.created_at, actor: { kind: 'user' }, kind: 'request', text: root.goal, ...base(root) });
  for (const task of tasks) {
    for (const input of deps.store.inputs(task.id)) {
      items.push({ id: `input:${input.id}`, at: input.at, actor: { kind: 'user' }, kind: 'message', text: input.text, ...base(task) });
    }
    for (const event of deps.store.eventsAfter(task.id, 0)) {
      const mapped = eventKinds[event.type];
      if (!mapped) continue;
      const summary = (JSON.parse(event.payload_json) as { summary?: unknown }).summary;
      if (typeof summary !== 'string' || !summary.trim()) continue;
      items.push({ id: `event:${event.id}`, at: event.at, actor: mapped.by === 'employee' ? employee(task) : { kind: 'platform' }, kind: mapped.kind, text: summary, ...base(task) });
    }
  }
  for (const handoff of deps.store.v3.teamHandoffs(root.id)) {
    items.push({ id: `handoff:${handoff.id}`, at: handoff.at, actor: { kind: 'employee', id: handoff.from_employee_id, name: deps.store.mustEmployee(handoff.from_employee_id).name },
      kind: 'handoff', text: handoff.text, ...base(root) });
  }
  items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return { rootTaskId: root.id, items: items.slice(-MAX_ITEMS) };
}
