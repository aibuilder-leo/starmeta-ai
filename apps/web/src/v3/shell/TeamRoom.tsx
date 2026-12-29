import { TaskText, markdownText } from '../Markdown';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { TeamTimelineItem } from '@starmeta-ai/contracts/rd/browser';
import type { V3Employee, V3Session } from '../types';
import { shellApi } from './api';
import { StarMark } from './Brand';
import { Portrait } from './Portrait';
import { WorkspaceIcon } from './WorkspaceIcon';
import { actionName, activityFor, crewFor, when, workLabel, type Activity, type Person } from './team-activity';
import { TeamTracks } from './TeamTracks';
import './collaboration.css';

const colorOf = (member?: Person) => ({ '--hue': member?.tint ?? 'var(--muted)' }) as CSSProperties;

export function TeamRoom({ session, employees, refresh }: { session: V3Session; employees: V3Employee[]; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  // A child may report progress without emitting a root-session event.
  useEffect(() => {
    if (!open || !session.session.children?.some(child => ['running', 'understanding', 'verifying'].includes(child.state))) return;
    const timer = window.setTimeout(() => { if (!document.hidden) refresh(); }, 3000);
    return () => window.clearTimeout(timer);
  }, [open, session, refresh]);
  return <>
    <button type="button" className="story-link show-team" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <WorkspaceIcon name="activity"/>协作现场
    </button>
    {open && createPortal(<Room key={session.task.id} data={session} employees={employees} close={() => setOpen(false)}/>, document.body)}
  </>;
}

// Reuse session-stream invalidations. Requests for detailed activity exist only while this dialog is open.
function useEvents(session: V3Session) {
  const [items, setItems] = useState<TeamTimelineItem[]>([]);
  const [earlier, setEarlier] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const cursor = useRef<string | undefined>(undefined);
  const busy = useRef(false);
  const again = useRef(false);
  const id = session.task.id;
  const read = useCallback(function read(before?: string) {
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    const after = before ? undefined : cursor.current;
    void shellApi.teamTimeline(id, before ? { before } : after ? { after } : undefined, 'work').then(page => {
      if (!before) cursor.current = page.items.at(-1)?.id ?? (page.reset ? undefined : after);
      if (!after || page.reset) setEarlier(Boolean(page.hasEarlier));
      if ((!after && !before) || page.reset) setItems(page.items);
      else if (page.items.length) setItems(prev => {
        const seen = new Set(prev.map(item => item.id));
        const delta = page.items.filter(item => !seen.has(item.id));
        return before ? [...delta, ...prev] : [...prev, ...delta];
      });
      setStatus('ready');
    }).catch(() => {
      setItems([]); cursor.current = undefined; setEarlier(false); setStatus('error');
    }).finally(() => {
      busy.current = false;
      if (again.current) { again.current = false; read(); }
    });
  }, [id]);
  useEffect(() => { read(); }, [session, read]);
  return { items, earlier, status, read };
}

function Room({ data, employees, close }: { data: V3Session; employees: V3Employee[]; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const feed = useEvents(data);
  const [filter, setFilter] = useState<string>();
  const [tab, setTab] = useState<'events' | 'board'>('events');
  const [selected, select] = useState<string>();
  const [playing, play] = useState(false);
  const [detail, expand] = useState(false);
  const crew = useMemo(() => crewFor(data, employees), [data, employees]);
  const events = useMemo(() => activityFor(feed.items, crew).map(item=>({...item,caption:markdownText(item.text)})), [feed.items, crew]);
  const latest = events.length - 1;
  const pos = selected ? events.findIndex(e => e.id === selected) : -1;
  const history = pos >= 0;
  const index = history ? pos : latest;
  const focus = events[index];
  const member = crew.find(p => p.id === filter);
  const board = data.session.team?.tasks ?? [];
  const visible = events.slice(0, index + 1);
  const matches = (e: Activity) => !member || e.person === member || e.recipient === member;
  const stream = visible.filter(matches).reverse();
  const current = stream[0];
  const handoffs = visible.filter(e => e.recipient).length;
  const active = crew.filter(p => p.active).length;
  const finished = ['done','cancelled','partial','stopped','failed'].includes(data.task.state);
  const seek = (to: number) => { play(false); setFilter(undefined); setTab('events'); select(events[to]?.id); expand(false); };
  const resume = () => seek(events.length);
  const step = events[index + 1]?.id;
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (!playing) return;
    if (!step) { play(false); return; }
    const timer = window.setTimeout(() => select(step), 1250);
    return () => window.clearTimeout(timer);
  }, [playing, step]);
  const togglePlay = () => {
    if (!playing) {
      if (index === latest) select(events[0]?.id);
      setTab('events'); setFilter(undefined); expand(false);
    }
    play(!playing);
  };
  const focusMember = (id?: string) => {
    play(false); setFilter(id === filter ? undefined : id); setTab('events'); expand(false);
  };
  const status = feed.status === 'error' ? '读取失败' : feed.status === 'loading' ? '连接中' : history ? '事件回放'
    : finished ? '已结束' : active ? '实时更新' : '已同步';
  const people = crew.slice(1);
  const lead = crew[0];
  return <dialog ref={modal} aria-label="协作现场" className="team-room" onCancel={close}>
    <div className="tr-wrap">
      <header className="tr-nav">
        <div><StarMark/><strong>SkyCoder</strong><i>/</i>协作现场</div>
        <div>
          <span className="tr-signal" data-live={!history && active > 0 && feed.status === 'ready'}>{status}</span>
          <button type="button" className="tr-close" aria-label="关闭协作现场" onClick={close}><WorkspaceIcon name="close" size={19}/></button>
        </div>
      </header>
      <div className="tr-inner">
        <section className="tr-summary">
          <div>
            <div className="tr-path"><WorkspaceIcon name="folder" size={15}/>{data.task.projectName}<i>/</i>{data.task.publicNumber}</div>
            <h2 title={data.task.title}>{markdownText(data.task.title)}</h2>
          </div>
          <dl>
            <div><dt>员工</dt><dd>{crew.length}</dd></div>
            <div><dt>{history ? '已回放' : '进行中'}</dt><dd>{history ? index + 1 : active}</dd></div>
            {history ? <div><dt>工作动作</dt><dd>{visible.filter(e => e.kind === 'activity').length}</dd></div>
              : board.length ? <div><dt>分工完成</dt><dd>{board.filter(t => t.state === 'done').length}<small> / {board.length}</small></dd></div>
              : <div><dt>工作事件</dt><dd>{visible.length}</dd></div>}
            <div><dt>成员通信</dt><dd>{handoffs}</dd></div>
          </dl>
        </section>
        <div className="tr-stage">
          <section className="tr-box tr-map">
            <header><h3><WorkspaceIcon name="people"/>成员协作</h3>
              {member ? <button type="button" onClick={() => focusMember()}>查看全部员工</button>
                : <span>{history ? '按事件回放' : people.length ? '点击员工查看动态' : '独立执行'}</span>}</header>
            {lead ? <div className={'tr-graph' + (!people.length ? ' tr-solo' : '')}>
              <Node person={lead} events={visible} current={current} history={history} filtered={member} focus={focusMember}/>
              {people.length > 0 && <>
                <Links people={people} current={current} history={history}/>
                <div className="tr-peers">
                  {people.map(p => <Node key={p.id} person={p} events={visible} current={current} history={history} filtered={member} focus={focusMember}/>)}
                </div>
              </>}
            </div> : <div className="tr-empty">尚无员工信息</div>}
            <div className="tr-highlight" style={colorOf(current?.person)}>
              {current ? <>
                <Badge person={current.actor.kind === 'employee' ? current.person : undefined}/><div><b>{current.title}</b><span>{actionName[current.kind]} · {when(current.at)}</span><p>{current.caption}</p></div>
                <button type="button" onClick={() => { play(false); expand(true); }}>详情 <WorkspaceIcon name="chevron" size={13}/></button>
              </> : <span>暂无工作事件</span>}
            </div>
          </section>
          <aside className="tr-box tr-log">
            <header><h3><WorkspaceIcon name="activity"/>{member ? member.name : '工作动态'}</h3>
              <div>{(['events', 'board'] as const).map(t => <button type="button" key={t} aria-pressed={tab === t}
                onClick={() => setTab(t)}>{t === 'events' ? '动态' : '分工'}</button>)}</div>
            </header>
            {feed.status === 'error' ? <div className="tr-empty" role="alert">工作动态读取失败<button type="button" onClick={() => feed.read()}>重试</button></div>
              : tab === 'events' ? <div className="tr-scroll" key={member?.id ?? 'all'}>
                {stream.map(e => <button key={e.id} type="button" className="tr-event" style={colorOf(e.person)} aria-current={e.id === current?.id}
                  onClick={() => { seek(e.index); expand(true); }}>
                  <Badge person={e.actor.kind === 'employee' ? e.person : undefined}/><span><b>{e.title}</b><small>{actionName[e.kind]}</small><time dateTime={e.at}>{when(e.at)}</time></span>
                  <p>{e.caption}</p>
                </button>)}
                {stream.length === 0 && <div className="tr-empty">{feed.status === 'loading' ? '正在读取…' : '暂无可见事件'}</div>}
                {feed.earlier && <button type="button" className="tr-more" onClick={() => feed.read(events[0]?.id)}>查看更早的事件</button>}
              </div> : <div className="tr-scroll">
                {history && <div className="tr-note">分工显示当前状态</div>}
                {(member ? member.assigned : board).map(t => {
                  const p = crew.find(m => t.ownerEmployeeId === m.id);
                  return <div className="tr-job" key={t.id} style={colorOf(p)}>
                    <span><b>{t.key} · {p?.name ?? '待分配'}</b><small>{workLabel(t, board)}</small></span><p>{markdownText(t.subject)}</p>
                    {t.blockedBy.length > 0 && <small>依赖 {t.blockedBy.map(id => board.find(job => job.id === id)?.key ?? '前置任务').join('、')}</small>}
                    {t.writeScopes.length > 0 && <code>{t.writeScopes.join(' · ')}</code>}
                    {!!t.writeScopeWarnings?.length && <small>写入范围与其他分工重叠</small>}
                  </div>;
                })}
                {!(member ? member.assigned : board).length && <div className="tr-empty">{member ? '尚未分配子任务' : '尚未拆分子任务'}</div>}
              </div>}
            <footer>{history ? <button type="button" onClick={resume}>{finished ? '回到最新' : '回到实时'}{latest > index && ' · +' + (latest - index)}</button>
              : <span>{feed.earlier ? '最近 ' : ''}{stream.length} 条{member ? '相关' : ''}事件</span>}</footer>
          </aside>
        </div>
        <TeamTracks crew={crew} events={events} index={index} seek={seek} playing={playing} toggle={togglePlay}
          history={history} resume={resume} finished={finished} filter={focusMember}/>
        <div className="tr-caption"><span>按事件顺序排列，拖动标尺或点击节点回看</span>
          {focus && <time dateTime={focus.at}>{new Date(focus.at).toLocaleDateString('zh-CN')} {when(focus.at)}</time>}</div>
      </div>
    </div>
    {detail && current && <EventDetail item={current} close={() => expand(false)}/>}
  </dialog>;
}

