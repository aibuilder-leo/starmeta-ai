import type { V3Session } from '../types';
import { shellLink } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import './work-trace.css';

/** Only the exact project revision in the startup snapshot can identify an earlier task. */
export function experienceOf({session, task}: V3Session) {
  const prior = session.memories ?? [];
  const trails = session.memoryTrails ?? [];
  const sources = trails.filter(t => t.source.taskId !== task.id &&
    prior.some(m => m.scope === 'project' && m.id === t.memoryId && m.revision === t.revision));
  const origins = new Set(sources.map(t => t.source.publicNumber));
  const created = trails.filter(t => t.source.taskId === task.id);
  const later = new Set(created.flatMap(t => t.recent.filter(r => r.taskId !== task.id).map(r => r.publicNumber)));
  const pending = session.proposedMemories?.filter(m => !created.some(t => t.memoryId === m.id)).length ?? 0;
  return { prior, sources, origins, created, later, pending };
}

export function intakeOf(session: V3Session['session']) {
  const ref = session.sourceKind === 'task_card' && session.sourceRef?.intakeRef;
  return ref && typeof ref.delegated === 'boolean' && /^[1-9]\d{0,18}$/.test(ref.issue) ? ref : undefined;
}

function executionOf({session, timeline}: V3Session) {
  const steps: string[] = [];
  const ref = intakeOf(session);
  if (ref) {
    steps.push((ref.delegated ? '按授权自动接单' : '人工确认接单') + ' · Galaxy #' + ref.issue);
  } else if (session.sourceKind === 'schedule') steps.push('定时值守触发');
  else if (session.sourceKind === 'gitlab_event') steps.push('代码仓库事件触发');
  else if (session.sourceKind === 'proposal') steps.push('来自员工提议');

  const lanes = session.parallel?.lanes;
  if (lanes?.length) steps.push('拆分 ' + lanes.length + ' 项分工，已交回 ' + lanes.filter(l=>l.state==='done').length + ' 项');
  const counts = { read:0, search:0, write:0, command:0 };
  let failed = 0;
  for (const { activity } of timeline ?? []) {
    if (!activity) continue;
    if (activity.failed || (activity.exitCode != null && activity.exitCode !== 0)) failed++;
    else counts[activity.tool]++;
  }
  const lookups = counts.read + counts.search;
  const actions = [lookups && '查阅 ' + lookups + ' 次',
    counts.write && '写入 ' + counts.write + ' 次', counts.command && '执行命令 ' + counts.command + ' 次',
    failed && '失败 ' + failed + ' 次'].filter(Boolean);
  if (actions.length) steps.push(actions.join(' · '));
  return steps;
}

function growthOf(v: V3Session) {
  const {prior, origins, created, later, pending} = experienceOf(v);
  const steps: string[] = [];
  if (prior.length) steps.push('开工带入 ' + prior.length + ' 条经验' + (origins.size ? ' · 来自 ' + [...origins].slice(0,2).join('、') + (origins.size > 2 ? ' 等' : '') : ''));
  const reviews = v.session.failureRetrospectives?.filter(r => r.state === 'succeeded').length;
  if (reviews) steps.push('完成 ' + reviews + ' 次失败复盘');
  if (pending) steps.push(pending + ' 条建议待确认');
  if (created.length) steps.push(created.length + ' 条项目约定已生效');
  if (later.size) steps.push('近期有 ' + later.size + ' 个后续任务带入约定');
  return steps;
}

export function WorkTrace({v, jump}: {v: V3Session; jump?: (step: number) => void}) {
  const rows = [
    {title:'自主工作', icon:'activity', phase:'execution', step:1, details:executionOf(v)},
    {title:'成长记录', icon:'tools', phase:'learning', step:4, details:growthOf(v)},
  ] as const;
  if (!rows.some(row=>row.details.length)) return null;
  return <section className="work-trace" aria-label="SkyCoder 工作与成长">
    {rows.map(({title,icon,phase,step,details}) => {
      if (!details.length) return null;
      const body = <><span className="trace-icon"><WorkspaceIcon name={icon} size={18}/></span>
        <span><strong>{title}</strong>{details.map(line=><span key={line}>{line}</span>)}</span>
        <WorkspaceIcon name="chevron" size={15}/></>;
      return jump ? <button data-phase={phase} key={phase} type="button" onClick={()=>jump(step)}>{body}</button>
        : <a data-phase={phase} key={phase} href={shellLink('/brief/'+encodeURIComponent(v.task.id)+'?phase='+phase)}>{body}</a>;
    })}
  </section>;
}
