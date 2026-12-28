import { useCallback, useEffect, useRef, useState } from 'react';
import { hasPersonalMaterial, type PersonalCommand, type PersonalItem } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../../rd-transport';
import { post, rd, RdApiError } from '../http';
import type { Overview } from '../types';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { assistantApi, assistantLink, type AssistantRoute } from './route';
import { Intake, type NewItem, type DiscoveryDraft, type FollowupMemory } from './Intake';
import { Detail, statusLabel, stamp, finished, type Command } from './Detail';
import './assistant.css';

function errorText(reason: unknown) {
  if (reason instanceof RdApiError) {
    if (reason.code === 'version_conflict') return '记录已更新，请核对最新内容后重试。';
    if (reason.status === 403 || reason.status === 404) return '记录或关联的工作项已不可访问，请核对当前权限。';
    return reason.message;
  }
  return '暂时无法连接助理，请稍后重试。';
}

export default function AssistantPage({ overview, route, refreshCount, draft, memory }: {
  draft?: DiscoveryDraft;
  memory?: FollowupMemory;
  overview: Overview; route: AssistantRoute; refreshCount: () => void;
}) {
  const [items, setItems] = useState<PersonalItem[]>();
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const pending = useRef(false);
  const reader = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const top = useRef<HTMLHeadingElement>(null);
  const ownerProjects = overview.projects ?? [];
  const scope = JSON.stringify(ownerProjects.map(p => p.id).sort());
  const projects = new Set(ownerProjects.map(p => p.id));
  const visible = items?.filter(item => !item.task || projects.has(item.task.projectId));
  const selected = visible?.find(item => item.id === route.id);
  const creating = route.id === 'new' || (!route.id && !items?.length);
  const manual = draft || route.task ? undefined : memory;
  const paused = Boolean(overview.killSwitch ?? overview.connections?.killSwitch);
  const load = useCallback(async () => {
    if (pending.current || reader.current) return;
    const controller = new AbortController();
    reader.current = controller;
    try {
      const data = await rd<{items: PersonalItem[]}>(assistantApi, { signal: controller.signal });
      if (!controller.signal.aborted) { setItems(data.items); setFailed(false); }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof RdApiError && [401, 403, 404].includes(e.status)) {
        if (memory) memory.current = null;
        setItems(undefined);
      }
      setFailed(true);
    } finally {
      if (reader.current === controller) reader.current = null;
    }
  }, [memory]);
  useEffect(() => {
    mounted.current = true;
    void load();
    const check = () => { if (!document.hidden) void load(); };
    const timer = setInterval(check, 15_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      mounted.current = false;
      clearInterval(timer); document.removeEventListener('visibilitychange', check);
      reader.current?.abort(); reader.current = null;
    };
  }, [load, scope]);
  useEffect(() => {
    setError(''); setSaved('');
    top.current?.scrollIntoView({ block: 'start' });
  }, [route.id]);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(''), 4000);
    return () => clearTimeout(timer);
  }, [saved]);

  async function change(save: () => Promise<PersonalItem | null>, action: 'create' | 'update' | 'delete' | 'read') {
    if (pending.current) return false;
    const origin = location.hash;
    reader.current?.abort(); reader.current = null;
    pending.current = true;
    setBusy(true); setError(''); setSaved('');
    try {
      const value = await save();
      if (!mounted.current) return false;
      setItems(previous => {
        const rest = (previous ?? []).filter(old => old.id !== (value?.id ?? selected?.id));
        return value ? [value, ...rest] : rest;
      });
      refreshCount();
      if (origin === location.hash) {
        if (action === 'create' && value) location.hash = assistantLink(value.id);
        else if (action === 'delete') location.replace(assistantLink());
        else if (value) setSaved(action === 'read' ? '提醒已读' : value.events.at(-1)?.message ?? '已更新');
      }
      return true;
    } catch (e) {
      if (mounted.current && location.hash === origin) setError(errorText(e));
      return false;
    } finally {
      pending.current = false;
      if (mounted.current) { setBusy(false); void load(); }
    }
  }

  function create(data: NewItem) {
    const submitted = manual?.current;
    void change(async () => {
      const item = await post<PersonalItem>(assistantApi, data, true);
      if (manual && manual.current === submitted) manual.current = null;
      return item;
    }, 'create');
  }

  function resume(item:PersonalItem,dueAt:string) {
    void change(()=>post<PersonalItem>(assistantApi+'/'+encodeURIComponent(item.id),
      {action:'watch',expectedVersion:item.version,dueAt}),'create');
  }

  const command: Command = async value => {
    if (!selected) return false;
    const path = assistantApi + '/' + encodeURIComponent(selected.id);
    const expectedVersion = selected.version;
    if (value.action === 'delete') {
      return change(async () => {
        await rd(path + '?expectedVersion=' + expectedVersion, { method: 'DELETE' });
        return null;
      }, 'delete');
    }
    const body: PersonalCommand = { ...value, expectedVersion };
    return change(() => post<PersonalItem>(path, body), value.action === 'read' ? 'read' : 'update');
  };

  return <div className="pa-page">
    <div className="pa-inner">
      <header className="pa-row pa-between pa-head">
        <div className="pa-row">
          <h1 ref={top}>跟进事项</h1>
          <span className="pa-private"><svg aria-hidden="true" viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M6 8V6a4 4 0 0 1 8 0v2M10 11v3"/><rect x="3.5" y="8" width="13" height="9" rx="2.5"/>
          </svg>{oidcMode ? '仅本人可见' : '仅本机开发会话'}</span>
        </div>
        {route.id ? <a className="pa-text" href={assistantLink()}>返回全部事项</a>
          : !!items?.length && !paused && <a className="pa-btn pa-primary" href={assistantLink('new')}><WorkspaceIcon name="write"/>{manual?.current ? '继续填写' : '新建跟进'}</a>}
      </header>
      {failed && <p className="pa-alert" role="alert">读取个人事项失败，信息可能已过期。<button type="button" className="pa-text" onClick={() => void load()}>重新加载</button></p>}
      {saved && <p role="status" className="pa-saved">{saved}</p>}
      {paused && <p className="pa-alert">紧急停用中，暂时无法发起新核对。</p>}
      {!visible ? !failed && <p role="status">正在读取个人事项…</p>
        : creating ? <Intake key={JSON.stringify([route.task, !!draft])} draft={draft} memory={manual} projects={ownerProjects} initial={route.task} existing={visible.filter(item => !finished(item))}
            busy={busy || paused} submit={create} resume={resume} error={error}/>
        : !route.id ? <Inbox items={visible}/>
        : selected ? <Detail key={selected.id} item={selected} projects={ownerProjects} busy={busy} paused={paused} error={error} run={command}/>
        : <p role="status">找不到这条跟进记录，可能已删除或权限已变更。</p>}
    </div>
  </div>;
}

