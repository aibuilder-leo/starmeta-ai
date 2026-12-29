import { useCallback, useEffect, useRef, useState } from 'react';
import { DelegatedGoal, GoalCenter, type GoalCommand } from '@starmeta-ai/contracts/rd/browser';
import { rd, RdApiError } from '../http';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { goalLink, type Seed } from './Entry';
import { GoalDetail, Progress, states, time } from './GoalDetail';
import { NewGoal, modes } from './NewGoal';
import './goals.css';

const filter = {
  all:{title:'全部',test:()=>true},
  attention:{title:'等我处理',test:(g:DelegatedGoal)=>['ready','risk','blocked','expired','draft'].includes(g.state)},
  active:{title:'跟进中',test:(g:DelegatedGoal)=>['active','risk','blocked','rechecking'].includes(g.state)},
  achieved:{title:'已达成',test:(g:DelegatedGoal)=>g.state==='achieved'},
};
const tabs=Object.keys(filter) as (keyof typeof filter)[];
function List({center}:{center:GoalCenter}) {
  const [tab,select]=useState<keyof typeof filter>('all');
  const [project,choose]=useState('');
  const all=center.goals.filter(g=>!project||g.brief.projectId===project);
  const visible=all.filter(filter[tab].test).sort((a,b)=>Number(b.unread)-Number(a.unread));
  return <>
    <div className="goal-heading">
      <div><h1>我的目标</h1><p>{all.length ? '按最新一轮的交付证据核对进度。' : '交给 SkyCoder 持续跟进，关键变化会在这里提醒你。'}</p></div>
      <a className="goal-primary" href={goalLink('new')}><WorkspaceIcon name="plus"/>委托目标</a>
    </div>
    {center.goals.length>0&&<div className="goal-filters">
      <div className="goal-row" role="group" aria-label="按状态筛选">
        {tabs.map(k=><button key={k} aria-pressed={tab===k} onClick={()=>select(k)}>{filter[k].title} <span>{all.filter(filter[k].test).length}</span></button>)}
      </div>
      <select value={project} aria-label="按项目筛选" onChange={e=>choose(e.target.value)}>
        <option value="">全部项目</option>{center.projects.map(p=><option key={p.projectId} value={p.projectId}>{p.name}</option>)}
      </select>
    </div>}
    {!center.goals.length?<div className="goal-empty">
      <div className="goal-orbit"><WorkspaceIcon name="goal" size={40}/></div>
      <h2>先交办一个有明确结果的目标</h2>
      <p>例如，跟进本周所有高优先级缺陷，逐一核对候选修复。问题重开时，SkyCoder 会重新排期。</p>
      <a href={goalLink('new')}>开始规划 →</a>
    </div>:!visible.length?<p className="goal-empty">当前范围内没有目标。</p>:
    <ul className="goal-cards">{visible.map(g=><li key={g.id}><a href={goalLink(g.id)} className="goal-card">
      <div className="goal-row"><span data-tone={g.state} className="goal-badge">{states[g.state]}</span>
        <small>{g.project} · {g.employee}</small>{g.unread&&<b className="goal-dot">有更新</b>}
        <small className="goal-end">{g.brief.dueAt?time(g.brief.dueAt)+' 截止':'持续跟进'}</small>
      </div>
      <h2>{g.plan.title}</h2><p>{g.message}</p>
      <div className="goal-card-bottom"><Progress g={g}/><small>{modes[g.brief.mode]} →</small></div>
    </a></li>)}</ul>}
  </>;
}

