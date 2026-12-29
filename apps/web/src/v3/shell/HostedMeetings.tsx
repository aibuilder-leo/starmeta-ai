import {useState,useEffect,useRef} from 'react';
import {WpsConnection, WpsHostedResult, type WpsConnectionRequest} from '@starmeta-ai/contracts/rd/browser';
import {rd} from '../http';
import {meetingLink} from './route';
import {WorkspaceIcon} from './WorkspaceIcon';

const alerts = {expired:'授权已过期，请重新连接。', identity:'请用企业账号绑定的 WPS 身份授权。',denied:'本次授权已取消。',unavailable:'暂时无法连接 WPS，请稍后重试。'};
const stamp = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
export function HostedMeetings({projectId}:{projectId:string}) {
  const [auth,setAuth]=useState<WpsConnection>();
  const [items,setItems]=useState<WpsHostedResult['meetings']>();
  const [error,setError]=useState(''), [busy,setBusy]=useState('');
  const [consent,setConsent]=useState(false);
  const [disconnect,setDisconnect]=useState(false);
  const controller=useRef<AbortController | undefined>(undefined);
  const connect=async(command:WpsConnectionRequest['command'],signal?:AbortSignal)=>{
    const response=WpsConnection.parse(await rd('/api/wps/connection',{method:'POST',body:{projectId,command},signal}));
    if(signal?.aborted) return;
    if(response.status==='pending') return;
    if (response.status in alerts) setError(alerts[response.status as keyof typeof alerts]);
    setAuth(response);
    setConsent(false);
    setDisconnect(false);
  };
  useEffect(()=>{
    const c=new AbortController(); controller.current=c;
    void connect({op:'status'},c.signal).catch(()=>{ /* A project without a bound WPS host has no meeting inbox. */ });
    return ()=>c.abort();
  },[projectId]);
  useEffect(()=>{
    if(auth?.status!=='challenge')return;
    const c=new AbortController();
    let running=false;
    const timer=setInterval(async()=>{
      if(running)return;
      if(Date.now()>=auth.expiresAt){setError(alerts.expired);setAuth({status:'expired'});return;}
      running=true;
      try{await connect({op:'poll',challenge:auth.challenge},c.signal);}
      catch{if(!c.signal.aborted)setError(alerts.unavailable);}
      finally{running=false;}
    },auth.interval*1000);
    return ()=>{clearInterval(timer);c.abort();};
  },[auth,projectId]);
  async function run(what:'start'|'disconnect'|'list'|'read',ticket?:string) {
    if(busy)return;
    const signal=controller.current?.signal;
    setBusy(ticket??what);setError('');
    try {
      if(what==='start'||what==='disconnect'){await connect({op:what},signal);return;}
      const response=WpsHostedResult.parse(await rd('/api/wps/hosted',{method:'POST',body:{projectId,ticket},signal}));
      if(signal?.aborted)return;
      if(response.noteId)location.hash=meetingLink(projectId,response.noteId);
      else if(response.message)setError(response.message);
      else setItems(response.meetings);
    }catch(e){if(!signal?.aborted)setError(e instanceof Error?e.message:alerts.unavailable);}
    finally{setBusy('');}
  }
  if(!auth)return null;
  const linked=auth.status==='connected';
  return <section className="notes-inbox" aria-label="我主持的 WPS 会议">
    <div className="notes-bar"><h3><WorkspaceIcon name="note" size={17}/>WPS 会议</h3>
      {linked && <span className="notes-active">已连接</span>}
      <button className="btn sm" disabled={!!busy} onClick={()=>void run('list')}>{busy==='list'?'正在查询…':items?'刷新列表':'查看近 24 小时'}</button>
      {auth.status!=='challenge' && <button className="btn sm" disabled={!!busy} onClick={()=>linked?setDisconnect(!disconnect):setConsent(!consent)}>{linked?'断开连接':'连接本人 WPS'}</button>}
    </div>
    {consent && <div className="notes-consent">授权星伴读取你的基础身份、纪要和录制转写。授权凭证由网关加密保存，最长一年，可随时断开。每场仍要你确认，原文仅本人可见。
      <div className="acts"><button disabled={!!busy} className="btn sm ink" onClick={()=>void run('start')}>获取授权码</button>
      <button className="btn sm" onClick={()=>setConsent(false)}>取消</button></div></div>}
    {disconnect && <div className="notes-consent">将删除此环境保存的个人授权，已有纪要保留。如需撤销应用本身的权限，请在 WPS 授权管理操作。
      <div className="acts"><button className="btn sm" disabled={!!busy} onClick={()=>void run('disconnect')}>确认断开</button></div></div>}
    {auth.status==='challenge' && <div className="notes-consent" role="status">请用本人账号在 WPS 核对授权码 <b>{auth.userCode}</b>，同意后此处自动更新。请勿转发。
      <div className="acts"><a className="btn sm ink" target="_blank" rel="noopener noreferrer" href={'https://openapi.wps.cn/view/oauth/device/verify?user_code='+encodeURIComponent(auth.userCode)}>去 WPS 授权</a>
        <button className="btn sm" disabled={!!busy} onClick={()=>void run('disconnect')}>取消授权</button></div></div>}
    <p className="tip">只列出你主持的会议。确认整理后才读取转写，交给模型生成个人纪要并按设置建立个人索引。</p>
    {items?.length===0 && <p className="tip">近 24 小时暂无可整理的主持会议。</p>}
    {items?.map(item=><div className="notes-hosted" key={item.ticket}><span>{item.title}<small>{stamp.format(item.endedAt*1000)} 结束</small></span>
      {item.saved?<a className="btn sm" href={meetingLink(projectId,item.saved)}>查看纪要</a>:
        <button className="btn sm ink" disabled={!!busy||(!linked&&!item.ready)} onClick={()=>void run('read',item.ticket)}>
          {busy===item.ticket?'整理中…':!linked&&!item.ready?'请先连接 WPS':'确认整理'}</button>}</div>)}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
