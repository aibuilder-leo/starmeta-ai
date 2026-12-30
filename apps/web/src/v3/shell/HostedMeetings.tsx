import {useState,useEffect,useRef} from 'react';
import {WpsHostedResult,type WpsHostedRequest} from '@starmeta-ai/contracts/rd/browser';
import {rd, RdApiError} from '../http';
import {wpsMeetingResult} from '../meetings';
import {meetingLink} from './route';
import {WorkspaceIcon} from './WorkspaceIcon';
import {WpsConnector,type ConnectionState} from './WpsConnector';

const stamp=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
export function HostedMeetings({projectId}:{projectId:string}){
  const [connection,setConnection]=useState<ConnectionState>();
  const linked=connection==='connected', primaryOnly=connection==='primary_only';
  const [range,setRange]=useState<WpsHostedRequest['range']>('month');
  const [month,setMonth]=useState(()=>new Date(Date.now()+28800000).toISOString().slice(0,7));
  const [page,setPage]=useState<WpsHostedResult>();
  const [pages,setPages]=useState<(string|undefined)[]>([undefined]);
  const [error,setError]=useState(''),[busy,setBusy]=useState('');
  const controller=useRef<AbortController|undefined>(undefined);
  useEffect(()=>{const c=new AbortController();controller.current=c;return ()=>c.abort();},[projectId]);
  function reset(){setPages([undefined]);setPage(undefined);setError('');}
  async function run(next:(string|undefined)[],ticket?:string){
    if(busy)return;
    const signal=controller.current?.signal;
    setBusy(ticket??'list');setError('');
    try{
      const first = await rd('/api/wps/hosted', { method: 'POST', body: {
        projectId, range, ...(range === 'calendar' ? {month} : {}), cursor: next.at(-1), ticket
      }, respondAsync: !!ticket, signal });
      const response = WpsHostedResult.parse(await wpsMeetingResult(first, projectId, signal));
      if(signal?.aborted)return;
      if(response.noteId)location.hash=meetingLink(projectId,response.noteId);
      else if(response.message)setError(response.message);
      else {setPage(response);setPages(next);}
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof RdApiError && e.status < 500 ? e.message :
        ticket ? '还没收到整理结果。请先查看我的纪要，再决定是否重新整理。' : '没能读取会议列表，请重新查询。');
    }
    finally{setBusy('');}
  }
  return <section className="notes-inbox" aria-label="我主持的 WPS 会议">
    <div className="notes-bar"><h3><WorkspaceIcon name="note" size={17}/>我主持的 WPS 会议</h3>
      <WpsConnector compact onStatus={setConnection}/></div>
    <p className="tip">{primaryOnly?'这里能查你主持的会。如果转写需要你授权，请到线上工作台整理。':'你选中并确认后，模型才会读取这场会议的转写。整理结果只有你能看。'}</p>
    <div className="notes-bar"><select value={range} aria-label="查询范围" disabled={!!busy} onChange={e=>{reset();setRange(e.target.value as WpsHostedRequest['range']);}}>
      <option value="week">近 7 天</option><option value="month">近 30 天</option><option value="year">近一年</option><option value="calendar">指定月份</option>
    </select>
    {range==='calendar'&&<input aria-label="查询月份" type="month" value={month} disabled={!!busy} onChange={e=>{reset();setMonth(e.target.value);}}/>}
    <button className="btn sm ink" disabled={!!busy} onClick={()=>void run([undefined])}>{busy==='list'?'查询中…':page?'重新查询':'查询会议'}</button></div>
    {page?.meetings.length===0&&<p className="tip">本页暂无主持的会议。{page.next?'可继续查看更早的会议。':''}</p>}
    {page?.meetings.map(item=><div className="notes-hosted" key={item.ticket}><span>{item.title}<small>{stamp.format(item.endedAt*1000)} 结束</small></span>
      {item.saved?<a className="btn sm" href={meetingLink(projectId,item.saved)}>查看纪要</a>:
        <button className="btn sm ink" disabled={!!busy||(!linked&&!item.ready)} onClick={()=>void run(pages,item.ticket)}>
          {busy===item.ticket?'整理中…':!linked&&!item.ready?(primaryOnly?'需在线上整理':'请先连接 WPS'):'确认整理'}</button>}</div>)}
    {page&&<div className="notes-hosted"><span><small>{page.period} · 第 {pages.length} 页</small></span>
      {pages.length>1&&<button className="btn sm" disabled={!!busy} onClick={()=>void run(pages.slice(0,-1))}>上一页</button>}
      {page.next&&<button className="btn sm" disabled={!!busy} onClick={()=>void run([...pages,page.next])}>下一页</button>}
    </div>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
