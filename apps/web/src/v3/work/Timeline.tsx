import { useState } from 'react';
import { copy, eventText, type CodeHostKind } from '../copy';
import type { TimelineEvent, V3Session } from '../types';
import { Avatar, Time } from '../ui';

export function Timeline({ session, codeHostKind }: { session: V3Session; codeHostKind: CodeHostKind }) {
  const task = session.task;
  return (
    <div className="v3-timeline-scroll" data-testid="timeline">
      {session.timeline.length === 0 && <p className="v3-empty">{copy.empty.inbox}</p>}
      {groupTimeline(session.timeline).map((entry) => entry.kind === 'actions'
        ? <ActionGroup key={entry.key} items={entry.items} employee={task.employeeName ?? '员工'} />
        : <TimelineEntry key={entry.event.eventId} type={entry.event.type} text={eventText(entry.event.type, entry.event.summary, codeHostKind)} at={entry.event.at} employee={task.employeeName ?? '员工'} />)}
    </div>
  );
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

type TimelineGroup = { kind: 'event'; event: TimelineEvent } | { kind: 'actions'; key: string; items: TimelineEvent[] };

/** 连续动作折叠成“N 个动作”；人的消息、员工消息与关键系统事件逐条保留。 */
function groupTimeline(events: TimelineEvent[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  for (const event of events) {
    if (!actionTypes.test(event.type)) { groups.push({ kind: 'event', event }); continue; }
    const last = groups[groups.length - 1];
    if (last?.kind === 'actions') last.items.push(event);
    else groups.push({ kind: 'actions', key: `actions-${event.eventId}`, items: [event] });
  }
  return groups;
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
    return <div className="v3-tl-agent"><Avatar name={employee} /><div className="v3-grow"><div className="v3-tiny">{employee} · <Time value={at} /></div><div className="v3-tl-text">{text}</div></div></div>;
  }
  if (actionTypes.test(type)) {
    return <div className="v3-tl-action"><Avatar name={employee} muted /><span className="v3-tl-text v3-muted">{text}</span><Time value={at} /></div>;
  }
  return <div className="v3-tl-system"><span className="v3-tl-text">{text}</span> <Time value={at} /></div>;
}
