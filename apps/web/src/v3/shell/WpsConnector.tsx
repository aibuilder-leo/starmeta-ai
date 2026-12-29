import {useEffect,useRef,useState} from 'react';
import {WpsConnection,type WpsConnectionRequest,type WpsReadRequest,type WpsReadResult} from '@starmeta-ai/contracts/rd/browser';
import {rd} from '../http';
import {adminLink} from './route';

const messages={
  identity:'账号不匹配，请使用与工作台绑定的企业 WPS 账号。',
  denied:'授权已取消。',expired:'授权页已过期，请重新连接。',unavailable:'暂时无法连接 WPS，请稍后重试。',
  scope:'当前应用缺少所选的只读权限，请联系管理员在 WPS 开放平台开通。'
};
type Command=WpsConnectionRequest['command'];
const verify=(code:string)=>'https://openapi.wps.cn/view/oauth/device/verify?user_code='+encodeURIComponent(code);
export function WpsConnector({compact=false,onStatus}:{compact?:boolean;onStatus?:(value:boolean)=>void}){
  const [linked,setLinked]=useState<boolean>(),[docs,setDocs]=useState(false);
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
      if(result.status==='connected'||result.status==='disconnected'){
        setLinked(result.status==='connected');setDocs(result.status==='connected'&&!!result.documents);
        setConfirm(false);setError('');onStatus?.(result.status==='connected');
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
  const actions=<>
    {linked&&<span className="notes-active">已连接</span>}
    {!waiting&&(linked?(compact?<a className="btn sm" href={adminLink('settings','connectors')}>管理连接</a>:
      <button type="button" className="btn sm" onClick={()=>setConfirm(!confirm)} disabled={busy}>断开连接</button>):
      <button type="button" className="btn sm" disabled={busy||linked===undefined} onClick={()=>void run({op:'start',documents:!compact&&includeDocs})}>{busy?'正在打开…':'连接 WPS ↗'}</button>)}
    {waiting&&<span role="status">请在 WPS 核对 {waiting.userCode} · <a target="_blank" rel="noopener noreferrer" href={verify(waiting.userCode)}>重新打开授权页 ↗</a>
      <button type="button" className="btn sm" onClick={()=>setWaiting(undefined)}>取消</button></span>}
    {error&&<small role="alert">{error}</small>}
  </>;
  if(compact)return actions;
  return <section className="admin-card notes-connector" aria-label="WPS 个人连接器">
    <div className="notes-bar"><h3>WPS 365</h3>{actions}</div>
    <p className="tip">使用当前企业账号连接。本人身份、纪要和录制转写只读，凭据由网关加密保存，最长一年。不会共享给项目成员。</p>
    {linked===false&&!waiting&&<label className="tip"><input type="checkbox" checked={includeDocs} disabled={busy}
      onChange={e=>setIncludeDocs(e.target.checked)}/> 同时授权读取我有权查看的智能文档</label>}
    {confirm&&<div className="notes-consent">断开本环境的 WPS 个人授权，保留已有纪要。完整撤销请前往 WPS 授权管理。
      <div className="notes-bar"><button className="btn sm" disabled={busy} onClick={()=>void run({op:'disconnect'})}>确认断开</button>
      <button className="btn sm" onClick={()=>setConfirm(false)}>取消</button></div></div>}
    {linked&&!waiting&&<Reader docs={docs} enable={()=>void run({op:'start',documents:true})} busy={busy}/>}
  </section>;
}

function Reader({docs,enable,busy}:{docs:boolean;enable:()=>void;busy:boolean}){
  const [file,setFile]=useState('');
  const [groups,setGroups]=useState<WpsReadResult['groups']>();
  const [reading,setReading]=useState(false),[result,setResult]=useState<WpsReadResult>();
  async function read(body:WpsReadRequest){
    if(reading)return;
    setReading(true);setResult(undefined);
    try{
      const next=await rd<WpsReadResult>('/api/wps/read',{method:'POST',body});
      if(next.groups)setGroups(next.groups);
      setResult(next);
    }catch{setResult({message:'无法读取，请检查当前账号权限。'});}
    finally{setReading(false);}
  }
  return <>
    <div className="notes-hosted"><span>智能文档<small>仅在此预览本人有权读取的文档，不发送给模型。</small></span>
      {!docs&&<button className="btn sm" disabled={busy} onClick={enable}>授权读取智能文档 ↗</button>}</div>
    {docs&&<div className="notes-bar">
      <input aria-label="智能文档 ID" placeholder="智能文档 ID" value={file} onChange={e=>setFile(e.target.value)}/>
      <button className="btn sm" disabled={reading||!file.trim()} onClick={()=>void read({kind:'document',fileId:file.trim()})}>预览文本</button>
    </div>}
    <div className="notes-hosted"><span>群消息<small>使用应用只读权限，仅限已接入且你在群内的会话。选择后读取近一天最多 50 条文字。</small></span>
      <button className="btn sm" disabled={reading} onClick={()=>void read({kind:'groups'})}>选择群聊</button></div>
    {groups?.length===0&&<p className="tip">暂无已核验的群聊。</p>}
    {groups?.map(g=><button className="btn sm" key={g.key} disabled={reading} onClick={()=>void read({kind:'messages',group:g.key})}>{g.name}</button>)}
    {reading&&<p role="status">正在读取…</p>}
    {result?.message&&<p role="status">{result.message}</p>}
    {result?.text&&<div><button className="btn sm" onClick={()=>setResult(undefined)}>关闭预览</button>
      <p className="notes-excerpt">{result.text}</p></div>}
  </>;
}
