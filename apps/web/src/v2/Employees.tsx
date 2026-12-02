import { useEffect, useState } from 'react';
import { post, rd } from '../studio/api';
import { Avatar, Empty, errorText, Failure, SessionRow, short } from './common';
import { routeLink } from './router';
import type { EmployeeView, Overview, SessionCard } from './types';
import { EmployeeMemories } from './KnowledgePage';

function sessionsFor(data: Overview, id: string): SessionCard[] {
  return [...(data.inbox ?? []), ...(data.active ?? []), ...(data.recent ?? [])]
    .filter((item, index, all) => item.employee.id === id && all.findIndex((other) => other.id === item.id) === index);
}

export function EmployeesPage({ data, changed }: { data: Overview; changed: () => void }) {
  const [modal, setModal] = useState(false);
  const [name, setName] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [color, setColor] = useState('#7185b8');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!modal) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setModal(false); };
    window.addEventListener('keydown', close); return () => window.removeEventListener('keydown', close);
  }, [modal]);
  const create = async () => {
    if (!name.trim() || !projectIds.length || busy) return;
    const selected = templateId || data.templates?.[0]?.id;
    if (!selected) { setError('工程师配置不可用'); return; }
    setBusy(true); setError('');
    try {
      const result = await post<{ employee: EmployeeView }>('/api/employees', { name: name.trim(), templateId: selected, projectIds, color }, true);
      setModal(false); changed(); location.hash = routeLink(`/e/${encodeURIComponent(result.employee.id)}`);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="v2-wrap"><div className="v2-page-heading"><div><h1>员工</h1><p className="v2-muted">工程师配置、绑定项目和当前工作。</p></div><button className="v2-btn primary" onClick={() => setModal(true)}>＋ 新建员工</button></div>
    {data.employees === null ? <Failure error="员工列表不可用" retry={changed} /> : data.employees.length ? data.employees.map((item) => {
      const sessions = sessionsFor(data, item.id);
      return <a className="v2-list-row" href={routeLink(`/e/${encodeURIComponent(item.id)}`)} key={item.id}>
        <Avatar name={item.name} id={item.id} color={item.color} /><span className="v2-grow"><strong>{item.name}</strong><span className="v2-subline">{data.templates?.find((template) => template.id === item.templateId)?.name ?? item.templateId} · {(item.projectIds ?? []).map((id) => data.projects?.find((project) => project.id === id)?.name ?? id).join('、') || '未绑定项目'}</span></span>
        <span className="v2-muted">{item.activeTaskCount} 在做 · {sessions.filter((session) => session.state === 'done').length} 已完成</span><span className="v2-tiny">{item.state === 'ready' ? '可接活' : item.state === 'paused' ? '暂停接活' : item.state === 'disabled' ? '已停用' : '未就绪'}</span>
      </a>;
    }) : <Empty title="还没有员工">新建员工后即可指派会话。</Empty>}
    {modal && <div className="v2-modal-backdrop" onClick={() => setModal(false)}><div className="v2-modal" role="dialog" aria-modal="true" aria-label="新建员工" onClick={(event) => event.stopPropagation()}>
      <div className="v2-row"><h2 className="v2-grow">新建员工</h2><button className="v2-icon" aria-label="关闭" onClick={() => setModal(false)}>×</button></div>
      <p className="v2-muted">一步创建工程师，并绑定可工作的项目。</p>
      <label className="v2-field">姓名<input aria-label="姓名" value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
      <label className="v2-field">工程师配置<select aria-label="工程师配置" value={templateId || data.templates?.[0]?.id || ''} onChange={(event) => setTemplateId(event.target.value)}>{data.templates?.map((template) => <option value={template.id} key={template.id}>{template.name}</option>)}</select></label>
      <fieldset className="v2-field"><legend>绑定项目</legend>{data.projects?.map((project) => <label className="v2-checkbox" key={project.id}><input type="checkbox" checked={projectIds.includes(project.id)} onChange={(event) => setProjectIds(event.target.checked ? [...projectIds, project.id] : projectIds.filter((id) => id !== project.id))} />{project.name}</label>)}</fieldset>
      <label className="v2-field">头像颜色<input aria-label="头像颜色" type="color" value={color} onChange={(event) => setColor(event.target.value)} /></label>
      {error && <div className="v2-error" role="alert">{error}</div>}
      <div className="v2-actions"><button className="v2-btn" onClick={() => setModal(false)}>取消</button><button className="v2-btn primary" disabled={busy || !name.trim() || !projectIds.length || !data.templates?.length} onClick={() => void create()}>创建员工</button></div>
    </div></div>}
  </div>;
}

export function EmployeePage({ id, data, changed }: { id: string; data: Overview; changed: () => void }) {
  const [employee, setEmployee] = useState<EmployeeView | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'work' | 'history' | 'memory' | 'config'>('work');
  const [busy, setBusy] = useState(false);
  const load = async (signal?: AbortSignal) => {
    try { const result = await rd<{ employee: EmployeeView }>(`/api/employees/${encodeURIComponent(id)}`, { signal }); if (!signal?.aborted) { setEmployee(result.employee); setError(''); } }
    catch (err) { if (!signal?.aborted) { setEmployee(null); setError(errorText(err)); } }
  };
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [id]);
  if (error && !employee) return <div className="v2-wrap"><Failure error={error} retry={() => void load()} /></div>;
  if (!employee) return <div className="v2-wrap v2-muted">正在读取员工…</div>;
  const sessions = sessionsFor(data, id);
  const active = sessions.filter((item) => !['done', 'partial', 'cancelled', 'failed'].includes(item.state));
  const history = sessions.filter((item) => ['done', 'partial', 'cancelled', 'failed'].includes(item.state));
  const setState = async (state: 'ready' | 'paused' | 'disabled') => {
    if (state === 'disabled' && !window.confirm(`确定停用 ${employee.name}？在运行的会话将暂停。`)) return;
    setBusy(true); setError('');
    try { await post(`/api/employees/${encodeURIComponent(id)}/state`, { expectedVersion: employee.version, state }); await load(); changed(); }
    catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="v2-wrap"><div className="v2-page-heading"><div className="v2-row"><Avatar name={employee.name} id={employee.id} color={employee.color} /><div><h1>{employee.name}</h1><span className="v2-muted">{data.templates?.find((item) => item.id === employee.templateId)?.name ?? employee.templateId} · {employee.state}</span></div></div>
    <div className="v2-actions"><a className="v2-btn primary" href={routeLink(`/?employee=${encodeURIComponent(employee.id)}`)}>交给他一件事</a>
      {employee.state === 'ready' && <button className="v2-btn" disabled={busy} onClick={() => void setState('paused')}>暂停接活</button>}
      {employee.state === 'paused' && <button className="v2-btn" disabled={busy} onClick={() => void setState('ready')}>恢复接活</button>}
      {['ready', 'paused'].includes(employee.state) && <button className="v2-btn danger" disabled={busy} onClick={() => void setState('disabled')}>停用</button>}</div></div>
    {error && <div className="v2-error" role="alert">{error}</div>}
    <p className="v2-muted">基于当前列表 · 在做 {active.length} · 已完成 {sessions.filter((item) => item.state === 'done').length} · 失败 {sessions.filter((item) => item.state === 'failed').length}</p>
    {employee.state === 'ready' && <p className="v2-tiny">暂停接活也会暂停运行中的会话。</p>}
    <div className="v2-tabs" role="tablist" aria-label="员工信息">{([['work', '当前工作'], ['history', '履历'], ['memory', '记忆'], ['config', '配置']] as const).map(([key, label]) => <button role="tab" aria-selected={tab === key} className={tab === key ? 'on' : ''} key={key} onClick={() => setTab(key)}>{label}</button>)}</div>
    {(tab === 'work' || tab === 'history') && ((tab === 'work' ? active : history).length ? (tab === 'work' ? active : history).map((item) => <SessionRow key={item.id} item={item} />) : <Empty title={tab === 'work' ? '没有当前工作' : '暂无会话履历'} />)}
    {tab === 'memory' && <EmployeeMemories id={employee.id} projectIds={employee.projectIds ?? []} />}
    {tab === 'config' && <><dl className="v2-kv"><dt>配置版本</dt><dd>{employee.configuration?.manifest.revisionId ?? '未就绪'}</dd><dt>Bundle 哈希</dt><dd title={employee.configuration?.manifest.bundleHash}><code>{short(employee.configuration?.manifest.bundleHash)}</code></dd>
      <dt>绑定项目</dt><dd>{(employee.projectIds ?? []).map((projectId) => data.projects?.find((project) => project.id === projectId)?.name ?? projectId).join('、') || '无'}</dd>
      <dt>能力</dt><dd>{Object.entries(employee.caps).map(([key, value]) => `${key}: ${value}`).join(' · ')}</dd></dl>
      <div className="v2-section-label">技能 · 只读</div>{employee.configuration?.skills.map((skill) => <div className="v2-check-row" key={skill.skillId}>{skill.skillId} · {skill.version}</div>) ?? <p className="v2-muted">配置不可用</p>}</>}
  </div>;
}
