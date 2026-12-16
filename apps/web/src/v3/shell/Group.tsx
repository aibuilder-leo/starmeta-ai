import { readyForProject } from '../employee/assignments';
import { AcceptDelivery } from '../work/ManualAcceptance';
import { reworkComment, type ManualConfirmation } from '@starmeta-ai/contracts/rd/browser';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { BlockingQuestions, canAnswerQuestions } from '../work/BlockingQuestions';
import './group-questions.css';
import { RdApiError, post } from '../http';
import { Markdown } from '../Markdown';
import { AnalysisDetails } from './AnalysisDetails';
import { WatchTask } from '../assistant/Entry';
import { shellLink } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import { api, openSessionStream } from '../api';
import type { TeamTaskView, V3Employee, V3Session } from '../types';
import { parsePatch } from '../work/diff';
import { shellApi, type TeamTimelineItem } from './api';
import { Av, EmpAv, meColor, Ring, Typing } from './parts';
import { Profile } from './Profile';
import { excerpt, deliveryLabel, testSummary, proofOf, currentReport, versionOf } from './evidence';
import { useGroupMentions } from './GroupMentions';
import { Voice } from './Voice';
import { currentProgress, WorkTerminal } from './WorkTerminal';

/**
 * 任务群：主区是群时间线（需求、补充、计划、闸门、交付、评审、交接），右侧是任务进度与下钻。
 * 群里的“批准 / 通过”直接调用现有闸门与交付决定接口，权限与两人规则不变。
 */

export function useGroup(id: string) {
  const [session, setSession] = useState<V3Session>();
  const [items, setItems] = useState<TeamTimelineItem[]>([]);
  const [error, setError] = useState<string>();
  const [tasks, setTasks] = useState<TeamTaskView[]>([]);
  const [earlier, setEarlier] = useState(false);
  const [timelineError, setTimelineError] = useState(false);
  const last = useRef<string | undefined>(undefined);
  const thread = useRef<HTMLDivElement>(null);
  const jumpToLane = (taskId: string) => {
    // Use the bound task id. A message mentioning @web may be from a completely different lane.
    const rows = Array.from(thread.current?.querySelectorAll<HTMLElement>('[data-task-id]') ?? []);
    const target = rows.reverse().find(row => row.dataset.taskId === taskId);
    if (!target) return false;
    requestAnimationFrame(() => {
      if (!target.isConnected) return;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 1600);
    });
    return true;
  };
  const active = useRef(false), dirty = useRef(false);
  const refresh = useCallback(() => {
    if (active.current) { dirty.current = true; return; }
    active.current = true;
    const cursor = last.current;
    let lostAccess = false;
    void Promise.all([
      api.session(id).then(value => { setSession(value); setError(undefined); }).catch((problem: unknown) => {
        setSession(undefined);
        lostAccess = true;
        setError(problem instanceof Error ? problem.message : '读取失败');
      }),
      api.team(id).then(value => setTasks(value.tasks ?? [])).catch(() => setTasks([])),
      shellApi.teamTimeline(id, cursor ? { after: cursor } : undefined).then(value => {
        setTimelineError(false);
        if (!cursor || value.reset) {
          setItems(value.items); setEarlier(Boolean(value.hasEarlier)); last.current = value.items.at(-1)?.id;
        } else if (value.items.length) {
          last.current = value.items.at(-1)?.id;
          setItems(prev => {
            const ids = new Set(prev.map(item => item.id));
            const combined = [...prev, ...value.items.filter(item => !ids.has(item.id))];
            return combined.slice(-Math.max(500, prev.length));
          });
          if (itemsLength.current + value.items.length > 500) setEarlier(true);
        }
      }).catch((problem:unknown) => {
        setTimelineError(true);
        if (problem instanceof RdApiError && [401,403,404].includes(problem.status)) {
          setItems([]); setEarlier(false); last.current = undefined;
        }
      }),
    ]).finally(() => {
      if (lostAccess) {
        setItems([]); setTasks([]); setEarlier(false); last.current = undefined;
      }
      active.current = false;
      if (dirty.current) { dirty.current = false; refresh(); }
    });
  }, [id]);
  const itemsLength = useRef(0);
  useEffect(() => { itemsLength.current = items.length; }, [items.length]);
  const loadEarlier = async () => {
    if (!items[0] || active.current) return;
    try {
      const value = await shellApi.teamTimeline(id, { before: items[0].id });
      setItems(prev => {
        const ids = new Set(prev.map(item => item.id));
        return [...value.items.filter(item => !ids.has(item.id)), ...prev];
      });
      setEarlier(Boolean(value.hasEarlier)); setTimelineError(false);
    } catch { setTimelineError(true); }
  };
  useEffect(() => {
    refresh();
    const controller = new AbortController();
    openSessionStream(id, refresh, () => undefined, controller.signal);
    // Changes to the viewer's membership do not necessarily emit a task event.
    const whenVisible = () => { if (!document.hidden) refresh(); };
    const timer = window.setInterval(whenVisible, 10_000);
    document.addEventListener('visibilitychange', whenVisible);
    window.addEventListener('focus', whenVisible);
    return () => {
      controller.abort(); window.clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
      window.removeEventListener('focus', whenVisible);
    };
  }, [id, refresh]);
  return { session, items, tasks, error, refresh, earlier, loadEarlier, timelineError, thread, jumpToLane };
}

