import { markdownText } from '../Markdown';
import { agentName } from './parts';
import { useEffect, useState } from 'react';
import { meetingProgress, workScenario, type MeetingNote, type WorkScenario } from '@starmeta-ai/contracts/rd/browser';
import { rd } from '../http';
import { localDate } from './MeetingActions';
import { userStateLabelOf } from '../status';
import type { Overview, V3SessionCard } from '../types';
import { adminLink, shellLink } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import './scenario-board.css';

type Icon = Parameters<typeof WorkspaceIcon>[0]['name'];
const LIVE = new Set(['queued', 'understanding', 'running', 'verifying', 'waiting', 'review']);
const WEEK_MS = 7 * 24 * 3600_000;

/** 研发日常的四个场景，加上来自纪要接口的会议。顺序按排查优先。 */
export const SCENARIOS: Record<WorkScenario, { title: string; icon: Icon; hint: string; empty: string; setup?: { label: string; tab: string } }> = {
  incident: { title: '线上问题', icon: 'shield', hint: '告警自动生成只读排查，先给根因和证据',
    empty: '还没有告警进来。接入告警后，SkyCoder 会先只读排查，再把修复交给负责人确认。', setup: { label: '接入告警', tab: 'duties' } },
  chat: { title: '群里的请求', icon: 'chat', hint: '在已绑定的 WPS 群里提及项目机器人，跟进处理结果',
    empty: '还没有群消息进来。项目绑定 WPS 群后，群里交给 SkyCoder 的需求和问题会出现在这里。', setup: { label: '绑定 WPS 群', tab: 'links' } },
  request: { title: '日常需求', icon: 'task', hint: '告诉 SkyCoder 你想要的结果，核对任务卡后开工',
    empty: '还没有需求。在上面的输入框描述想要的结果，点“安排开发”。' },
  routine: { title: '值守与提议', icon: 'history', hint: '定时巡检、代码托管事件和 SkyCoder 主动提出的改进',
    empty: '还没有值守任务。可以让 SkyCoder 定时巡检，比如每天检查 CI 失败。', setup: { label: '设置值守', tab: 'duties' } },
};
export const SCENARIO_ORDER: WorkScenario[] = ['incident', 'chat', 'request', 'routine'];

function cardsOf(overview: Overview, projectId: string) {
  const lists = overview.sessions ?? overview;
  const seen = new Set<string>();
  const take = (card: V3SessionCard) => card.projectId === projectId && !seen.has(card.id) && Boolean(seen.add(card.id));
  return [...(lists.inbox ?? []), ...(lists.active ?? []), ...(lists.recent ?? [])].filter(take);
}

function time(value: string | undefined) {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) ? at : 0;
}

export function groupByScenario(cards: V3SessionCard[], now = Date.now()) {
  const groups = Object.fromEntries(SCENARIO_ORDER.map(key => [key, { live: [] as V3SessionCard[], done: [] as V3SessionCard[] }])) as
    Record<WorkScenario, { live: V3SessionCard[]; done: V3SessionCard[] }>;
  for (const card of cards) {
    const group = groups[workScenario({ sourceKind: card.sourceKind, target: card.target ?? null })];
    if (LIVE.has(card.state)) group.live.push(card);
    else if (card.state === 'done' && now - time(card.updatedAt) <= WEEK_MS) group.done.push(card);
  }
  for (const group of Object.values(groups)) {
    group.live.sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
    group.done.sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
  }
  return groups;
}

function origin(card: Pick<V3SessionCard, 'sourceKind' | 'triggerName'>, scenario: WorkScenario) {
  if (scenario === 'incident') return '告警';
  if (scenario === 'chat') return 'WPS 群';
  if (scenario === 'routine') return card.triggerName || (card.sourceKind === 'proposal' ? '员工提议' : '值守');
  return null;
}

/** 任务群页头的来源标签：日常需求是默认情况，不另外标出。 */
export function OriginTag({ sourceKind, triggerName, target }: { sourceKind?: V3SessionCard['sourceKind'] | undefined; triggerName?: string | null | undefined; target?: V3SessionCard['target'] }) {
  if (!sourceKind) return null;
  const scenario = workScenario({ sourceKind, target: target ?? null });
  const from = origin({ sourceKind, triggerName: triggerName ?? null }, scenario);
  if (!from) return null;
  return <span className="task-origin" data-scenario={scenario} title={'场景：' + SCENARIOS[scenario].title}>{SCENARIOS[scenario].title} · {from}</span>;
}

function Row({ card, scenario }: { card: V3SessionCard; scenario: WorkScenario }) {
  const done = card.state === 'done';
  const live = ['understanding', 'running', 'verifying'].includes(card.state);
  const id = encodeURIComponent(card.id);
  const from = origin(card, scenario);
  return <li className="scenario-row" data-state={done ? 'done' : live ? 'live' : 'waiting'}>
    <span className="scenario-dot" aria-hidden="true" />
    <div className="scenario-info">
      <a href={shellLink((done ? '/brief/' : '/g/') + id)}>{markdownText(card.title)}</a>
      <small>{[card.publicNumber, agentName(card.employee?.name || card.employeeName || ''), userStateLabelOf(card.state, card.waitReason)].filter(Boolean).join(' · ')}</small>
    </div>
    {from && <span className="scenario-origin">{from}</span>}
  </li>;
}

