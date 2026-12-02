import { useEffect, useRef, useState } from 'react';
import type { TaskKind } from '@starmeta-ai/contracts/rd';
import { post } from '../studio/api';
import { errorText, formatDateTime } from '../v2/common';
import type { EmployeeView, SessionCard } from '../v2/types';
import type { LiteOverview } from './App';
import { UpIcon } from './icons';
import { needLine, queueReasonText, statusOfCard } from './status';

const suggestions = [
  ['补测试', '给 src/export 补单元测试'],
  ['评审改动', '评审最近一次对 src/server 的改动'],
  ['修缺陷', '修复：'],
] as const;

/**
 * X3: the reason the server reports on the employee (setup message first, then a blocked
 * readiness check). Both are platform-generated; internal error details are never rendered.
 */
function notReadyReason(employee: EmployeeView | undefined): string {
  const fromSetup = employee?.setup?.message?.trim();
  if (fromSetup) return fromSetup;
  const blocked = employee?.readiness?.find((check) => check.status === 'blocked' || check.status === 'unsupported');
  if (blocked?.message) return blocked.message;
  return employee ? '员工尚未就绪，请重试就绪检查' : '预置员工尚未创建';
}

export function Home({ data, changed, killSwitch, focusTick }: {
  data: LiteOverview; changed: () => void; killSwitch: boolean; focusTick: number;
}) {
  const [goal, setGoal] = useState('');
  const [projectId, setProjectId] = useState('');
  const [kind, setKind] = useState<'auto' | TaskKind>('auto');
  const [busy, setBusy] = useState(false);
  const [checkingEmployee, setCheckingEmployee] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const projects = data.projects;
  const singleProject = projects && projects.length === 1 ? projects[0] : undefined;
  const projectUnavailable = projects === null;
  const noProject = projects !== null && projects.length === 0;
  // X3: no ready employee blocks dispatch (an unread employees list is "unknown", not "none").
  const employees = data.employees;
  const readyEmployee = employees?.find((item) => item.state === 'ready');
  const noReadyEmployee = employees !== null && !readyEmployee;
  // Y1-7: a failed employee read is unknown, not "no ready employee": keep dispatch available,
  // say that the status could not be read, and offer a retry that re-reads the overview.
  const employeesFailed = data.employeesFailed;
  const presetEmployee = employees?.find((item) => item.templateId === 'fullstack-engineer') ?? employees?.[0];
  const employeeName = presetEmployee?.name || '全栈研发';
  const canDispatch = !killSwitch && !projectUnavailable && !noProject && !noReadyEmployee;
  useEffect(() => { if (focusTick > 0) input.current?.focus(); }, [focusTick]);
  const submit = async () => {
    if (busy || !canDispatch || !goal.trim()) return;
    if (projects && projects.length > 1 && !projectId) { setError('请选择项目'); return; }
    setBusy(true); setError('');
    try {
      const body: Record<string, unknown> = { goal: goal.trim() };
      if (kind !== 'auto') body.taskKind = kind;
      if (projectId) body.projectId = projectId;
      const result = await post<{ task: { id: string; publicNumber: string } }>('/api/sessions', body, true);
      changed();
      location.hash = `#/s/${encodeURIComponent(result.task.publicNumber || result.task.id)}`;
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const recheckEmployee = async () => {
    if (checkingEmployee) return;
    setCheckingEmployee(true); setError('');
    try {
      if (presetEmployee) await post(`/api/employees/${encodeURIComponent(presetEmployee.id)}/setup/retry`, {});
      changed();
    } catch (err) { setError(errorText(err)); } finally { setCheckingEmployee(false); }
  };
  const merged: SessionCard[] = [];
  const seen = new Set<string>();
  for (const card of [...(data.inbox ?? []), ...(data.active ?? []), ...(data.recent ?? [])]) {
    if (card.autonomyPolicy !== 'v2_publish' || seen.has(card.id)) continue;
    seen.add(card.id);
    merged.push(card);
  }
  const needs = merged.filter((card) => statusOfCard(card).group === 'need');
  const running = merged.filter((card) => statusOfCard(card).group === 'active');
  return <div className="lt-home">
    <h1>要做什么？</h1>
    <div className="lt-who">交给全栈研发，它会公示计划、自己改代码并验证，最后把变更交给你审。</div>
    {noReadyEmployee && <div className="lt-warn" role="alert">
      <span>{employeeName}尚未就绪：{notReadyReason(presetEmployee)}</span>
      <button className="lt-btn" disabled={checkingEmployee} onClick={() => void recheckEmployee()}>{checkingEmployee ? '检查中…' : '重新检查'}</button>
    </div>}
    {employeesFailed && <div className="lt-error" role="alert">
      <span>员工状态读取失败</span>
      <button className="lt-btn" onClick={() => changed()}>重试</button>
    </div>}
    <div className="lt-comp">
      <textarea ref={input} id="lt-goal" aria-label="目标" rows={2}
        placeholder={killSwitch ? '紧急停用已开启，暂不接新会话' : '描述一件事，比如：修复导出 CSV 中文乱码'}
        disabled={killSwitch} value={goal} onChange={(event) => setGoal(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); } }} />
      <div className="lt-comp-bar">
        {projects && projects.length > 1 && <span className="lt-sel"><select aria-label="项目" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">选择项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></span>}
        <span className="lt-sel"><select aria-label="模式" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
          <option value="auto">模式：自动</option><option value="coding">改代码</option><option value="review">只读评审</option>
        </select></span>
        <button className="lt-send" aria-label="发送任务" disabled={busy || !canDispatch || !goal.trim()} onClick={() => void submit()}><UpIcon size={15} /></button>
      </div>
    </div>
    <div className="lt-sugg">{suggestions.map(([label, text]) => <button key={label} type="button"
      onClick={() => { setGoal(text); input.current?.focus(); }}>{label}</button>)}</div>
    {singleProject && <p className="lt-hint">项目：{singleProject.name}（只有一个项目，自动选中）</p>}
    {projectUnavailable && <div className="lt-error" role="alert">项目读取失败：{data.errors[0] ?? '请重试'} <button className="lt-btn" onClick={() => changed()}>重试</button></div>}
    {noProject && <div className="lt-error" role="alert">没有可用项目，暂时不能派活。 <button className="lt-btn" onClick={() => changed()}>重试</button></div>}
    {error && <div className="lt-error" role="alert">{error}</div>}
    <div className="lt-sec">需要你处理 · {needs.length}</div>
    {data.inbox === null ? <div className="lt-empty">会话列表暂不可用</div>
      : needs.length ? <div className="lt-list">{needs.map((card) => <a className="lt-li" key={card.id} href={`#/s/${encodeURIComponent(card.publicNumber)}`}>
        <span className={`lt-dot ${statusOfCard(card).dot}`} />
        <div className="lt-grow"><div className="lt-t lt-ell">{card.title}</div><div className="lt-s lt-ell">{needLine(card)}</div></div>
        <span className="lt-btn">去处理</span>
      </a>)}</div> : <div className="lt-empty">没有需要你处理的事。</div>}
    <div className="lt-sec">进行中 · {running.length}</div>
    {data.active === null ? <div className="lt-empty">会话列表暂不可用</div>
      : running.length ? <div className="lt-list">{running.map((card) => <a className="lt-li" key={card.id} href={`#/s/${encodeURIComponent(card.publicNumber)}`}>
        <span className={`lt-dot ${statusOfCard(card).dot}`} />
        <div className="lt-grow"><div className="lt-t lt-ell">{card.title}</div><div className="lt-s lt-ell">{activeLine(card)}</div></div>
        <span className="lt-chip lt-hide-m">{card.updatedAt ? formatDateTime(card.updatedAt) : ''}</span>
      </a>)}</div> : <div className="lt-empty">现在没有进行中的会话。</div>}
  </div>;
}

function activeLine(card: SessionCard): string {
  const status = statusOfCard(card);
  const parts = [card.projectName, status.label, queueReasonText(card.queueReason)];
  return parts.filter(Boolean).join(' · ');
}
