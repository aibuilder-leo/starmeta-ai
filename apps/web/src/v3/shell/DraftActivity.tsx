import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TaskCard } from '@starmeta-ai/contracts/rd/browser';
import { shellLink } from './route';

type Activity = {
  chatId:string; projectId:string; source?:string | undefined; since:number;
  state:'preparing'|'ready'|'paused'|'failed';
};

// The POST still belongs to this tab. Never store the request, private text or result in navigation.
export function useDraftActivity(owner:string, activeChat:string | undefined, removed:string | undefined, notify:(message:string)=>void) {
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
    dismiss(removed);
    setLinked(previous => new Map([...previous].filter(([,row]) => row.chatId !== removed)));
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
  return {items, linked, track, dismiss, homeScope, startAnother};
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
