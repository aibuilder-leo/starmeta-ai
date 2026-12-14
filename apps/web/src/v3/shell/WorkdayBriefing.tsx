import { useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { attentionReasonText } from '../copy';
import { userStateLabelOf } from '../status';
import type { Overview, V3SessionCard } from '../types';
import { useNow, waitText } from '../ui';
import { shellLink } from './route';
import './workday-briefing.css';

type Focus = { task:V3SessionCard; kind:'mine'|'other'|'work'|'done' };
function validTime(time?:string) {
  const value = Date.parse(time ?? '');
  return Number.isFinite(value) ? value : 0;
}
const since = (t:V3SessionCard) => validTime(t.handling?.since) || validTime(t.updatedAt);

/** Use only the current project's overview. Absence of an enterprise handling decision is not a grant. */
function select(overview: Overview, projectId:string):Focus[] {
  const lists = overview.sessions ?? overview;
  const ids = new Set<string>();
  const take = (item:V3SessionCard) => {
    if (!item.id || item.projectId!==projectId || ids.has(item.id)) return false;
    ids.add(item.id);
    return true;
  };
  const mine:Focus[] = [], other:Focus[] = [];
  const waiting = (lists.inbox ?? []).filter(t=>!['done','stopped','cancelled'].includes(t.state) && take(t))
    .sort((a,b)=>(since(a)||Infinity)-(since(b)||Infinity));
  for (const task of waiting) {
    const canHandle = !overview.preview && (task.handling?.actionableByMe ?? !oidcMode);
    if (canHandle) mine.push({task,kind:'mine'});
    else other.push({task,kind:'other'});
  }
  if (waiting.length) return [...mine,...other];
  const latest = (items:V3SessionCard[])=>items.sort((a,b)=>validTime(b.updatedAt)-validTime(a.updatedAt))[0];
  const working = latest((lists.active ?? []).filter(t=>['queued','understanding','running','verifying'].includes(t.state) && take(t)));
  if (working) return [{task:working,kind:'work'}];
  const done = latest((lists.recent ?? []).filter(t=>t.state==='done' && take(t)));
  return done ? [{task:done,kind:'done'}] : [];
}

function otherPeople(task:V3SessionCard) {
  const row = task.handling;
  const names = [...new Set(row?.handlers?.map(h=>h.displayName.trim()).filter(Boolean))];
  const message = names.length ? '等待'+names.slice(0,2).join('、')+(names.length>2?'等':'')+'处理' : '查看处理进度';
  return row?.reason ? message+' · '+attentionReasonText[row.reason] : message;
}

function callToAction({task,kind}:Focus) {
  if (kind==='done') return '回看成果';
  if (kind==='work') return '查看进度';
  if (kind==='other') return '查看任务';
  if (task.state==='review') return '去审阅';
  if (task.state==='waiting') {
    if (task.waitReason==='gate') return '查看审批';
    if (task.waitReason==='question') return '去回答';
  }
  return task.state==='failed' ? '查看原因' : '查看任务';
}

function Row({item,now}:{item:Focus;now:number}){
  const {task,kind}=item;
  const id=encodeURIComponent(task.id);
  const waiting=kind==='mine'||kind==='other';
  const employee=task.employee?.name || task.employeeName;
  const remark=kind==='other' ? otherPeople(task)
    : kind==='mine' ? task.attention?.text || userStateLabelOf(task.state,task.waitReason)
    : kind==='work' ? userStateLabelOf(task.state,task.waitReason) : '';
  const wait=task.handling?.since;
  const time=waiting && wait && validTime(wait) ? waitText(wait,now) : '';
  return <article className="briefing-row">
    <div>
      <strong>{task.title}</strong>
      <p>{[task.publicNumber,employee,remark,time].filter(Boolean).join(' · ')}</p>
    </div>
    <div className="briefing-links">
      <a href={shellLink((kind==='done'?'/brief/':'/g/')+id)}
        aria-label={callToAction(item)+' '+task.publicNumber}>{callToAction(item)}
        <svg aria-hidden="true" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M2 8h11m-5-5 5 5-5 5"/></svg>
      </a>
      {kind==='done' && <a href={shellLink('/brief/'+id+'?summary=1')} aria-label={'任务小结 '+task.publicNumber}>任务小结</a>}
    </div>
  </article>;
}

export function WorkdayBriefing({overview,projectId}:{overview:Overview;projectId:string}) {
  const [more,setMore] = useState(false);
  const now=useNow();
  const list=select(overview,projectId);
  const first=list[0];
  if (!first) return null;
  const limit = 2;
  const mine=list.filter(row=>row.kind==='mine').length;
  const heading=mine ? mine+' 项等你处理' : first.kind==='other' ? '等待处理' : first.kind==='work' ? '正在推进' : '最近完成';
  return <section className="work-briefing" aria-label="项目交接" data-kind={first.kind}>
    <div className="briefing-title">
      <h2 aria-live="polite">{heading}</h2>
      {list.length>limit && <button type="button" aria-expanded={more} onClick={()=>setMore(!more)}>
        {more?'收起':'查看其余 '+(list.length-limit)+' 项'}</button>}
    </div>
    {(more?list:list.slice(0,limit)).map(row=><Row item={row} key={row.task.id} now={now}/>)}
  </section>;
}
