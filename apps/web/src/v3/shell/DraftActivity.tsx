import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ChatSummary, TaskCard } from '@starmeta-ai/contracts/rd/browser';
import { shellLink } from './route';

type Activity = {
  chatId:string; projectId:string; source?:string | undefined; since:number;
  state:'preparing'|'ready'|'paused'|'failed';
};

type Composer = {
  text?:string;
  mode?:'chat'|'analysis'|'task'|undefined;
  team?:{enabled:boolean;diffOnly:boolean}|undefined;
  project?:string;
};

// Keep private input in the current tab. Only the open composer subscribes to keystrokes.
function composerMemory() {
  const values=new Map<string,Composer>();
  const listeners=new Set<()=>void>();
  const change=(key:string,next?:Composer)=>{
    if (next && (next.text || next.mode || next.team || next.project)) values.set(key,next);
    else if (!values.delete(key)) return;
    listeners.forEach(notify=>notify());
  };
  return {
    read:(key:string)=>values.get(key), change,
    subscribe:(notify:()=>void)=>{listeners.add(notify);return ()=>{listeners.delete(notify);};},
    forget:(key:string)=>change(key),
    pruneEmployees:(allowed:Set<string>)=>{
      for (const key of values.keys()) if (key.startsWith('dm:') && !allowed.has(key.slice(3))) change(key);
    },
  };
}

export function useComposer(scope:string) {
  const {memory}=useDrafts();
  const value=useSyncExternalStore(memory.subscribe,()=>memory.read(scope));
  const patch=(next:Partial<Composer>)=>memory.change(scope,{...memory.read(scope),...next});
  return {memory,value,patch};
}

// The POST still belongs to this tab. Never store the request, private text or result in navigation.
export function useDraftActivity(owner:string, activeChat:string | undefined, removed:Pick<ChatSummary,'id'|'employeeId'> | undefined, notify:(message:string)=>void) {
  const memory=useMemo(()=>composerMemory(),[owner]);
  useLayoutEffect(()=>{
    if (!removed) return;
    memory.forget('chat:'+removed.id);
    if (removed.employeeId) memory.forget('dm:'+removed.employeeId);
  },[memory,removed]);
  const [items, setItems] = useState<Activity[]>([]);
  // Keep only IDs for completed discovery drafts so returning to a report opens the original card.
  const [linked, setLinked] = useState<Map<string, Pick<Activity,'chatId'|'projectId'>>>(() => new Map());
  // A second blank conversation in the same project needs its own draft and mode.
  const [latest, setLatest] = useState(() => new Map<string,string>());
  const homeScope = (projectId = '') => 'new:' + JSON.stringify([projectId, latest.get(projectId)]);
  const startAnother = (projectId?:string) => {
    if (!projectId) return;
    const pending = items.find(row => row.state === 'preparing' && row.source === homeScope(projectId));
    if (pending) setLatest(previous => new Map(previous).set(projectId, pending.chatId));
  };
  const current = useRef(owner);
  useLayoutEffect(() => {
    current.current = owner;
    setItems([]);
    setLinked(new Map());
    setLatest(new Map());
    return () => { current.current = ''; };
  },[owner]);
  const dismiss = (chatId:string) => setItems(list => list.filter(row => row.chatId !== chatId));
  useEffect(() => {
    if (!removed) return;
    dismiss(removed.id);
    setLinked(previous => new Map([...previous].filter(([,row]) => row.chatId !== removed.id)));
  },[removed]);
  useEffect(() => {
    if (activeChat && items.some(row => row.chatId === activeChat && row.state !== 'preparing')) dismiss(activeChat);
  },[items,activeChat]);

  const track = async (chatId:string, projectId:string, request:()=>Promise<TaskCard>, foreground:()=>boolean, source?:string) => {
    if (current.current !== owner) throw new Error('账号或项目范围已更新，请重新选择项目。');
    const entry:Activity = {chatId,projectId,source,since:Date.now(),state:'preparing'};
    setItems(list => [entry,...list.filter(row => row.chatId !== chatId)]);
    const finish = (state:Activity['state']) => {
      if (current.current !== owner) return;
      if (source?.startsWith('discovery:') && (state === 'ready' || state === 'paused')) {
        setLinked(previous => new Map(previous).set(source, {chatId,projectId}));
      }
      if (foreground()) { dismiss(chatId); return; }
      setItems(list => list.map(row => row === entry ? {...row,state} : row));
      notify(state === 'failed' ? '未能整理任务卡，尚未派活' : '任务卡有新进展，可在导航中查看');
    };
    try {
      const result = await request();
      finish(result.state === 'paused' ? 'paused' : 'ready');
      return result;
    } catch (error) {
      finish('failed');
      throw error;
    }
  };
  return {items, linked, track, dismiss, homeScope, startAnother, memory};
}

export const DraftActivity = createContext<ReturnType<typeof useDraftActivity> | null>(null);
export function useDrafts() {
  const activity = useContext(DraftActivity);
  if (!activity) throw new Error('任务卡需要工作台上下文');
  return activity;
}

export function DraftProgress({since,leave}:{since:number; leave?: (()=>void) | undefined}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const update = () => setElapsed(Math.floor((Date.now()-since)/1000));
    update();
    const timer = window.setInterval(update,1000);
    return () => window.clearInterval(timer);
  },[since]);
  return <div className="draft-progress">
    <span role="status">正在整理验收条件和分工，尚未派活…</span>
    {elapsed >= 3 && <span> 已等待 {elapsed} 秒。可切换对话，完成后在导航中查看。</span>}
    {leave && <button type="button" className="btn sm" onClick={leave}>先做别的</button>}
  </div>;
}

export function DraftShelf({projects}:{projects:{id:string;name:string}[]}) {
  const {items,dismiss} = useDrafts();
  if (!items.length) return null;
  return <section className="draft-shelf" aria-label="任务卡进度">{items.map(row => {
    const name=projects.find(p=>p.id===row.projectId)?.name;
    if (!name) return null;
    return <div key={row.chatId}>
      {row.state==='preparing' ? <span>整理任务卡 · {name}</span> : <>
        {row.state==='failed' && !row.source ? <span>整理失败，尚未派活 · {name}</span> :
          <a href={shellLink('/chat/'+encodeURIComponent(row.chatId))}>
            {row.state==='paused'?'查看暂停原因':row.state==='failed'?'整理失败，查看对话':'查看任务卡'} · {name}
          </a>}
        <button type="button" className="icon" aria-label={'关闭任务卡提示 '+name} onClick={()=>dismiss(row.chatId)}>×</button>
      </>}
    </div>;
  })}</section>;
}
