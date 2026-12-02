import { useCallback, useEffect, useRef, useState } from 'react';
import { post, rd, RdApiError } from './api';
import type { ConfigurationView, Employee, Environment, Project, RoleDocs, SkillView, TaskCard, TemplateView } from './types';
import { errorText, go, Readiness, STATE_LABEL, taskLabel, useAction } from './ui';
import { Avatar } from './Icons';
import { taskTone, TaskUpdatedAt } from './TaskLists';
import './EmployeeViews.css';

const ROLE_NAMES: Record<string, string> = { 'backend-engineer': '后端工程师', 'frontend-engineer': '前端工程师', 'test-engineer': '测试工程师', 'solution-designer': '方案设计师' };
const PROFILE_NAMES = { identity: '职责与边界', bible: '工作手册', persona: '沟通风格' };
const CAP_NAMES: Record<string, string> = { read_code: '读取代码', readCode: '读取代码', edit_code: '修改代码', editCode: '修改代码', run_tests: '运行测试', runTests: '运行测试', submit_report: '提交报告', submitReport: '提交报告', publish_branch: '推送分支', create_mr: '创建 MR', deliverMr: '创建 MR' };
const TABS = [{ id: 'overview', label: '概览' }, { id: 'work', label: '工作' }, { id: 'capabilities', label: '能力与资源' }, { id: 'knowledge', label: '知识与成长' }, { id: 'settings', label: '设置' }] as const;
type EmployeeTab = typeof TABS[number]['id'];
const WORK_FILTERS = ['全部', '进行中', '等你处理', '待验收', '已完成', '失败'] as const;
type WorkFilter = typeof WORK_FILTERS[number];
const IN_PROGRESS = ['understanding', 'running', 'verifying', 'stopped'];

function tabFromHash(): EmployeeTab {
  const part = location.hash.replace(/^#/, '').split('/').filter(Boolean)[3];
  return TABS.find((tab) => tab.id === part)?.id ?? 'overview';
}

export function EmployeeAvatar({ name, employeeId, large = false }: { name: string; employeeId?: string; large?: boolean }) {
  return <Avatar name={name} employeeId={employeeId} large={large} className="rd-employee-avatar" />;
}

function RoleProfile({ docs }: { docs?: RoleDocs }) {
  if (!docs) return <p className="rd-muted">岗位档案尚未回读。</p>;
  return <div className="rd-employee-profile">{(['identity', 'bible', 'persona'] as const).map((key) => {
    const excerpt = docs[key].split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).join(' ').replace(/\*\*/g, '');
    return <section key={key}><div className="rd-employee-section-title"><h3>{PROFILE_NAMES[key]}</h3><span className="rd-tag">只读</span></div>
      <p>{excerpt.length > 220 ? `${excerpt.slice(0, 220)}…` : excerpt || '暂无档案正文'}</p>
      {docs[key].length > 220 && <details><summary>查看完整{PROFILE_NAMES[key]}</summary><pre>{docs[key]}</pre></details>}
    </section>;
  })}</div>;
}

function Skills({ skills, preview = false }: { skills?: SkillView[]; preview?: boolean }) {
  if (!skills?.length) return <p className="rd-muted">尚无预置技能回执。</p>;
  return <div className="rd-employee-skills">{skills.map((skill) => <details key={skill.skillId} className="rd-employee-skill">
    <summary><span>{skill.skillId} · {skill.version}</span><span className="rd-tag">{preview ? '岗位预置' : '只读'}</span></summary>
    <dl className="rd-employee-kv"><dt>来源</dt><dd>{skill.source}</dd><dt>来源修订</dt><dd>{skill.sourceRevision}</dd><dt>使用依据</dt><dd>{skill.license} · {skill.attribution}</dd><dt>所需能力</dt><dd>{skill.requiredCapabilities.map((cap) => CAP_NAMES[cap] ?? cap).join('、') || '无额外能力'}</dd></dl>
    {!preview && <p className="rd-muted">{skill.loaded ? '有加载回执' : '编译清单已包含，实际加载见任务回执'} · {skill.used ? '本轮有使用记录' : '尚无本轮使用证据'}</p>}
    {skill.contentHash && <p className="rd-mono rd-employee-hash">{skill.contentHash}</p>}{skill.content && <pre>{skill.content}</pre>}
  </details>)}<p className="rd-employee-note">预置技能由平台维护。安装、上传与自定义技能尚未开放；技能不会授予额外工具权限。</p></div>;
}

