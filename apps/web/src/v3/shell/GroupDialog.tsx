import { useEffect, useRef, useState } from 'react';
import { GROUP_EMPLOYEE_LIMIT, GroupRecommendation, type GroupCandidate, type GroupPerson, type GroupSummary } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../../rd-transport';
import { browserRequestId } from '../../browser-request-id';
import { readyForProject } from '../employee/assignments';
import { post, rd } from '../http';
import type { Project, V3Employee } from '../types';
import { GroupPeople } from './GroupPeople';
import { WorkspaceIcon } from './WorkspaceIcon';
import { Av, EmpAv, employeeRole, meColor } from './parts';
import './group-team.css';

const modes = [['smart', '智能组队', 'tools'], ['manual', '手动组队', 'task'], ['discussion', '仅讨论', 'chat']] as const;
type Mode = (typeof modes)[number][0];
const failure = (e: unknown) => e instanceof Error ? e.message : '请求失败，请稍后重试';

function useCandidates(project: string | undefined) {
  const [data, setData] = useState<{ project: string; employees?: GroupCandidate[]; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setData(undefined);
    if (!project) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ projectId: project });
    void rd<{ employees: GroupCandidate[] }>('/api/groups/candidates?' + params, { signal: controller.signal })
      .then(({ employees }) => { if (!controller.signal.aborted) setData({ project, employees }); })
      .catch(e => { if (!controller.signal.aborted) setData({ project, error: failure(e) }); });
    return () => controller.abort();
  }, [project, retry]);
  return { current: data?.project === project ? data : undefined, reload: () => setRetry(n => n + 1) };
}

