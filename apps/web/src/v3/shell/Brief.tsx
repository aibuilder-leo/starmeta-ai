import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { rd } from '../http';
import { api } from '../api';
import type { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { shellLink } from './route';
import { parsePatch } from '../work/diff';
import type { Overview, V3Session, V3SessionCard } from '../types';
import { testSummary, deliveryLabel, proofOf, versionOf, currentReport, reviewOf } from './evidence';
import { chatApi } from '../chat/transport';
import { cardApi } from './TaskCard';
import { oidcMode } from '../../rd-transport';
import './brief.css';

const phases = ['任务简报','自主执行','独立验证','交付成果','经验沉淀'];
const glyphs = {
  star: 'M12 2C10.7 8.5 8.5 10.7 2 12c6.5 1.3 8.7 3.5 10 10 1.3-6.5 3.5-8.7 10-10C15.5 10.7 13.3 8.5 12 2Z',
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

export default function Brief({id,overview}: { id: string | undefined; overview: Overview | null }) {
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
      if (e.altKey || e.metaKey || e.ctrlKey || (e.target instanceof Element && e.target.closest('select,input,textarea,[contenteditable]'))) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault(); setStep(s => Math.max(0, Math.min(phases.length - 1, s + (e.key === 'ArrowRight' ? 1 : -1))));
      }
    };
    const resize = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange',resize); window.addEventListener('keydown',key);
    return () => { document.removeEventListener('fullscreenchange',resize); window.removeEventListener('keydown',key); };
  },[]);
  useEffect(() => { region.current?.scrollTo(0,0);
    const target=nav.current?.querySelector<HTMLElement>('[aria-current]');
    if(target && nav.current) nav.current.scrollLeft = target.offsetLeft - nav.current.offsetLeft - (nav.current.clientWidth-target.offsetWidth)/2;
  },[step,task]);
  const simulated = overview?.runtime?.simulated;
  const project = overview?.projects?.find(p=>p.id===view?.task.projectId);
  const canDispatch = Boolean(project && !overview?.preview && (!oidcMode || overview?.dispatchableProjectIds?.includes(project.id)));
  return <div ref={root} className="sm-brief">
    <header className="brief-top">
      <a className="brief-brand" href={shellLink('/')}><span><Icon name="star" size={24} /></span>星伴</a>
      <div className="brief-path">研发数字员工 <i /> 工作回放</div>
      <div className="brief-gap" />
      {(tasks.length > 0 || view) && <label className="brief-picker">
        <span>{view?.task.publicNumber ?? '切换任务'}</span><Icon name="down" size={15}/>
        <select aria-label="切换工作项" value={task} onChange={e=>{location.hash=brief(e.target.value);}}>
          {view && !tasks.some(t=>t.id===view.task.id) && <option value={view.task.id}>{view.task.title}</option>}
          {tasks.map(t=><option key={t.id} value={t.id}>{t.publicNumber} · {t.title}</option>)}
        </select></label>}
      {document.fullscreenEnabled && <button type="button" className="brief-square" aria-label={full?'退出全屏':'全屏演示'} title={full?'退出全屏':'全屏演示'} onClick={()=>void (full ? document.exitFullscreen() : root.current?.requestFullscreen())?.catch(()=>undefined)}><Icon name={full?'close':'expand'}/></button>}
      <a className="brief-back" href={task ? group(task) : shellLink('/')}>{task ? '回到任务' : '回工作台'} <Icon name="link" size={15}/></a>
    </header>
    {view ? <main ref={region} className="brief-main">
      <div className="brief-body">
        <Hero v={view} overview={overview} simulated={simulated} repo={project?.remoteProjectRef} />
        <nav ref={nav} aria-label="工作阶段" className="brief-phases">{phases.map((name,i)=>
          <button type="button" key={name} aria-current={step===i?'step':undefined} onClick={()=>setStep(i)}>
            <Icon name={phaseIcons[i]!}/><span>{name}</span>
          </button>)}</nav>
        <div className="brief-stage" key={view.task.id+'-'+step}>
          {step===0 && <Summary v={view} jump={setStep}/>}
          {step===1 && <Execution v={view}/>}
          {step===2 && <Verification v={view}/>}
          {step===3 && <Delivery v={view} canDispatch={canDispatch}/>}
          {step===4 && <Learning v={view} canConfirm={canDispatch && !oidcMode} reload={()=>bump(n=>n+1)}/>}
        </div>
      </div>
    </main> : <div role="status" className="brief-empty">{error ? '工作项不可见或读取失败，正在重新连接。' : !overview ? '正在加载项目…' : !task ? '暂无可回放的任务。先在工作台派发一项工作。' : !scope ? '当前没有可访问的项目。' : '正在核对工作记录…'}</div>}
    {view && <footer className="brief-foot">
      <div className="brief-progress" aria-live="polite"><strong>0{step+1}</strong> / 05 <span>{phases[step]}</span></div>
      <div className="brief-gap" /><span className="brief-keys">用 ← → 键切换</span>
      <button className="brief-square" type="button" aria-label="上一页" disabled={!step} onClick={()=>setStep(s=>s-1)}><Icon name="back"/></button>
      <button className="brief-next" type="button" onClick={()=>setStep((step+1)%phases.length)}>{step===4?'回到简报':phases[step+1]} <Icon name="next" size={16}/></button>
    </footer>}
  </div>;
}

