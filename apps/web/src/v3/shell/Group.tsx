import { TaskBudget } from '../settings/WorkBudget';
import { TaskDesktop } from '../desktop/TaskDesktop';
import { WorkTrace, intakeOf } from './WorkTrace';
import { Question } from './ChatComposer';
import { readyForProject } from '../employee/assignments';
import { ReportFollowUp } from './ProjectDraft';
import { HandoffPrompt, myHandoff } from '../work/PendingHandoff';
import { OriginTag } from './ScenarioBoard';
import { AcceptDelivery } from '../work/ManualAcceptance';
import { reworkComment, type ManualConfirmation } from '@starmeta-ai/contracts/rd/browser';
import { emptyFeedback, feedbackFor, GrowthFeedback, type FeedbackDraft, type FeedbackFields } from '../work/GrowthFeedback';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { BlockingQuestions, canAnswerQuestions } from '../work/BlockingQuestions';
import { canApproveGate, focusGate, GateDecision, gateScope, pendingGate } from './GateDecision';
import './project-entry.css';
import './group-questions.css';
import './task-room.css';
import { RdApiError, post } from '../http';
import { Markdown, markdownText, TaskText } from '../Markdown';
import { DeliveryDetail } from './DeliveryDetail';
import { WatchTask } from '../assistant/Entry';
import { shellLink } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import { api, openSessionStream } from '../api';
import type { Project, V3Employee, V3Session } from '../types';
import { TeamRoom } from './TeamRoom';
import { shellApi, type TeamTimelineItem } from './api';
import { agentName, EmpAv, Ring, Typing } from './parts';
import { Profile } from './Profile';
import { excerpt, deliveryLabel, testSummary, currentRequest, deliveryFocus, deliveryProof, versionOf, meetingEvidence } from './evidence';
import { useGroupMentions } from './GroupMentions';
import { Voice } from './Voice';
import { currentProgress, WorkTerminal } from './WorkTerminal';
import { userStateLabelOf } from '../status';
import './task-overview.css';

/**
 * 任务群：主区是群时间线（需求、补充、计划、闸门、交付、评审、交接），右侧是任务进度与下钻。
 * 群里的“批准 / 通过”直接调用现有闸门与交付决定接口，权限与两人规则不变。
 */

export function useGroup(id: string, onTaskChanged: () => void) {
  const [session, setSession] = useState<V3Session>();
  const [items, setItems] = useState<TeamTimelineItem[]>([]);
  const [error, setError] = useState<string>();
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
        setItems([]); setEarlier(false); last.current = undefined;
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
  // Every entry point uses the displayed revision and invalidates the same inbox after success.
  const decide = async (result: {decision:'accept'; manualConfirmation?:ManualConfirmation} | ({decision:'reject'; comment:string} & FeedbackFields)) => {
    if (!session) return;
    const {id:taskId, version, deliveryVersion} = session.task;
    await api.decideDelivery(taskId, deliveryVersion, {expectedVersion:version, ...result});
    onTaskChanged();
  };
  const accept = (manualConfirmation?: ManualConfirmation) => decide({ decision:'accept', ...(manualConfirmation ? {manualConfirmation} : {}) });
  const reject = (comment: string, fields: FeedbackFields) => decide({ decision: 'reject', comment, ...fields });
  return { session, items, accept, reject, tasks: session?.session.team?.tasks ?? [], error, refresh, earlier, loadEarlier, timelineError, thread, jumpToLane };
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
    <dd><TaskText text={text}/></dd></Fragment>)}</dl>;
}

