import { useEffect, useRef, useState, type FormEvent } from 'react';
import { GoalSnapshot, goalMetricMet, type DelegatedGoal, type GoalCommand, type GoalStep, type GoalWork } from '@starmeta-ai/contracts/rd/browser';
import { rd } from '../http';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { adminLink, shellLink } from '../shell/route';
import { v3Link } from '../copy';
import { goalLink } from './Entry';
import { modes, reportLabel } from './NewGoal';

import { states } from './labels';
export { states };
const stages:Record<GoalWork['state'],string>={planned:'待推进',running:'执行中',blocked:'受阻',review:'待审阅',
  verified:'已核验',releasing:'回收中',refreshing:'等待同步',simulated:'模拟',unknown:'待核实'};
const kinds={plan:'计划',progress:'进度',risk:'风险',report:'汇报',decision:'决定',review:'复盘',learning:'经验'};
export const time=(value:string)=>new Date(value).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
export const count=(g:DelegatedGoal)=>g.work.filter(w=>w.state==='verified').length;
type Send=(command:GoalCommand)=>Promise<boolean>;
type Props={g:DelegatedGoal;send:Send;busy:boolean;shell:boolean;canAnalyze:boolean};
const version=(g:DelegatedGoal)=>({id:g.id,expectedVersion:g.version});
export function Progress({g}:{g:DelegatedGoal}) {
  return <div className="goal-progress">
    <progress value={count(g)} max={Math.max(1,g.work.length)} aria-label="已核验的交付"/>
    <span>{g.work.length?count(g)+' / '+g.work.length+' 已核验':'尚无符合范围的问题'}</span>
  </div>;
}

function PlanEditor({g,send,cancel,busy,canAnalyze}:Omit<Props,'shell'>&{cancel:()=>void}) {
  const [steps,set]=useState(g.plan.steps);
  const change=(i:number,patch:Partial<GoalStep>)=>set(steps.map((s,index)=>index===i?{...s,...patch}:s));
  return <form className="goal-form" onSubmit={async e=>{
    e.preventDefault();
    if (await send({action:'revise',...version(g),steps})) cancel();
  }}><fieldset disabled={busy}>
    {steps.map((s,i)=><div className="goal-step-edit" key={i}>
      <div className="goal-row"><strong>{i+1} · {s.kind==='analysis'?'只读分析':'开发交付'}</strong>
        {s.kind==='analysis'&&steps.length>1&&<button type="button" onClick={()=>set(steps.filter((_,j)=>i!==j))}>移除</button>}</div>
      <label>里程碑名称<input required maxLength={80} value={s.title} onChange={e=>change(i,{title:e.target.value})}/></label>
      <label>工作内容<textarea required rows={3} maxLength={700} value={s.instruction} onChange={e=>change(i,{instruction:e.target.value})}/></label>
      <label>验证方法<textarea required rows={2} maxLength={200} value={s.check} onChange={e=>change(i,{check:e.target.value})}/></label>
    </div>)}
    <div className="goal-row">{canAnalyze&&steps.length<4&&<button type="button" onClick={()=>set([{kind:'analysis',title:'',instruction:'',check:''},...steps])}>添加前置分析</button>}
      <button className="goal-primary">保存计划</button><button type="button" onClick={cancel}>取消</button></div>
  </fieldset></form>;
}

function Recheck({g,send,busy}:Pick<Props,'g'|'send'|'busy'>) {
  const source=g.plan.recheck!;
  const [text,set]=useState(source.check??'');
  const save=(recheck:string|null)=>send({action:'revise',...version(g),steps:g.plan.steps,recheck});
  const work=g.work.at(-1);
  return <div className="goal-note">
    <div className="goal-row"><strong>从上次经验到本次自检</strong>
      <a href={goalLink(source.source)}>查看或更正原经验</a></div>
    <p>上次验收{source.delivery?' · 第 '+source.delivery+' 版':''} · {source.previous}</p>
    <p>已确认的经验 · {g.plan.lessons[0]}</p>
    {source.check&&<p>本次自检 · {source.check}</p>}
    {g.state==='draft'?<>
      <label className="goal-form">本次要额外核对什么？
        <textarea rows={2} maxLength={200} value={text} disabled={busy} onChange={e=>set(e.target.value)}
          placeholder="写下可验证的条件，例如重复导入同一批次时不新增记录"/>
      </label>
      <small>纳入后，这条条件会随最后一步发到任务群。请先去掉私密信息。</small>
      <div className="goal-row">
        <button disabled={busy||!text.trim()||text.trim()===source.check} onClick={()=>void save(text.trim())}>
          {source.check?'更新自检项':'纳入本次自检'}</button>
        {source.check&&<button disabled={busy} onClick={()=>void save(null)}>移除自检项</button>}
      </div>
    </>:!source.check?<small>本次仅作规划参考，未追加自检条件。</small>:
      g.simulated||work?.state==='simulated'?<small>模拟结果，尚无实际自检证据。</small>:
      work?.recheckCommands?.length?<p>第 {work.delivery} 版 · <code>{work.commit?.slice(0,12)}</code> · 对应测试已通过 · {work.recheckCommands.join('、')}</p>:
      work?.kind==='analysis'?<small>只读分析不运行测试，请在报告中核对这条条件。</small>:
      <small>{work?.delivery?'还没找到能证明这一项通过的测试结果。':'交付后将核对这条条件对应的测试。'}</small>}
  </div>;
}

