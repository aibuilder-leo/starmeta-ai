import { Question } from './ChatComposer';
import { readyForProject } from '../employee/assignments';
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { MeetingListQuery, type GroupSummary, type GroupMessage, type MeetingNote, type MeetingMember, type SharedMinute, type MeetingAction } from '@starmeta-ai/contracts/rd/browser';
import { Markdown } from '../Markdown';
import { rdFetch } from '../../rd-transport';
import type { Project, V3Employee } from '../types';
import { DiscussionActions } from './DiscussionActions';
import { WorkspaceIcon } from './WorkspaceIcon';
import { teamDelivery } from './AutoTeam';
import { GroupWorkCard, GroupWorkList, useGroupWorks, workPath } from './GroupWork';
import { post, rd, RdApiError } from '../http';
import { chatApi } from '../chat/transport';
import { cardApi } from './TaskCard';
import { meetingLink, shellLink } from './route';
import { PersonalMeetingLink } from '../assistant/Entry';
import { AssistantMark, Av, EmpAv, employeeRole, meColor } from './parts';
import { useGroupMentions } from './GroupMentions';
import { transcribe, Voice } from './Voice';
import { browserRequestId } from '../../browser-request-id';
import { HostedMeetings } from './HostedMeetings';
import { organizeMeeting } from '../meetings';
import { MeetingReader, NoteList } from './MeetingReader';
import { ReviewTools, SharedNotes } from './MeetingReview';
import { MeetingActions } from './MeetingActions';
import { WpsMeetingEntryCard, WpsMeetingGrantCard } from './WpsMeetingGrant';

const message = (e: unknown) => e instanceof Error ? e.message : '请求失败，请稍后重试';
const groupPath = (id: string) => '/api/groups/' + encodeURIComponent(id);
const demandCommand = /^\/do(?:\s+|$)/iu;
export interface Features { research?: boolean; groups: boolean; speech: boolean; meetings: boolean; simulated: boolean }
type Side = { reveal?: (() => void) | undefined; collapsed: boolean; onToggle: () => void; refreshChats: () => void; speech: boolean };
function SidePanel({ title, children, collapsed, onToggle }: Side & { title: string; children: ReactNode }) {
  return <section aria-label={title} className={collapsed ? 'pane collapsed' : 'pane'}>
    <div className="rail"><button className="icon" title="展开" onClick={onToggle}>◫</button></div>
    <div className="ph"><h2>{title}</h2><button className="icon" title="收起" onClick={onToggle}>⟩</button></div>
    <div className="pb">{children}</div></section>;
}

function useDraft(refresh: () => void) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const create = async (project: string, text: string, design = false, meetingActionId?: string) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const chat = await chatApi.create(project);
      const card = await cardApi.generate(chat.id, text, {designFirst:design, meetingActionId});
      if (card.state !== 'proposed' && card.state !== 'paused') throw Error('未生成任务卡');
      refresh();
      location.hash = shellLink('/chat/' + encodeURIComponent(chat.id));
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  return { create, busy, error };
}

function watchGroup(id: string, update: () => void, signal: AbortSignal) {
  void (async () => {
    while (!signal.aborted) {
      try {
        const result = await rdFetch(groupPath(id) + '/stream', { signal, headers: { Accept: 'text/event-stream' } });
        if (!result.ok || !result.body) { update(); return; }
        const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending = '';
        try {
          while (!signal.aborted) {
            const item = await reader.read();
            if (item.done) break;
            pending += item.value;
            const frames = pending.split('\n\n');
            pending = frames.pop() ?? '';
            if (frames.some(frame => frame.startsWith('event: change'))) update();
          }
        } finally { reader.releaseLock(); }
      } catch { if (signal.aborted) return; }
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 2000));
    }
  })();
}

interface GroupMinutes {
  id: string; version: number; projectId: string; title: string; text: string; count: number;
}