export function GroupMain({ projects, refreshChats, group, employees, meName, speech, onTaskChanged }: {
  projects: Project[]; refreshChats: () => void;
  speech: boolean; group: Group; employees: V3Employee[]; meName: string; onTaskChanged?: () => void;
}) {
  const { session, items, refresh } = group;
  const { thread } = group;
  const [busy, setBusy] = useState(false);
  const members = session ? memberIds(session, employees) : [];
  const participants = employees.filter(e => members.includes(e.id));
  const composer = useGroupMentions(participants.filter(e => !e.projectReadiness || readyForProject(e, session?.task.projectId)), 'task', busy || !session || Boolean(session?.task.groupDissolvedAt));
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState<{ taskId: string; version: number; draft: string; review: FeedbackDraft }>();
  const fields = feedback && feedbackFor(session, feedback.review);
  const comment = feedback === undefined ? '' : reworkComment(composer.text, participants.map(e => e.name));
  const canSubmitFeedback = !!fields && !!comment && comment.length <= 2000 && !busy;
  const [answerNote, setAnswerNote] = useState('');
  const [submittedGate, setSubmittedGate] = useState<string>();
  const questionKey = session?.task.state==='waiting' && session.task.waitReason==='question' && session.questions.length
    ? JSON.stringify([session.task.id, session.task.version, session.questions, canAnswerQuestions(session)]) : '';
  useEffect(() => { if (!answerNote) return; const timer=setTimeout(()=>setAnswerNote(''),4000); return ()=>clearTimeout(timer); }, [answerNote]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [items.at(-1)?.id, session?.task.state]);
  useEffect(() => {
    if (questionKey && thread.current) thread.current.querySelector('.task-questions')?.scrollIntoView({block:'start'});
  }, [questionKey,thread]);
  useEffect(() => {
    const locate = () => focusGate(thread.current);
    const fromRoute = () => {
      if (new URLSearchParams(location.hash.split('?')[1]).get('focus') === 'gate') locate();
    };
    fromRoute();
    window.addEventListener('hashchange', fromRoute);
    window.addEventListener('sm-locate-gate', locate);
    return () => {
      window.removeEventListener('hashchange', fromRoute);
      window.removeEventListener('sm-locate-gate', locate);
    };
  }, [session?.task.id, thread]);
  if (!session) return <main className="pane mainpane"><div className="thread"><div className="thread-inner"><div className="sys">{group.error ?? '正在读取任务群…'}</div></div></div></main>;
  const owner = employeeOf(employees, session.task.employeeId);
  const gate = pendingGate(session);
  const last = items.at(-1);
  const followsPlan = !answerNote && owner && last?.kind === 'plan' && last.taskId === session.task.id
    && last.actor.kind === 'employee' && last.actor.id === owner.id;
  const review = session.task.state === 'review' ? versionOf(session) : undefined;
  const request = review && currentRequest(session.mr, deliveryProof(session));
  const reviewFocus = review && deliveryFocus(session);
  const design = session.session.taskCard?.stage === 'design' ? session.session.taskCard : null;
  const readOnlyPreview = session.p1Features?.readOnlyPreview;
  const handoff = myHandoff(session);
  const reworked=new Map<string,number>();
  items.forEach((item,index)=>{
    if (item.taskId===session.task.id && item.supplement==='rework') reworked.set(item.text,index);
  });
  const canDecide = !handoff && !readOnlyPreview && session.p1Features?.canDecideDelivery !== false;
  const canMessage = !readOnlyPreview && session.p1Features?.canMessage !== false && !session.task.groupDissolvedAt && !session.task.archivedAt && !session.task.deletedAt;
  const failure = session.failure ?? session.task.failure;
  const report = versionOf(session)?.report;
  const showDelivery = () => window.dispatchEvent(new CustomEvent('sm-focus', { detail: { kind: 'diff' } }));
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setActionError(''); try { await fn(); refresh(); } catch (error) { setActionError(error instanceof Error ? error.message : '操作失败'); } finally { setBusy(false); } };
  const terminal = ['failed', 'done', 'partial', 'cancelled'].includes(session.task.state);
  const archiveTask = () => {
    if (!terminal || busy || !window.confirm('归档这个任务？任务记录和审计会保留，默认工作列表将不再显示。')) return;
    void act(() => api.archive(session.task.id, { expectedVersion: session.task.version }));
  };
  const deleteTask = () => {
    if (!terminal || busy || !window.confirm('删除这个任务？删除采用可审计软删除，工作记录和审计仍可回看。')) return;
    void act(async () => { await api.remove(session.task.id, { expectedVersion: session.task.version, confirm: true }); location.hash = shellLink('/'); });
  };
  const dissolve = () => {
    if (busy || session.task.groupDissolvedAt || !window.confirm('解散这个任务群？群时间线和审计会保留，之后不能再发送群消息。')) return;
    void act(async () => {
      await api.dissolveGroup(session.task.id, { expectedVersion: session.task.version });
      onTaskChanged?.();
    });
  };
  const decideGate = (decision: 'approve' | 'reject', note?: string) => {
    if (!gate || !canApproveGate(session, gate) || busy || submittedGate === gate.id) return;
    void act(async () => {
      try {
        await api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision, ...(note ? { note } : {}) });
      } catch (error) {
        if (error instanceof RdApiError && [401, 403, 404, 409].includes(error.status)) refresh();
        throw error;
      }
      setSubmittedGate(gate.id);
      setAnswerNote(decision === 'approve' ? '已批准本次变更' : '已拒绝本次变更');
      onTaskChanged?.();
    });
  };
  const startFeedback = (suggestion?:string) => {
    if (!review || feedback || busy || !canDecide) return;
    setFeedback({ taskId: session.task.id, version: review.version, draft: composer.text, review: emptyFeedback() });
    composer.reset(suggestion ?? (owner ? '@' + owner.name + ' ' : ''), true);
  };
  const finishFeedback = () => {
    setFeedback(undefined);
    setActionError('');
    composer.reset(feedback?.draft ?? '', true);
  };
  const send = () => {
    const text = composer.text.trim();
    if (readOnlyPreview || session.task.groupDissolvedAt || !text || busy) return;
    if (feedback !== undefined) {
      if (!canSubmitFeedback || !fields) return;
      if (!review || feedback.taskId !== session.task.id || feedback.version !== review.version || !canDecide) {
        setActionError('交付版本或审阅权限已变更，请取消后重新选择操作'); return;
      }
      void act(async () => { await group.reject(comment, fields); finishFeedback(); setAnswerNote('已退回。下一版交付后，请再验收。'); });
      return;
    }
    if (!canMessage || text.length>2000) return;
    void act(async () => {
      const response = await api.message(session.task.id, {expectedVersion:session.task.version,text});
      composer.reset();
      const change=response?.requires==='plan_upgrade';
      setAnswerNote(change ? '建议已记下，计划还没改。' : '已记为备注，只有群里能看到。');
    });
  };
  return (
    <main className="pane mainpane task-room">
      <div className="main-head">
        <div className="title">
          <div className="task-path">
            {session.task.projectName && <><span title={session.task.projectName}>{session.task.projectName}</span><i>/</i></>}
            任务群 <i>/</i> {session.task.publicNumber}
            <OriginTag sourceKind={session.session.sourceKind} triggerName={session.session.triggerName} target={session.task.target} />
          </div>
          <h1><b title={session.task.title}>{markdownText(session.task.title)}</b></h1>
        </div>
        <div className="task-tools">
          <span className="task-members" title={[meName, ...participants.map(e => e.name)].join('、')}>
            <WorkspaceIcon name="people"/> {members.length + 1} 位成员
          </span>
          <TeamRoom session={session} employees={employees} refresh={refresh}/>
          {!readOnlyPreview && <TaskBudget key={session.task.id} session={session} onSaved={refresh} />}
          {!readOnlyPreview && <WatchTask task={session.task} className="story-link"/>}
          <a className="story-link" href={shellLink('/brief/' + encodeURIComponent(session.task.id))}><WorkspaceIcon name="history"/> 工作回放</a>
          <button type="button" className="btn sm" disabled={busy || Boolean(session.task.groupDissolvedAt)} onClick={dissolve}>{session.task.groupDissolvedAt ? '群已解散' : '解散群组'}</button>
          {terminal && <><button type="button" className="btn sm" disabled={busy || Boolean(session.task.archivedAt)} onClick={archiveTask}>{session.task.archivedAt ? '已归档' : '归档任务'}</button>
            <button type="button" className="btn sm" disabled={busy || Boolean(session.task.deletedAt)} onClick={deleteTask}>{session.task.deletedAt ? '已删除' : '删除任务'}</button></>}
        </div>
      </div>
      {session.desktop && <TaskDesktop key={session.task.id} view={session.desktop} />}
      <div className="thread" ref={thread} role="region" aria-label="任务时间线" tabIndex={0}><div className="thread-inner">
        {session.task.analysisMode === 'code_only' && <div className="sys">未登记监控或日志系统 · 本次只基于代码分析</div>}
        {group.earlier && <button className="btn sm" onClick={() => void group.loadEarlier()}>加载更早</button>}
        {group.timelineError && <div role="alert" className="tiny">消息读取失败 <button className="btn sm" onClick={refresh}>重试</button></div>}
        {items.map((item,index) => <Fragment key={item.id}>
          <TimelineDay at={item.at} previous={items[index-1]?.at} />
          <Item item={item} intake={item.taskId===session.task.id && item.kind==='request' ? intakeOf(session.session) : undefined}
            employees={employees} submittedAt={review?.submittedAt}
            submitted={item.taskId===session.task.id && (reworked.get(item.text)??-1)>index}/>
          {item.taskId===session.task.id && (item.supplement==='pending_scope' || item.supplement==='note') && (reworked.get(item.text)??-1)<index && review && canDecide &&
            <div className="quick"><button type="button" disabled={busy||!!feedback}
              onClick={()=>startFeedback(item.text)}>用作 v{review.version} 退回意见</button></div>}
        </Fragment>)}
        {answerNote && <div className="task-receipt" role="status"><WorkspaceIcon name="task"/>{answerNote}</div>}
        {questionKey && <section className="task-questions" aria-label="任务澄清">
          <div className="task-questions-head">{owner && <EmpAv employee={owner}/>}
            <h2>{agentName(owner?.name ?? '员工')}需要确认 {session.questions.length} 个问题</h2>
          </div>
          <BlockingQuestions key={questionKey} session={session} refresh={refresh} notify={setAnswerNote}/>
        </section>}
        {gate && <div className={followsPlan ? 'm gate-message follows-plan' : 'm gate-message'}>{owner && <EmpAv employee={owner} lg />}<div className="body">
          {!followsPlan && <div className="who">{agentName(owner?.name ?? session.task.employeeName ?? '任务审批')}<small>{owner?.skillLabel}</small></div>}
          <GateDecision key={gate.id} gate={gate} session={session} busy={busy} submitted={submittedGate === gate.id} decide={decideGate} />
        </div></div>}
        {design && report && 'notRuledOut' in report && <div className="m">{owner && <EmpAv employee={owner} lg />}<div className="body">
          <div className="who">{owner && agentName(owner.name)}<small>{owner?.skillLabel || '方案设计'}</small></div>
          {review && canDecide && <div>{'方案 v' + review.version + ' 写好了，' + (meName === '我' ? '请你' : '@' + meName) + ' 看一下：'}</div>}
          <div className={'card' + (review ? ' attn' : '')}><h2>{'设计方案 v' + session.task.deliveryVersion} {session.task.state === 'done' && <span className="chip ok">已确认</span>}</h2>
            <DesignSummary report={report} />
            {report.unreadSystems.length > 0 && <div className="fi-s">{'未读取：' + report.unreadSystems.map(s => s === 'monitor' ? '监控' : s === 'log' ? '日志' : s).join('、')}</div>}
            {review && canDecide && <div className="acts"><AcceptDelivery session={session} className="btn ink" disabled={busy} label="确认方案" accept={manualConfirmation => void act(() => group.accept(manualConfirmation))}/>
              <button className="btn" disabled={busy || !!feedback} onClick={()=>startFeedback()}>提意见</button></div>}</div></div></div>}
        {design?.handoff?.state === 'paused' && <div className="sys">{'方案已确认，但还不能转交开发：' + ({ dispatch_denied: '派活权限已失效', employee_not_ready: '员工不可用', derive_failed: '创建开发工作项失败' }[design.handoff.pausedReason ?? ''] ?? '请查看工作项')}
          {session.p1Features?.canRetryDesignHandoff !== false && <div className="quick"><button disabled={busy} onClick={() => void act(() => post('/api/sessions/' + encodeURIComponent(session.task.id) + '/design-handoff/retry', {}))}>重新转交</button></div>}</div>}
        {design?.buildTaskId && <div className="sys"><a className="btn" href={shellLink('/g/' + design.buildTaskId)}>{design.continuedIn ? '已转交开发，进入 ' + design.continuedIn.publicNumber : '查看开发工作项'}</a></div>}
        {session.task.groupDissolvedAt && <div className="task-interrupted" role="status"><strong>任务群已解散</strong><p>群消息、工作记录和审计仍保留。若任务已结束，可继续归档或删除任务。</p></div>}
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
          <div className="sys report-actions"><button type="button" className="btn sm" onClick={showDelivery}>
            <WorkspaceIcon name="note" size={15}/>查看分析报告
          </button>
          <ReportFollowUp key={versionOf(session)?.reportHash} session={session} delivery={versionOf(session)}
            project={projects.find(p=>p.id===session.task.projectId)} refresh={refreshChats}/>
          </div>}
        {review && !design && owner && <div className="m"><EmpAv employee={owner} lg /><div className="body"><div className="who">{agentName(owner.name)}<small>{owner.skillLabel ?? ''}</small></div>
          <div>{canDecide ? (review.report ? '请看结论和依据，再决定是否通过。' : reviewFocus ? markdownText(reviewFocus) : '请按验收条件检查这版改动。') : '已提交，等负责人验收。'}</div>
          <div className="card blue submitted-work"><h2>{review.report ? ('conclusion' in review.report ? '分析报告' : '评审报告')+' · v'+review.version : request ? deliveryLabel(session)+' #'+request.iid : `成果 v${review.version}`}{!review.report && ' · '+markdownText(session.task.title)}</h2>
            {review.report && session.task.baseSha && <div className="tiny">本次检查的提交 <code title={session.task.baseSha}>{session.task.baseSha.slice(0,12)}</code></div>}
            {review.report ? <div className="report-preview">{excerpt(markdownText('conclusion' in review.report ? review.report.conclusion : review.report.summary), 156)}</div> :
              <div className="sub">{changeSummary(session,review.version)}</div>}
            {review.report && 'unreadSystems' in review.report && review.report.unreadSystems.length > 0 &&
              <div className="fi-s">{'未读取：' + review.report.unreadSystems.map(value => value === 'monitor' ? '监控' : value === 'log' ? '日志' : value).join('、')}</div>}
            <div className="acts"><button type="button" className="btn ink" onClick={showDelivery}>{review.report ? '查看报告' : '看改动'}</button>
              {canDecide && <><AcceptDelivery session={session} className="btn" disabled={busy} accept={manualConfirmation => void act(() => group.accept(manualConfirmation))}/>
              <button type="button" className="btn" disabled={busy || !!feedback} onClick={()=>startFeedback()}>要改…</button></>}</div></div></div></div>}
        {handoff && <HandoffPrompt key={handoff.id} taskId={session.task.id} handoff={handoff}
          reload={()=>{ refresh(); onTaskChanged?.(); }}/>}
      </div></div>
      {readOnlyPreview ? <div className="task-preview">只读预览 · 无法发送消息或提交决定</div> :
      !canMessage && !feedback ? <div className="task-preview">{session.task.groupDissolvedAt || session.task.archivedAt ? '任务群已关闭' :
        '仅项目负责人或当前任务负责人可以补充消息。'}</div> : <div className="composer-wrap">{feedback !== undefined && <div className="hint">正在给成果 v{feedback.version} 提意见
        <button type="button" className="btn sm" disabled={busy} onClick={finishFeedback}>取消</button></div>}
        {feedback && canDecide && feedback.taskId === session.task.id && feedback.version === review?.version &&
          <GrowthFeedback session={session} disabled={busy} draft={feedback.review}
            onChange={review => setFeedback({ ...feedback, review })} />}
        {questionKey && canAnswerQuestions(session) && <p className="question-reminder">请在问题卡片里回答。只发群消息不会提交答案。</p>}
        <div className="composer group-composer">{composer.editor(send, feedback !== undefined)}
        {!feedback && <p className="mention-audience">{composer.text.trim().length>2000 ? '补充内容不能超过 2000 字。' :
          composer.mentionIds.length ? '仅补充到当前任务，独立讨论请使用普通群聊。' :
          review && canDecide ? '发消息只会记下意见。要返工，请点「要改…」。' : '消息会留在群里。交付后，可以选一条作为退回意见。'}</p>}
        {feedback !== undefined && <p className="mention-audience">
          {comment.length > 2000 ? '退回意见不能超过 2000 字。' : '请写明需要修改的内容，提交后将退回当前交付。'}
          意见仅用于本轮返工。要建议长期规则，请另起一行写「项目约定：…」。
        </p>}
        <div className="cbar">{composer.button}{session.task.projectName && <span className="bind"><WorkspaceIcon name="folder" size={14}/>{session.task.projectName}</span>}<span className="grow" />
          <Voice enabled={speech} onText={composer.append} />
          {feedback !== undefined
            ? <button type="button" className="btn ink" disabled={!canSubmitFeedback} onClick={send}>提交退回意见</button>
            : <button type="button" className="send" title="发送（Enter）" aria-label="发送（Enter）" disabled={busy || !composer.text.trim() || composer.text.trim().length>2000} onClick={send}><WorkspaceIcon name="send" size={19}/></button>}
        </div></div></div>}
    </main>
  );
}

