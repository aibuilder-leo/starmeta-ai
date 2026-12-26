import { createContext, lazy, Suspense, useContext, useEffect, useState } from 'react';
import type { GoalOrigin } from '@starmeta-ai/contracts/rd/browser';
import { rd } from '../http';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import type { Overview } from '../types';
import { v3Link } from '../copy';

export type Seed = {origin?:GoalOrigin;projects:string[];objective:string;criterion:string};
export const GoalHandoff = createContext<((seed:Seed)=>void)|undefined>(undefined);
export const goalLink=(id?:string)=>v3Link('/goals'+(id?'/'+encodeURIComponent(id):''));
const Center = lazy(()=>import('./Center'));

export function Delegate({seed}:{seed:Seed}) {
  const create=useContext(GoalHandoff);
  if (!create || !seed.projects.length) return null;
  return <button type="button" onClick={()=>create(seed)}><WorkspaceIcon name="goal"/>委托目标</button>;
}
export function GoalNav({active,go}:{active:boolean;go?:(path:string)=>void}) {
  const [count,show]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    let pending=false;
    const read=async()=>{
      if (pending || document.hidden) return;
      pending=true;
      try {
        const data=await rd<{unread:number}>('/api/goals/unread',{signal:abort.signal});
        if (!abort.signal.aborted) show(Number.isSafeInteger(data.unread)?data.unread:0);
      } catch { if (!abort.signal.aborted) show(0); }
      finally {pending=false;}
    };
    void read();
    const timer=setInterval(read,30000);
    window.addEventListener('goals-updated',read);
    document.addEventListener('visibilitychange',read);
    return ()=>{abort.abort();clearInterval(timer);window.removeEventListener('goals-updated',read);
      document.removeEventListener('visibilitychange',read);};
  },[active]);
  const body=<><WorkspaceIcon name="goal"/>目标中心{count>0 && <span className="pa-count" aria-label={count+' 个目标有更新'}>{count}</span>}</>;
  return go ? <button type="button" className="work-story" aria-current={active?'page':undefined} onClick={()=>go('/goals')}>{body}</button>
    : <a href={goalLink()} aria-current={active?'page':undefined} className={'v3-nav-item'+(active?' v3-nav-active':'')}>{body}</a>;
}

export function GoalSurface({overview,id,seed,projectId,shell=false,failed=false}:{
  overview:Overview|null;id?:string;seed?:Seed;projectId?:string;shell?:boolean;failed?:boolean;
}) {
  const loading=<p className="pa-fallback" role="status">正在读取委托目标…</p>;
  const body=!overview ? failed ? <p className="pa-fallback" role="alert">无法核对登录状态和项目权限。
    <button type="button" onClick={()=>location.reload()}>重新加载</button></p>:loading : overview.preview || !overview.goals ?
    <p className="pa-fallback" role="status">仅开通目标委托的可写项目负责人可以使用目标中心。</p> :
    <Suspense fallback={loading}><Center id={id} seed={seed} projectId={projectId} shell={shell}/></Suspense>;
  return shell ? <main className="pane mainpane assistant-pane">{body}</main> : <div className="v3-page">{body}</div>;
}
