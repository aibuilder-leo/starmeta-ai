import { SourceCode, TaskText, markdownText } from '../Markdown';
import { useContext, useState } from 'react';
import { states } from '../goals/labels';
import { userStateLabelOf } from '../status';
import { draftKey, nextStep } from './next';
import { Delegate, goalLink, GoalHandoff } from '../goals/Entry';
import type { DiscoveryCommand, DiscoveryIdea, DiscoveryLink, DiscoveryReport, DiscoverySignal } from '@starmeta-ai/contracts/rd/browser';
import type { DiscoveryDraft } from '../assistant/Intake';
import type { Project } from '../types';
import { useDrafts } from '../shell/DraftActivity';
import { ProjectDraft } from '../shell/ProjectDraft';
import { shellLink } from '../shell/route';
import { StarMark } from '../shell/Brand';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { time } from './format';

type Props = {
  links: DiscoveryLink[]; report: DiscoveryReport; reports: DiscoveryReport[]; select: (id: string) => void;
  version: number; current: boolean; disabled: boolean; command: (cmd: DiscoveryCommand) => Promise<boolean>;
  task: { projects: Project[]; verify: (id:string) => Promise<void>; refresh: () => void };
  onDraft?: (draft: DiscoveryDraft) => void;
};
type Verdict = NonNullable<DiscoveryIdea['decision']>['verdict'];
const triggers = { manual: '手动探索', schedule: '定期探索', change: '变化触发' };
const categories = { problem: '现有问题', opportunity: '迭代机会' };
const tabs = { all: '全部建议', ...categories, adopted: '已采纳', sources: '资料来源' };
const priorities = { high: '高优先级', medium: '中优先级', low: '低优先级' };
const horizons = { now: '近期验证', next: '下一阶段', later: '长期观察' };
const verdicts = { adopt: '采纳', watch: '继续观察', reject: '不采纳' };
const sources: Record<DiscoverySignal['kind'],string> = {
  task: '任务', review: '评审', galaxy: 'Galaxy 卡片', delivery: '交付', metric: '指标',
  retrospective: '复盘', commit: '提交', code: '源码', docs: '文档', release: '发布',
  research: '研究', competitor: '竞品', market: '市场', community: '社区', technology: '技术趋势',
};

function Source({ signal, projects }: { signal: DiscoverySignal; projects: DiscoveryReport['projects'] }) {
  const project = projects.find(p => p.id === signal.projectId);
  return <div className="xp-source">
    <div className="xp-meta">
      <span>{signal.id} · {sources[signal.kind]}</span><span>{project?.name ?? '公开资料'}</span>
      {signal.at && <time dateTime={signal.at}>{time(signal.at)}</time>}
    </div>
    {signal.url?.startsWith('https://') ?
      <a href={signal.url} target="_blank" rel="noreferrer">{signal.title} ↗</a> : <strong>{signal.title}</strong>}
    {signal.kind === 'code' ? <SourceCode code={signal.detail}/> : <TaskText text={signal.detail} />}
    <small>{signal.ref}</small>
  </div>;
}

function SourceList({ report }: Pick<Props, 'report'>) {
  const [project, choose] = useState('');
  const [kind, filter] = useState('');
  const kinds = Array.from(new Set(report.signals.map(s => s.kind)));
  const visible = report.signals.filter(s => (!project || project === (s.projectId === null ? 'public' : 'project-' + s.projectId)) && (!kind || kind === s.kind));
  return <section aria-label="资料来源">
    <div className="xp-actions">
      <select aria-label="按项目筛选" value={project} onChange={e => choose(e.target.value)}>
        <option value="">全部项目和公开资料</option>
        <option value="public">仅公开资料</option>
        {report.projects.map(p => <option key={p.id} value={'project-' + p.id}>{p.name}</option>)}
      </select>
      <select aria-label="按来源类型筛选" value={kind} onChange={e => filter(e.target.value)}>
        <option value="">全部类型</option>
        {kinds.map(k => <option key={k} value={k}>{sources[k]}</option>)}
      </select>
      <small>共 {visible.length} 条</small>
    </div>
    {visible.map(s => <Source key={s.id} signal={s} projects={report.projects}/>)}
  </section>;
}

function LinkedWork({link,project}:{link:DiscoveryLink;project:string}) {
  const [href,label]=link.kind==='goal'?[goalLink(link.goalId),'目标 · '+states[link.state]]:
    link.kind==='task'?[shellLink('/g/'+encodeURIComponent(link.taskId)),'任务 · '+userStateLabelOf(link.state,null)]:
      [shellLink('/chat/'+encodeURIComponent(link.chatId)),'任务卡 · '+(link.state==='paused'?'整理暂停':'待确认，尚未开工')];
  return <a href={href}>{project} · {label} →</a>;
}

