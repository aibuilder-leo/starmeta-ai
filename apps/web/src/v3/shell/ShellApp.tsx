import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { analysisThenBuild, requestsLatestBranch, TASK_CARD_QUESTION_LIMIT, type GroupSummary, type ChatSummary, type ChatTurn, type ChatView } from '@starmeta-ai/contracts/rd/browser';
import { ProjectDraft } from './ProjectDraft';
import { DraftActivity, DraftProgress, DraftShelf, useDraftActivity, useDrafts } from './DraftActivity';
import { DraftMode, suggestedMode, useDraftMode } from './DraftMode';
import { ChatComposer, ChatReply, Question, useChatDraft } from './ChatComposer';
import { useAutoTeam, type TeamAccess } from './AutoTeam';
import { oidcMode, rdIdentity, type RdIdentity } from '../../rd-transport';
import { api } from '../api';
import { useProjectRegistration } from '../project/useProjectRegistration';
import { useToast } from '../ui';
import { TrashIcon } from '../icons';
import { DeleteChatDialog } from './DeleteChatDialog';
import { chatApi, openChatStream } from '../chat/transport';
import type { Overview, Project, V3Employee, V3SessionCard } from '../types';
import { useChatScroll } from './useChatScroll';
import { useShellLayout } from './useShellLayout';
import { adminLink, parseShellRoute, shellLink, type ShellRoute } from './route';
import { AssistantMark, Av, EmpAv, meColor, useFadeIn } from './parts';
import { GroupMain, TaskRight, useGroup } from './Group';
import { WorkspaceIcon } from './WorkspaceIcon';
import { callToAction, myInbox, taskLink, WorkdayBriefing } from './WorkdayBriefing';
import { ScenarioBoard } from './ScenarioBoard';
import { ExplorationPage } from '../exploration/ExplorationPage';
import type { DiscoveryDraft } from '../assistant/Intake';
import { AssistantNav, AssistantScope, AssistantSurface } from '../assistant/Entry';
import { GoalHandoff, GoalNav, GoalSurface, type Seed } from '../goals/Entry';
import { Daybreak, StarMark } from './Brand';
import { Activity, Today, Team } from './Workday';
import { Profile } from './Profile';
import { employeeGroups, projectCountLabel } from '../employee/assignments';
import { GrowthScope } from './MemoryReview';
import { EmployeeRecord, useEmployeeStats, type EmployeeRecordData } from './EmployeeRecord';

import { TaskCardMessage, cardApi } from './TaskCard';
import type { TaskCard } from '@starmeta-ai/contracts/rd/browser';
import type { Features } from './Collaboration';
import { rd, RdApiError } from '../http';
import './shell.css';
import './entry.css';
import './conversation.css';
import './workspace.css';
import './visual-refresh.css';

const ProjectEntry = lazy(() => import('./ProjectEntry'));
const DiscoveryPage = lazy(() => import('../exploration/DiscoveryPage'));
const Brief = lazy(() => import('./Brief'));
const GroupDialog = lazy(() => import('./GroupDialog'));
const ManualGroup = lazy(() => import('./Collaboration').then(m => ({ default: m.ManualGroup })));
const Meetings = lazy(() => import('./Collaboration').then(m => ({ default: m.Meetings })));
const Wizard = lazy(() => import('./Wizard').then(m => ({ default: m.Wizard })));
const AdminPanes = lazy(() => import('./admin/AdminPanes').then(m => ({ default: m.AdminPanes })));

