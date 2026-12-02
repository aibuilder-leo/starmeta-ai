import { useEffect, useState } from 'react';
import { download, post, rd } from '../studio/api';
import { Empty, errorText, formatDateTime, short } from './common';
import { routeLink } from './router';
import type { Overview } from './types';

type Scope = 'global' | 'project' | 'employee';
interface Memory {
  id: string; scope: Scope; scopeRef: string | null; text: string; state: 'proposed' | 'active' | 'forgotten' | 'purged';
  revision: number; version: number; purgePending: boolean; source: { kind: string; sessionId?: string };
  createdAt: string; useCount: number; lastUsedAt: string | null;
}
interface MemoryDetail {
  memory: Memory;
  revisions: Array<{ revision: number; text: string; reason: string; at: string }>;
  uses: Array<{ sessionId: string; publicNumber: string | null; revision: number; at: string }>;
  events: Array<{ event: string; at: string }>;
}
interface CatalogSkill { skillId: string; version: string; category: string; summary: string; contentHash: string | null; keyId: string; valid: boolean; reason?: string }
interface InstalledSkill { id: string; skillId: string; version: string; scope: string; scopeRef: string | null; source: 'local' | 'catalog' }
interface Draft { id: string; skillId: string; version: string; title: string; summary: string; content: string; state: string; versionNo: number }
const stateLabels: Record<Memory['state'], string> = { proposed: '待确认', active: '生效', forgotten: '已遗忘', purged: '已清除' };
const scopeLabels: Record<Scope, string> = { global: '全局', project: '项目', employee: '员工' };

export function EmployeeMemories({ id, projectIds }: { id: string; projectIds: string[] }) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void rd<{ memories: Memory[] }>('/api/memories', { signal: controller.signal }).then((result) => setMemories(result.memories.filter((item) =>
      (item.scope === 'employee' && item.scopeRef === id) || (item.scope === 'project' && projectIds.includes(item.scopeRef ?? '')))))
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, [id, projectIds.join(',')]);
  if (error) return <div className="v2-error" role="alert">{error}</div>;
  return memories.length ? <>{memories.map((item) => <a className="v2-check-row" href={routeLink('/knowledge/memory')} key={item.id}>
    <span className="v2-grow">{item.text || '[已清除]'}</span><span>{scopeLabels[item.scope]} · {stateLabels[item.state]}</span>
  </a>)}</> : <Empty title="暂无员工或项目记忆" />;
}

