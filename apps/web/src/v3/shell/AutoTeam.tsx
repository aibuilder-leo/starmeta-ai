import { useLayoutEffect, useRef, useState } from 'react';
import { GroupWork, requestsDiffOnly } from '@starmeta-ai/contracts/rd/browser';
import { readyForProject } from '../employee/assignments';
import { post } from '../http';
import type { Project, V3Employee } from '../types';
import type { useChatDraft } from './ChatComposer';
import { shellLink } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import './group-team.css';

// Only a deliberate instruction may publish a private input. Questions and mentions stay in chat.
function teamRequest(value: string) {
  const prefix = /^\/team(?:\s+|$)/iu.exec(value)
    ?? (!/[?？]|(?:吗|呢|么)[。！!]?$/u.test(value) &&
      /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:全)?自动组队(?:[：:，,]\s*|\s+|(?=开发|实现|新增|完成|修复|修改|编写|构建|重构|优化|为我))/u.exec(value));
  return prefix ? value.slice(prefix[0].length).trim() : undefined;
}

export interface TeamAccess {
  projects: Project[];
  refresh: () => void;
}

export function teamDelivery(project: Project | undefined, diffOnly: boolean) {
  const repo = project?.remoteProjectRef;
  const delivery = diffOnly ? '仅交付差异，不推送或提 PR。' :
    project?.codeHostKind === 'github' && repo && /^[\w.-]+\/[\w.-]+$/u.test(repo)
      ? '验证通过后自动向 ' + repo + ' 推送分支并创建 PR。'
      : '已授权的仓库可按项目设置推送分支、创建 PR。独立工作区只交付改动。';
  return (project?.parallel?.enabled === false ? '项目已关闭并行开发，由主 Agent 独立实现。' : '') +
    delivery + '保留风险审批和最终验收。';
}

export function useAutoTeam(access: TeamAccess, draft: ReturnType<typeof useChatDraft>, scope: string,
  sending: boolean, setSending: (value: boolean) => void, binding: { lead: V3Employee | undefined } | { projectId: string | undefined }, unavailable: boolean, onChat?: () => void) {
  const lead = 'lead' in binding ? binding.lead : undefined;
  const projects = access.projects.filter(project => 'projectId' in binding ? project.id === binding.projectId :
    lead && lead.canChat !== false && (!lead.position || lead.position === 'engineer') &&
    (!lead.skills || lead.skills.includes('code')) && readyForProject(lead, project.id));
  const chosen=draft.current?.project??'';
  // Match the composer's draft scope so switching projects cannot silently drop a diff-only choice.
  const { enabled, diffOnly: selectedDiff } = draft.current?.team ?? { enabled: false, diffOnly: false };
  const update = (team?: { enabled: boolean; diffOnly: boolean }) => draft.patch({team});
  const [error, setError] = useState('');
  const pending = useRef(false);
  const current = useRef<string | undefined>(undefined);
  const raw = draft.value.trim();
  const command = teamRequest(raw);
  const active = command !== undefined || (enabled && !/^\/(do|review)(?:\s|$)/iu.test(raw));
  const text = command ?? raw;
  const restricted = requestsDiffOnly(text);
  const diffOnly = restricted || selectedDiff;
  const project = chosen ? projects.find(p => p.id === chosen) : projects.length === 1 ? projects[0] : undefined;
  const available = projects.length > 0;
  const blocked = !project || !text || unavailable;
  useLayoutEffect(() => {
    current.current = scope;
    return () => { current.current = undefined; };
  }, [scope]);
  useLayoutEffect(() => {
    if (lead && active && !chosen && project) draft.patch({project:project.id});
  }, [lead, active, chosen, project, draft]);
  useLayoutEffect(() => { setError(''); }, [scope, project?.id, raw, diffOnly]);

  const start = async () => {
    if (!active || !project || blocked || sending || pending.current) return;
    pending.current = true;
    setSending(true); setError('');
    const origin = location.hash;
    try {
      const result = GroupWork.safeParse(await post('/api/groups/auto', {
        projectId: project.id, text, ...(lead ? { leadEmployeeId: lead.id } : {}), ...(diffOnly ? { diffOnly: true } : {}),
      }, true));
      if (!result.success || !result.data.taskId) throw Error('尚未确认任务启动，请在群组里核对进度。');
      draft.clearSent(raw);
      if (current.current !== scope || location.hash !== origin) return;
      location.hash = shellLink('/groups/' + encodeURIComponent(result.data.groupId));
    } catch (e) {
      if (current.current === scope) setError(e instanceof TypeError ? '连接中断，可用原需求重试。' :
        e instanceof Error ? e.message : '组队未完成，需求已保留。');
    } finally { pending.current = false; setSending(false); access.refresh(); }
  };
  const button = available && <button type="button" className="auto-team" disabled={sending || unavailable} onClick={() => {
    update({ enabled: true, diffOnly: selectedDiff }); draft.input.current?.focus();
  }}><WorkspaceIcon name="tools"/>自动组队</button>;
  const panel = active && <div className="team-launch">
    <div className="draft-purpose" data-active>
      <strong>{lead ? lead.name + ' 牵头' : 'SkyCoder 牵头，按需分工'}</strong>
      {lead && (projects.length > 1 || !project) && available ? <select aria-label="组队项目" disabled={sending}
        value={project?.id ?? ''} onChange={e => draft.patch({project:e.target.value})}>
        <option value="" disabled>选择项目</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select> : project && <span>{project.name}</span>}
      <button type="button" disabled={sending} onClick={() => {
        update(); onChat?.(); draft.insert(text);
      }}>仅聊天</button>
    </div>
    <div role="status">{!available ? (lead ? '目前没有你能交给这名员工开发的项目。' : '请选择已开启群组且你能派活的项目。')
      : sending ? 'SkyCoder 正在建群和分工，启动后将打开开发群…'
      : <>发送后就会建群开工。群里只带入这条需求，有权限的项目成员可查看任务。{teamDelivery(project, diffOnly)}</>}</div>
    {available && <label className="group-diff"><input type="checkbox" disabled={sending || restricted} checked={diffOnly}
      onChange={e => update({ enabled, diffOnly: e.target.checked })} />仅交付代码差异{restricted && '（按本条要求）'}</label>}
    {error && <div role="alert">{error} <button type="button" className="btn sm" disabled={blocked || sending} onClick={() => void start()}>重试</button></div>}
  </div>;
  return { available, active, blocked, text, start, button, panel };
}