function Orbit() {
  return <svg className="brief-orbit" viewBox="0 0 360 190" fill="none" aria-hidden="true">
    <defs><linearGradient id="b-mint" x1="0%" y1="0%" x2="85%" y2="100%"><stop stopColor="#faffee"/><stop offset="1" stopColor="#7febcb"/></linearGradient></defs>
    <g transform="translate(184 95) rotate(-18)" stroke="#96e4ca" strokeWidth=".9">
      <ellipse rx="165" ry="57" opacity=".25"/><ellipse rx="137" ry="45" opacity=".7" strokeDasharray="1 5" strokeLinecap="round"/>
      <ellipse rx="100" ry="76" opacity=".27" transform="rotate(53)"/>
      <ellipse rx="75" ry="73" opacity=".14" />
      <circle cx="-111" cy="42" r="4.2" fill="#b7efcf"/><circle cx="132" cy="-34" r="3" fill="#d5f4d5"/>
      <circle cx="-64" cy="-40" r="3" fill="#7ee3c4"/>
    </g>
    <g transform="translate(184 94)">
      <path d="M0 -71C8 -19 14 -10 63 0 14 9 8 19 0 71 -9 19 -16 9 -63 0 -16 -10 -9 -19 0 -71" fill="url(#b-mint)"/>
      <path d="M0 0V-71C8-19 14-10 63 0ZM0 0V71C-9 19-16 9-63 0Z" fill="#4acba8"/>
      <path d="M0 0 -28 -31 0 -12 28 -31 12 0 28 31 0 12 -28 31 -12 0Z" fill="#dafaea" opacity=".56"/>
      <path d="M52-57q2 14 16 16-14 2-16 16-2-14-16-16 14-2 16-16M-58 14q1 7 9 9-8 2-9 9-1-7-9-9 8-2 9-9" fill="#fff6c4"/>
    </g>
  </svg>;
}

type Details = {v:V3Session};
function Hero({v,overview,simulated,repo}:Details & {overview:Overview|null; simulated?:boolean|undefined;repo?:string|null|undefined}){
  const employee = overview?.employees?.find(e=>e.id===v.task.employeeId);
  const issue = v.task.state==='failed' || v.task.state==='stopped';
  const hasPod = v.session.sandboxes?.length && overview?.sandbox?.version?.startsWith('pod-');
  return <section className="brief-hero">
    <Orbit/>
    <div className="brief-meta"><span className={issue?'issue':''}><i/>{statusOf(v)}</span>
      <b>{v.task.projectName}</b>{repo && <code>{repo}</code>}</div>
    <h1>{v.task.title}</h1>
    <div className="brief-owner"><i>{v.task.employeeName?.slice(-1) ?? '星'}</i>
      <strong>{v.task.employeeName ?? '未指派'}</strong>
      {employee && <span>{employee.positionName ?? employee.templateName}</span>}
      <b/>{simulated ? '模拟运行' : simulated===false && overview?.runtime?.id==='dsh' ? 'DSH' : '运行信息未提供'}
      {!!hasPod && <> <b/> Pod 沙箱</>}</div>
  </section>;
}

