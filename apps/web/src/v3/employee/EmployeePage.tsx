import { EmployeeAvailability, EmployeeProjects } from './ProjectAssignments';
import { hasReadyProject, projectStatus } from './assignments';
import { shellMode } from '../shell/route';
import { EmployeeModelSettings } from './EmployeeModelSettings';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { capabilityLabel, changeRequestTerm, copy, withTerm, employeeStateLabel, loginStateLabel, memoryScopeLabel, runtimeText, v3Link } from '../copy';
import { MetricsDetails, MetricsSummary, useMetrics } from '../MetricsPanel';
import { oidcMode, rdIdentity } from '../../rd-transport';
import { DutyTable } from '../duty/DutyTable';
import { GrowthPanel } from './GrowthPanel';
import { LearningPanel } from './LearningPanel';
import type { Overview, Project, SessionCard, V3Employee } from '../types';
import type { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { employeeTone, userStateLabelOf } from '../status';
import { ActionButton, Avatar, Button, Chip, DefinitionList, Dot, Dialog, InlineError, ListShell, Section, Switch, Tabs, useAction } from '../ui';

type Tab = 'overview' | 'work' | 'growth' | 'duties' | 'connections';

const skills = ['code', 'review', 'observe', 'release', 'research'] as const;

function commonCodeHost(projects: readonly Project[], expectedCount: number) {
  const kind = projects[0]?.codeHostKind;
  return projects.length === expectedCount && projects.every((project) => project.codeHostKind === kind) ? kind : undefined;
}

function connectionState(value: unknown): string {
  return typeof value === 'string' && Object.hasOwn(loginStateLabel, value) ? loginStateLabel[value as keyof typeof loginStateLabel] : '状态未知';
}

function CapabilitySwitch({ checked, label, update }: { checked: boolean; label: string; update: (on: boolean) => Promise<void> }) {
  const action = useAction('更新失败');
  const toggle = () => { void action.run(() => update(!checked)); };
  return <>
    <Switch checked={checked} label={label} onChange={toggle} />
    <InlineError message={action.error} onRetry={action.busy ? undefined : toggle} onDismiss={action.clear} />
  </>;
}

export function EmployeePage({ id, overview, onChanged, notify }: {
  id: string; overview: Overview | null; onChanged: () => void; notify: (message: string) => void;
}) {
  const [detail, setEmployee] = useState<V3Employee | null>(null);
  const currentEmployee = overview?.employees?.find(person => person.id === id);
  const employee = currentEmployee && detail && currentEmployee.version >= detail.version ? currentEmployee : detail;
  const [state, setState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [connections, setConnections] = useState<Awaited<ReturnType<typeof api.connections>> | 'failed' | null>(null);
  const [revision, setRevision] = useState(0);
  const metrics = useMetrics(employee?.id ?? null, revision);
  const [growthEnabled, setGrowthEnabled] = useState<boolean>();
  const [stateControl, setStateControl] = useState<{ enabled: boolean; admin: boolean }>({ enabled: !oidcMode, admin: !oidcMode });
  useEffect(() => {
    let cancelled = false;
    void rdIdentity().then((identity) => {
      if (cancelled) return;
      setGrowthEnabled(identity?.features?.growth === true);
      if (oidcMode) setStateControl({ enabled: identity?.features?.employeeState === true, admin: identity?.platformAdmin === true });
    }).catch(() => { if (!cancelled) setGrowthEnabled(false); });
    return () => { cancelled = true; };
  }, []);
  const refresh = useCallback(() => { setRevision((value) => value + 1); onChanged(); }, [onChanged]);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    api.employee(id).then((value) => {
      if (cancelled) return;
      setEmployee(value.employee); setState('ready'); setError(null);
    }).catch((readError) => {
      if (cancelled) return;
      setEmployee(null); setState('failed'); setError(readError instanceof Error ? readError.message : '请求失败');
    });
    return () => { cancelled = true; };
  }, [id, revision]);

  useEffect(() => {
    if (tab !== 'connections' || overview?.preview) return;
    let cancelled = false;
    setConnections(null);
    api.connections(id).then((value) => { if (!cancelled) setConnections(value); }).catch(() => { if (!cancelled) setConnections('failed'); });
    return () => { cancelled = true; };
  }, [id, tab, revision, overview?.preview]);

  if (state === 'failed') return <div className="v3-page"><div className="v3-error" role="alert">读取失败：{error} <Button kind="ghost" onClick={refresh}>重试</Button></div></div>;
  if (!employee) return <div className="v3-page"><div className="v3-skeleton" aria-busy="true"><span /><span /><span /></div></div>;

  const responsibility = employee.responsibility || employee.scopeText;
  const projectIds = employee.projectIds ?? (employee.projectId ? [employee.projectId] : []);
  const employeeProjects = (overview?.projects ?? []).filter((project) => projectIds.includes(project.id) && projectStatus(employee, project.id)?.status !== 'suspended');
  const codeHostKind = commonCodeHost(employeeProjects, projectIds.length);
  const term = changeRequestTerm(codeHostKind);
  const current = overview?.active?.find((item) => item.employee.id === employee.id);
  const canChangeState = !overview?.preview && stateControl.enabled && (employee.canManage ?? (stateControl.admin
    || (projectIds.length > 0 && projectIds.every((projectId) => overview?.manageableProjectIds?.includes(projectId) ?? !oidcMode))));
  const toggleSkill = async (skill: string, on: boolean) => {
    const next = on ? [...(employee.skills ?? []), skill] : (employee.skills ?? []).filter((item) => item !== skill);
    if (next.length === 0) { notify('至少保留一项能力'); return; }
    await api.updateEmployeeSkills(employee.id, { expectedVersion: employee.version, skills: next });
    notify('能力范围已更新：新工作项立即生效，在途工作项在下一个检查点收紧');
    refresh();
  };

  return (
    <div className="v3-page">
      <header className="v3-employee-header">
        <div className="v3-employee-head">
          <Avatar name={employee.name} color={employee.color} id={employee.id} size="lg" />
          <div className="v3-grow">
            <h1>{employee.name}</h1>
            <div className="v3-subline">{employee.positionName ?? employee.templateId} · {employee.skillLabel || '未设定'} · <span className="v3-status"><Dot tone={employeeTone(employee.state)} />{employeeStateLabel[employee.state] ?? '状态未知'}</span>{responsibility && ' · ' + responsibility}</div>
          </div>
          <div className="v3-work-actions">
            {canChangeState && <EmployeeAvailability key={employee.state} employee={employee} refresh={refresh} />}
            {!overview?.preview && employee.canChat !== false && shellMode() !== 'off' &&
              <a className="v3-btn v3-btn-default v3-link-btn" href={v3Link('/dm/' + encodeURIComponent(employee.id) + '?shell=3')}>私聊</a>}
            {!overview?.preview && hasReadyProject(employee) && <Button kind="primary" onClick={() => { location.hash = v3Link('/desk'); }}>交给他一件事</Button>}
          </div>
        </div>
        <p className="v3-employee-current">正在做 {current
          ? <a href={v3Link(`/w/${encodeURIComponent(current.publicNumber)}`)}>{current.publicNumber} {current.title} · {userStateLabelOf(current.state, current.waitReason)}</a>
          : overview?.active ? '没有正在执行的工作项' : '工作项状态待确认'}</p>
        <MetricsSummary metrics={metrics} />
      </header>
      <Tabs<Tab> tabs={[
        { id: 'overview', label: '概览' }, { id: 'work', label: '工作' }, { id: 'growth', label: '成长' },
        ...(overview?.preview ? [] : [{ id: 'duties' as const, label: '值守' }, { id: 'connections' as const, label: '连接与权限' }]),
      ]} value={tab} onChange={setTab} testIdPrefix="employee-tab" />
      {tab === 'overview' && (
        <div className="v3-stack">
          <Section title="职责"><p>{responsibility || '—'}</p><p className="v3-tiny">职责只说明分工，不授予权限；实际能做的事以能力范围和各系统账号的权限为准。</p></Section>
          {overview && <Section title="负责项目"><EmployeeProjects employee={employee} overview={overview} refresh={refresh} /></Section>}
          <Section title="能力范围">
            {skills.filter(skill => skill !== 'research' || employee.skills?.includes(skill)).map((skill) => (
              <div key={skill} className="v3-row">
                <span className="v3-grow v3-capability"><span className="v3-capability-name">{capabilityLabel(skill, codeHostKind)}</span><span className="v3-tiny">{skill === 'code' ? withTerm(`可写代码并创建任务分支、提交 ${term}`) : skill === 'review' ? withTerm(`只读检出 ${term} 头提交并发表评审意见`) : skill === 'observe' ? '查看已登记的监控与日志系统' : skill === 'research' ? '仅在对话中提供受控调研' : '触发非生产环境清单内的流水线'}</span></span>
                {overview?.preview || !(employee.canManage ?? !oidcMode) ? <Chip tone={employee.skills?.includes(skill) ? 'ok' : 'muted'}>{employee.skills?.includes(skill) ? '已授权' : '未授权'}</Chip>
                  : <CapabilitySwitch key={String((employee.skills ?? []).includes(skill))} checked={(employee.skills ?? []).includes(skill)} update={(on) => toggleSkill(skill, on)} label={capabilityLabel(skill, codeHostKind)} />}
              </div>
            ))}
          </Section>
          <Section title="工位"><DefinitionList items={[{ label: '状态', value: employeeStateLabel[employee.state] ?? '状态未知' }, { label: '运行', value: runtimeText(overview?.runtime?.id) }]} /></Section>
          <MetricsDetails employeeId={employee.id} metrics={metrics} />
        </div>
      )}
      {tab === 'connections' && !overview?.preview && (
        <Section title="连接与权限">
          <EmployeeModelSettings key={employee.id} id={employee.id} onSave={() => refresh()} />
          {connections === null || connections === 'failed' ? <ListShell state={connections === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell> : (
            <>
              <table className="v3-table"><thead><tr><th>系统</th><th>账号</th><th>读</th><th>写</th><th>状态</th></tr></thead>
                <tbody>{connections.systems.length === 0 ? <tr><td colSpan={5} className="v3-muted">还没有登记任何系统。</td></tr> : connections.systems.map((system, index) => (
                  <tr key={index}><td>{String(system.name ?? system.kind ?? '—')}</td><td className="v3-mono">{String(system.accountLabel ?? '—')}</td><td>只读</td><td>不可写</td><td>{connectionState(system.state)}</td></tr>
                ))}</tbody>
              </table>
              <p className="v3-tiny">凭证只能由管理员通过服务端配置提供；界面和接口都不接收凭证。</p>
              <Section title="不能做的事"><ul className="v3-rows">{copy.cannot.map((item) => <li key={item} className="v3-row">{item}</li>)}</ul></Section>
            </>
          )}
        </Section>
      )}
      {tab === 'growth' && (growthEnabled === undefined ? <ListShell state="loading">{null}</ListShell> : growthEnabled
        ? <>{!overview?.preview && <LearningPanel employee={employee} projects={employeeProjects}
          link={source => v3Link('/w/' + encodeURIComponent(source.taskPublicNumber))} />}
          <GrowthPanel employeeId={employee.id} projects={employeeProjects} notify={notify} /></>
        : oidcMode ? <p className="v3-empty">当前环境尚未开通员工成长记录。</p> : <MemoryTab employeeId={employee.id} notify={notify} />)}
      {tab === 'work' && <HistoryTab employeeId={employee.id} />}
      {tab === 'duties' && !overview?.preview && <DutyTable employeeId={employee.id} />}
    </div>
  );
}

function MemoryTab({ employeeId, notify }: { employeeId: string; notify: (message: string) => void }) {
  const [items, setItems] = useState<MemoryRecord[] | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reloading, setReloading] = useState(false);
  const refresh = () => {
    setItems((current) => current === 'failed' ? null : current);
    setReloading(true);
    setRevision((value) => value + 1);
  };

  useEffect(() => {
    let cancelled = false;
    api.employeeMemories(employeeId)
      .then(({ memories }) => {
        if (!cancelled) setItems(memories.filter((memory) => memory.state === 'proposed' || memory.state === 'active'));
      })
      .catch(() => { if (!cancelled) setItems('failed'); })
      .finally(() => { if (!cancelled) setReloading(false); });
    return () => { cancelled = true; };
  }, [employeeId, revision]);

  const decide = async (memory: MemoryRecord, action: 'confirm' | 'forget') => {
    if (busy || memory.version === undefined) return;
    setBusy(true);
    try {
      if (action === 'confirm') await api.confirmMemory(memory.id, memory.version);
      else await api.forgetMemory(memory.id, memory.version);
      notify(action === 'confirm' ? '记忆已生效' : memory.state === 'proposed' ? '已不采用' : '已遗忘');
    } finally {
      setBusy(false);
      refresh();
    }
  };
  if (items === null || items === 'failed') return <ListShell state={items === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell>;
  if (items.length === 0) return <div className="v3-empty">{copy.empty.memory}</div>;
  return <ul className="v3-rows">{items.map((memory) => (
    <li key={memory.id} className="v3-row v3-memory-row" data-testid={`employee-memory-${memory.id}`}>
      <span className="v3-grow">{memory.text}</span>
      <div className="v3-work-actions">
        <Chip tone={memory.state === 'active' ? 'ok' : 'muted'}>{memory.state === 'active' ? '已生效' : '待确认'}</Chip>
        <span className="v3-tiny">{memoryScopeLabel[memory.scope] ?? '范围未知'}</span>
        {memory.state === 'proposed' && <ActionButton kind="primary" disabled={busy || reloading || memory.version === undefined} action={() => decide(memory, 'confirm')}>确认生效</ActionButton>}
        <ActionButton kind="ghost" disabled={busy || reloading || memory.version === undefined} action={() => decide(memory, 'forget')}>{memory.state === 'proposed' ? '不采用' : '遗忘'}</ActionButton>
      </div>
    </li>
  ))}</ul>;
}

function HistoryTab({ employeeId }: { employeeId: string }) {
  const [items, setItems] = useState<SessionCard[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let cancelled = false;
    api.employeeHistory(employeeId).then(({ tasks, nextBefore }) => {
      if (!cancelled) { setItems(tasks); setNext(nextBefore ?? null); }
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [employeeId, revision]);

  const loadMore = async () => {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    setError(false);
    try {
      const { tasks, nextBefore } = await api.employeeHistory(employeeId, next);
      setItems((previous) => {
        const existing = new Set(previous?.map((item) => item.id));
        return [...(previous ?? []), ...tasks.filter((item) => !existing.has(item.id))];
      });
      setNext(nextBefore ?? null);
    } catch {
      setError(true);
    } finally {
      setLoadingMore(false);
    }
  };
  if (items === null) return <ListShell state={error ? 'failed' : 'loading'} onRetry={() => {
    setError(false); setRevision((value) => value + 1);
  }}>{null}</ListShell>;
  if (items.length === 0) return <div className="v3-empty">{copy.empty.history}</div>;
  return (
    <>
      <ul className="v3-rows" data-testid="employee-history">{items.map((item) => (
        <li key={item.id} className="v3-row">
          <a className="v3-grow v3-ellipsis" href={v3Link(`/w/${encodeURIComponent(item.publicNumber)}`)}>{item.title}</a>
          <span className="v3-mono">{item.publicNumber}</span>
        </li>
      ))}</ul>
      {error && <p className="v3-error" role="alert">下一页读取失败。</p>}
      {next && <Button disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? '正在读取…' : error ? '重试下一页' : '加载更多'}</Button>}
    </>
  );
}

/** 新建员工弹窗：只有名字、职责、能力范围、项目四项。 */
export function NewEmployeeDialog({ open, projects, initialProjectId, onClose, onCreated, notify }: {
  open: boolean; projects: Project[]; initialProjectId?: string | undefined; onClose: () => void; onCreated: () => void; notify: (message: string) => void;
}) {
  const [name, setName] = useState('');
  const [responsibility, setResponsibility] = useState('');
  const [selected, setSelected] = useState<string[]>(['code', 'review']);
  const [projectIds, setProjectIds] = useState<string[]>(initialProjectId ? [initialProjectId] : []);
  const [templates, setTemplates] = useState<Awaited<ReturnType<typeof api.employeeTemplates>>['templates']>();
  const [templateId, setTemplateId] = useState('');
  const [templatesError, setTemplatesError] = useState(false);
  const template = templates?.find((item) => item.id === templateId);
  const selectedProjects = projects.filter(project => projectIds.includes(project.id)).map(project => project.id);
  const codeHostKind = commonCodeHost(projects.filter(project => selectedProjects.includes(project.id)), selectedProjects.length);
  const availableSkills = template ? skills.filter((skill) => template.skills.includes(skill)) : skills.filter(skill => skill !== 'research');
  const unavailableTemplate = templatesError || !template;
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setTemplatesError(false);
    void rdIdentity().then(async (identity) => {
      if ((oidcMode && !identity?.features?.employeeRoles) || cancelled) return;
      setTemplates([]);
      const { templates: entries } = await api.employeeTemplates();
      if (cancelled) return;
      setTemplates(entries);
      const preferred = entries.find((item) => item.id === 'fullstack-engineer') ?? entries[0];
      setTemplateId(preferred?.id ?? '');
      setSelected(preferred?.skills.filter(skill => skill === 'code' || skill === 'review') ?? []);
    }).catch(() => { if (!cancelled) setTemplatesError(true); });
    return () => { cancelled = true; };
  }, [open]);

  const submit = async () => {
    if (!name.trim() || selected.length === 0 || unavailableTemplate) return;
    const { employee } = await api.createEmployee({ name: name.trim(), responsibility, skills: selected, projectIds: selectedProjects, ...(template ? { templateId: template.id, templateVersion: template.revision } : {}) });
    notify('已创建员工');
    setName(''); setResponsibility('');
    onCreated();
    onClose();
    location.hash = !selectedProjects.length && employee.canChat !== false && shellMode() !== 'off'
      ? v3Link('/dm/' + encodeURIComponent(employee.id) + '?shell=3') : v3Link('/e/' + encodeURIComponent(employee.id));
  };

  return (
    <Dialog open={open} title="新建员工" onClose={onClose} testId="new-employee-dialog">
      <div className="v3-form">
        <label>名字<input value={name} maxLength={40} placeholder="例如：阿程" onChange={(event) => setName(event.target.value)} /></label>
        <label>职责<textarea value={responsibility} maxLength={200} rows={2} placeholder="一两句话说明分工，例如：负责结算服务的实现与评审" onChange={(event) => setResponsibility(event.target.value)} /></label>
        {templates !== undefined && <label>岗位<select value={templateId} onChange={(event) => {
          const selectedTemplate = templates.find((item) => item.id === event.target.value);
          setTemplateId(event.target.value);
          setSelected(selectedTemplate?.skills ?? []);
        }}><option value="">选择岗位</option>{templates.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.revision}</option>)}</select></label>}
        {templatesError && <p role="alert">岗位目录暂不可用。</p>}
        <div className="v3-form-label">能力范围</div>
        {availableSkills.map((skill) => (
          <label key={skill} className="v3-check"><input type="checkbox" checked={selected.includes(skill)} onChange={(event) => setSelected(event.target.checked ? [...selected, skill] : selected.filter((item) => item !== skill))} />{capabilityLabel(skill, codeHostKind)}</label>
        ))}
        <div className="v3-form-label">负责项目（选填）</div>
        {projects.map((project) => (
          <label key={project.id} className="v3-check"><input type="checkbox" checked={selectedProjects.includes(project.id)} disabled={!selectedProjects.includes(project.id) && selectedProjects.length >= 10} onChange={(event) => setProjectIds(event.target.checked ? [...selectedProjects, project.id] : selectedProjects.filter((item) => item !== project.id))} />{project.name}</label>
        ))}
        <p className="v3-tiny">{selectedProjects.length ? '最多选 10 个。所选项目的成员可以看到这名员工。' : '暂不分配项目，仅你可见。创建后可私聊，之后在员工档案中分配项目。'}</p>
        <p className="v3-tiny">职责文字只说明分工，不授予权限；生产发布和合并不在可选项内。创建任一步失败可在原记录上重试。</p>
        <div className="v3-dialog-actions"><Button onClick={onClose}>取消</Button><ActionButton kind="primary" action={submit} fallback="创建失败" disabled={unavailableTemplate || !name.trim() || selected.length === 0}>创建</ActionButton></div>
      </div>
    </Dialog>
  );
}
