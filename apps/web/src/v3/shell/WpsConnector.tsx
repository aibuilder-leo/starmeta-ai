import {useEffect,useRef,useState} from 'react';
import {WpsConnection,type WpsConnectionRequest} from '@starmeta-ai/contracts/rd/browser';
import {rd} from '../http';
import {adminLink} from './route';

const messages={
  identity:'账号不匹配，请使用与工作台绑定的企业 WPS 账号。',
  denied:'授权已取消。',expired:'授权页已过期，请重新连接。',unavailable:'暂时无法连接 WPS，请稍后重试。',
  scope:'当前应用缺少所选的只读权限，请联系管理员在 WPS 开放平台开通。'
};
type Command=WpsConnectionRequest['command'];
const verify=(code:string)=>'https://openapi.wps.cn/view/oauth/device/verify?user_code='+encodeURIComponent(code);
export type ConnectionState = 'connected' | 'disconnected' | 'primary_only';
export function WpsConnector({compact=false,onStatus}:{compact?:boolean;onStatus?:(value:ConnectionState)=>void}){
  const [state,setState]=useState<ConnectionState>();
  const linked=state===undefined?undefined:state==='connected';
  const [includeDocs,setIncludeDocs]=useState(true);
  const [waiting,setWaiting]=useState<Extract<WpsConnection,{status:'challenge'}>>();
  const [busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false),[error,setError]=useState('');
  const life=useRef<AbortController|undefined>(undefined);
  async function connect(command:Command,signal:AbortSignal,popup?:Window|null){
    try{
      const result=WpsConnection.parse(await rd('/api/wps/connection',{method:'POST',body:{command},signal}));
      if(signal.aborted){popup?.close();return;}
      if(result.status==='challenge'){
        setWaiting(result);
        if(popup&&!popup.closed)popup.location.replace(verify(result.userCode));
        return;
      }
      popup?.close();
      if(result.status==='pending')return;
      setWaiting(undefined);
      if(result.status==='connected'||result.status==='disconnected'||result.status==='primary_only'){
        setState(result.status);
        setConfirm(false);setError('');onStatus?.(result.status);
      }else setError(messages[result.status]);
    }catch{
      popup?.close();
      if(!signal.aborted)setError(messages.unavailable);
    }
  }
  useEffect(()=>{
    const controller=new AbortController();life.current=controller;
    const status=()=>void connect({op:'status'},controller.signal);
    status();
    return ()=>controller.abort();
  },[]);
  useEffect(()=>{
    if(!waiting)return;
    const c=new AbortController();
    let running=false;
    const id=setInterval(async()=>{
      if(running)return;
      if(Date.now()>=waiting.expiresAt){setWaiting(undefined);setError(messages.expired);return;}
      running=true;
      try{await connect({op:'poll',challenge:waiting.challenge},c.signal);}finally{running=false;}
    },waiting.interval*1000+200);
    return ()=>{clearInterval(id);c.abort();};
  },[waiting]);
  async function run(command:Command){
    if(busy||!life.current)return;
    setBusy(true);setError('');
    const popup=command.op==='start'?window.open('about:blank','_blank'):null;
    if(popup)popup.opener=null;
    try{await connect(command,life.current.signal,popup);}finally{setBusy(false);}
  }
  if(state==='primary_only')return compact?null:<section className="admin-card notes-connector" aria-label="WPS 个人连接器">
    <h3>WPS 365</h3>
    <p className="tip">个人授权仅在线上开放。请到线上工作台的「设置 → 我的连接器」连接 WPS，即可查询会议和读取智能文档。</p>
  </section>;
  const actions=<>
    {linked&&<span className="notes-active">已连接</span>}
    {state!==undefined&&!waiting&&(linked?(compact?<a className="btn sm" href={adminLink('settings','connectors')}>管理连接</a>:
      <><button type="button" className="btn sm" disabled={busy||confirm} onClick={()=>void run({op:'start',documents:includeDocs})}>重新授权 ↗</button>
      <button type="button" className="btn sm" onClick={()=>setConfirm(!confirm)} disabled={busy}>断开连接</button></>):
      <button type="button" className="btn sm" disabled={busy||linked===undefined} onClick={()=>void run({op:'start',documents:!compact&&includeDocs})}>{busy?'正在打开…':'连接 WPS ↗'}</button>)}
    {waiting&&<span role="status">请在 WPS 核对 {waiting.userCode} · <a target="_blank" rel="noopener noreferrer" href={verify(waiting.userCode)}>重新打开授权页 ↗</a>
      <button type="button" className="btn sm" onClick={()=>setWaiting(undefined)}>取消</button></span>}
    {error&&<small role="alert">{error}</small>}
  </>;
  if(compact)return actions;
  return <section className="admin-card notes-connector" aria-label="WPS 个人连接器">
    <div className="notes-bar"><h3>WPS 365</h3>{actions}</div>
    <p className="tip">连接后，在私聊中直接请星伴查询 WPS 账号、会议或读取已授权的智能文档。星伴会以你的身份只读调用 WPS 365 CLI，将查询结果交给模型处理。授权不会共享给项目成员。</p>
    {linked===false&&!waiting&&<label className="tip"><input type="checkbox" checked={includeDocs} disabled={busy}
      onChange={e=>setIncludeDocs(e.target.checked)}/> 同时授权读取我有权查看的智能文档</label>}
    {confirm&&<div className="notes-consent">断开本环境的 WPS 个人授权，保留已有纪要。完整撤销请前往 WPS 授权管理。
      <div className="notes-bar"><button className="btn sm" disabled={busy} onClick={()=>void run({op:'disconnect'})}>确认断开</button>
      <button className="btn sm" onClick={()=>setConfirm(false)}>取消</button></div></div>}
  </section>;
}
