import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rd } from '../studio/api';
import type { Connections } from '../studio/types';
import { errorText } from '../v2/common';
import { openOverviewStream } from '../v2/stream';
import type { EmployeeView, Project, SessionCard } from '../v2/types';
import { MenuIcon, MoonIcon, PlusIcon, SettingsIcon } from './icons';
import { Home } from './Home';
import { SessionPage } from './SessionPage';
import { Settings } from './Settings';
import { isV2Session, statusOfCard } from './status';
import './lite.css';

export interface LiteOverview {
  inbox: SessionCard[] | null;
  active: SessionCard[] | null;
  recent: SessionCard[] | null;
  projects: Project[] | null;
  /** X3: employee state/readiness only, so the homepage can say why dispatch is blocked. */
  employees: EmployeeView[] | null;
  /** Y1-7: the employee read itself failed (an unread list is not "no ready employee"). */
  employeesFailed: boolean;
  connections: Connections | null;
  errors: string[];
}

const emptyOverview: LiteOverview = { inbox: null, active: null, recent: null, projects: null, employees: null, employeesFailed: false, connections: null, errors: [] };

/** The six reads the v2-lite shell needs (design §4.5 plus the X3 employees read); each fails independently. */
function useOverview() {
  const [data, setData] = useState<LiteOverview>(emptyOverview);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const values = await Promise.allSettled([
        rd<{ tasks: SessionCard[] }>('/api/sessions?view=inbox', { signal: controller.signal }),
        rd<{ tasks: SessionCard[] }>('/api/sessions?view=active', { signal: controller.signal }),
        rd<{ tasks: SessionCard[] }>('/api/sessions?view=recent', { signal: controller.signal }),
        rd<{ projects: Project[] }>('/api/projects', { signal: controller.signal }),
        rd<{ employees: EmployeeView[] }>('/api/employees', { signal: controller.signal }),
        rd<Connections>('/api/settings/connections', { signal: controller.signal }),
      ] as const);
      if (controller.signal.aborted) return;
      const pick = <T,>(index: number, read: (value: never) => T): T | null => {
        const result = values[index];
        if (!result || result.status !== 'fulfilled') return null;
        return read(result.value as never);
      };
      setData({
        inbox: pick(0, (value: { tasks: SessionCard[] }) => value.tasks),
        active: pick(1, (value: { tasks: SessionCard[] }) => value.tasks),
        recent: pick(2, (value: { tasks: SessionCard[] }) => value.tasks),
        projects: pick(3, (value: { projects: Project[] }) => value.projects),
        employees: pick(4, (value: { employees: EmployeeView[] }) => value.employees),
        employeesFailed: values[4]?.status === 'rejected',
        connections: pick(5, (value: Connections) => value),
        errors: values.filter((result) => result.status === 'rejected').map((result) => errorText(result.reason)),
      });
      timer = setTimeout(() => void read(), 4000);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision]);
  return { data, refresh };
}

type LiteRoute =
  | { name: 'home' }
  | { name: 's'; id: string }
  | { name: 'settings'; tab?: string }
  | { name: 'missing' };

const liteHome = '#/v2-lite';

function readLiteRoute(): LiteRoute {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path = '/'] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0 || path === '/v2-lite' || path === '/v2-lite/') return { name: 'home' };
  if (parts[0] === 's' && parts[1]) return { name: 's', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'settings') return { name: 'settings', tab: parts[1] };
  return { name: 'missing' };
}

