import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { post, rd } from '../http';
import { Markdown } from '../Markdown';
import { api } from '../api';
import type { FailureRetrospectiveView, MemoryRecord } from '@starmeta-ai/contracts/rd';
import { shellLink } from './route';
import { EmpAv } from './parts';
import { parsePatch, LARGE_FILE_ROWS } from '../work/diff';
import type { Overview, V3Session, V3SessionCard } from '../types';
import { planReplies } from './plan-replies';
import { TaskSummary } from './TaskSummary';
import { VersionComparison } from './VersionComparison';
import { patchDownload, savePatch } from './patch-download';
import { manualStatus, deliveryRecords, latestDeliveries, deliveredVersions, deliveryStatus, testSummary, deliveryLabel, proofOf, versionOf, currentReport, reviewOf, replayTitle, currentRequest, meetingEvidence } from './evidence';
import { chatApi } from '../chat/transport';
import { cardApi } from './TaskCard';
import { oidcMode } from '../../rd-transport';
import { MemoryReview } from './MemoryReview';
import { AnalysisDetails, incidentMetaOf } from './AnalysisDetails';
import { WatchTask } from '../assistant/Entry';
import { ContinueDevelopment } from './ContinueDevelopment';
import { OriginTag } from './ScenarioBoard';
import { WorkTerminal, currentProgress } from './WorkTerminal';
import { attentionReasonText } from '../copy';
import './brief.css';

const phases = ['任务简报','自主执行','独立验证','交付成果','经验沉淀'];
const glyphs = {
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  play: 'M6 4v16l13-8L6 4Z',
  back: 'm14 6-6 6 6 6', next: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  close: 'M9 4v5H4m16 0h-5V4M4 15h5v5m6 0v-5h5',
  check: 'm4 12 5 5L20 6', link: 'M7 17 18 6M7 6h11v11',
  plan: 'M6 3h12v18H6zM9 8h6M9 12h6M9 16h4',
  run: 'm5 6 6 6-6 6m8 0h6', proof: 'M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5ZM8 11l3 3 5-5',
  branch: 'M6 8v8m0-8a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm0 13a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm12 0a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm0-5v-6a5 5 0 0 0-5-5h-1m3-3-3 3 3 3',
  grow: 'M12 21v-7C5 14 3 10 3 5c6 0 9 4 9 9 0-7 4-11 10-11 0 7-4 11-10 11',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
};
type IconName = keyof typeof glyphs;
const phaseIcons: IconName[] = ['plan','run','proof','branch','grow'];
function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}
function stamp(at?: string) {
  if (!at || !Number.isFinite(Date.parse(at))) return '—';
  return new Date(at).toLocaleTimeString('zh-CN', { hour12:false });
}
const brief = (id: string) => shellLink('/brief/' + encodeURIComponent(id));
const group = (id: string) => shellLink('/g/' + encodeURIComponent(id));
function statusOf(v: V3Session) {
  const s: Record<string,string> = { queued:'已排队', understanding:'分析需求', running:'执行中', waiting:'等待确认', verifying:'验证中', review:'待人工审阅', done:'已验收', failed:'执行失败', stopped:'已停止', cancelled:'已取消', partial:'部分完成', paused:'已暂停' };
  if (v.task.state==='done' && v.task.workKind==='review') return v.timeline.some(t=>t.type==='review.published')?'评审已发布':'评审完成';
  if (v.task.state==='done' && versionOf(v)?.status!=='accepted') return '已完成';
  return s[v.task.state] ?? v.task.state;
}
function pickTasks(overview: Overview | null) {
  if (!overview) return [];
  const groups = overview.sessions ?? overview;
  const seen = new Set<string>();
  const tasks: V3SessionCard[] = [];
  for (const t of [...groups.inbox ?? [], ...groups.active ?? [], ...groups.recent ?? []]) {
    if (!seen.has(t.id)) { tasks.push(t); seen.add(t.id); }
  }
  return tasks;
}