const messageTime = new Intl.DateTimeFormat('zh-CN', {hour:'2-digit',minute:'2-digit',hour12:false});
const messageDate = new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'long',day:'numeric'});

function TimelineDay({at, previous}: {at:string; previous:string | undefined}) {
  const time = new Date(at);
  if (!Number.isFinite(time.getTime()) || (previous && time.toDateString() === new Date(previous).toDateString())) return null;
  return <time className="task-day" dateTime={at}>{messageDate.format(time)}</time>;
}

function Item({ item, intake, employees, submittedAt, submitted }: { intake?: ReturnType<typeof intakeOf>; item: TeamTimelineItem; employees: V3Employee[]; submittedAt: string | null | undefined; submitted:boolean }) {
  const anchor = { 'data-task-id': item.taskId, tabIndex: -1 };
  const time = Number.isFinite(Date.parse(item.at)) && <time dateTime={item.at}>{messageTime.format(new Date(item.at))}</time>;
  if (item.actor.kind === 'user' && intake?.delegated) return <div className="intake-request" {...anchor}>
    <div className="task-byline"><WorkspaceIcon name="activity" size={16}/><b>SkyCoder 自动接单</b>Galaxy #{intake.issue}{time}</div>
    <Question text={item.text}/>
  </div>;
  if (item.actor.kind === 'user') return <div className="m me" {...anchor}>
    <div className="task-byline">{item.kind === 'request' ? '任务需求' : item.supplement==='note' ? (submitted?'备注 · 已提交返工':'已记备注') :
      item.supplement==='pending_scope' ? (submitted?'变更建议 · 已提交返工':'变更建议 · 尚未修改计划') :
      item.supplement==='rework' ? '已提交返工' : item.supplement==='approved_scope' ? '已确认调整范围' : null}{time}</div>
    <Question text={item.text}/>
  </div>;
  if (item.actor.kind === 'platform') return <div className="sys" {...anchor}>
    {item.kind==='failure' ? <details className="task-event"><summary>一次执行未成功 · 查看原因</summary><TaskText text={item.text}/></details>
      : item.kind==='status' && submittedAt && Date.parse(item.at) < Date.parse(submittedAt)
        ? <details className="task-event"><summary>交付前的动态 · {new Date(item.at).toLocaleTimeString('zh-CN')}</summary><TaskText text={item.text}/></details>
        : item.text.replace(/^⚡\s*/u,'')}
  </div>;
  const actor = item.actor;
  const employee = employeeOf(employees, actor.id) ?? { id: actor.id, name: actor.name, color: null };
  return <div className="m" {...anchor}><EmpAv employee={employee} lg /><div className="body">
    <div className="who">{agentName(employee.name)}{'skillLabel' in employee && employee.skillLabel && <small>{employee.skillLabel}</small>}{time}</div>
    <div className={item.kind === 'plan' ? 'task-plan' : undefined}>
      {item.kind === 'plan' && <WorkspaceIcon name="note" size={16}/>}
      <Markdown text={item.text} className="shell-answer" headingTag="h2" />
    </div>
  </div></div>;
}