function Section({ scenario, live, done, projectId, canManage }: { scenario: WorkScenario; live: V3SessionCard[]; done: V3SessionCard[]; projectId: string; canManage: boolean }) {
  const meta = SCENARIOS[scenario];
  const rows = [...live, ...done].slice(0, 3);
  return <section className="scenario" aria-label={meta.title} data-scenario={scenario}>
    <header>
      <span className="scenario-icon"><WorkspaceIcon name={meta.icon} size={18} /></span>
      <div><h3>{meta.title}</h3><p>{meta.hint}</p></div>
      <span className="scenario-count" aria-label={`${meta.title}：进行中 ${live.length}，近 7 天完成 ${done.length}`}>
        <b>{live.length}</b> 进行中 · <b>{done.length}</b> 近 7 天完成
      </span>
    </header>
    {rows.length ? <ul>{rows.map(card => <Row key={card.id} card={card} scenario={scenario} />)}</ul>
      : <div className="scenario-empty"><span>{meta.empty}</span>
        {meta.setup && canManage && <a href={adminLink('project', meta.setup.tab, projectId)}>{meta.setup.label}</a>}</div>}
  </section>;
}

function noteProgress(note: MeetingNote) {
  const { done, total, overdue } = meetingProgress(note.actions ?? [], localDate());
  return `决定 ${note.summary.decisions.length} · 行动项 ${done}/${total} 已完成${overdue ? ` · ${overdue} 逾期` : ''}`;
}

function Meetings({ projectId }: { projectId: string }) {
  const [notes, setNotes] = useState<MeetingNote[] | 'failed'>();
  useEffect(() => {
    const controller = new AbortController();
    setNotes(undefined);
    void rd<{ notes: MeetingNote[] }>('/api/meetings?projectId=' + encodeURIComponent(projectId), { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setNotes(value.notes); })
      .catch(() => { if (!controller.signal.aborted) setNotes('failed'); });
    return () => controller.abort();
  }, [projectId]);
  const latest = Array.isArray(notes) ? [...notes].sort((a, b) => time(b.createdAt) - time(a.createdAt)).slice(0, 2) : [];
  const actions = Array.isArray(notes) ? notes.flatMap(note => note.actions ?? []) : [];
  const progress = meetingProgress(actions, localDate());
  const todos = latest.reduce((sum, note) => sum + note.summary.todos.length, 0);
  return <section className="scenario" aria-label="会议" data-scenario="meeting">
    <header>
      <span className="scenario-icon"><WorkspaceIcon name="note" size={18} /></span>
      <div><h3>会议</h3><p>会议和群讨论整理成纪要，行动项跟踪到完成；研发类可以直接变成任务</p></div>
      {actions.length > 0 ? <span className="scenario-count"><b>{progress.done}</b> / {progress.total} 已完成{progress.overdue > 0 && ` · ${progress.overdue} 逾期`}</span>
        : latest.length > 0 && <span className="scenario-count"><b>{todos}</b> 项待办</span>}
    </header>
    {notes === undefined ? <div className="scenario-empty" role="status">正在读取纪要…</div>
      : notes === 'failed' ? <div className="scenario-empty">暂时无法读取会议纪要。</div>
      : latest.length ? <ul>{latest.map(note => <li key={note.id} className="scenario-row" data-state="done">
        <span className="scenario-dot" aria-hidden="true" />
        <div className="scenario-info"><a href={shellLink('/meetings/' + encodeURIComponent(projectId))}>{note.title}</a>
          <small>{note.actions ? noteProgress(note) : `决定 ${note.summary.decisions.length} · 待办 ${note.summary.todos.length} · 可转任务 ${note.summary.candidates.length}`}</small></div>
      </li>)}</ul>
      : <div className="scenario-empty"><span>还没有纪要。会后把纪要粘贴进来，SkyCoder 会整理出决定和待办，供你确认。</span>
        <a href={shellLink('/meetings/' + encodeURIComponent(projectId))}>整理纪要</a></div>}
  </section>;
}

/** 首页的研发场景：按线上问题、群里的请求、日常需求、值守与提议、会议组织当前项目的工作。 */
export function ScenarioBoard({ overview, projectId, meetings, canManage }: { overview: Overview; projectId: string; meetings: boolean; canManage: boolean }) {
  const groups = groupByScenario(cardsOf(overview, projectId));
  return <section className="scenario-board" aria-label="研发场景">
    <h2>按场景看工作</h2>
    <div className="scenario-grid">
      {SCENARIO_ORDER.map(key => <Section key={key} scenario={key} {...groups[key]} projectId={projectId} canManage={canManage} />)}
      {meetings && <Meetings projectId={projectId} />}
    </div>
  </section>;
}
