import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { GroupSummary, ChatSummary, ChatTurn, ChatView } from '@starmeta-ai/contracts/rd/browser';
import { ChatComposer, ChatReply, Question, useChatDraft } from './ChatComposer';
import { oidcMode, rdIdentity, type RdIdentity } from '../../rd-transport';
import { api } from '../api';
import { useProjectRegistration } from '../project/useProjectRegistration';
import { useToast } from '../ui';
import { chatApi, openChatStream } from '../chat/transport';
import type { Overview, V3Employee, V3SessionCard } from '../types';
import { useChatScroll } from './useChatScroll';
import { useShellLayout } from './useShellLayout';
import { adminLink, parseShellRoute, shellLink, type ShellRoute } from './route';
import { Av, colorOf, EmpAv, meColor, starColor, useFadeIn } from './parts';
import { GroupMain, TaskRight, useGroup } from './Group';
import { WorkdayBriefing } from './WorkdayBriefing';
import { Activity, Spark, Team } from './Workday';
import { Profile } from './Profile';
import { GrowthScope } from './EmployeeMemories';
import { EmployeeRecord, useEmployeeStats, type EmployeeRecordData } from './EmployeeRecord';

import { TaskCardMessage, cardApi } from './TaskCard';
import type { TaskCard } from '@starmeta-ai/contracts/rd/browser';
import type { Features } from './Collaboration';
import { rd, RdApiError } from '../http';
import './shell.css';
import './entry.css';
import './conversation.css';

const ProjectEntry = lazy(() => import('./ProjectEntry'));
const Brief = lazy(() => import('./Brief'));
const GroupDialog = lazy(() => import('./Collaboration').then(m => ({ default: m.GroupDialog })));
const ManualGroup = lazy(() => import('./Collaboration').then(m => ({ default: m.ManualGroup })));
const Meetings = lazy(() => import('./Collaboration').then(m => ({ default: m.Meetings })));
const Wizard = lazy(() => import('./Wizard').then(m => ({ default: m.Wizard })));
const AdminPanes = lazy(() => import('./admin/AdminPanes').then(m => ({ default: m.AdminPanes })));

const LegacyApp = lazy(() => import('../App').then((module) => ({ default: module.V3App })));

/**
 * 三栏外壳（交互依据 .local/design/ux-demo/index.html）。DOM 结构与类名和演示稿一致，样式来自 shell.css。
 * 第一个 PR：外壳、导航、主对话（接现有对话接口）、右侧占位与折叠。
 */

type Collapsed = { c1: boolean; c3: boolean };

function readCollapsed(): Collapsed {
  try {
    const value = JSON.parse(localStorage.getItem('starmate-shell-collapsed') ?? '{}') as Partial<Collapsed>;
    return { c1: value.c1 === true, c3: value.c3 === true };
  } catch { return { c1: false, c3: false }; }
}

/** 启动时应用已保存的主题（浅色 / 深色 / 跟随系统），与旧外壳共用同一个存储键。 */
function applyStoredTheme(): void {
  let stored: string | null = null;
  try { stored = localStorage.getItem('starmate-theme'); } catch { /* Fall back to the system theme. */ }
  document.documentElement.dataset.theme = stored === 'dark' || stored === 'light' ? stored
    : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function toggleTheme(): void {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('starmate-theme', next); } catch { /* Theme still applies for this page. */ }
}

