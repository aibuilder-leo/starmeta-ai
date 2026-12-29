import { TaskText, markdownText } from '../Markdown';
import { useEffect, useState } from 'react';
import { evaluationLabel, type EmployeeTaskOutcome } from '@starmeta-ai/contracts/rd/browser';
import { shellApi, type EmployeeStats } from './api';
import { SCENARIO_ORDER, SCENARIOS } from './ScenarioBoard';
import { shellLink } from './route';
import './employee-record.css';

// Completion of a work item does not establish the state of its pull request.
export const outcomeLabel = {
  accepted: ['已完成', 'ok'], reworked: ['返工后通过', 'warn'], failed: ['未完成', 'err'],
  cancelled: ['已取消', ''], stopped: ['已停止', ''], partial: ['部分完成', 'warn'],
  queued: ['排队中', ''], waiting: ['等待中', ''], review: ['待审阅', ''], running: ['进行中', 'run'],
} as const satisfies Record<EmployeeTaskOutcome, readonly [string, string]>;

export const replayLink = (id: string) => shellLink('/brief/' + encodeURIComponent(id));

type Snapshot = { key: string; stats?: EmployeeStats; failed?: boolean };
/** One permission-scoped read for the private conversation and the profile beside it. */
export function useEmployeeStats(id: string | undefined, scope = '') {
  const [refresh, reload] = useState(0);
  const key = JSON.stringify([id, scope, refresh]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (!id) { setSnapshot(undefined); return; }
    let current = true;
    void shellApi.employeeStats(id).then(stats => {
      if (current) setSnapshot({ key, stats });
    }).catch(() => {
      if (current) setSnapshot({ key, failed: true });
    });
    return () => { current = false; };
  }, [id, key]);
  const visible = snapshot?.key === key ? snapshot : undefined;
  return {
    stats: visible?.stats, failed: visible?.failed,
    // Keep read errors in the profile. A failed reread must not replace the receipt of a successful decision.
    refreshStats() { reload(value => value + 1); },
  };
}

export type EmployeeRecordData = ReturnType<typeof useEmployeeStats>;
const pct = (score: number) => Math.round(score * 100) + '%';
const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export function EmployeeRecord({ stats }: { stats: EmployeeStats }) {
  const recent = stats.recent.slice(0, 3);
  // Only show the actual scores and their sources. Independent assessments can use different rubrics.
  const evaluations = stats.evaluations?.items.slice(0, 3).reverse() ?? [];
  const scenarios = SCENARIO_ORDER.filter(key => (stats.scenarios?.[key]?.total ?? 0) > 0);
  if (!recent.length && !evaluations.length && !scenarios.length) return null;
  return <section className="employee-record" aria-label="员工工作记录">
    {scenarios.length > 0 && <>
      <div className="record-heading"><h2>按场景</h2><span>近 {stats.windowDays} 天 · 完成 / 接手</span></div>
      <ul className="record-scenarios" aria-label="按场景的工作量">{scenarios.map(key => {
        const value = stats.scenarios![key];
        return <li key={key} data-scenario={key}><span>{SCENARIOS[key].title}</span><b>{value.completed} / {value.total}</b></li>;
      })}</ul>
    </>}
    {recent.length > 0 && <>
      <div className="record-heading">
        <h2>最近的工作</h2>
        <span>近 {stats.windowDays} 天完成 {stats.completed} 件</span>
      </div>
      <div className="record-list">{recent.map(item => {
        const [label, tone] = outcomeLabel[item.outcome];
        return <a key={item.taskId} href={replayLink(item.taskId)}>
          <span className="mono">{item.publicNumber}</span><b>{markdownText(item.title)}</b>
          <span className={'chip ' + tone}>{label}</span>
          <span className="record-action">回放 <span aria-hidden="true">↗</span></span>
        </a>;
      })}</div>
    </>}
    {evaluations.length > 0 && <>
      <div className="record-heading"><h2>最近的外部评测</h2><span>按记录时间排列</span></div>
      <div className="record-scores">{evaluations.map(item => {
        const task = stats.recent.find(t => t.taskId === item.taskId);
        const timestamp = Date.parse(item.at);
        return <details key={item.id}>
          <summary>
            <span className="record-source"><b>{item.source}</b>
              <small>{task?.publicNumber}{task && Number.isFinite(timestamp) && ' · '}
                {Number.isFinite(timestamp) && <time dateTime={item.at}>{date.format(timestamp)}</time>}</small></span>
            <span className="record-bar" aria-hidden="true"><i style={{width:pct(item.score)}} /></span>
            <b className="record-score">{pct(item.score)}</b>
            <span aria-hidden="true" className="record-caret">⌄</span>
          </summary>
          <div className="record-note">
            {item.note && <TaskText text={item.note}/>}
            <div>{Object.entries(item.dimensions).map(([name,value]) => <span key={name}>{evaluationLabel(name)} {pct(value)}</span>)}
              {item.taskId && <a href={replayLink(item.taskId)}>查看任务回放</a>}</div>
          </div>
        </details>;
      })}</div>
    </>}
  </section>;
}