export function Configuration({ configuration }: { configuration?: ConfigurationView | null }) {
  if (!configuration) return <p className="rd-muted">尚无已编译的员工配置。完成就绪检查后回读。</p>;
  return <>
    <div className="rd-employee-section-title"><h2>员工配置</h2><span className="rd-tag">只读档案</span></div>
    <p className="rd-muted">{ROLE_NAMES[configuration.manifest.templateId] ?? configuration.manifest.templateId} · 模板 {configuration.manifest.templateVersion}</p>
    <RoleProfile docs={configuration.roleDocs} />
    <details className="rd-employee-revision"><summary>配置版本与校验</summary><dl className="rd-employee-kv"><dt>版本</dt><dd className="rd-mono">{configuration.manifest.revisionId}</dd><dt>内容校验</dt><dd className="rd-mono">{configuration.manifest.bundleHash}</dd><dt>编译时间</dt><dd>{configuration.manifest.compiledAt}</dd></dl></details>
  </>;
}

export function Hire({ onDone }: { onDone: (id: string) => void }) {
  const [step, setStep] = useState(1);
  const [name, setName] = useState('阿程');
  const [scopeText, setScope] = useState('');
  const [projectId, setProjectId] = useState('');
  const [environmentId, setEnvironmentId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [templates, setTemplates] = useState<TemplateView[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [loading, setLoading] = useState(true);
  const [unknownResult, setUnknownResult] = useState(false);
  const submitted = useRef<Record<string, unknown> | null>(null);
  const action = useAction();
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ts, ps, es] = await Promise.all([rd<{ templates: TemplateView[] }>('/api/templates'), rd<{ projects: Project[] }>('/api/projects'), rd<{ environments: Environment[] }>('/api/environments')]);
      setTemplates(ts.templates); setProjects(ps.projects); setEnvironments(es.environments);
      setTemplateId((current) => current || ts.templates.find((item) => item.id === 'backend-engineer')?.id || '');
      setProjectId((current) => current || ps.projects[0]?.id || ''); setEnvironmentId((current) => current || es.environments[0]?.id || '');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load().catch((err: unknown) => action.setError(errorText(err))); }, [load, action.setError]);
  const template = templates.find((item) => item.id === templateId);
  const project = projects.find((item) => item.id === projectId);
  const environment = environments.find((item) => item.id === environmentId);
  const create = () => action.run(async () => {
    if (!unknownResult || !submitted.current) submitted.current = { name: name.trim(), templateId, ...(template?.version ? { templateVersion: template.version } : {}), scopeText, projectId, environmentId };
    try {
      const data = await post<{ employee: Employee }>('/api/employees', submitted.current, true);
      onDone(data.employee.id);
    } catch (err) {
      setUnknownResult(!(err instanceof RdApiError) || err.status >= 500);
      throw err;
    }
  });
  return <div className="rd-hire">
    <header className="rd-employee-page-header"><div><h1>招聘员工</h1><p className="rd-muted">为项目选择一位数字同事，从岗位和工作范围开始。</p></div><button className="rd-btn-secondary" type="button" onClick={() => go('/studio/employees')}>取消</button></header>
    <ol className="rd-hire-steps" aria-label="招聘步骤">{['选择岗位模板', '完善信息', '确认创建'].map((label, index) => <li key={label} data-state={step === index + 1 ? 'current' : step > index + 1 ? 'done' : 'next'} aria-current={step === index + 1 ? 'step' : undefined}><span>{step > index + 1 ? <CheckIcon /> : index + 1}</span>{label}</li>)}</ol>
    {loading ? <div className="rd-card rd-employee-empty" role="status">正在读取岗位、项目与运行环境…</div> : <>
      {step === 1 && <div className="rd-hire-template-layout"><div className="rd-employee-stack" aria-label="岗位模板">
        {templates.filter((item) => item.id === 'backend-engineer').map((item) => <button key={item.id} className="rd-card rd-hire-template" data-selected={templateId === item.id} aria-pressed={templateId === item.id} type="button" onClick={() => setTemplateId(item.id)}>
          <span className="rd-employee-inline"><EmployeeAvatar name="后" /><span className="rd-employee-grow"><strong>{item.name}</strong><small>模板 {item.version ?? '版本待回读'} · 平台预置</small></span>{templateId === item.id && <span className="rd-tag" data-kind="accent">已选</span>}</span>
          <span className="rd-hire-template-description">{item.description ?? '理解任务、阅读代码、实现与验证，根据证据交付。'}</span>
        </button>)}
        {!template && <div className="rd-card rd-error">后端工程师模板尚未就绪，请刷新岗位资料。</div>}
        {[['前端工程师', '前', '页面缺陷与交互功能'], ['测试工程师', '测', '用例设计、回归验证与缺陷复现'], ['方案设计师', '策', '比较方案、设计接口与拆解任务']].map(([role, initial, description]) => <button key={role} className="rd-card rd-hire-template rd-hire-template-future" type="button" disabled><span className="rd-employee-inline"><EmployeeAvatar name={initial ?? ''} /><span className="rd-employee-grow"><strong>{role}</strong><small>后续开放</small></span><span className="rd-tag">暂不可用</span></span><span className="rd-hire-template-description">{description}</span></button>)}
        <p className="rd-employee-note">仅已接通的岗位可以创建。岗位专长变体将在后续版本提供。</p>
      </div><section className="rd-card rd-hire-profile"><div className="rd-employee-section-title"><h2>{template?.name ?? '岗位资料'}</h2><span className="rd-tag">模板 {template?.version ?? '—'}</span></div><RoleProfile docs={template?.roleDocs} /><div className="rd-employee-section-title"><h3>能力与所需资源</h3></div><dl className="rd-hire-resources"><div><dt>理解与实现计划</dt><dd>项目材料与模型通道</dd></div><div><dt>读取项目代码</dt><dd>绑定项目与受控环境</dd></div><div><dt>修改代码 / 运行测试</dt><dd>编码任务、对应权限与批准命令</dd></div><div><dt>推送分支 / 创建 MR</dt><dd>任务交付授权与代码平台连接</dd></div></dl><div className="rd-employee-section-title"><h3>预置方法（Skills）</h3></div><Skills skills={template?.skills} preview /><p className="rd-employee-note">岗位描述不等于工具授权。创建后会按实际项目、环境与连接逐项检查能力。</p></section></div>}
      {step === 2 && <section className="rd-card rd-hire-fields"><h2>完善员工信息</h2><fieldset disabled={action.pending} className="rd-form-group">
        <label className="rd-field">名称<input value={name} onChange={(event) => setName(event.target.value)} maxLength={40} required autoComplete="off" /></label><p className="rd-employee-hint">名称用于显示，员工身份由系统单独保存。</p>
        <label className="rd-field">职责细化<textarea maxLength={200} value={scopeText} onChange={(event) => setScope(event.target.value)} placeholder="选填，例如：负责接口缺陷修复与补充回归测试" rows={3} /></label><p className="rd-employee-hint">细化负责范围；职责文字不会扩大工具权限。</p>
        <label className="rd-field">绑定项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>{projects.length ? projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>) : <option value="">暂无可用项目</option>}</select></label><p className="rd-employee-hint">当前创建需要已配置的项目。仅处理临时材料的模式尚未开放。</p>
        <label className="rd-field">运行环境<select value={environmentId} onChange={(event) => setEnvironmentId(event.target.value)}>{environments.length ? environments.map((item) => <option key={item.id} value={item.id}>{item.name ?? item.id} · {item.status}</option>) : <option value="">暂无可用环境</option>}</select></label><p className="rd-employee-hint">模型与运行配置由平台维护。这里读取实际环境，不需要填写 API Key。</p>
        <div className="rd-employee-section-title"><h3>环境就绪回执</h3></div><Readiness checks={environment?.readiness} />
      </fieldset></section>}
      {step === 3 && <div className="rd-employee-panels"><section className="rd-card"><div className="rd-employee-inline"><EmployeeAvatar name={name} large /><div><h2>{name.trim()}</h2><p className="rd-muted">{template?.name} · 模板 {template?.version ?? '待回读'}</p></div></div><p className="rd-hire-duty">{scopeText.trim() || '按照岗位档案理解目标、形成计划，并根据证据交付。'}</p><dl className="rd-employee-kv"><dt>绑定项目</dt><dd>{project?.name ?? '未绑定'}</dd><dt>项目基线</dt><dd>{project?.baseBranch ?? '待回读'}</dd><dt>运行环境</dt><dd>{environment?.name ?? environment?.id ?? '未选择'}</dd><dt>环境版本</dt><dd>{environment?.version ?? '待回读'}</dd></dl></section>
        <section className="rd-card"><h2>创建后的能力检查</h2><p className="rd-muted">创建时会保存员工、编译岗位配置并检查工作资源，以下项目以服务端最终回执为准。</p><ul className="rd-hire-expectations"><li>岗位档案与预置技能是否完整</li><li>项目代码与执行环境是否可用</li><li>模型、测试命令与交付连接是否就绪</li></ul><Readiness checks={environment?.readiness} /><p className="rd-employee-note">点击“创建员工”才保存。结果未知时使用同一创建请求核对，不重复创建员工。</p></section></div>}
    </>}
    {action.pending && step === 3 && <section className="rd-card rd-hire-submitting" role="status"><span className="rd-employee-status-dot" /><div><strong>正在创建并检查…</strong><p>等待服务端返回员工记录。收到结果后会进入员工空间，显示实际就绪状态。</p></div></section>}
    {action.error && <div className="rd-hire-error" role="alert"><strong>{unknownResult ? '创建结果暂时未知' : '暂时未能完成'}</strong><p>{action.error}</p>{unknownResult && <p>已保留本次创建请求，请先核对原结果。员工信息暂时锁定，避免重复创建。</p>}{step === 1 && <button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void action.run(load)}>重新读取岗位与资源</button>}</div>}
    <footer className="rd-hire-footer">{step > 1 && <button className="rd-btn-secondary" type="button" disabled={action.pending || unknownResult} onClick={() => { setStep(step - 1); action.setError(null); }}>上一步</button>}<span className="rd-employee-grow" />
      {step === 1 && <button className="rd-btn" type="button" disabled={loading || !template} onClick={() => { action.setError(null); setStep(2); }}>就用这个模板</button>}
      {step === 2 && <button className="rd-btn" type="button" disabled={!name.trim() || !projectId || !environmentId || !template} onClick={() => { action.setError(null); setStep(3); }}>下一步：确认</button>}
      {step === 3 && <button className="rd-btn" type="button" disabled={action.pending || !name.trim() || !projectId || !environmentId || !template} onClick={() => void create()}>{action.pending ? '正在创建并检查…' : unknownResult ? '核对创建结果' : '创建员工'}</button>}
    </footer>
  </div>;
}