export default function Brief({id,overview,suspended}: { id: string | undefined; overview: Overview | null; suspended:boolean }) {
  const tasks = pickTasks(overview);
  const task = id ?? tasks[0]?.id;
  const scope = overview?.projects?.map(p=>p.id).sort().join(',') ?? '';
  const [data,setData] = useState<{task:string; scope:string; view:V3Session}>();
  const [error,setError] = useState(false);
  const [step,setStep] = useState(0);
  const nav = useRef<HTMLElement>(null);
  const [revision,bump] = useState(0);
  const [full,setFull] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLElement>(null);
  const view = data?.task === task && data?.scope === scope ? data?.view : undefined;
  useEffect(()=>{setStep(0); setError(false);},[task]);
  useEffect(() => {
    if (!scope || !task) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = await rd<V3Session>('/api/sessions/' + encodeURIComponent(task),{signal:controller.signal});
        if (controller.signal.aborted) return;
        if (next.task.id !== task || !next.task.projectId || !scope.split(',').includes(next.task.projectId)) throw Error();
        setData({task,scope,view:next}); setError(false);
      } catch {
        if (controller.signal.aborted) return;
        setData(undefined); setError(true);
      }
      timeout = setTimeout(read, 5000);
    };
    void read();
    return () => {controller.abort(); clearTimeout(timeout);};
  },[task,scope,revision]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (suspended || !task || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || (e.target instanceof Element && e.target.closest('aside,select,input,textarea,[contenteditable],.brief-diff,.brief-log pre,dialog,[role=dialog]'))) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault(); setStep(s => Math.max(0, Math.min(phases.length - 1, s + (e.key === 'ArrowRight' ? 1 : -1))));
      }
    };
    const resize = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange',resize); window.addEventListener('keydown',key);
    return () => { document.removeEventListener('fullscreenchange',resize); window.removeEventListener('keydown',key); };
  },[suspended,task]);
  useEffect(() => { region.current?.scrollTo(0,0);
    const target=nav.current?.querySelector<HTMLElement>('[aria-current]');
    if(target && nav.current) nav.current.scrollLeft = target.offsetLeft - nav.current.offsetLeft - (nav.current.clientWidth-target.offsetWidth)/2;
  },[step,task]);
  const project = overview?.projects?.find(p=>p.id===view?.task.projectId);
  const canDispatch = Boolean(project && !overview?.preview && (!oidcMode || overview?.dispatchableProjectIds?.includes(project.id)));
  return <div ref={root} className="pane mainpane sm-brief">
    <div className="brief-top" role="region" aria-label="回放操作">
      <div className="brief-path"><span className="brief-play"><Icon name="play" size={17}/></span>工作回放</div>
      <div className="brief-gap" />
      {(tasks.length > 0 || view) && <label className="brief-picker">
        <span>{view?.task.publicNumber ?? '切换任务'}</span><Icon name="down" size={14}/>
        <select aria-label="切换工作项" value={task} onChange={e=>{location.hash=brief(e.target.value);}}>
          {view && !tasks.some(t=>t.id===view.task.id) && <option value={view.task.id}>{view.task.publicNumber} · {view.task.title}</option>}
          {tasks.map(t=><option key={t.id} value={t.id}>{t.publicNumber} · {t.title}</option>)}
        </select></label>}
      {view && <TaskSummary key={view.task.id} v={view} overview={overview} status={statusOf(view)} suspended={suspended}/>}
      {document.fullscreenEnabled && <button type="button" className="icon brief-square" aria-label={full?'退出全屏':'全屏查看'} title={full?'退出全屏':'全屏查看'} onClick={()=>void (full ? document.exitFullscreen() : root.current?.requestFullscreen())?.catch(()=>undefined)}><Icon name={full?'close':'expand'} size={16}/></button>}
      <a className="brief-back" href={task ? group(task) : shellLink('/')}>{task ? '回到任务' : '回工作台'} <Icon name="link" size={14}/></a>
    </div>
    {view ? <main ref={region} className="brief-main">
      <div className="brief-body">
        <Hero v={view} overview={overview} jump={setStep} />
        <NeedBar v={view} overview={overview} jump={setStep} reload={()=>bump(n=>n+1)} />
        <nav ref={nav} aria-label="工作阶段" className="brief-phases seg2">{phases.map((name,i)=>
          <button type="button" key={name} className={step===i?'on':''} aria-current={step===i?'step':undefined} onClick={()=>setStep(i)}>
            <Icon name={phaseIcons[i]!} size={16}/><span>{name}</span>
          </button>)}</nav>
        <div className="brief-stage" key={view.task.id+'-'+step}>
          {step===0 && <Summary v={view} jump={setStep} overview={overview}/>}
          {step===1 && <Execution v={view} overview={overview}/>}
          {step===2 && <Verification v={view}/>}
          {step===3 && <Delivery v={view} canDispatch={canDispatch}/>}
          {step===4 && <Learning v={view} overview={overview} canConfirm={canDispatch && !oidcMode} reload={()=>bump(n=>n+1)}/>}
        </div>
      </div>
    </main> : <div role="status" className="brief-empty">{error ? '工作项不可见或读取失败，正在重新连接。' : !overview ? '正在加载项目…' : !task ? '暂无可回放的任务。先在工作台派发一项工作。' : !scope ? '当前没有可访问的项目。' : '正在核对工作记录…'}</div>}
  </div>;
}

type Details = {v:V3Session};
type Roster = {overview:Overview|null};
type Jump = {jump:(i:number)=>void};
function Person({overview,id,name,role}:{id?:string|undefined;name?:string|undefined;role:string} & Roster) {
  const employee=overview?.employees?.find(e=>e.id===id);
  return <span className="brief-person">
    {employee && <span aria-hidden="true"><EmpAv employee={employee}/></span>}
    <b>{name || employee?.name || '未指派'}</b><small>{role}</small>
  </span>;
}

function Hero({v,overview,jump}:Details & Roster & Jump){
  const employee = overview?.employees?.find(e=>e.id===v.task.employeeId);
  const issue = v.task.state==='failed' || v.task.state==='stopped';
  const hasPod = v.session.sandboxes?.length && overview?.sandbox?.version?.startsWith('pod-');
  const card = v.session.taskCard;
  const reviewer = reviewOf(versionOf(v));
  const design = card?.stage==='build' && card.handoff?.state==='done' && card.designTaskId;
  const role = card?.stage==='design'?'方案设计':v.session.parallel?'牵头':v.task.workKind==='review'?'代码评审':
    v.task.workKind==='analysis'?'只读分析':design?'开发':employee?.positionName ?? employee?.templateName ?? '执行';
  const simulated = overview?.runtime?.simulated;
  return <section className="brief-hero">
    <div className="brief-meta">
      <span className={'brief-badge '+(issue?'warn':v.task.state!=='done'?'waiting':'')}>{statusOf(v)}</span>
      <span>{v.task.projectName}</span>
      <OriginTag sourceKind={v.session.sourceKind} triggerName={v.session.triggerName} target={v.task.target} />
      <div className="brief-gap"/>
      {!overview?.preview && <WatchTask task={v.task} className="pa-brief-link"/>}
      <span className="brief-env">{simulated ? '模拟运行' : simulated===false && overview?.runtime?.id==='dsh' ? 'DSH' : '运行信息未提供'}{!!hasPod && ' · Pod 沙箱'}</span>
    </div>
    <h1>{replayTitle(v.task,card?.stage)}</h1>
    <div className="brief-team" aria-label="参与员工">
      {design && <><a href={brief(design)} title="查看已通过的方案"><Person id={card.designEmployeeId??undefined} role="方案设计" overview={overview} /></a><Icon name="next" size={14}/></>}
      <button type="button" onClick={()=>jump(1)}><Person id={v.task.employeeId} name={v.task.employeeName} role={role} overview={overview}/></button>
      {reviewer && <><Icon name="next" size={14}/><button type="button" onClick={()=>jump(3)}>
        <Person id={reviewer.reviewerId} name={reviewer.reviewerName} role="交叉检查" overview={overview}/></button></>}
      {card?.continuedIn && <><Icon name="next" size={14}/><a href={brief(card.continuedIn.taskId)}>
        <Person id={card.buildEmployeeId??undefined} role={'接手开发 · '+card.continuedIn.publicNumber} overview={overview}/></a></>}
      {v.session.parent && <a className="brief-text" href={brief(v.session.parent.id)}>返回主任务 {v.session.parent.publicNumber} <Icon name="link" size={14}/></a>}
    </div>
  </section>;
}