function changeSummary(session: V3Session, version: number): string {
  const delivery = session.deliveries.find((item) => item.version === version);
  if (delivery?.report) return excerpt(markdownText('conclusion' in delivery.report ? delivery.report.conclusion : delivery.report.summary), 100);
  const files = delivery?.codingArtifacts?.status === 'available' ? delivery.codingArtifacts.files : [];
  const add = files.reduce((n, file) => n + (file.additions ?? 0), 0), del = files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  const proof = deliveryProof(session);
  const tests = proof?.tests ?? [];
  const testResult = testSummary(tests);
  return [files.length ? `${files.length} 个文件 +${add} −${del}` : null, tests.length ? `${testResult.text}` : null,
    proof?.rangeCheck === 'pass' ? '改动都在计划内' : proof?.rangeCheck ? '有计划外改动' : null].filter(Boolean).join(' · ');
}

function memberIds(session: V3Session, employees: V3Employee[]): string[] {
  const ids = new Set<string>();
  if (session.task.employeeId) ids.add(session.task.employeeId);
  const card = session.session.taskCard;
  if (card) for (const id of [card.designEmployeeId, card.buildEmployeeId, card.reviewEmployeeId]) if (id) ids.add(id);
  for (const member of session.session.team?.members ?? []) if (member.state !== 'left') ids.add(member.employeeId);
  return [...ids].filter((id) => employees.some((employee) => employee.id === id));
}

