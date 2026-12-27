import { useEffect, useState } from 'react';
import type { HandoffInboxItem, WorkHandoff } from '@starmeta-ai/contracts/rd/browser';
import type { Overview, V3Session } from '../types';
import { post, rd } from '../http';
import { Markdown } from '../Markdown';

export function pendingHandoffs(overview?:Overview|null) {
  if (!overview || overview.preview) return [];
  const lists=overview.sessions??overview;
  const tasks=[...(lists.inbox??[]),...(lists.active??[]),...(lists.recent??[])];
  const seen=new Set<string>();
  return (overview.handoffInbox??[]).flatMap(item=>{
    const projectId=item.projectId??tasks.find(t=>t.id===item.taskId)?.projectId;
    if (!projectId || !overview.projects?.some(p=>p.id===projectId) || seen.has(item.taskId)) return [];
    seen.add(item.taskId);
    return [{...item,id:item.taskId,projectId}];
  });
}

export function myHandoff(v:V3Session) {
  return !v.p1Features?.readOnlyPreview && v.workHandoffs?.handoffs.find(h=>h.state==='pending' && h.canAccept);
}

type Invitation = { taskId:string; handoff:WorkHandoff; reload:()=>void; expanded?:boolean };
export function HandoffPrompt({taskId,handoff,reload,expanded}:Invitation) {
  const [accepting,setAccepting]=useState(false);
  const [problem,setProblem]=useState('');
  const accept=async()=>{
    setAccepting(true); setProblem('');
    try {
      await post<void>('/api/sessions/'+encodeURIComponent(taskId)+'/handoffs/'+encodeURIComponent(handoff.id)+'/decision',{decision:'accept'});
    } catch { setProblem('未能确认接手，请核对最新交接状态。'); }
    finally { setAccepting(false); reload(); }
  };
  return <section className="brief-need ask" aria-label="需要你">
    <div><b>需要你确认接手</b><span>{handoff.sender.displayName} 把这项工作交给你。确认后你成为负责人。</span>
      <details className="brief-log" open={expanded}><summary>交接说明</summary><Markdown text={handoff.markdown} className="shell-answer" headingTag="h3"/></details>
      {problem && <small role="alert">{problem}</small>}</div>
    <button type="button" className="btn ink" disabled={accepting} onClick={()=>void accept()}>{accepting?'正在确认…':'确认接手'}</button>
  </section>;
}

/** Load private handoff text only on demand. A replacement invitation must be opened separately. */
export function HandoffInboxAction({item,reload}:{item:HandoffInboxItem;reload:()=>void}) {
  const [open,setOpen]=useState(false);
  const [handoff,show]=useState<WorkHandoff>();
  const [problem,setProblem]=useState('');
  useEffect(()=>{
    if (!open) return;
    const controller=new AbortController();
    rd<V3Session>('/api/sessions/'+encodeURIComponent(item.taskId),{signal:controller.signal}).then(v=>{
      if (controller.signal.aborted) return;
      const record=myHandoff(v);
      if (record && (!item.handoffId || item.handoffId===record.id)) show(record);
      else { setProblem('交接已变化，请刷新待办。'); }
    }).catch(()=>{if (!controller.signal.aborted) setProblem('无法读取交接说明，请刷新待办。');});
    return ()=>controller.abort();
  },[open,item.taskId,item.handoffId]);
  return <div className="handoff-inbox-action">
    <button className="btn sm" type="button" aria-expanded={open} onClick={()=>{setOpen(!open);show(undefined);setProblem('');}}>
      {open?'收起交接':'查看交接并接手'}</button>
    {open && (handoff ? <HandoffPrompt expanded taskId={item.taskId} handoff={handoff} reload={reload}/> :
      problem ? <span role="alert">{problem}<button type="button" onClick={reload}>刷新</button></span> : <span role="status">正在读取交接…</span>)}
  </div>;
}