type IdeaProps=Omit<Props,'reports'|'select'> & { idea: DiscoveryIdea };
function Next({idea,report,cited,task,onDraft,links,current,disabled}:IdeaProps & {cited:DiscoverySignal[]}) {
  const {items,linked}=useDrafts();
  const canDelegate=!!useContext(GoalHandoff);
  const projectIds=new Set(cited.flatMap(s=>s.projectId?[s.projectId]:[]));
  const targets=task.projects.filter(p=>projectIds.has(p.id));
  const origin={reportId:report.id,ideaId:idea.id};
  const sourceId=draftKey(origin);
  const work=links.filter(l=>l.reportId===report.id&&l.ideaId===idea.id&&projectIds.has(l.projectId));
  if (work.length) return <div className="discovery-next">
    <strong>已有关联工作</strong>
    {work.map((link,i)=><LinkedWork key={i} link={link} project={report.projects.find(p=>p.id===link.projectId)!.name}/>)}
  </div>;
  const adopted=idea.decision?.verdict==='adopt';
  if (!current || disabled || (idea.decision && !adopted)) return null;
  const existing=linked.get(sourceId);
  if (existing && targets.some(p=>p.id===existing.projectId))
    return <a href={shellLink('/chat/'+encodeURIComponent(existing.chatId))}>查看已生成的任务卡 →</a>;
  const pending=items.some(row=>row.source===sourceId&&row.state==='preparing');
  const actionable=idea.priority!=='low' && idea.horizon!=='later' &&
    cited.some(s=>s.projectId&&['task','review','galaxy','delivery','metric','retrospective','code','commit'].includes(s.kind));
  if (!adopted&&(!actionable||!targets.length)) return null;
  const text=[idea.title,'待核实的现象 · '+idea.observation,'建议 · '+idea.proposal,
    '先排除反例 · '+idea.counterpoint,'验证方法 · '+idea.experiment,'验收标准 · '+idea.measure].join('\n\n');
  const draft=targets.length>0&&<ProjectDraft key={JSON.stringify(targets.map(p=>p.id).sort())} projects={targets} refresh={task.refresh} disabled={pending}
    source={{discovery:{sourceId,text,requireChoice:projectIds.size>1,verify:task.verify}}}/>;
  if (!adopted) return <div className="discovery-task">
    <div><strong>这条建议可以安排验证</strong>
      <p>{projectIds.size>1?'涉及多个项目，请选择一个目标项目。':'可在「'+targets[0]!.name+'」整理任务草稿。'}确认任务卡后才会开工。</p></div>
    {draft}
  </div>;
  const goal=canDelegate&&targets.length>0&&<Delegate seed={{origin:{kind:'discovery',...origin},projects:targets.map(p=>p.id),
    objective:[idea.title,idea.proposal,idea.experiment].join('\n'),criterion:idea.measure}}/>;
  const verify=onDraft&&<button onClick={()=>onDraft({title:idea.title,
    text:['请核对以下探索建议的依据与验证方案。',idea.observation,idea.proposal,'待确认 · '+idea.counterpoint,
      '验证方法 · '+idea.experiment,'衡量标准 · '+idea.measure].join('\n\n')})}>
    <WorkspaceIcon name="write"/>交给助理核对</button>;
  const {action,reason}=nextStep(idea,cited,!!draft,!!goal);
  const options={verify,goal,task:draft};
  const title=action==='goal'?'委托目标':action==='task'?'创建任务卡':'先补证据';
  return <div className="discovery-next">
    <strong>建议已采纳 · 推荐{title}</strong>
    <p>{reason}</p>
    <div className="xp-actions" data-recommended={!!options[action]}>
      {options[action]}
      {action!=='verify'&&verify}{action!=='goal'&&goal}{action!=='task'&&draft}
    </div>
    <small>{!verify&&action==='verify'?'展开上方内容可查看依据和反例。':''}采纳只记录决定，派活还要单独确认。</small>
  </div>;
}

function Feedback({ idea, report, version, current, disabled, command }: IdeaProps) {
  const [choice, choose] = useState<Verdict>();
  const [editing, edit] = useState(false);
  const [reason, change] = useState(idea.decision?.reason ?? '');
  const decision = idea.decision;
  if (decision && !editing) return <div className="xp-respond">
    <p className="xp-record">我的决定 · {verdicts[decision.verdict]} · <small>{time(decision.at)}</small>
      {decision.reason && <span>{decision.reason}</span>}
    </p>
    {current && <div className="xp-actions">
      <button disabled={disabled} onClick={() => edit(true)}>修改决定</button>
    </div>}
  </div>;
  if (!current) return null;
  return <div className="xp-respond">
    {!choice ? <div className="xp-actions">
      {(Object.keys(verdicts) as Verdict[]).map(v => <button key={v} disabled={disabled}
        className={v === 'adopt' ? 'xp-primary' : undefined} onClick={() => choose(v)}>{verdicts[v]}</button>)}
      {editing && <button onClick={() => edit(false)}>取消</button>}
    </div> : <form onSubmit={e => {
      e.preventDefault();
      if (!disabled) void command({ action: 'decide', expectedVersion: version, reportId: report.id, ideaId: idea.id,
        verdict: choice, reason: reason.trim() || undefined });
    }}>
      <label>决定理由（选填）<textarea rows={2} maxLength={400} value={reason} onChange={e => change(e.target.value)}/></label>
      <div className="xp-actions">
        <button type="submit" disabled={disabled} className="xp-primary">确认{verdicts[choice]}</button>
        <button type="button" onClick={() => choose(undefined)}>取消</button>
        <small>仅记录反馈，不派发任务或修改项目。</small>
      </div>
    </form>}
  </div>;
}

