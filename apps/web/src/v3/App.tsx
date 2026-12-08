import { lazy, Suspense } from 'react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FirstProjectOwner } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../rd-transport';
import { api, openOverviewStream } from './api';
import { copy, v3Link } from './copy';
import { CloseIcon, MenuIcon, NavIcon, PlusIcon, SettingsIcon, ThemeIcon } from './icons';
import { AccountCard } from './AccountCard';
import { loadNotificationPrefs, newNotifications, notificationSupported, readNotificationPrefs } from './notifications';
import { parseV3Route } from './router';
import type { Overview } from './types';
import { employeeTone, userStateOf } from './status';
import { Avatar, Button, Dialog, Dot, InlineError, Toast, useAction, useToast } from './ui';
import { Desk } from './desk/Desk';
import { NewEmployeeDialog } from './employee/EmployeePage';
import { WorkList } from './work/WorkList';
import { WorkPage } from './work/WorkPage';
import { EmployeePage } from './employee/EmployeePage';
import { ProjectPage } from './project/ProjectPage';
import { FirstOwnerPicker } from './project/FirstOwnerPicker';
import { ReleasePage } from './release/ReleasePage';
import { DutiesPage } from './duty/DutiesPage';
import { TeamBoard } from './work/TeamBoard';
import { SettingsPage } from './settings/SettingsPage';
import './v3.css';

const ChatPage = lazy(() => import('./chat/ChatPage').then(module => ({ default: module.ChatPage })));

export function readRoute() {
  return parseV3Route(location.hash);
}

type Theme = 'light' | 'dark' | 'system';
const themeLabel = { light: '浅色', dark: '深色', system: '跟随系统' };
const nextTheme: Record<Theme, Theme> = { system: 'dark', dark: 'light', light: 'system' };

function readTheme(): Theme {
  try {
    const stored = localStorage.getItem('starmate-theme');
    if (stored === 'dark' || stored === 'light') return stored;
  } catch { /* Theme selection also works without storage. */ }
  return 'system';
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : theme;
}

