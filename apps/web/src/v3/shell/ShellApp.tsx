import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { ChatSummary, ChatTurn, ChatView } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode, rdIdentity, type RdIdentity } from '../../rd-transport';
import { api } from '../api';
import { chatApi, openChatStream } from '../chat/transport';
import type { Overview, V3Employee, V3SessionCard } from '../types';
import { AdminPanes } from './admin/AdminPanes';
import { adminLink, parseShellRoute, shellLink, type ShellRoute } from './route';
import { Av, colorOf, EmpAv, meColor, starColor, useFadeIn } from './parts';
import { GroupMain, TaskRight, useGroup } from './Group';
import { Profile } from './Profile';
import { Wizard } from './Wizard';
import { TaskCardMessage, cardApi } from './TaskCard';
import type { TaskCard } from '@starmeta-ai/contracts/rd/browser';
import { RdApiError } from '../http';
import './shell.css';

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
  const [identity, setIdentity] = useState<RdIdentity | undefined>();
  const [projectId, setProjectId] = useState<string>();

  useState(applyStoredTheme);
  useEffect(() => {
    const update = () => setRoute(parseShellRoute(location.hash));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  useEffect(() => {
    if (route.name === 'group' && location.hash.startsWith('#/v3/team')) history.replaceState(history.state, '', shellLink('/g/' + encodeURIComponent(route.id)));
  }, [route]);
  const [wizard, setWizard] = useState(false);
  const refreshOverview = useCallback(() => { void api.overview().then(setOverview).catch(() => undefined); }, []);
  useEffect(() => {
    let cancelled = false;
    void api.overview().then((value) => { if (!cancelled) setOverview(value); }).catch(() => undefined);
    void rdIdentity().then((value) => { if (!cancelled) setIdentity(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const refreshChats = useCallback(() => {
    const controller = new AbortController();
    void chatApi.list(controller.signal).then((result) => setChats(result.chats)).catch(() => undefined);
  }, []);
  useEffect(refreshChats, [refreshChats]);

  const toggle = (key: keyof Collapsed) => setCollapsed((current) => {
    const next = { ...current, [key]: !current[key] };
    try { localStorage.setItem('starmate-shell-collapsed', JSON.stringify(next)); } catch { /* Layout still toggles. */ }
    return next;
  });

  const projects = overview?.projects ?? [];
  const project = projects.find((item) => item.id === projectId) ?? projects[0];
  useEffect(() => {
    if (route.name !== 'admin' || (route.section === 'project' && !(route.id ?? project?.id))) return;
    const target = adminLink(route.section, route.tab, route.id ?? project?.id);
    const query = location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?')) : '';
    if (target !== location.hash.split('?')[0]) history.replaceState(history.state, '', target + query);
  }, [route, project?.id]);
  const employees = (overview?.employees ?? []).filter((employee) => employee.state !== 'disabled');
  const groups = useMemo(() => {
    const cards = [...(overview?.sessions?.inbox ?? overview?.inbox ?? []), ...(overview?.sessions?.active ?? overview?.active ?? [])];
    const seen = new Set<string>();
    return cards.filter((card) => !seen.has(card.id) && seen.add(card.id));
  }, [overview]);
  const meName = identity?.displayName ?? '本机开发会话';

  const style = { '--c1': collapsed.c1 ? '40px' : '236px', '--c3': collapsed.c3 ? '40px' : '360px' } as CSSProperties;
  if (route.name === 'legacy') return <Suspense fallback={null}><LegacyApp /></Suspense>;
  return (
    <div className="sm-shell">
      <div className="shell" style={style} onKeyDown={event => {
        const el = event.target as HTMLElement;
        if ((event.key === 'Enter' || event.key === ' ') && el.matches('[role="button"]:not(button),[role="checkbox"]:not(input)')) {
          event.preventDefault(); el.click();
        }
      }}>
        <NavPane collapsed={collapsed.c1} onToggle={() => toggle('c1')} route={route} chats={chats} groups={groups}
          employees={employees} projectName={project?.name} projectId={project?.id} meName={meName}
          onNewEmployee={!oidcMode || (overview?.manageableProjectIds?.length ?? 0) > 0 ? () => setWizard(true) : undefined} />
        {route.name === 'admin' ? <AdminPanes key={[route.section,route.id ?? project?.id,route.tab].join('/')} section={route.section}
          tab={route.tab} projectId={route.id ?? project?.id} overview={overview} identity={identity} onChanged={refreshOverview}
          collapsed={collapsed.c3} onToggle={() => toggle('c3')} /> : route.name === 'group' ? <GroupPanes key={route.id} id={route.id} meName={identity?.displayName ?? '我'} employees={employees} collapsed={collapsed.c3} onToggle={() => toggle('c3')} />
          : <>
            {route.name === 'dm' ? <DmMain employee={employees.find((item) => item.id === route.id)} chats={chats} onChatsChanged={refreshChats} />
              : <MainPane employees={employees} route={route} chats={chats} projectName={project?.name} projectId={project?.id}
                projectNames={Object.fromEntries(projects.map((item) => [item.id, item.name]))}
                onCycleProject={() => { if (projects.length > 1) setProjectId(projects[(projects.indexOf(project!) + 1) % projects.length]!.id); }}
                onChatsChanged={refreshChats} />}
            <RightPane collapsed={collapsed.c3} onToggle={() => toggle('c3')} employees={employees.slice(0, 3)}
              profile={route.name === 'dm' ? employees.find((item) => item.id === route.id) : undefined}
              canManage={(() => { const target = route.name === 'dm' ? employees.find((item) => item.id === route.id) : undefined;
                if (!target) return false; if (!oidcMode) return true;
                return (target.projectIds ?? []).some((id) => (overview?.manageableProjectIds ?? []).includes(id)); })()} />
          </>}
      </div>
      {wizard && <Wizard projects={(oidcMode ? projects.filter((item) => (overview?.manageableProjectIds ?? []).includes(item.id)) : projects)} onClose={() => setWizard(false)}
        onCreated={(employee) => { setWizard(false); refreshOverview(); location.hash = shellLink('/dm/' + encodeURIComponent(employee.id)); }} />}
    </div>
  );
}

function NavPane({ collapsed, onToggle, route, chats, groups, employees, projectName, projectId, meName, onNewEmployee }: {
  collapsed: boolean; onToggle: () => void; route: ShellRoute; chats: ChatSummary[]; groups: V3SessionCard[];
  employees: V3Employee[]; projectName?: string | undefined; projectId?: string | undefined; meName: string; onNewEmployee?: (() => void) | undefined;
}) {
  const go = (path: string) => { location.hash = shellLink(path); };
  return (
    <aside className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开导航" onClick={onToggle}>☰</button></div>
      <div className="brand"><b>星伴</b><button type="button" className="icon" title="收起" onClick={onToggle}>⟨</button></div>
      <button type="button" className="newchat" onClick={() => go('/')}>＋ 新对话</button>
      <div className="pb" style={{ padding: '0 0 12px' }}>
        <div className="sect"><span>对话</span></div>
        {route.name === 'home' && <div className="li on"><span className="t">新对话</span></div>}
        {chats.filter((chat) => !chat.employeeId).map((chat) => (
          <div key={chat.id} className={route.name === 'chat' && route.id === chat.id ? 'li on' : 'li'} onClick={() => go('/chat/' + encodeURIComponent(chat.id))}>
            <span className="t">{chat.title}</span>
          </div>
        ))}
        <div className="sect"><span>群组</span><button type="button" className="icon" title="新建群组" style={{ width: 20, height: 20, fontSize: 13 }} disabled>＋</button></div>
        {groups.map((card) => (
          <div key={card.id} className={route.name === 'group' && route.id === card.id ? 'li on' : 'li'} onClick={() => go('/g/' + encodeURIComponent(card.id))}>
            <span className="grp">⚡</span><span className="t">{card.title}</span>
          </div>
        ))}
        <div className="sect"><span>员工</span>{onNewEmployee && <button type="button" className="icon" title="新建员工" style={{ width: 20, height: 20, fontSize: 13 }} onClick={onNewEmployee}>＋</button>}</div>
        {employees.map((employee) => (
          <div key={employee.id} className={route.name === 'dm' && route.id === employee.id ? 'li on' : 'li'} onClick={() => go('/dm/' + encodeURIComponent(employee.id))}>
            <Av name={employee.name} color={colorOf(employee)} /><span className="t">{employee.name}</span>
          </div>
        ))}
        {phase2People.map(([name, initial]) => (
          <div key={name} className="li dim" title="二期"><span className="av" style={{ background: meColor }}>{initial}</span><span className="t">{name}</span><span className="pill">二期</span></div>
        ))}
        <div className="sect"><span>项目</span></div>
        {projectName && <div className={'li' + (route.name === 'admin' && route.section === 'project' ? ' on' : '')} onClick={() => { if (projectId) location.hash = adminLink('project', 'overview', projectId); }}><span className="grp">⌂</span><span className="t">{projectName}</span></div>}
        <div className="li dim" title="二期"><span className="grp">◉</span><span className="t">会议纪要</span><span className="pill">二期</span></div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderTop: '1px solid var(--line)' }}>
        <Av name={meName} color={meColor} /><span style={{ flex: 1, fontSize: 13, cursor: 'pointer' }} title="设置与管理" onClick={() => { location.hash = adminLink('settings', 'account'); }}>{meName}</span>
        <button type="button" className="icon" onClick={toggleTheme} title="深色">◐</button>
      </div>
    </aside>
  );
}
const phase2People: Array<[string, string]> = [['首席科学家', '首'], ['顾问', '顾']];

function MainPane({ employees, route, chats, projectName, projectId, projectNames, onCycleProject, onChatsChanged }: {
  employees: V3Employee[]; route: ShellRoute; chats: ChatSummary[]; projectName?: string | undefined; projectId?: string | undefined; projectNames: Record<string, string>;
  onCycleProject: () => void; onChatsChanged: () => void;
}) {
  const chatId = route.name === 'chat' ? route.id : undefined;
  const [card, setCard] = useState<TaskCard>();
  const [cardError, setCardError] = useState('');
  const [slash, setSlash] = useState(false);
  const currentChat = useRef(chatId);
  currentChat.current = chatId;
  useEffect(() => {
    setCardError(''); setSlash(false);
    if (!chatId) { setCard(undefined); return; }
    const controller = new AbortController();
    void cardApi.latest(chatId, controller.signal).then(value => { if (!controller.signal.aborted) setCard(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted && !(error instanceof RdApiError && [404,422].includes(error.status))) setCardError('读取任务卡失败'); });
    return () => controller.abort();
  }, [chatId]);
  const visibleCard = card && card.chatId === chatId ? card : undefined;
  const [view, setView] = useState<ChatView>();
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setView(undefined);
    if (!chatId) return;
    const controller = new AbortController();
    openChatStream(chatId, controller.signal, {
      snapshot: setView,
      turn: (turn: ChatTurn) => setView((current) => {
        if (!current || current.chat.id !== chatId) return current;
        const turns = current.turns.some((item) => item.id === turn.id) ? current.turns.map((item) => item.id === turn.id ? turn : item) : [...current.turns, turn];
        return { ...current, turns };
      }),
      disconnected: () => undefined,
    });
    return () => controller.abort();
  }, [chatId]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [view?.turns.length, view?.turns.at(-1)?.reply]);

  const boundProject = chatId ? (view?.chat.id === chatId ? view.chat.projectId : chats.find(c => c.id === chatId)?.projectId) : projectId;
  const generate = async (text?: string) => {
    if (sending) return;
    if (!boundProject) { setCardError('先选择项目'); return; }
    if (!text && !view?.turns.some(turn => turn.state === 'completed')) { setCardError('先说说要做什么，或者写成 /do <需求描述>'); return; }
    setSending(true); setCardError('');
    try {
      const id = chatId ?? (await chatApi.create(boundProject)).id;
      const next = await cardApi.generate(id, text);
      if (currentChat.current !== chatId) return;
      setCard(next); setSlash(false);
      if (input.current) input.current.value = '';
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } catch (error) { setCardError(error instanceof Error ? error.message : '整理失败'); } finally { setSending(false); }
  };
  const send = async () => {
    const text = input.current?.value.trim();
    if (!text || sending) return;
    if (/^\/do(?:\s|$)/iu.test(text)) { await generate(text.slice(3).trim() || undefined); return; }
    setSending(true);
    try {
      const id = chatId ?? (await chatApi.create(projectId)).id;
      if (/^\/review(?:\s|$)/iu.test(text)) await cardApi.review(id, text);
      else await chatApi.send(id, text);
      setSlash(false); setCardError('');
      if (input.current) input.current.value = '';
      if (!chatId) location.hash = shellLink('/chat/' + encodeURIComponent(id));
      onChatsChanged();
    } finally { setSending(false); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  };
  const onInput = () => {
    const el = input.current;
    if (!el) return;
    setSlash(el.value.trimStart().startsWith('/'));
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  };
  const composer = (placeholder: string, big: boolean) => (
    <><div className={big ? 'composer big' : 'composer'}>
      <textarea ref={input} placeholder={placeholder} rows={1} onKeyDown={onKeyDown} onInput={onInput} aria-label="输入消息" />
      <div className="cbar">
        <span className="bind" onClick={onCycleProject}>{`⌂ ${projectName ?? '未绑定项目'} ▾`}</span><span className="grow" />
        <button type="button" className="icon mic" title="二期：语音对话与会议记录">🎙</button>
        <button type="button" className="send" title="发送（Enter）" disabled={sending} onClick={() => void send()}>↑</button>
      </div>
    </div>
    {slash && <div className="hint">/do &lt;需求描述&gt; · 直接整理成任务，不用先聊<br />/review &lt;GitHub PR 链接&gt; · 派给评审员</div>}
    {cardError && <div className="hint" role="alert">{cardError}</div>}</>
  );

  if (route.name === 'home' || (route.name === 'chat' && view && view.turns.length === 0 && !visibleCard)) {
    return (
      <section className="pane mainpane" data-project={projectId}>
        <div style={{ flex: 1, overflow: 'auto' }}>
          <div className="hero"><h1>今天要做什么？</h1><p>说说需求或问题，聊清楚了再交给员工去做。</p></div>
          <div className="composer-wrap">
            {composer('描述需求、贴一段报错，或者聊聊想法…', true)}
            <div className="hint">绑定项目后，我会结合代码库和项目约定来回答 · <a onClick={() => { if (input.current) { input.current.value = '订单列表想加一个按渠道筛选的功能'; input.current.focus(); } }}>试试一个示例需求</a></div>
          </div>
        </div>
      </section>
    );
  }
  if (route.name === 'chat') {
    const title = view?.chat.title ?? chats.find((chat) => chat.id === route.id)?.title ?? '对话';
    const boundName = view?.chat.projectId ? projectNames[view.chat.projectId] ?? projectName : projectName;
    return (
      <section className="pane mainpane">
        <div className="main-head"><div className="title"><b>{title}</b></div><span className="bind">{`⌂ ${boundName ?? '未绑定项目'}`}</span></div>
        <div className="thread" ref={thread}><div className="thread-inner">
          {(view?.turns ?? []).map((turn) => <Turn key={turn.id} turn={turn} />)}
          {visibleCard && <TaskCardMessage key={visibleCard.id} card={visibleCard} employees={employees} onUpdate={setCard}
            onRetry={() => void generate(visibleCard.requestText ?? undefined)} />}
          {!visibleCard && boundProject && (view?.turns.filter(t => t.state === 'completed').length ?? 0) >= 2 && view?.turns.at(-1)?.state === 'completed' &&
            <div className="quick"><button type="button" disabled={sending} onClick={() => void generate()}>整理成任务</button></div>}
          {sending && <div className="sys" role="status">…</div>}
        </div></div>
        <div className="composer-wrap">{composer('继续聊，或者让我整理成任务…', false)}</div>
      </section>
    );
  }
  return (
    <section className="pane mainpane">
      <div className="thread"><div className="thread-inner"><div className="sys">{route.name === 'group' ? '任务群视图在下一个 PR 接入。' : '员工私聊在第二期接入。'}</div></div></div>
    </section>
  );
}

function Turn({ turn }: { turn: ChatTurn }) {
  const reply: ReactNode = turn.reply || (turn.state === 'running' ? '…' : turn.state === 'failed' ? '这次没有回复成功，请重试。' : '');
  return <>
    <div className="m me"><div className="bubble">{turn.text}</div></div>
    <div className="m"><Av name="星伴" color={starColor} lg /><div className="body"><div className="who">星伴<small>助手</small></div><div style={{ whiteSpace: 'pre-wrap' }}>{reply}</div>
      {turn.reviewTaskId && <div className="card blue"><a className="btn ink" href={shellLink('/g/' + encodeURIComponent(turn.reviewTaskId))}>进入任务群</a></div>}</div></div>
  </>;
}

function FadePb({ fadeKey, children }: { fadeKey: string; children: ReactNode }) {
  const fade = useFadeIn(fadeKey);
  return <div className={fade.className ? 'pb ' + fade.className : 'pb'} onAnimationEnd={(event) => { if (event.target === event.currentTarget) fade.onAnimationEnd(); }}>{children}</div>;
}

function GroupPanes({ id, employees, collapsed, onToggle, meName }: { id: string; employees: V3Employee[]; collapsed: boolean; onToggle: () => void; meName: string }) {
  const group = useGroup(id);
  const card = group.session?.session.taskCard;
  const buildId = card?.stage === 'design' ? card.buildTaskId : null;
  const pane = { employees, collapsed, onToggle, conversation: group };
  return <><GroupMain group={group} employees={employees} meName={meName} />{buildId
    ? <ContinuedTaskRight key={buildId} id={buildId} {...pane} /> : <TaskRight group={group} {...pane} />}</>;
}

function ContinuedTaskRight({ id, ...pane }: { id: string; conversation: ReturnType<typeof useGroup>; employees: V3Employee[]; collapsed: boolean; onToggle: () => void }) {
  return <TaskRight group={useGroup(id)} {...pane} />;
}

function DmMain({ employee, chats, onChatsChanged }: { employee: V3Employee | undefined; chats: ChatSummary[]; onChatsChanged: () => void }) {
  const existing = employee ? chats.find((chat) => chat.employeeId === employee.id) : undefined;
  const [view, setView] = useState<ChatView>();
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setView(undefined);
    if (!existing) return;
    const controller = new AbortController();
    openChatStream(existing.id, controller.signal, {
      snapshot: setView,
      turn: (turn: ChatTurn) => setView((current) => current && { ...current, turns: current.turns.some((item) => item.id === turn.id) ? current.turns.map((item) => item.id === turn.id ? turn : item) : [...current.turns, turn] }),
      disconnected: () => undefined,
    });
    return () => controller.abort();
  }, [existing?.id]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [view?.turns.length, view?.turns.at(-1)?.reply]);
  if (!employee) return <section className="pane mainpane"><div className="thread"><div className="thread-inner"><div className="sys">员工不存在或你没有权限查看。</div></div></div></section>;
  const send = async () => {
    const text = input.current?.value.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const id = existing?.id ?? (await chatApi.create(undefined, employee.id)).id;
      await chatApi.send(id, text);
      if (input.current) input.current.value = '';
      onChatsChanged();
    } finally { setSending(false); }
  };
  return (
    <section className="pane mainpane">
      <div className="main-head"><EmpAv employee={employee} lg /><div className="title"><b>{employee.name}</b>
        <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{employee.skillLabel ?? ''}{employee.responsibility ? ` · ${employee.responsibility}` : ''} · 单独沟通，内容只进入它自己的记忆</div></div></div>
      <div className="thread" ref={thread}><div className="thread-inner">
        {!view?.turns.length && <div className="sys">{`和${employee.name}的单独对话 · 私聊只读，不会修改代码或执行命令`}</div>}
        {(view?.turns ?? []).map((turn) => <Fragment key={turn.id}>
          <div className="m me"><div className="bubble">{turn.text}</div></div>
          <div className="m"><EmpAv employee={employee} lg /><div className="body"><div className="who">{employee.name}<small>{employee.skillLabel ?? ''}</small></div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{turn.reply || (turn.state === 'running' ? '…' : turn.state === 'failed' ? '这次没有回复成功，请重试。' : '')}</div></div></div>
        </Fragment>)}
      </div></div>
      <div className="composer-wrap"><div className="composer"><textarea ref={input} rows={1} placeholder={`和${employee.name}单独聊…`} aria-label="私聊输入"
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
        <div className="cbar"><span className="grow" /><button type="button" className="icon mic" title="二期：语音对话与会议记录">🎙</button>
          <button type="button" className="send" title="发送（Enter）" disabled={sending} onClick={() => void send()}>↑</button></div></div></div>
    </section>
  );
}

function RightPane({ collapsed, onToggle, employees, profile, canManage = false }: { collapsed: boolean; onToggle: () => void; employees: V3Employee[]; profile?: V3Employee | undefined; canManage?: boolean }) {
  if (profile) return (
    <section className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button><div className="rail-stack"><span><EmpAv employee={profile} /></span></div></div>
      <div className="ph"><h3>员工档案</h3><button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey={'profile:' + profile.id}><Profile key={profile.id} employee={profile} canManage={canManage} /></FadePb>
    </section>
  );
  return (
    <section className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button>
        <div className="rail-stack">{employees.map((employee) => <span key={employee.id}><Av name={employee.name} color={colorOf(employee)} /></span>)}</div></div>
      <div className="ph"><h3>计划与执行</h3><button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <FadePb fadeKey="empty">
        <div className="ghost-plan"><div className="gl w60" /><div className="gl w90" /><div className="gl w75" /><div className="gl w40" /></div>
        <div className="empty" style={{ paddingTop: 14 }}>聊清楚需求后，这里会实时展开：<br />谁在做、做到哪、哪里要你拍板。</div>
      </FadePb>
    </section>
  );
}
