import { useCallback, useEffect, useRef, useState } from 'react';
import { post, rd } from './api';
import { Icon } from './Icons';
import { RequestCard, TaskRow } from './TaskLists';
import type { Employee, PendingItem, Project, TaskCard, TaskView } from './types';
import { errorText, go, useAction } from './ui';

export function Workbench({ params, onOpen }: { params: URLSearchParams; onOpen: (id: string) => void }) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [goal, setGoal] = useState(params.get('goal') ?? '');
  const [taskKind, setTaskKind] = useState<'coding' | 'review'>(params.get('kind') === 'coding' ? 'coding' : 'review');
  const [employeeId, setEmployeeId] = useState(params.get('employee') ?? '');
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  const [lists, setLists] = useState<{ inbox: TaskCard[]; active: TaskCard[]; recent: TaskCard[] }>({ inbox: [], active: [], recent: [] });
  const [pending, setPending] = useState<PendingItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSequence = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const action = useAction();
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const [emps, pros, inbox, active, recent, requests] = await Promise.all([
        rd<{ employees: Employee[] }>('/api/employees'), rd<{ projects: Project[] }>('/api/projects'),
        rd<{ tasks: TaskCard[] }>('/api/tasks?view=inbox'), rd<{ tasks: TaskCard[] }>('/api/tasks?view=active'),
        rd<{ tasks: TaskCard[] }>('/api/tasks?view=recent'), rd<{ items?: PendingItem[] }>('/api/pending'),
      ]);
      if (sequence !== loadSequence.current) return;
      setEmployees(emps.employees); setProjects(pros.projects);
      setProjectId((current) => current || pros.projects[0]?.id || '');
      setEmployeeId((current) => current || emps.employees.find((item) => item.state === 'ready')?.id || '');
      setLists({ inbox: inbox.tasks, active: active.tasks, recent: recent.tasks }); setPending(requests.items ?? []); setLoaded(true); setLoadError(null);
    } catch (err) {
      if (sequence === loadSequence.current) setLoadError(errorText(err));
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 4000); return () => { loadSequence.current++; clearInterval(timer); }; }, [load]);
  useEffect(() => { if (params.get('employee') || params.get('focus')) input.current?.focus(); }, [params]);
  const ready = employees.filter((item) => item.state === 'ready' && (!item.projectId || item.projectId === projectId));
  const selectedReady = ready.some((employee) => employee.id === employeeId);
  const dataReady = loaded && !loadError;
  const canSend = Boolean(dataReady && goal.trim() && selectedReady && projectId && !action.pending);
  const submit = () => {
    if (!canSend) return;
    void action.run(async () => {
      const source = taskKind === 'coding' && params.get('source') ? { sourceTaskId: params.get('source'), sourceDeliveryVersion: Number(params.get('sourceVersion')) } : {};
      const created = await post<TaskView>('/api/tasks', { goal: goal.trim(), employeeId, projectId, taskKind, ...source }, true);
      onOpen(created.task.id);
    });
  };
  const accepted = lists.recent.filter((task) => task.state === 'done');
  const delivered = lists.recent.filter((task) => ['done', 'partial'].includes(task.state));
  const ended = lists.recent.filter((task) => !['done', 'partial'].includes(task.state));
  const hour = new Date().getHours(), greeting = hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  return <div className="rd-workbench">
    <section className="rd-compose-area" aria-label="派活">
      <div className="rd-hello"><h1>{greeting}</h1><p className="rd-muted">{dataReady ? `${pending.length || lists.inbox.length} 件等你处理 · ${lists.active.length} 个当前任务 · 已验收 ${accepted.length} 个` : loadError ? '工作数据暂不可用，重新读取后可派活。' : '正在读取工作进展…'}</p></div>
      <div className="rd-prompt"><fieldset className="rd-prompt-inner" disabled={action.pending}>
        <label className="rd-sr-only" htmlFor="rd-quick-goal">目标</label>
        <textarea ref={input} id="rd-quick-goal" aria-describedby="rd-compose-boundary" value={goal} onChange={(event) => setGoal(event.target.value)} maxLength={4000} placeholder="今天想交给员工什么？例如：对照产品设计，检查功能实现是否完整" onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }} />
        <div className="rd-prompt-bar"><span className="rd-spark"><Icon name="spark" size={13} /></span>
          <select aria-label="员工" disabled={!dataReady} value={selectedReady ? employeeId : ''} onChange={(event) => setEmployeeId(event.target.value)}><option value="">选择员工</option>{ready.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.templateId === 'backend-engineer' ? '后端工程师' : item.templateId}</option>)}</select>
          <select aria-label="项目" disabled={!dataReady} value={projectId} onChange={(event) => { setProjectId(event.target.value); setEmployeeId(''); }}>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
          <select aria-label="任务类型" value={taskKind} onChange={(event) => setTaskKind(event.target.value as 'coding' | 'review')}><option value="review">只读评审</option><option value="coding">编码任务</option></select>
          <span className="rd-faint rd-prompt-hint">⌘ / Ctrl + Enter 发送</span><button className="rd-send" type="button" aria-label={action.pending ? '提交中…' : '发送任务'} title="发送任务" disabled={!canSend} onClick={submit}><Icon name="arrow" size={19} /></button>
        </div>
      </fieldset></div>
      <div className="rd-compose-footer"><div className="rd-suggestions">{[['检查产品覆盖', 'review'], ['修复一个缺陷', 'coding'], ['补单元测试', 'coding'], ['出技术方案', 'review']].map(([label, kind]) => <button type="button" className="rd-chip" key={label} disabled={action.pending} onClick={() => { setTaskKind(kind as 'coding' | 'review'); setGoal(`${label}：`); input.current?.focus(); }}>{label}</button>)}</div>
        <p id="rd-compose-boundary" className="rd-compose-note">{taskKind === 'review' ? '只读评审 · 不改代码，不运行项目命令' : '先确认计划，再按范围修改代码'}</p>
      </div>
      {params.get('source') && <p className="rd-muted">依据报告创建独立编码任务，原评审保持只读。</p>}
      {dataReady && !ready.length && <p className="rd-banner">该项目还没有已就绪的员工。<button className="rd-link" type="button" onClick={() => go('/studio/employees/new')}>去招聘</button></p>}
      {loadError && <div className="rd-banner" role="alert"><p>任务与员工信息读取失败：{loadError}</p><p>当前无法确认最新就绪状态，派活已暂停。你的目标草稿已保留。</p><button className="rd-btn-secondary" type="button" disabled={loading} onClick={() => void load()}>{loading ? '正在重新读取…' : '重新读取'}</button></div>}
      {action.error && <p className="rd-error" role="alert">{action.error}</p>}
    </section>
    {!dataReady ? !loadError && <div className="rd-loading" role="status">正在读取任务与待办…</div> : <div className="rd-workbench-columns">
      <section aria-label="等我处理"><div className="rd-section-title">等我处理 <span>{pending.length || lists.inbox.length}</span></div>
        {pending.length ? pending.map((item) => <RequestCard key={item.id} item={item} task={lists.inbox.find((task) => task.id === item.taskId)} />) : lists.inbox.length ? lists.inbox.map((task) => <RequestCard key={task.id} task={task} />) : <div className="rd-empty"><Icon name="check" size={24} /><strong>没有等你处理的事</strong><p>员工需要补充、计划确认或成果验收时，会在这里提醒你。</p></div>}
      </section>
      <div className="rd-stack"><section className="rd-card"><div className="rd-section-title">进行中 <span>{lists.active.length}</span></div>{lists.active.length ? lists.active.map((task) => <TaskRow key={task.id} task={task} />) : <div className="rd-empty rd-empty-plain"><p>还没有进行中的任务</p><span>把一个具体目标交给员工，从这里开始。</span></div>}</section>
        <section className="rd-card"><div className="rd-section-title">最近交付 <span>{delivered.length}</span></div>{delivered.length ? delivered.map((task) => <TaskRow key={task.id} task={task} />) : <div className="rd-empty rd-empty-plain"><p>验收后的成果会出现在这里</p><span>待验收任务在“等我处理”中。</span></div>}</section>
        {ended.length > 0 && <details className="rd-card"><summary>其他结束记录 · {ended.length}</summary>{ended.map((task) => <TaskRow key={task.id} task={task} />)}</details>}
      </div>
    </div>}
  </div>;
}
