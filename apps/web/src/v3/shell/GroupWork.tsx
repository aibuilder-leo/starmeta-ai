import { TaskText, markdownText } from '../Markdown';
import { Fragment, useEffect, useState } from 'react';
import { GroupWork, TaskStates, type GroupSummary } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import { toneOf, userStateLabelOf } from '../status';
import type { V3Employee } from '../types';
import { AssistantMark, EmpAv } from './parts';
import { shellLink } from './route';
import './group-team.css';

export const workPath = (groupId: string) => '/api/groups/' + encodeURIComponent(groupId) + '/works';
const taskPath = (taskId: string) => shellLink('/g/' + encodeURIComponent(taskId));
const failure = (e: unknown) => e instanceof Error ? e.message : '群任务读取失败';

function progress(work: GroupWork, version: number) {
  const state = TaskStates.find(s => s === work.state);
  if (!work.taskId) return { text: version === work.groupVersion ? '待确认' : '分工已过期', tone: 'warn' };
  return state ? { text: userStateLabelOf(state, null), tone: toneOf(state, null) } : { text: '查看进度', tone: '' };
}

/** Group stream changes refresh the roster and plans. Active tasks have their own lifecycle. */
export function useGroupWorks(group: GroupSummary | undefined) {
  const [works, setWorks] = useState<GroupWork[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!group || group.team === undefined) { setWorks([]); setError(''); return; }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function read(groupId: string) {
      try {
        const result = await rd<{ works: GroupWork[] }>(workPath(groupId), { signal });
        if (signal.aborted) return;
        const list = GroupWork.array().parse(result.works).filter(item => item.groupId === groupId);
        setWorks(list);
        setError('');
        if (list.some(w => w.taskId && !['done', 'partial', 'cancelled', 'stopped'].includes(w.state)))
          timer = setTimeout(() => void read(groupId), 5000);
      } catch (e) {
        if (!signal.aborted) { setWorks([]); setError(failure(e)); }
      }
    }
    void read(group.id);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [group]);
  return { works: group && group.team !== undefined ? works : [], error };
}

export function GroupWorkList({ works, version }: { works: GroupWork[]; version: number }) {
  if (!works.length) return null;
  return <>
    <div className="grp-t">群内需求 <span>{works.length}</span></div>
    {works.map(work => {
      const state = progress(work, version);
      const title = <><span className="grow">{markdownText(work.plan.summary)}</span><span className={'chip ' + state.tone}>{state.text}</span></>;
      return work.taskId ? <a className="done-i group-work-link" key={work.id} href={taskPath(work.taskId)}>{title}</a>
        : <div className="done-i group-work-link" key={work.id}>{title}</div>;
    })}
  </>;
}

export function GroupWorkCard({ work: snapshot, group, employees, canDispatch, refresh }: {
  work: GroupWork; group: GroupSummary; employees: V3Employee[]; canDispatch: boolean; refresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [started, setStarted] = useState<GroupWork>();
  const work = !snapshot.taskId && started?.taskId && started.id === snapshot.id ? started : snapshot;
  const { plan, taskId } = work;
  const smart = group.team?.mode === 'smart';
  const lead = employees.find(e => e.id === work.leadEmployeeId);
  const name = (id: string) => employees.find(e => e.id === id)?.name ?? '原群员工';
  const stale = group.version !== work.groupVersion || group.team?.leadEmployeeId !== work.leadEmployeeId;
  const canStart = canDispatch && work.canStart && !taskId && !stale;
  const state = progress(work, group.version);
  const start = async () => {
    if (busy || !canStart) return;
    setBusy(true); setError('');
    try {
      const result = await post<GroupWork>(workPath(group.id) + '/' + encodeURIComponent(work.id) + '/start', { expectedVersion: work.groupVersion }, true);
      setStarted(result);
    } catch (e) { setError(failure(e)); }
    finally { await refresh(); setBusy(false); }
  };
  return <article className="m group-work" aria-label="群内分工">
    {smart ? <AssistantMark/> : lead && <EmpAv employee={lead} lg />}
    <div className="body">
      <div className="who">{smart ? 'SkyCoder' : name(work.leadEmployeeId)}<small>主 Agent</small>
        <span className={'chip ' + state.tone} role="status">{state.text}</span>
      </div>
      <div className="card task-proposal">
        <h2>{markdownText(plan.summary)}</h2>
        <dl>
          <dt>{smart ? '岗位' : '牵头'}</dt><dd>{name(work.leadEmployeeId)} · {plan.workKind === 'analysis' ? '只读分析' : plan.delegates.length || plan.assistantTask ? '调度、集成与交付' : '开发与交付'}</dd>
          {plan.assistantTask && <><dt>协作</dt><dd>临时开发助手 · {markdownText(plan.assistantTask)}</dd></>}
          {plan.delegates.map(d => <Fragment key={d.employeeId}>
            <dt>协作</dt><dd>{name(d.employeeId)} · {markdownText(d.subject)}</dd></Fragment>)}
          {plan.reviewEmployeeId && <><dt>评审</dt><dd>{name(plan.reviewEmployeeId)} · 交叉检查</dd></>}
          <dt>验收</dt><dd><ul>{plan.acceptance.map((line, i) => <li key={i}><TaskText text={line}/></li>)}</ul></dd>
          <dt>交付</dt><dd>{plan.workKind === 'analysis' ? '分析报告' : work.diffOnly ? '仅交付代码差异' : '按项目设置交付'}{work.deliveryVersion > 0 && ' · 第 ' + work.deliveryVersion + ' 版'}</dd>
        </dl>
        {taskId ? <div className="acts"><a className="btn ink" href={taskPath(taskId)}>
          {work.deliveryVersion ? '查看交付' : '查看任务进度'}</a></div>
          : stale ? <p>群组已有变化，请按最新成员重新提需求。</p>
          : canStart ? <>
            <p>开始后，项目成员可按权限查看任务和交付记录。</p>
            <button className="btn ink" disabled={busy} onClick={() => void start()}>{busy ? '正在启动…' : '确认分工并开始'}</button>
          </> : <p>等待有权限的需求发起人确认。</p>}
        {!taskId && error && <p role="alert">{error}</p>}
      </div>
    </div>
  </article>;
}
