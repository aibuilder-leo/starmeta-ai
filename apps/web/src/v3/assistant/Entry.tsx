import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { PersonalUnread, PersonalWatchSummary } from '@starmeta-ai/contracts/rd/browser';
import { rd, post, RdApiError } from '../http';
import { Dialog } from '../ui';
import type { DiscoveryDraft } from './Intake';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import type { Overview, V3Session } from '../types';
import { assistantApi, assistantLink, type AssistantRoute } from './route';
import './entry.css';

const Page = lazy(() => import('./AssistantPage'));
type Availability = 'loading' | 'off' | 'error' | number;
const Entry = createContext<{ count: Availability; refresh: () => void }>({ count: 'off', refresh: () => {} });

// Workspace navigation needs only a number. Never cache private material in the project overview.
export function AssistantScope({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [count, setCount] = useState<Availability>('loading');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  useEffect(() => {
    if (!enabled) { setCount('loading'); return; }
    const controller = new AbortController();
    let pending = false;
    async function read() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { unread } = PersonalUnread.parse(await rd(assistantApi + '/unread', { signal: controller.signal }));
        if (!controller.signal.aborted) setCount(unread);
      } catch (e) {
        if (!controller.signal.aborted) setCount(e instanceof RdApiError && [401, 403, 404].includes(e.status) ? 'off' : 'error');
      } finally { pending = false; }
    }
    void read();
    const timer = setInterval(read, 30_000);
    document.addEventListener('visibilitychange', read);
    return () => {
      controller.abort(); clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [enabled, revision]);
  return <Entry.Provider value={{ count: enabled ? count : 'off', refresh }}>{children}</Entry.Provider>;
}

export function AssistantNav({ active, shell, go }: { active: boolean; shell?: boolean; go?: (path: string) => void }) {
  const { count } = useContext(Entry);
  if (count === 'off' || count === 'loading') return null;
  const content = <><WorkspaceIcon name="tools" size={shell ? 17 : 16}/>我的助理
    {typeof count === 'number' && count > 0 && <span className="pa-count" role="status" aria-label={count + ' 条新提醒'}>{count > 99 ? '99+' : count}</span>}</>;
  const props = { 'data-testid': 'nav-assistant', 'aria-current': active ? 'page' as const : undefined };
  return shell
    ? <button type="button" {...props} className="work-story" onClick={() => go?.('/assistant')}>{content}</button>
    : <a {...props} href={assistantLink()} className={'v3-nav-item' + (active ? ' v3-nav-active' : '')}>{content}</a>;
}

export function WatchTask({ task, className }: { task: V3Session['task']; className: string }) {
  const { count } = useContext(Entry);
  if (count === 'off' || count === 'loading' || !task.projectId) return null;
  return <TaskWatch key={task.id} projectId={task.projectId} taskId={task.id} className={className}/>;
}

const shortTime = (value:string) => new Date(value).toLocaleString('zh-CN',{
  month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
});

function TaskWatch({projectId,taskId,className}:{projectId:string; taskId:string; className:string}) {
  const {refresh}=useContext(Entry);
  const [watch,setWatch]=useState<PersonalWatchSummary|null>(null);
  const [confirm,setConfirm]=useState<PersonalWatchSummary>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  useEffect(()=>{
    if (busy) return;
    const controller=new AbortController();
    let pending=false;
    async function read() {
      if (document.hidden || pending) return;
      pending=true;
      try {
        const url=assistantApi+'/watch?'+new URLSearchParams({projectId,taskId});
        const data=await rd<{watch:unknown}>(url,{signal:controller.signal});
        if (!controller.signal.aborted) setWatch(PersonalWatchSummary.nullable().parse(data.watch));
      } catch {
        if (!controller.signal.aborted) setWatch(null);
      } finally {pending=false;}
    }
    void read();
    const timer=setInterval(read,30_000);
    document.addEventListener('visibilitychange',read);
    return ()=>{controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange',read);};
  },[projectId,taskId,busy]);
  const stop=async ()=>{
    if (!confirm||busy) return;
    setBusy(true); setError('');
    try {
      await post(assistantApi+'/'+encodeURIComponent(confirm.id)+'?ack=1',{action:'stop',expectedVersion:confirm.version});
      setWatch(null); setConfirm(undefined); refresh();
    } catch { setError('未能停止。请返回核对当前跟进状态后重试。'); }
    finally { setBusy(false); }
  };
  const query=new URLSearchParams({project:projectId,task:taskId});
  return <>
    <a className={className} data-testid="watch-task" href={watch?assistantLink(watch.id):assistantLink('new')+'?'+query}
      title={watch?'仅自己可见。下次核对 '+shortTime(watch.nextCheckAt):undefined}>
      <WorkspaceIcon name="tools" size={16}/>{watch?'跟进至 '+shortTime(watch.dueAt):'帮我盯住'}</a>
    {watch && <button type="button" className={className} onClick={()=>{setConfirm(watch);setError('');}}>停止跟进</button>}
    {confirm && <Dialog open title="停止跟进" onClose={()=>{if (!busy) setConfirm(undefined);}}>
      <p>将停止原定至 {shortTime(confirm.dueAt)} 的核对和提醒。个人记录会保留，项目任务继续执行。</p>
      {error && <p role="alert">{error}</p>}
      <div className="pa-stop-actions"><button type="button" className="btn" disabled={busy} onClick={()=>setConfirm(undefined)}>返回</button>
        <button type="button" className="btn ink" disabled={busy || !!error} onClick={()=>void stop()}>确认停止</button></div>
    </Dialog>}
  </>;
}

export function PersonalMeetingLink() {
  const { count } = useContext(Entry);
  if (typeof count !== 'number') return null;
  return <p className="tip">只想自己核对？<a className="btn sm" target="_blank" rel="noopener" href={assistantLink('new')}>打开我的助理</a>
    在新页面粘贴摘录，当前内容不会自动带入。</p>;
}

export function AssistantSurface({ overview, route, draft }: { overview: Overview | null; route: AssistantRoute; draft?: DiscoveryDraft }) {
  const { count, refresh } = useContext(Entry);
  const waiting = <p role="status" className="pa-fallback">正在打开我的助理…</p>;
  if (overview?.preview) return <p className="pa-fallback">只读预览不提供个人助理。</p>;
  if (!overview || count === 'loading') return waiting;
  if (count === 'off') return <p className="pa-fallback">当前账号暂时无法使用个人助理。</p>;
  return <Suspense fallback={waiting}><Page overview={overview} route={route} draft={draft} refreshCount={refresh}/></Suspense>;
}