function MemoryPage({ data }: { data: Overview }) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [scope, setScope] = useState('');
  const [state, setState] = useState('');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [text, setText] = useState('');
  const [editScope, setEditScope] = useState<Scope>('global');
  const [scopeRef, setScopeRef] = useState('');
  const [purge, setPurge] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const filters = new URLSearchParams();
  if (scope) filters.set('scope', scope);
  if (state) filters.set('state', state);
  if (query) filters.set('q', query);
  const filterQuery = filters.toString();
  const load = async () => { try { const result = await rd<{ memories: Memory[] }>(`/api/memories?${filterQuery}`); setMemories(result.memories); }
    catch (err) { setError(errorText(err)); } };
  const open = async (id: string) => { try { const result = await rd<MemoryDetail>(`/api/memories/${encodeURIComponent(id)}`); setDetail(result); setError(''); }
    catch (err) { setError(errorText(err)); } };
  useEffect(() => { void load(); }, [filterQuery]);
  useEffect(() => {
    if (!memories.some((item) => item.purgePending)) return;
    const timer = setInterval(() => { void load(); if (detail?.memory.purgePending) void open(detail.memory.id); }, 3000);
    return () => clearInterval(timer);
  }, [filterQuery, memories, detail]);
  const resetEditor = (item?: Memory) => {
    setText(item?.text ?? ''); setEditScope(item?.scope ?? 'global'); setScopeRef(item?.scopeRef ?? ''); setEditing(Boolean(item)); setCreating(!item);
  };
  const save = async () => {
    setBusy(true); setError('');
    try {
      if (creating) await post('/api/memories', { text, scope: editScope, ...(editScope === 'global' ? {} : { scopeRef }) }, true);
      else if (detail) await post(`/api/memories/${encodeURIComponent(detail.memory.id)}/correct`, { expectedVersion: detail.memory.version,
        text, scope: editScope, scopeRef: editScope === 'global' ? null : scopeRef });
      setCreating(false); setEditing(false); await load(); if (detail) await open(detail.memory.id);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const act = async (action: 'forget' | 'restore' | 'confirm') => {
    if (!detail) return;
    setBusy(true); setError('');
    try {
      await post(`/api/memories/${encodeURIComponent(detail.memory.id)}/${action}`, { expectedVersion: detail.memory.version, ...(action === 'forget' ? { purge } : {}) });
      setPurge(false); await load(); await open(detail.memory.id);
    } catch (err) { await open(detail.memory.id); setError(errorText(err)); } finally { setBusy(false); }
  };
  const exportFile = async (format: 'md' | 'json') => {
    const params = new URLSearchParams({ format }); if (scope) params.set('scope', scope);
    try { await download(`/api/memories/export?${params}`, `memories.${format}`); } catch (err) { setError(errorText(err)); }
  };
  return <>
    <div className="v2-toolbar"><select aria-label="记忆范围" value={scope} onChange={(event) => setScope(event.target.value)}>
      <option value="">全部范围</option><option value="global">全局</option><option value="project">项目</option><option value="employee">员工</option>
    </select><select aria-label="记忆状态" value={state} onChange={(event) => setState(event.target.value)}>
      <option value="">全部状态</option>{Object.entries(stateLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
    </select><input aria-label="搜索记忆" placeholder="搜索记忆" value={query} onChange={(event) => setQuery(event.target.value)} />
      <button className="v2-btn" onClick={() => void exportFile('md')}>导出 Markdown</button><button className="v2-btn" onClick={() => void exportFile('json')}>导出 JSON</button>
      <button className="v2-btn primary" onClick={() => resetEditor()}>新建记忆</button>
    </div>
    {error && <div className="v2-error" role="alert">{error}</div>}
    {memories.length ? memories.map((item) => <div className="v2-list-row" key={item.id}>
      <button className="v2-memory-open v2-grow" onClick={() => { setPurge(false); void open(item.id); }}>
        <strong>{item.text || '[已清除]'}</strong><span className="v2-subline">{scopeLabels[item.scope]} · {item.source.kind} · 使用 {item.useCount} 次
          {item.lastUsedAt ? ` · 最近 ${formatDateTime(item.lastUsedAt)}` : ''}</span></button>
      {item.source.sessionId && <a className="v2-tiny" href={routeLink(`/s/${encodeURIComponent(item.source.sessionId)}`)}>来源会话</a>}
      <span>{item.purgePending ? '清除中（等待执行停止确认）' : stateLabels[item.state]}</span>
    </div>) : <Empty title="暂无记忆" />}
    {(creating || editing) && <div className="v2-modal-backdrop"><div className="v2-modal" role="dialog" aria-label={creating ? '新建记忆' : '纠正记忆'}>
      <h2>{creating ? '新建记忆' : '纠正记忆'}</h2><label className="v2-field">内容<textarea aria-label="记忆内容" maxLength={500} value={text} onChange={(event) => setText(event.target.value)} /></label>
      <label className="v2-field">范围<select aria-label="编辑记忆范围" value={editScope} onChange={(event) => { setEditScope(event.target.value as Scope); setScopeRef(''); }}>
        {Object.entries(scopeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      {editScope === 'project' && <label className="v2-field">项目<select aria-label="记忆项目" value={scopeRef} onChange={(event) => setScopeRef(event.target.value)}>
        <option value="">请选择</option>{data.projects?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      {editScope === 'employee' && <label className="v2-field">员工<select aria-label="记忆员工" value={scopeRef} onChange={(event) => setScopeRef(event.target.value)}>
        <option value="">请选择</option>{data.employees?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      <div className="v2-actions"><button className="v2-btn" onClick={() => { setCreating(false); setEditing(false); }}>取消</button>
        <button className="v2-btn primary" disabled={busy || !text.trim() || (editScope !== 'global' && !scopeRef)} onClick={() => void save()}>保存</button></div>
    </div></div>}
    {detail && !editing && !creating && <div className="v2-modal-backdrop" onClick={() => setDetail(null)}><div className="v2-modal" role="dialog" aria-label="记忆详情" onClick={(event) => event.stopPropagation()}>
      <div className="v2-row"><h2 className="v2-grow">记忆详情</h2><button className="v2-icon" aria-label="关闭详情" onClick={() => setDetail(null)}>×</button></div>
      <p>{detail.memory.text || '[已清除]'}</p><p className="v2-muted">{scopeLabels[detail.memory.scope]} · {detail.memory.purgePending ? '清除中（等待执行停止确认）' : stateLabels[detail.memory.state]}</p>
      {detail.memory.source.sessionId && <p>来源：<a href={routeLink(`/s/${encodeURIComponent(detail.memory.source.sessionId)}`)}>查看来源会话</a></p>}
      <div className="v2-section-label">时间线</div>
      {detail.revisions.map((item) => <div className="v2-check-row" key={item.revision}>{item.reason === 'created' ? '创建' : '纠正'} · {item.text || '[已清除]'} · {formatDateTime(item.at)}</div>)}
      {detail.uses.map((item) => <div className="v2-check-row" key={item.sessionId}>使用于 <a href={routeLink(`/s/${encodeURIComponent(item.publicNumber ?? item.sessionId)}`)}>{item.publicNumber ?? item.sessionId}</a> · {formatDateTime(item.at)}</div>)}
      {detail.events.map((event, index) => <div className="v2-check-row" key={`${event.at}:${index}`}>{({ forget: '已遗忘', restore: '已恢复', confirm: '已确认', purge: '已清除', purge_pending: '清除中' } as Record<string, string>)[event.event] ?? event.event} · {formatDateTime(event.at)}</div>)}
      {!detail.memory.purgePending && detail.memory.state !== 'purged' && <div className="v2-actions">
        <button className="v2-btn" disabled={busy} onClick={() => resetEditor(detail.memory)}>纠正</button>
        {detail.memory.state === 'proposed' && <button className="v2-btn" disabled={busy} onClick={() => void act('confirm')}>确认</button>}
        {detail.memory.state === 'forgotten' && <button className="v2-btn" disabled={busy} onClick={() => void act('restore')}>恢复</button>}
        {(detail.memory.state === 'active' || detail.memory.state === 'proposed' || (detail.memory.state === 'forgotten' && purge)) &&
          <button className="v2-btn danger" disabled={busy} onClick={() => void act('forget')}>遗忘</button>}
      </div>}
      {!detail.memory.purgePending && detail.memory.state !== 'purged' && <><label className="v2-checkbox"><input type="checkbox" checked={purge} onChange={(event) => setPurge(event.target.checked)} />同时清除原文</label>
        {purge && <p className="v2-error">将清除这条记忆的内容、修改历史和各会话中冻结的副本；来源会话里的原始评论仍保留在会话记录中。</p>}</>}
    </div></div>}
  </>;
}

function SkillsPage({ data, draftId }: { data: Overview; draftId?: string }) {
  const [tab, setTab] = useState<'installed' | 'catalog' | 'drafts'>(draftId ? 'drafts' : 'installed');
  const [catalog, setCatalog] = useState<CatalogSkill[]>([]);
  const [installed, setInstalled] = useState<InstalledSkill[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [selected, setSelected] = useState<Draft | null>(null);
  const [target, setTarget] = useState<{ skillId: string; version: string } | null>(null);
  const [scope, setScope] = useState<'global' | 'project' | 'engineer_config'>('global');
  const [scopeRef, setScopeRef] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async (openDraft = false) => {
    try {
      const [market, installs, local] = await Promise.all([
        rd<{ skills: CatalogSkill[] }>('/api/skills/catalog'), rd<{ skills: InstalledSkill[] }>('/api/skills/installed'),
        rd<{ skills: Draft[] }>('/api/skills/local'),
      ]);
      setCatalog(market.skills); setInstalled(installs.skills); setDrafts(local.skills); setError('');
      if (openDraft && draftId) setSelected(local.skills.find((item) => item.id === draftId) ?? null);
    } catch (err) { setError(errorText(err)); }
  };
  useEffect(() => { void load(true); }, [draftId]);
  const install = async () => {
    if (!target) return;
    setBusy(true); setError('');
    try {
      await post('/api/skills/install', { skillId: target.skillId, version: target.version, scope,
        ...(scope === 'global' ? {} : { scopeRef: scope === 'engineer_config' ? 'backend-engineer' : scopeRef }) }, true);
      setTarget(null); await load(); setTab('installed');
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    setBusy(true);
    try { await post(`/api/skills/installed/${encodeURIComponent(id)}/remove`, {}); await load(); }
    catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const save = async (activate = false) => {
    if (!selected) return;
    setBusy(true); setError('');
    try {
      const saved = await post<{ skill: Draft }>(`/api/skills/local/${encodeURIComponent(selected.id)}`,
        { expectedVersion: selected.versionNo, title: selected.title, summary: selected.summary, content: selected.content });
      const next = activate ? await post<{ skill: Draft }>(`/api/skills/local/${encodeURIComponent(selected.id)}/activate`, { expectedVersion: saved.skill.versionNo }) : saved;
      await load(); setSelected(next.skill);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <>
    <div className="v2-tabs" role="tablist" aria-label="技能分类">{([['installed', '已安装'], ['catalog', '市场'], ['drafts', '我的草稿']] as const).map(([id, label]) =>
      <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}</div>
    {error && <div className="v2-error" role="alert">{error}</div>}
    {tab === 'installed' && (installed.length ? installed.map((item) => <div className="v2-list-row" key={item.id}>
      <span className="v2-grow"><strong>{item.skillId} · {item.version}</strong><span className="v2-subline">{item.scope}{item.scopeRef ? ` · ${item.scopeRef}` : ''} · {item.source === 'local' ? '本地技能（未经平台审核）' : '开发签名'}</span></span>
      <button className="v2-btn" disabled={busy} onClick={() => void remove(item.id)}>移除</button></div>) : <Empty title="暂无已安装技能" />)}
    {tab === 'catalog' && (catalog.length ? catalog.map((item) => <div className="v2-list-row" key={`${item.skillId}:${item.version}`}>
      <span className="v2-grow"><strong>{item.skillId} · {item.version}</strong><span className="v2-subline">{item.category} · {item.summary} · {short(item.contentHash)} · {item.keyId === 'dev-catalog-1' ? '开发签名' : `签名 ${item.keyId}`}</span>
        {!item.valid && <span className="v2-error">无效：{item.reason}</span>}</span>
      <button className="v2-btn" disabled={!item.valid || busy} onClick={() => { setTarget(item); setScope('global'); setScopeRef(''); }}>安装</button></div>) : <Empty title="目录为空" />)}
    {tab === 'drafts' && (drafts.length ? drafts.map((item) => <div className="v2-list-row" key={item.id}>
      <span className="v2-grow"><strong>{item.title}</strong><span className="v2-subline">{item.summary} · {item.state === 'active' ? '本地技能（未经平台审核）' : '草稿'}</span></span>
      {item.state === 'draft' ? <button className="v2-btn" onClick={() => setSelected(item)}>编辑</button>
        : <button className="v2-btn" onClick={() => { setTarget(item); setScope('global'); setScopeRef(''); }}>安装</button>}</div>) : <Empty title="暂无技能草稿">可从已交付会话打包。</Empty>)}
    {target && <div className="v2-modal-backdrop"><div className="v2-modal" role="dialog" aria-label="安装技能">
      <h2>安装 {target.skillId}</h2><label className="v2-field">安装范围<select aria-label="安装范围" value={scope} onChange={(event) => setScope(event.target.value as typeof scope)}>
        <option value="global">全局</option><option value="project">项目</option><option value="engineer_config">工程师配置</option></select></label>
      {scope === 'project' && <label className="v2-field">项目<select aria-label="安装项目" value={scopeRef} onChange={(event) => setScopeRef(event.target.value)}>
        <option value="">请选择</option>{data.projects?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
      {scope === 'engineer_config' && <p>后端工程师</p>}
      <div className="v2-actions"><button className="v2-btn" onClick={() => setTarget(null)}>取消</button><button className="v2-btn primary" disabled={busy || (scope === 'project' && !scopeRef)} onClick={() => void install()}>确认安装</button></div>
    </div></div>}
    {selected && <div className="v2-modal-backdrop"><div className="v2-modal" role="dialog" aria-label="技能草稿">
      <div className="v2-row"><h2 className="v2-grow">{selected.state === 'draft' ? '编辑技能草稿' : '本地技能（未经平台审核）'}</h2><button className="v2-icon" aria-label="关闭草稿" onClick={() => setSelected(null)}>×</button></div>
      <label className="v2-field">标题<input aria-label="技能标题" disabled={selected.state !== 'draft'} value={selected.title} onChange={(event) => setSelected({ ...selected, title: event.target.value })} /></label>
      <label className="v2-field">摘要<input aria-label="技能摘要" disabled={selected.state !== 'draft'} value={selected.summary} onChange={(event) => setSelected({ ...selected, summary: event.target.value })} /></label>
      <label className="v2-field">内容<textarea aria-label="技能内容" maxLength={8000} disabled={selected.state !== 'draft'} value={selected.content} onChange={(event) => setSelected({ ...selected, content: event.target.value })} /></label>
      {selected.state === 'draft' && <div className="v2-actions"><button className="v2-btn" disabled={busy} onClick={() => void save()}>保存草稿</button>
        <button className="v2-btn primary" disabled={busy} onClick={() => void save(true)}>启用</button></div>}
    </div></div>}
  </>;
}

export function KnowledgePage({ tab, data, draftId }: { tab?: string; data: Overview; draftId?: string }) {
  return <div className="v2-wrap"><h1>知识</h1><div className="v2-tabs">
    <a className={tab === 'memory' || !tab ? 'on' : ''} href={routeLink('/knowledge/memory')}>记忆</a>
    <a className={tab === 'skills' ? 'on' : ''} href={routeLink('/knowledge/skills')}>技能</a><a href={routeLink('/knowledge/wiki')}>Wiki</a>
  </div>{tab === 'skills' ? <SkillsPage data={data} draftId={draftId} /> : <MemoryPage data={data} />}</div>;
}