function Badge({ person }: { person?: Person }) {
  return person ? <Portrait large={false} color={person.tint} variant={person.main ? 0 : (person.name.codePointAt(0) ?? 0) % 3 + 1}/>
    : <span className="tr-system"><WorkspaceIcon name="activity"/></span>;
}

function Node({ person, current, events, history, filtered, focus }: {
  person: Person; current?: Activity; events: Activity[]; history: boolean; filtered?: Person; focus: (id: string) => void;
}) {
  const eventsHere = events.filter(e => e.person === person || e.recipient === person);
  const recent = eventsHere.at(-1);
  const progress = !history && person.progress;
  const active = history ? current?.person === person || current?.recipient === person : person.active;
  const label = history ? recent ? actionName[recent.kind] : '暂无记录' : person.label;
  const lastAction = eventsHere.findLast(e => e.person === person &&
    (e.kind === 'activity' || e.kind === 'delivery' || e.kind === 'failure' || e.kind === 'gate'));
  const body = history ? recent?.text ?? '此时还没有工作记录'
    : person.step || (person.main && lastAction ? lastAction.text : person.subject);
  return <button type="button" className="tr-node" style={colorOf(person)}
    data-focus={filtered ? person === filtered : !!current && current === recent}
    data-active={active} aria-pressed={person === filtered} onClick={() => focus(person.id)}>
    <span><Badge person={person}/><strong>{person.name}</strong><small>{person.role}</small><em>{label}</em></span>
    <p title={body}>{markdownText(body)}</p>
    <div>{progress ? <><progress value={progress.done} max={progress.total}/>{progress.done} / {progress.total} 步</>
      : <><span>{eventsHere.length} 条记录</span><span>{recent ? when(recent.at) : '—'}</span></>}</div>
  </button>;
}