/* ===== 右侧：任务进度 ===== */

const stageOrder = ['design', 'plan', 'dev', 'check', 'pr'] as const;
type StageKey = typeof stageOrder[number];
const stageStatus = { pending: '未开始', run: '进行中', wait: '等待中', done: '已完成', partial: '部分完成', failed: '失败', stopped: '已停止', unknown: '无记录' };
type StageState = keyof typeof stageStatus;

/** 阶段跟随当前任务，避免用旧版验证记录点亮返工中的步骤。 */
function stagesOf(session: V3Session): Record<StageKey, StageState> {
  const { state, waitReason } = session.task;
  const result: Record<StageKey, StageState> = { design: 'pending', plan: 'pending', dev: 'pending', check: 'pending', pr: 'pending' };
  const current: StageState = state === 'waiting' || state === 'review' || state === 'queued' ? 'wait'
    : state === 'cancelled' ? 'stopped'
    : state === 'understanding' || state === 'running' || state === 'verifying' ? 'run' : state;
  if (session.session.taskCard?.stage === 'design') return { ...result, design: current };
  const checkFailed = state === 'failed' && (session.failure ?? session.task.failure)?.code === 'verification_failed';
  const at: StageKey = waitReason === 'gate' ? 'dev'
    : state === 'done' || state === 'partial' || state === 'review' || waitReason === 'publish' ? 'pr'
    : state === 'verifying' || checkFailed ? 'check' : waitReason === 'plan' ? 'plan'
    : state === 'running' || (session.plan && state !== 'understanding') ? 'dev' : 'design';
  for (const key of stageOrder) {
    if (key === at) { result[key] = current; break; }
    result[key] = 'done';
  }
  if (result.plan === 'done' && !session.plan) result.plan = 'unknown';
  if (result.check === 'done') {
    const proof = deliveryProof(session);
    result.check = !proof ? 'unknown' : proof.passed ? 'done' : 'failed';
  }
  return result;
}