function Panel({title,aside,children}: {title:string;aside?:ReactNode;children:ReactNode}){
  return <section className="brief-panel"><div className="brief-h"><h2>{title}</h2>{aside}</div>{children}</section>;
}
function Empty({children}:{children:ReactNode}){return <div className="brief-muted">{children}</div>;}
function Summary({v,jump}: Details & {jump:(n:number)=>void}){
  const proof = proofOf(v),tests=testSummary(proof?.tests);
  const artifact = versionOf(v)?.codingArtifacts;
  const files = artifact?.status==='available'?artifact.files:[];
  const first = v.timeline[0], last = v.timeline.at(-1);
  const accepted = v.task.state==='done' && versionOf(v)?.status==='accepted';
  const actions = v.timeline.filter(t=>t.activity);
  const card = v.session.taskCard;
  const next = card?.continuedIn;
  const report = currentReport(v);
  const delivery = versionOf(v);
  const checked = proof && v.timeline.filter(t=>t.type==='verify.finished' && t.deliveryVersion===v.task.deliveryVersion).at(-1);
  const total = proof?.tests?.length && proof.tests.every(t=>t.passed!=null && !t.unknown) ? proof.tests.reduce((n,t)=>n+t.passed!,0) : null;
  const manual = proof?.checks?.filter(c=>c.result==='unverified').length??0;
  const used = v.session.memories?.length??0;
  const published = v.timeline.filter(e=>e.type==='review.published').at(-1);
  const steps = [
    [first?.at, '接收任务', v.task.employeeName ? v.task.employeeName+' 接手' : v.task.publicNumber],
    [v.timeline.find(t=>t.type==='plan.published')?.at, '制定计划', v.plan ? v.plan.stages.length+' 个步骤' : '尚未公示'],
    [actions.at(-1)?.at, v.task.workKind==='analysis'?'只读分析':v.task.workKind==='review'?'只读评审':'执行任务', actions.length ? actions.length + ' 条操作记录':'暂无操作'],
    [proof?.passed ? checked?.at ?? delivery?.submittedAt : null,'平台验证',proof?.passed?'验证通过':proof?'未通过':'暂无结果'],
    [published?.at ?? delivery?.submittedAt, '提交成果', published && v.task.target?.type==='merge_request' ? '评审 · #'+v.task.target.iid : delivery ? (v.mr ? deliveryLabel(v)+' #'+v.mr.iid : deliveryLabel(v))+' · v'+delivery.version : '第 '+v.task.deliveryVersion+' 版待交付'],
  ];
  return <div className="brief-columns">
    <Panel title="员工做了什么" aside={<button className="brief-text" onClick={()=>jump(1)}>查看实况 <Icon name="link" size={14}/></button>}>
      <ol className="brief-events">{steps.map(([at,label,detail],i)=><li key={label} className={at?'has':''}>
        <i>{at?<Icon name="check" size={13}/>:i+1}</i><b>{label}</b><span>{detail}</span><time>{stamp(at??undefined)}</time>
      </li>)}</ol>
      {v.failure && <p className="brief-danger">{v.failure.message}</p>}
      {next ? <a className="brief-tail handoff" href={brief(next.taskId)}><Icon name="branch"/><span>设计已转交开发 · 查看 {next.publicNumber}</span><Icon name="next" size={15}/></a>
      : card?.stage==='build' && card.designTaskId ? <a className="brief-tail handoff" href={brief(card.designTaskId)}><Icon name="branch"/><span>查看本次开发依据的设计方案</span><Icon name="next" size={15}/></a>
      : last && !v.failure && <div className="brief-tail"><Icon name="clock" size={16}/><span>{accepted ? (v.mr ? '任务成果已通过审阅，合并状态以代码平台为准' : '任务成果已通过审阅') : last.summary}</span></div>}
    </Panel>
    <Panel title="成果一览" aside={versionOf(v) && <code>v{v.task.deliveryVersion}</code>}>
      <div className="brief-result">
        {report ? <p className="brief-cut">{'conclusion' in report ? report.conclusion : report.findings.length+' 条评审意见 · '+(report.findings[0]?.title??'未列出问题')}</p> : <>
          <div><strong>{files.length || '—'}</strong><span>改动文件</span></div>
          <div><strong>{total ?? '—'}</strong><span>测试通过数</span></div>
        </>}
      </div>
      <button className="brief-row" onClick={()=>jump(2)}><Icon name="proof"/>{proof?.tests?.length?tests.text:proof?.passed?'报告校验通过':'验证详情'}{manual>0?' · '+manual+' 项需人工核对':''}<Icon name="next" size={16}/></button>
      <button className="brief-row" onClick={()=>jump(3)}><Icon name="branch"/>{v.mr?(delivery?'':'历史 ')+deliveryLabel(v)+' #'+v.mr.iid:'查看'+deliveryLabel(v)}{v.deliveries.length>1?' · '+v.deliveries.length+' 个版本':''}<Icon name="next" size={16}/></button>
      <button className="brief-row" onClick={()=>jump(4)}><Icon name="grow"/>{used ? '带入 '+used+' 条历史经验':'本次使用和新增的经验'}<Icon name="next" size={16}/></button>
    </Panel>
    <Panel title="原始需求" aside={<code>{v.task.publicNumber}</code>}><p className="brief-pre">{v.task.goal ?? v.task.title}</p></Panel>
  </div>;
}
function Execution({v}:Details){
  const events=v.timeline.filter(e=>e.activity||e.type==='timeline.step'||e.type.startsWith('gate.')||e.type.startsWith('memory.'));
  return <div className="brief-columns">
    <Panel title="操作记录" aside={<code>{events.length} 条</code>}>
      {events.length?<ol className="brief-activity">{events.map(e=><li key={e.eventId}>
        <time>{stamp(e.at)}</time><i className={e.activity?.failed?'issue':''}/><span>{e.summary}</span></li>)}</ol>:<Empty>尚无操作记录</Empty>}
    </Panel>
    <div className="brief-stack">
      <Panel title="工作计划" aside={v.plan && <code>v{v.plan.version}</code>}>
        {v.plan?.stages.map((s,i)=><div className="brief-item" key={i}><b>{i+1}. {s.name}</b><p>{s.detail}</p></div>) ?? <Empty>计划尚未公示</Empty>}
      </Panel>
      <Panel title="人工把关">{v.session.gates.length?v.session.gates.map(g=><div className="brief-item" key={g.id}><b>{g.summary.what}</b><p>{g.summary.why}</p></div>):<Empty>本次任务没有触发待审批操作。</Empty>}</Panel>
    </div>
  </div>;
}
function Verification({v}:Details){
  const proof=proofOf(v),tests=proof?.tests??[],report=currentReport(v);
  return <div className="brief-columns">
    <Panel title="验证结果" aside={proof && <span className={'brief-badge '+(proof.passed?'':'warn')}>{proof.passed?'平台验证通过':'平台验证未通过'}</span>}>
      {tests.map(t=><div className="brief-item" key={t.commandId}>
        <code>{t.cmd??t.commandId}</code><p>{testSummary([t]).text} · 退出码 {t.exitCode??'未知'} {t.durationMs!=null?' · '+t.durationMs+' ms':''}</p>
        {t.log?.status==='available' && t.log.text && <details className="brief-log"><summary>测试输出{t.log.truncated?'（已截断）':''}</summary><pre>{t.log.text}</pre></details>}
      </div>)}
      {!tests.length&&<Empty>此版本暂无测试命令记录。</Empty>}
      {proof?.checks?.map((c,i)=><div key={i} className="brief-item"><b>{c.text}</b><p className={c.result==='pass'?'':'brief-danger'}>{c.result==='pass'?'通过':c.result==='fail'?'未通过':'需人工核对'}{c.basis?' · '+c.basis:''}</p></div>)}
      {report && 'unreadSystems' in report && <div className="brief-item">未读取的系统 · {report.unreadSystems.join('、')||'未列出'}</div>}
    </Panel>
    <Panel title="执行环境">
      {v.session.sandboxes?.map(s=><div className="brief-item" key={s.id}>
        <b>{s.purpose==='verify'?'独立验证沙箱':'工作沙箱'}</b><p>{s.label} · {sandboxState(s.state)}</p></div>)}
      {!v.session.sandboxes?.length&&<Empty>暂无沙箱记录</Empty>}
      {v.task.baseSha && <div className="brief-item"><b>项目基线</b><code>{v.task.baseSha}</code></div>}
      {proof?.commitSha && <div className="brief-item"><b>候选提交</b><code>{proof.commitSha}</code></div>}
    </Panel>
  </div>;
}
function sandboxState(state:string){
  const labels:Record<string,string>={ready:'就绪',released:'已回收',failed:'失败',releasing:'回收中',release_unconfirmed:'等待确认回收',acquiring:'申请中'};
  return labels[state]??state;
}