function WorkList({g,shell}:{g:DelegatedGoal;shell:boolean}) {
  return <ol className="goal-work">{g.work.map((w,index)=>{
    const step=g.plan.steps[index];
    return <li key={w.ref} data-state={w.state}>
      <span className="goal-index">{w.state==='verified'?'✓':String(index+1).padStart(2,'0')}</span>
      <div>
        <div className="goal-row"><strong>{w.priority&&w.priority+' · '} {w.issue?'#'+w.issue+' · ':''}{w.title}</strong>
          <span className="goal-badge" data-tone={w.state}>{stages[w.state]}</span>
          {w.round&&<small>第 {w.round} 轮</small>}</div>
        {step&&<><p>{step.instruction}</p><p className="goal-muted">核验 · {step.check}</p></>}
        <p>{w.reason}</p>
        {w.taskId&&<div className="goal-row">
          <a href={shell ? shellLink('/g/'+encodeURIComponent(w.taskId)):v3Link('/w/'+encodeURIComponent(w.taskId))}>
            {w.number} · 查看任务与证据 <span aria-hidden="true">→</span></a>
          {w.delivery&&<small>第 {w.delivery} 版</small>}
          {w.commit&&<code title={w.commit}>{w.commit.slice(0,12)}</code>}
          {w.tests!==undefined&&w.tests>0&&<small>{w.tests} 条命令记录</small>}
          {w.accepted&&<small>任务已验收</small>}
        </div>}
      </div>
    </li>;
  })}</ol>;
}

function Measure({g,send,busy}:Pick<Props,'g'|'send'|'busy'>) {
  const m=g.brief.metric;
  if (!m) return null;
  const canRecord=['blocked','ready','achieved'].includes(g.state)&&g.work.length>0&&g.work.every(w=>w.state==='verified');
  const submit=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const form=e.currentTarget,data=new FormData(form);
    if (await send({action:'measure',...version(g),value:Number(data.get('value')),source:String(data.get('source'))})) form.reset();
  };
  return <section><h2>业务指标 · {m.label}</h2>
    <p>基线 {m.baseline} {m.unit} · 目标 {m.direction==='lte'?'≤':'≥'} {m.target} {m.unit}</p>
    {g.measurement ? <p>负责人登记 {g.measurement.value} {m.unit} · {goalMetricMet(m,g.measurement.value)?'已达标':'未达标'} · {time(g.measurement.at)}<br/>{g.measurement.source}</p>:
      <p className="goal-muted">还没有这版的实际数据，暂时看不出效果。</p>}
    {canRecord&&<form className="goal-form" onSubmit={submit}>
      <fieldset disabled={busy}><div className="goal-grid"><label>实测值<input type="number" required name="value" step="any"/></label>
        <label>来源与统计周期<input name="source" required maxLength={400} placeholder="如本周客服工单统计"/></label></div>
        <div className="goal-row"><button>登记观测</button>
          <small>{g.state==='achieved'?'更新会撤回原结论，需重新验收。':'由负责人提供，交付变化后需重新核实。'}</small></div>
      </fieldset>
    </form>}
  </section>;
}

