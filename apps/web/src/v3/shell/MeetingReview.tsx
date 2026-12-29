import {useEffect,useState} from 'react';
import {MeetingReview,type MeetingDetails,type MeetingMember,type MeetingNote,type MeetingDecision,
  type MeetingReceipt,type MeetingAction,type SharedMinute} from '@starmeta-ai/contracts/rd/browser';
import {rd,post} from '../http';
import {meetingLink} from './route';
import {assistantLink} from '../assistant/route';

const date=(at:string)=>new Date(at).toLocaleString('zh-CN',{month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const reasons={active:'有效',conflict:'待核对',superseded:'已变更',void:'已作废'};
const phases={open:'未完成',doing:'跟进中',done:'已完成',dropped:'已取消'};
const problem=(e:unknown)=>e instanceof Error?e.message:'操作失败，请重试';

export function Receipt({item}:{item:MeetingReceipt}){
  const merge={merged:'已合入',closed:'已关闭',open:'待合入',unknown:'合入待核实'}[item.merge];
  const test={passed:'测试通过',failed:'测试失败',unknown:'测试待核实'}[item.tests];
  return <details className="notes-proof"><summary>交付 v{item.version} · {test} · {merge} · {item.releases.length?'查看部署记录':'暂无部署回执'}</summary>
    <p>提交 {item.sha.slice(0,12)} {item.number?' · PR/MR #'+item.number:''} · 证据 {item.evidenceId}</p>
    {item.releases.map(r=><p key={r.environment+r.reference}>{r.environment} · {r.state} · {date(r.at)} · 回执 {r.reference}</p>)}
  </details>;
}

export function WatchMinute({action, projectId,noteId}:{action:MeetingAction;projectId:string;noteId:string}){
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [until,setUntil]=useState(()=>{
    const value=action.tracking?.deadline??(action.due?action.due+'T18:00:00':'');
    const d=new Date(Date.parse(value)>Date.now()?Date.parse(value):Date.now()+86400000);
    return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  });
  async function start(){
    if(!until||busy)return;
    setBusy(true);setError('');
    try{
      const result=await post<{id:string}>('/api/meetings/watch',{projectId,noteId,version:action.version,
        actionId:action.id,dueAt:new Date(until).toISOString()},true);
      location.hash=assistantLink(result.id);
    }catch(e){setError(problem(e));}finally{setBusy(false);}
  }
  if(!['open','doing'].includes(action.state))return null;
  return <div className="notes-watch">{!open?<button className="btn sm" onClick={()=>setOpen(true)}>帮我盯住</button>:<>
    <div className="tip">只将这一条交给个人助理，定期核对进展和交付回执，自动加入会前回顾。不会派活或对外发送。</div>
    <div className="acts"><label>跟进至 <input type="datetime-local" value={until} onChange={e=>setUntil(e.target.value)}/></label>
      <button className="btn sm ink" disabled={!until||busy} onClick={()=>void start()}>{busy?'正在核对…':'确认持续跟进'}</button>
      <button className="btn sm" disabled={busy} onClick={()=>setOpen(false)}>取消</button></div>
    {error&&<p role="alert">{error}</p>}</>}</div>;
}

export function SharedNotes({items}:{items:SharedMinute[]}){
  if(!items.length)return null;
  return <details className="notes-inbox"><summary>分享给我的摘录 · {items.length}</summary>
    {items.map(s=><article key={s.id}><small>{date(s.at)} · 第 {s.version} 版</small><p className="notes-excerpt">{s.excerpt}</p></article>)}
  </details>;
}

const tabs=['会前回顾','修订','分享','版本'] as const;
type Mode=typeof tabs[number];
export function ReviewTools({note,members,edit,reload}:{note:MeetingNote;members:MeetingMember[];edit:boolean;reload:()=>void}){
  const [data,setData]=useState<MeetingDetails>();
  const [draft,setDraft]=useState<MeetingReview>();
  const [person,setPerson]=useState('');
  const [excerpt,setExcerpt]=useState('');
  const [mode,setMode]=useState<Mode>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[result,setResult]=useState('');
  const key={noteId:note.id,projectId:note.projectId};
  useEffect(()=>{
    if(!mode)return;
    const stop=new AbortController();
    setError('');setResult('');setData(undefined);setPerson('');
    void rd<MeetingDetails>('/api/meetings/review?'+new URLSearchParams(key),{signal:stop.signal}).then(next=>{
      if(!stop.signal.aborted){setData(next);setDraft(next.review);setExcerpt(next.preview);}
    }).catch(e=>{if(!stop.signal.aborted)setError(problem(e));});
    return ()=>stop.abort();
  },[note.id,mode]);
  async function change(payload:Record<string,unknown>,message:string){
    if(!data||busy)return;
    setBusy(true);setError('');setResult('');
    try{
      const next=await post<MeetingDetails>('/api/meetings/review',{...key,version:data.version,...payload});
      setData(next);setDraft(next.review);setExcerpt(next.preview);setPerson('');setResult(message);reload();
    }catch(e){setError(problem(e));}finally{setBusy(false);}
  }
  function update(i:number,patch:Partial<MeetingDecision>){
    if(draft)setDraft({...draft,decisions:draft.decisions.map((d,n)=>i===n?{...d,...patch}:d)});
  }
  return <div className="notes-review-tools">
    <div className="notes-bar">{tabs.map(tab=>(edit||tab==='会前回顾'||tab==='版本')&&
      <button key={tab} className="btn sm" aria-pressed={mode===tab} disabled={busy} onClick={()=>setMode(tab===mode?undefined:tab)}>{tab}</button>)}</div>
    {mode&&<section className="notes-editor" aria-label={mode}>
      {!data&&!error&&<p role="status">正在加载…</p>}
      {data&&draft&&<>
      {mode==='会前回顾'&&<>
        <h3>{data.review.topic||'本次会议'} · {data.recap.length} 场</h3>
        <p className="tip">按本人纪要中的相同议题归集，最多展示 20 场。可在「修订」中调整议题。</p>
        {data.conflicts.map(text=><p className="notes-caution" key={text}>需核对 · {text}</p>)}
        {data.recap.map(row=><article key={row.id}>
          <b>{date(row.createdAt)} · {row.id===note.id?row.title:<a href={meetingLink(note.projectId,row.id)}>{row.title}</a>}</b>
          {row.decisions.map((d,i)=><p key={i}>{reasons[d.state]} · {d.text}{d.reason&&'（'+d.reason+'）'}</p>)}
          {row.actions.map((action,i)=><div key={i}><p>{[phases[action.state as keyof typeof phases],action.owner,action.due,action.text].filter(Boolean).join(' · ')}</p>
            {action.receipt&&<Receipt item={action.receipt}/>}</div>)}
        </article>)}
      </>}
      {mode==='修订'&&<>
        <label>标题<input maxLength={100} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
        <label>议题<input list="notes-topics" maxLength={100} value={draft.topic} placeholder="输入或选择一个议题" onChange={e=>setDraft({...draft,topic:e.target.value})}/></label>
        <datalist id="notes-topics">{data.topics.map(t=><option key={t}>{t}</option>)}</datalist>
        <label>讨论要点 · 每行一条<textarea rows={4} value={draft.discussion.join('\n')} onChange={e=>setDraft({...draft,discussion:e.target.value.split('\n')})}/></label>
        <h3>决定</h3>
        {draft.decisions.map((d,i)=><div className="notes-decision" key={i}>
          <select aria-label={'决定状态 '+(i+1)} value={d.state} onChange={e=>update(i,{state:e.target.value as MeetingDecision['state']})}>
            {Object.entries(reasons).map(([v,name])=><option key={v} value={v}>{name}</option>)}</select>
          <input aria-label={'决定内容 '+(i+1)} maxLength={500} value={d.text} onChange={e=>update(i,{text:e.target.value})}/>
          {d.state!=='active'&&<input aria-label="变更说明" value={d.reason??''} placeholder="填写变更依据或冲突原因" maxLength={500} onChange={e=>update(i,{reason:e.target.value})}/>}
        </div>)}
        <button className="btn sm" disabled={draft.decisions.length>=16} onClick={()=>setDraft({...draft,decisions:[...draft.decisions,{text:'',state:'active'}]})}>＋ 新增决定</button>
        <p className="tip">保存后自动撤回旧摘录、更新个人索引。原文和行动项不变，已变更、作废或存疑的决定保留在回顾中。</p>
        <button className="btn sm ink" disabled={busy} onClick={()=>{
          const edited=MeetingReview.safeParse({...draft,discussion:draft.discussion.filter(t=>t.trim()),decisions:draft.decisions.map(d=>d.state==='active'?{text:d.text,state:d.state}:d)});
          if(!edited.success){setError('请填写标题、决定和变更说明。要点最多 16 条，每条不超过 500 字。');return;}
          void change({op:'revise',...edited.data},'已保存新版本');
        }}>保存修订</button>
        {data.indexingAvailable&&<button className="btn sm" disabled={busy} onClick={()=>void change({op:'index',enabled:!data.indexed},data.indexed?'已移除个人索引':'已更新个人索引')}>{data.indexed?'移出个人索引':'加入个人索引'}</button>}
      </>}
      {mode==='分享'&&<>
        <label>摘录预览<textarea rows={7} value={excerpt} maxLength={8000} onChange={e=>setExcerpt(e.target.value)}/></label>
        <p className="tip">已尝试隐藏联系方式、链接和凭据，请核对姓名和敏感信息。只分享框中内容，接收人在「分享给我的摘录」中查看。撤回不能收回已复制的文字。</p>
        <div className="notes-bar"><select aria-label="接收人" value={person} onChange={e=>setPerson(e.target.value)}>
          <option value="">选择项目成员</option>{members.map(p=><option key={p.userId} value={p.userId}>{p.displayName}</option>)}</select>
          <button className="btn sm ink" disabled={!person||!excerpt.trim()||busy} onClick={()=>void change({op:'share',userId:person,excerpt},'已分享本人核对的摘录')}>确认分享</button></div>
        {data.shared.map(userId=><div className="notes-hosted" key={userId}><span>{members.find(m=>m.userId===userId)?.displayName??'项目成员'}</span>
          <button className="btn sm" disabled={busy} onClick={()=>void change({op:'revoke',userId},'已撤回摘录')}>撤回</button></div>)}
      </>}
      {mode==='版本'&&data.history.map(v=><details key={v.version}>
        <summary>第 {v.version} 版 · {date(v.at)} · {v.review.title}</summary>
        <p>议题 · {v.review.topic}</p>
        {v.review.decisions.map((d,i)=><p key={i}>{reasons[d.state]} · {d.text} {d.reason}</p>)}
        {v.review.discussion.map((d,i)=><p key={i}>{d}</p>)}
        {edit&&v.version!==data.version&&<button disabled={busy} className="btn sm" onClick={()=>void change({op:'restore',revision:v.version},'已另存为新版本并撤回旧摘录')}>恢复此版并撤回分享</button>}
      </details>)}
      </>}
      {error&&<p role="alert">{error}</p>}{result&&<p role="status">{result}</p>}
    </section>}
  </div>;
}
