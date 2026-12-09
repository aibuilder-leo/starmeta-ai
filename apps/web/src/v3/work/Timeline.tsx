import { useState } from 'react';
import { eventText, gateRuleLabel, type CodeHostKind } from '../copy';
import { Markdown } from '../Markdown';
import type { TimelineEvent, V3Session } from '../types';
import { Avatar, Time } from '../ui';

export type TimelineFocus = (target: { view: 'files' | 'terminal'; path?: string }) => void;

export function Timeline({ session, codeHostKind, onFocus }: { session: V3Session; codeHostKind: CodeHostKind; onFocus?: TimelineFocus | undefined }) {
  const task = session.task;
  const employee = task.employeeName ?? '员工';
  return (
    <div className="v3-timeline-scroll" data-testid="timeline">
      {session.timeline.length === 0 && <p className="v3-empty">还没有过程记录。</p>}
      {groupTimeline(session.timeline).map((entry) => {
        if (entry.kind === 'actions') return <ActionGroup key={entry.key} items={entry.items} employee={employee} />;
        if (entry.kind === 'quiet') return <QuietGroup key={entry.key} items={entry.items} codeHostKind={codeHostKind} />;
        if (entry.kind === 'reads') return <ReadGroup key={entry.key} items={entry.items} employee={employee} />;
        if (entry.kind === 'tool') return <ToolEntry key={entry.event.eventId} event={entry.event} employee={employee} onFocus={onFocus} />;
        return <TimelineEntry key={entry.event.eventId} type={entry.event.type} text={keyEventText(entry.event, codeHostKind)} at={entry.event.at} employee={employee} />;
      })}
    </div>
  );
}

/** 平台过程中的例行步骤：连续出现时合成一行，可展开（T17）。 */
const quietTypes = new Set(['session.assigned', 'run.opened', 'session.dispatched', 'session.queued', 'task.updated', 'verify.started',
  'sandbox.acquired', 'sandbox.verified', 'gate.published', 'plan.drafted', 'request.opened']);
const quietSteps = /^(?:正在理解目标|已准备隔离工作区|已记录补充说明|已记录来源补充)$/;

function isQuiet(event: TimelineEvent): boolean {
  if (event.type === 'request.opened') return /人工确认|需要你处理/.test(event.summary) || event.summary === 'request.opened';
  if (event.type === 'timeline.step') return quietSteps.test(event.summary);
  return quietTypes.has(event.type);
}

function keyEventText(event: TimelineEvent, kind: CodeHostKind): string {
  if (event.type === 'gate.opened') {
    const rules = (event.ruleIds ?? []).map((id) => gateRuleLabel[id] ?? id).join('、');
    return rules ? `需要人工确认：${rules}` : '需要人工确认';
  }
  if (event.type === 'request.opened' && event.summary === '待验收') return '成果已提交，等待验收';
  return eventText(event.type, event.summary, kind);
}


const humanTypes = /^input\.|^human\.|^user\./;
const agentMessageTypes = /^agent\.message|^assistant\.|^message\.agent/;
const actionTypes = /^timeline\.step|^agent\.action|^action\./;

const PHASES = [
  { id: 'understanding', label: '理解' },
  { id: 'executing', label: '执行' },
  { id: 'verifying', label: '验证' },
  { id: 'publishing', label: '发布' },
] as const;

/** 阶段由平台按当前执行节点推导（`plan.progress.phase`），没有时按任务状态给一个粗粒度值。 */
function phaseIndex(session: V3Session): number {
  const phase = session.plan?.progress?.phase;
  if (phase) {
    const index = PHASES.findIndex((item) => item.id === phase);
    if (index >= 0) return index;
  }
  switch (session.task.state) {
    case 'understanding': case 'queued': return 0;
    case 'running': case 'waiting': return 1;
    case 'verifying': return 2;
    case 'review': case 'done': case 'partial': return PHASES.length;
    default: return 1;
  }
}