const LegacyApp = lazy(() => import('../App').then((module) => ({ default: module.V3App })));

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
  const [routeHash, setRouteHash] = useState(() => location.hash);
  const route = useMemo(() => parseShellRoute(routeHash), [routeHash]);
  const [activityOpen, setActivityOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Collapsed>(readCollapsed);
  // A review link reveals this delivery without changing the user's saved column layout.
  const [foldedReview, setFoldedReview] = useState<ShellRoute>();
  const reviewLink = route.name === 'group' && !!route.delivery;
  const rightCollapsed = reviewLink ? foldedReview === route : collapsed.c3;
  const [overview, setOverview] = useState<Overview | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [deleting, setDeleting] = useState<ChatSummary>();
  const [removed, setRemoved] = useState<Pick<ChatSummary, 'id' | 'employeeId'>>();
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
  // A suggested demand stays in memory only, until the matching group composer takes it.
  const [suggestion, setSuggestion] = useState<{ userId: string; id: string; text: string }>();
  const userId = identity?.userId ?? 'local';
  const takeSuggestion = useCallback(() => setSuggestion(undefined), []);
  const modalTrigger = useRef<HTMLElement | null>(null);
  const closeModal = useCallback(() => {
    setWizard(false); setGroupDialog(undefined);
    const trigger = modalTrigger.current;
    modalTrigger.current = null;
    if (trigger) requestAnimationFrame(() => trigger.focus());
  }, []);
  const groupRequest = useRef<AbortController | undefined>(undefined);
  const refreshGroups = useCallback(() => {
    groupRequest.current?.abort();
    const request = new AbortController();
    groupRequest.current = request;
    void rd<{ groups: GroupSummary[] }>('/api/groups', { signal: request.signal })
      .then(v => { if (!request.signal.aborted) setManual(v.groups.filter(row => !row.archived)); })
      .catch(() => { if (!request.signal.aborted) setManual([]); });
  }, []);
  useEffect(() => {
    let active = true;
    void rd<Features>('/api/collaboration').then(value => { if (active) setFeatures(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!features?.groups) return;
    refreshGroups();
    const timer = window.setInterval(() => { if (!document.hidden) refreshGroups(); }, 60_000);
    window.addEventListener('focus', refreshGroups);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshGroups);
      groupRequest.current?.abort();
    };
  }, [features?.groups, refreshGroups, route, userId]);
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
    return api.overview(request.signal).then(value => {
      if (request.signal.aborted) return false;
      setOverview(value);
      setBriefingReady(true);
      if (createdId && value.projects?.some(item => item.id === createdId)) {
        setProjectId(createdId);
        location.hash = adminLink('project', 'run', createdId);
      }
      return !value.employeesFailed;
    }).catch(() => {
      if (request.signal.aborted) return false;
      setScopeError(true);
      setBriefingReady(false);
      if (oidcMode) setOverview(null);
      return false;
    }).finally(() => {
      if (overviewRequest.current === request) overviewRequest.current = undefined;
    });
  }, []);
  const syncRoute = useCallback(() => {
    setRouteHash(location.hash);
    // A decision in a task group may have just invalidated the previous action.
    if (parseShellRoute(location.hash).name === 'home' && route.name !== 'home' && !legacy) {
      setBriefingReady(false);
      refreshOverview();
    }
  }, [legacy, route.name, refreshOverview]);
  useEffect(() => {
    window.addEventListener('hashchange', syncRoute);
    return () => window.removeEventListener('hashchange', syncRoute);
  }, [syncRoute]);
  const go = (path: string) => {
    location.hash = shellLink(path);
    // Change the composer scope in the click itself. A fast send can beat hashchange.
    syncRoute();
    if (narrow) show(undefined);
  };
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
  const [chatContext, setChatContext] = useState<Pick<ChatSummary, 'id' | 'projectId'>>();
  const activeChat = route.name === 'chat'
    ? (chatContext?.id === route.id ? chatContext : chats.find(chat => chat.id === route.id)) : undefined;
  // Explicit project pages own the current scope, including on reload and back/forward.
  // Never fall back to a different project's meetings while the route is inaccessible.
  const routeProjectId = route.name === 'meetings' || route.name === 'explore' || (route.name === 'admin' && route.section === 'project')
    ? route.id : activeChat?.projectId;
  const project = routeProjectId ? projects.find(p => p.id === routeProjectId)
    : projects.find(p => p.id === projectId) ?? projects[0];
  useEffect(() => {
    if (routeProjectId && routeProjectId === project?.id) setProjectId(routeProjectId);
  }, [routeProjectId, project?.id]);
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
  const employees = (overview?.employees ?? []).filter(employee => employee.state !== 'disabled' || employee.canManage);
  const profile = route.name === 'dm' ? employees.find(item => item.id === route.id) : undefined;
  const profileScope = JSON.stringify([scopeKey, profile?.id, profile?.projectIds, profile?.canChat, profile?.canManage]);
  const drafts = useDraftActivity(JSON.stringify([userId,scopeKey]),route.name === 'chat' ? route.id : undefined,removed,notify);
  useLayoutEffect(()=>{
    if (!overview?.employeesFailed) drafts.memory.pruneEmployees(new Set(employees.filter(e=>e.canChat!==false).map(e=>e.id)));
  },[overview, drafts.memory]);
  const groups = useMemo(() => {
    const cards = [...(overview?.sessions?.inbox ?? overview?.inbox ?? []), ...(overview?.sessions?.active ?? overview?.active ?? [])];
    const visible = new Set(overview?.projects?.map(project => project.id));
    const seen = new Set<string>();
    return cards.filter(card => (!card.projectId || visible.has(card.projectId)) && !seen.has(card.id) && seen.add(card.id));
  }, [overview]);
  const activityProject = route.name === 'chat' ? projects.find(item => item.id === activeChat?.projectId) : project;
  const recent = overview?.sessions?.recent ?? overview?.recent ?? [];
  // Refresh the record on task transitions without remounting the private composer and losing its draft.
  const profileTasks = profile && [...groups, ...recent]
    .filter(card => (card.employeeId ?? card.employee?.id) === profile.id)
    .map(card => [card.id, card.state]);
  const record = useEmployeeStats(profile?.id, JSON.stringify([profileScope, profile?.state, profileTasks]));
  const activity = [...groups,...recent.filter(c=>!groups.some(g=>g.id===c.id))]
    .filter(c=>activityProject && c.projectId===activityProject.id);
  const meetingProject = route.name === 'meetings' ? projects.find(p => p.id === route.id) : undefined;
  const side = { collapsed: !narrow && collapsed.c3, onToggle: () => toggle('c3'), refreshChats, speech: Boolean(features?.speech) };
  const meName = identity?.displayName ?? (oidcMode ? '我的账号' : '本机开发会话');
  // Mount the draft only once its owner and project scope are known. A later revocation still unmounts it.
  const scopeReady = overview !== null && (!oidcMode || Boolean(identity));
  let wpsMeeting: 'grant' | 'entry' | undefined;
  if (oidcMode && identity && !overview?.preview) {
    if (identity.provider !== 'wps') wpsMeeting = 'entry';
    else if (window.isSecureContext && location.protocol === 'https:') wpsMeeting = 'grant';
  }

  const onRemove = scopeReady && !overview?.preview ? setDeleting : undefined;
  const onRemoved = (chat: ChatSummary) => {
    setDeleting(undefined);
    setRemoved({id: chat.id, employeeId: chat.employeeId});
    setChats(previous => previous.filter(item => item.id !== chat.id));
    const current = parseShellRoute(location.hash);
    if (current.name === 'chat' && current.id === chat.id) {
      location.replace(shellLink('/'));
      syncRoute();
    }
    refreshChats();
    notify(chat.employeeId ? '已删除私聊记录' : '已删除对话');
  };

  const groupProjects = !scopeReady || overview?.preview ? [] : projects.filter(p => !oidcMode || overview?.dispatchableProjectIds?.includes(p.id));
  const groupProject = groupProjects.find(p => p.id === project?.id) ?? groupProjects[0];
  const teamAccess = { projects: features?.groups ? groupProjects : [], refresh: refreshGroups };

  const conversations = route.name === 'home' || route.name === 'chat';
  const intakeProject = scopeReady && !overview?.preview && project && overview?.intakeProjectIds?.includes(project.id) ? project : null;
  const exploreProjects = scopeReady && !overview?.preview ? projects.filter(p => overview?.explorationProjectIds?.includes(p.id)) : [];
  const discovery = scopeReady && !overview?.preview && !!overview?.discovery;
  const goals = scopeReady && !overview?.preview && !!overview?.goals;
  const [goalDraft,delegate] = useState<{scope:string;seed:Seed}>();
  const goalScope = JSON.stringify([userId,scopeKey,goals]);
  const seed = route.name==='goals' && route.id==='new' && goalDraft?.scope===goalScope ? goalDraft.seed : undefined;
  useEffect(()=>{ if (!seed) delegate(undefined); },[seed]);
  const discoveryScope = JSON.stringify([userId, scopeKey, discovery, overview?.personalAgent]);
  const [handoff, setHandoff] = useState<{ scope: string; draft: DiscoveryDraft }>();
  // No project evidence in URLs or browser storage. Discard the draft on navigation or a scope change.
  const assistantDraft = route.name === 'assistant' && route.id === 'new' && !route.task && handoff?.scope === discoveryScope
    ? handoff.draft : undefined;
  useEffect(() => { if (!assistantDraft) setHandoff(undefined); }, [assistantDraft]);
  const discussion = route.name==='discussion';
  const reading = !narrow && (conversations && !activityOpen || discussion && !membersOpen);
  const inbox = useMemo(() => scopeReady && briefingReady && overview ? myInbox(overview) : [], [scopeReady, briefingReady, overview]);
  const style = { '--c1': collapsed.c1 ? '48px' : 'clamp(202px, 21vw, 252px)', '--c3': reading ? '0px' : !conversations && !discussion && rightCollapsed ? '44px' : 'clamp(272px, 27vw, 328px)' } as CSSProperties;
  if (route.name === 'legacy') return <Suspense fallback={null}><LegacyApp /></Suspense>;
  return (
    <AssistantScope enabled={scopeReady && !overview?.preview && Boolean(overview?.personalAgent)}>
    <GrowthScope.Provider value={scopeReady && identity?.features?.growth && !overview?.preview
      ? { user: identity.userId, projects, manageableProjectIds: overview?.manageableProjectIds ?? [], notify } : undefined}>
    <DraftActivity.Provider value={drafts}>
    <GoalHandoff.Provider value={goals ? value=>{delegate({scope:goalScope,seed:value});go('/goals/new');} : undefined}>
    <div className="sm-shell">
      <div className="shell" style={style} data-route={route.name} data-admin={route.name === 'admin' ? 'true' : undefined}
        data-reading={reading || undefined} data-sheet={sheet} onKeyDown={event => {
        const el = event.target as HTMLElement;
        if ((event.key === 'Enter' || event.key === ' ') && el.matches('[role="button"]:not(button),[role="checkbox"]:not(input)')) {
          event.preventDefault(); el.click();
        }
      }}>
        {narrow && <header className="mobile-head"><button ref={navToggle} type="button" className="icon" aria-label="打开导航" aria-expanded={sheet === 'nav'} onClick={() => show('nav')}><WorkspaceIcon name="menu" size={20}/></button>
          <b><StarMark/>星伴</b>{['brief','assistant','explore','goals'].includes(route.name) ? <a className="brief-home" href={shellLink('/')}>工作台</a> : <button type="button" className="icon" aria-label="打开详情" aria-expanded={sheet === 'detail'} onClick={() => show('detail')}><WorkspaceIcon name="panel" size={20}/></button>}</header>}
        {sheet && <div className="modal-bg mobile-overlay" onClick={() => show(undefined)} aria-hidden="true" />}
        <NavPane go={go} onRemove={onRemove} collapsed={!narrow && collapsed.c1} onToggle={() => toggle('c1')} route={route} chats={chats} groups={groups}
          employees={employees} projects={projects} projectId={project?.id} meName={meName} inbox={inbox} closeSheet={() => show(undefined)}
          exploration={<>{goals && <GoalNav key={goalScope} active={route.name==='goals'} go={go}/>}
            {intakeProject && <button type="button" className="work-story"
            aria-current={route.name === 'admin' && route.tab === 'intake' ? 'page' : undefined}
            onClick={() => go('/admin/project/' + encodeURIComponent(intakeProject.id) + '/intake')}>
            <WorkspaceIcon name="inbox"/> 主动接单</button>}
            {(discovery || exploreProjects.length > 0) && <button type="button" className="work-story"
              aria-current={route.name === 'explore' ? 'page' : undefined} onClick={() => go('/explore')}>
              <WorkspaceIcon name="compass"/> 主动探索</button>}</>}
          projectEntry={registration.available && <button type="button" className="entry-project"
            aria-label={registration.allowed ? '接入项目' : '项目接入说明'} aria-haspopup="dialog"
            onClick={() => { show(undefined); if (registration.allowed) registration.show(); else setEntryHelp(true); }}>
            <span aria-hidden="true">{registration.allowed ? '＋' : 'ⓘ'}</span>{registration.allowed ? '接入项目' : '项目接入'}
          </button>}
          manual={manual} meetings={Boolean(features?.meetings)} createGroup={features?.groups && groupProject ? () => { modalTrigger.current = document.activeElement as HTMLElement; show(undefined); setGroupDialog('new'); } : undefined}
          onNewEmployee={scopeReady && !overview?.preview && (!oidcMode || identity?.features?.employeeRoles) ? () => openWizard() : undefined} />
        {route.name==='goals' ? <GoalSurface key={goalScope} overview={scopeReady?overview:null} id={route.id}
          projectId={project?.id} seed={seed} failed={scopeError} shell/> :
        route.name === 'explore' && route.id ? <ExplorationPage key={JSON.stringify([identity?.userId,route.id,scopeKey])}
          projectId={route.id} projects={exploreProjects} ready={scopeReady} onDraft={refreshChats} /> :
        route.name === 'explore' ? <Suspense fallback={<main className="pane mainpane empty" role="status">正在打开主动探索…</main>}>
          <DiscoveryPage key={discoveryScope} enabled={discovery} ready={scopeReady} preview={!!overview?.preview}
            specialProjects={exploreProjects} overview={overview} refreshChats={refreshChats} onDraft={overview?.personalAgent ? draft => {
              setHandoff({ scope: discoveryScope, draft });
              go('/assistant/new');
            } : undefined} />
        </Suspense> :
        route.name === 'assistant' ? <main className="pane mainpane assistant-pane">
          <AssistantSurface key={userId} route={route} overview={overview} draft={assistantDraft}/>
        </main> : route.name === 'brief' ? <Suspense fallback={<div className="pane mainpane empty" role="status">正在读取工作记录…</div>}>
          <Brief id={route.id} overview={overview} refreshChats={refreshChats} refreshOverview={()=>void refreshOverview()} suspended={!!sheet || wizard || !!groupDialog || entryOpen} />
        </Suspense> : route.name === 'discussion' ? <ManualGroup key={JSON.stringify([identity?.userId, route.id])} id={route.id} employees={employees}
          groupProjects={groupProjects} meetings={Boolean(features?.meetings)} userId={userId} edit={setGroupDialog} {...side}
          latestGroup={manual.find(row => row.id === route.id)}
          initialRequest={suggestion?.userId === userId && suggestion.id === route.id ? suggestion.text : ''} onPrepared={takeSuggestion}
          collapsed={false} onToggle={() => narrow ? show(undefined) : setMembersOpen(false)}
          reveal={reading ? () => setMembersOpen(true) : undefined} /> :
          route.name === 'meetings' ? (meetingProject ? <Meetings key={JSON.stringify([identity?.userId, meetingProject.id])}
            wps={wpsMeeting}
            project={meetingProject} noteId={route.noteId} {...side} /> : <main className="pane mainpane"><div className="empty">{overview ? '项目不可见' : '正在读取…'}</div></main>) :
          route.name === 'admin' ? <AdminPanes key={[route.section,route.id ?? project?.id,route.tab,scopeKey].join('/')} section={route.section}
          tab={route.tab} projectId={route.id ?? project?.id} onHire={openWizard} overview={overview} identity={identity} meetings={Boolean(features?.meetings)} onChanged={() => refreshOverview()}
          collapsed={!narrow && collapsed.c3} onToggle={() => toggle('c3')} /> : route.name === 'group' ? <GroupPanes projects={groupProjects} refreshChats={refreshChats} speech={Boolean(features?.speech)} key={JSON.stringify([identity?.userId, route.id])} id={route.id} meName={identity?.displayName ?? '我'} employees={employees}
          reviewLink={reviewLink} collapsed={!narrow && rightCollapsed}
          onToggle={() => reviewLink && !narrow ? setFoldedReview(rightCollapsed ? undefined : route) : toggle('c3')} onTaskChanged={() => void refreshOverview()} />
          : <>
            {!scopeReady ? <main className="pane mainpane"><div className="empty" role="status">
              {scopeError ? <>暂时无法读取账号或项目。<button type="button" className="btn" onClick={() => location.reload()}>重新加载</button></> : '正在读取工作台…'}
            </div></main> : route.name === 'dm' ? <DmMain projects={groupProjects} teamAccess={teamAccess} onRemove={onRemove} removed={removed} key={JSON.stringify([identity?.userId, profileScope])} record={record} speech={Boolean(features?.speech)} employee={profile} chats={chats} onChatsChanged={refreshChats} />
              : <MainPane teamAccess={teamAccess} removed={removed} key={JSON.stringify([identity?.userId, scopeKey])} speech={Boolean(features?.speech)} employees={employees} route={route} chats={chats} projectName={project?.name} projectId={project?.id}
                openActivity={reading ? () => setActivityOpen(true) : undefined}
                overview={overview} onHire={openWizard} refreshEmployees={refreshOverview}
                projectNames={Object.fromEntries(projects.map((item) => [item.id, item.name]))}
                briefing={route.name==='home' && briefingReady && project && overview && <>
                  <WorkdayBriefing key={project.id} projectId={project.id} overview={overview} reload={()=>void refreshOverview()}/>
                  <ScenarioBoard key={'scenarios:' + project.id} overview={overview} projectId={project.id} meetings={Boolean(features?.meetings)}
                    canManage={!overview.preview && (!oidcMode || Boolean(overview.manageableProjectIds?.includes(project.id)))}/>
                </>}
                onProjectChange={setProjectId} onChatContext={setChatContext}
                onChatsChanged={refreshChats} />}
            <RightPane items={activity} projectName={activityProject?.name} collapsed={!conversations && !narrow && collapsed.c3}
              onToggle={() => conversations && !narrow ? setActivityOpen(false) : toggle('c3')} employees={employees.slice(0, 3)}
              key={'profile:' + profileScope} profile={profile} record={record}
              overview={overview} refresh={() => { refreshOverview(); if (features?.groups) refreshGroups(); }}
              canManage={Boolean(!overview?.preview && profile && (profile.canManage ?? (!oidcMode || profile.projectIds?.some(id => overview?.manageableProjectIds?.includes(id)))))} />
          </>}
      </div>
      {entryOpen && <Suspense fallback={<span role="status">正在打开项目接入…</span>}>
        <ProjectEntry key={identity?.userId} registration={registration} onClose={closeEntry} notify={notify}
          onCreated={id => { closeEntry(); refreshOverview(id); }} />
      </Suspense>}
      {onRemove && deleting && <DeleteChatDialog chat={deleting} employee={employees.find(e => e.id === deleting.employeeId)?.name}
        close={() => setDeleting(undefined)} removed={onRemoved}/>}
      {notice && <div className="entry-notice" role="status">{notice}</div>}
      {groupDialog && groupProject && <GroupDialog key={identity?.userId} userId={identity?.userId ?? 'local'} research={Boolean(features?.research)} projects={groupProjects} employees={employees} projectId={groupProject.id} group={groupDialog === 'new' ? undefined : groupDialog}
        close={closeModal} saved={(value, text) => {
          closeModal();
          if (value.archived) {
            refreshGroups();
            location.hash = shellLink('/');
            return;
          }
          if (text) setSuggestion({ userId, id: value.id, text });
          refreshGroups();
          location.hash = shellLink('/groups/' + encodeURIComponent(value.id));
        }} />}
      {wizard && (!hireFor || hireProjects.length > 0) && <Wizard projects={hireProjects} initialProjectId={hireFor} onClose={closeModal}
        onCreated={(employee) => { setWizard(false); refreshOverview(); location.hash = shellLink('/dm/' + encodeURIComponent(employee.id)); }} />}
    </div>
    </GoalHandoff.Provider>
    </DraftActivity.Provider>
    </GrowthScope.Provider>
    </AssistantScope>
  );
}