/** Keep only complete, posted messages. The draft lives in this tab until the manager confirms sharing. */
function minutesDraft(group: GroupSummary, messages: GroupMessage[], members: V3Employee[]): GroupMinutes {
  const lines: string[] = [];
  let size = 0;
  for (const item of messages.slice().reverse()) {
    if (item.state !== 'posted' || !item.text.trim()) continue;
    const speaker = item.authorKind === 'employee' ? members.find(e => e.id === item.authorId)?.name || '员工' : '项目成员';
    const line = speaker + '：' + item.text;
    if (size + line.length > 32000 || lines.length === 30) break;
    lines.unshift(line);
    size += line.length + 2;
  }
  return { id: group.id, version: group.version, projectId: group.projectId, title: group.name, text: lines.join('\n\n'), count: lines.length };
}

export function ManualGroup({ id, employees, edit, groupProjects, meetings, userId, latestGroup, initialRequest, onPrepared, ...side }: Side & {
  id: string; groupProjects: Project[]; meetings: boolean; employees: V3Employee[]; edit: (group: GroupSummary) => void;
  userId: string; latestGroup: GroupSummary | undefined; initialRequest: string; onPrepared: () => void;
}) {
  const [group, setGroup] = useState<GroupSummary>();
  const { works, error: workError } = useGroupWorks(group);
  const [diffOnly, setDiffOnly] = useState(false);
  const [previewPlan, setPreviewPlan] = useState(false);
  const [sendError, setSendError] = useState('');
  const [minutes, setMinutes] = useState<GroupMinutes>();
  const [items, setItems] = useState<GroupMessage[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const cursor = useRef<number | undefined>(undefined), version = useRef(0);
  const draft = useDraft(side.refreshChats);
  const refresh = useCallback(async () => {
    const ticket = ++version.current, path = groupPath(id), after = cursor.current;
    try {
      const [current, page] = await Promise.all([rd<GroupSummary>(path), rd<{ messages: GroupMessage[] }>(path + '/messages' + (after !== undefined ? '?after=' + after : ''))]);
      if (ticket !== version.current) return;
      setError(''); setGroup(current);
      setMinutes(m => m && current.canManage && current.projectId===m.projectId && current.version===m.version ? m : undefined);
      const pending = page.messages.find(row => row.state === 'running');
      cursor.current = pending ? pending.seq - 1 : page.messages.at(-1)?.seq ?? after;
      setItems(previous => {
        const byId = new Map(previous.map(row => [row.id, row]));
        for (const row of page.messages) byId.set(row.id, row);
        return [...byId.values()].slice(-500);
      });
    } catch (e) { if (ticket === version.current) { setGroup(undefined); setMinutes(undefined); setItems([]); cursor.current = undefined; setError(message(e)); } }
  }, [id]);
  useEffect(() => {
    const controller = new AbortController();
    void refresh();
    watchGroup(id, () => void refresh(), controller.signal);
    return () => { controller.abort(); version.current++; };
  }, [id, refresh]);
  // Saving the open group keeps the same URL, including when the SSE stream is disconnected.
  useEffect(() => {
    if (latestGroup && group && (latestGroup.version > group.version ||
        latestGroup.version === group.version && latestGroup.name !== group.name)) void refresh();
  }, [latestGroup, group?.version, group?.name, refresh]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [items, works[0]?.id]);
  useEffect(() => { if (initialRequest) onPrepared(); }, [initialRequest, onPrepared]);
  const dispatchProject = groupProjects.find(p => p.id === group?.projectId);
  const managedProject = group?.canManage ? dispatchProject : undefined;
  const members = employees.filter(e => group?.employeeIds.includes(e.id));
  const lead = members.find(e => e.id === group?.team?.leadEmployeeId);
  const smart = group?.team?.mode === 'smart';
  const organizer = smart ? 'SkyCoder' : lead?.name ?? '待确认';
  const canPrepare = group && !!dispatchProject;
  const canDispatch = !!canPrepare && !!group.team;
  const label = (id: string) => id === userId ? '我' : (group?.people?.find(p => p.userId === id)?.displayName || '项目成员');
  const composer = useGroupMentions(members.filter(e => !e.projectReadiness || readyForProject(e, group?.projectId)), 'discussion',
    busy || !group, Boolean(managedProject), initialRequest ? '/do ' + initialRequest : '');
  const { text, mentionIds } = composer;
  useEffect(() => { setSendError(''); }, [text, diffOnly, previewPlan]);
  const demand = demandCommand.test(text.trim());
  const content = text.trim().replace(demandCommand, '');
  const disabled = busy || !group || !content || content.length > 4000 || (demand && !canDispatch);
  const send = async () => {
    if (disabled || !group) return;
    setBusy(true); setSendError('');
    try {
      if (demand) await post(workPath(id), { text: content, expectedVersion: group.version,
        ...(!previewPlan ? { autoStart: true } : {}), ...(diffOnly ? { diffOnly: true } : {}) }, true);
      else await post(groupPath(id) + '/messages', { text, mentionIds, expectedVersion: group.version }, true);
      composer.reset('', true); setDiffOnly(false); setPreviewPlan(false); await refresh();
    } catch (e) { setSendError(message(e)); } finally { setBusy(false); }
  };
  const retry = async (row: GroupMessage) => {
    try { cursor.current = row.seq - 1; await post(groupPath(id) + '/messages/' + encodeURIComponent(row.id) + '/retry', {}); await refresh(); }
    catch (e) { setError(message(e)); }
  };
  const context = items.filter(m => m.authorKind === 'user' && m.state === 'posted' && m.text.trim()).slice(-3);
  const byMessage = new Map(works.map(work => [work.messageId, work]));
  const previous = works.filter(work => work.canStart && !items.some(item => item.id === work.messageId));
  const request = context.map(m => m.text).join('\n');
  const project = meetings ? managedProject : undefined;
  if (minutes && project && project.id===minutes.projectId && group?.version===minutes.version) {
    return <Meetings key={minutes.id} project={project} fromGroup={minutes} onBack={()=>setMinutes(undefined)} {...side} />;
  }
  const ready = project && group && !items.some(m=>m.state==='running') ? minutesDraft(group,items,members) : undefined;
  return <><main className="pane mainpane discussion-pane"><div className="main-head"><span className="grp"><WorkspaceIcon name="hash"/></span><div className="title"><h1><b title={group?.name}>{group?.name ?? '群聊'}</b></h1>
    <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{group?.wps === 'history' ? 'WPS 历史群 · 已停止同步 · ' : group?.wps === 'linked' ? 'WPS 协作群 · ' : ''}{groupProjects.find(item=>item.id===group?.projectId)?.name ?? '群聊'} · {group?.team ? '主 Agent ' + organizer : '输入 @ 邀请员工'}</div></div>
    {group && side.reveal && <button type="button" className="open-activity" onClick={side.reveal} aria-label="群组成员">
      <span className="members">{members.slice(0,3).map(e=><EmpAv employee={e} key={e.id}/>)}</span>
      群成员</button>}
    {group && managedProject && <><button className="btn sm" onClick={() => edit(group)}>管理群组</button>
      <button className="btn sm" onClick={() => {
        if (!window.confirm(`解散“${group.name}”？群消息和审计记录会保留，群将不再接受新消息。`)) return;
        setBusy(true); setSendError('');
        void rd(groupPath(group.id), { method: 'PATCH', body: { expectedVersion: group.version, archived: true }, idempotencyKey: browserRequestId() })
          .then(() => { location.hash = shellLink('/'); side.refreshChats(); })
          .catch(e => setSendError(message(e))).finally(() => setBusy(false));
      }}>解散群组</button></>}</div>
    <div className="thread" ref={thread} role="region" aria-label="群聊记录" tabIndex={0}><div className="thread-inner">
      {!items.length && (canDispatch && lead ? <div className="group-welcome">
        {smart ? <AssistantMark/> : <EmpAv employee={lead} lg />}
        <h2>{organizer}负责协调开发和交付</h2>
        <p>普通消息只讨论。要开工，点「提需求」或输入 /do，发出后由 SkyCoder 组队分工。</p>
      </div> : <div className="empty">{group ? '在这里讨论需求，点名邀请员工发言。' : error || '正在读取…'}</div>)}
      {group && !!previous.length &&
        <details className="group-previous"><summary>查看更早的待确认需求</summary>
          {previous.map(work =>
            <Fragment key={work.id}><Markdown text={work.text} className="shell-answer"/>
              <GroupWorkCard work={work} group={group} employees={employees} canDispatch={canDispatch} refresh={refresh} /></Fragment>)}
        </details>}
      {items.map(row => {
        const employee = row.authorKind === 'employee' ? members.find(e => e.id === row.authorId) : undefined;
        const work = byMessage.get(row.id);
        const citations = group && meetings && row.authorKind === 'employee' && row.state === 'posted'
          ? row.meetingSources?.map(source => ({ href: meetingLink(group.projectId, source.noteId), title: source.title + ' · ' + source.locator }))
          : undefined;
        return <Fragment key={row.id}>
          {row.authorKind === 'user' && row.authorId === userId ? <div className="m me"><Question text={row.text}/></div>
          : <div className="m">{employee && <EmpAv employee={employee} lg />}<div className="body">
          <div className="who">{employee?.name || (row.authorKind === 'user' ? label(row.authorId) : '员工')}<small>{employee && employeeRole(employee) !== employee.name && employeeRole(employee)}</small></div>
          {row.state === 'running' ? '正在回复…' : row.state === 'failed' ? <>暂不可用 <button className="btn sm" onClick={() => void retry(row)}>重试</button></> :
            row.authorKind === 'employee' ? <Markdown text={row.text} className="shell-answer" headingTag="h2" meetingLinks={citations} /> :
            <Markdown text={row.text} className="shell-answer"/>}
          {!!citations?.length && <div className="fi-s" role="group" aria-label="引用的会议纪要">{citations.map((link, i) =>
            <div key={i} style={{ overflowWrap: 'anywhere' }}><a className="v3-md-link" href={link.href}>[纪要{i + 1}] {link.title}</a></div>)}</div>}
          {!!row.sources?.length && <div className="fi-s">来源{row.sources.map((url,i) =>
            <div key={url} style={{ overflowWrap: 'anywhere' }}>{'[' + (i+1) + '] '}<a href={url} target="_blank" rel="noreferrer noopener">{url}</a></div>)}</div>}</div></div>}
          {work && group && <GroupWorkCard work={work} group={group} employees={employees} canDispatch={canDispatch} refresh={refresh} />}
        </Fragment>;
      })}
    </div></div>
    <div className="composer-wrap discussion-footer">
      {(error || workError) && <div role="alert" className="hint">{error || workError} <button className="btn sm" onClick={() => void refresh()}>重试</button></div>}
      {sendError && <div role="alert" className="hint">{sendError} 发送内容已保留。
        <button className="btn sm" disabled={disabled} onClick={() => void send()}>重试发送</button>
        <button className="btn sm" onClick={() => { setSendError(''); void refresh(); }}>刷新群组</button></div>}
      {draft.error && <div role="alert" className="hint">任务草稿未生成。{draft.error}</div>}
      {draft.busy && <div role="status" className="hint">正在整理任务，完成后会打开草稿供你确认。</div>}
      {(canDispatch || demand) && <div className="draft-purpose group-purpose" data-active={demand || undefined}>
        {demand ? <>
          <span role="status">{!canDispatch ? (!group?.team ? '请先在管理群组中设置主 Agent。' : '需要项目派活权限。') :
            busy ? (previewPlan ? '主 Agent 正在安排分工…' : '主 Agent 正在分工并启动任务…') :
            previewPlan ? '需求和分工对群内可见，确认后才开始。' :
            '发送后自动分工并开工，项目成员可按权限查看。' + teamDelivery(dispatchProject, diffOnly)}</span>
          <button type="button" disabled={busy} onClick={() => composer.reset(content, true)}>仅讨论</button>
        </> : <button type="button" disabled={busy} onClick={() => composer.reset('/do ' + text, true)}><WorkspaceIcon name="task"/>提需求</button>}
      </div>}
      <div className="composer group-composer">
      {composer.editor(() => void send())}
      {!demand && !!mentionIds.length && <p className="mention-audience" aria-live="polite">将邀请 <b>{mentionIds.map(id => members.find(m => m.id === id)?.name).join('、')}</b> 在群里回复</p>}
      {content.length > 4000 && <p role="alert" className="mention-audience">群消息最多 4000 字，请缩短后再发送。</p>}
      <div className="cbar">{!demand && composer.button}
        {demand && canDispatch && <>
          <label className="group-diff"><input type="checkbox" checked={previewPlan} disabled={busy}
            onChange={e => setPreviewPlan(e.target.checked)} />先确认分工</label>
          <label className="group-diff"><input type="checkbox" checked={diffOnly} disabled={busy}
            onChange={e => setDiffOnly(e.target.checked)} />仅交付代码差异</label>
        </>}
        {canPrepare && !demand && <DiscussionActions taskCount={context.length} truncated={request.length>3000}
          minutesCount={ready?.count ?? 0} busy={draft.busy}
          onTask={() => void draft.create(group.projectId, request.slice(-3000))}
          onMinutes={() => setMinutes(ready)}/>}
        <span className="grow" /><Voice enabled={side.speech} onText={composer.append} />
        <button className="send" disabled={disabled} aria-label={demand ? '发送需求' : '发送群消息'} onClick={() => void send()}><WorkspaceIcon name="send" size={19}/></button></div>
    </div></div></main>
    <SidePanel {...side} title="群组成员">
      {group && <GroupWorkList works={works} version={group.version} />}
      <div className="grp-t">点名讨论 <span>{members.length}</span></div>
      {group && !members.length && <div className="mention-guide">{composer.empty}</div>}
      {members.map(e => <div key={e.id} className="done-i"><EmpAv employee={e} /><span className="grow">{e.name}</span>
        {lead?.id === e.id && <span className="chip run">{smart ? '牵头岗位' : '主 Agent'}</span>}
        <button className="btn sm" disabled={busy || demand || !!composer.reason(e)} onClick={() => { composer.insert(e); if (matchMedia('(max-width: 900px)').matches) side.onToggle(); }}>{composer.reason(e) || '@ 提问'}</button></div>)}
      {!!group?.userIds.length && <><div className="grp-t">群内同事 <span>{group.userIds.length}</span></div>
        {group.userIds.map(id => <div key={id} className="done-i"><Av name={label(id)} color={meColor} /><span className="grow">{label(id)}</span></div>)}</>}
    </SidePanel></>;
}

const labels = { discussion: '讨论和待确认的事', decisions: '决定', todos: '待办', candidates: '需求候选' };
const unavailable = '这份纪要不存在或你没有查看权限。';
export function Meetings({ project, noteId, fromGroup, onBack, wps, ...side }: Side & { project: Project; noteId?: string | undefined; fromGroup?: GroupMinutes; onBack?: ()=>void; wps?: 'grant' | 'entry' | undefined }) {
  const [access, setAccess] = useState<{ viewerId?: string; members: MeetingMember[]; assigned: MeetingAction[] }>({ members: [], assigned: [] });
  const [trash,setTrash]=useState<Pick<MeetingNote,'id'|'title'>[]>([]);
  const [deleting,setDeleting]=useState<MeetingNote>();
  const [trashError,setTrashError]=useState('');
  const [organizeError, setOrganizeError] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [changing,setChanging]=useState(false);
  const [extra,setExtra]=useState<{recipients:MeetingMember[];shared:SharedMinute[];assistant:boolean}>({recipients:[],shared:[],assistant:false});
  const [notes, setNotes] = useState<MeetingNote[]>([]);
  const [canEdit, setCanEdit] = useState(true);
  const [title, setTitle] = useState(fromGroup?.title ?? ''), [text, setText] = useState(fromGroup?.text ?? '');
  const [manualOpen,setManualOpen]=useState(Boolean(fromGroup));
  const [selection, setSelected] = useState<MeetingNote>();
  const selected = noteId === undefined || selection?.id === noteId ? selection : undefined;
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const draft = useDraft(side.refreshChats);
  const controller = useRef<AbortController | undefined>(undefined);
  const load = useCallback(() => {
    const signal = controller.current?.signal;
    const query = new URLSearchParams({ projectId: project.id });
    if (noteId !== undefined) {
      if (!MeetingListQuery.safeParse({ projectId: project.id, noteId }).success) { setError(unavailable); return; }
      query.set('noteId', noteId);
    }
    void rd<{ notes: MeetingNote[]; viewerId: string; assigned?: MeetingAction[]; trash?:Pick<MeetingNote,'id'|'title'>[];recipients?:MeetingMember[];shared?:SharedMinute[];assistant?:boolean; members?: MeetingMember[]; canEdit?: boolean }>('/api/meetings?' + query, { signal })
      .then(v => {
        if (signal?.aborted) return;
        const visible = v.notes.filter(n => n.projectId === project.id);
        setAccess({ viewerId: v.viewerId, assigned: v.assigned ?? [], members: v.members ?? [] });
        setTrash(v.trash??[]);
        setExtra({recipients:v.recipients??[],shared:v.shared??[],assistant:!!v.assistant});
        setNotes(visible); setCanEdit(v.canEdit !== false);
        const target = visible.find(n => n.id === noteId);
        if (noteId !== undefined) setSelected(target);
        else setSelected(current => current && (visible.find(n => n.id === current.id) ?? current));
        setError(noteId !== undefined && !target ? unavailable : '');
      }).catch(e => {
        if (signal?.aborted) return;
        if (e instanceof RdApiError && [401, 403, 404].includes(e.status)) {
          setTrash([]);setDeleting(undefined);setExtra({recipients:[],shared:[],assistant:false}); setAccess({ members: [], assigned: [] }); setNotes([]); setSelected(undefined); setCanEdit(false);
          setError(noteId !== undefined ? unavailable : message(e));
        } else setError(message(e));
      });
  }, [project.id, noteId]);
  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    setBusy(false); setAccepted(false); setOrganizeError('');
    setSelected(undefined); setError(''); load();
    return () => request.abort();
  }, [load]);
  // Refresh pending WPS receipts without resetting the active form or transcript filters.
  const pendingReceipt = (selected?.actions ?? access.assigned).some(item => item.tracking?.delivery === 'pending');
  useEffect(() => {
    if (!pendingReceipt && !extra.shared.length) return;
    const timer = window.setInterval(() => { if (!document.hidden) load(); }, 6000);
    return () => window.clearInterval(timer);
  }, [pendingReceipt, extra.shared.length, load]);
  const select = (note?: MeetingNote) => {
    if (fromGroup || (note && !MeetingListQuery.safeParse({ projectId: project.id, noteId: note.id }).success)) setSelected(note);
    else if (noteId !== note?.id) location.hash = meetingLink(project.id, note?.id);
    else setSelected(note);
  };
  const changeTrash=async(id:string,deleted:boolean)=>{
    if(changing)return;
    setChanging(true);setTrashError('');
    try{
      await post('/api/meetings/trash',{projectId:project.id,noteId:id,deleted});
      setDeleting(undefined);
      if(deleted && selected?.id===id){
        setSelected(undefined);
        if(noteId){select();return;}
      }
      load();
    }catch(e){setTrashError(message(e));}finally{setChanging(false);}
  };
  const organize = async () => {
    if (busy || !text.trim() || !title.trim() || text.length > 32000) return;
    const signal = controller.current!.signal;
    setBusy(true); setError(''); setOrganizeError('');
    try {
      if (fromGroup) {
        const current=await rd<GroupSummary>(groupPath(fromGroup.id),{signal});
        if (signal?.aborted) return;
        if (!current.canManage || current.id!==fromGroup.id || current.projectId!==project.id || current.version!==fromGroup.version) {
          throw Error('群组权限已变更，请返回群聊重新核对。');
        }
      }
      const note = await organizeMeeting({ title, text, projectId: project.id }, signal, () => setAccepted(true));
      if (signal.aborted) return;
      setSelected(note); setTitle(''); setText(''); setManualOpen(Boolean(fromGroup)); load();
    } catch (e) {
      if (signal.aborted) return;
      setOrganizeError(e instanceof TypeError || (e instanceof RdApiError && e.status >= 500)
        ? '暂时没收到整理结果。原文还在，重试会先查这次的进度。' : message(e));
    } finally {
      if (!signal.aborted) { setBusy(false); setAccepted(false); }
    }
  };
  return <><main className="pane mainpane"><div className="main-head">
    {onBack && <button className="btn sm" disabled={busy} onClick={onBack}>返回群聊</button>}
    <div className="title"><h1><b>会议纪要</b></h1></div>
    {side.reveal && <button className="open-activity" onClick={side.reveal}>历史纪要</button>}<span className="bind">⌂ {project.name}</span></div>
    <div className="thread notes-thread" key={selected?.id ?? project.id} role="region" aria-label="会议内容" tabIndex={0}><div className="thread-inner notes-layout">
    {!selected && !fromGroup && !noteId && <SharedNotes items={extra.shared}/>}
    {!selected && !fromGroup && !noteId && access.assigned.length > 0 &&
      <MeetingActions actions={access.assigned} viewerId={access.viewerId} members={[]} assigned canEdit={false} drafting={false}
        onChanged={() => load()} onTask={() => {}} />}
    {wps==='entry' && !fromGroup && !selected && noteId===undefined && canEdit && access.members.some(member=>member.userId===access.viewerId) &&
      <HostedMeetings key={'hosted-'+project.id} projectId={project.id}/>}
    {wps && !fromGroup && !selected && noteId === undefined && canEdit &&
      (wps === 'grant' ? <WpsMeetingGrantCard key={project.id} project={project} onSaved={load} /> :
        <WpsMeetingEntryCard key={project.id} projectId={project.id} onSaved={load} />)}
    {!selected && noteId !== undefined ? (error ? <a className="back" href={meetingLink(project.id)}>‹ 返回我的纪要</a>
      : <div className="empty" role="status">正在读取纪要…</div>) : !selected ? !manualOpen && wps ? null : <section className="notes-manual">
      {fromGroup ? <h2>整理这次讨论</h2> :
        <button type="button" className="notes-manual-toggle" aria-controls="manual-minutes" aria-expanded={manualOpen}
          disabled={busy} onClick={()=>setManualOpen(open=>!open)}>
          <WorkspaceIcon name="write" size={16}/>手动整理
          <small>{accepted?'正在整理':text||title?'有未提交的草稿':side.speech?'粘贴记录或上传录音':'粘贴会议记录'}</small>
          <WorkspaceIcon name="chevron" size={16}/>
        </button>}
      <div id="manual-minutes" hidden={!manualOpen}>
      {fromGroup && <p className="group-minute-notice">已选取「{fromGroup.title}」最近 {fromGroup.count} 条完整消息。只有你可以查看原文和纪要。</p>}
      <label className="fl minutes-title">会议主题<input type="text" maxLength={100} readOnly={busy} value={title} onChange={e => { setTitle(e.target.value); setOrganizeError(''); }} placeholder="例如，订单筛选方案讨论" /></label>
      <div className="composer minutes-body"><textarea rows={5} maxLength={32000} aria-label="会议原文" placeholder="粘贴会议记录，确认后整理" readOnly={busy} value={text} onChange={e => { setText(e.target.value); setOrganizeError(''); }} />
        <div className="cbar">{side.speech && <label className="btn sm">上传录音<input type="file" accept="audio/webm,audio/wav,audio/mp4,audio/ogg,audio/mpeg" disabled={busy} hidden onChange={e => {
          const file = e.target.files?.[0]; if (!file) return;
          setBusy(true); void transcribe(file, controller.current!.signal).then(t => setText(current => current + t)).catch(e => setError(message(e))).finally(() => setBusy(false));
        }} /></label>}<span className="grow" /><Voice enabled={side.speech && !busy} onText={value => setText(t => t + value)} />
        <button className="btn ink" disabled={busy || !title.trim() || !text.trim() || text.length > 32000} onClick={() => void organize()}>{busy ? '整理中…' : fromGroup ? '确认并整理为个人纪要' : '整理纪要'}</button></div></div>
      {accepted && <p className="tip" role="status">已收到原文，正在整理决定和分工。完成后会存到“我的纪要”。</p>}
      {organizeError && <p role="alert">{organizeError} <button className="btn sm" disabled={busy || !canEdit} onClick={() => void organize()}>重试</button></p>}
      {text.length > 32000 && <p role="alert">原文超过 32000 字，请精简后再整理。</p>}
      {!fromGroup && <div className="notes-manual-foot"><span>仅本人可见</span><PersonalMeetingLink/></div>}
      </div></section> :
      <MeetingReader key={selected.id} note={selected}>
      {MeetingListQuery.safeParse({projectId:project.id,noteId:selected.id}).success && <ReviewTools note={selected} members={extra.recipients} edit={canEdit} reload={load}/>}
      {selected.summary.decisions.length > 0 && <section className="notes-decisions">
        <h3><WorkspaceIcon name="task" size={18}/>决定</h3>
        <ul>{selected.summary.decisions.map((decision,i) => <li key={i}>{decision}</li>)}</ul>
      </section>}
      {(Object.keys(labels) as (keyof typeof labels)[]).filter(key => key !== 'decisions' && (!selected.actions || key === 'discussion') && selected.summary[key].length > 0)
        .map(key => <section key={key} className="notes-points"><h3>{labels[key]}</h3>
        {key === 'candidates' && <p className="tip">只把选中的内容写进任务卡。请核对交什么、怎么验，确认后才开工。</p>}
        <ul>{selected.summary[key].map((row, i) => <li key={i}>{row}
          {key === 'candidates' && <div className="acts"><button className="btn sm" disabled={draft.busy} onClick={() => void draft.create(project.id, row)}>整理成任务</button>
            <button className="btn sm" disabled={draft.busy} onClick={() => void draft.create(project.id, row, true)}>生成技术方案草稿</button></div>}</li>)}</ul>
      </section>)}
      {selected.actions && selected.actions.length > 0 && <MeetingActions watch={extra.assistant&&canEdit?{projectId:project.id,noteId:selected.id}:undefined} viewerId={access.viewerId} members={access.members} key={selected.id} actions={selected.actions} canEdit={canEdit} drafting={draft.busy} onChanged={saved => {
        // 旧纪要全部完成后不再出现在列表里，详情直接用保存结果更新。
        if (saved) setSelected(note => note && { ...note, actions: note.actions?.map(item => item.id === saved.id ? saved : item) });
        load();
      }}
        onTask={(action, design) => void draft.create(project.id, action.text, design, action.id)} />}
      {!selected.actions?.length && !Object.values(selected.summary).some(entries => entries.length) &&
        <p className="tip">没整理出要点或待办。可以切换到会议原文核对。</p>}
      </MeetingReader>}
      {error && <p role="alert">{error} <button className="btn sm" onClick={load}>刷新列表</button></p>}
      {draft.error && <p role="alert">任务草稿没生成。{draft.error} 请在原条目上重试。</p>}
    </div></div></main>
    <SidePanel {...side} title="我的纪要">
      {!fromGroup && <button type="button" className="notes-new" onClick={() => {
        setManualOpen(true); select(); if (matchMedia('(max-width: 900px)').matches) side.onToggle();
      }}><WorkspaceIcon name="plus" size={16}/>新纪要</button>}
      {fromGroup && !selected && <div className="tip">核对选取内容后再整理，也可以直接返回群聊。</div>}
      {!notes.length && !fromGroup && noteId === undefined && <div className="empty">暂无纪要</div>}
      {deleting&&<div className="notes-trash-confirm" role="group" aria-label="确认删除">
        <strong>删除「{deleting.title}」？</strong>
        <p>移到回收站会撤回摘录、停止个人跟进。已创建的任务不受影响。</p>
        <div className="notes-bar"><button className="btn sm" disabled={changing} onClick={()=>{setDeleting(undefined);setTrashError('');}}>取消</button>
        <button className="btn sm ink" disabled={changing} onClick={()=>void changeTrash(deleting.id,true)}>移到回收站</button></div>
      </div>}
      {trashError&&<p role="alert">{trashError}</p>}
      {(!fromGroup || selected) && <NoteList pending={changing} remove={canEdit&&!fromGroup?note=>{setDeleting(note);setTrashError('');}:undefined} notes={notes} current={selected?.id} open={note => {
        select(note); if (matchMedia('(max-width: 900px)').matches) side.onToggle();
      }}/>}
      {!fromGroup&&trash.length>0&&<details className="notes-recycle"><summary>回收站 · {trash.length}</summary>
        {trash.map(note=><div className="notes-hosted" key={note.id}><span>{note.title}</span>
          <button className="btn sm" disabled={changing} onClick={()=>void changeTrash(note.id,false)}>恢复</button></div>)}
      </details>}
    </SidePanel></>;
}
