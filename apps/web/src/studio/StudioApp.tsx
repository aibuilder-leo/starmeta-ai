import { useCallback, useEffect, useRef, useState } from 'react';
import './studio.css';
import { rd } from './api';
import { EmployeeDetail, Hire } from './EmployeeViews';
import { Employees } from './Employees';
import { Icon } from './Icons';
import { Projects } from './Projects';
import { Settings } from './Settings';
import { StudioSearch } from './StudioSearch';
import { TaskDetail } from './TaskDetail';
import { RequestCard } from './TaskLists';
import { Workbench } from './Workbench';
import type { Connections, PendingItem } from './types';
import { errorText, go } from './ui';

type ViewName = 'workbench' | 'employees' | 'hire' | 'employee' | 'task' | 'projects' | 'teams' | 'settings';
interface Route { name: ViewName; id?: string; params: URLSearchParams }
function readRoute(): Route {
  const [path, query = ''] = (location.hash.replace(/^#/, '') || '/studio').split('?');
  const parts = (path ?? '').split('/').filter(Boolean), params = new URLSearchParams(query);
  if (parts[1] === 'employees' && parts[2] === 'new') return { name: 'hire', params };
  if (parts[1] === 'employees' && parts[2]) return { name: 'employee', id: decodeURIComponent(parts[2]), params };
  if (parts[1] === 'employees') return { name: 'employees', params };
  if (parts[1] === 'tasks' && parts[2]) return { name: 'task', id: decodeURIComponent(parts[2]), params };
  if (parts[1] === 'settings') return { name: 'settings', params };
  if (parts[1] === 'projects') return { name: 'projects', params };
  if (parts[1] === 'teams') return { name: 'teams', params };
  return { name: 'workbench', params };
}
type ThemePreference = 'light' | 'dark' | 'system';
function initialTheme(): ThemePreference {
  try { const saved = localStorage.getItem('starmate-rd-theme'); if (saved === 'light' || saved === 'dark' || saved === 'system') return saved; } catch { /* Appearance works without storage. */ }
  return 'system';
}
const names: Record<ViewName, string> = { workbench: '工作台', employees: '员工', hire: '招聘', employee: '员工空间', task: '任务详情', projects: '项目', teams: '小组', settings: '设置' };

export function StudioApp() {
  const [route, setRoute] = useState<Route>(readRoute);
  const [connections, setConnections] = useState<Connections | null>(null);
  const [pending, setPending] = useState<{ count: number; items: PendingItem[] }>({ count: 0, items: [] });
  const [error, setError] = useState<string | null>(null);
  const [themePreference, setThemePreference] = useState(initialTheme);
  const [systemTheme, setSystemTheme] = useState<'light' | 'dark'>(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const theme = themePreference === 'system' ? systemTheme : themePreference;
  const [drawer, setDrawer] = useState(false), [search, setSearch] = useState(false);
  const main = useRef<HTMLElement>(null);
  useEffect(() => { const on = () => setRoute(readRoute()); window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  const refreshMeta = useCallback(async () => {
    try { const [conn, items] = await Promise.all([rd<Connections>('/api/settings/connections'), rd<{ count: number; items?: PendingItem[] }>('/api/pending')]); setConnections(conn); setPending({ count: items.count, items: items.items ?? [] }); setError(null); }
    catch (err) { setError(errorText(err)); }
  }, []);
  useEffect(() => { void refreshMeta(); const timer = setInterval(() => void refreshMeta(), 4000); return () => clearInterval(timer); }, [refreshMeta]);
  useEffect(() => { setDrawer(false); setSearch(false); main.current?.scrollTo(0, 0); void refreshMeta(); }, [route.name, route.id, refreshMeta]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setSearch(true); } }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, []);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemTheme(media.matches ? 'dark' : 'light');
    update(); media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => { try { localStorage.setItem('starmate-rd-theme', themePreference); } catch { /* Theme remains usable for this session. */ } }, [themePreference]);
  const product = connections?.productName || '星伴';
  useEffect(() => { document.title = product + ' · 研发工作台'; }, [product]);
  const nav = (name: 'workbench' | 'employees' | 'teams' | 'projects' | 'settings', icon: 'home' | 'employees' | 'teams' | 'projects' | 'settings') => <a href={name === 'workbench' ? '#/studio' : '#/studio/' + name} title={names[name]} aria-current={route.name === name || (name === 'employees' && ['hire', 'employee'].includes(route.name)) ? 'page' : undefined}>
    <Icon name={icon} /><span className="rd-nav-text">{names[name]}</span>{name === 'workbench' && pending.count > 0 && <span className="rd-nav-count">{pending.count}</span>}
  </a>;
  return <div className="rd-app" data-theme={theme}>
    <a href="#rd-main-content" className="rd-skip" onClick={(event) => { event.preventDefault(); main.current?.focus(); }}>跳到主要内容</a>
    <nav className="rd-nav" aria-label="研发工作台导航"><a className="rd-brand" href="#/studio"><span className="rd-logo">{product.slice(0, 1)}</span><span className="rd-nav-text"><b>{product}</b><small>研发数字员工</small></span></a>
      {nav('workbench', 'home')}{nav('employees', 'employees')}{nav('teams', 'teams')}
      <div className="rd-nav-label">辅助</div>{nav('projects', 'projects')}{nav('settings', 'settings')}
      <div className="rd-nav-spacer" />
      <button className="rd-local-status" type="button" onClick={() => go('/studio/settings')} title={connections?.runtime === 'dsh' ? '模型：' + (connections.modelProxy?.name ?? '待回读') : '当前任务不调用真实模型'}><span className="rd-dot" data-tone={connections?.runtime === 'dsh' ? 'ok' : 'wait'} /><span className="rd-nav-text">{connections ? connections.runtime === 'dsh' ? '本机 · DSH' : '模拟运行' : '连接中'}</span></button>
      <div className="rd-user-card"><span className="rd-user-avatar">我</span><div className="rd-nav-text rd-grow"><strong>本机工作空间</strong><small>单用户试用</small></div><button className="rd-theme-button" type="button" aria-label="切换主题" title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'} onClick={() => setThemePreference(theme === 'dark' ? 'light' : 'dark')}><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} /></button></div>
    </nav>
    <div className="rd-main"><header className="rd-topbar"><div className="rd-breadcrumb" aria-label="当前位置">{route.name === 'task' && <><a href="#/studio">工作台</a><span>/</span></>}{['hire', 'employee'].includes(route.name) && <><a href="#/studio/employees">员工</a><span>/</span></>}<b>{names[route.name]}</b></div><div className="rd-topbar-actions"><button type="button" className="rd-search-trigger" onClick={() => setSearch(true)} aria-label="搜索任务、员工、项目"><Icon name="search" size={14} /><span>搜索任务、员工、项目</span><kbd>⌘K</kbd></button><button type="button" className="rd-pending-button" data-pending={pending.count > 0} onClick={() => setDrawer(true)}><span className="rd-dot" data-tone={pending.count ? 'wait' : 'ok'} />{pending.count ? '等你处理 ' + pending.count : '没有待处理'}</button><button className="rd-btn rd-new-task" type="button" onClick={() => { go('/studio?focus=1'); requestAnimationFrame(() => document.getElementById('rd-quick-goal')?.focus()); }}><Icon name="plus" size={14} />新建任务</button></div></header>
      {connections?.killSwitch && <div className="rd-global-alert" role="alert">紧急停用中。请到设置核对运行状态。</div>}
      {error && <p className="rd-global-alert" role="alert">{error}</p>}
      <main ref={main} id="rd-main-content" tabIndex={-1} className={'rd-content' + (route.name === 'task' ? ' rd-content-task' : '')}>
        {route.name === 'workbench' && <Workbench key={route.params.toString()} params={route.params} onOpen={(id) => go('/studio/tasks/' + id)} />}
        {route.name === 'employees' && <Employees />}
        {route.name === 'hire' && <Hire onDone={(id) => go('/studio/employees/' + id)} />}
        {route.name === 'employee' && route.id && <EmployeeDetail key={route.id} id={route.id} />}
        {route.name === 'task' && route.id && <TaskDetail key={route.id} id={route.id} onChanged={refreshMeta} />}
        {route.name === 'projects' && <Projects />}
        {route.name === 'teams' && <><header className="rd-page-heading"><div><h1>小组</h1><p className="rd-muted">由多名员工协作完成任务，你与组长沟通和验收。</p></div><span className="rd-tag">后续能力</span></header><div className="rd-empty rd-feature-empty"><Icon name="teams" size={32} /><h2>小组协作尚未接入</h2><p>当前可以给已就绪的单名员工派活。组长分派、成员协作和联合交付开放后，会在这里管理。</p><button className="rd-btn-secondary" type="button" onClick={() => go('/studio/employees')}>查看员工</button></div></>}
        {route.name === 'settings' && <><header className="rd-page-heading"><div><h1>设置</h1><p className="rd-muted">管理外观、运行环境、连接、权限上限和审计。</p></div></header><section className="rd-card rd-appearance"><div><h2>外观</h2><p className="rd-muted">选择研发工作台的显示主题。</p></div><label className="rd-field">外观主题<select value={themePreference} onChange={(event) => setThemePreference(event.target.value as ThemePreference)}><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></label></section>{connections ? <Settings connections={connections} onChanged={() => void refreshMeta()} /> : <p className="rd-muted" role="status">正在读取运行环境与连接…</p>}</>}
      </main>
    </div>
    {drawer && <PendingDrawer items={pending.items} count={pending.count} close={() => setDrawer(false)} />}
    {search && <StudioSearch close={() => setSearch(false)} />}
  </div>;
}
function PendingDrawer({ items, count, close }: { items: PendingItem[]; count: number; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const origin = document.activeElement, element = dialog.current;
    element?.showModal();
    return () => { element?.close(); if (origin instanceof HTMLElement && origin.isConnected) origin.focus(); };
  }, []);
  return <dialog ref={dialog} className="rd-pending-drawer" aria-label="等你处理" onCancel={close} onClick={(event) => { if (event.target === event.currentTarget) close(); }}><div className="rd-drawer-inner"><header className="rd-row"><h2 className="rd-grow">等你处理 <span className="rd-muted">{count}</span></h2><button type="button" className="rd-icon-button" aria-label="关闭待办" onClick={close}><Icon name="close" /></button></header><p className="rd-faint">确认计划、补充信息，或审阅员工交付的成果。</p>{items.length ? items.map((item) => <RequestCard key={item.id} item={item} onOpen={close} compact />) : <div className="rd-empty">{count ? '正在核对待办内容，请在工作台查看对应任务。' : '没有等你处理的事'}</div>}</div></dialog>;
}