/** 顶部阶段进度条：理解 / 执行 / 验证 / 发布。系统阶段事件不再平铺进左栏。 */
export function PhaseProgress({ session }: { session: V3Session }) {
  const current = phaseIndex(session);
  return (
    <ol className="v3-phase" data-testid="phase-progress" aria-label="阶段进度">
      {PHASES.map((phase, index) => {
        const state = index < current ? 'done' : index === current ? 'active' : 'todo';
        return (
          <li key={phase.id} className={`v3-phase-item v3-phase-${state}`} aria-current={state === 'active' ? 'step' : undefined}>
            <span className="v3-phase-dot" aria-hidden="true" />
            <span>{phase.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

type TimelineGroup = { kind: 'event'; event: TimelineEvent } | { kind: 'tool'; event: TimelineEvent }
  | { kind: 'actions'; key: string; items: TimelineEvent[] } | { kind: 'quiet'; key: string; items: TimelineEvent[] }
  | { kind: 'reads'; key: string; items: TimelineEvent[] };

/**
 * 过程记录分组（T17）：连续的查看与搜索合成“查看了 N 个文件”；写入与命令逐条显示；
 * 连续的平台例行步骤合成一行；人的消息、员工消息与关键事件逐条保留。
 */
export function groupTimeline(events: TimelineEvent[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  const push = (kind: 'actions' | 'quiet' | 'reads', event: TimelineEvent) => {
    const last = groups[groups.length - 1];
    if (last && last.kind === kind && 'items' in last) last.items.push(event);
    else groups.push({ kind, key: `${kind}-${event.eventId}`, items: [event] });
  };
  let lastKey: string | undefined;
  for (const event of events) {
    // 闸门打开后的“需要人工确认 / 等待人工确认”与闸门事件重复，不再单列。
    if (lastKey === 'gate.opened' && (event.type === 'request.opened' || event.type === 'task.updated') && /人工确认/.test(event.summary)) continue;
    const tool = event.activity?.tool;
    if (tool === 'read' || tool === 'search') push('reads', event);
    else if (tool) groups.push({ kind: 'tool', event });
    else if (isQuiet(event)) push('quiet', event);
    else if (actionTypes.test(event.type)) push('actions', event);
    else groups.push({ kind: 'event', event });
    lastKey = groups.at(-1)?.kind === 'event' ? event.type : lastKey;
  }
  return groups;
}

function ReadGroup({ items, employee }: { items: TimelineEvent[]; employee: string }) {
  const [open, setOpen] = useState(false);
  const paths = [...new Set(items.map((item) => item.activity?.path).filter((path): path is string => Boolean(path)))];
  const last = items[items.length - 1]!;
  return <div className="v3-tl-actions" data-testid="timeline-reads">
    <button type="button" className="v3-tl-actions-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Avatar name={employee} muted />
      <span className="v3-tl-text v3-muted">查看了 {paths.length || items.length} 个文件</span>
      <Time value={last.at} />
      <span className="v3-tiny" aria-hidden="true">{open ? '收起' : '展开'}</span>
    </button>
    {open && <ul className="v3-tl-paths">{paths.map((path) => <li key={path} className="v3-mono">{path}</li>)}</ul>}
  </div>;
}

function ToolEntry({ event, employee, onFocus }: { event: TimelineEvent; employee: string; onFocus?: TimelineFocus | undefined }) {
  const activity = event.activity!;
  const failed = activity.failed || (typeof activity.exitCode === 'number' && activity.exitCode !== 0);
  const label = activity.tool === 'write' ? `写入 ${activity.path ?? ''}` : event.summary;
  const target = activity.tool === 'write' ? { view: 'files' as const, ...(activity.path ? { path: activity.path } : {}) } : { view: 'terminal' as const };
  return <div className={`v3-tl-action v3-tl-tool${failed ? ' v3-tl-tool-failed' : ''}`} data-testid="timeline-tool">
    <Avatar name={employee} muted />
    {onFocus ? <button type="button" className="v3-tl-link" onClick={() => onFocus(target)}>{label}</button> : <span className="v3-tl-text">{label}</span>}
    <Time value={event.at} />
  </div>;
}

function QuietGroup({ items, codeHostKind }: { items: TimelineEvent[]; codeHostKind: CodeHostKind }) {
  const [open, setOpen] = useState(false);
  const last = items[items.length - 1]!;
  if (items.length === 1) return <div className="v3-tl-system v3-tl-quiet"><span className="v3-tl-text">{keyEventText(last, codeHostKind)}</span> <Time value={last.at} /></div>;
  return <div className="v3-tl-quiet-group" data-testid="timeline-quiet">
    <button type="button" className="v3-tl-quiet-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="v3-tl-text">平台处理 {items.length} 步 · {keyEventText(last, codeHostKind)}</span>
      <Time value={last.at} />
      <span className="v3-tiny" aria-hidden="true">{open ? '收起' : '展开'}</span>
    </button>
    {open && items.map((item) => <div key={item.eventId} className="v3-tl-system v3-tl-quiet v3-tl-action-nested">
      <span className="v3-tl-text">{keyEventText(item, codeHostKind)}</span> <Time value={item.at} />
    </div>)}
  </div>;
}

function ActionGroup({ items, employee }: { items: TimelineEvent[]; employee: string }) {
  const [open, setOpen] = useState(false);
  if (items.length === 1) {
    const [item] = items;
    return <div className="v3-tl-action"><Avatar name={employee} muted /><span className="v3-tl-text v3-muted">{eventText(item!.type, item!.summary)}</span><Time value={item!.at} /></div>;
  }
  const last = items[items.length - 1]!;
  return (
    <div className="v3-tl-actions" data-testid="timeline-actions">
      <button type="button" className="v3-tl-actions-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Avatar name={employee} muted />
        <span className="v3-tl-text v3-muted">{items.length} 个动作</span>
        <span className="v3-tl-actions-summary">{eventText(last.type, last.summary)}</span>
        <Time value={last.at} />
        <span className="v3-tiny" aria-hidden="true">{open ? '收起' : '展开'}</span>
      </button>
      {open && items.map((item) => (
        <div key={item.eventId} className="v3-tl-action v3-tl-action-nested">
          <span className="v3-tl-text v3-muted">{eventText(item.type, item.summary)}</span>
          <Time value={item.at} />
        </div>
      ))}
    </div>
  );
}

function TimelineEntry({ type, text, at, employee }: { type: string; text: string; at: string; employee: string }) {
  if (humanTypes.test(type)) {
    return <div className="v3-tl-human"><div className="v3-bubble">{text}</div><div className="v3-tiny"><Time value={at} /></div></div>;
  }
  if (agentMessageTypes.test(type)) {
    return <div className="v3-tl-agent"><Avatar name={employee} /><div className="v3-grow"><div className="v3-tiny">{employee} · <Time value={at} /></div><Markdown text={text} className="v3-tl-text" /></div></div>;
  }
  if (actionTypes.test(type)) {
    return <div className="v3-tl-action"><Avatar name={employee} muted /><span className="v3-tl-text v3-muted">{text}</span><Time value={at} /></div>;
  }
  return <div className="v3-tl-system"><span className="v3-tl-text">{text}</span> <Time value={at} /></div>;
}