type Group = ReturnType<typeof useGroup>;

function employeeOf(employees: V3Employee[], id: string | undefined): V3Employee | undefined {
  return employees.find((employee) => employee.id === id);
}

// Only interpret known labels and paired code delimiters. All report text remains escaped by React.
function DesignSummary({ report }: { report: { conclusion: string; recommendation: string; notRuledOut: string[] } }) {
  const rows = (value: string, fallback: string) => {
    const lines = value.split('\n').map(line => /^(数据|接口|前端|影响范围|迁移|回滚|验收|建议)[：:](.+)$/u.exec(line));
    return lines.length && lines.every(Boolean)
      ? lines.map(match => [match![1]!,match![2]!.trim()] as const) : [[fallback,value] as const];
  };
  const fields = [...rows(report.conclusion,'结论'), ...rows(report.recommendation,'建议'), ['风险',report.notRuledOut.join('、')] as const];
  return <dl>{fields.map(([label,text],i) => <Fragment key={i}><dt>{label}</dt>
    <dd>{text.split(/(`[^`\n]+`)/u).map((part,n)=>n%2 ? <code key={n}>{part.slice(1,-1)}</code> : part)}</dd></Fragment>)}</dl>;
}

export function GroupMain({ group, employees, meName, speech }: { speech: boolean; group: Group; employees: V3Employee[]; meName: string }) {
  const { session, items, refresh } = group;
  const { thread } = group;
  const [busy, setBusy] = useState(false);
  const members = session ? memberIds(session, employees) : [];
  const participants = employees.filter(e => members.includes(e.id));
  const composer = useGroupMentions(participants.filter(e => !e.projectReadiness || readyForProject(e, session?.task.projectId)), 'task', busy || !session);
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState<number>();
  const comment = feedback === undefined ? '' : reworkComment(composer.text, participants.map(e => e.name));
  const canSubmitFeedback = !!comment && comment.length <= 2000 && !busy;
  const [answerNote, setAnswerNote] = useState('');
  const [rejection, setRejection] = useState<{ gateId: string; note: string }>();
  const questionKey = session?.task.state==='waiting' && session.task.waitReason==='question' && session.questions.length
    ? JSON.stringify([session.task.id, session.task.version, session.questions, canAnswerQuestions(session)]) : '';
  useEffect(() => { if (!answerNote) return; const timer=setTimeout(()=>setAnswerNote(''),4000); return ()=>clearTimeout(timer); }, [answerNote]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [items.at(-1)?.id, session?.task.state]);
  useEffect(() => {
    if (questionKey && thread.current) thread.current.querySelector('.task-questions')?.scrollIntoView({block:'start'});
  }, [questionKey,thread]);
  if (!session) return <main className="pane mainpane"><div className="thread"><div className="thread-inner"><div className="sys">{group.error ?? '正在读取任务群…'}</div></div></div></main>;
  const owner = employeeOf(employees, session.task.employeeId);
  const gate = session.session.gates.find((item) => item.state === 'pending');
  const review = session.task.state === 'review' ? versionOf(session) : undefined;
  const design = session.session.taskCard?.stage === 'design' ? session.session.taskCard : null;
  const canDecide = session.p1Features?.canDecideDelivery !== false;
  const canApprove = gate && (session.p1Features?.approvableGateIds?.includes(gate.id) ?? true);
  const failure = session.failure ?? session.task.failure;
  const report = versionOf(session)?.report;
  const showDelivery = () => window.dispatchEvent(new CustomEvent('sm-focus', { detail: { kind: 'diff' } }));
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setActionError(''); try { await fn(); refresh(); } catch (error) { setActionError(error instanceof Error ? error.message : '操作失败'); } finally { setBusy(false); } };
  const send = () => {
    const text = composer.text.trim();
    if (!text || busy) return;
    if (feedback !== undefined) {
      if (!canSubmitFeedback) return;
      if (!review || feedback !== review.version || !canDecide) {
        setActionError('交付版本或审阅权限已变更，请取消后重新选择操作'); return;
      }
      void act(async () => { await api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'reject', comment }); setFeedback(undefined); composer.reset(); });
      return;
    }
    void act(async () => { await api.message(session.task.id, { expectedVersion: session.task.version, text }); composer.reset(); });
  };
  return (
    <main className="pane mainpane">
      <div className="main-head"><span className="grp"><WorkspaceIcon name="task"/></span><div className="title"><h1><b>{session.task.title}</b></h1>
        <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{session.task.projectName} · {members.length+1} 位成员 · 共享任务上下文</div></div>
        {!session.p1Features?.readOnlyPreview && <WatchTask task={session.task} className="story-link"/>}
        <a className="story-link" href={shellLink('/brief/' + encodeURIComponent(session.task.id))}><WorkspaceIcon name="history"/> 工作回放</a>
        <div className="members"><Av name={meName} color={meColor} />{members.map((id) => { const e = employeeOf(employees, id); return e ? <EmpAv key={id} employee={e} /> : null; })}</div></div>
      <div className="thread" ref={thread} role="region" aria-label="任务时间线" tabIndex={0}><div className="thread-inner">
        {session.task.analysisMode === 'code_only' && <div className="sys">未登记监控或日志系统 · 本次只基于代码分析</div>}
        {group.earlier && <button className="btn sm" onClick={() => void group.loadEarlier()}>加载更早</button>}
        {group.timelineError && <div role="alert" className="tiny">消息读取失败 <button className="btn sm" onClick={refresh}>重试</button></div>}
        {items.map((item) => <Item key={item.id} item={item} employees={employees} submittedAt={review?.submittedAt} />)}
        {answerNote && <div className="sys" role="status">{answerNote}</div>}
        {questionKey && <section className="task-questions" aria-label="任务澄清">
          <div className="task-questions-head">{owner && <EmpAv employee={owner}/>}
            <h2>{owner?.name ?? '员工'}需要确认 {session.questions.length} 个问题</h2>
          </div>
          <BlockingQuestions key={questionKey} session={session} refresh={refresh} notify={setAnswerNote}/>
        </section>}
        {gate && owner && <div className="m"><EmpAv employee={owner} lg /><div className="body"><div className="who">{owner.name}<small>{owner.skillLabel ?? ''}</small></div>
          <div>{`${gate.summary.what}，需要你确认：`}</div>
          <div className="card attn"><h2>需要你确认</h2><div style={{ fontSize: 13 }}>{gate.summary.why}{gate.summary.scope.length ? ` · 范围：${gate.summary.scope.join('、')}` : ''}</div>
            {canApprove && <div className="acts"><button type="button" className="btn ink" disabled={busy} onClick={() => void act(() => api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }))}>批准</button>
              <button type="button" className="btn" disabled={busy} onClick={() => setRejection({ gateId: gate.id, note: '' })}>先别执行</button></div>}
            {canApprove && rejection?.gateId === gate.id && <div className="composer">
              <textarea autoFocus aria-label="拒绝理由" placeholder="说明需要调整的内容" maxLength={2000} value={rejection.note}
                onChange={event => setRejection({ gateId: gate.id, note: event.currentTarget.value })} />
              <div className="acts"><button type="button" className="btn ink" disabled={busy || !rejection.note.trim()}
                onClick={() => void act(async () => {
                  await api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'reject', note: rejection.note.trim() });
                  setRejection(undefined);
                })}>确认拒绝</button><button className="btn" disabled={busy} onClick={() => setRejection(undefined)}>取消</button></div></div>}</div></div></div>}
        {design && report && 'notRuledOut' in report && <div className="m">{owner && <EmpAv employee={owner} lg />}<div className="body">
          <div className="who">{owner?.name}<small>{owner?.skillLabel || '方案设计'}</small></div>
          {review && canDecide && <div>{'方案 v' + review.version + ' 写好了，' + (meName === '我' ? '请你' : '@' + meName) + ' 看一下：'}</div>}
          <div className={'card' + (review ? ' attn' : '')}><h2>{'设计方案 v' + session.task.deliveryVersion} {session.task.state === 'done' && <span className="chip ok">已确认</span>}</h2>
            <DesignSummary report={report} />
            {report.unreadSystems.length > 0 && <div className="fi-s">{'未读取：' + report.unreadSystems.map(s => s === 'monitor' ? '监控' : s === 'log' ? '日志' : s).join('、')}</div>}
            {review && canDecide && <div className="acts"><AcceptDelivery session={session} className="btn ink" disabled={busy} label="确认方案" accept={manualConfirmation => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept', ...(manualConfirmation ? { manualConfirmation } : {}) }))}/>
              <button className="btn" onClick={() => { setFeedback(review.version); composer.reset(owner ? '@' + owner.name + ' ' : '', true); }}>提意见</button></div>}</div></div></div>}
        {design?.handoff?.state === 'paused' && <div className="sys">{'方案已确认，但还不能转交开发：' + ({ dispatch_denied: '派活权限已失效', employee_not_ready: '员工不可用', derive_failed: '创建开发工作项失败' }[design.handoff.pausedReason ?? ''] ?? '请查看工作项')}
          {session.p1Features?.canRetryDesignHandoff !== false && <div className="quick"><button disabled={busy} onClick={() => void act(() => post('/api/sessions/' + encodeURIComponent(session.task.id) + '/design-handoff/retry', {}))}>重新转交</button></div>}</div>}
        {design?.buildTaskId && <div className="sys"><a className="btn" href={shellLink('/g/' + design.buildTaskId)}>{design.continuedIn ? '已转交开发，进入 ' + design.continuedIn.publicNumber : '查看开发工作项'}</a></div>}
        {session.task.state==='failed' && <div className="task-interrupted" role="status">
          <strong>任务未完成</strong>
          {failure && <p>{failure.message}</p>}
          <div className="acts">
            {failure?.retryable && failure.recoveryAction==='retry' && (!session.p1Features || session.p1Features.canRetry) &&
              <button type="button" className="btn sm ink" disabled={busy} onClick={() => void act(() => api.retry(session.task.id, {expectedVersion:session.task.version}))}>重试任务</button>}
            <a className="btn sm" href={shellLink('/brief/'+encodeURIComponent(session.task.id))}>查看工作记录</a>
          </div>
        </div>}
        {actionError && <div role="alert" className="tiny">{actionError}</div>}
        {!design && session.task.state === 'done' && report && 'conclusion' in report &&
          <div className="sys"><button type="button" className="btn sm" onClick={showDelivery}>
            <WorkspaceIcon name="note" size={15}/>查看分析报告
          </button></div>}
        {review && !design && owner && <div className="m"><EmpAv employee={owner} lg /><div className="body"><div className="who">{owner.name}<small>{owner.skillLabel ?? ''}</small></div>
          <div>已提交{review.report ? '报告' : '成果'}，请审阅。</div>
          <div className="card blue submitted-work"><h2>{review.report ? ('conclusion' in review.report ? '分析报告' : '评审报告')+' · v'+review.version : session.mr ? `PR #${session.mr.iid}` : `成果 v${review.version}`}{!review.report && ' · '+session.task.title}</h2>
            {review.report ? <div className="report-preview">{excerpt('conclusion' in review.report ? review.report.conclusion : review.report.summary, 156)}</div> :
              <div className="sub">{changeSummary(session,review.version)}</div>}
            {review.report && 'unreadSystems' in review.report && review.report.unreadSystems.length > 0 &&
              <div className="fi-s">{'未读取：' + review.report.unreadSystems.map(value => value === 'monitor' ? '监控' : value === 'log' ? '日志' : value).join('、')}</div>}
            <div className="acts"><button type="button" className="btn ink" onClick={showDelivery}>{review.report ? '查看报告' : '看改动'}</button>
              {canDecide && <><AcceptDelivery session={session} className="btn" disabled={busy} accept={manualConfirmation => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept', ...(manualConfirmation ? { manualConfirmation } : {}) }))}/>
              <button type="button" className="btn" onClick={() => { setFeedback(review.version); composer.reset(owner ? '@' + owner.name + ' ' : '', true); }}>要改…</button></>}</div></div></div></div>}
      </div></div>
      <div className="composer-wrap">{feedback !== undefined && <div className="hint">正在给成果 v{feedback} 提意见
        <button type="button" className="btn sm" disabled={busy} onClick={() => { setFeedback(undefined); setActionError(''); composer.reset(); }}>取消</button></div>}
        {questionKey && canAnswerQuestions(session) && <p className="question-reminder">请在问题卡片里提交回答。群消息只用来补充背景。</p>}
        <div className="composer group-composer">{composer.editor(send, feedback !== undefined)}
        {feedback !== undefined ? <p className="mention-audience">
          {comment.length > 2000 ? '退回意见不能超过 2000 字。' : '请写明需要修改的内容，提交后将退回当前交付。'}
          意见仅用于本轮返工。要建议长期规则，请另起一行写「项目约定：…」。
        </p> : composer.mentionIds.length > 0 && <p className="mention-audience">仅补充到当前任务，独立讨论请使用普通群聊</p>}
        <div className="cbar">{composer.button}{session.task.projectName && <span className="bind"><WorkspaceIcon name="folder" size={14}/>{session.task.projectName}</span>}<span className="grow" />
          <Voice enabled={speech} onText={composer.append} />
          {feedback !== undefined
            ? <button type="button" className="btn ink" disabled={!canSubmitFeedback} onClick={send}>提交退回意见</button>
            : <button type="button" className="send" title="发送（Enter）" aria-label="发送（Enter）" disabled={busy || !composer.text.trim()} onClick={send}><WorkspaceIcon name="send" size={19}/></button>}
        </div></div></div>
    </main>
  );
}

function Item({ item, employees, submittedAt }: { item: TeamTimelineItem; employees: V3Employee[]; submittedAt: string | null | undefined }) {
  const anchor = { 'data-task-id': item.taskId, tabIndex: -1 };
  if (item.actor.kind === 'user') return <div className="m me" {...anchor}><div className="bubble">{item.text}</div></div>;
  if (item.actor.kind === 'platform') return <div className="sys" {...anchor}>
    {item.kind==='failure' ? <details className="task-event"><summary>一次执行未成功 · 查看原因</summary>{item.text}</details>
      : item.kind==='status' && submittedAt && Date.parse(item.at) < Date.parse(submittedAt)
        ? <details className="task-event"><summary>交付前的动态 · {new Date(item.at).toLocaleTimeString('zh-CN')}</summary>{item.text}</details>
        : item.text.replace(/^⚡\s*/u,'')}
  </div>;
  const actor = item.actor;
  const employee = employeeOf(employees, actor.id) ?? { id: actor.id, name: actor.name, color: null };
  return <div className="m" {...anchor}><EmpAv employee={employee} lg /><div className="body"><div className="who">{employee.name}<small>{'skillLabel' in employee ? employee.skillLabel ?? '' : ''}</small></div><Markdown text={item.text} className="shell-answer" headingTag="h2" /></div></div>;
}

function changeSummary(session: V3Session, version: number): string {
  const delivery = session.deliveries.find((item) => item.version === version);
  if (delivery?.report) return 'conclusion' in delivery.report ? '已提交分析报告' : '已提交评审报告';
  const files = delivery?.codingArtifacts?.status === 'available' ? delivery.codingArtifacts.files : [];
  const add = files.reduce((n, file) => n + (file.additions ?? 0), 0), del = files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  const tests = proofOf(session)?.tests ?? [];
  const testResult = testSummary(tests);
  return [files.length ? `${files.length} 个文件 +${add} −${del}` : null, tests.length ? `${testResult.text}` : null,
    proofOf(session)?.rangeCheck === 'pass' ? '改动都在方案范围内' : proofOf(session)?.rangeCheck ? '有计划外改动' : null].filter(Boolean).join(' · ');
}

function memberIds(session: V3Session, employees: V3Employee[]): string[] {
  const ids = new Set<string>();
  if (session.task.employeeId) ids.add(session.task.employeeId);
  const card = session.session.taskCard;
  if (card) for (const id of [card.designEmployeeId, card.buildEmployeeId, card.reviewEmployeeId]) if (id) ids.add(id);
  const team = (session.session as unknown as { team?: { members?: Array<{ employeeId: string }> } }).team;
  for (const member of team?.members ?? []) ids.add(member.employeeId);
  return [...ids].filter((id) => employees.some((employee) => employee.id === id));
}

/* ===== 右侧：任务进度 ===== */

type StageKey = 'design' | 'plan' | 'dev' | 'check' | 'pr';
type StageState = 'pending' | 'run' | 'wait' | 'done';


/** 把现有工作项状态映射到五段：理解中=方案，计划公示=计划，执行=开发，验证=检查，待审/完成=实际交付物。 */
function stagesOf(session: V3Session): Record<StageKey, StageState> {
  const { state, waitReason } = session.task;
  if (session.session.taskCard?.stage === 'design') return { design: state === 'done' ? 'done' : state === 'review' ? 'wait' : 'run',
    plan: 'pending', dev: 'pending', check: 'pending', pr: 'pending' };
  const order: StageKey[] = ['design', 'plan', 'dev', 'check', 'pr'];
  const at: StageKey = state === 'understanding' || state === 'queued' ? 'design' : !session.plan ? 'design'
    : state === 'running' ? 'dev' : state === 'verifying' ? 'check' : state === 'review' || state === 'done' ? 'pr'
    : waitReason === 'gate' ? 'dev' : 'plan';
  const index = order.indexOf(at);
  const result = {} as Record<StageKey, StageState>;
  order.forEach((key, i) => {
    result[key] = state === 'done' ? 'done' : i < index ? 'done' : i > index ? 'pending'
      : state === 'waiting' || state === 'review' ? 'wait' : 'run';
  });
  if (session.plan && result.plan === 'pending') result.plan = 'done';
  return result;
}

type Focus = { kind: 'overview' } | { kind: 'lane'; id: string } | { kind: 'diff' } | { kind: 'person'; id: string } | { kind: 'ctx'; id: 'plan' | 'request' };

export function TaskRight({ group, employees, collapsed, onToggle, conversation = group }: { group: Group; conversation?: Group; employees: V3Employee[]; collapsed: boolean; onToggle: () => void }) {
  const { session, items, refresh } = group;
  const [focus, setFocus] = useState<Focus>(() => new URLSearchParams(location.hash.split('?')[1]).get('focus') === 'diff' ? { kind: 'diff' } : { kind: 'overview' });
  const [hist, setHist] = useState<Focus[]>([]);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = (next: Focus) => { setHist((h) => [...h, focus].slice(-10)); setFocus(next); if (collapsed) onToggle(); };
  useEffect(() => {
    const onFocus = (event: Event) => go((event as CustomEvent<Focus>).detail);
    window.addEventListener('sm-focus', onFocus);
    return () => window.removeEventListener('sm-focus', onFocus);
  });
  if (!session) return <section aria-label="任务详情" className={collapsed ? 'pane collapsed' : 'pane'}><div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button></div><div className="ph"><h2>任务</h2></div></section>;
  const stages = stagesOf(session);
  const readOnly = session.task.workKind === 'analysis' || session.task.workKind === 'review';
  const stageLabel = { design: session.session.taskCard?.stage === 'design' ? '方案' : '理解',
    plan: '计划', dev: readOnly ? '分析' : '开发', check: '检查', pr: deliveryLabel(session) };
  const order: StageKey[] = ['design', 'plan', 'dev', 'check', 'pr'];
  const pct = order.filter(key => stages[key] === 'done').length / order.length;
  const owner = employeeOf(employees, session.task.employeeId);
  const members = memberIds(session, employees).map((id) => employeeOf(employees, id)!).filter(Boolean);
  const gate = session.session.gates.find((item) => item.state === 'pending');
  const review = session.task.state === 'review' ? versionOf(session) : undefined;
  const canDecide = session.p1Features?.canDecideDelivery !== false;
  const canApprove = gate && (session.p1Features?.approvableGateIds?.includes(gate.id) ?? true);
  const designStage = session.session.taskCard?.stage === 'design';
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setActionError('');
    try { await fn(); refresh(); } catch (error) { setActionError(error instanceof Error ? error.message : '操作失败'); } finally { setBusy(false); }
  };
  const working = ['understanding', 'running', 'verifying'].includes(session.task.state);
  const need = gate ? { title: gate.summary.what, desc: [gate.summary.why, ...gate.summary.scope].join(' · '),
    acts: <>{canApprove && <button type="button" className="btn ink sm" disabled={busy} onClick={() => void act(() => api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }))}>批准</button>}
      <button type="button" className="btn sm" onClick={() => go({ kind: 'lane', id: session.task.id })}>看上下文</button></> }
    : review ? { title: designStage ? '设计方案 v' + review.version + ' 等你审阅' : (session.mr ? 'PR #' + session.mr.iid : '成果 v' + review.version) + ' 等你审阅',
      desc: designStage && review.report && 'conclusion' in review.report ? review.report.conclusion : changeSummary(session, review.version),
      acts: <>{!designStage && <button type="button" className="btn ink sm" onClick={() => go({ kind: 'diff' })}>{review?.report ? '查看报告' : '看改动'}</button>}
        {canDecide && <AcceptDelivery session={session} className={designStage ? 'btn ink sm' : 'btn sm'} label={designStage ? '确认方案' : '通过'} disabled={busy} accept={manualConfirmation => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept', ...(manualConfirmation ? { manualConfirmation } : {}) }))}/>}</> }
    : session.task.state==='waiting' && session.task.waitReason==='question' && session.questions.length ? { title: canAnswerQuestions(session) ? '有问题等你回答' : '等待负责人回答', desc: session.questions[0]?.prompt ?? '',
      acts: <button type="button" className="btn sm" onClick={()=>{
        if (conversation !== group) { location.hash=shellLink('/g/'+encodeURIComponent(session.task.id)); return; }
        if (matchMedia('(max-width: 900px)').matches) onToggle();
        const panel=group.thread.current?.querySelector<HTMLElement>('.task-questions');
        panel?.scrollIntoView({block:'start'});
        panel?.querySelector<HTMLButtonElement>('button:enabled')?.focus({preventScroll:true});
      }}>查看问题</button> } : null;
  const children = session.session.children ?? [];
  const split = session.session.parallel;
  const legacyLanes = children.length ? children.map((child) => ({ id: child.id, label: child.childKey, title: child.goal, state: child.state, waitReason: child.waitReason }))
    : [{ id: session.task.id, label: owner?.name ?? '执行', title: designStage ? '方案设计' : session.task.title, state: session.task.state, waitReason: session.task.waitReason }];
  const lanes = split?.lanes.length ? split.lanes.map(lane => ({ id: lane.childTaskId!, label: '@' + lane.key, title: lane.subject,
    state: lane.state, waitReason: children.find(child => child.id === lane.childTaskId)?.waitReason ?? null, employee: employeeOf(employees, lane.ownerEmployeeId),
    progress: lane.progress, step: lane.currentStep })) : legacyLanes.map(lane => ({ ...lane, employee: owner, progress: null, step: null }));
  const progress = currentProgress(session).at(-1);
  const latest = progress?.summary ?? '';
  const showMessage = (taskId: string) => {
    if (!conversation.jumpToLane(taskId)) {
      setActionError(conversation.earlier ? '当前页没有这一路的消息。请在群里加载更早的记录。' : '这一路还没有群消息，稍后再看。');
      return;
    }
    setActionError('');
    if (matchMedia('(max-width: 900px)').matches) onToggle();
  };
  const live = lanes.filter((lane) => ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(lane.state));
  const done = lanes.filter((lane) => lane.state === 'done');
  const activeOwners = new Set(live.filter(lane => ['understanding','running','verifying'].includes(lane.state)).map(lane => lane.employee?.id));
  const reviewerId = session.session.taskCard?.reviewEmployeeId;
  if (session.task.state === 'verifying' && progress?.type === 'team.review_started' && reviewerId) {
    activeOwners.delete(owner?.id);
    activeOwners.add(reviewerId);
  }
  const status = split?.state === 'conflict' ? '合并冲突，等待处理' : split?.state === 'paused' ? '并行开发已暂停'
    : designStage && session.task.state === 'done' ? (session.session.taskCard?.handoff?.state === 'paused' ? '转交开发已暂停' : '方案已确认')
    : session.task.state === 'done' ? '全部完成' : need ? '等待审阅或确认' : working ? '进行中' : session.task.state === 'failed' ? '执行失败' : '等待中';
  const title = focus.kind === 'overview' ? <h2>任务</h2> : <><button type="button" className="back" onClick={() => { setFocus(hist.at(-1) ?? { kind: 'overview' }); setHist((h) => h.slice(0, -1)); }}>{`‹ ${hist.length && hist.at(-1)!.kind !== 'overview' ? '返回' : '任务'}`}</button><h2 style={{ textAlign: 'right' }}>{focusLabel(focus, employees, lanes)}</h2></>;
  return (
    <section aria-label="任务详情" className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button>
        <div className="rail-ring"><Ring pct={pct} size={30} /></div>{need && <span className="rail-badge" title="有事等你">1</span>}
        <div className="rail-stack">{members.map((employee) => <span key={employee.id} className={activeOwners.has(employee.id) ? 'pulse' : ''}><EmpAv employee={employee} /></span>)}</div></div>
      <div className="ph">{title}<button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <div className="pb" role="region" aria-label={focusLabel(focus, employees, lanes) + '正文'} tabIndex={0}>
        {actionError && <div role="alert" className="tiny">{actionError}</div>}
        {focus.kind === 'overview' && <>
          <div className="sum"><Ring pct={Math.min(1, pct)} /><div className="grow"><div className="sum-t">{session.task.title}</div>
            <div className="sum-s">{status}</div></div>
            <div className="stack">{members.filter(e => activeOwners.has(e.id)).map(e => <span key={e.id} className="pulse"><EmpAv employee={e} /></span>)}</div></div>
          <div className="stepper">{order.map((key, i) => <span key={key} style={{ display: 'contents' }}>{i > 0 && <i className="sep" />}
            <button type="button" className={'step ' + stages[key]} title={stageLabel[key]} onClick={() => key === 'pr' || (key === 'check' && proofOf(session)) ? go({ kind: 'diff' }) : key === 'plan' ? go({ kind: 'ctx', id: 'plan' }) : go({ kind: 'lane', id: lanes[0]!.id })}>{stages[key] === 'done' ? '✓' : ''}{stageLabel[key]}</button></span>)}</div>
          {need && <><div className="grp-t">需要你</div><div className="need"><div className="need-h">{owner && <EmpAv employee={owner} />}<b>{need.title}</b></div><div className="need-d">{need.desc}</div>{need.acts && <div className="acts" style={{ marginTop: 8 }}>{need.acts}</div>}</div></>}
          {split && <div className="tip">{split.state === 'conflict' ? '合并冲突，已退回牵头员工处理' : split.state === 'paused' ? '并行开发已暂停' : `预计占用 ${split.lanes.length + 1} 个沙箱`}</div>}
          {live.length > 0 && <><div className="grp-t">正在进行 <span>{live.length}</span></div>{live.map((lane) => (
            <div key={lane.id} className={'live' + (lane.waitReason === 'gate' ? ' blocked' : '')} onClick={() => go({ kind: 'lane', id: lane.id })}>
              <div className="live-h" role="button" tabIndex={0} aria-label={lane.label + ' ' + lane.title + '，查看实况'}>{lane.employee && <EmpAv employee={lane.employee} />}<b className="mono">{lane.label}</b><span className="grow muted">{lane.title}</span>{lane.waitReason === 'gate' ? <span className="chip warn">等你</span> : lane.state === 'queued' ? <span className="chip">排队中</span> : lane.state === 'waiting' ? <span className="chip">等待中</span> : <Typing />}</div>
              <div className="live-now">{lane.step ?? (split ? lane.state === 'queued' ? '排队中' : '' : latest)}</div>
              {lane.progress && lane.progress.total > 0 && <>
                <div className="bar" role="progressbar" aria-label="分路进度" aria-valuenow={lane.progress.done} aria-valuemax={lane.progress.total}
                  aria-valuetext={lane.progress.done + '/' + lane.progress.total + ' 个计划阶段（员工报告）'}>
                  <i style={{ width: Math.round(lane.progress.done / lane.progress.total * 100) + '%' }} /></div>
                <div className="live-f"><span title="计划阶段进度来自员工报告，验证结果以平台复跑为准。">{lane.progress.done + '/' + lane.progress.total + ' 步'}</span>
                  <a role="button" tabIndex={0} aria-label={lane.label + ' 在群里看'} onClick={e => { e.stopPropagation(); showMessage(lane.id); }}>在群里看</a></div>
              </>}</div>))}</>}
          {group.tasks.length > 0 && <details className="done-g"><summary className="grp-t">团队任务 <span>{group.tasks.length}</span></summary>
            {group.tasks.map(task => {
              const employee = employees.find(row => row.id === task.ownerEmployeeId);
              return <div className="done-i" key={task.id}><b className="mono">{task.key}</b>{employee && <EmpAv employee={employee} />}
                <span className="grow">{task.subject}</span><span className="chip">{({ todo: '待开始', doing: '进行中', done: '已完成' })[task.state]}</span></div>;
            })}</details>}
          {done.length > 0 && <details className="done-g" open={!live.length}><summary className="grp-t">已完成 <span>{done.length}</span></summary>{done.map((lane) => (
            <div key={lane.id} className="done-i" role="button" tabIndex={0} onClick={() => go({ kind: 'lane', id: lane.id })}>{lane.employee && <EmpAv employee={lane.employee} />}<span className="grow">{lane.title}</span><span className="go">›</span></div>))}</details>}
          {session.session.taskCard?.stage === 'design' && <><div className="grp-t">接下来</div>
            {[[session.session.taskCard.buildEmployeeId, '开发'], [session.session.taskCard.reviewEmployeeId, '交叉检查']].map(([id, label]) => {
              const employee = id ? employeeOf(employees, id) : undefined;
              return employee && <div className="next-i" key={label}><EmpAv employee={employee} /><span>{employee.name + ' ' + label}</span></div>;
            })}</>}
          <div className="grp-t" style={{ marginTop: 22 }}>团队</div>
          <div className="team">{members.map((employee) => <button key={employee.id} type="button" className="mem" onClick={() => go({ kind: 'person', id: employee.id })}>
            <span className={activeOwners.has(employee.id) ? 'pulse' : ''}><EmpAv employee={employee} lg /></span><span className="mem-n">{employee.name}</span>
            <span className={'mem-s' + (activeOwners.has(employee.id) ? ' on' : '')}>{activeOwners.has(employee.id) ? '工作中' : '待命'}</span></button>)}</div>
          <div className="grp-t" style={{ marginTop: 16 }}>共享上下文 <span>{session.plan ? 2 : 1}</span></div>
          <div className="ctx-chips"><button type="button" className="cchip" onClick={() => go({ kind: 'ctx', id: 'request' })}>需求<small>{`${items.filter((item) => item.actor.kind === 'user').length} 条`}</small></button>
            {session.plan && <button type="button" className="cchip" onClick={() => go({ kind: 'ctx', id: 'plan' })}>计划<small>v{session.plan.version}</small></button>}</div>
          <div className="tip">群里的成员都能读到这些；每个人的记忆和知识是独立的，点头像查看。</div>
        </>}
        {focus.kind === 'lane' && <LaneDetail session={session} laneId={focus.id} />}
        {focus.kind === 'diff' && <DiffDetail key={session.task.id + '/' + session.task.deliveryVersion} session={session} onAccept={review && canDecide && !busy && !designStage ? manualConfirmation => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept', ...(manualConfirmation ? { manualConfirmation } : {}) })) : undefined} />}
        {focus.kind === 'person' && employeeOf(employees, focus.id) && <Profile employee={employeeOf(employees, focus.id)!} drill />}
        {focus.kind === 'ctx' && <div className="doc">{focus.id === 'plan' && session.plan ? <><b>{`计划 v${session.plan.version}`}</b><ul>{session.plan.stages.map((stage, i) => <li key={i}>{stage.name}{stage.detail ? `：${stage.detail}` : ''}</li>)}</ul>
          {session.plan.acceptance.length > 0 && <><b>验收</b><ul>{session.plan.acceptance.map((item, i) => <li key={i}>{item}</li>)}</ul></>}</>
          : <><b>需求</b><ul>{items.filter((item) => item.actor.kind === 'user').map((item) => <li key={item.id}>{item.text}</li>)}</ul></>}</div>}
      </div>
    </section>
  );
}

function focusLabel(focus: Focus, employees: V3Employee[], lanes: Array<{ id: string; label: string }>): string {
  if (focus.kind === 'lane') return `${lanes.find((lane) => lane.id === focus.id)?.label ?? ''} 实况`;
  if (focus.kind === 'diff') return '交付详情';
  if (focus.kind === 'person') return employeeOf(employees, focus.id)?.name ?? '';
  if (focus.kind === 'ctx') return focus.id === 'plan' ? '计划' : '需求';
  return '任务';
}

function LaneDetail({ session, laneId }: { session: V3Session; laneId: string }) {
  const [child, setChild] = useState<V3Session>();
  useEffect(() => {
    setChild(undefined);
    if (laneId === session.task.id) return;
    const controller = new AbortController();
    let request = 0;
    const refresh = () => {
      const latest = ++request;
      void api.session(laneId).then(value => {
        if (!controller.signal.aborted && request === latest) setChild(value);
      }).catch(() => { if (!controller.signal.aborted && request === latest) setChild(undefined); });
    };
    refresh();
    openSessionStream(laneId, refresh, () => undefined, controller.signal);
    return () => controller.abort();
  }, [laneId, session.task.id]);
  const current = laneId === session.task.id ? session : child?.task.id === laneId ? child : undefined;
  return current ? <WorkTerminal session={current} /> : <div className="muted">正在读取实况…</div>;
}

function DiffDetail({ session, onAccept }: { session: V3Session; onAccept?: ((confirmation?: ManualConfirmation) => void) | undefined }) {
  const [seen, setSeen] = useState<Record<string, boolean>>({});
  const delivery = versionOf(session);
  const report = currentReport(session);
  const artifacts = delivery?.codingArtifacts;
  if (report) return <div className="report-detail">
    {'conclusion' in report ? <AnalysisDetails report={report} /> : <>
      <h3>评审结论</h3><Markdown text={report.summary} className="shell-answer"/>
      {report.findings.map(item=><section key={item.id}><h3>{item.severity} · {item.title}</h3><p>{item.description}</p></section>)}
      {!!report.limitations.length && <><h3>评审限制</h3><p>{report.limitations.join('、')}</p></>}
    </>}
  </div>;
  if (!artifacts || artifacts.status !== 'available') return <div className="empty">提交成果后可以在这里逐行审阅。</div>;
  const patch = artifacts.patch.status === 'available' ? parsePatch(artifacts.patch.text) : [];
  const tests = proofOf(session)?.tests ?? [];
  const add = artifacts.files.reduce((n, file) => n + (file.additions ?? 0), 0), del = artifacts.files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  return <>
    <div className="pr-sum">{tests.length > 0 && <span className={'chip ' + (testSummary(tests).ok ? 'ok' : 'warn')}>{testSummary(tests).text}</span>}
      <span className="muted">{`${artifacts.files.length} 个文件 +${add} −${del}`}</span><span className="grow" /><span className="tiny">{`已看 ${Object.values(seen).filter(Boolean).length}/${patch.length}`}</span></div>
    <div className="files">{patch.map((file) => <span key={file.path} className={'fchip' + (seen[file.path] ? ' seen' : '')}>{seen[file.path] ? '✓ ' : ''}{file.path.split('/').pop()} <small>{`+${file.additions}${file.deletions ? ` −${file.deletions}` : ''}`}</small></span>)}</div>
    {patch.map((file) => (
      <details key={file.path} className="dfile" open={!seen[file.path]}>
        <summary className="fh"><span className="grow">{file.path}</span><small>{`+${file.additions}${file.deletions ? ` −${file.deletions}` : ''}`}</small>
          <label className="seen-t" onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={!!seen[file.path]} onChange={(event) => setSeen((s) => ({ ...s, [file.path]: event.target.checked }))} /> 已看</label></summary>
        {file.rows.filter((row) => row.kind !== 'hunk').map((row, i) => (
          <div key={i} className={'dl' + (row.kind === 'add' ? ' add' : row.kind === 'del' ? ' del' : '')}>
            <span className="n">{row.newLine ?? row.oldLine ?? ''}</span><span>{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span><span>{row.text}</span></div>))}
      </details>))}
    {onAccept && <div className="acts"><AcceptDelivery session={session} className="btn ink sm" disabled={false} accept={onAccept}/></div>}
  </>;
}