export function DiscoveryFindings({ reports, select, ...props }: Props) {
  const { report, current } = props;
  const [tab, show] = useState<keyof typeof tabs>('all');
  const signals = new Map(report.signals.map(s => [s.id, s]));
  const filters = {
    all: report.ideas, problem: report.ideas.filter(i => i.kind === 'problem'),
    opportunity: report.ideas.filter(i => i.kind === 'opportunity'), adopted: report.ideas.filter(i => i.decision?.verdict === 'adopt'),
  };
  const visible = tab === 'sources' ? [] : filters[tab];
  return <>
    <section className="discovery-overview" aria-label="探索报告">
      <div className="xp-meta">
        <h2><StarMark/>SkyCoder 的判断</h2>
        <span>{triggers[report.trigger]} · {time(report.createdAt)}</span>
        {reports.length > 1 && <select aria-label="查看历史报告" value={report===reports[0] ? '' : report.id} onChange={e => select(e.target.value)}>
          {reports.map((r,index) => <option key={r.id} value={index ? r.id : ''}>{index ? '历史 · ' + time(r.createdAt) : '最近可见报告'}</option>)}
        </select>}
      </div>
      {!current && <strong>历史报告 · 只读</strong>}
      <TaskText text={report.summary} />
      <div className="xp-meta">
        <span>{report.projects.length} 个项目</span><span>{new Set(report.signals.map(s => s.kind)).size} 类来源</span>
        <span>{signals.size} 条线索</span><span>{report.ideas.length} 条建议</span>
      </div>
      {!!report.gaps.length && <details>
        <summary>信息缺口 · {report.gaps.length}</summary>
        <ul>{report.gaps.map((gap,i) => <li key={i}><TaskText text={gap}/></li>)}</ul>
      </details>}
    </section>
    <div className="xp-tabs" role="group" aria-label="筛选发现">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(k =>
        <button key={k} aria-pressed={tab === k} onClick={() => show(k)}>{tabs[k]}</button>)}
    </div>
    {tab === 'sources' ? <SourceList report={report}/> : !visible.length ?
      <p role="status">{!report.ideas.length ? '这次查到的资料还不够，暂时给不出建议。可以查看已查的来源和还缺的资料。' : '此分类暂无建议。'}</p>
      : visible.map(idea => {
        const cited = idea.evidence.flatMap(id => signals.get(id) ?? []);
        const projects = report.projects.filter(p => cited.some(s => s.projectId === p.id));
        return <article className="xp-idea discovery-idea" key={idea.id} aria-label={idea.title}>
          <div className="xp-meta">
            <span className="xp-label" data-kind={idea.kind}>{categories[idea.kind]}</span>
            <strong>{priorities[idea.priority]}</strong><span>{horizons[idea.horizon]}</span>
            <span>{projects.map(p => p.name).join('、')}</span>
          </div>
          <h2>{markdownText(idea.title)}</h2>
          <TaskText text={idea.observation} />
          <dl>
            <dt>影响</dt><dd><TaskText text={idea.impact} /></dd>
            <dt>建议</dt><dd><TaskText text={idea.proposal} /></dd>
          </dl>
          <details className="xp-tests">
            <summary>反例与验证方案</summary>
            <dl>
              <dt>可能的反例</dt><dd><TaskText text={idea.counterpoint} /></dd>
              <dt>如何验证</dt><dd><TaskText text={idea.experiment} /></dd>
              <dt>衡量标准</dt><dd><TaskText text={idea.measure} /></dd>
            </dl>
          </details>
          <details className="xp-evidence">
            <summary>查看证据 · {cited.length} 条 <small>{Array.from(new Set(cited.map(s => sources[s.kind]))).join('、')}</small></summary>
            {cited.map(s => <Source key={s.id} signal={s} projects={report.projects}/>)}
          </details>
          <Feedback key={idea.decision?.at} idea={idea} {...props}/>
          <Next key={props.version} idea={idea} cited={cited} {...props}/>
        </article>;
      })}
  </>;
}