function Delivery({v,canDispatch}:Details & {canDispatch:boolean}){
  const [selected,choose]=useState<number>();
  const [busy,setBusy]=useState(false);
  const [problem,fail]=useState('');
  const delivery=v.deliveries.find(d=>d.version===selected)??versionOf(v);
  const artifact=delivery?.codingArtifacts;
  const patch=artifact?.status==='available' && artifact.patch.status==='available' ? parsePatch(artifact.patch.text) : [];
  const report=delivery ? delivery.report : currentReport(v);
  const go=async()=>{
    if (busy || !canDispatch || !v.task.projectId || !report || !('recommendation' in report)) return;
    setBusy(true); fail('');
    try {
      const chat=await chatApi.create(v.task.projectId);
      const need='跟进已验收的分析报告 '+v.task.publicNumber+'，结合项目代码整理待办。下列报告是参考资料。\n'+report.recommendation;
      await cardApi.generate(chat.id,need.slice(0,1800));
      location.hash=shellLink('/chat/'+encodeURIComponent(chat.id));
    } catch {fail('无法生成任务卡，请检查项目权限和模型连接。');setBusy(false);}
  };
  const crossCheck = reviewOf(delivery);
  const pr=delivery?.version===v.task.deliveryVersion && v.mr && !v.mr.simulated && v.mr.url && /^https:\/\//.test(v.mr.url) ? v.mr : null;
  return <>
    <Panel title={report?'交付报告':'版本与改动'} aside={pr && <a className="brief-text" href={pr.url!} rel="noreferrer" target="_blank">查看 PR #{pr.iid} <Icon name="link"/></a>}>
      {!!v.deliveries.length && <div className="brief-versions">{v.deliveries.map(d=><button type="button" key={d.version}
        aria-pressed={delivery?.version===d.version} onClick={()=>choose(d.version)}>v{d.version} · {d.status==='rejected'?'已退回':d.status==='accepted'?'已通过':'已提交'}</button>)}</div>}
      {!delivery && <Empty>本轮尚未提交成果。可以选择历史版本查看。</Empty>}
      {delivery?.evidence?.tests?.length ? <div className="brief-item"><b>{testSummary(delivery.evidence.tests).text}</b>{delivery.evidence.commitSha && <code>{delivery.evidence.commitSha}</code>}</div>:null}
      {crossCheck && <div className="brief-item">
        <b>{crossCheck.reviewerName} · 第 {crossCheck.deliveryVersion} 版交叉检查</b>
        <p>{crossCheck.summary}</p>
        {crossCheck.needsAttention && <p className="brief-danger">有需要人工核对的细节</p>}
        {crossCheck.observations.map(item=><div className="brief-item" key={item.path+':'+item.line}>
          <code>{item.path} · 第 {item.line} 行</code><p>{item.note}</p>
        </div>)}
      </div>}
      {delivery?.reworkComment && <blockquote>{delivery.reworkComment}</blockquote>}
      {report && <div className="brief-pre">{'conclusion' in report?<><p>{report.conclusion}</p><h3>员工建议</h3><p>{report.recommendation}</p>
        {canDispatch && v.task.state==='done' && delivery?.version===v.task.deliveryVersion && !!report.recommendation &&
          <button className="brief-next" disabled={busy} onClick={()=>void go()}>{busy?'正在整理…':'从建议生成任务草稿'}<Icon name="next"/></button>}
        {problem && <p role="alert">{problem}</p>}</>:<><p>{report.summary}</p>
          {report.findings.map(f=><div className="brief-item" key={f.id}><b>{f.severity} · {f.title}</b><p>{f.description}</p></div>)}
          {report.limitations.length>0 && <div className="brief-item"><b>评审范围与限制</b><p>{report.limitations.join('、')}</p></div>}
        </>}</div>}
      {patch.map(file=><details key={file.path} className="brief-diff" open>
        <summary>{file.path} <span>+{file.additions} −{file.deletions}</span></summary>
        <div>{file.rows.map((row,i)=><code key={i} className={row.kind}>{row.kind==='add'?'+ ':row.kind==='del'?'− ':'  '}{row.text}</code>)}</div>
      </details>)}
      {!patch.length && !report && delivery && <Empty>当前版本没有可展示的代码补丁。</Empty>}
    </Panel>
  </>;
}

function Learning({v,canConfirm,reload}:Details & {canConfirm:boolean;reload:()=>void}){
  const prior=v.session.memories??[], pending=v.session.proposedMemories??[];
  const employee=v.task.employeeId, project=v.task.projectId;
  const [records,setRecords]=useState<MemoryRecord[]>([]);
  const [saving,setSaving]=useState('');
  const [error,fail]=useState('');
  const [once,refresh]=useState(0);
  useEffect(()=>{
    if (!project || oidcMode) return;
    const controller = new AbortController();
    void rd<{memories:MemoryRecord[]}>('/api/memories?'+new URLSearchParams({scope:'project',scopeRef:project}),{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setRecords(value.memories.filter(m=>m.scope==='project' && m.scopeRef===project && m.state==='active' && !m.purgePending));})
      .catch(()=>{if(!controller.signal.aborted)setRecords([]);});
    return ()=>controller.abort();
  },[project,v.task.version,pending.length,once]);
  const active=records.filter(m=>m.source.sessionId===v.task.id);
  const proposals=pending.filter(m=>!active.some(a=>a.id===m.id));
  const confirm=async(id:string,version:number)=>{
    if (!canConfirm || saving) return;
    setSaving(id);fail('');
    try { await api.confirmMemory(id,version); refresh(n=>n+1); reload(); }
    catch { fail('未能确认，请回到任务核对权限和约定版本。'); }
    finally {setSaving('');}
  };
  return <div className="brief-columns">
    <Panel title="启动时带入的经验" aside={<code>{prior.length} 条</code>}>
      {prior.map(m=>{
        const source=records.find(r=>r.id===m.id && r.revision===m.revision)?.source.sessionId;
        return <div className="brief-item" key={m.id}><b>{m.scope==='project'?'项目约定':m.scope==='global'?'通用经验':'员工记忆'} · 版本 {m.revision}</b><p>{m.text}</p>
          {source && source!==v.task.id && <a className="brief-text" href={brief(source)}>查看经验来源 <Icon name="link" size={15}/></a>}
        </div>;
      })}
      {!prior.length && <Empty>启动时没有带入历史记忆。</Empty>}
      {v.deliveries.filter(d=>d.reworkComment).map(d=><div key={d.version} className="brief-item"><b>第 {d.version} 版审阅意见</b><p>{d.reworkComment}</p></div>)}
    </Panel>
    <Panel title="从这次工作中学到了什么" aside={employee && <a className="brief-text" href={shellLink('/dm/'+encodeURIComponent(employee))}>员工档案 <Icon name="link" size={15}/></a>}>
      {active.map(m=><div className="brief-item" key={m.id}><b>已生效 · 项目约定</b><p>{m.text}</p><small>已带入任务 {m.useCount} 次</small></div>)}
      {proposals.length>0 && <details open={!active.length} className="brief-log"><summary>查看待确认的建议（{proposals.length}）</summary>{proposals.map(m=><div className="brief-item" key={m.id}><b>{m.scope==='project'?'项目约定':'员工记忆'} · 待确认</b><p>{m.text}</p>
        {canConfirm && m.scope==='project' && <button className="brief-text" disabled={!!saving} onClick={()=>void confirm(m.id,m.version)}>{saving===m.id?'保存中…':'确认为项目约定'} <Icon name="check" size={15}/></button>}
      </div>)}</details>}
      {!proposals.length && !active.length && <Empty>当前没有待确认的记忆。后续任务会分别记录实际带入的经验。</Empty>}
      {proposals.length>0 && <Empty>确认后供新任务使用。当前任务沿用启动时的记录。</Empty>}
      {error && <p role="alert">{error}</p>}
    </Panel>
  </div>;
}