function NavSection({ label, count, searching, action, children }: {
  label: string; count: number; searching: boolean; action?: ReactNode; children: ReactNode;
}) {
  const [folded, setFolded] = useState(false);
  const collapsible = !searching && count > 0;
  const shown = !collapsible || !folded;
  return <>
    <div className="sect">
      {collapsible ? <button type="button" className="nav-fold" aria-expanded={shown}
        onClick={() => setFolded(!folded)}>
        <WorkspaceIcon name="chevron" size={14}/><span>{label}</span>
        {!shown && <small>{count}</small>}
      </button> : <span>{label}</span>}
      {action}
    </div>
    {shown && children}
  </>;
}

function NavPane({ go, onRemove, projectEntry, exploration, manual, createGroup, meetings, collapsed, onToggle, route, chats, groups, inbox, closeSheet, employees, projects, projectId, meName, onNewEmployee }: {
  exploration: ReactNode;
  inbox: ReturnType<typeof myInbox>; closeSheet: () => void;
  go: (path: string) => void; onRemove: ((chat: ChatSummary) => void) | undefined;
  projectEntry: ReactNode; manual: GroupSummary[]; createGroup: (() => void) | undefined; meetings: boolean;
  collapsed: boolean; onToggle: () => void; route: ShellRoute; chats: ChatSummary[]; groups: V3SessionCard[];
  employees: V3Employee[]; projects: NonNullable<Overview['projects']>; projectId?: string | undefined; meName: string; onNewEmployee?: (() => void) | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  const drafts = useDrafts();
  const [showInbox, setShowInbox] = useState(false);
  const inboxOpen = showInbox && inbox.length > 0;
  const inboxButton = useRef<HTMLButtonElement>(null);
  const inboxPanel = useRef<HTMLElement>(null);
  useEffect(() => { setShowInbox(false); }, [route]);
  useEffect(() => { if (inboxOpen) inboxPanel.current?.focus(); }, [inboxOpen]);
  const [search, setSearch] = useState<string>();
  const searchButton = useRef<HTMLButtonElement>(null);
  const query = search?.trim().toLocaleLowerCase() ?? '';
  const matches = (value:string) => value.toLocaleLowerCase().includes(query);
  const history = chats.filter(chat => !chat.employeeId && matches(chat.title));
  const teams = manual.filter(item => matches(item.name) || item.wps && matches('WPS'));
  const tasks = groups.filter(item => !item.groupDissolvedAt && (matches(item.title) || matches(item.publicNumber ?? '')));
  const people = employees.filter(item=>matches(item.name));
  const staff = employeeGroups(people).flatMap(section => section.people);
  const hasOthers = staff.some(employee => employee.ownership !== 'mine');
  const hasMine = staff.some(employee => employee.ownership === 'mine');
  const folders = projects.filter(item=>matches(item.name));
  const closeSearch = () => { setSearch(undefined); searchButton.current?.focus(); };

  const titles = new Set<string>();
  const repeated = new Set<string>();
  for (const {title} of history) {
    if (titles.has(title)) repeated.add(title);
    titles.add(title);
  }
  const recent = showAll || query ? history : history.filter((chat,i) => i < 5 || (route.name==='chat' && route.id===chat.id));
  return (
    <aside aria-label="工作台导航" className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开导航" onClick={onToggle}><WorkspaceIcon name="panel"/></button></div>
      <div className="brand"><b><StarMark/>星伴</b><button type="button" className="icon" title="收起" aria-label="收起导航" onClick={onToggle}><WorkspaceIcon name="panel"/></button></div>
      <div className="nav-start">
        <button type="button" className="newchat" onClick={() => { setShowInbox(false); setSearch(undefined); drafts.startAnother(projectId); go('/'); }}><WorkspaceIcon name="write"/>新对话</button>
        <button type="button" className="nav-lookup" ref={searchButton} aria-label="搜索工作台" title="搜索工作台" aria-expanded={search!==undefined}
          onClick={()=> { setShowInbox(false); if (search===undefined) setSearch(''); else closeSearch(); }}><WorkspaceIcon name="search" size={18}/></button>
      </div>
      {search!==undefined && <div className="nav-search">
        <input autoFocus aria-label="搜索工作台" placeholder="搜索对话、群、任务或员工" value={search}
          onKeyDown={e=>{if(e.key==='Escape' && !e.nativeEvent.isComposing) {e.stopPropagation(); closeSearch();}}}
          onChange={e=>setSearch(e.target.value)}/>
        <button className="icon" type="button" aria-label="关闭搜索" onClick={closeSearch}><WorkspaceIcon name="close"/></button>
      </div>}
      <div className="entry-actions">
        <AssistantNav shell go={go} active={route.name === 'assistant'} />
        <button type="button" className="work-story" aria-current={route.name === 'brief' ? 'page' : undefined} onClick={() => go('/brief')}><WorkspaceIcon name="history"/> 工作回放</button>
        {exploration}
        {inbox.length > 0 && <button ref={inboxButton} type="button" className="work-story nav-pending" aria-expanded={inboxOpen}
          onClick={() => {setSearch(undefined); setShowInbox(!inboxOpen);}}>
          <WorkspaceIcon name="inbox"/>等你处理 <span className="inbox-count">{inbox.length}</span>
        </button>}
      </div>
      {inboxOpen && <section ref={inboxPanel} tabIndex={-1} aria-label="我的待办" className="pb nav-inbox">
        <button type="button" className="inbox-back" onClick={() => {setShowInbox(false); inboxButton.current?.focus();}}>
          <WorkspaceIcon name="chevron" size={14}/>返回全部
        </button>
        {inbox.map(item => {
          const {task,kind}=item;
          return <a key={task.id} className="inbox-task" href={taskLink(item)} onClick={event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            setShowInbox(false);
            closeSheet();
            if (kind!=='handoff' && location.hash === taskLink(item) && task.waitReason === 'gate') window.dispatchEvent(new Event('sm-locate-gate'));
            if (kind!=='handoff' && location.hash === taskLink(item) && task.state === 'review') window.dispatchEvent(new CustomEvent('sm-focus', {detail:{kind:'diff'}}));
          }}>
            <small>{projects.find(project => project.id === task.projectId)?.name} · {task.publicNumber}</small><b>{task.title}</b>
            <span>{callToAction(item)}<WorkspaceIcon name="chevron" size={13}/></span>
          </a>;
        })}
      </section>}
      <div className="pb nav-list" hidden={inboxOpen}>
        {!query && <DraftShelf projects={projects}/>}
        {query && !history.length && !teams.length && !tasks.length && !people.length && !folders.length &&
          !(meetings && projectId && matches('会议纪要')) && <p className="empty" role="status">没有找到匹配的内容</p>}
        {history.length > 0 && <NavSection label={query ? '对话' : '最近对话'} count={history.length} searching={!!query}>
        {recent.map(chat => {
          const active = route.name === 'chat' && route.id === chat.id;
          const timestamp = (chat.title==='新对话' || repeated.has(chat.title)) && Number.isFinite(Date.parse(chat.createdAt))
            ? new Date(chat.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}) : '';
          return <div key={chat.id} className={'li chat-row' + (active ? ' on' : '')}>
            <button type="button" className="open-chat" aria-current={active ? 'page' : undefined} onClick={() => go('/chat/' + encodeURIComponent(chat.id))}>
              <WorkspaceIcon name="chat" size={15}/><span className="t" title={chat.title}>{chat.title}</span>
              {timestamp && <small className="untitled-time">{timestamp}</small>}
            </button>
            {onRemove && <button type="button" className="icon remove-chat" aria-haspopup="dialog" title="删除对话"
              aria-label={['删除对话',chat.title,timestamp].filter(Boolean).join(' ')} onClick={() => onRemove(chat)}><TrashIcon size={16}/></button>}
          </div>;
        })}
        {!query && (history.length > recent.length || showAll && history.length>5) && <button className="history-more" type="button"
          aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          <WorkspaceIcon name="chevron" size={14}/>{showAll ? '收起对话' : '全部对话 · '+history.length}</button>}
        </NavSection>}
        {(!query && createGroup || teams.length + tasks.length > 0) && <NavSection label="协作" count={teams.length + tasks.length}
          searching={!!query} action={createGroup && <button type="button" className="icon" title="新建群组" aria-label="新建群组"
            onClick={createGroup}><WorkspaceIcon name="plus" size={16}/></button>}>
        {teams.map(row => {
          const active = route.name === 'discussion' && route.id === row.id;
          const hint = row.wps === 'linked' ? 'WPS 协作群' : row.wps === 'history' ? 'WPS 历史群，已停止同步' : '讨论群';
          return <button key={row.id} type="button" className={'li nav-group' + (active ? ' on' : '')}
            title={row.name + ' · ' + hint} aria-current={active ? 'page' : undefined}
            onClick={() => go('/groups/' + encodeURIComponent(row.id))}>
            <WorkspaceIcon name={row.wps ? 'people' : 'hash'}/><span className="t">{row.name}</span>
            {row.wps && <small className="nav-source" data-history={row.wps === 'history'}>{row.wps === 'linked' ? 'WPS' : '历史'}</small>}
          </button>;
        })}
        {tasks.map((card) => (
          <div key={card.id} className={route.name === 'group' && route.id === card.id ? 'li on' : 'li'} role="button" tabIndex={0} aria-current={route.name === 'group' && route.id === card.id ? 'page' : undefined} onClick={() => go('/g/' + encodeURIComponent(card.id))}>
            <WorkspaceIcon name="task"/><span className="t" title={[card.publicNumber,card.title].filter(Boolean).join(' · ')}>{card.title}</span>
            {card.state==='waiting' && <small className="nav-indicator waiting">{card.waitReason==='gate'?'待审批':card.waitReason==='question'?'待回答':'待确认'}</small>}
            {card.state==='review' && <small className="nav-indicator">待审阅</small>}
            {card.state==='failed' && <small className="nav-indicator interrupted">失败</small>}
          </div>
        ))}
        </NavSection>}
        {(staff.length > 0 || !query && onNewEmployee) && <NavSection searching={!!query} count={staff.length}
          label={hasOthers ? hasMine ? '员工' : '项目员工' : '我的员工'}
          action={onNewEmployee && <button type="button" className="icon" title="新建员工" aria-label="新建员工"
            onClick={onNewEmployee}><WorkspaceIcon name="plus" size={16}/></button>}>
          {staff.map(employee => (
            <div key={employee.id} className={route.name === 'dm' && route.id === employee.id ? 'li on' : 'li'} role="button" tabIndex={0} onClick={() => go('/dm/' + encodeURIComponent(employee.id))}>
              <EmpAv employee={employee}/><span className="t" title={employee.name}>{employee.name}</span>
              <span className="tiny employee-role" title={projectCountLabel(employee)}>
                {hasMine && employee.ownership !== 'mine' && '项目 · '}
                {employee.projectIds?.length === 1 && employee.skillLabel || projectCountLabel(employee)}
              </span>
            </div>
          ))}
        </NavSection>}
        {(!query || folders.length>0 || (meetings && projectId && matches('会议纪要'))) &&
          <NavSection label="项目" count={folders.length} searching={!!query} action={projectEntry}>
        {folders.map(item => <div key={item.id} title={item.name}
          className={'li' + (route.name === 'admin' && route.section === 'project' && (route.id ?? projectId) === item.id ? ' on' : '')}
          role="button" tabIndex={0} onClick={() => { location.hash = adminLink('project', 'overview', item.id); }}>
          <WorkspaceIcon name="folder"/><span className="t">{item.name}</span>
        </div>)}
        {meetings && projectId && matches('会议纪要') && <div className={'li' + (route.name === 'meetings' ? ' on' : '')} role="button" tabIndex={0} onClick={() => go('/meetings/' + encodeURIComponent(projectId))}>
          <WorkspaceIcon name="note"/><span className="t">会议纪要</span></div>}
        </NavSection>}
      </div>
      <div className="nav-account">
        <Av name={meName} color={meColor} /><button className="nav-identity" type="button" title="设置与管理" onClick={() => { location.hash = adminLink('settings', 'account'); }}>{meName}</button>
        <button type="button" className="icon mode-button" onClick={toggleTheme} title="切换深浅模式" aria-label="切换深浅模式"><WorkspaceIcon name="moon"/><WorkspaceIcon name="sun"/></button>
      </div>
    </aside>
  );
}
function MainPane({ teamAccess, removed, speech, briefing, openActivity, overview, onHire, refreshEmployees, employees, route, chats, projectName, projectId, projectNames, onProjectChange, onChatContext, onChatsChanged }: {
  teamAccess: TeamAccess;
  removed: Pick<ChatSummary, 'id' | 'employeeId'> | undefined;
  speech: boolean; briefing: ReactNode; openActivity:(()=>void)|undefined; overview:Overview|null; onHire:(id:string)=>void;
  refreshEmployees: () => Promise<boolean>;
  employees: V3Employee[]; route: ShellRoute; chats: ChatSummary[]; projectName?: string | undefined; projectId?: string | undefined; projectNames: Record<string, string>;
  onProjectChange: (id: string) => void; onChatContext: (chat: Pick<ChatSummary, 'id' | 'projectId'> | undefined) => void; onChatsChanged: () => void;
}) {
  const chatId = route.name === 'chat' ? route.id : undefined;
  const [card, setCard] = useState<TaskCard>();
  const [cardError, setCardError] = useState('');
  const activity = useDrafts();
  const scope = chatId ? 'chat:' + chatId : activity.homeScope(projectId);
  const draft = useChatDraft(scope, removed);
  const preparing = activity.items.find(row => row.state === 'preparing' && (row.source === scope || row.chatId === chatId));
  const pendingHere = !!chatId && !!preparing;
  const [opening, setOpening] = useState<string>();
  const [connection, setConnection] = useState<'ready' | 'retrying' | 'unavailable'>('ready');
  const currentScope = useRef(scope);
  useLayoutEffect(() => {
    currentScope.current = scope;
    setCardError('');
    return () => { currentScope.current = ''; };
  }, [scope]);
  useEffect(() => {
    if (!chatId) { setCard(undefined); return; }
    if (pendingHere) return;
    const controller = new AbortController();
    void cardApi.latest(chatId, controller.signal).then(value => { if (!controller.signal.aborted) setCard(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted && !(error instanceof RdApiError && [404,422].includes(error.status))) setCardError('读取任务卡失败'); });
    return () => controller.abort();
  }, [chatId, pendingHere]);
  const [view, setView] = useState<ChatView>();
  const [posting, setSending] = useState(false);
  const sending = posting || opening === scope || !!preparing;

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
        if (error !== undefined) { activity.memory.forget(scope); setView(undefined); setCard(undefined); onChatContext(undefined); }
        setConnection(error === undefined ? 'retrying' : 'unavailable');
      },
    });
    return () => { controller.abort(); onChatContext(undefined); };
  }, [chatId, onChatContext, activity.memory, scope]);

  const boundProject = chatId ? (view?.chat.id === chatId ? view.chat.projectId : chats.find(c => c.id === chatId)?.projectId) : projectId;
  const visibleCard = card && card.chatId === chatId && (!boundProject || card.projectId === boundProject)
    && (!oidcMode || Object.hasOwn(projectNames,card.projectId)) ? card : undefined;
  const activeView = view?.chat.id === chatId ? view : undefined;
  const running = activeView?.turns.find(t => t.state === 'running');
  const showIntro = route.name === 'home' || (route.name === 'chat' && activeView?.turns.length === 0 && !visibleCard);
  const scroll = useChatScroll(chatId, route.name === 'chat' && !showIntro);
  const {mode, choose} = useDraftMode(draft, !visibleCard || visibleCard.state === 'started');
  const team = useAutoTeam(teamAccess, draft, scope, sending, setSending, { projectId: boundProject ?? undefined },
    !!running || connection === 'unavailable', () => choose('chat'));
  const canAssign = Boolean(boundProject && !overview?.preview && (!oidcMode || overview?.dispatchableProjectIds?.includes(boundProject)));
  const canManage = Boolean(boundProject && !overview?.preview && (!oidcMode || overview?.manageableProjectIds?.includes(boundProject)));
  const question = suggestedMode(draft.value) === 'analysis';
  const shortcut = team.active || /^\/(do|review)(?:\s|$)/iu.test(draft.value.trim());
  const showModes = canAssign && !shortcut && (!visibleCard || visibleCard.state === 'started');
  const activeMode = showModes ? mode : 'chat';
  const last = activeView?.turns.at(-1);
  const turns = activeView?.turns ?? [];
  const covered = visibleCard?.coveredThrough;
  const nextTurn = visibleCard?.state === 'proposed' && covered !== undefined
    ? turns.slice(covered === null ? 0 : turns.findIndex(t=>t.id===covered)+1)
      .find(t=>!t.reviewTaskId) : undefined;
  const followUp = last?.state==='completed' && !last.reviewTaskId && canAssign && !visibleCard && suggestedMode(last.text) === 'analysis';
  const generate = async (text?: string, options: Parameters<typeof cardApi.generate>[2] = {}, fromComposer?: string) => {
    if (sending || running || connection === 'unavailable') return;
    if (!boundProject) { setCardError('先选择项目'); return; }
    if (!text && !view?.turns.some(turn => turn.state === 'completed')) { setCardError('先说说要做什么，或者写成 /do <需求描述>'); return; }
    setOpening(scope); setCardError('');
    let created: string | undefined;
    try {
      const id = chatId ?? (await chatApi.create(boundProject)).id;
      if (!chatId) created = id;
      setOpening(current => current === scope ? undefined : current);
      const next = await activity.track(id, boundProject, () => cardApi.generate(id, text, options), () => currentScope.current === scope, scope);
      if (fromComposer) draft.clearSent(fromComposer);
      if (currentScope.current !== scope) { onChatsChanged(); return; }
      setCard(next);
      scroll.latest();
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } catch (error) {
      setOpening(current => current === scope ? undefined : current);
      if (currentScope.current === scope) setCardError(error instanceof Error ? error.message : '整理失败');
      else if (created && fromComposer) draft.recoverIn(created,fromComposer);
    }
  };
  const send = async () => {
    const text = draft.value.trim();
    if (!text || sending || running || connection === 'unavailable') return;
    if (team.active) { await team.start(); return; }
    if (activeMode !== 'chat') {
      const analysis = activeMode === 'analysis';
      const carry = analysis && !visibleCard && requestsLatestBranch(text) && last?.state==='completed' &&
        !last.reviewTaskId && suggestedMode(last.text)==='analysis' && last.text !== text &&
        /^(?:请|要|记得|帮我)?(?:看|基于|根据|用|查)/u.test(text) && text.length <= 60;
      const question = carry ? last.text + '\n' + text : text;
      if (analysis && question.length > TASK_CARD_QUESTION_LIMIT) {
        setCardError('连同上一个问题超过 2000 字，请把本次要分析的内容写在一条消息里。');
        return;
      }
      await generate(question, {repositoryAnalysis:analysis,designFirst:!analysis && analysisThenBuild(text)}, text);
      return;
    }
    if (/^\/do(?:\s|$)/iu.test(text)) { await generate(text.slice(3).trim() || undefined, {}, text); return; }
    setSending(true);
    try {
      const id = chatId ?? (await chatApi.create(projectId)).id;
      if (/^\/review(?:\s|$)/iu.test(text)) await cardApi.review(id, text);
      else await chatApi.send(id, text);
      draft.clearSent(text);
      scroll.latest();
      if (currentScope.current !== scope) { onChatsChanged(); return; }
      setCardError('');
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } catch (problem) { if (currentScope.current === scope) setCardError(problem instanceof Error ? problem.message : '发送失败，请重试'); } finally { setSending(false); }
  };
  const boundName = boundProject ? projectNames[boundProject] ?? (!chatId ? projectName : undefined) : undefined;
  const activityButton = openActivity && <button type="button" className="open-activity" onClick={openActivity}>
    <WorkspaceIcon name="activity"/>工作动态</button>;
  const composer = (placeholder: string, big: boolean) => <>
    {team.panel}
    {question && !canAssign && <div className="hint" role="status">{boundProject ? '此项目下当前账号只能讨论，无法发起仓库分析。' : '此对话未关联项目。请在新对话中选择项目后再分析。'}</div>}
    {preparing && <DraftProgress since={preparing.since} leave={chatId ? undefined : () => activity.startAnother(projectId)}/>}
    {!big && canAssign && !shortcut && team.button && <div className="draft-purpose">{team.button}</div>}
    <ChatComposer team={team} mode={activeMode} key={chatId ?? 'new'} draft={draft} speech={speech} big={big}
      modeBar={showModes && <DraftMode mode={activeMode} busy={sending} select={next => {
        choose(next);
        if (next === 'analysis' && !draft.value.trim()) {
          const example = '分析一下当前这个代码库';
          draft.insert(example, 0, example.length);
        } else draft.input.current?.focus();
      }}/>}
      placeholder={activeMode === 'task' ? '描述希望员工完成的工作和验收条件…' :
        activeMode === 'analysis' ? '想查哪段代码、哪个问题？员工会附上文件和行号…' : placeholder}
      busy={sending} send={() => void send()} chatId={chatId} running={running} unavailable={connection === 'unavailable'}>
      {!chatId && (projectId ? <label className="pick-project"><WorkspaceIcon name="folder" size={16}/><select className="bind project-choice" aria-label="新对话关联项目" title={projectName}
        value={projectId} disabled={posting || opening === scope} onChange={event => { setCardError(''); onProjectChange(event.target.value); }}>
        {Object.entries(projectNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select><WorkspaceIcon name="chevron" size={13}/></label> : <span className="bind">未绑定项目</span>)}
    </ChatComposer>
    {cardError && <div className="hint" role="alert">{cardError}</div>}
  </>;

  if (showIntro) {
    return (
      <main className="pane mainpane work-home" data-project={boundProject}>
        <div className="home-tools"><span>工作台</span>{activityButton}</div>
        <div className="home-scroll">
          <div className="composer-wrap">
            <div className="welcome">
              <Daybreak/>
              <Today/>
              <h1>今天要做什么？</h1>
              {!boundProject && <p>先聊想法，接入项目后就能请员工查看代码。</p>}
            </div>
            {composer(canAssign ? '提个问题，或说“帮我修复…”起草任务' : '输入想讨论的问题…', true)}
            {canAssign && !shortcut && activeMode !== 'analysis' && <div className="work-actions">
              {team.button}
              {activeMode === 'chat' && !draft.value.trim() && <button type="button" disabled={sending} onClick={() => draft.command('/review ')}>
                <WorkspaceIcon name="review"/>评审 PR</button>}
            </div>}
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
        <div className="main-head chat-heading"><div className="title"><h1><b className="conversation-title" title={title}>{title}</b></h1></div><span className="bind"><WorkspaceIcon name="folder" size={15}/>{boundName ?? '未绑定项目'}</span>{activityButton}</div>
        <div className="thread" ref={scroll.ref} role="region" aria-label="对话记录" tabIndex={0}><div className="thread-inner">
          {connection === 'retrying' && <div role="status" className="sys">当前对话已断开，正在重新连接。</div>}
          {connection === 'unavailable' && <div role="status" className="sys">当前对话已不可用，请刷新后核对访问权限。</div>}
          {(activeView?.turns ?? []).map((turn) => <Turn key={turn.id} turn={turn} draft={draft} />)}
          {connection !== 'unavailable' && visibleCard && <TaskCardMessage project={overview?.projects?.find(p => p.id === visibleCard.projectId)} projectName={boundName} canAssign={canAssign} refreshEmployees={refreshEmployees}
            repeated={turns.some(t=>t.text===visibleCard.requestText)} limitSource={turns.find(t=>t.id===visibleCard.limitTurnId)?.text} followUp={nextTurn} waiting={sending || !!running} onHire={canManage ? () => onHire(visibleCard.projectId) : undefined} key={visibleCard.id} card={visibleCard} employees={employees} onUpdate={setCard}
            onRetry={() => void generate(visibleCard.requestText ?? undefined, {designFirst:visibleCard.paused?.designFirst,
              meetingActionId:visibleCard.meetingAction?.id, preferredEmployeeId:visibleCard.paused?.preferredEmployeeId})} />}
          {connection !== 'unavailable' && !visibleCard && canAssign && last?.state === 'completed' && !last.reviewTaskId &&
            <div className="quick followup"><button type="button" disabled={sending}
              onClick={() => void (followUp ? generate(last.text, {repositoryAnalysis:true}) : generate())}>
              <WorkspaceIcon name={followUp ? 'analyze' : 'task'}/>{followUp ? '用当前项目做只读分析' : '整理成任务'}</button></div>}
          {sending && !preparing && <div className="sys" role="status">正在处理…</div>}
        </div></div>
        <div className="composer-wrap chat-footer">
          {scroll.away && <button className="to-latest" type="button" onClick={scroll.latest}>↓ 回到最新</button>}
          {composer('继续提问，或补充需求…', false)}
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
    <div className="m"><AssistantMark/><div className="body"><div className="who">星伴<small>助手</small></div><ChatReply turn={turn} draft={draft} />
      {turn.reviewTaskId && <div className="card blue"><a className="btn ink" href={shellLink('/g/' + encodeURIComponent(turn.reviewTaskId))}>进入任务群</a></div>}</div></div>
  </>;
}

function FadePb({ fadeKey, children }: { fadeKey: string; children: ReactNode }) {
  const fade = useFadeIn(fadeKey);
  return <div className={fade.className ? 'pb ' + fade.className : 'pb'} onAnimationEnd={(event) => { if (event.target === event.currentTarget) fade.onAnimationEnd(); }}>{children}</div>;
}

function GroupPanes({ projects, refreshChats, id, employees, collapsed, onToggle, meName, speech, onTaskChanged, reviewLink }: { projects:Project[]; refreshChats:()=>void; speech: boolean; id: string; employees: V3Employee[]; collapsed: boolean; onToggle: () => void; meName: string; onTaskChanged: () => void; reviewLink: boolean }) {
  const group = useGroup(id, onTaskChanged);
  const card = group.session?.session.taskCard;
  const buildId = card?.stage === 'design' ? card.buildTaskId : null;
  const pane = { employees, collapsed, onToggle, conversation: group, reviewLink };
  return <><GroupMain projects={projects} refreshChats={refreshChats} speech={speech} group={group} employees={employees} meName={meName} onTaskChanged={onTaskChanged} />{buildId
    ? <ContinuedTaskRight key={buildId} id={buildId} onTaskChanged={onTaskChanged} {...pane} /> : <TaskRight group={group} {...pane} />}</>;
}

function ContinuedTaskRight({ id, onTaskChanged, ...pane }: { id: string; onTaskChanged: () => void; conversation: ReturnType<typeof useGroup>; employees: V3Employee[]; collapsed: boolean; onToggle: () => void; reviewLink: boolean }) {
  return <TaskRight group={useGroup(id, onTaskChanged)} {...pane} />;
}

function DmMain({ projects, teamAccess, speech, employee, chats, onChatsChanged, record, onRemove, removed }: {
  teamAccess: TeamAccess;
  projects: Project[]; record: EmployeeRecordData; speech:boolean; employee: V3Employee | undefined; chats: ChatSummary[]; onChatsChanged: () => void;
  onRemove: ((chat: ChatSummary) => void) | undefined; removed: Pick<ChatSummary, 'id' | 'employeeId'> | undefined;
}) {
  const existing = employee ? chats.find((chat) => chat.employeeId === employee.id) : undefined;
  const scope = 'dm:' + employee?.id;
  const draft = useChatDraft(scope, removed);
  const [showRecord, setShowRecord] = useState(false);
  // 员工页主区：对话之外可以查看经验库和成长，不必挤在右侧窄栏里。
  const [section, setSection] = useState<'chat' | 'memory' | 'growth'>('chat');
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
        if (error !== undefined) { draft.memory.forget(scope); setView(undefined); }
        setConnection(error === undefined ? 'retrying' : 'unavailable');
      },
    });
    return () => controller.abort();
  }, [existing?.id, draft.memory, scope]);
  const hasTurns = Boolean(view?.turns.length);
  const running = view?.turns.find(t => t.state === 'running');
  const showMessages = hasTurns && !showRecord;
  // 切到经验或成长会卸载对话区；切回时重新绑定滚动跟随。
  const scroll = useChatScroll(existing?.id, showMessages && section === 'chat');
  const team = useAutoTeam(teamAccess, draft, scope, sending, setSending, { lead: employee }, !!running || connection === 'unavailable');
  if (!employee) return <main className="pane mainpane employee-conversation"><div className="thread"><div className="thread-inner"><div className="sys">员工不存在或你没有权限查看。</div></div></div></main>;
  const send = async () => {
    const text = draft.value.trim();
    if (employee.canChat === false || !text || sending || running || connection === 'unavailable') return;
    if (team.active) { setSendError(false); await team.start(); return; }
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
        <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{employee.skillLabel ?? ''}{employee.responsibility ? ` · ${employee.responsibility}` : ''}{section === 'chat' ? ' · 私聊 · 只读讨论' : ''}</div></div>
        <div className="employee-pages" role="tablist" aria-label="员工页">
          {([['chat', '对话'], ['memory', '经验'], ['growth', '成长']] as const).map(([id, label]) =>
            <button key={id} type="button" role="tab" aria-selected={section === id} className={section === id ? 'on' : ''} onClick={() => setSection(id)}>{label}</button>)}
        </div>
        {section === 'chat' && hasTurns && record.stats && (record.stats.recent.length > 0 || !!record.stats.evaluations?.items.length) &&
          <button type="button" className="btn sm" aria-pressed={showRecord} onClick={() => setShowRecord(value => !value)}>{showRecord ? '回到对话' : '工作记录'}</button>}
        {section === 'chat' && onRemove && existing && !showRecord && <button type="button" className="icon remove-chat" aria-haspopup="dialog"
          title="删除私聊记录" aria-label="删除私聊记录" onClick={() => onRemove(existing)}><TrashIcon size={17}/></button>}
      </div>
      {section !== 'chat' ? <div className="thread" role="region" aria-label={section === 'memory' ? '经验库' : '成长'} tabIndex={0}>
        <div className="thread-inner employee-section">
          <Profile key={employee.id + section} employee={employee} record={record} section={section} />
        </div>
      </div> : <><div className="thread" ref={scroll.ref} role="region" aria-label="私聊记录" tabIndex={0}><div className="thread-inner">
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
        {employee.canChat === false ? <div className="sys" role="status">这名员工当前不可私聊，请检查员工状态和项目权限。</div> : <>
          {team.active ? team.panel : <div className="draft-purpose dm-purpose">
            <ProjectDraft key={existing?.id} projects={projects} refresh={onChatsChanged}
              source={{employee, draft:draft.value, previous:view?.chat.id === existing?.id ? view?.turns.at(-1)?.text : undefined}}
              disabled={sending || !!running || connection === 'unavailable'}/>
            {team.button}
          </div>}
          <ChatComposer team={team} draft={draft} placeholder={`和${employee.name}单独聊…`} privateChat speech={speech}
            busy={sending} send={() => void send()} chatId={existing?.id} running={running} unavailable={connection === 'unavailable'} />
        </>}
      </div></>}
    </main>
  );
}

function RightPane({ items, projectName, collapsed, onToggle, employees, profile, canManage = false, record, overview, refresh }: { overview: Overview | null; refresh: () => void; record: EmployeeRecordData; items:V3SessionCard[]; projectName:string|undefined; collapsed: boolean; onToggle: () => void; employees: V3Employee[]; profile?: V3Employee | undefined; canManage?: boolean }) {
  if (profile) return (
    <section aria-label="员工档案" className={collapsed ? 'pane employee-profile collapsed' : 'pane employee-profile'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button><div className="rail-stack"><span><EmpAv employee={profile} /></span></div></div>
      <div className="ph"><h2>员工档案</h2><button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey={'profile:' + profile.id}><Profile key={profile.id} employee={profile} record={record} canManage={canManage} overview={overview} refresh={refresh} /></FadePb>
    </section>
  );
  return (
    <section aria-label="工作动态" className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button>
        <div className="rail-stack">{employees.map((employee) => <span key={employee.id}><EmpAv employee={employee}/></span>)}</div></div>
      <div className="ph"><h2>工作动态</h2><button type="button" className="icon" aria-label="收起工作动态" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey={projectName??'empty'}>
        <Activity items={items} project={projectName} />
      </FadePb>
    </section>
  );
}