function StageMark({ state }: { state: StageState }) {
  return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <circle cx="10" cy="10" r="7.25" />
    {state === 'done' && <path d="m6.8 10 2.1 2.1 4.3-4.3" />}
    {state === 'partial' && <path d="M10 5a5 5 0 0 0 0 10Z" fill="currentColor" stroke="none" />}
    {state === 'run' && <circle cx="10" cy="10" r="2.75" fill="currentColor" />}
    {state === 'wait' && <path d="M8.5 8v4m3-4v4" />}
    {state === 'failed' && <path d="m8 8 4 4m0-4-4 4" />}
    {state === 'stopped' && <path d="M8 8h4v4H8z" fill="currentColor" />}
    {state === 'unknown' && <path d="M8 10h4" />}
  </svg>;
}

type Focus = { kind: 'overview' } | { kind: 'lane'; id: string } | { kind: 'diff' } | { kind: 'person'; id: string } | { kind: 'ctx'; id: 'plan' | 'request' };

export function TaskRight({ group, employees, collapsed, onToggle, conversation = group, reviewLink }: { group: Group; conversation?: Group; employees: V3Employee[]; collapsed: boolean; onToggle: () => void; reviewLink: boolean }) {
  const { session, items, refresh } = group;
  const [focus, setFocus] = useState<Focus>({ kind: reviewLink ? 'diff' : 'overview' });
  const [hist, setHist] = useState<Focus[]>([]);
  useEffect(() => {
    setFocus({kind:reviewLink ? 'diff' : 'overview'});
    setHist([]);
  },[reviewLink]);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = (next: Focus) => { if (next.kind !== 'diff' || focus.kind !== 'diff') setHist((h) => [...h, focus].slice(-10)); setFocus(next); if (collapsed) onToggle(); };
  useEffect(() => {
    const onFocus = (event: Event) => go((event as CustomEvent<Focus>).detail);
    window.addEventListener('sm-focus', onFocus);
    return () => window.removeEventListener('sm-focus', onFocus);
  });
  if (!session) return <section aria-label="任务详情" className={collapsed ? 'pane collapsed' : 'pane'}><div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button></div><div className="ph"><h2>任务</h2></div></section>;
  const gate = pendingGate(session);
  const stages = stagesOf(session);
  const meetings = meetingEvidence(session);
  const readOnly = session.task.workKind === 'analysis' || session.task.workKind === 'review';
  const designStage = session.session.taskCard?.stage === 'design';
  const delivery = deliveryLabel(session);
  const stageLabel = { design: designStage ? '方案设计' : '理解需求', plan: '制定计划',
    dev: session.task.workKind === 'review' ? '代码评审' : readOnly ? '只读分析' : '开发',
    check: readOnly ? '报告校验' : '独立验证', pr: delivery === '交付' ? '交付验收' : delivery };
  const pct = stageOrder.filter(key => stages[key] === 'done').length / stageOrder.length;
  const owner = employeeOf(employees, session.task.employeeId);
  const members = memberIds(session, employees).map((id) => employeeOf(employees, id)!).filter(Boolean);
  const review = session.task.state === 'review' ? versionOf(session) : undefined;
  const request = review && currentRequest(session.mr, deliveryProof(session));
  const reviewFocus = review && deliveryFocus(session);
  const handoff = myHandoff(session);
  const canDecide = !handoff && !session.p1Features?.readOnlyPreview && session.p1Features?.canDecideDelivery !== false;
  const canApprove = gate && canApproveGate(session, gate);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setActionError('');
    try { await fn(); refresh(); } catch (error) { setActionError(error instanceof Error ? error.message : '操作失败'); } finally { setBusy(false); }
  };
  const need = handoff ? {title:'待接手',desc:handoff.sender.displayName+' 发起了交接，请先查看说明。',
    acts:<button type="button" className="btn sm" onClick={()=>{
      if (matchMedia('(max-width: 900px)').matches) onToggle();
      if (conversation !== group) { location.hash=shellLink('/g/'+encodeURIComponent(session.task.id)); return; }
      const details=group.thread.current?.querySelector<HTMLDetailsElement>('.brief-need details');
      if (details) { details.open=true; details.scrollIntoView({block:'center'}); }
    }}>查看交接</button>}
    : gate ? { title: gate.summary.what, desc: gateScope(gate).join(' · '),
    acts: <button type="button" className="btn sm gate-locate" onClick={() => {
      if (matchMedia('(max-width: 900px)').matches) onToggle();
      if (conversation !== group) location.hash = shellLink('/g/' + encodeURIComponent(session.task.id) + '?focus=gate');
      else focusGate(group.thread.current);
    }}>定位审批</button> }
    : review ? { title: (designStage ? '设计方案 v' + review.version : request ? deliveryLabel(session) + ' #' + request.iid : '成果 v' + review.version) + (canDecide ? ' 等你审阅' : ' 待审阅'),
      desc: reviewFocus ? markdownText(reviewFocus) : changeSummary(session, review.version),
      acts: <>{!designStage && <button type="button" className="btn ink sm" onClick={() => go({ kind: 'diff' })}>{review?.report ? '查看报告' : '看改动'}</button>}
        {canDecide && <AcceptDelivery session={session} className={designStage ? 'btn ink sm' : 'btn sm'} label={designStage ? '确认方案' : '通过'} disabled={busy} accept={manualConfirmation => void act(() => group.accept(manualConfirmation))}/>}</> }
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
    : [{ id: session.task.id, label: agentName(owner?.name ?? '执行'), title: designStage ? '方案设计' : session.task.title, state: session.task.state, waitReason: session.task.waitReason }];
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
  const { state, waitReason } = session.task;
  const myAction = handoff || (gate ? canApprove : review ? canDecide : !!need && canAnswerQuestions(session));
  const status = handoff ? '待接手' : split?.state === 'conflict' ? '合并冲突，等待处理' : split?.state === 'paused' ? '并行开发已暂停'
    : designStage && state === 'done' ? (session.session.taskCard?.handoff?.state === 'paused' ? '转交开发已暂停' : '方案已确认')
    : gate ? (canApprove ? '等你审批' : '等待审批') : state === 'cancelled' ? '已取消'
    : state === 'waiting' && waitReason !== 'publish' ? (waitReason === 'resource' ? '等待资源' : '等待确认')
    : userStateLabelOf(state, waitReason);
  const hasLanes = !!split?.lanes.length || children.length > 0;
  const openStage = (key: StageKey) => {
    if (key === 'pr' || (key === 'check' && deliveryProof(session))) go({ kind: 'diff' });
    else if (key === 'plan' && session.plan) go({ kind: 'ctx', id: 'plan' });
    else if (key === 'design' || key === 'plan') go({ kind: 'ctx', id: 'request' });
    else go({ kind: 'lane', id: lanes[0]?.id ?? session.task.id });
  };
  const title = focus.kind === 'overview' ? <h2>任务概览</h2> : <>
    <button type="button" className="back" onClick={() => {
      setFocus(hist.at(-1) ?? { kind: 'overview' });
      setHist((h) => h.slice(0, -1));
    }}>{hist.length && hist.at(-1)!.kind !== 'overview' ? '‹ 返回' : '‹ 任务'}</button>
    <h2>{focusLabel(focus, employees, lanes)}</h2>
  </>;
  return (
    <section aria-label="任务详情" className={'pane task-pane' + (focus.kind === 'diff' ? ' delivery-open' : '') + (collapsed ? ' collapsed' : '')}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}><WorkspaceIcon name="panel"/></button>
        <div className="rail-ring" title={status}><Ring pct={pct} size={30} /></div>
        {need && <span className="rail-badge" title={myAction ? '有事等你' : status}>1</span>}
        <div className="rail-stack">{members.map((employee) => <span key={employee.id} className={activeOwners.has(employee.id) ? 'pulse' : ''}><EmpAv employee={employee} /></span>)}</div></div>
      <div className="ph">{title}<button type="button" className="icon" title="收起" onClick={onToggle}><WorkspaceIcon name="panel"/></button></div>
      <div className="pb" role="region" aria-label={focusLabel(focus, employees, lanes) + '正文'} tabIndex={0}>
        {actionError && <div role="alert" className="tiny">{actionError}</div>}
        {focus.kind === 'overview' && <>
          <section className="task-block">
            {conversation !== group && <p className="task-ref">{session.task.publicNumber} · {markdownText(session.task.title)}</p>}
            <h3>执行进度 <small role="status">{status}</small></h3>
            <ol className="task-progress">
              {stageOrder.map(key => {
                const stage = stages[key];
                const locate = gate && key === (designStage ? 'design' : 'dev');
                return <li key={key} data-stage={stage} aria-current={stage === 'run' || stage === 'wait' ? 'step' : undefined}>
                  <button type="button" className="stage-link" aria-label={stageLabel[key] + '，' + stageStatus[stage]} onClick={() => openStage(key)}>
                    <StageMark state={stage}/>{stageLabel[key]}
                  </button>
                  {locate && need && <span title={[need.title, need.desc].filter(Boolean).join(' · ')}>{need.acts}</span>}
                  {stage === 'unknown' && <small>无记录</small>}
                </li>;
              })}
            </ol>
            {need && !gate && <div className="task-decision">
              <b>{need.title}</b>
              {need.desc && <TaskText text={need.desc}/>}
              <div className="acts">{need.acts}</div>
            </div>}
          </section>
          <WorkTrace v={session}/>
          <section className="task-block">
            <h3>本次工作</h3>
            <button type="button" className="task-row" onClick={() => go({ kind: 'ctx', id: 'request' })}>
              <WorkspaceIcon name="note"/>需求说明 <small>{items.filter(item => item.actor.kind === 'user').length} 条</small>
            </button>
            {session.plan && <button type="button" className="task-row" onClick={() => go({ kind: 'ctx', id: 'plan' })}>
              <WorkspaceIcon name="task"/>{readOnly ? '工作计划' : '开发计划'} <small>v{session.plan.version}</small>
            </button>}
            {!!meetings.length && <details className="task-list">
              <summary className="task-row"><WorkspaceIcon name="note"/>开工时检索到的项目纪要 <small>{meetings.length} 段</small></summary>
              {meetings.map(hit => <div className="task-ref" key={hit.id}>
                <a className="v3-md-link" href={hit.href}>{hit.title}</a>
                <TaskText text={hit.text}/>
              </div>)}
            </details>}
            <button type="button" className="task-row" aria-label={hasLanes ? '主任务沙箱记录' : '沙箱记录，查看实况'}
              onClick={() => go({ kind: 'lane', id: session.task.id })}>
              <WorkspaceIcon name="terminal"/>{hasLanes ? '主任务沙箱记录' : '沙箱记录'}
            </button>
            {!hasLanes && live.length > 0 && latest && (state === 'waiting'
              ? <details className="task-recent"><summary>上次进展</summary><div className="live-now">{latest}</div></details>
              : <div className="live-now">{latest}</div>)}
            {group.tasks.length > 0 && <details className="task-list">
              <summary className="task-row"><WorkspaceIcon name="activity"/>团队任务 <small>{group.tasks.length}</small></summary>
              {group.tasks.map(task => {
                const employee = employees.find(row => row.id === task.ownerEmployeeId);
                return <div className="done-i" key={task.id}><b className="mono">{task.key}</b>{employee && <EmpAv employee={employee} />}
                  <span className="grow" title={task.subject}>{markdownText(task.subject)}</span><span className="chip">{({ todo: '待开始', doing: '进行中', done: '已完成' })[task.state]}</span></div>;
              })}
            </details>}
          </section>
          {(hasLanes || split) && <section className="task-block">
            <h3>任务分工</h3>
            {split && <div className="tip">{split.state === 'conflict' ? '合并冲突，已退回牵头员工处理' : split.state === 'paused' ? '并行开发已暂停' : `预计占用 ${split.lanes.length + 1} 个沙箱`}</div>}
            {hasLanes && lanes.filter(lane => lane.state !== 'done').map(lane => (
              <div key={lane.id ?? lane.label} className="live">
                <button type="button" className="lane-overview" disabled={!lane.id} onClick={() => go({ kind: 'lane', id: lane.id })}
                  aria-label={lane.label + ' ' + lane.title + (lane.id ? '，查看实况' : '')}>
                  <span className="live-h">{lane.employee && <EmpAv employee={lane.employee} />}<b className="mono">{lane.label}</b>
                    <span className="grow muted" title={lane.title}>{markdownText(lane.title)}</span>
                    {lane.waitReason === 'gate' ? <span className="chip warn">待审批</span>
                      : lane.state === 'waiting' ? <span className="chip">等待中</span>
                      : lane.state === 'running' ? <Typing /> : <span className="chip">{userStateLabelOf(lane.state, lane.waitReason)}</span>}
                  </span>
                  {(lane.step || (!split && latest)) && <span className="live-now">{lane.step ?? latest}</span>}
                </button>
                {lane.progress && lane.progress.total > 0 && <>
                  <div className="bar" role="progressbar" aria-label="分路进度" aria-valuenow={lane.progress.done} aria-valuemax={lane.progress.total}
                    aria-valuetext={lane.progress.done + '/' + lane.progress.total + ' 个计划阶段（员工报告）'}>
                    <i style={{ width: Math.round(lane.progress.done / lane.progress.total * 100) + '%' }} /></div>
                  <div className="live-f"><span title="计划阶段进度来自员工报告，验证结果以平台复跑为准。">{lane.progress.done + '/' + lane.progress.total + ' 步'}</span>
                    {lane.id && <button type="button" aria-label={lane.label + ' 在群里看'} onClick={() => showMessage(lane.id)}>在群里看</button>}</div>
                </>}
              </div>))}
            {hasLanes && done.length > 0 && <details className="done-g" open={!live.length}><summary className="grp-t">已完成 <span>{done.length}</span></summary>{done.map(lane => (
              <button key={lane.id ?? lane.label} className="task-row" type="button" disabled={!lane.id} onClick={() => go({ kind: 'lane', id: lane.id })}>
                {lane.employee && <EmpAv employee={lane.employee} />}{markdownText(lane.title)}
              </button>))}
            </details>}
          </section>}
          {members.length > 0 && <section className="task-block">
            <h3>协作员工 <small>{members.length}</small></h3>
            {members.map(employee => {
              const active = activeOwners.has(employee.id);
              return <button key={employee.id} type="button" className="task-person" onClick={() => go({ kind: 'person', id: employee.id })}>
                <EmpAv employee={employee}/><span>{agentName(employee.name)}</span>
                <small className={active ? 'is-working' : undefined}>{active ? '工作中' : '待命'}</small>
              </button>;
            })}
            {designStage && <>
              {[[session.session.taskCard?.buildEmployeeId, '开发'], [session.session.taskCard?.reviewEmployeeId, '交叉检查']].map(([id, label]) => {
                const employee = id ? employeeOf(employees, id) : undefined;
                return employee && <div className="next-i" key={label}>接下来由{agentName(employee.name)}负责{label}</div>;
              })}
            </>}
            <div className="tip">群成员都能看到任务资料。点员工头像，可以查看这位员工的记忆和知识。</div>
          </section>}
        </>}
        {focus.kind === 'lane' && <LaneDetail session={session} laneId={focus.id} />}
        {focus.kind === 'diff' && <>
          <DeliveryDetail key={session.task.id + '/' + session.task.deliveryVersion} session={session}
            onAccept={review && canDecide && !busy && !designStage ? manualConfirmation => void act(async () => {
              await group.accept(manualConfirmation);
              if (matchMedia('(max-width: 900px)').matches) onToggle();
            }) : undefined}/>
          <button type="button" className="btn sm detail-return" onClick={onToggle}>回到任务群</button>
        </>}
        {focus.kind === 'person' && employeeOf(employees, focus.id) && <Profile employee={employeeOf(employees, focus.id)!} drill />}
        {focus.kind === 'ctx' && <div className="doc">{focus.id === 'plan' && session.plan ? <><b>{`计划 v${session.plan.version}`}</b><ul>{session.plan.stages.map((stage, i) => <li key={i}><strong>{markdownText(stage.name)}</strong>{stage.detail && <TaskText text={stage.detail}/>}</li>)}</ul>
          {session.plan.acceptance.length > 0 && <><b>验收</b><ul>{session.plan.acceptance.map((item, i) => <li key={i}><TaskText text={item}/></li>)}</ul></>}</>
          : <><b>需求</b><ul>{items.filter((item) => item.actor.kind === 'user').map((item) => <li key={item.id}><TaskText text={item.text}/></li>)}</ul></>}</div>}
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