function Inbox({ items }: { items: PersonalItem[] }) {
  const [tab, setTab] = useState<'all' | 'notice' | 'active' | 'done'>('all');
  const [review, setReview] = useState(false);
  const [q, setQ] = useState('');
  const options = {
    all: '全部', notice: '新提醒', active: '未结束', done: '已结束',
  };
  const filters = {
    all: () => true, notice: (x: PersonalItem) => !!x.notice, active: (x: PersonalItem) => !finished(x), done: finished,
  };
  const rows = items.filter(filters[tab]).filter(x =>
    [x.title, x.task?.publicNumber, x.task?.title, x.source.goal].some(t => t?.toLowerCase().includes(q.trim().toLowerCase())))
    .sort((a,b) => Number(!!b.notice) - Number(!!a.notice) || Number(finished(a)) - Number(finished(b)) ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return <>
    <div className="pa-row pa-between">
      <div className="pa-row pa-tabs" role="group" aria-label="按状态筛选">
        {(Object.keys(options) as Array<keyof typeof options>).map(key =>
          <button type="button" aria-pressed={tab === key} key={key} onClick={() => setTab(key)}>
            {options[key]} <small>{items.filter(filters[key]).length}</small></button>)}
      </div>
      <button type="button" className="pa-text" aria-pressed={review} onClick={() => setReview(v => !v)}>
        <WorkspaceIcon name="history"/>{review ? '收起回顾' : '会前回顾'}</button>
    </div>
    <input type="search" aria-label="查找跟进记录" value={q} placeholder="按事项、工作项或目标查找" onChange={e => setQ(e.target.value)}/>
    {rows.length === 0 && <p className="pa-muted">没有符合条件的事项。</p>}
    <div className="pa-list">{rows.map(x => <a className="pa-record" key={x.id} href={assistantLink(x.id)}>
      <div className="pa-row pa-between">
        <h2>{x.title}</h2>
        <span className="pa-tag">{statusLabel(x)}</span>
      </div>
      {x.notice && <p className="pa-notice">新提醒 · {x.notice}</p>}
      <p className="pa-excerpt">{x.outcome ?? x.evidence?.summary ?? x.discovery.summary}</p>
      {review && <div className="pa-recap">
        {x.source.previous && <p><b>上次结论</b> {x.source.previous}</p>}
        {x.source.goal && <p><b>关联目标</b> {x.source.goal}</p>}
        {(x.outcome || (x.evidence && hasPersonalMaterial(x.source))) && <p><b>本次核对</b> {x.discovery.summary}</p>}
        {x.evidence?.reason && <p><b>工作项依据</b> {x.evidence.reason}</p>}
        {!finished(x) && x.discovery.checklist.length > 0 && <p><b>会前待确认</b> {x.discovery.checklist.join(' / ')}</p>}
      </div>}
      <div className="pa-row pa-small">
        {x.task && <span>{x.task.publicNumber}</span>}
        {x.simulated && hasPersonalMaterial(x.source) && <span>模拟整理</span>}
        <span>{x.state === 'watching' ? '跟进至 ' + stamp(x.dueAt) : '更新于 ' + stamp(x.updatedAt)}</span>
      </div>
    </a>)}</div>
  </>;
}