function History({g,shell}:Pick<Props,'g'|'shell'>) {
  const [record,show]=useState<GoalSnapshot>();
  const [pending,loading]=useState(false);
  const [error,fail]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  const view=async(v:number)=>{
    request.current?.abort();
    const control=new AbortController();
    request.current=control;
    loading(true);fail(false);
    try {
      const data=await rd('/api/goals/history?'+new URLSearchParams({id:g.id,version:String(v)}),{signal:control.signal});
      const result=GoalSnapshot.parse(data);
      if (result.goal.id!==g.id || result.goal.version!==v) throw Error('version');
      if (!control.signal.aborted) show(result);
    } catch {
      if (!control.signal.aborted) {show(undefined);fail(true);}
    } finally {if (!control.signal.aborted) loading(false);}
  };
  const old=record?.goal;
  if (g.version===1) return null;
  return <div className="goal-history">
    {!old?<button disabled={pending} onClick={()=>void view(g.version-1)}>{pending?'读取中…':'查看历史版本'}</button>:
      <section aria-label="目标历史快照" className="goal-summary">
        <div className="goal-row">
          <strong>记录 {old.version} · {time(record.at)} · {states[old.state]}</strong>
          <button disabled={pending||old.version<=1} onClick={()=>void view(old.version-1)}>上一条</button>
          <button disabled={pending||old.version>=g.version-1} onClick={()=>void view(old.version+1)}>下一条</button>
          <button disabled={pending} onClick={()=>show(undefined)}>收起历史</button>
        </div>
        <small>历史记录仅供核对，任务链接打开当前版本。原结论可能已失效。</small>
        <p>计划第 {old.revision} 版 · {old.message}</p>
        {old.review&&<p>{old.review.summary}</p>}
        {old.measurement&&<p>当时观测 {old.measurement.value} {old.brief.metric?.unit} · {old.measurement.source}</p>}
        <WorkList g={old} shell={shell}/>
      </section>}
    {error&&<p role="alert">记录不可用，请核对项目权限。</p>}
  </div>;
}

