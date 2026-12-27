import type { TeamTimelineActor, TeamTimelineItem } from '@starmeta-ai/contracts/rd';
import { CardSource } from '../chat/task-start';
import type { Store, TaskRow } from '../store';
import type { ControlPlaneDeps } from './deps';
import { teamRootOf } from './team';

/**
 * 任务群时间线（只读）：把根工作项及其子项的需求、补充说明、计划、闸门、交付、评审、成员交接合成一条，
 * 供三栏外壳的“任务群”展示。不改变任何状态；平台噪音事件（逐步进度、调度）不进入群时间线。
 */
const workEvents = new Set(['agent.action', 'timeline.step', 'team.member_spawned', 'parallel.stage.reported', 'team.task_created', 'team.task_updated']);

const eventKinds: Record<string, { kind: TeamTimelineItem['kind']; by: 'employee' | 'platform' }> = {
  'session.queued': { kind: 'status', by: 'platform' },
  'team.auto_created': { kind: 'handoff', by: 'platform' },
  'team.review_started': { kind: 'review', by: 'platform' },
  'team.review_unavailable': { kind: 'review', by: 'platform' },
  'team.reviewer_unavailable': { kind: 'handoff', by: 'platform' },
  'design.accepted': { kind: 'handoff', by: 'platform' },
  'design.paused': { kind: 'handoff', by: 'platform' },
  'parallel.started': { kind: 'handoff', by: 'platform' },
  'parallel.declined': { kind: 'handoff', by: 'platform' },
  'parallel.paused': { kind: 'handoff', by: 'platform' },
  'parallel.blocked': { kind: 'handoff', by: 'platform' },
  'parallel.conflict': { kind: 'handoff', by: 'platform' },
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

// The decision and its input are appended together. Use their insertion order
// rather than timestamps, which can coincide across consecutive decisions.
function decisionLabels(store: Store, taskId: string, inputs: ReturnType<Store['inputs']>) {
  const labels = new Map<number, Pick<TeamTimelineItem, 'text'|'supplement'>>();
  const notes = inputs.filter(i => i.kind === 'review');
  if (!notes.length) return labels;
  const reviews = store.reviews(taskId).reverse();
  if (reviews.length !== notes.length) return labels;
  for (const [index, review] of reviews.entries()) {
    const note = notes[index]!;
    if (review.comment) {
      if (review.decision==='reject' && note.text===review.comment) labels.set(note.id,{text:note.text,supplement:'rework'});
      continue;
    }
    if (note.text !== review.decision) continue;
    const version = '第 ' + review.delivery_version + ' 版';
    if (review.decision === 'accept') labels.set(note.id, {text:version + '已验收'});
    if (review.decision === 'reject') labels.set(note.id, {text:version + '已退回修改'});
    if (review.decision === 'partial') labels.set(note.id, {text:version + '部分完成'});
  }
  return labels;
}

const MAX_ITEMS = 500;

/**
 * 合并相邻的平台消息：同一工作项 10 秒内连续的平台状态只保留最后一条；
 * 紧跟在闸门、失败等平台消息后面的状态消息不再重复显示。
 */
function collapsePlatform(items: TeamTimelineItem[]): TeamTimelineItem[] {
  const out: TeamTimelineItem[] = [];
  for (const item of items) {
    const previous = out.at(-1);
    const near = previous && previous.actor.kind === 'platform' && item.actor.kind === 'platform' && previous.taskId === item.taskId
      && Date.parse(item.at) - Date.parse(previous.at) <= 10_000;
    if (near && item.kind === 'status') {
      if (previous.kind === 'status') out[out.length - 1] = item;
      continue;
    }
    out.push(item);
  }
  return out;
}

export function teamTimeline(deps: ControlPlaneDeps, ref: string, after?: string, before?: string, view: 'conversation' | 'work' = 'conversation'): { rootTaskId: string; items: TeamTimelineItem[]; hasEarlier?: boolean; reset?: boolean } {
  const root = teamRootOf(deps, deps.store.mustTaskByRef(ref));
  const related = root.source_kind === 'task_card' ? deps.store.database.all<TaskRow>(`SELECT * FROM tasks
    WHERE source_kind='task_card' AND project_id=? AND (id=? OR derived_from=?)`, root.project_id, root.derived_from, root.id) : [];
  const roots = [root, ...related.filter(task => task.id !== root.id)];
  const tasks = roots.flatMap(item => [item, ...deps.store.children(item.id)]);
  const employee = (task: TaskRow): TeamTimelineActor => ({ kind: 'employee', id: task.employee_id, name: deps.store.mustEmployee(task.employee_id).name });
  const items: TeamTimelineItem[] = [];
  const base = (task: TaskRow) => ({ taskId: task.id, publicNumber: task.public_number });
  for (const item of roots) {
    // Keep the original goal for the runtime. Only the confirmed request belongs in the conversation.
    const source = item.source_kind === 'task_card' ? CardSource.safeParse(JSON.parse(item.source_ref_json)) : null;
    const card = source?.success ? source.data : undefined;
    const derived = card?.stage === 'build' && card.designTaskId && item.derived_from === card.designTaskId;
    const text = card ? (derived ? '按已确认方案开发：' : '') + (card.reportSource ? '来自分析报告 '+card.reportSource.publicNumber+' · v'+card.reportSource.deliveryVersion+' · '+card.reportSource.baseSha.slice(0,12)+'\n' : '') + (card.repositoryQuestion ?? card.title) +
      (card.acceptance.length ? '\n验收：\n' + card.acceptance.map((text,index) => (index + 1) + '. ' + text).join('\n') : '') +
      (card.diffOnly ? '\n仅交付代码差异，不推送分支或创建合并请求。' : '') : item.goal;
    items.push({ id: 'request:' + item.id, at: item.created_at, actor: { kind: derived ? 'platform' : 'user' }, kind: 'request', text, ...base(item) });
  }
  for (const task of tasks) {
    const inputs = deps.store.inputs(task.id);
    const decisions = decisionLabels(deps.store, task.id, inputs);
    for (const input of inputs) {
      // The handoff event already describes these employee inputs in the group.
      if (input.kind === 'parallel_context' || input.kind === 'parallel_conflict' ||
        (input.kind === 'source_report' && task.source_kind === 'task_card')) continue;
      const decision = decisions.get(input.id);
      items.push({ id: `input:${input.id}`, at: input.at, actor: { kind: 'user' },
        ...(input.kind==='note' || input.kind==='pending_scope' || input.kind==='approved_scope' ? {supplement:input.kind} : {}),
        kind: decision && !decision.supplement ? 'decision' : 'message', text: input.text, ...decision, ...base(task) });
    }
    for (const event of deps.store.eventsAfter(task.id, 0)) {
      const mapped = view === 'work' && workEvents.has(event.type)
        ? { kind: 'activity', by: event.type.startsWith('team.') ? 'platform' : 'employee' } as const
        : eventKinds[event.type];
      if (!mapped) continue;
      const summary = (JSON.parse(event.payload_json) as { summary?: unknown }).summary;
      if (typeof summary !== 'string' || !summary.trim()) continue;
      items.push({ id: `event:${event.id}`, at: event.at, actor: mapped.by === 'employee' ? employee(task) : { kind: 'platform' }, kind: mapped.kind, text: summary, ...base(task) });
    }
  }
  for (const handoff of deps.store.v3.teamHandoffs(root.id)) {
    items.push({ id: `handoff:${handoff.id}`, at: handoff.at, actor: { kind: 'employee', id: handoff.from_employee_id, name: deps.store.mustEmployee(handoff.from_employee_id).name },
      kind: 'handoff', ...(view === 'work' ? { recipientEmployeeId: handoff.to_employee_id } : {}), text: handoff.text, ...base(root) });
  }
  items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const merged = collapsePlatform(items);
  const cursor = before ?? after;
  const index = cursor ? merged.findIndex(item => item.id === cursor) : -1;
  const end = before && index >= 0 ? index : merged.length;
  const incremental = after && index >= 0 && index >= end - MAX_ITEMS - 1;
  const start = incremental ? index + 1 : Math.max(0, end - MAX_ITEMS);
  return { rootTaskId: root.id, items: merged.slice(start, end), ...(start && !incremental ? { hasEarlier: true } : {}),
    ...(after && !incremental ? { reset: true } : {}) };
}