export default function Center({id,seed,projectId,shell}:{id?:string;seed?:Seed;projectId?:string;shell:boolean}) {
  const [center,set]=useState<GoalCenter>();
  const [error,fail]=useState('');
  const [busy,lock]=useState(false);
  const readRef=useRef<AbortController|null>(null);
  const writeRef=useRef<AbortController|null>(null);
  const scroll=useRef<HTMLDivElement|null>(null);
  const refresh=useCallback(async(clear=false)=>{
    if (readRef.current || writeRef.current) return;
    const control=new AbortController();
    readRef.current=control;
    try {
      const result=GoalCenter.parse(await rd('/api/goals',{signal:control.signal}));
      if (control.signal.aborted) return;
      set(result);
      if (clear) fail('');
    } catch(e) {
      if (control.signal.aborted) return;
      if (e instanceof RdApiError && [401,403,404].includes(e.status)) set(undefined);
      fail('目标暂时无法读取，请确认登录和项目权限。');
    } finally { if (readRef.current===control) readRef.current=null; }
  },[]);
  useEffect(()=>{
    void refresh(true);
    const poll=()=>{if (!document.hidden) void refresh();};
    const timer=window.setInterval(poll,15000);
    document.addEventListener('visibilitychange',poll);
    return ()=>{readRef.current?.abort();readRef.current=null;writeRef.current?.abort();writeRef.current=null;
      clearInterval(timer);document.removeEventListener('visibilitychange',poll);};
  },[refresh]);
  useEffect(()=>{if (scroll.current) scroll.current.scrollTop=0;fail('');},[id]);
  async function send(command:GoalCommand) {
    if (writeRef.current) return false;
    readRef.current?.abort();readRef.current=null;
    const control=new AbortController();
    writeRef.current=control;
    const at=location.hash;
    lock(true);fail('');
    let reload=false;
    try {
      const response=await rd('/api/goals',{method:'POST',body:command,idempotencyKey:command.action==='draft'?command.requestId:undefined,signal:control.signal});
      if (control.signal.aborted) return false;
      const g=DelegatedGoal.parse(response);
      set(prev=>prev?{...prev,goals:[g,...prev.goals.filter(it=>it.id!==g.id)]}:prev);
      window.dispatchEvent(new Event('goals-updated'));
      if (at===location.hash && command.action==='draft') location.hash=goalLink(g.id);
      if (at===location.hash && command.action==='stop') location.hash=goalLink();
      return true;
    } catch (e) {
      if (!control.signal.aborted) {
        reload=true;
        if (e instanceof RdApiError && [401,403,404].includes(e.status)) set(undefined);
        fail(e instanceof RdApiError ? e.message : '操作结果尚未确认，请刷新后核对。');
      }
      return false;
    } finally {
      if (writeRef.current===control) {
        writeRef.current=null;lock(false);
        if (reload) void refresh();
      }
    }
  }
  const selected=center?.goals.find(g=>g.id===id);
  return <div className="goal-center">
    <header><a href={goalLink()}><WorkspaceIcon name="goal" size={19}/>目标中心</a>
      {id&&<span>/ {id==='new'?'新建委托':'目标详情'}</span>}
      <button type="button" className="goal-link" onClick={()=>void refresh(true)} disabled={busy}>刷新</button></header>
    <div ref={scroll} className="goal-scroll"><div className="goal-width">
      {error&&<p role="alert" className="goal-error">{error}</p>}
      {center?.simulated&&<div className="goal-simulated"><WorkspaceIcon name="shield" size={16}/>模拟环境，任务与验证记录仅供演练。</div>}
      {!center?(!error&&<p role="status">正在读取目标…</p>):id==='new'?
        <NewGoal center={center} seed={seed} projectId={projectId} busy={busy} send={send} shell={shell}/>:
        selected?<GoalDetail key={selected.id+'-'+selected.version} g={selected} busy={busy} send={send} shell={shell}
          canAnalyze={!!center.projects.find(p=>p.projectId===selected.brief.projectId)?.employees.find(e=>e.id===selected.brief.employeeId)?.analyze}/>:
          id?<p role="status">该目标不可用或授权已变化。<a href={goalLink()}>返回目标列表</a></p>:<List center={center}/>}
    </div></div>
  </div>;
}