export function GoalDetail({g,busy,send,shell,canAnalyze}:Props) {
  const [editing,edit]=useState(false);
  const [lesson,writeLesson]=useState(g.review?.lesson??'');
  const [confirm,setConfirm]=useState<'stop'|'accept'|undefined>();
  const [due,extend]=useState('');
  const act=async(action:Exclude<GoalCommand['action'],'draft'|'measure'|'extend'|'revise'>)=>{
    if (await send({action,...version(g)})) setConfirm(undefined);
  };
  const {brief:b,state}=g;
  const live=['active','risk','blocked','ready','achieved','rechecking'].includes(state);
  const draft=state==='draft';
  const expiry=b.dueAt&&Date.parse(b.dueAt)<=Date.now();
  return <>
    <div className="goal-heading">
      <div><div className="goal-row"><span className="goal-badge" data-tone={state}>{states[state]}</span>
        <small>{g.project} · SkyCoder · {modes[b.mode]}</small>
        {b.origin&&<small>来自{b.origin.kind==='discovery'?'主动探索':'项目专项'} · 已采纳</small>}</div>
        <h1>{g.plan.title}</h1></div>
      {g.unread&&<button disabled={busy} onClick={()=>void act('read')}>标记已读</button>}
    </div>
    <div className="goal-summary">
      <p>{b.objective}</p>
      <dl><dt>验收标准</dt><dd>{b.criterion}</dd>
        <dt>跟进周期</dt><dd>{b.dueAt?time(b.dueAt)+' 截止':'持续跟进'} · {reportLabel(b)}汇报</dd>
        {b.galaxy&&g.grant&&<><dt>接单范围</dt><dd>需求 #{b.galaxy.requirement} · {g.grant.assignee} · {b.galaxy.priorities.join('、')}，含新增和重开
          <br/>可修改 {g.grant.repairPaths.join('、')}，{g.grant.submitReview?'独立验证后可提交 EzOne 评审':'仅交付差异'}。
          {g.grant.goalOnly?'仅自动接目标范围内的问题。':'另有项目自动接单授权。'}
          授权至 {time(g.grant.expiresAt)}。 {shell&&<a href={adminLink('project','intake',b.projectId)}>查看授权</a>}</dd></>}
      </dl>
      {!draft&&<Progress g={g}/>}
      <div role="status" className="goal-message" data-tone={state}><WorkspaceIcon name="activity"/><span>{g.message}</span></div>
      <div className="goal-row">
        {draft&&!editing&&<button className="goal-primary" disabled={busy||!!expiry} onClick={()=>void act('confirm')}>确认委托</button>}
        {draft&&!b.galaxy&&!editing&&<button disabled={busy} onClick={()=>edit(true)}>编辑里程碑</button>}
        {state==='ready'&&<button disabled={busy} className="goal-primary" onClick={()=>setConfirm('accept')}>验收目标</button>}
        {live&&<button disabled={busy} onClick={()=>void act('check')}>立即核对</button>}
        {live&&state!=='achieved'&&state!=='rechecking'&&<button disabled={busy} onClick={()=>void act('pause')}>暂停跟进</button>}
        {state==='paused'&&<button className="goal-primary" disabled={busy||!!expiry} onClick={()=>void act('resume')}>恢复跟进</button>}
        {!['stopped','revoked'].includes(state)&&<button disabled={busy} onClick={()=>setConfirm('stop')}>{draft?'放弃草稿':'结束跟进'}</button>}
        {g.checkedAt&&<small>最近核对 {time(g.checkedAt)}</small>}
      </div>
      {draft&&<p className="goal-muted">确认后将自动按顺序推进，项目成员可按权限查看派发的任务。{b.mode==='delivery'?'只交付差异，不推送。':''}高风险操作及验收仍需人工处理。</p>}
      {confirm&&<div className="goal-note">
        <p>{confirm==='stop'?'结束后不再跟进，已派任务和原有项目授权保留。':
          '请对照目标验收这版结果。验收后，SkyCoder 会复盘，并在授权期内继续跟进。'}</p>
        <div className="goal-row"><button className="goal-primary" disabled={busy} onClick={()=>void act(confirm)}>
          {confirm==='accept'?'确认验收并复盘':'确认结束'}</button><button onClick={()=>setConfirm(undefined)}>取消</button></div>
      </div>}
      {b.dueAt && !['stopped','revoked','achieved'].includes(state)&&<details className="goal-form"><summary>延长截止时间</summary>
        <div className="goal-row"><input type="datetime-local" aria-label="新截止时间" value={due} onChange={e=>extend(e.target.value)}/>
          <button disabled={busy||!due} onClick={()=>void send({action:'extend',...version(g),dueAt:new Date(due).toISOString()})}>保存延期</button>
        </div></details>}
    </div>
    <section>
      <div className="goal-row"><h2>工作计划</h2><small>第 {g.revision} 版 · {g.plan.planner==='rules'?'按接单规则规划':g.plan.planner==='model'?'SkyCoder 规划':'模拟规划'}</small></div>
      <p>{g.plan.approach}</p>
      {g.plan.recheck&&<Recheck key={g.revision} g={g} busy={busy||editing} send={send}/>}
      {!!g.plan.lessons.length&&(!g.plan.recheck||g.plan.lessons.length>1)&&<details>
        <summary>参考了 {g.plan.lessons.length} 条已确认经验</summary>{g.plan.lessons.map((text,i)=><p key={i}>{text}</p>)}</details>}
      {editing&&draft?<PlanEditor g={g} busy={busy} send={send} canAnalyze={canAnalyze} cancel={()=>edit(false)}/>:<WorkList g={g} shell={shell}/>}
      {!g.work.length&&<p className="goal-muted">还没找到符合条件的问题。没有实际结果，目标就不会自动算作达标。</p>}
    </section>
    <Measure g={g} send={send} busy={busy}/>
    {g.review&&<section><h2>目标复盘</h2><p>{g.review.summary}</p>
      <div className="goal-note"><strong>{g.review.learnedAt?'已确认经验':'建议保留的经验'}</strong>
        {state==='achieved'&&!g.review.learnedAt ? <label className="goal-form">可修改后确认
          <textarea value={lesson} rows={3} disabled={busy} maxLength={400} onChange={e=>writeLesson(e.target.value)}/>
        </label> : <p>{g.review.lesson}</p>}
        {state==='rechecking'&&<p>保留上次复盘，重新核对期间不复用本次经验。</p>}
        {(state==='achieved'||(state==='rechecking'&&g.review.learnedAt))&&<div className="goal-row">
          {g.review.learnedAt?<button disabled={busy} onClick={()=>void act('forget')}>停止复用</button>:
            <button disabled={busy||!lesson.trim()} onClick={()=>void send({action:'learn',...version(g),lesson})}>确认经验</button>}
          <small>只有你在同一项目、同一岗位跟进同类目标时，才会参考这条经验。主动探索只能看核验数量、重开次数和是否达标，看不到目标原文和数据来源。</small>
        </div>}</div></section>}
    <section><h2>跟进记录</h2>
      <ol className="goal-timeline">{g.events.map((e,i)=><li key={e.at+i} data-tone={e.kind}>
        <small>{time(e.at)}</small><b>{kinds[e.kind]}</b><span>{e.message}</span>
      </li>)}</ol>
      <History g={g} shell={shell}/>
    </section>
    <a href={goalLink()}>返回目标列表</a>
  </>;
}