function CheckIcon() { return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="m3 8 3.3 3.3L13 4.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>; }

function CapabilityList({ employee }: { employee: Employee }) {
  const entries = Object.entries(employee.caps);
  return entries.length ? <ul className="rd-employee-capabilities">{entries.map(([key, value]) => <li key={key}><span>{CAP_NAMES[key] ?? key}</span><span className="rd-tag" data-kind={value === 'ready' ? 'ok' : 'wait'}>{value === 'ready' ? '就绪' : ({ blocked: '受阻', unsupported: '不支持', unchecked: '待检查' } as Record<string, string>)[value] ?? '未就绪'}</span></li>)}</ul> : <p className="rd-muted">尚无能力回执。</p>;
}

function EmployeeTasks({ tasks, loading, error, empty }: { tasks: TaskCard[]; loading: boolean; error: string | null; empty: string }) {
  if (loading) return <p className="rd-employee-empty" role="status">正在读取任务…</p>;
  if (error) return <p className="rd-error" role="alert">任务暂时不可用：{error}</p>;
  if (!tasks.length) return <p className="rd-employee-empty">{empty}</p>;
  return <div className="rd-employee-tasks">{tasks.map((task) => <button key={task.id} type="button" className="rd-employee-task" onClick={() => go(`/studio/tasks/${task.id}`)}>
    <span className="rd-employee-task-dot" data-state={task.state} /><span className="rd-employee-grow"><strong>{task.title}</strong><small>{task.publicNumber} · {task.projectName ?? task.projectId ?? '项目待回读'} · {task.kind === 'review' ? '只读评审' : '编码任务'}{taskTone(task) === 'active' && <> · <span className="rd-shimmer">{taskLabel(task)}</span></>}</small><TaskUpdatedAt value={task.updatedAt} /></span><span className="rd-tag" data-kind={taskTone(task)}>{taskLabel(task)}</span>
  </button>)}</div>;
}

export function EmployeeDetail({ id }: { id: string }) {
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [tab, setTab] = useState<EmployeeTab>(tabFromHash);
  const [editing, setEditing] = useState(false);
  const [tasks, setTasks] = useState<TaskCard[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [workFilter, setWorkFilter] = useState<WorkFilter>('全部');
  const [projects, setProjects] = useState<Project[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const action = useAction();
  const load = useCallback(async () => { const data = await rd<{ employee: Employee }>(`/api/employees/${encodeURIComponent(id)}`); setEmployee(data.employee); }, [id]);
  useEffect(() => { setEmployee(null); setEditing(false); void load().catch((err: unknown) => action.setError(errorText(err))); }, [load, action.setError]);
  useEffect(() => { const change = () => setTab(tabFromHash()); addEventListener('hashchange', change); return () => removeEventListener('hashchange', change); }, []);
  useEffect(() => { if (employee?.state !== 'creating') return; const timer = setInterval(() => void load().catch((err: unknown) => action.setError(errorText(err))), 1500); return () => clearInterval(timer); }, [employee?.state, load, action.setError]);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([rd<{ projects: Project[] }>('/api/projects', { signal: controller.signal }), rd<{ environments: Environment[] }>('/api/environments', { signal: controller.signal })]).then(([ps, es]) => { setProjects(ps.projects); setEnvironments(es.environments); setResourceError(null); }).catch((err: unknown) => { if (!controller.signal.aborted) setResourceError(errorText(err)); });
    return () => controller.abort();
  }, [id]);
  useEffect(() => {
    const controller = new AbortController(); let reading = false;
    setTasks([]); setTasksLoading(true);
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const results = await Promise.all(['inbox', 'active', 'recent'].map((view) => rd<{ tasks: TaskCard[] }>(`/api/tasks?view=${view}`, { signal: controller.signal })));
        if (controller.signal.aborted) return;
        setTasks([...new Map(results.flatMap((data) => data.tasks).filter((task) => task.employeeId === id).map((task) => [task.id, task])).values()]); setTasksError(null);
      } catch (err) { if (!controller.signal.aborted) { setTasks([]); setTasksError(errorText(err)); } }
      finally { reading = false; if (!controller.signal.aborted) setTasksLoading(false); }
    };
    void read(); const timer = setInterval(() => void read(), 4000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [id]);
  if (!employee) return <section className="rd-card"><p role={action.error ? 'alert' : 'status'}>{action.error ?? '正在读取员工空间…'}</p>{action.error && <button type="button" className="rd-btn-secondary" onClick={() => void action.run(load)}>重新读取</button>}</section>;
  const updateState = (state: string) => action.run(async () => { await post(`/api/employees/${id}/state`, { expectedVersion: employee.version, state }); await load(); });
  const selectTab = (next: EmployeeTab) => { setTab(next); go(`/studio/employees/${id}/${next}`); };
  const project = projects.find((item) => item.id === employee.projectId);
  const environment = environments.find((item) => item.id === employee.environmentId);
  const pendingTasks = tasks.filter((task) => ['waiting', 'review'].includes(task.state));
  const currentTasks = tasks.filter((task) => IN_PROGRESS.includes(task.state));
  const deliveries = tasks.filter((task) => task.deliveryVersion > 0 && ['done', 'partial'].includes(task.state));
  const visibleTasks = tasks.filter((task) => workFilter === '全部' || workFilter === '进行中' && IN_PROGRESS.includes(task.state) || workFilter === '等你处理' && task.state === 'waiting' || workFilter === '待验收' && task.state === 'review' || workFilter === '已完成' && ['done', 'partial'].includes(task.state) || workFilter === '失败' && task.state === 'failed');
  const taskListProps = { loading: tasksLoading, error: tasksError };
  const assign = () => go(`/studio?employee=${encodeURIComponent(employee.id)}${employee.projectId ? `&project=${encodeURIComponent(employee.projectId)}` : ''}`);
  return <div className="rd-employee-space">
    <header className="rd-employee-page-header"><div className="rd-employee-inline"><EmployeeAvatar name={employee.name} employeeId={employee.id} large /><div className="rd-employee-grow"><div className="rd-employee-identity"><h1>{employee.name}</h1><span className="rd-tag" data-kind={employee.state === 'ready' ? 'ok' : employee.state === 'disabled' ? 'bad' : employee.state === 'creating' ? 'active' : 'wait'}>{STATE_LABEL[employee.state] ?? employee.state}</span></div><p className="rd-muted">{ROLE_NAMES[employee.templateId] ?? employee.templateId} · {project?.name ?? (employee.projectId ? '项目信息待回读' : '尚未绑定项目')} · 模板 {employee.configuration?.manifest.templateVersion ?? '待回读'}</p></div></div><button className="rd-btn" type="button" disabled={employee.state !== 'ready'} onClick={assign}>交给他一个任务</button></header>
    <div className="rd-employee-tabs" role="tablist" aria-label="员工空间">{TABS.map((item, index) => <button key={item.id} role="tab" type="button" id={`employee-tab-${item.id}`} aria-controls={`employee-panel-${item.id}`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => selectTab(item.id)} onKeyDown={(event) => {
      const next = event.key === 'ArrowRight' ? (index + 1) % TABS.length : event.key === 'ArrowLeft' ? (index + TABS.length - 1) % TABS.length : event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : null;
      if (next === null) return; event.preventDefault(); const target = TABS[next]; if (target) { selectTab(target.id); document.getElementById(`employee-tab-${target.id}`)?.focus(); }
    }}>{item.label}</button>)}</div>
    {['creating', 'needs_setup'].includes(employee.state) && <section className="rd-card rd-employee-setup"><div className="rd-employee-section-title"><h2>{employee.state === 'creating' ? '正在准备上岗' : '上岗检查需要处理'}</h2><span className="rd-tag">原员工记录已保留</span></div><p>{employee.setup?.message ?? '等待实际就绪回执。'}</p>{employee.setup?.failedStep && <p className="rd-muted">受阻步骤：{employee.setup.failedStep}</p>}<Readiness checks={employee.readiness ?? employee.configuration?.readiness} /><div className="rd-row">{employee.state === 'needs_setup' && <button className="rd-btn" type="button" disabled={action.pending} onClick={() => void action.run(async () => { await post(`/api/employees/${id}/setup/retry`); await load(); })}>重试就绪检查</button>}<button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void action.run(load)}>刷新状态</button></div></section>}
    {action.pending && <p className="rd-muted" role="status">正在处理…</p>}{action.error && <div className="rd-hire-error" role="alert"><p>{action.error}</p><button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void action.run(load)}>回读当前状态</button></div>}
    <div role="tabpanel" id={`employee-panel-${tab}`} aria-labelledby={`employee-tab-${tab}`}>
      {tab === 'overview' && <div className="rd-employee-panels"><div className="rd-employee-stack">
        <section className="rd-card"><div className="rd-employee-section-title"><h2>需要我处理</h2>{!tasksLoading && !tasksError && <span className="rd-employee-section-count">{pendingTasks.length}</span>}</div><EmployeeTasks {...taskListProps} tasks={pendingTasks} empty="没有需要你处理的事" /></section>
        <section className="rd-card"><div className="rd-employee-section-title"><h2>当前工作</h2><button className="rd-employee-text-button" type="button" onClick={() => selectTab('work')}>查看全部</button></div><EmployeeTasks {...taskListProps} tasks={currentTasks} empty="没有进行中的任务" /></section>
        <section className="rd-card"><h2>最近交付</h2><EmployeeTasks {...taskListProps} tasks={deliveries} empty="还没有已验收交付。验收后的成果会出现在这里。" /></section>
      </div><div className="rd-employee-stack"><section className="rd-card"><h2>他是谁</h2><p className="rd-hire-duty">{employee.scopeText || '按照岗位档案理解目标、制定计划，并根据证据说明结果。'}</p><dl className="rd-employee-kv"><dt>岗位</dt><dd>{ROLE_NAMES[employee.templateId] ?? employee.templateId}</dd><dt>绑定项目</dt><dd>{project?.name ?? employee.projectId ?? '未绑定'}</dd><dt>交付标准</dt><dd>方案列依据与假设；代码附基线、候选版本与测试证据；测试区分通过、失败和未执行。</dd></dl></section>
        <section className="rd-card"><div className="rd-employee-section-title"><h2>现在能做什么</h2><button className="rd-employee-text-button" type="button" onClick={() => selectTab('capabilities')}>查看详情</button></div><CapabilityList employee={employee} /></section>
        <section className="rd-card"><h2>工作边界</h2><div className="rd-employee-boundary"><span className="rd-tag" data-kind="ok">按授权执行</span><span>在任务范围内读取材料；修改代码与测试取决于任务类型及实际能力。</span></div><div className="rd-employee-boundary"><span className="rd-tag" data-kind="wait">需确认</span><span>计划确认后执行；推送分支与创建 MR 按任务选择的交付方式处理。</span></div><div className="rd-employee-boundary"><span className="rd-tag">不可做</span><span>合并、审核通过、修改分支保护或访问生产。</span></div></section>
      </div></div>}
      {tab === 'work' && <section className="rd-card"><div className="rd-employee-work-header"><div className="rd-employee-filters" aria-label="工作状态筛选">{WORK_FILTERS.map((filter) => <button type="button" key={filter} aria-pressed={workFilter === filter} onClick={() => setWorkFilter(filter)}>{filter}</button>)}</div><span className="rd-muted">与工作台使用同一套任务数据</span></div><EmployeeTasks {...taskListProps} tasks={visibleTasks} empty={tasks.length ? '这个状态下暂无任务' : '还没有任务。准备好后，交给他第一个任务。'} /></section>}
      {tab === 'capabilities' && <div className="rd-employee-panels"><section className="rd-card"><h2>工作能力 · 当前可用</h2><CapabilityList employee={employee} /><div className="rd-employee-section-title rd-employee-spaced"><h3>上岗检查</h3><button className="rd-employee-text-button" type="button" disabled={action.pending} onClick={() => void action.run(load)}>刷新状态</button></div><Readiness checks={employee.readiness ?? employee.configuration?.readiness} /><p className="rd-employee-note">配置就绪不代表每一次执行都已成功。实际加载、测试与交付结果以任务回执为准。</p></section>
        <div className="rd-employee-stack"><section className="rd-card"><h2>项目与运行环境</h2><dl className="rd-employee-kv"><dt>绑定项目</dt><dd>{project?.name ?? employee.projectId ?? '未绑定'}</dd><dt>项目版本</dt><dd>{project?.version ?? '待回读'}</dd><dt>项目基线</dt><dd>{project?.baseBranch ?? '待回读'}</dd><dt>运行环境</dt><dd>{environment?.name ?? employee.environmentId ?? '待回读'}</dd><dt>环境版本</dt><dd>{environment?.version ?? '待回读'}</dd><dt>环境状态</dt><dd>{environment?.status ?? '待回读'}</dd></dl>{resourceError && <p className="rd-error">资源信息回读失败：{resourceError}</p>}<div className="rd-row"><button className="rd-btn-secondary" type="button" disabled={!employee.projectId} onClick={() => go('/studio/projects?project=' + encodeURIComponent(employee.projectId ?? ''))}>项目配置</button><button className="rd-btn-secondary" type="button" onClick={() => go('/studio/settings')}>运行环境设置</button></div><p className="rd-employee-note">项目与环境更新只影响后续任务；已创建任务保留原有版本。</p></section>
          <section className="rd-card"><h2>预置方法（Skills）</h2><Skills skills={employee.configuration?.skills} /></section><section className="rd-card"><h2>后续连接</h2><div className="rd-employee-boundary"><span className="rd-employee-grow">知识库</span><span className="rd-tag">未接入</span></div><div className="rd-employee-boundary"><span className="rd-employee-grow">WPS 派活与通知</span><span className="rd-tag">未接入</span></div><p className="rd-employee-note">连接由平台管理，此处不收集密钥。</p></section>
        </div></div>}
      {tab === 'knowledge' && <section className="rd-card rd-employee-knowledge"><svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true"><path d="M20 11c-4-3-10-3-14-1v22c5-2 10-2 14 1 4-3 9-3 14-1V10c-4-2-10-2-14 1Zm0 0v22M11 16h4m-4 5h4m10-5h4m-4 5h4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg><h2>知识与成长尚未接入</h2><p>当前没有经验库、学习统计或成长时间线。任务中的补充与返工意见保留在原任务，不会自动成为跨任务经验。</p><button className="rd-btn-secondary" type="button" onClick={() => selectTab('work')}>查看实际任务</button></section>}
      {tab === 'settings' && <div className="rd-employee-panels"><section className="rd-card"><Configuration configuration={employee.configuration} /><div className="rd-employee-editor-section"><button className="rd-btn-secondary" type="button" disabled={employee.state === 'creating' || action.pending} onClick={() => setEditing(!editing)}>{editing ? '收起配置修改' : '修改名称与职责'}</button>{editing && <EmployeeEditor employee={employee} onRefresh={load} onSaved={async () => { await load(); setEditing(false); }} />}</div></section>
        <div className="rd-employee-stack"><section className="rd-card"><h2>管理</h2><dl className="rd-employee-kv"><dt>员工 ID</dt><dd className="rd-mono">{employee.id}</dd><dt>记录版本</dt><dd>{employee.version}</dd><dt>活跃任务</dt><dd>{employee.activeTaskCount}</dd><dt>配置版本</dt><dd className="rd-mono">{employee.configuration?.manifest.revisionId ?? '尚未生成'}</dd></dl></section>
          <section className="rd-card"><h2>生命周期</h2><div className="rd-employee-lifecycle"><div><strong>{employee.state === 'paused' ? '恢复接活' : '暂停接活'}</strong><p>暂停后不接新任务，仍在执行的任务会进入暂停。恢复员工后，在任务中核对并继续工作。</p></div>{employee.state === 'ready' && <button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void updateState('paused')}>暂停接活</button>}{employee.state === 'paused' && <button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void updateState('ready')}>恢复接活</button>}</div><div className="rd-employee-lifecycle"><div><strong>停用</strong><p>停止接收新任务与执行，保留员工档案和任务记录。</p></div><button className="rd-btn-danger" type="button" disabled={action.pending || !['ready', 'paused'].includes(employee.state)} onClick={() => void updateState('disabled')}>{employee.state === 'disabled' ? '已停用' : '停用'}</button></div><p className="rd-employee-note">当前提供停用，不提供删除。</p><button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void action.run(load)}>刷新状态</button></section>
        </div></div>}
    </div>
  </div>;
}

