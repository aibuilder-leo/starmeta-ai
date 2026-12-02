import type { PendingItem, TaskCard } from './types';
import { Avatar } from './Icons';
import { go, taskLabel } from './ui';

export function taskTone(task: TaskCard) {
  return ['failed', 'cancelled', 'stopped'].includes(task.state) ? 'bad' : task.state === 'review' ? 'review' : ['waiting', 'partial'].includes(task.state) ? 'wait' : ['running', 'understanding', 'verifying'].includes(task.state) ? 'active' : 'ok';
}
export function TaskUpdatedAt({ value }: { value?: string }) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const label = `任务记录更新时间：${date.toLocaleString('zh-CN', { hour12: false })}`;
  const elapsed = Date.now() - date.getTime();
  const short = elapsed >= 0 && elapsed < 60_000 ? '刚刚' : elapsed >= 0 && elapsed < 3_600_000 ? `${Math.floor(elapsed / 60_000)} 分钟前` : elapsed >= 0 && elapsed < 86_400_000 ? `${Math.floor(elapsed / 3_600_000)} 小时前` : date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' as const } : {}) });
  return <time className="rd-task-updated" dateTime={date.toISOString()} title={label} aria-label={label}>{short}更新</time>;
}
export function TaskRow({ task }: { task: TaskCard }) {
  const tone = taskTone(task);
  const ended = ['done', 'partial', 'failed', 'cancelled'].includes(task.state);
  const step = ended ? (task.state === 'done' ? '已验收 v' + task.deliveryVersion : task.state === 'partial' ? '部分完成 v' + task.deliveryVersion : taskLabel(task)) : task.currentNode ? ({ understand: '理解需求', clarify: '补充信息', prepare: '准备环境', implement: '执行任务', verify: '核验成果', publish: '准备交付', await_review: '等待验收' } as Record<string, string>)[task.currentNode.type] ?? '处理中' : '';
  return <button type="button" className="rd-task-row" onClick={() => go(`/studio/tasks/${task.id}`)}>
    <span className="rd-dot" data-tone={tone} /><span className="rd-grow rd-task-row-copy"><strong title={`${task.publicNumber} · ${task.title}`}>{task.title}</strong><span className="rd-muted rd-ellipsis" title={`${task.publicNumber} · ${task.kind === 'review' ? '只读评审' : '编码任务'} · ${task.projectName ?? ''}`}>{tone === 'active' ? <span className="rd-shimmer">{step || taskLabel(task)}</span> : step || taskLabel(task)}{task.projectName ? ' · ' + task.projectName : ' · ' + (task.kind === 'review' ? '只读评审' : '编码任务')}</span></span>
    <span className="rd-task-row-meta"><span className="rd-tag" data-kind={tone}>{taskLabel(task)}</span><span className="rd-muted rd-row rd-task-row-owner"><Avatar name={task.employeeName ?? '员'} employeeId={task.employeeId} small /><span className="rd-ellipsis">{task.employeeName ?? '员工'}</span>{task.updatedAt && <TaskUpdatedAt value={task.updatedAt} />}</span></span>
  </button>;
}

const requestCopy: Record<string, { label: string; action: string; next: string }> = {
  question: { label: '补充信息', action: '去回答', next: '补充后，员工继续理解需求并完善计划。' },
  plan: { label: '方案确认', action: '查看并确认计划', next: '核对范围与验收条件，确认后开始执行。' },
  review: { label: '成果验收', action: '去审阅', next: '核对当前版本证据，再验收或提出返工意见。' },
  resource: { label: '资源修复', action: '去处理', next: '核对缺失资源，恢复后继续当前任务。' },
};
export function RequestCard({ task, item, onOpen, compact = false }: { task?: TaskCard; item?: PendingItem; onOpen?: () => void; compact?: boolean }) {
  const type = item?.type ?? (task?.state === 'review' ? 'review' : task?.waitReason ?? 'resource');
  const copy = requestCopy[type] ?? requestCopy.resource!;
  const id = task?.id ?? item?.taskId;
  return <article className={`rd-card rd-request-card${compact ? ' rd-request-compact' : ''}`}>
    <div className="rd-row"><span className="rd-tag" data-kind={type === 'review' ? 'review' : type === 'plan' ? 'wait' : type === 'question' ? 'accent' : 'neutral'}>{copy.label}</span><span className="rd-muted rd-grow rd-ellipsis">{task?.title ?? item?.publicNumber ?? '任务'}</span>{item && <small className="rd-faint">{item.waitMinutes < 1 ? '刚刚' : `已等 ${item.waitMinutes} 分钟`}</small>}</div>
    <p>{item?.title ?? task?.goal ?? '请打开任务查看需要处理的事项。'}</p><p className="rd-faint rd-next">处理后：{copy.next}</p>
    <button type="button" className="rd-btn" disabled={!id} onClick={() => { if (id) go(`/studio/tasks/${id}`); onOpen?.(); }}>{copy.action}</button>
  </article>;
}
