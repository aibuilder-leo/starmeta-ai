import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Overview, V3Session } from '../types';
import { Spark } from './Workday';
import { chapters, PresentationScenes } from './PresentationScenes';
import './presentation.css';

const last = chapters.length - 1;
const delay = 35_000;
const requested = () => new URLSearchParams(location.hash.split('?')[1]).get('show')==='1';

type Props = { v:V3Session; overview:Overview|null; status:string; suspended:boolean };

export function Presentation({ v, overview, status, suspended }:Props) {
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
      url.hash = url.hash.split('?')[0] + (params.size ? '?' + params.toString() : '');
      history.replaceState(history.state,'',url);
    }
    setOpen(false);
    trigger.current?.focus({preventScroll:true});
  }
  return <>
    <button type="button" ref={trigger} aria-label="投屏讲解" aria-haspopup="dialog"
      className="show-trigger" title="只读讲解，展示任务摘要和审阅记录" onClick={()=>setOpen(true)}>
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="2" y="3" width="16" height="11" rx="2"/><path d="M10 14v3m-4 0h8M9 7v3l2.5-1.5L9 7Z" strokeLinejoin="round"/>
      </svg><span><span>投屏</span>讲解</span>
    </button>
    {open && !suspended && <Screen v={v} overview={overview} status={status} close={close}/>}
  </>;
}

function Screen({v, overview, status, close}:Omit<Props,'suspended'> & {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const labelRef = useRef<HTMLElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [step, go] = useState(0);
  const [playing, play] = useState(false);
  useLayoutEffect(()=>{
    const element=dialog.current!;
    element.showModal();
    labelRef.current?.focus({preventScroll:true});
    return () => element.close();
  },[]);
  useLayoutEffect(()=>{frame.current?.scrollTo(0,0);},[step]);
  useEffect(()=>{
    if (!playing || step===last) return;
    const pause=()=>{ if(document.hidden) play(false); };
    const timer=setTimeout(()=>{
      if (document.hidden || step+1===last) play(false);
      if (!document.hidden) go(step+1);
    },delay);
    document.addEventListener('visibilitychange',pause);
    return ()=>{clearTimeout(timer); document.removeEventListener('visibilitychange',pause);};
  },[step,playing]);
  function turn(target:number) {
    play(false);
    go(Math.min(last,Math.max(0,target)));
  }
  function key(e:KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.key==='ArrowLeft' ? step-1 : e.key==='ArrowRight' ? step+1 :
      e.key==='Home' ? 0 : e.key==='End' ? last : undefined;
    if (target===undefined) return;
    e.preventDefault();
    e.stopPropagation();
    turn(target);
  }
  const runtime = overview?.runtime;
  const label = runtime?.simulated ? '模拟运行' : runtime?.simulated===false && runtime.id==='dsh' ? 'DSH' : '运行信息未提供';
  return <dialog className="replay-show" ref={dialog} aria-label="工作讲解"
    onKeyDown={key} onCancel={e=>{e.preventDefault(); close();}}>
    <div className="show-top">
      <Spark/><b tabIndex={-1} ref={labelRef}>工作回放</b><span>{v.task.publicNumber}</span>
      <span className="show-env">{label}</span>
      <button type="button" aria-label="退出讲解" onClick={close}>
        <span>退出讲解</span><svg width="18" height="18" aria-hidden="true" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.8"><path d="M4 4l12 12M4 16 16 4"/></svg>
      </button>
    </div>
    <div className="show-frame" ref={frame} tabIndex={0} role="region" aria-label="本幕详情" aria-live={playing?'off':'polite'} aria-atomic="true">
      <section key={step} className="show-inner" aria-label={chapters[step]}>
        <div className="show-chapter"><strong>0{step+1}</strong><span>{chapters[step]}</span></div>
        <PresentationScenes v={v} overview={overview} step={step} status={status}/>
      </section>
    </div>
    <div className="show-controls">
      <nav aria-label="讲解章节">{chapters.map((name,i)=>
        <button type="button" key={name} onClick={()=>turn(i)} aria-current={step===i?'step':undefined}>{name}</button>)}</nav>
      <div className="show-transport">
        <button type="button" className="show-timer" onClick={()=>{if(step===last) go(0); play(!playing);}}
          title="每 35 秒自动翻到下一幕，切换标签页或手动翻页时暂停">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
            <path d={playing?'M2 1h3v12H2z M9 1h3v12H9z':'M2 1v12l10-6Z'}/>
          </svg>{playing?'暂停翻页':step===last?'从头播放':'自动翻页'}
        </button>
        <button type="button" className="show-change" aria-label="上一幕" disabled={!step} onClick={()=>turn(step-1)}>
          <Arrow reverse/>
        </button>
        <button type="button" className="show-change" aria-label={step===last?'回到开场':'下一幕'}
          onClick={()=>turn(step===last?0:step+1)}>{step===last?'回到开场':'下一幕'}<Arrow/></button>
      </div>
    </div>
  </dialog>;
}

function Arrow({reverse=false}:{reverse?:boolean}) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6">
    <path d="M2 10h16m-7-7 7 7-7 7" transform={reverse?'rotate(180 10 10)':undefined}/>
  </svg>;
}
