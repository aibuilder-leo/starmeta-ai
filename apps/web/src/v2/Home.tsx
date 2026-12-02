import { useEffect, useRef, useState } from 'react';
import type { RunnerPreference, TaskKind } from '@starmeta-ai/contracts/rd';
import { post } from '../studio/api';
import { ActionDock } from './ActionDock';
import { Empty, errorText, Failure, SessionRow } from './common';
import { sessionLink } from './router';
import { useSession } from './SessionPage';
import type { Assignment, Overview, SessionCard } from './types';

function InboxItem({ item, changed }: { item: SessionCard; changed: () => void }) {
  const { view, error, refresh } = useSession(item.id, false);
  const previousVersion = useRef(item.version);
  useEffect(() => {
    if (previousVersion.current !== item.version) { previousVersion.current = item.version; void refresh(); }
  }, [item.version, refresh]);
  return <div className="v2-inbox-item"><SessionRow item={item} />
    {error ? <Failure error={error} retry={() => void refresh()} /> : view && <ActionDock compact view={view} refresh={async () => { await refresh(); changed(); }} />}
  </div>;
}

export function Home({ data, changed, preselected, notify }: { data: Overview; changed: () => void; preselected?: string; notify: (text: string) => void }) {
  const [goal, setGoal] = useState('');
  const [employeeId, setEmployeeId] = useState(preselected ?? '');
  const [projectId, setProjectId] = useState('');
  const [kind, setKind] = useState<'auto' | TaskKind>('auto');
  const [runner, setRunner] = useState<RunnerPreference>('auto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mention, setMention] = useState('');
  const project = data.projects?.find((item) => item.id === projectId) ?? (!projectId && data.projects?.length === 1 ? data.projects[0] : undefined);
  const cloudReason = !project ? '请选择项目' : !project.cloudAllowed ? '该项目不允许云端运行'
    : !data.runners?.cloud.available ? data.runners?.cloud.label ?? '云端运行器不可用' : '';
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setEmployeeId(preselected ?? ''), [preselected]);
  const chooseMention = (name: string) => {
    const current = input.current; const position = current?.selectionStart ?? goal.length;
    const prefix = goal.slice(0, position).replace(/(^|\s)@[^\s@]*$/, `$1@${name} `);
    const next = prefix + goal.slice(position); setGoal(next); setMention('');
    requestAnimationFrame(() => { current?.focus(); current?.setSelectionRange(prefix.length, prefix.length); });
  };
  const submit = async () => {
    if (busy || !goal.trim()) return;
    if (!projectId && (data.projects?.length ?? 0) !== 1) { setError('请选择项目'); return; }
    setBusy(true); setError('');
    try {
      const result = await post<{ task: { id: string; publicNumber: string }; assignment: Assignment | null }>('/api/sessions', {
        goal: goal.trim(), ...(kind === 'auto' ? {} : { taskKind: kind }), ...(employeeId ? { employeeId } : {}),
        ...(projectId ? { projectId } : {}), runnerPref: runner,
      }, true);
      if (result.assignment?.reassignedFrom) {
        const from = data.employees?.find((item) => item.id === result.assignment!.reassignedFrom)?.name ?? '原员工';
        const to = data.employees?.find((item) => item.id === result.assignment!.employeeId)?.name ?? '其他员工';
        const reason = { not_bound: '未绑定该项目', kind_mismatch: '不适合该任务类型', not_ready: '尚未就绪' }[result.assignment.reassignReason ?? 'not_ready'];
        notify(`${from} ${reason}，已改派给 ${to}`);
      }
      changed(); location.hash = sessionLink(result.task.publicNumber || result.task.id);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const matches = mention ? (data.employees ?? []).filter((item) => item.name.includes(mention.slice(1))) : [];
  return <div className="v2-home">
    <h1>要做什么？</h1>
    <div className="v2-compose v2-home-compose">
      <textarea ref={input} id="v2-goal" aria-label="目标" rows={2} placeholder="交代一件事，可以 @员工 指定负责人" value={goal}
        onChange={(event) => { setGoal(event.target.value); const before = event.target.value.slice(0, event.target.selectionStart); setMention(before.match(/(?:^|\s)(@[^\s@]*)$/)?.[1] ?? ''); }}
        onKeyDown={(event) => { if (event.key === 'Escape') setMention(''); if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !mention) { event.preventDefault(); void submit(); } }} />
      {matches.length > 0 && <div className="v2-mentions" role="listbox" aria-label="选择员工">{matches.map((item) => <button type="button" role="option" aria-selected={false} key={item.id} onClick={() => chooseMention(item.name)}>@{item.name}</button>)}</div>}
      <div className="v2-compose-bar v2-selectors">
        <label><span className="v2-sr">员工</span><select aria-label="员工" value={employeeId} onChange={(event) => setEmployeeId(event.target.value)}><option value="">员工：自动</option>{data.employees?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label><span className="v2-sr">项目</span><select aria-label="项目" value={projectId} onChange={(event) => { setProjectId(event.target.value); setRunner('auto'); }}><option value="">{data.projects?.length === 1 ? '项目：自动' : '请选择项目'}</option>{data.projects?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label><span className="v2-sr">模式</span><select aria-label="模式" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}><option value="auto">模式：自动</option><option value="coding">改代码</option><option value="review">只读评审</option></select></label>
        <label><span className="v2-sr">运行位置</span><select aria-label="运行位置" value={runner} onChange={(event) => setRunner(event.target.value as RunnerPreference)}><option value="auto">运行：自动</option><option value="local">本地</option><option value="cloud" disabled={Boolean(cloudReason)}>模拟云端{cloudReason ? `（${cloudReason}）` : ''}</option></select></label>
        <button className="v2-send" aria-label="发送任务" disabled={busy || !goal.trim() || !data.projects} onClick={() => void submit()}>↑</button>
      </div>
    </div>
    <p className="v2-tiny">Enter 发送 · Shift + Enter 换行{cloudReason ? ` · ${cloudReason}` : ' · 模拟云端（开发）'}</p>
    {data.triggers && <p className="v2-tiny">今天自动开工 {data.triggers.reduce((sum, trigger) => sum + trigger.todayCount, 0)} 次</p>}
    {error && <div className="v2-error" role="alert">{error}</div>}
    <div className="v2-section-label home-section">需要你处理 {data.inbox && `· ${data.inbox.length}`}</div>
    {data.inbox === null ? <div className="v2-muted">会话列表不可用</div> : data.inbox.length ? data.inbox.map((item) => <InboxItem key={item.id} item={item} changed={changed} />) : <Empty title="没有需要你处理的事" />}
    <div className="v2-section-label">运行中 {data.active && `· ${data.active.length}`}</div>
    {data.active === null ? <div className="v2-muted">会话列表不可用</div> : data.active.length ? data.active.map((item) => <SessionRow key={item.id} item={item} />) : <Empty title="没有运行中的会话" />}
  </div>;
}