const LIVE = new Set(['queued','understanding','running','verifying']);

/** 回放顶部的“需要你”条：现在要不要你出手、谁能处理、去哪里处理。决定仍在任务群里做。 */
function NeedBar({v,overview,jump,reload}:Details & Roster & Jump & {reload:()=>void}){
  const {state,waitReason}=v.task;
  const [accepting,setAccepting]=useState(false);
  const [problem,setProblem]=useState('');
  // 交接独立于执行状态：有等本人确认的交接时优先提示，不能被“正在进行”盖住。
  const handoff=v.workHandoffs?.handoffs.find(h=>h.state==='pending' && h.canAccept);
  if (handoff && !overview?.preview) {
    const accept=async()=>{
      setAccepting(true); setProblem('');
      try { await post<void>('/api/sessions/'+encodeURIComponent(v.task.id)+'/handoffs/'+encodeURIComponent(handoff.id)+'/decision',{decision:'accept'}); reload(); }
      catch { setProblem('未能确认接手，请刷新后核对交接状态。'); }
      finally { setAccepting(false); }
    };
    return <section className="brief-need ask" aria-label="需要你">
      <div><b>需要你确认接手</b><span>{handoff.sender.displayName} 把这项工作交给你。确认后你成为负责人。</span>
        <details className="brief-log"><summary>交接说明</summary><Markdown text={handoff.markdown} className="shell-answer" headingTag="h3"/></details>
        {problem && <small role="alert">{problem}</small>}</div>
      <button type="button" className="btn ink" disabled={accepting} onClick={()=>void accept()}>{accepting?'正在确认…':'确认接手'}</button>
    </section>;
  }
  const handling=v.handling;
  const mine=!overview?.preview && (handling?.actionableByMe ?? !oidcMode);
  const room=(focus?:string)=>group(v.task.id)+(focus?'?focus='+focus:'');
  const others=!mine && handling?.handlers.length ? '由 '+handling.handlers.map(h=>h.displayName).join('、')+' 处理' : '';
  const why=!mine && handling?.reason ? attentionReasonText[handling.reason] : '';
  const who=[others,why].filter(Boolean).join(' · ');
  let tone:'ask'|'ok'|'warn'='ok', title:string, detail:string, action:{label:string;href:string}|undefined, side:ReactNode=null;
  if (state==='waiting' && waitReason==='gate') {
    tone='ask'; title=mine?'需要你审批一项操作':'等待审批';
    detail=v.session.gates.find(g=>g.state==='pending')?.summary.what ?? '有一项操作需要人工确认';
    if (mine) action={label:'去审批',href:room('gate')};
  } else if (state==='waiting' && waitReason==='question') {
    tone='ask'; title=mine?'需要你回答问题':'等待回答';
    detail=v.questions[0]?.prompt ?? '员工在开工前需要澄清';
    if (mine) action={label:'去回答',href:room()};
  } else if (state==='waiting') {
    tone='ask'; title=mine?'需要你确认':'等待确认'; detail='员工在等人处理后继续';
    if (mine) action={label:'去处理',href:room()};
  } else if (state==='review') {
    tone='ask'; title=mine?'需要你验收第 '+v.task.deliveryVersion+' 版':'等待验收';
    detail='结论和证据在「交付成果」；在任务群里通过或退回。';
    if (mine) action={label:'去验收',href:room()};
    side=<button type="button" className="brief-text" onClick={()=>jump(3)}>看交付成果 <Icon name="next" size={14}/></button>;
  } else if (state==='failed') {
    tone='warn'; title='执行失败'; detail=v.failure?.message ?? v.task.failure?.message ?? '可以在任务群里查看原因和重试';
    action={label:'查看原因',href:room()};
  } else if (LIVE.has(state)) {
    title='正在进行，没有需要你的事';
    detail=currentProgress(v).at(-1)?.summary ?? statusOf(v);
    side=<button type="button" className="brief-text" onClick={()=>jump(1)}>看实时进展 <Icon name="next" size={14}/></button>;
  } else if (state==='done') {
    // 状态已在顶部徽标里，这里不重复同一个词。
    title='已经结束，没有需要你的事'; detail=versionOf(v) ? '第 '+versionOf(v)!.version+' 版 · 证据和改动都保留在下面' : '工作已结束';
  } else {
    title='没有需要你的事'; detail=statusOf(v)+' · 可以在任务群里继续或重新安排';
  }
  return <section className={'brief-need '+tone} aria-label="需要你">
    <div><b>{title}</b><span>{detail}</span>{who && <small>{who}</small>}</div>
    {side}
    {action && <a className="btn ink" href={action.href}>{action.label}</a>}
  </section>;
}

function Panel({title,aside,children}: {title:string;aside?:ReactNode;children:ReactNode}){
  return <section className="brief-panel"><div className="brief-h"><h2>{title}</h2>{aside}</div>{children}</section>;
}
function Empty({children}:{children:ReactNode}){return <div className="brief-muted">{children}</div>;}
function Lanes({v,overview}: Details & Roster){
  const plan=v.session.parallel;
  if (!plan?.lanes.length) return null;
  const labels={queued:'排队中',running:'执行中',waiting:'待处理',done:'已交回',failed:'失败',cancelled:'已取消'};
  return <div className="brief-lanes">
    {plan.lanes.map(lane=>{
      const name=overview?.employees?.find(e=>e.id===lane.ownerEmployeeId)?.name;
      const subject=name && lane.subject.startsWith(name+'：') ? lane.subject.slice(name.length+1) : lane.subject;
      const content=<><Person id={lane.ownerEmployeeId} role={labels[lane.state]} overview={overview}/><span>{subject}</span></>;
      return lane.childTaskId ? <a key={lane.key} href={brief(lane.childTaskId)}>{content}<Icon name="link" size={15}/></a>
        : <div key={lane.key}>{content}</div>;
    })}
    {plan.pausedReason && <p className="brief-danger">{plan.pausedReason}</p>}
  </div>;
}

