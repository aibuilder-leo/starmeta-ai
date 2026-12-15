import { readyForProject } from '../employee/assignments';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { GROUP_EMPLOYEE_LIMIT, type GroupPerson, type GroupSummary, type GroupMessage, type MeetingNote } from '@starmeta-ai/contracts/rd/browser';
import { Markdown } from '../Markdown';
import { oidcMode, rdFetch } from '../../rd-transport';
import { browserRequestId } from '../../browser-request-id';
import type { Project, V3Employee } from '../types';
import { DiscussionActions } from './DiscussionActions';
import { WorkspaceIcon } from './WorkspaceIcon';
import { GroupPeople } from './GroupPeople';
import { post, rd } from '../http';
import { chatApi } from '../chat/transport';
import { cardApi } from './TaskCard';
import { shellLink } from './route';
import { Av, EmpAv, employeeRole, meColor } from './parts';
import { useGroupMentions } from './GroupMentions';
import { transcribe, Voice } from './Voice';

const message = (e: unknown) => e instanceof Error ? e.message : '请求失败，请稍后重试';
const groupPath = (id: string) => '/api/groups/' + encodeURIComponent(id);
const flip = (selected: string[], id: string) => selected.includes(id) ? selected.filter(i => i !== id) : [...selected, id];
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
  const create = async (project: string, text: string, design = false) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const chat = await chatApi.create(project);
      const card = await cardApi.generate(chat.id, text, design);
      if (card.state !== 'proposed' && card.state !== 'paused') throw Error('未生成任务卡');
      refresh();
      location.hash = shellLink('/chat/' + encodeURIComponent(chat.id));
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  return { create, busy, error };
}