export function LiteApp() {
  const [route, setRoute] = useState<LiteRoute>(readLiteRoute);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try { const saved = localStorage.getItem('starmate-lite-theme'); if (saved === 'light' || saved === 'dark') return saved; } catch { /* Fall back to the system preference. */ }
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const [drawer, setDrawer] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { data, refresh } = useOverview();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    openOverviewStream(() => { clearTimeout(timer); timer = setTimeout(refresh, 300); }, controller.signal);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    const change = () => { setRoute(readLiteRoute()); setDrawer(false); };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  useEffect(() => { try { localStorage.setItem('starmate-lite-theme', theme); } catch { /* Theme still applies for this render. */ } }, [theme]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  const notify = useCallback((text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2200);
  }, []);
  const startNewSession = useCallback(() => {
    if (route.name !== 'home') location.hash = liteHome;
    setFocusTick((value) => value + 1);
  }, [route.name]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && ['n', 'k'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        startNewSession();
      }
      if (event.key === 'Escape') setDrawer(false);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [startNewSession]);
  const cards = useMemo(() => {
    const seen = new Set<string>();
    const merged: SessionCard[] = [];
    for (const card of [...(data.inbox ?? []), ...(data.active ?? []), ...(data.recent ?? [])]) {
      if (!isV2Session(card) || seen.has(card.id)) continue;
      seen.add(card.id);
      merged.push(card);
    }
    return merged;
  }, [data]);
  const groups = useMemo(() => {
    const grouped: Record<'need' | 'active' | 'recent', SessionCard[]> = { need: [], active: [], recent: [] };
    for (const card of cards) grouped[statusOfCard(card).group].push(card);
    return grouped;
  }, [cards]);
  const available: Record<'need' | 'active' | 'recent', boolean> = {
    need: data.inbox !== null, active: data.active !== null, recent: data.recent !== null,
  };
  const groupNames: Array<['need' | 'active' | 'recent', string]> = [['need', '需要你处理'], ['active', '进行中'], ['recent', '最近']];
  const productName = data.connections?.productName ?? '星伴';
  const killSwitch = Boolean(data.connections?.killSwitch);
  return <div className={`lt${drawer ? ' navopen' : ''}`} data-theme={theme}>
    <button className="lt-icon-btn lt-menu-btn" aria-label="菜单" onClick={() => setDrawer(true)}><MenuIcon size={16} /></button>
    <aside className="lt-side">
      <div className="lt-side-top"><span className="lt-mark">星</span><b>{productName}</b><span className="lt-fg4 lt-sm">· 全栈研发</span></div>
      <a className="lt-newbtn" href={liteHome} aria-keyshortcuts="Meta+N" onClick={(event) => { if (route.name === 'home') event.preventDefault(); startNewSession(); }}>
        <PlusIcon size={14} />新会话<kbd>⌘N</kbd>
      </a>
      <nav className="lt-sess" aria-label="会话">
        {groupNames.map(([key, name]) => {
          const items = groups[key];
          if (!items.length && available[key]) return null;
          return <div key={key}>
            <div className="lt-grp">{name}</div>
            {!available[key] && <div className="lt-side-empty">暂不可用</div>}
            {items.map((card) => {
              const status = statusOfCard(card);
              const selected = route.name === 's' && (route.id === card.publicNumber || route.id === card.id);
              return <a key={card.id} className={`lt-si${selected ? ' on' : ''}`} href={`#/s/${encodeURIComponent(card.publicNumber)}`} aria-current={selected ? 'page' : undefined}>
                <span className={`lt-dot ${status.dot}`} /><span className="lt-grow lt-ell">{card.title}</span>
              </a>;
            })}
          </div>;
        })}
      </nav>
      {data.connections?.runtime === 'fake' && <div className="lt-mode">模拟运行</div>}
      <div className="lt-side-foot">
        <a className={`lt-set${route.name === 'settings' ? ' on' : ''}`} href="#/settings"><SettingsIcon size={15} />设置</a>
        <button className="lt-icon-btn" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}><MoonIcon size={15} /></button>
      </div>
    </aside>
    <div className="lt-main">
      <div className={`lt-kill${killSwitch ? ' on' : ''}`} role="status">紧急停用已开启：全部会话已停止，不再接新会话。<a href="#/settings/kill">去关闭</a></div>
      <div className="lt-page">
        {route.name === 'home' && <Home data={data} changed={refresh} killSwitch={killSwitch} focusTick={focusTick} />}
        {route.name === 's' && <SessionPage key={route.id} id={route.id} projects={data.projects} runtime={data.connections?.runtime} changed={refresh} notify={notify} />}
        {route.name === 'settings' && <Settings tab={route.tab} connections={data.connections} projects={data.projects} changed={refresh} notify={notify} />}
        {route.name === 'missing' && <div className="lt-wrap"><h1>页面不存在</h1><p className="lt-fg3">检查地址，或<a href={liteHome} style={{ textDecoration: 'underline' }}>回首页</a>。</p></div>}
      </div>
    </div>
    <div className={`lt-toast${toast ? ' show' : ''}`} role="status">{toast}</div>
    {drawer && <button className="lt-nav-backdrop" aria-label="关闭菜单" onClick={() => setDrawer(false)} />}
  </div>;
}