function Links({ people, current, history }: { people: Person[]; current?: Activity; history: boolean }) {
  const exchange = current?.recipient?.main ? current.person : current?.person?.main ? current.recipient : undefined;
  return <div className="tr-lines" aria-hidden="true">
    <svg className="tr-links" viewBox="0 0 1000 48" preserveAspectRatio="none">
    {people.map((p, i) => {
      const end = (i + .5) * 1000 / people.length;
      const offset = Math.sign(end - 500) * 18;
      const d = end === 500 ? 'M500 0V48' : `M500 0 Q500 15 ${500 + offset} 15 H${end - offset} Q${end} 15 ${end} 36 V48`;
      const sent = current?.person === p && current.recipient?.main;
      const received = current?.recipient === p && current.person?.main;
      return <g key={p.id} style={colorOf(p)} data-joined={history ? sent || received : !!p.taskId}>
        <path d={d} vectorEffect="non-scaling-stroke"/>
        {(sent || received) && <path key={current.id} d={d} pathLength={100} className={sent ? 'tr-back' : 'tr-send'} vectorEffect="non-scaling-stroke"/>}
      </g>;
    })}
    </svg>
    {exchange && people.includes(exchange) && <span style={{ ...colorOf(exchange),
      left: (people.indexOf(exchange) + .5) * 100 / people.length + '%' }}>
      {current?.recipient?.main ? '↑ 汇报' : '↓ 交接'}
    </span>}
  </div>;
}

function EventDetail({ item, close }: { item: Activity; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="tr-details" aria-label="事件详情" ref={ref} onCancel={e => { e.stopPropagation(); close(); }}>
    <header><h3>{item.title}</h3><button type="button" aria-label="关闭详情" onClick={close}><WorkspaceIcon name="close"/></button></header>
    <small>{item.publicNumber} · {actionName[item.kind]} · {new Date(item.at).toLocaleString('zh-CN', { hour12: false })}</small>
    <TaskText text={item.text}/>
  </dialog>;
}