function Summary({v,jump,overview}: Details & Jump & Roster){
  const proof = proofOf(v),tests=testSummary(proof?.tests);
  const delivery = versionOf(v);
  const artifact = delivery?.codingArtifacts;
  const files = artifact?.status==='available'?artifact.files:[];
  const first = v.timeline[0];
  const actions = v.timeline.filter(t=>t.activity);
  const card = v.session.taskCard;
  const next = card?.continuedIn;
  const versionCount = latestDeliveries(v.deliveries).length;
  const report = currentReport(v);
  const checked = proof && v.timeline.filter(t=>t.type==='verify.finished' && t.deliveryVersion===v.task.deliveryVersion).at(-1);
  const manual = proof?.checks?.filter(c=>c.result==='unverified').length??0;
  const used = v.session.memories?.length??0;
  const meetings = meetingEvidence(v);
  const learned = v.session.memoryTrails?.filter(m=>m.source.taskId===v.task.id) ?? [];
  const followups = new Set(learned.flatMap(m=>m.recent.map(t=>t.taskId))).size;
  const published = v.timeline.filter(e=>e.type==='review.published').at(-1);
  const request=currentRequest(v.mr,proof);
  const requestStatus=request?.changeRequest?.state;
  const linkLabel=request ? deliveryLabel(v)+' #'+request.iid + (requestStatus==='open'?' · 未合并':requestStatus==='merged'?' · 已合并':requestStatus==='closed'?' · 已关闭':'') : '';
  const lanes=v.session.parallel?.lanes;
  const ready=lanes?.filter(l=>l.state==='done').length;
  const checker=reviewOf(delivery);
  const posted=delivery && v.timeline.filter(t=>t.type===(request?'mr.updated':'request.opened') && (!checked || t.eventId>=checked.eventId)).at(-1);
  const replies=planReplies(v.plan);
  const steps = [
    [first?.at ?? v.task.createdAt, '接收任务', v.task.employeeName ? v.task.employeeName+' 接手' : v.task.publicNumber],
    ...(replies ? [[replies.answeredAt, '澄清需求', '收到 '+replies.count+' 项答复']] : []),
    [replies?.publishedAt ?? v.timeline.find(t=>t.type==='plan.published')?.at, '制定计划', v.plan ? v.plan.stages.length+' 个步骤' : '尚未公示'],
    [lanes?v.timeline.filter(t=>t.type==='children.integrated').at(-1)?.at:actions.at(-1)?.at,
      lanes?'并行执行':v.task.workKind==='analysis'?'只读分析':v.task.workKind==='review'?'只读评审':'执行任务',
      lanes?ready+' / '+lanes.length+' 项已交回':actions.length ? actions.length + ' 条操作记录':'暂无操作'],
    [proof?.passed ? checked?.at ?? delivery?.submittedAt : null,'平台验证',proof?.passed?'验证通过':proof?'未通过':'暂无结果'],
    [published?.at ?? posted?.at ?? delivery?.submittedAt, '提交成果', published && v.task.target?.type==='merge_request' ? '评审 · #'+v.task.target.iid : delivery ? (request ? deliveryLabel(v)+' #'+request.iid : report?'报告':v.plan?.delivery==='diff'?'补丁':'交付')+' · v'+delivery.version : '待交付'],
  ];
  const roleLink=next ? <a className="brief-tail" href={brief(next.taskId)}><Icon name="branch" size={16}/><span>方案已转交开发 · {next.publicNumber}</span><Icon name="next" size={14}/></a>
    : card?.stage==='build' && card.designTaskId ? <a className="brief-tail" href={brief(card.designTaskId)}><Icon name="plan" size={16}/><span>查看本次开发依据的设计方案</span><Icon name="next" size={14}/></a>
    : null;
  return <div className="brief-columns">
    <Panel title={lanes?'团队分工':'工作过程'} aside={<button className="brief-text" onClick={()=>jump(1)}>查看执行记录 <Icon name="link" size={14}/></button>}>
      {lanes ? <Lanes v={v} overview={overview}/> : <ol className="brief-events">{steps.map(([at,label,detail],i)=><li key={label} className={at?'has':''}>
        <i>{at?<Icon name="check" size={12}/>:i+1}</i><b>{label}</b><span>{detail}</span><time>{stamp(at??undefined)}</time>
      </li>)}</ol>}
      {v.failure && <p className="brief-danger">{v.failure.message}</p>}
      {roleLink}
      {card?.handoff?.state==='paused' && <p className="brief-danger">方案交接暂停 · {card.handoff.pausedReason}</p>}
    </Panel>
    <Panel title="成果一览" aside={delivery && <code>v{delivery.version}</code>}>
      <div className="brief-result">
        {report ? <p className="brief-cut">{'conclusion' in report ? report.conclusion : report.findings.length+' 条评审意见 · '+(report.findings[0]?.title??'未列出问题')}</p> : <>
          <div><strong>{files.length || '—'}</strong><span>改动文件</span></div>
          <div><strong>{tests.total ?? '—'}</strong><span>{tests.label ?? '测试通过'}</span></div>
          {checker && <div><strong>{checker.observations.length}</strong><span>评审标注</span></div>}
        </>}
      </div>
      <button className="brief-row" onClick={()=>jump(2)}><Icon name="proof" size={16}/><span>{proof?.tests?.length?tests.text:proof?.passed?'报告校验通过':'验证详情'}{manual>0?' · '+manual+' 项'+manualStatus(versionOf(v),proof):''}</span><Icon name="next" size={15}/></button>
      <button className="brief-row" onClick={()=>jump(3)}><Icon name="branch" size={16}/><span>{linkLabel || (report?'查看报告':'版本与改动')}{versionCount>1?' · '+versionCount+' 个版本':''}</span><Icon name="next" size={15}/></button>
      <button className="brief-row" onClick={()=>jump(4)}><Icon name="grow" size={16}/><span>{followups ? '查看 '+followups+' 个带入经验的后续任务':used ? '带入 '+used+' 条历史经验':learned.length ? '已确认 '+learned.length+' 条项目约定':'查看经验与反馈'}</span><Icon name="next" size={15}/></button>
    </Panel>
    {checker && <button className="brief-note" type="button" onClick={()=>jump(3)}>
      <Person id={checker.reviewerId} name={checker.reviewerName} role="交叉检查" overview={overview}/>
      <span>{checker.summary}</span><Icon name="next" size={16}/>
    </button>}
    {!!meetings.length && <Panel title="开工时检索到的项目纪要" aside={<code>{meetings.length} 段</code>}>
      {meetings.map(hit => <div className="brief-item" key={hit.id}>
        <a className="brief-text" href={hit.href}>{hit.title} <Icon name="link" size={14}/></a>
        <p>{hit.text}</p>
      </div>)}
    </Panel>}
    {used>0 && <Panel title="开工带上的经验" aside={<button className="brief-text" onClick={()=>jump(4)}>全部 {used} 条 <Icon name="link" size={14}/></button>}>
      {(v.session.memories??[]).slice(0,3).map(m=>{
        const origin=v.session.memoryTrails?.find(t=>t.memoryId===m.id && t.revision===m.revision)?.source;
        return <div className="brief-item brief-used" key={m.id}><p>{m.text}</p>
          <small>{m.scope==='project'?'项目约定':m.scope==='global'?'通用经验':'员工记忆'} · 版本 {m.revision}
            {origin && origin.taskId!==v.task.id && <> · 来自 <a href={brief(origin.taskId)}>{origin.publicNumber}</a></>}</small></div>;
      })}
    </Panel>}
    <details className="brief-original"><summary>原始需求</summary><p className="brief-pre">{v.task.goal ?? v.task.title}</p></details>
  </div>;
}
function Execution({v,overview}:Details & Roster){
  const replies = planReplies(v.plan);
  const replyTime = replies && new Date(replies.askedAt).toDateString()!==new Date(replies.publishedAt).toDateString()
    ? (at:string)=>new Date(at).toLocaleDateString('zh-CN')+' '+stamp(at) : stamp;
  const events=v.timeline.filter(e=>e.activity||e.type==='timeline.step'||/^(gate|memory|parallel|children|team|verify|mr|request)\./.test(e.type));
  return <div className="brief-columns">
    <Panel title="操作记录" aside={<code>{events.length} 条</code>}>
      {events.length?<ol className="brief-activity">{events.map(e=><li key={e.eventId}>
        <time>{stamp(e.at)}</time><i className={e.activity?.failed?'issue':''}/><span>{e.summary}</span></li>)}</ol>:<Empty>尚无操作记录</Empty>}
    </Panel>
    <div className="brief-stack">
      {LIVE.has(v.task.state) && <Panel title="实时进展" aside={<span className="brief-live"><i aria-hidden="true"/>实时</span>}>
        <div className="brief-terminal"><WorkTerminal session={v}/></div>
      </Panel>}
      {v.session.parallel && <Panel title="团队分工"><p>{v.session.parallel.reason}</p><Lanes v={v} overview={overview}/></Panel>}
      {replies && <Panel title="计划前的澄清" aside={<code>{replies.count} 项答复</code>}>
        <ol className="brief-activity" aria-label="计划公示前的澄清">
          <li><time dateTime={replies.askedAt}>{replyTime(replies.askedAt)}</time><i/><span>提出问题</span></li>
          <li><time dateTime={replies.answeredAt}>{replyTime(replies.answeredAt)}</time><i/><span>{replies.label}</span></li>
          <li><time dateTime={replies.publishedAt}>{replyTime(replies.publishedAt)}</time><i/><span>公示计划</span></li>
        </ol>
      </Panel>}
      <Panel title="工作计划" aside={v.plan && <code>v{v.plan.version}</code>}>
        {v.plan?.stages.map((s,i)=><div className="brief-item" key={i}><b>{i+1}. {s.name}</b><p>{s.detail}</p></div>) ?? <Empty>计划尚未公示</Empty>}
      </Panel>
      <Panel title="人工把关">{v.session.gates.length?v.session.gates.map(g=><div className="brief-item" key={g.id}><b>{g.summary.what}</b><p>{g.summary.why}</p></div>):<Empty>本次任务没有触发待审批操作。</Empty>}</Panel>
    </div>
  </div>;
}
function Verification({v}:Details){
  const proof=proofOf(v),tests=proof?.tests??[],report=currentReport(v);
  const delivery=versionOf(v);
  return <div className="brief-columns">
    <Panel title="验证结果" aside={proof && <span className={'brief-badge '+(proof.passed?'':'warn')}>
      {proof.deliveryVersion && <span>第 {proof.deliveryVersion} 版 · </span>}{proof.passed?'平台验证通过':'平台验证未通过'}
    </span>}>
      {tests.map(t=><div className="brief-item" key={t.commandId}>
        <code>{t.cmd??t.commandId}</code><p>{testSummary([t]).text} · 退出码 {t.exitCode??'未知'} {t.durationMs!=null?' · '+t.durationMs+' ms':''}</p>
        {t.log?.status==='available' && t.log.text && <details className="brief-log" open={t.log.text.length<1200}><summary>测试输出{t.log.truncated?'（已截断）':''}</summary><pre role="region" tabIndex={0} aria-label={`${t.cmd??t.commandId} 测试输出`}>{t.log.text}</pre></details>}
      </div>)}
      {!tests.length&&<Empty>此版本暂无测试命令记录。</Empty>}
      {proof?.checks?.map((c,i)=>{
        const status=c.result==='unverified' ? manualStatus(delivery,proof,i) : undefined;
        return <div key={i} className="brief-item"><b>{c.text}</b>
          {status && status!=='需人工核对' ? <>
            <p>{status}</p>
            {c.basis && <details className="brief-log"><summary>原始自动验证说明</summary><p>{c.basis}</p></details>}
          </> : <p className={c.result==='pass'?'':'brief-danger'}>{c.result==='pass'?'通过':c.result==='fail'?'未通过':'需人工核对'}{c.basis?' · '+c.basis:''}</p>}
        </div>;
      })}
      {report && 'unreadSystems' in report && <div className="brief-item">未读取的系统 · {report.unreadSystems.join('、')||'未列出'}</div>}
    </Panel>
    <Panel title="执行环境">
      {v.session.sandboxes?.map(s=><div className="brief-item" key={s.id}>
        <b>{s.purpose==='verify'?'独立验证沙箱':'工作沙箱'}</b><p>{s.label} · {sandboxState(s.state)}</p></div>)}
      {!v.session.sandboxes?.length&&<Empty>暂无沙箱记录</Empty>}
      {v.task.baseSha && <div className="brief-item"><b>开发基线</b>{v.task.baseline && <span>{v.task.baseline.taskNumber} · v{v.task.baseline.deliveryVersion} </span>}<code>{v.task.baseSha}</code></div>}
      {proof?.commitSha && <div className="brief-item"><b>候选提交</b><code>{proof.commitSha}</code></div>}
    </Panel>
  </div>;
}
function sandboxState(state:string){
  const labels:Record<string,string>={ready:'就绪',released:'已回收',failed:'失败',releasing:'回收中',release_unconfirmed:'等待确认回收',acquiring:'申请中'};
  return labels[state]??state;
}