function EmployeeEditor({ employee, onRefresh, onSaved }: { employee: Employee; onRefresh: () => Promise<void>; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(employee.name);
  const [scopeText, setScope] = useState(employee.scopeText);
  const [expectedVersion, setExpectedVersion] = useState(employee.version);
  const action = useAction();
  const versionChanged = employee.version !== expectedVersion;
  return <fieldset className="rd-form-group rd-employee-editor" disabled={action.pending}>
    <p className="rd-muted">保存后编译新版本，既有任务继续使用原配置。岗位档案和预置技能保持只读。</p>
    <label className="rd-field">员工名称<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
    <label className="rd-field">员工职责<textarea rows={4} maxLength={200} value={scopeText} onChange={(event) => setScope(event.target.value)} /></label>
    {versionChanged && <div className="rd-hire-error"><p>员工已从版本 {expectedVersion} 更新至 {employee.version}。你的输入已保留，请核对当前名称“{employee.name}”与职责后再保存。</p><p className="rd-muted">当前职责：{employee.scopeText || '未细化'}</p><button className="rd-btn-secondary" type="button" onClick={() => setExpectedVersion(employee.version)}>已核对，采用当前版本</button></div>}
    <button className="rd-btn" type="button" disabled={!name.trim() || versionChanged} onClick={() => void action.run(async () => { await post(`/api/employees/${employee.id}/config`, { expectedVersion, name: name.trim(), scopeText, ...(employee.configuration ? { templateVersion: employee.configuration.manifest.templateVersion } : {}) }); await onSaved(); })}>{action.pending ? '保存中…' : '保存为新配置'}</button>
    {action.error && <div className="rd-hire-error" role="alert"><p>{action.error}</p><button className="rd-btn-secondary" type="button" onClick={() => void action.run(onRefresh)}>回读当前版本，保留输入</button></div>}
  </fieldset>;
}
