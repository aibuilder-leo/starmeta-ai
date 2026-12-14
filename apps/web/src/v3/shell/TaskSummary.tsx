import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Overview, V3Session } from '../types';
import { WorkspaceIcon } from './WorkspaceIcon';
import { SummarySections } from './SummarySections';
import './task-summary.css';

function requested() {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  return params.get('summary')==='1' || params.get('show')==='1';
}

type Props = { v:V3Session; overview:Overview|null; status:string; suspended:boolean };

export function TaskSummary({ v, overview, status, suspended }:Props) {
  const [open,setOpen] = useState(requested);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const sync = () => setOpen(requested());
    window.addEventListener('hashchange',sync);
    return () => window.removeEventListener('hashchange',sync);
  },[]);
  function close() {
    if (requested()) {
      const url = new URL(location.href);
      const params = new URLSearchParams(url.hash.split('?')[1]);
      params.delete('show');
      params.delete('summary');
      url.hash = url.hash.split('?')[0] + (params.size ? '?' + params.toString() : '');
      history.replaceState(history.state,'',url);
    }
    setOpen(false);
    trigger.current?.focus({preventScroll:true});
  }
  return <>
    <button type="button" ref={trigger} aria-label="任务小结" aria-haspopup="dialog"
      className="summary-trigger" onClick={()=>setOpen(true)}>
      <WorkspaceIcon name="note" size={16}/><span>任务小结</span>
    </button>
    {open && !suspended && <SummaryDialog v={v} overview={overview} status={status} close={close}/>}
  </>;
}

function SummaryDialog({v, overview, status, close}:Omit<Props,'suspended'> & {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current!;
    element.showModal();
    return () => element.close();
  },[]);
  const runtime = overview?.runtime;
  const label = runtime?.simulated ? '模拟运行' : runtime?.simulated===false && runtime.id==='dsh' ? 'DSH' : '运行信息未提供';
  return <dialog className="task-summary" ref={dialog} aria-label="任务小结"
    onCancel={e=>{e.preventDefault(); close();}}>
    <div className="summary-bar">
      <WorkspaceIcon name="note" size={18}/><b>任务小结</b>
      <span>{v.task.publicNumber} · {label}</span>
      <button type="button" className="icon" aria-label="关闭小结" title="关闭小结" onClick={close}>
        <svg width="18" height="18" aria-hidden="true" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.6"><path d="M4 4l12 12M4 16 16 4"/></svg>
      </button>
    </div>
    <div className="summary-content" tabIndex={0} role="region" aria-label="任务小结正文">
      <SummarySections v={v} overview={overview} status={status}/>
    </div>
  </dialog>;
}