export function GroupDialog({ projects, employees, projectId, group, close, saved, research, userId }: {
  research: boolean; userId: string;
  projects: Project[]; employees: V3Employee[]; projectId: string; group?: GroupSummary | undefined;
  close: () => void; saved: (value: GroupSummary) => void;
}) {
  const [project, setProject] = useState(group?.projectId ?? projectId);
  const [name, setName] = useState(group?.name ?? '');
  const [members, setMembers] = useState(group?.employeeIds ?? []);
  const [people, setPeople] = useState<GroupPerson[]>(() => (group?.userIds ?? []).filter(id => id !== userId).map(id =>
    group?.people?.find(person => person.userId === id) ?? { userId: id, displayName: '原群成员' }));
  const inScope = projects.some(item => item.id === project);
  const online = employees.filter(e => readyForProject(e, project));
  const unavailable = members.filter(id => !online.some(row => row.id === id));
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const save = async () => {
    if (!inScope || busy) return;
    setBusy(true); setError('');
    try {
      const body = { name, userIds: people.map(p => p.userId), employeeIds: members };
      const value = group ? await rd<GroupSummary>(groupPath(group.id), { method: 'PATCH', body: { ...body, expectedVersion: group.version }, idempotencyKey: browserRequestId() })
        : await post<GroupSummary>('/api/groups', { ...body, projectId: project }, true);
      saved(value);
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  return <div className="modal-bg" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="modal group-dialog" role="dialog" aria-modal="true" aria-label={group ? '管理群组' : '新建群组'}>
      <div className="group-intro">
        <h2>{group ? '管理群组' : '新建群组'}</h2>
        <p>入群后可查看历史讨论，私聊仅本人可见。</p>
      </div>
      <div className="group-scroll">
        <input type="text" aria-label="群名称" value={name} maxLength={60} placeholder="例如，支付改造讨论组" onChange={e => setName(e.target.value)} />
        {(group || oidcMode || projects.length !== 1) && <label className="fl">项目<select value={inScope ? project : ''} disabled={Boolean(group) || busy} onChange={e => {
          setProject(e.target.value); setMembers([]); setPeople([]); setError('');
        }}>
          {!inScope && <option value="" disabled>项目权限已变更</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
        {inScope && <>
          <div className="grp-t">数字员工 <span>{members.length ? '已选 ' + members.length + ' 位' : '入群后可 @ 提问'}</span></div>
          {!online.length && <div className="mention-guide">此项目还没有在线员工。请先将员工绑定到项目并上线。</div>}
          {unavailable.map(id => <div className="done-i" key={id}><span className="grow">{employees.find(e => e.id === id)?.name ?? '原群员工'} · 已下线</span>
            <button type="button" className="btn sm" onClick={() => setMembers(flip(members, id))}>从群移除</button></div>)}
          {online.map(e => <label className="pick" key={e.id}>
            <EmpAv employee={e} /><span className="grow">{e.name}
              <span className="group-duty">{[employeeRole(e), e.responsibility].filter(Boolean).join(' · ')}</span></span>
            <input type="checkbox" aria-label={e.name} checked={members.includes(e.id)}
              disabled={!members.includes(e.id) && members.length >= GROUP_EMPLOYEE_LIMIT} onChange={() => setMembers(flip(members, e.id))} /></label>)}
          {members.length >= GROUP_EMPLOYEE_LIMIT && <div className="mention-guide">已达到 {GROUP_EMPLOYEE_LIMIT} 位员工上限。</div>}
          {!research && ([['首席科学家','实时信息收集'],['顾问','行业与产品顾问']] as const).map(([role, purpose]) =>
            <div key={role} className="pick" aria-disabled="true"><Av name={role} color={meColor} /><span className="grow">{role}
              <span className="group-duty">{purpose}</span></span><span className="pill">未启用检索</span></div>)}
          {oidcMode && <GroupPeople key={project} projectId={project} selected={people} onChange={setPeople} />}
          {!!unavailable.length && <div className="mention-guide">请先让离线员工上线，或从群移除后保存。</div>}
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="group-actions"><button className="btn" onClick={close}>取消</button>
        <button className="btn ink" aria-label={group ? '保存' : '创建群组'} disabled={!name.trim() || !inScope || busy || !!unavailable.length} onClick={() => void save()}>{group ? '保存' : '创建'}</button></div>
    </div></div>;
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

export function ManualGroup({ id, employees, edit, groupProjects, meetings, userId, ...side }: Side & { id: string; groupProjects: Project[]; meetings: boolean; employees: V3Employee[]; edit: (group: GroupSummary) => void; userId: string }) {
  const [group, setGroup] = useState<GroupSummary>();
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
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [items]);
  const managedProject = group?.canManage ? groupProjects.find(p => p.id === group.projectId) : undefined;
  const members = employees.filter(e => group?.employeeIds.includes(e.id));
  const label = (id: string) => id === userId ? '我' : (group?.people?.find(p => p.userId === id)?.displayName || '项目成员');
  const composer = useGroupMentions(members.filter(e => !e.projectReadiness || readyForProject(e, group?.projectId)), 'discussion', busy || !group, Boolean(managedProject));
  const { text, mentionIds } = composer;
  const send = async () => {
    if (!text.trim() || text.trim().length > 4000 || busy || !group) return;
    setBusy(true);
    try { await post(groupPath(id) + '/messages', { text, mentionIds, expectedVersion: group.version }, true); composer.reset('', true); await refresh(); }
    catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const retry = async (row: GroupMessage) => {
    try { cursor.current = row.seq - 1; await post(groupPath(id) + '/messages/' + encodeURIComponent(row.id) + '/retry', {}); await refresh(); }
    catch (e) { setError(message(e)); }
  };
  const context = items.filter(m => m.authorKind === 'user' && m.state === 'posted' && m.text.trim()).slice(-3);
  const request = context.map(m => m.text).join('\n');
  const canPrepare = group && groupProjects.some(p => p.id === group.projectId);
  const project = meetings ? managedProject : undefined;
  if (minutes && project && project.id===minutes.projectId && group?.version===minutes.version) {
    return <Meetings key={minutes.id} project={project} fromGroup={minutes} onBack={()=>setMinutes(undefined)} {...side} />;
  }
  const ready = project && group && !items.some(m=>m.state==='running') ? minutesDraft(group,items,members) : undefined;
  return <><main className="pane mainpane discussion-pane"><div className="main-head"><span className="grp"><WorkspaceIcon name="hash"/></span><div className="title"><h1><b>{group?.name ?? '群聊'}</b></h1>
    <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{groupProjects.find(item=>item.id===group?.projectId)?.name ?? '群聊'} · 输入 @ 邀请员工</div></div>
    {group && side.reveal && <button type="button" className="open-activity" onClick={side.reveal} aria-label="群组成员">
      <span className="members">{members.slice(0,3).map(e=><EmpAv employee={e} key={e.id}/>)}</span>
      群成员</button>}
    {group && managedProject && <button className="btn sm" onClick={() => edit(group)}>管理群组</button>}</div>
    <div className="thread" ref={thread} role="region" aria-label="群聊记录" tabIndex={0}><div className="thread-inner">
      {!items.length && <div className="empty">{group ? '在这里讨论需求，点名邀请员工发言。' : error || '正在读取…'}</div>}
      {items.map(row => {
        const employee = row.authorKind === 'employee' ? members.find(e => e.id === row.authorId) : undefined;
        if (row.authorKind === 'user' && row.authorId === userId) return <div key={row.id} className="m me"><div className="bubble">{row.text}</div></div>;
        return <div key={row.id} className="m">{employee && <EmpAv employee={employee} lg />}<div className="body">
          <div className="who">{employee?.name || (row.authorKind === 'user' ? label(row.authorId) : '员工')}<small>{employee && employeeRole(employee) !== employee.name && employeeRole(employee)}</small></div>
          {row.state === 'running' ? '正在回复…' : row.state === 'failed' ? <>暂不可用 <button className="btn sm" onClick={() => void retry(row)}>重试</button></> :
            row.authorKind === 'employee' ? <Markdown text={row.text} className="shell-answer" headingTag="h2" /> :
            <div style={{ whiteSpace: 'pre-wrap' }}>{row.text}</div>}
          {!!row.sources?.length && <div className="fi-s">来源{row.sources.map((url,i) =>
            <div key={url} style={{ overflowWrap: 'anywhere' }}>{'[' + (i+1) + '] '}<a href={url} target="_blank" rel="noreferrer noopener">{url}</a></div>)}</div>}</div></div>;
      })}
    </div></div>
    <div className="composer-wrap discussion-footer">
      {error && <div role="alert" className="hint">{error} <button className="btn sm" onClick={() => void refresh()}>重试</button></div>}
      {draft.error && <div role="alert" className="hint">任务草稿未生成。{draft.error}</div>}
      {draft.busy && <div role="status" className="hint">正在整理任务，完成后会打开草稿供你确认。</div>}
      <div className="composer group-composer">
      {composer.editor(() => void send())}
      {!!mentionIds.length && <p className="mention-audience" aria-live="polite">将邀请 <b>{mentionIds.map(id => members.find(m => m.id === id)?.name).join('、')}</b> 在群里回复</p>}
      {text.trim().length > 4000 && <p role="alert" className="mention-audience">群消息最多 4000 字，请缩短后再发送。</p>}
      <div className="cbar">{composer.button}
        {canPrepare && <DiscussionActions taskCount={context.length} truncated={request.length>3000}
          minutesCount={ready?.count ?? 0} busy={draft.busy}
          onTask={() => void draft.create(group.projectId, request.slice(-3000))}
          onMinutes={() => setMinutes(ready)}/>}
        <span className="grow" /><Voice enabled={side.speech} onText={composer.append} />
        <button className="send" disabled={busy || !group || !text.trim() || text.trim().length > 4000} aria-label="发送群消息" onClick={() => void send()}><WorkspaceIcon name="send" size={19}/></button></div>
    </div></div></main>
    <SidePanel {...side} title="群组成员"><div className="grp-t">点名讨论 <span>{members.length}</span></div>
      {group && !members.length && <div className="mention-guide">{composer.empty}</div>}
      {members.map(e => <div key={e.id} className="done-i"><EmpAv employee={e} /><span className="grow">{e.name}</span>
        <button className="btn sm" disabled={busy || !!composer.reason(e)} onClick={() => { composer.insert(e); if (matchMedia('(max-width: 900px)').matches) side.onToggle(); }}>{composer.reason(e) || '@ 提问'}</button></div>)}
      {!!group?.userIds.length && <><div className="grp-t">群内同事 <span>{group.userIds.length}</span></div>
        {group.userIds.map(id => <div key={id} className="done-i"><Av name={label(id)} color={meColor} /><span className="grow">{label(id)}</span></div>)}</>}
    </SidePanel></>;
}

const labels = { discussion: '讨论要点', decisions: '决定', todos: '待办', candidates: '需求候选' };
export function Meetings({ project, fromGroup, onBack, ...side }: Side & { project: Project; fromGroup?: GroupMinutes; onBack?: ()=>void }) {
  const [notes, setNotes] = useState<MeetingNote[]>([]);
  const [title, setTitle] = useState(fromGroup?.title ?? ''), [text, setText] = useState(fromGroup?.text ?? '');
  const [selected, setSelected] = useState<MeetingNote>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const draft = useDraft(side.refreshChats);
  const controller = useRef<AbortController | undefined>(undefined);
  const load = useCallback(() => {
    const signal = controller.current?.signal;
    void rd<{ notes: MeetingNote[] }>('/api/meetings?projectId=' + encodeURIComponent(project.id), { signal })
      .then(v => { setNotes(v.notes); setError(''); }).catch(e => { if (!signal?.aborted) setError(message(e)); });
  }, [project.id]);
  useEffect(() => { controller.current = new AbortController(); load(); return () => controller.current?.abort(); }, [load]);
  const organize = async () => {
    if (busy || !text.trim() || !title.trim() || text.length > 32000) return;
    setBusy(true); setError('');
    try {
      if (fromGroup) {
        const signal=controller.current?.signal;
        const current=await rd<GroupSummary>(groupPath(fromGroup.id),{signal});
        if (signal?.aborted) return;
        if (!current.canManage || current.id!==fromGroup.id || current.projectId!==project.id || current.version!==fromGroup.version) {
          throw Error('群组权限已变更，请返回群聊重新核对。');
        }
      }
      const note = await post<MeetingNote>('/api/meetings', { title, text, projectId: project.id }, true);
      setSelected(note); setTitle(''); setText(''); load();
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  return <><main className="pane mainpane"><div className="main-head">
    {onBack && <button className="btn sm" disabled={busy} onClick={onBack}>返回群聊</button>}
    <div className="title"><h1><b>会议纪要</b></h1></div>
    {side.reveal && <button className="open-activity" onClick={side.reveal}>历史纪要</button>}<span className="bind">⌂ {project.name}</span></div>
    <div className="thread" role="region" aria-label="会议内容" tabIndex={0}><div className="thread-inner">
    {!selected ? <div className="card"><h2>整理这次讨论</h2>
      {fromGroup && <p className="group-minute-notice">已选取「{fromGroup.title}」最近 {fromGroup.count} 条完整消息。确认后，「{project.name}」项目的所有成员都能查看原文和纪要。请先删去无需共享的内容。</p>}
      <label className="fl minutes-title">会议主题<input type="text" maxLength={100} value={title} onChange={e => setTitle(e.target.value)} placeholder="例如，订单筛选方案讨论" /></label>
      <div className="composer minutes-body"><textarea rows={9} maxLength={32000} aria-label="会议原文" placeholder="粘贴会议记录，确认后整理" value={text} onChange={e => setText(e.target.value)} />
        <div className="cbar">{side.speech && <label className="btn sm">上传录音<input type="file" accept="audio/webm,audio/wav,audio/mp4,audio/ogg,audio/mpeg" disabled={busy} hidden onChange={e => {
          const file = e.target.files?.[0]; if (!file) return;
          setBusy(true); void transcribe(file, controller.current!.signal).then(t => setText(current => current + t)).catch(e => setError(message(e))).finally(() => setBusy(false));
        }} /></label>}<span className="grow" /><Voice enabled={side.speech} onText={value => setText(t => t + value)} />
        <button className="btn ink" disabled={busy || !title.trim() || !text.trim() || text.length > 32000} onClick={() => void organize()}>{busy ? '整理中…' : fromGroup ? '确认并整理为项目纪要' : '整理纪要'}</button></div></div>
      {text.length > 32000 && <p role="alert">原文超过 32000 字，请精简后再整理。</p>}
      {!fromGroup && <div className="tip">正文和整理结果对本项目成员可见。录音只用于转写，请确认文字后再提交。</div>}</div> :
      <>{!fromGroup && <button className="back" onClick={() => setSelected(undefined)}>‹ 新纪要</button>}
      <h2>{selected.title}</h2>{selected.simulated && <div className="tiny">本地模拟整理</div>}
      {(Object.keys(labels) as (keyof typeof labels)[]).map(key => <div key={key} className="card"><h3>{labels[key]}</h3>
        {key === 'candidates' && selected.summary[key].length > 0 && <p className="tip">只整理所选条目。请在任务卡核对验收条件和交付范围，确认后再开始。</p>}
        {!selected.summary[key].length && <div className="empty">未提及</div>}
        {selected.summary[key].map((row, i) => <div className="fi" key={i}><div className="fi-b">{row}</div>
          {key === 'candidates' && <div className="acts"><button className="btn sm" disabled={draft.busy} onClick={() => void draft.create(project.id, row)}>整理成任务</button>
            <button className="btn sm" disabled={draft.busy} onClick={() => void draft.create(project.id, row, true)}>生成技术方案草稿</button></div>}</div>)}</div>)}
      <details className="done-g"><summary>会议原文</summary><p style={{ whiteSpace: 'pre-wrap' }}>{selected.text}</p></details></>}
      {(error || draft.error) && <p role="alert">{error || draft.error} <button className="btn sm" onClick={load}>重试</button></p>}
    </div></div></main>
    <SidePanel {...side} title="项目纪要">{!fromGroup && <button className="btn sm" onClick={() => setSelected(undefined)}>＋ 新纪要</button>}
      {fromGroup && !selected && <div className="tip">核对共享内容后再整理，也可以直接返回群聊。</div>}
      {!notes.length && !fromGroup && <div className="empty">暂无纪要</div>}{(!fromGroup || selected) && notes.map(n => <button className="task-i" key={n.id} onClick={() => { setSelected(n); if (matchMedia('(max-width: 900px)').matches) side.onToggle(); }}>
        <span className="grow">{n.title}</span><time className="tiny">{new Date(n.createdAt).toLocaleDateString('zh-CN')}</time></button>)}</SidePanel></>;
}