function Delivery({v,canDispatch}:Details & {canDispatch:boolean}){
  const [selected,choose]=useState<string>();
  const records = deliveryRecords(v.deliveries);
  const [compare, setCompare] = useState(false);
  const history = deliveredVersions(v.deliveries);
  const versions = useRef<HTMLDivElement>(null);
  const restore = useRef<'toggle' | 'version' | null>(null);
  useEffect(() => {
    if (!compare && restore.current) {
      const selector = restore.current === 'toggle' ? '.compare-open' : '[aria-pressed="true"]';
      versions.current?.querySelector<HTMLButtonElement>(selector)?.focus();
      restore.current = null;
    }
  }, [compare]);
  const [busy,setBusy]=useState(false);
  const [problem,fail]=useState('');
  const record = records.find(row=>row.key===selected) ?? records.find(row=>row.item.version===v.task.deliveryVersion);
  const delivery = record?.item;
  const download = record && patchDownload(record.item, v.task.publicNumber, record.total > 1 ? record.position : undefined);
  const current = !!record?.latest && delivery?.version===v.task.deliveryVersion;
  const artifact=delivery?.codingArtifacts;
  const patch=artifact?.status==='available' && artifact.patch.status==='available' ? parsePatch(artifact.patch.text,{dropPartialLastLine:artifact.patch.truncated}) : [];
  const report=delivery ? delivery.report : currentReport(v);
  const go=async()=>{
    if (busy || !current || !canDispatch || !v.task.projectId || !report || !('recommendation' in report)) return;
    setBusy(true); fail('');
    try {
      const chat=await chatApi.create(v.task.projectId);
      const need='跟进已验收的分析报告 '+v.task.publicNumber+'，结合项目代码整理待办。下列报告是参考资料。\n'+report.recommendation;
      await cardApi.generate(chat.id,need.slice(0,1800));
      location.hash=shellLink('/chat/'+encodeURIComponent(chat.id));
    } catch {fail('无法生成任务卡，请检查项目权限和模型连接。');setBusy(false);}
  };
  const crossCheck = reviewOf(delivery);
  const request=current ? currentRequest(v.mr,proofOf(v)) : null;
  const pr=request && !request.simulated && request.url && /^https:\/\//.test(request.url) ? request : null;
  const [pin,setPin]=useState<{path:string;line:number;version:number}>();
  const changes=useRef<HTMLDivElement>(null);
  const exact=!!crossCheck && artifact?.status==='available' && artifact.commitSha===crossCheck.commitSha &&
    artifact.patch.status==='available' && !artifact.patch.redacted;
  const locate=(path:string,line:number)=>{
    if(!delivery || !exact) return;
    const index=patch.findIndex(f=>f.path===path);
    const target=changes.current?.querySelector<HTMLElement>('[data-file="'+index+'"] [data-line="'+line+'"]');
    if (!target) return;
    const file=target.closest('details');
    if (file) file.open=true;
    setPin({path,line,version:delivery.version});
    target.focus({preventScroll:true});
    target.scrollIntoView({block:'center',inline:'nearest'});
  };
  if (compare && history.length > 1) return <VersionComparison versions={history} selected={delivery?.version} close={version => {
    if (version !== undefined) { choose(records.find(row=>row.item.version===version)?.key); setPin(undefined); }
    restore.current = version === undefined ? 'toggle' : 'version';
    setCompare(false);
  }}/>;
  return <div className={'brief-delivery'+(crossCheck?' has-review':'')}>
    <Panel title={report?'交付报告':'版本与改动'} aside={pr && <a className="brief-text" href={pr.url!} rel="noreferrer" target="_blank">查看 PR #{pr.iid} <Icon name="link" size={15}/></a>}>
      {!!v.deliveries.length && <div className="brief-versions" ref={versions}>{records.map(row=><button type="button" key={row.key}
        aria-pressed={record===row} onClick={()=>{choose(row.key);setPin(undefined);}}>
        v{row.item.version}{row.total>1?' · 记录 '+row.position:''} · {row.latest ? deliveryStatus(row.item.status) : '历史'}
      </button>)}
        {history.length > 1 && <button type="button" className="compare-open" onClick={() => setCompare(true)}>
          <svg aria-hidden="true" viewBox="0 0 16 16" width="15" height="15" stroke="currentColor" fill="none" strokeWidth="1.4">
            <rect x="1.5" y="2.5" width="5" height="11" rx="1.5"/><rect x="9.5" y="2.5" width="5" height="11" rx="1.5"/>
          </svg>版本对照
        </button>}
        {download && <button type="button" className="brief-download" disabled={'reason' in download}
          onClick={() => { if ('text' in download) savePatch(download.filename, download.text); }}>
          <Icon name="download" size={15}/>下载补丁
        </button>}
      </div>}
      {download && ('reason' in download
        ? <p className="brief-muted">无法下载补丁。{download.reason}</p>
        : <details className="brief-log brief-apply" key={'apply-' + record?.key}>
          <summary>如何在本地应用补丁</summary>
          {v.task.baseline && delivery?.baseSha === v.task.baseline.commitSha &&
            <p className="brief-muted">此补丁接在 {v.task.baseline.taskNumber} · v{v.task.baseline.deliveryVersion} 上。请先让本地代码包含该版改动。</p>}
          <p className="brief-muted">将补丁放到仓库根目录，核对基线提交 <code>{delivery?.baseSha.slice(0,12)}</code>。先运行第一条命令，检查通过后再运行第二条。</p>
          <pre><code>{`git apply --check ${download.filename}\ngit apply ${download.filename}`}</code></pre>
        </details>)}
      {canDispatch && v.task.projectId && delivery?.continuationEvidenceId && <ContinueDevelopment
        key={delivery.continuationEvidenceId} projectId={v.task.projectId} taskId={v.task.id} taskNumber={v.task.publicNumber}
        deliveryVersion={delivery.version} evidenceId={delivery.continuationEvidenceId}/>}
      {!delivery && <Empty>本轮尚未提交成果。可以选择历史版本查看。</Empty>}
      {delivery?.evidence?.tests?.length ? <div className="brief-commit"><b>{testSummary(delivery.evidence.tests).text}</b>{delivery.evidence.commitSha && <code title={delivery.evidence.commitSha}>{delivery.evidence.commitSha.slice(0,12)}</code>}</div>:null}
      {record?.latest && delivery?.reworkComment && <blockquote>{delivery.reworkComment}</blockquote>}
      {report && <div className="brief-pre">{'conclusion' in report?<AnalysisDetails report={report} incident={incidentMetaOf(v)}>
        {canDispatch && v.task.state==='done' && current && !!report.recommendation &&
          <button className="btn ink brief-next" disabled={busy} onClick={()=>void go()}>{busy?'正在整理…':'从建议生成任务草稿'}<Icon name="next"/></button>}
        {problem && <p role="alert">{problem}</p>}</AnalysisDetails>:<><p>{report.summary}</p>
          {report.findings.map(f=><div className="brief-item" key={f.id}><b>{f.severity} · {f.title}</b><p>{f.description}</p></div>)}
          {report.limitations.length>0 && <div className="brief-item"><b>评审范围与限制</b><p>{report.limitations.join('、')}</p></div>}
        </>}</div>}
      <div ref={changes} key={record?.key}>
        {patch.map((file,index)=><details key={file.path} data-file={index} className="brief-diff" open={file.rows.length<=LARGE_FILE_ROWS}>
          <summary>{file.path} <span>+{file.additions} −{file.deletions}</span></summary>
          <div role="region" tabIndex={0} aria-label={`${file.path} 代码改动`}>{file.rows.map((row,i)=>{
            const marked=pin && pin.version===delivery?.version && pin.path===file.path && pin.line===row.newLine;
            return <code key={i} className={(row.kind==='ctx'?'context-line':row.kind)+(marked?' marked':'')} data-line={row.newLine} tabIndex={-1}>
              <span aria-hidden="true">{row.newLine??row.oldLine}</span><span>{row.kind==='add'?'+ ':row.kind==='del'?'− ':'  '}{row.text}</span>
            </code>;
          })}</div>
        </details>)}
      </div>
      {!patch.length && !report && delivery && <Empty>当前版本没有可展示的代码补丁。</Empty>}
    </Panel>
    {crossCheck && <Panel title={crossCheck.reviewerName+' · 交叉检查'} aside={<code>v{crossCheck.deliveryVersion}</code>}>
      <p className="brief-muted">评审只看本版差异和随附材料，未读完整仓库。</p>
      <p>{crossCheck.summary}</p>
      {crossCheck.needsAttention && <p className="brief-danger">有需要人工核对的细节</p>}
      {crossCheck.observations.map((item,i)=>{
        const canJump=exact && patch.some(f=>f.path===item.path && f.rows.some(r=>r.newLine===item.line));
        const label=item.path+' · 第 '+item.line+' 行';
        return <div className="brief-item" key={i}>
          <div className="brief-review-line">
            {item.basis==='needs_context' && <span className="brief-basis pending">待核实</span>}
            {item.basis==='visible' && <span className="brief-basis">依据当前材料</span>}
            {canJump?<button type="button" className="brief-text" onClick={()=>locate(item.path,item.line)}>
              <code>{label}</code><Icon name="link" size={14}/>
            </button>:<code>{label}</code>}
          </div>
          <p>{item.note}</p>
        </div>;
      })}
    </Panel>}
  </div>;
}

const failureCategory = { coding:'代码逻辑', verification:'验证问题', execution_strategy:'执行策略', requirement:'需求或限制', infrastructure:'基础设施', unknown:'原因未确定' } as const;
function FailureReview({review}:{review:FailureRetrospectiveView}) {
  const analysis=review.analysis;
  const skipped=review.skipReason==='disabled'?'项目未启用复盘':review.skipReason==='runtime_unavailable'?'复盘模型不可用':review.skipReason==='insufficient_failure_evidence'?'缺少可归因的研发失败证据，不生成经验':'未满足复盘条件';
  const status=review.state==='queued'?'等待复盘':review.state==='running'?'正在分析失败证据':review.state==='failed'?'复盘未完成':review.state==='skipped'?skipped:review.proposedCount?`已生成 ${review.proposedCount} 条经验建议`:'已完成复盘，未生成新的待确认经验';
  return <div className="brief-item"><b>{status}</b><p>{review.reasonCode} · {stamp(review.occurredAt)}</p>
    {analysis && <><b>{failureCategory[analysis.category]} · 归因可信度 {Math.round(analysis.confidence*100)}%</b><p>错误现象：{analysis.symptom}</p><p>可能原因：{analysis.possibleCause}</p>
      {analysis.hypothesis && <p>待验证假设（不是已掌握的经验）：{analysis.hypothesis}</p>}
      {!!review.facts.length && <details className="brief-log"><summary>查看引用证据（{review.facts.length}）</summary>{review.facts.map(fact=><div key={fact.ref} className="brief-item"><b>{fact.ref}</b><p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{fact.text}</p></div>)}</details>}
    </>}
  </div>;
}
function Learning({v,overview,canConfirm,reload}:Details & Roster & {canConfirm:boolean;reload:()=>void}){
  const prior=v.session.memories??[], pending=v.session.proposedMemories??[];
  const employee=v.task.employeeId, project=v.task.projectId;
  const [records,setRecords]=useState<MemoryRecord[]>([]);
  const [saving,setSaving]=useState('');
  const [error,fail]=useState('');
  const [once,refresh]=useState(0);
  useEffect(()=>{
    if (!project || oidcMode || !v.session.memoryTrails?.some(t=>t.source.taskId===v.task.id)) return;
    const controller = new AbortController();
    void rd<{memories:MemoryRecord[]}>('/api/memories?'+new URLSearchParams({scope:'project',scopeRef:project}),{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setRecords(value.memories.filter(m=>m.scope==='project' && m.scopeRef===project && m.state==='active' && !m.purgePending));})
      .catch(()=>{if(!controller.signal.aborted)setRecords([]);});
    return ()=>controller.abort();
  },[project,v.task.version,pending.length,once,v.task.id,v.session.memoryTrails?.length]);
  const active=records.filter(m=>m.source.sessionId===v.task.id);
  const proposals=pending.filter(m=>!active.some(a=>a.id===m.id));
  const confirm=async(id:string,version:number)=>{
    if (!canConfirm || saving) return;
    setSaving(id);fail('');
    try { await api.confirmMemory(id,version); refresh(n=>n+1); reload(); }
    catch { fail('未能确认，请回到任务核对权限和约定版本。'); }
    finally {setSaving('');}
  };
  const trails=v.session.memoryTrails??[];
  const created=trails.filter(m=>m.source.taskId===v.task.id);
  const followups=trails.filter(t=>t.recent.some(row=>row.taskId!==v.task.id));
  const reviewed=latestDeliveries(v.deliveries).filter(d=>d.reworkComment);
  return <div className="brief-columns">
    <Panel title="启动时带入的经验" aside={<code>{prior.length} 条</code>}>
      {prior.map(m=>{
        const origin=trails.find(t=>t.memoryId===m.id && t.revision===m.revision)?.source;
        return <div className="brief-item" key={m.id}><b>{m.scope==='project'?'项目约定':m.scope==='global'?'通用经验':'员工记忆'} · 版本 {m.revision}</b><p>{m.text}</p>
          {origin && origin.taskId!==v.task.id && <a className="brief-tail" href={brief(origin.taskId)}>
            <Icon name="grow" size={16}/><span>经验来源 · {origin.publicNumber} {origin.title}</span><Icon name="link" size={15}/></a>}
        </div>;
      })}
      {!prior.length && <Empty>任务启动时未带入历史经验。</Empty>}
      {reviewed.map(d=><div key={d.version} className="brief-item"><b>第 {d.version} 版审阅意见</b><p>{d.reworkComment}</p></div>)}
    </Panel>
    <div className="brief-stack">
      {!!v.session.failureRetrospectives?.length && <Panel title="失败复盘">{v.session.failureRetrospectives.map(review=><FailureReview key={review.runId} review={review}/>)}</Panel>}
      {(!!created.length || !!proposals.length || !followups.length) && <Panel title="本次沉淀" aside={employee && <a className="brief-text" href={shellLink('/dm/'+encodeURIComponent(employee))}>员工档案 <Icon name="link" size={15}/></a>}>
        {created.map(m=>{
          const record=active.find(a=>a.id===m.memoryId && a.revision===m.revision);
          return <div className="brief-item" key={m.memoryId}><b>已生效 · 项目约定 v{m.revision}</b>{record && <p>{record.text}</p>}
            {oidcMode && employee && project && <MemoryReview projectId={project} employeeId={employee}
              memoryId={m.memoryId} revision={m.revision} state="active" sourceTaskId={v.task.id} onChanged={reload} />}
          </div>;
        })}
        {proposals.length>0 && <details open={!created.length} className="brief-log"><summary>待确认的建议（{proposals.length}）</summary>{proposals.map(m=><div className="brief-item" key={m.id}><b>{m.scope==='project'?'项目约定':'员工记忆'} · 待确认</b><p>{m.text}</p>
          {oidcMode && m.scope==='project' && employee && project && <MemoryReview projectId={project} employeeId={employee}
            memoryId={m.id} version={m.version} state="proposed" sourceTaskId={v.task.id} onChanged={reload} />}
          {canConfirm && m.scope==='project' && <button className="brief-text" disabled={!!saving} onClick={()=>void confirm(m.id,m.version)}>{saving===m.id?'保存中…':'确认为项目约定'} <Icon name="check" size={15}/></button>}
        </div>)}</details>}
        {!proposals.length && !created.length && <Empty>这次工作没有新增可见的项目约定。</Empty>}
        {proposals.length>0 && <Empty>确认后供新任务使用。当前任务沿用启动时的记录。</Empty>}
        {error && <p role="alert">{error}</p>}
      </Panel>}
      {!!followups.length && <Panel title={created.length?'带入经验的后续任务':'也带入了这条经验的任务'}>
        {followups.map(t=><div className="brief-uses" key={t.memoryId}>
          {followups.length>1 && <small>{t.source.publicNumber} · 项目约定 v{t.revision}</small>}
          {t.recent.filter(row=>row.taskId!==v.task.id).map(row=>
            <a className="brief-use" key={row.taskId} href={brief(row.taskId)}>
              <Person id={row.employeeId} role={row.publicNumber} overview={overview}/><span>{row.title}</span><Icon name="link" size={14}/>
            </a>)}
        </div>)}
        <Empty>只列出启动时带入同一版本约定的近期任务。可打开任务，核对具体改动和测试结果。</Empty>
      </Panel>}
    </div>
  </div>;
}