export default function GroupDialog({ projects, employees, projectId, group, close, saved, research, userId }: {
  research: boolean; userId: string;
  projects: Project[]; employees: V3Employee[]; projectId: string; group?: GroupSummary | undefined;
  close: () => void; saved: (value: GroupSummary, request?: string) => void;
}) {
  const [project, setProject] = useState(group?.projectId ?? projectId);
  const [name, setName] = useState(group?.name ?? '');
  const [members, setMembers] = useState(group?.employeeIds ?? []);
  const participants = group?.userIds.filter(id => id !== userId) ?? [];
  const [people, setPeople] = useState<GroupPerson[]>(() => participants.map(id =>
    group?.people?.find(person => person.userId === id) ?? { userId: id, displayName: '原群成员' }));
  const [mode, setMode] = useState<Mode>(group?.team ? 'manual' : 'discussion');
  const [lead, setLead] = useState(group?.team?.leadEmployeeId ?? '');
  const [request, setRequest] = useState('');
  const [recommendation, setRecommendation] = useState<GroupRecommendation>();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const inScope = projects.some(item => item.id === project);
  const online = employees.filter(e => readyForProject(e, project));
  const unavailable = members.filter(id => !online.some(row => row.id === id));
  const smart = mode === 'smart', team = mode !== 'discussion';
  const { current, reload } = useCandidates(team && inScope ? project : undefined);
  const capability = (id: string) => current?.employees?.find(candidate => candidate.employeeId === id);
  const leads = online.filter(e => capability(e.id)?.canLead);
  const leadReady = members.includes(lead) && leads.some(e => e.id === lead);
  const renameOnly = group && group.wps !== 'linked' && name.trim() !== group.name
    && members.length === group.employeeIds.length && members.every((id, i) => id === group.employeeIds[i])
    && people.length === participants.length && people.every((p, i) => p.userId === participants[i])
    && team === !!group.team && (!team || lead === group.team?.leadEmployeeId);
  const canSave = !!name.trim() && inScope && !busy && (renameOnly || (!unavailable.length && (!team || leadReady) && (!smart || !!recommendation)));
  const selectLead = (id: string) => {
    setLead(id);
    if (id && !members.includes(id)) setMembers([...members, id]);
  };
  const toggle = (id: string) => {
    if (id === lead) setLead('');
    setMembers(members.includes(id) ? members.filter(i => i !== id) : [...members, id]);
  };
  const recommend = async () => {
    if (!request.trim() || busy || !inScope) return;
    setBusy(true); setError('');
    try {
      const proposal = GroupRecommendation.parse(await post('/api/groups/recommend', { projectId: project, text: request.trim() }));
      setRecommendation(proposal);
      setName(value => value.trim() && value !== recommendation?.name ? value : proposal.name);
      setMembers(proposal.employeeIds);
      setLead(proposal.leadEmployeeId);
    } catch (e) { setError(failure(e)); } finally { setBusy(false); }
  };
  const save = async () => {
    if (!canSave) return;
    setBusy(true); setError('');
    try {
      const body = renameOnly ? { name } : { ...(group?.wps === 'linked' ? {} : { name }), userIds: people.map(p => p.userId), employeeIds: members,
        team: team ? { mode: group?.team?.mode ?? mode, leadEmployeeId: lead } : null };
      const value = group ? await rd<GroupSummary>('/api/groups/' + encodeURIComponent(group.id), {
        method: 'PATCH', body: { ...body, expectedVersion: group.version }, idempotencyKey: browserRequestId() })
        : await post<GroupSummary>('/api/groups', { ...body, projectId: project }, true);
      if (mounted.current) saved(value, smart ? request.trim() : undefined);
    } catch (e) { setError(failure(e)); } finally { setBusy(false); }
  };
  const dissolve = async () => {
    if (!group || busy || !window.confirm(`解散“${group.name}”？群消息和审计记录会保留，群将不再接受新消息。`)) return;
    setBusy(true); setError('');
    try {
      await rd('/api/groups/' + encodeURIComponent(group.id), {
        method: 'PATCH', body: { expectedVersion: group.version, archived: true }, idempotencyKey: browserRequestId(),
      });
      if (mounted.current) saved({ ...group, archived: true });
    } catch (e) { setError(failure(e)); } finally { setBusy(false); }
  };
  return <div className="modal-bg" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="modal group-dialog" role="dialog" aria-modal="true" aria-label={group ? '管理群组' : '新建群组'}>
      <div className="group-intro">
        <h2>{group ? '管理群组' : '新建群组'}</h2>
        <p>入群后可查看历史讨论，私聊仅本人可见。</p>
        <div className="group-modes" role="group" aria-label="组队方式">
          {modes.map(([id, title, icon]) => group && id === 'smart' ? null :
            <button key={id} type="button" disabled={busy} aria-pressed={id === mode} onClick={() => { setError(''); setMode(id); }}>
              <WorkspaceIcon name={icon}/>{group && id === 'manual' ? '开发团队' : title}</button>)}
        </div>
      </div>
      <div className="group-scroll" inert={busy}>
        {(group || oidcMode || projects.length !== 1) && <label className="fl">项目<select value={inScope ? project : ''} disabled={Boolean(group) || busy} onChange={e => {
          setProject(e.target.value); setMembers([]); setPeople([]); setError('');
          setRequest(''); setLead(''); setRecommendation(undefined); setName('');
        }}>
          {!inScope && <option value="" disabled>项目权限已变更</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
        {smart && inScope && <>
          <label className="fl">开发需求<textarea value={request} maxLength={4000} rows={3}
            placeholder="例如，订单列表按渠道筛选，补充接口测试" onChange={e => {
              if (name === recommendation?.name) setName('');
              setRequest(e.target.value); setRecommendation(undefined); setError('');
            }} /></label>
          <div className="group-recommend"><span>可调整推荐人选。建群后，需求会填入群消息框，等你发送。</span>
            <button className="btn" type="button" disabled={!request.trim() || busy || !leads.length} onClick={() => void recommend()}>
              {recommendation ? '重新推荐' : '推荐成员'}</button></div>
          {recommendation && <p className="group-reason" role="status">{recommendation.reason}</p>}
        </>}
        {group?.wps === 'linked' && <span className="tiny">群名称与 WPS 协作同步，请在 WPS 中修改。</span>}
        {group?.wps === 'history' && <span className="tiny">此群已停止同步。改名只影响 SkyCoder 内的显示。</span>}
        {(!smart || recommendation) && <input type="text" aria-label="群名称" readOnly={group?.wps === 'linked'} value={name} maxLength={60} placeholder="群名称，例如支付改造小组" onChange={e => setName(e.target.value)} />}
        {inScope && team && (current?.error ? <div role="alert" className="mention-guide">{current.error} <button className="btn sm" onClick={reload}>重试</button></div>
          : !current ? <p className="mention-guide">正在读取员工能力…</p>
          : !leads.length ? <p className="mention-guide">本项目暂无可担任主 Agent 的员工。请先配置并上线研发员工。</p>
          : (!smart || recommendation) && <>
            <label className="fl">主 Agent<select value={leadReady ? lead : ''} onChange={e => selectLead(e.target.value)}>
              <option value="" disabled>选择负责分工、调度和交付的研发员工</option>
              {leads.map(e => <option key={e.id} value={e.id} disabled={!members.includes(e.id) && members.length >= GROUP_EMPLOYEE_LIMIT}>{e.name} · {employeeRole(e)}</option>)}
            </select></label>
            <div className="group-note">主 Agent 将加入群组，按需求从群成员中安排开发和评审。</div>
          </>)}
        {inScope && (!smart || recommendation) && <>
          <div className="grp-t">数字员工 <span>{members.length ? '已选 ' + members.length + ' 位' : '入群后可 @ 提问'}</span></div>
          {!online.length && <div className="mention-guide">此项目还没有在线员工。请先将员工绑定到项目并上线。</div>}
          {unavailable.map(id => <div className="done-i" key={id}><span className="grow">{employees.find(e => e.id === id)?.name ?? '原群员工'} · 已下线</span>
            <button type="button" className="btn sm" onClick={() => toggle(id)}>从群移除</button></div>)}
          {online.map(e => {
            const caps = capability(e.id);
            return <label className="pick" key={e.id}>
              <EmpAv employee={e} /><span className="grow">{e.name}
                <span className="group-duty">{[employeeRole(e), e.responsibility].filter(Boolean).join(' · ')}</span></span>
              {team && current?.employees && <span className={lead === e.id ? 'chip run' : 'chip'}>{lead === e.id ? '主 Agent'
                : [caps?.canDevelop && '开发', caps?.canReview && '评审'].filter(Boolean).join(' / ') || '讨论'}</span>}
              <input type="checkbox" aria-label={e.name} checked={members.includes(e.id)}
                disabled={!members.includes(e.id) && members.length >= GROUP_EMPLOYEE_LIMIT} onChange={() => toggle(e.id)} /></label>;
          })}
          {members.length >= GROUP_EMPLOYEE_LIMIT && <div className="mention-guide">已达到 {GROUP_EMPLOYEE_LIMIT} 位员工上限。</div>}
          {!research && ([['首席科学家','实时信息收集'],['顾问','行业与产品顾问']] as const).map(([role, purpose]) =>
            <div key={role} className="pick" aria-disabled="true"><Av name={role} color={meColor} /><span className="grow">{role}
              <span className="group-duty">{purpose}</span></span><span className="pill">未启用检索</span></div>)}
          {oidcMode && <GroupPeople key={project} projectId={project} selected={people} onChange={setPeople} />}
          {!!unavailable.length && !renameOnly && <div className="mention-guide">请先让离线员工上线，或从群移除后保存。</div>}
        </>}
      </div>
      {error && <div className="group-note" role="alert">{error}</div>}
      {busy && <div className="group-note" role="status">正在处理，请稍候…</div>}
      <div className="group-actions">{group && <button className="btn" type="button" disabled={busy} onClick={() => void dissolve()}>解散群组</button>}
        <button className="btn" onClick={close}>取消</button>
        <button className="btn ink" aria-label={group ? '保存' : '创建群组'} disabled={!canSave} onClick={() => void save()}>{group ? '保存' : '创建群组'}</button></div>
    </div></div>;
}