export function V3App() {
  const [route, setRoute] = useState(readRoute);
  const [chatDraft, setChatDraft] = useState<{ text: string; revision: number }>();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewError, setOverviewError] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [revision, setRevision] = useState(0);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [toast, notify] = useToast();
  const [newEmployee, setNewEmployee] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menuClose = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const update = () => { setRoute(readRoute()); setMenuOpen(false); };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  useEffect(() => {
    if (route.name === 'proposals') location.replace(v3Link('/w?kind=proposal'));
  }, [route.name]);

  useEffect(() => {
    applyTheme(theme);
    try { localStorage.setItem('starmate-theme', theme); } catch { /* Keep the in-memory preference. */ }
  }, [theme]);
  useEffect(() => {
    if (!menuOpen) return;
    const trigger = menuTrigger.current;
    menuClose.current?.focus();
    const mobile = window.matchMedia('(max-width: 760px)');
    const onResize = () => { if (!mobile.matches) setMenuOpen(false); };
    mobile.addEventListener('change', onResize);
    return () => {
      mobile.removeEventListener('change', onResize);
      if (trigger?.getClientRects().length) trigger.focus();
    };
  }, [menuOpen]);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => { if (theme === 'system') applyTheme('system'); };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [theme]);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  // 登录后从账号读一次通知偏好，写入本浏览器副本供通知判断使用（T20）。
  useEffect(() => { void loadNotificationPrefs(api.notificationPrefs); }, []);
  // 实时推送连上时，概览只作 30 秒兜底读取；推送断开或只读预览时每 5 秒读取一次（2-H）。
  const streamLive = useRef(false);
  const seenInbox = useRef<Set<string> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const next = await api.overview();
        if (controller.signal.aborted) return;
        const sessions = next.sessions ?? { inbox: [], active: [], recent: [] };
        setOverview({ ...next, inbox: sessions.inbox, active: sessions.active, recent: sessions.recent });
        setOverviewError('ready');
        const { keys, notices } = newNotifications(seenInbox.current, sessions.inbox, readNotificationPrefs());
        seenInbox.current = keys;
        if (notificationSupported() && Notification.permission === 'granted') for (const notice of notices) {
          const shown = new Notification(notice.title, { body: notice.body, tag: notice.tag });
          shown.onclick = () => { window.focus(); location.hash = v3Link(`/w/${encodeURIComponent(notice.publicNumber)}`); shown.close(); };
        }
      } catch {
        if (controller.signal.aborted) return;
        setOverview(null);
        setOverviewError('failed');
      }
      timer = setTimeout(() => void read(), streamLive.current ? 30_000 : 5000);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision]);

  const preview = overview?.preview;
  const readOnly = Boolean(preview);
  const registration = overview?.projectRegistration;
  const canCreateProject = overview !== null && !readOnly && (registration?.allowed ?? !oidcMode);
  const manageableProjectIds = overview?.manageableProjectIds;
  const canCreateEmployee = !readOnly && (!oidcMode || (manageableProjectIds?.length ?? 0) > 0);

  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    openOverviewStream(refresh, controller.signal, (connected) => { streamLive.current = connected; });
    return () => { controller.abort(); streamLive.current = false; };
  }, [readOnly, refresh]);

  const currency = useMemo(() => {
    if (!overview) return null;
    const items = [...(overview.inbox ?? []), ...(overview.recent ?? [])].filter((item) => item.state === 'waiting' || item.state === 'failed');
    return new Set(items.map((item) => item.id)).size;
  }, [overview]);

  const page = (() => {
    switch (route.name) {
      case 'chat': return readOnly ? <div className="v3-page"><p>只读预览暂不提供对话。</p></div>
        : overviewError === 'ready' ? <Suspense fallback={<p className="v3-page" role="status">正在打开对话…</p>}>
          <ChatPage id={route.id} onDraft={(text) => {
            setChatDraft(current => ({ text, revision: (current?.revision ?? 0) + 1 }));
            location.hash = v3Link('/desk');
          }} />
        </Suspense> : null;
      case 'work': return <WorkList kind={route.kind} overview={overview} onChanged={refresh} />;
      case 'work-item': return <WorkPage key={route.requestedDeliveryVersion === undefined ? route.id : JSON.stringify([route.id, route.requestedDeliveryVersion])}
        id={route.id} projects={overview?.projects} requestedDeliveryVersion={route.requestedDeliveryVersion} handoff={route.handoff} onChanged={refresh} notify={notify} />;
      case 'employee': return <EmployeePage key={route.id} id={route.id} overview={overview} onChanged={refresh} notify={notify} />;
      case 'project': return <ProjectPage key={route.id} id={route.id} tab={route.tab ?? 'overview'} overview={overview} onChanged={refresh} notify={notify} />;
      case 'release': return <ReleasePage key={route.id} id={route.id} notify={notify} />;
      case 'team': return <TeamBoard key={route.id} id={route.id} notify={notify} />;
      case 'duties': return <DutiesPage overview={overview} notify={notify} />;
      case 'proposals': return null;
      case 'settings': return <SettingsPage overview={overview} onChanged={refresh} notify={notify} />;
      default: return <Desk key={chatDraft?.revision ?? 0} initialGoal={chatDraft?.text} onDispatched={() => setChatDraft(undefined)} overview={overview} refreshKey={revision} state={overviewError} onRetry={refresh} onChanged={refresh} notify={notify}
        onNewProject={canCreateProject ? () => setNewProject(true) : undefined} onNewEmployee={canCreateEmployee ? () => setNewEmployee(true) : undefined} />;
    }
  })();

  const killSwitch = Boolean(overview?.killSwitch ?? overview?.connections?.killSwitch);
  const runtime = overview?.runtime;
  const runtimeBadge = readOnly ? '预发只读预览' : runtime?.simulated || runtime?.id === 'fake' ? copy.simulated
    : runtime?.id === 'dsh' ? 'DSH 运行' : '运行状态待确认';
  const publisher = overview?.publisher ?? overview?.connections?.publisher;
  const defaultPublisher = publisher === 'fake' || publisher === 'gitlab' || publisher === 'github' ? publisher : undefined;
  const themeAction = `当前为${themeLabel[theme]}，切换为${themeLabel[nextTheme[theme]]}`;

  return (
    <div className="v3-app">
      <aside id="v3-sidebar" className={menuOpen ? 'v3-sidebar v3-sidebar-open' : 'v3-sidebar'}
        role={menuOpen ? 'dialog' : undefined} aria-modal={menuOpen || undefined} aria-label="导航"
        onClick={(event) => {
          if (menuOpen && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
            && event.target instanceof Element && event.target.closest('a[href]')) setMenuOpen(false);
        }}
        onKeyDown={(event) => {
          if (!menuOpen) return;
          if (event.key === 'Escape') { event.preventDefault(); setMenuOpen(false); return; }
          if (event.key !== 'Tab') return;
          const items = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]');
          const first = items[0], last = items[items.length - 1];
          if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus(); }
          if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus(); }
        }}>
        <div className="v3-brand">
          <span className="v3-brand-name">星伴</span><span className="v3-brand-team">研发团队</span>
          {menuOpen && <button ref={menuClose} type="button" className="v3-icon-btn v3-drawer-close" aria-label="关闭导航" onClick={() => setMenuOpen(false)}><CloseIcon size={16} /></button>}
        </div>
        <div className="v3-sim" data-testid="simulated-badge">{runtimeBadge}</div>
        <nav className="v3-nav" aria-label="研发工作台">
          <NavLink path="/desk" active={route.name === 'desk'} testId="nav-desk">
            <NavIcon name="desk" />工作台 {currency ? <ChipCount value={currency} /> : null}
          </NavLink>
          <NavLink path="/w" active={route.name === 'work' || route.name === 'work-item'} testId="nav-work"><NavIcon name="work" />工作项</NavLink>
          {overviewError === 'ready' && !readOnly && <NavLink path="/chat" active={route.name === 'chat'} testId="nav-chat"><NavIcon name="chat" />对话</NavLink>}
          {!readOnly && <NavLink path="/duties" active={route.name === 'duties'} testId="nav-duties"><NavIcon name="duties" />值守</NavLink>}
          <div className="v3-nav-gap" />
          {(overview?.projects ?? []).length > 0 && <div className="v3-nav-group" data-testid="nav-group-projects">项目</div>}
          {overview?.projects?.map((project) => (
            <NavLink key={project.id} path={`/p/${encodeURIComponent(project.id)}${route.name === 'project' && route.tab ? `/${route.tab}` : ''}`} active={route.name === 'project' && route.id === project.id}>
              <NavIcon name="project" /><span className="v3-ellipsis">{project.name}</span>
            </NavLink>
          ))}
          {canCreateProject && <button type="button" className="v3-nav-item v3-nav-muted" data-testid="nav-new-project" onClick={() => setNewProject(true)}><PlusIcon size={16} />接入项目</button>}
          {(overview?.employees ?? []).length > 0 && <div className="v3-nav-group" data-testid="nav-group-employees">员工</div>}
          {(overview?.employees ?? []).map((employee) => (
            <NavLink key={employee.id} path={`/e/${encodeURIComponent(employee.id)}`} active={route.name === 'employee' && route.id === employee.id}>
              <Dot tone={employeeTone(employee.state)} />
              <span className="v3-ellipsis">{employee.name} · {employee.skillLabel || '未设定'}</span>
            </NavLink>
          ))}
          {canCreateEmployee && <button type="button" className="v3-nav-item v3-nav-muted" data-testid="nav-new-employee" onClick={() => setNewEmployee(true)}><PlusIcon size={16} />新建员工</button>}
        </nav>
        <div className="v3-sidebar-foot">
          <NavLink path="/settings" active={route.name === 'settings'} testId="nav-settings"><SettingsIcon size={16} />设置</NavLink>
          <button type="button" className="v3-icon-btn" aria-label={`切换主题，${themeAction}`} title={themeAction} onClick={() => setTheme(nextTheme[theme])}>
            <ThemeIcon theme={theme} />
          </button>
        </div>
        <AccountCard manageableCount={manageableProjectIds?.length ?? 0} />
      </aside>
      {menuOpen && <div className="v3-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
      <main className={route.name === 'work-item' ? 'v3-main v3-main-work' : route.name === 'chat' ? 'v3-main v3-main-chat' : 'v3-main'} inert={menuOpen}>
        <button ref={menuTrigger} type="button" className="v3-menu-btn" aria-label="打开导航" aria-controls="v3-sidebar" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><MenuIcon /></button>
        {preview && <div className="v3-alert" role="status">预发只读数据。源快照文件时间 <time dateTime={preview.sourceModifiedAt}>
          {new Date(preview.sourceModifiedAt).toLocaleString()}</time>。</div>}
        {killSwitch && !readOnly && <div className="v3-alert" role="alert" data-testid="kill-switch-banner">紧急停用中：新建工作被拒绝，进行中的工作项已停止。到设置页核对回收状态。</div>}
        {overviewError === 'failed' && <div className="v3-error" role="alert">读取失败：无法读取工作台数据。<Button kind="ghost" onClick={refresh}>重试</Button></div>}
        {page}
      </main>
      {canCreateEmployee && <NewEmployeeDialog open={newEmployee} allowedProjectIds={manageableProjectIds} onClose={() => setNewEmployee(false)} onCreated={refresh} notify={notify} />}
      {canCreateProject && newProject && <NewProjectDialog defaultPublisher={defaultPublisher} ownerIssuer={registration?.issuer} onClose={() => setNewProject(false)} onCreated={(projectId) => {
        setNewProject(false); refresh();
        location.hash = v3Link(`/p/${encodeURIComponent(projectId)}/run`);
      }} notify={notify} />}
      <Toast message={toast} />
    </div>
  );
}