export function ShellApp() {
  const [route, setRoute] = useState<ShellRoute>(() => parseShellRoute(location.hash));
  const [collapsed, setCollapsed] = useState<Collapsed>(readCollapsed);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [briefingReady, setBriefingReady] = useState(false);
  const [scopeError, setScopeError] = useState(false);
  const [identity, setIdentity] = useState<RdIdentity | undefined>();
  const [projectId, setProjectId] = useState<string>();

  useState(applyStoredTheme);
  const legacy = route.name === 'legacy';
  const registration = useProjectRegistration(legacy || (oidcMode && !identity) ? null : overview);
  const [entryHelp, setEntryHelp] = useState(false);
  const [notice, notify] = useToast();
  const navToggle = useRef<HTMLButtonElement>(null);
  const entryOpen = registration.available && (registration.open || entryHelp);
  const [wizard, setWizard] = useState(false);
  const [hireFor, setHireFor] = useState<string>();
  const [features, setFeatures] = useState<Features>();
  const [manual, setManual] = useState<GroupSummary[]>([]);
  const [groupDialog, setGroupDialog] = useState<GroupSummary | 'new'>();
  const modalTrigger = useRef<HTMLElement | null>(null);
  const closeModal = useCallback(() => {
    setWizard(false); setGroupDialog(undefined);
    const trigger = modalTrigger.current;
    modalTrigger.current = null;
    if (trigger) requestAnimationFrame(() => trigger.focus());
  }, []);
  const refreshGroups = useCallback(() => {
    void rd<{ groups: GroupSummary[] }>('/api/groups').then(v => setManual(v.groups)).catch(() => setManual([]));
  }, []);
  useEffect(() => {
    let active = true;
    void rd<Features>('/api/collaboration').then(value => { if (active) setFeatures(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  useEffect(() => { if (features?.groups) refreshGroups(); }, [features, refreshGroups, route]);
  const { sheet, narrow, show } = useShellLayout(route, wizard || Boolean(groupDialog), closeModal);
  useEffect(() => {
    if (route.name === 'group' && location.hash.startsWith('#/v3/team')) history.replaceState(history.state, '', shellLink('/g/' + encodeURIComponent(route.id)));
  }, [route]);
  const closeEntry = () => {
    setEntryHelp(false);
    registration.close();
    if (narrow) requestAnimationFrame(() => navToggle.current?.focus());
  };
  const overviewRequest = useRef<AbortController | undefined>(undefined);
  const refreshOverview = useCallback((createdId?: string) => {
    overviewRequest.current?.abort();
    const request = new AbortController();
    overviewRequest.current = request;
    void api.overview(request.signal).then(value => {
      if (request.signal.aborted) return;
      setOverview(value);
      setBriefingReady(true);
      if (createdId && value.projects?.some(item => item.id === createdId)) {
        setProjectId(createdId);
        location.hash = adminLink('project', 'run', createdId);
      }
    }).catch(() => {
      if (request.signal.aborted) return;
      setScopeError(true);
      setBriefingReady(false);
      if (oidcMode) setOverview(null);
    }).finally(() => {
      if (overviewRequest.current === request) overviewRequest.current = undefined;
    });
  }, []);
  useEffect(() => {
    const update = () => {
      const next = parseShellRoute(location.hash);
      setRoute(next);
      // A decision in a task group may have just invalidated the previous action.
      if (next.name === 'home' && route.name !== 'home' && !legacy) {
        setBriefingReady(false);
        refreshOverview();
      }
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, [legacy, route.name, refreshOverview]);
  useEffect(() => {
    if (legacy) return;
    let cancelled = false;
    refreshOverview();
    void rdIdentity().then(value => { if (!cancelled) setIdentity(value); })
      .catch(() => { if (!cancelled) setScopeError(true); });
    const timer = setInterval(() => {
      if (!overviewRequest.current) refreshOverview();
    }, oidcMode ? 5000 : 12000);
    return () => { cancelled = true; clearInterval(timer); overviewRequest.current?.abort(); };
  }, [legacy, refreshOverview]);
  const chatRequest = useRef<AbortController | undefined>(undefined);
  const refreshChats = useCallback(() => {
    chatRequest.current?.abort();
    const controller = new AbortController();
    chatRequest.current = controller;
    void chatApi.list(controller.signal).then(result => {
      if (!controller.signal.aborted) setChats(result.chats);
    }).catch(() => { if (oidcMode && !controller.signal.aborted) setChats([]); });
  }, []);
  const visibleProjects = oidcMode ? JSON.stringify(overview?.projects?.map(p=>p.id).sort()) : undefined;
  useEffect(() => {
    if (oidcMode) setChats([]);
    refreshChats();
    return () => chatRequest.current?.abort();
  }, [refreshChats,visibleProjects]);

  const toggle = (key: keyof Collapsed) => {
    if (narrow) { show(undefined); return; }
    setCollapsed((current) => {
    const next = { ...current, [key]: !current[key] };
    try { localStorage.setItem('starmate-shell-collapsed', JSON.stringify(next)); } catch { /* Layout still toggles. */ }
    return next;
    });
  };
  const projects = overview?.projects ?? [];
  const project = projects.find((item) => item.id === projectId) ?? projects[0];
  const hireProjects = projects.filter(item => (!oidcMode || overview?.manageableProjectIds?.includes(item.id)) &&
    (!hireFor || item.id === hireFor));
  const openWizard = (id?: string) => {
    modalTrigger.current = document.activeElement as HTMLElement;
    show(undefined);
    setHireFor(id);
    if (id) setProjectId(id);
    setWizard(true);
  };
  useEffect(() => {
    if (route.name !== 'admin' || (route.section === 'project' && !(route.id ?? project?.id))) return;
    const target = adminLink(route.section, route.tab, route.id ?? project?.id);
    const query = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?')) : '';
    if (target !== location.hash.split('?')[0]) history.replaceState(history.state, '', target + query);
  }, [route, project?.id]);
  // The selected project can stay unchanged when access to another one is revoked.
  const scopeKey = JSON.stringify([Boolean(overview), Boolean(overview?.preview),
    projects.map(p => p.id).sort(), [...overview?.manageableProjectIds ?? []].sort()]);
  const employees = (overview?.employees ?? []).filter((employee) => employee.state !== 'disabled');
  const profile = route.name === 'dm' ? employees.find(item => item.id === route.id) : undefined;
  const profileScope = JSON.stringify([scopeKey, profile?.id, profile?.projectIds]);
  const record = useEmployeeStats(profile?.id, profileScope);
  const groups = useMemo(() => {
    const cards = [...(overview?.sessions?.inbox ?? overview?.inbox ?? []), ...(overview?.sessions?.active ?? overview?.active ?? [])];
    const seen = new Set<string>();
    return cards.filter((card) => !seen.has(card.id) && seen.add(card.id));
  }, [overview]);
  const [chatContext, setChatContext] = useState<Pick<ChatSummary, 'id' | 'projectId'>>();
  const activeChat = route.name === 'chat'
    ? (chatContext?.id === route.id ? chatContext : chats.find(chat => chat.id === route.id)) : undefined;
  const activityProject = route.name === 'chat' ? projects.find(item => item.id === activeChat?.projectId) : project;
  const recent = overview?.sessions?.recent ?? overview?.recent ?? [];
  const activity = [...groups,...recent.filter(c=>!groups.some(g=>g.id===c.id))]
    .filter(c=>activityProject && c.projectId===activityProject.id);
  const meetingProject = route.name === 'meetings' ? projects.find(p => p.id === route.id) : undefined;
  const side = { collapsed: !narrow && collapsed.c3, onToggle: () => toggle('c3'), refreshChats, speech: Boolean(features?.speech) };
  const meName = identity?.displayName ?? (oidcMode ? '我的账号' : '本机开发会话');
  // Mount the draft only once its owner and project scope are known. A later revocation still unmounts it.
  const scopeReady = overview !== null && (!oidcMode || Boolean(identity));

  const groupProjects = !scopeReady || overview?.preview ? [] : projects.filter(p => !oidcMode || overview?.dispatchableProjectIds?.includes(p.id));
  const groupProject = groupProjects.find(p => p.id === project?.id) ?? groupProjects[0];

  const style = { '--c1': collapsed.c1 ? '40px' : '236px', '--c3': collapsed.c3 ? '40px' : '360px' } as CSSProperties;
  if (route.name === 'legacy') return <Suspense fallback={null}><LegacyApp /></Suspense>;
  return (
    <GrowthScope.Provider value={scopeReady && identity?.features?.growth && !overview?.preview
      ? { user: identity.userId, projects } : undefined}>
    <div className="sm-shell">
      <div className="shell" style={style} data-sheet={sheet} onKeyDown={event => {
        const el = event.target as HTMLElement;
        if ((event.key === 'Enter' || event.key === ' ') && el.matches('[role="button"]:not(button),[role="checkbox"]:not(input)')) {
          event.preventDefault(); el.click();
        }
      }}>
        {narrow && <header className="mobile-head"><button ref={navToggle} type="button" className="icon" aria-label="打开导航" aria-expanded={sheet === 'nav'} onClick={() => show('nav')}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M1 3h14M1 8h14M1 13h14" stroke="currentColor" strokeWidth="1.5" /></svg></button>
          <b>星伴</b>{route.name === 'brief' ? <a className="brief-home" href={shellLink('/')}>工作台</a> : <button type="button" className="icon" aria-label="打开详情" aria-expanded={sheet === 'detail'} onClick={() => show('detail')}>◫</button>}</header>}
        {sheet && <div className="modal-bg mobile-overlay" onClick={() => show(undefined)} aria-hidden="true" />}
        <NavPane collapsed={!narrow && collapsed.c1} onToggle={() => toggle('c1')} route={route} chats={chats} groups={groups}
          employees={employees} projects={projects} projectId={project?.id} meName={meName}
          projectEntry={registration.available && <button type="button" className="entry-project"
            aria-label={registration.allowed ? '接入项目' : '项目接入说明'} aria-haspopup="dialog"
            onClick={() => { show(undefined); if (registration.allowed) registration.show(); else setEntryHelp(true); }}>
            <span aria-hidden="true">{registration.allowed ? '＋' : 'ⓘ'}</span>{registration.allowed ? '接入项目' : '项目接入'}
          </button>}
          manual={manual} meetings={Boolean(features?.meetings)} createGroup={features?.groups && groupProject ? () => { modalTrigger.current = document.activeElement as HTMLElement; show(undefined); setGroupDialog('new'); } : undefined}
          onNewEmployee={!oidcMode || (overview?.manageableProjectIds?.length ?? 0) > 0 ? () => openWizard() : undefined} />
        {route.name === 'brief' ? <Suspense fallback={<div className="pane mainpane empty" role="status">正在读取工作记录…</div>}>
          <Brief id={route.id} overview={overview} suspended={!!sheet || wizard || !!groupDialog || entryOpen} />
        </Suspense> : route.name === 'discussion' ? <ManualGroup key={JSON.stringify([identity?.userId, route.id])} id={route.id} employees={employees}
          groupProjects={groupProjects} meetings={Boolean(features?.meetings)} userId={identity?.userId ?? 'local'} edit={setGroupDialog} {...side} /> :
          route.name === 'meetings' ? (meetingProject ? <Meetings key={meetingProject.id} project={meetingProject} {...side} /> : <main className="pane mainpane"><div className="empty">{overview ? '项目不可见' : '正在读取…'}</div></main>) :
          route.name === 'admin' ? <AdminPanes key={[route.section,route.id ?? project?.id,route.tab,scopeKey].join('/')} section={route.section}
          tab={route.tab} projectId={route.id ?? project?.id} onHire={openWizard} overview={overview} identity={identity} onChanged={() => refreshOverview()}
          collapsed={!narrow && collapsed.c3} onToggle={() => toggle('c3')} /> : route.name === 'group' ? <GroupPanes speech={Boolean(features?.speech)} key={JSON.stringify([identity?.userId, route.id])} id={route.id} meName={identity?.displayName ?? '我'} employees={employees} collapsed={!narrow && collapsed.c3} onToggle={() => toggle('c3')} />
          : <>
            {!scopeReady ? <main className="pane mainpane"><div className="empty" role="status">
              {scopeError ? <>暂时无法读取账号或项目。<button type="button" className="btn" onClick={() => location.reload()}>重新加载</button></> : '正在读取工作台…'}
            </div></main> : route.name === 'dm' ? <DmMain key={JSON.stringify([identity?.userId, profileScope])} record={record} speech={Boolean(features?.speech)} employee={profile} chats={chats} onChatsChanged={refreshChats} />
              : <MainPane key={JSON.stringify([identity?.userId, scopeKey])} speech={Boolean(features?.speech)} employees={employees} route={route} chats={chats} projectName={project?.name} projectId={project?.id}
                projectNames={Object.fromEntries(projects.map((item) => [item.id, item.name]))}
                briefing={route.name==='home' && briefingReady && project && overview &&
                  <WorkdayBriefing key={project.id} projectId={project.id} overview={overview}/>}
                onProjectChange={setProjectId} onChatContext={setChatContext}
                onChatsChanged={refreshChats} />}
            <RightPane items={activity} projectName={activityProject?.name} collapsed={!narrow && collapsed.c3} onToggle={() => toggle('c3')} employees={employees.slice(0, 3)}
              key={'profile:' + profileScope} profile={profile} record={record}
              canManage={Boolean(profile && (!oidcMode || profile.projectIds?.some(id => overview?.manageableProjectIds?.includes(id))))} />
          </>}
      </div>
      {entryOpen && <Suspense fallback={<span role="status">正在打开项目接入…</span>}>
        <ProjectEntry key={identity?.userId} registration={registration} onClose={closeEntry} notify={notify}
          onCreated={id => { closeEntry(); refreshOverview(id); }} />
      </Suspense>}
      {notice && <div className="entry-notice" role="status">{notice}</div>}
      {groupDialog && groupProject && <GroupDialog key={identity?.userId} userId={identity?.userId ?? 'local'} research={Boolean(features?.research)} projects={groupProjects} employees={employees} projectId={groupProject.id} group={groupDialog === 'new' ? undefined : groupDialog}
        close={closeModal} saved={value => { closeModal(); refreshGroups(); location.hash = shellLink('/groups/' + encodeURIComponent(value.id)); }} />}
      {wizard && (!hireFor || hireProjects.length > 0) && <Wizard projects={hireProjects} onClose={closeModal}
        onCreated={(employee) => { setWizard(false); refreshOverview(); location.hash = shellLink('/dm/' + encodeURIComponent(employee.id)); }} />}
    </div>
    </GrowthScope.Provider>
  );
}

function NavPane({ projectEntry, manual, createGroup, meetings, collapsed, onToggle, route, chats, groups, employees, projects, projectId, meName, onNewEmployee }: {
  projectEntry: ReactNode; manual: GroupSummary[]; createGroup: (() => void) | undefined; meetings: boolean;
  collapsed: boolean; onToggle: () => void; route: ShellRoute; chats: ChatSummary[]; groups: V3SessionCard[];
  employees: V3Employee[]; projects: NonNullable<Overview['projects']>; projectId?: string | undefined; meName: string; onNewEmployee?: (() => void) | undefined;
}) {
  const go = (path: string) => { location.hash = shellLink(path); };
  return (
    <aside aria-label="工作台导航" className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开导航" onClick={onToggle}>☰</button></div>
      <div className="brand"><b><Spark/>星伴</b><button type="button" className="icon" title="收起" onClick={onToggle}>⟨</button></div>
      <button type="button" className="newchat" onClick={() => go('/')}>＋ 新对话</button>
      <div className="entry-actions">
        <button type="button" className="work-story" aria-current={route.name === 'brief' ? 'page' : undefined} onClick={() => go('/brief')}><span aria-hidden="true">▷</span> 工作回放</button>
        {projectEntry}
      </div>
      <div className="pb" style={{ padding: '0 0 12px' }}>
        <div className="sect"><span>对话</span></div>
        {route.name === 'home' && <div className="li on"><span className="t">新对话</span></div>}
        {chats.filter((chat) => !chat.employeeId).map((chat) => (
          <div key={chat.id} className={route.name === 'chat' && route.id === chat.id ? 'li on' : 'li'} role="button" tabIndex={0} onClick={() => go('/chat/' + encodeURIComponent(chat.id))}>
            <span className="t" title={chat.title}>{chat.title}</span>{chat.title==='新对话' && Number.isFinite(Date.parse(chat.createdAt)) && <small className="untitled-time">{new Date(chat.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}</small>}
          </div>
        ))}
        <div className="sect"><span>群组</span><button type="button" className="icon" title="新建群组" style={{ width: 20, height: 20, fontSize: 13 }} disabled={!createGroup} onClick={createGroup}>＋</button></div>
        {manual.map(row => <div key={row.id} className={route.name === 'discussion' && route.id === row.id ? 'li on' : 'li'} role="button" tabIndex={0}
          onClick={() => go('/groups/' + encodeURIComponent(row.id))}><span className="grp">#</span><span className="t">{row.name}</span></div>)}
        {groups.map((card) => (
          <div key={card.id} className={route.name === 'group' && route.id === card.id ? 'li on' : 'li'} role="button" tabIndex={0} onClick={() => go('/g/' + encodeURIComponent(card.id))}>
            <span className="grp">⚡</span><span className="t">{card.title}</span>
          </div>
        ))}
        <div className="sect"><span>员工</span>{onNewEmployee && <button type="button" className="icon" title="新建员工" style={{ width: 20, height: 20, fontSize: 13 }} onClick={onNewEmployee}>＋</button>}</div>
        {employees.map((employee) => (
          <div key={employee.id} className={route.name === 'dm' && route.id === employee.id ? 'li on' : 'li'} role="button" tabIndex={0} onClick={() => go('/dm/' + encodeURIComponent(employee.id))}>
            <Av name={employee.name} color={colorOf(employee)} /><span className="t">{employee.name}</span>
          </div>
        ))}
        <div className="sect"><span>项目</span></div>
        {projects.map(item => <div key={item.id} title={item.name}
          className={'li' + (route.name === 'admin' && route.section === 'project' && (route.id ?? projectId) === item.id ? ' on' : '')}
          role="button" tabIndex={0} onClick={() => { location.hash = adminLink('project', 'overview', item.id); }}>
          <span className="grp" aria-hidden="true">⌂</span><span className="t">{item.name}</span>
        </div>)}
        {meetings && projectId && <div className={'li' + (route.name === 'meetings' ? ' on' : '')} role="button" tabIndex={0} onClick={() => go('/meetings/' + encodeURIComponent(projectId))}>
          <span className="grp">◉</span><span className="t">会议纪要</span></div>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderTop: '1px solid var(--line)' }}>
        <Av name={meName} color={meColor} /><span style={{ flex: 1, fontSize: 13, cursor: 'pointer' }} title="设置与管理" role="button" tabIndex={0} onClick={() => { location.hash = adminLink('settings', 'account'); }}>{meName}</span>
        <button type="button" className="icon" onClick={toggleTheme} title="深色">◐</button>
      </div>
    </aside>
  );
}
function MainPane({ speech, briefing, employees, route, chats, projectName, projectId, projectNames, onProjectChange, onChatContext, onChatsChanged }: {
  speech: boolean; briefing: ReactNode;
  employees: V3Employee[]; route: ShellRoute; chats: ChatSummary[]; projectName?: string | undefined; projectId?: string | undefined; projectNames: Record<string, string>;
  onProjectChange: (id: string) => void; onChatContext: (chat: Pick<ChatSummary, 'id' | 'projectId'> | undefined) => void; onChatsChanged: () => void;
}) {
  const chatId = route.name === 'chat' ? route.id : undefined;
  const [card, setCard] = useState<TaskCard>();
  const [cardError, setCardError] = useState('');
  const draft = useChatDraft(chatId ? 'chat:' + chatId : 'new');
  const [connection, setConnection] = useState<'ready' | 'retrying' | 'unavailable'>('ready');
  const currentChat = useRef(chatId);
  currentChat.current = chatId;
  useEffect(() => {
    setCardError('');
    if (!chatId) { setCard(undefined); return; }
    const controller = new AbortController();
    void cardApi.latest(chatId, controller.signal).then(value => { if (!controller.signal.aborted) setCard(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted && !(error instanceof RdApiError && [404,422].includes(error.status))) setCardError('读取任务卡失败'); });
    return () => controller.abort();
  }, [chatId]);
  const visibleCard = card && card.chatId === chatId && (!oidcMode || Object.hasOwn(projectNames,card.projectId)) ? card : undefined;
  const [view, setView] = useState<ChatView>();
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setView(undefined); setConnection('ready');
    if (!chatId) return;
    const controller = new AbortController();
    openChatStream(chatId, controller.signal, {
      snapshot: next => { if (!controller.signal.aborted) { setConnection('ready'); setView(next); onChatContext({id:next.chat.id,projectId:next.chat.projectId}); } },
      turn: (turn: ChatTurn) => setView((current) => {
        if (!current || current.chat.id !== chatId) return current;
        const turns = current.turns.some((item) => item.id === turn.id) ? current.turns.map((item) => item.id === turn.id ? turn : item) : [...current.turns, turn];
        return { ...current, turns };
      }),
      disconnected: error => {
        if (controller.signal.aborted) return;
        if (error !== undefined) { setView(undefined); setCard(undefined); onChatContext(undefined); }
        setConnection(error === undefined ? 'retrying' : 'unavailable');
      },
    });
    return () => { controller.abort(); onChatContext(undefined); };
  }, [chatId, onChatContext]);

  const boundProject = chatId ? (view?.chat.id === chatId ? view.chat.projectId : chats.find(c => c.id === chatId)?.projectId) : projectId;
  const activeView = view?.chat.id === chatId ? view : undefined;
  const running = activeView?.turns.find(t => t.state === 'running');
  const showIntro = route.name === 'home' || (route.name === 'chat' && activeView?.turns.length === 0 && !visibleCard);
  const scroll = useChatScroll(chatId, route.name === 'chat' && !showIntro);
  const generate = async (text?: string, designFirst = false, fromComposer?: string) => {
    if (sending || running || connection === 'unavailable') return;
    if (!boundProject) { setCardError('先选择项目'); return; }
    if (!text && !view?.turns.some(turn => turn.state === 'completed')) { setCardError('先说说要做什么，或者写成 /do <需求描述>'); return; }
    setSending(true); setCardError('');
    try {
      const id = chatId ?? (await chatApi.create(boundProject)).id;
      const next = await cardApi.generate(id, text, designFirst);
      if (currentChat.current !== chatId) return;
      setCard(next);
      if (fromComposer) draft.clearSent(fromComposer);
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } catch (error) { if (currentChat.current === chatId) setCardError(error instanceof Error ? error.message : '整理失败'); } finally { setSending(false); }
  };
  const send = async () => {
    const text = draft.value.trim();
    if (!text || sending || running || connection === 'unavailable') return;
    if (/^\/do(?:\s|$)/iu.test(text)) { await generate(text.slice(3).trim() || undefined, false, text); return; }
    setSending(true);
    try {
      const id = chatId ?? (await chatApi.create(projectId)).id;
      if (/^\/review(?:\s|$)/iu.test(text)) await cardApi.review(id, text);
      else await chatApi.send(id, text);
      draft.clearSent(text);
      scroll.latest();
      if (currentChat.current !== chatId) { onChatsChanged(); return; }
      setCardError('');
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } catch (problem) { if (currentChat.current === chatId) setCardError(problem instanceof Error ? problem.message : '发送失败，请重试'); } finally { setSending(false); }
  };
  const boundName = boundProject ? projectNames[boundProject] ?? (!chatId ? projectName : undefined) : undefined;
  const composer = (placeholder: string, big: boolean) => <>
    <ChatComposer key={chatId ?? 'new'} draft={draft} placeholder={placeholder} speech={speech} big={big}
      busy={sending} send={() => void send()} chatId={chatId} running={running} unavailable={connection === 'unavailable'}>
      {!chatId && (projectId ? <select className="bind project-choice" aria-label="新对话关联项目" title={projectName}
        value={projectId} disabled={sending} onChange={event => { setCardError(''); onProjectChange(event.target.value); }}>
        {Object.entries(projectNames).map(([id, name]) => <option key={id} value={id}>{'⌂ ' + name}</option>)}
      </select> : <span className="bind">未绑定项目</span>)}
    </ChatComposer>
    {cardError && <div className="hint" role="alert">{cardError}</div>}
  </>;

  if (showIntro) {
    return (
      <main className="pane mainpane" data-project={projectId}>
        <div style={{ flex: 1, overflow: 'auto' }}>
          <div className="hero work-welcome"><Spark/><h1>今天要做什么？</h1><p>说说业务需求，和研发团队一起把它交付。</p></div>
          <div className="composer-wrap">
            {composer('描述需求、贴一段报错，或者聊聊想法…', true)}
            <div className="work-actions">
              {([['/do ','整理成任务'],['/review ','评审 PR']] as const).map(([command,label])=>
                <button type="button" key={command} disabled={!boundProject || sending} onClick={() => draft.command(command)}><code>{command.trim()}</code>{label}</button>)}
            </div>
            {briefing}
            <Team employees={employees} projectId={boundProject??undefined}/>
          </div>
        </div>
      </main>
    );
  }
  if (route.name === 'chat') {
    const title = !activeView?.turns.length && visibleCard?.title ? visibleCard.title
      : activeView?.chat.title ?? chats.find((chat) => chat.id === route.id)?.title ?? '对话';
    return (
      <main className="pane mainpane">
        <div className="main-head chat-heading"><div className="title"><h1><b className="conversation-title" title={title}>{title}</b></h1></div><span className="bind">{`⌂ ${boundName ?? '未绑定项目'}`}</span></div>
        <div className="thread" ref={scroll.ref} role="region" aria-label="对话记录" tabIndex={0}><div className="thread-inner">
          {connection === 'retrying' && <div role="status" className="sys">当前对话已断开，正在重新连接。</div>}
          {connection === 'unavailable' && <div role="status" className="sys">当前对话已不可用，请刷新后核对访问权限。</div>}
          {(activeView?.turns ?? []).map((turn) => <Turn key={turn.id} turn={turn} draft={draft} />)}
          {connection !== 'unavailable' && visibleCard && <TaskCardMessage key={visibleCard.id} card={visibleCard} employees={employees} onUpdate={setCard}
            onRetry={() => void generate(visibleCard.requestText ?? undefined, visibleCard.paused?.designFirst)} />}
          {connection !== 'unavailable' && !visibleCard && boundProject && (view?.turns.filter(t => t.state === 'completed').length ?? 0) >= 2 && view?.turns.at(-1)?.state === 'completed' &&
            <div className="quick"><button type="button" disabled={sending} onClick={() => void generate()}>整理成任务</button></div>}
          {sending && <div className="sys" role="status">…</div>}
        </div></div>
        <div className="composer-wrap chat-footer">
          {scroll.away && <button className="to-latest" type="button" onClick={scroll.latest}>↓ 回到最新</button>}
          {composer('继续聊，或者让我整理成任务…', false)}
        </div>
      </main>
    );
  }
  return (
    <main className="pane mainpane">
      <div className="thread"><div className="thread-inner"><div className="sys">暂时无法打开此工作项，请返回工作台。</div></div></div>
    </main>
  );
}

function Turn({ turn, draft }: { turn: ChatTurn; draft: ReturnType<typeof useChatDraft> }) {
  return <>
    <div className="m me"><Question text={turn.text} /></div>
    <div className="m"><Av name="星伴" color={starColor} lg /><div className="body"><div className="who">星伴<small>助手</small></div><ChatReply turn={turn} draft={draft} />
      {turn.reviewTaskId && <div className="card blue"><a className="btn ink" href={shellLink('/g/' + encodeURIComponent(turn.reviewTaskId))}>进入任务群</a></div>}</div></div>
  </>;
}

function FadePb({ fadeKey, children }: { fadeKey: string; children: ReactNode }) {
  const fade = useFadeIn(fadeKey);
  return <div className={fade.className ? 'pb ' + fade.className : 'pb'} onAnimationEnd={(event) => { if (event.target === event.currentTarget) fade.onAnimationEnd(); }}>{children}</div>;
}

function GroupPanes({ id, employees, collapsed, onToggle, meName, speech }: { speech: boolean; id: string; employees: V3Employee[]; collapsed: boolean; onToggle: () => void; meName: string }) {
  const group = useGroup(id);
  const card = group.session?.session.taskCard;
  const buildId = card?.stage === 'design' ? card.buildTaskId : null;
  const pane = { employees, collapsed, onToggle, conversation: group };
  return <><GroupMain speech={speech} group={group} employees={employees} meName={meName} />{buildId
    ? <ContinuedTaskRight key={buildId} id={buildId} {...pane} /> : <TaskRight group={group} {...pane} />}</>;
}

function ContinuedTaskRight({ id, ...pane }: { id: string; conversation: ReturnType<typeof useGroup>; employees: V3Employee[]; collapsed: boolean; onToggle: () => void }) {
  return <TaskRight group={useGroup(id)} {...pane} />;
}

function DmMain({ speech, employee, chats, onChatsChanged, record }: { record: EmployeeRecordData; speech:boolean; employee: V3Employee | undefined; chats: ChatSummary[]; onChatsChanged: () => void }) {
  const existing = employee ? chats.find((chat) => chat.employeeId === employee.id) : undefined;
  const draft = useChatDraft('dm:' + employee?.id);
  const [showRecord, setShowRecord] = useState(false);
  const [sendError, setSendError] = useState(false);
  const [connection, setConnection] = useState<'ready' | 'retrying' | 'unavailable'>('ready');
  const [view, setView] = useState<ChatView>();
  const [sending, setSending] = useState(false);
  useEffect(() => {
    setView(undefined); setConnection('ready');
    if (!existing) return;
    const controller = new AbortController();
    openChatStream(existing.id, controller.signal, {
      snapshot: next => { if (!controller.signal.aborted) { setConnection('ready'); setView(next); } },
      turn: (turn: ChatTurn) => setView((current) => current && { ...current, turns: current.turns.some((item) => item.id === turn.id) ? current.turns.map((item) => item.id === turn.id ? turn : item) : [...current.turns, turn] }),
      disconnected: error => {
        if (controller.signal.aborted) return;
        if (error !== undefined) setView(undefined);
        setConnection(error === undefined ? 'retrying' : 'unavailable');
      },
    });
    return () => controller.abort();
  }, [existing?.id]);
  const hasTurns = Boolean(view?.turns.length);
  const running = view?.turns.find(t => t.state === 'running');
  const showMessages = hasTurns && !showRecord;
  const scroll = useChatScroll(existing?.id, showMessages);
  if (!employee) return <main className="pane mainpane employee-conversation"><div className="thread"><div className="thread-inner"><div className="sys">员工不存在或你没有权限查看。</div></div></div></main>;
  const send = async () => {
    const text = draft.value.trim();
    if (!text || sending || running || connection === 'unavailable') return;
    setSending(true); setSendError(false);
    try {
      const id = existing?.id ?? (await chatApi.create(undefined, employee.id)).id;
      await chatApi.send(id, text);
      draft.clearSent(text);
      scroll.latest();
      setShowRecord(false);
      onChatsChanged();
    } catch { setSendError(true); } finally { setSending(false); }
  };
  return (
    <main className="pane mainpane employee-conversation">
      <div className="main-head"><EmpAv employee={employee} lg /><div className="title"><h1><b>{employee.name}</b></h1>
        <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{employee.skillLabel ?? ''}{employee.responsibility ? ` · ${employee.responsibility}` : ''} · 私聊 · 只读讨论</div></div>
        {hasTurns && record.stats && (record.stats.recent.length > 0 || !!record.stats.evaluations?.items.length) &&
          <button type="button" className="btn sm" aria-pressed={showRecord} onClick={() => setShowRecord(value => !value)}>{showRecord ? '回到对话' : '工作记录'}</button>}</div>
      <div className="thread" ref={scroll.ref} role="region" aria-label="私聊记录" tabIndex={0}><div className="thread-inner">
        {connection === 'retrying' && <div role="status" className="sys">当前对话已断开，正在重新连接。</div>}
        {connection === 'unavailable' && <div role="status" className="sys">当前对话已不可用，请刷新后核对访问权限。</div>}
        {!showMessages && (!existing || view) && <>
          <div className="sys">{`和${employee.name}的单独对话 · 私聊只读，不会修改代码或执行命令`}</div>
          {record.stats && <EmployeeRecord stats={record.stats} />}
        </>}
        {showMessages && (view?.turns ?? []).map((turn) => <Fragment key={turn.id}>
          <div className="m me"><Question text={turn.text} /></div>
          <div className="m"><EmpAv employee={employee} lg /><div className="body"><div className="who">{employee.name}<small>{employee.skillLabel ?? ''}</small></div>
            <ChatReply turn={turn} draft={draft} /></div></div>
        </Fragment>)}
      </div></div>
      {sendError && <div role="alert" className="sys">未确认发送成功，请先核对对话。输入内容已保留。</div>}
      <div className="composer-wrap chat-footer">
        {scroll.away && <button className="to-latest" type="button" onClick={scroll.latest}>↓ 回到最新</button>}
        <ChatComposer draft={draft} placeholder={`和${employee.name}单独聊…`} privateChat speech={speech}
          busy={sending} send={() => void send()} chatId={existing?.id} running={running} unavailable={connection === 'unavailable'} />
      </div>
    </main>
  );
}

function RightPane({ items, projectName, collapsed, onToggle, employees, profile, canManage = false, record }: { record: EmployeeRecordData; items:V3SessionCard[]; projectName:string|undefined; collapsed: boolean; onToggle: () => void; employees: V3Employee[]; profile?: V3Employee | undefined; canManage?: boolean }) {
  if (profile) return (
    <section aria-label="员工档案" className={collapsed ? 'pane employee-profile collapsed' : 'pane employee-profile'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button><div className="rail-stack"><span><EmpAv employee={profile} /></span></div></div>
      <div className="ph"><h2>员工档案</h2><button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey={'profile:' + profile.id}><Profile key={profile.id} employee={profile} record={record} canManage={canManage} /></FadePb>
    </section>
  );
  return (
    <section aria-label="工作动态" className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button>
        <div className="rail-stack">{employees.map((employee) => <span key={employee.id}><Av name={employee.name} color={colorOf(employee)} /></span>)}</div></div>
      <div className="ph"><h2>工作动态</h2><button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey={projectName??'empty'}>
        <Activity items={items} project={projectName} />
      </FadePb>
    </section>
  );
}