function NavLink({ path, active, testId, children }: { path: string; active: boolean; testId?: string; children: ReactNode }) {
  return <a className={active ? 'v3-nav-item v3-nav-active' : 'v3-nav-item'} href={v3Link(path)}
    aria-current={active ? 'page' : undefined} data-testid={testId}>{children}</a>;
}

function NewProjectDialog({ defaultPublisher, ownerIssuer, onClose, onCreated, notify }: {
  ownerIssuer: string | undefined;
  defaultPublisher: Overview['publisher'];
  onClose: () => void; onCreated: (projectId: string) => void; notify: (message: string) => void;
}) {
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [firstOwner, setFirstOwner] = useState<FirstProjectOwner | null>(null);
  const [baseBranch, setBaseBranch] = useState('main');
  const [selectedCodeHost, setSelectedCodeHost] = useState<Overview['publisher']>();
  const codeHostKind = selectedCodeHost ?? defaultPublisher;
  const [remoteProjectRef, setRemoteProjectRef] = useState('');
  const [conventionsText, setConventionsText] = useState('');
  const { run, busy, error: actionError, clear } = useAction('接入项目失败');
  const canSubmit = Boolean(name.trim() && repoPath.trim() && (!ownerIssuer || firstOwner));
  const submit = async () => {
    if (busy || !canSubmit) return;
    await run(async () => {
      const res = await api.createProject({
        ...(ownerIssuer && firstOwner ? { firstOwner } : {}),
        name: name.trim(),
        repoPath: repoPath.trim(),
        baseBranch: baseBranch.trim() || 'main',
        ...(codeHostKind ? { codeHostKind } : {}),
        ...(remoteProjectRef.trim() ? { remoteProjectRef: remoteProjectRef.trim() } : {}),
        ...(conventionsText.trim() ? { conventionsText: conventionsText.trim() } : {}),
      });
      notify(`已接入项目 ${res.project.name}`);
      setName(''); setRepoPath(''); setRemoteProjectRef(''); setConventionsText('');
      onCreated(res.project.id);
    });
  };
  return (
    <Dialog open title="接入项目仓库" onClose={onClose} testId="new-project-dialog">
      <div className="v3-form">
        <label>项目名称<input value={name} maxLength={80} placeholder="例如 demo-project" onChange={(e) => setName(e.target.value)} /></label>
        {ownerIssuer && <FirstOwnerPicker key={ownerIssuer} issuer={ownerIssuer} onChange={setFirstOwner} />}
        <label>本地 Git 仓库路径<input value={repoPath} placeholder="/path/to/repo" onChange={(e) => setRepoPath(e.target.value)} /></label>
        <label>基线分支<input value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} /></label>
        <label>代码托管平台<select value={codeHostKind ?? ''} onChange={(e) => setSelectedCodeHost(e.target.value as typeof codeHostKind)}>
          {!defaultPublisher && <option value="">未指定</option>}
          <option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="fake">本地模拟</option>
        </select></label>
        <label>远端仓库标识（可选）<input value={remoteProjectRef} placeholder="owner/repo 或 GitLab 项目 ID" onChange={(e) => setRemoteProjectRef(e.target.value)} /></label>
        <label>项目约定（可选）<textarea rows={2} value={conventionsText} placeholder="团队代码规范、禁止事项或测试要求" onChange={(e) => setConventionsText(e.target.value)} /></label>
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={busy || !canSubmit} onClick={() => void submit()} testId="new-project-submit">接入</Button>
          <InlineError message={actionError} onRetry={!busy && canSubmit ? submit : undefined} onDismiss={clear} />
        </div>
      </div>
    </Dialog>
  );
}

function ChipCount({ value }: { value: number }) {
  return <span className="v3-count">{value}</span>;
}

export { Avatar, userStateOf };
