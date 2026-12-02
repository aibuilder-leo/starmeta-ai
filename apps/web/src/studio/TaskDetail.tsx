import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { openTaskStream, post, rd, type StreamState } from './api';
import { DeliveryPanel, EvidencePanel } from './DeliveryPanel';
import { CodingArtifactsPanel } from './CodingArtifactsPanel';
import { Avatar, Icon } from './Icons';
import type { Delivery, Plan, TaskView } from './types';
import { DELIVERY_LABEL, errorText, go, lines, taskLabel, useAction } from './ui';
import './TaskDetail.css';

function TaskMessage({ name, employeeId, owner = false, children }: { name: string; employeeId?: string; owner?: boolean; children: ReactNode }) {
  return <article className={`rd-task-message${owner ? ' rd-task-message-owner' : ''}`}>
    {!owner && <Avatar name={name} employeeId={employeeId} small />}
    <div className="rd-task-message-content"><div className="rd-task-message-who">{name}</div><div className="rd-task-message-body">{children}</div></div>
  </article>;
}

function focusSection(id: string) {
  const section = document.getElementById(id);
  if (section instanceof HTMLDetailsElement) section.open = true;
  section?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  section?.focus({ preventScroll: true });
}

function TaskNote({ note }: { note: NonNullable<TaskView['notes']>[number] }) {
  if (note.kind === 'source_report') {
    try {
      const source = JSON.parse(note.text) as { taskId?: unknown; deliveryVersion?: unknown };
      if (typeof source.taskId === 'string' && typeof source.deliveryVersion === 'number') {
        const taskId = source.taskId;
        return <div className="rd-task-source-report"><span>本任务引用评审报告 v{source.deliveryVersion}</span><button className="rd-btn-secondary" type="button" onClick={() => go(`/studio/tasks/${encodeURIComponent(taskId)}`)}>查看来源任务</button></div>;
      }
    } catch { /* Older saved references remain visible as their original input. */ }
  }
  const labels: Record<string, string> = { note: '补充说明', review: '验收与返工意见', pending_scope: '待确认的范围补充', approved_scope: '已确认的范围补充', rework: '返工要求', scope_upgrade: '范围调整', answer: '澄清回答', source_report: '关联报告资料' };
  return <TaskMessage name={`你 · ${labels[note.kind ?? ''] ?? '已保存的补充'}`} owner><p className="rd-preserve">{note.text}</p></TaskMessage>;
}

export function TaskDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [view, setView] = useState<TaskView | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  const [acceptance, setAcceptance] = useState('');
  const [paths, setPaths] = useState('');
  const [delivery, setDelivery] = useState('diff');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [upgradeNote, setUpgradeNote] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rejectComment, setRejectComment] = useState('');
  const [expand, setExpand] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [draftConflict, setDraftConflict] = useState(false);
  const loadSequence = useRef(0);
  const draft = useRef<{ dirty: boolean; planId: string | null }>({ dirty: false, planId: null });
  const action = useAction();
  const syncPlan = useCallback((plan: Plan | null) => {
    setAcceptance(plan?.acceptance.join('\n') ?? ''); setPaths(plan?.allowedPaths.join('\n') ?? ''); setDelivery(plan?.delivery ?? 'diff');
    draft.current = { dirty: false, planId: plan?.id ?? null }; setDraftConflict(false);
  }, []);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const data = await rd<TaskView>(`/api/tasks/${encodeURIComponent(id)}`);
    if (sequence !== loadSequence.current) return;
    setView((old) => old && old.task.version > data.task.version ? old : data);
    if (!draft.current.dirty) syncPlan(data.plan);
    else if (draft.current.planId !== data.plan?.id) setDraftConflict(true);
    setAnswers((previous) => Object.fromEntries(data.questions.map((question) => [question.id, previous[question.id] ?? data.answers.find((answer) => answer.questionId === question.id)?.optionId ?? question.options.find((option) => option.recommended)?.id ?? question.options[0]?.id ?? ''])));
  }, [id, syncPlan]);
  useEffect(() => { void load().catch((err: unknown) => action.setError(errorText(err))); }, [load, action.setError]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    openTaskStream(id, () => {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void load().then(onChanged).catch((err: unknown) => action.setError(errorText(err))); }, 100);
    }, controller.signal, setStream);
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [id, load, onChanged, action.setError]);
  if (!view) return <p role="status">{action.error ?? '加载任务…'}</p>;
  const { task } = view;
  const review = task.kind === 'review';
  const waitingPlan = task.state === 'waiting' && task.waitReason === 'plan';
  const waitingQuestion = task.state === 'waiting' && task.waitReason === 'question';
  const terminal = ['done', 'partial', 'cancelled'].includes(task.state);
  const allowed = (name: string, fallback: boolean) => view.allowedActions ? view.allowedActions.includes(name) : fallback;
  const histories: Delivery[] = view.deliveries ?? (task.deliveryVersion > 0 ? [{ version: task.deliveryVersion, kind: review ? 'report' : view.plan?.delivery ?? 'diff', status: task.state, report: view.report, evidence: view.evidence, mr: view.mr }] : []);
  const selected = histories.find((item) => item.version === selectedVersion) ?? histories.find((item) => item.version === task.deliveryVersion) ?? histories.at(-1);
  const currentDelivery = selected?.version === task.deliveryVersion;
  const unpublishedEvidence = !review && view.evidence && !histories.some((item) =>
    item.evidence && (item.evidence.id && view.evidence?.id ? item.evidence.id === view.evidence.id
      : item.evidence.commitSha === view.evidence?.commitSha && item.evidence.baseSha === view.evidence.baseSha &&
        (view.evidence.deliveryVersion === undefined || item.version === view.evidence.deliveryVersion))) ? view.evidence : null;
  const verificationName = `${task.publicNumber}-verification-${unpublishedEvidence?.id ?? unpublishedEvidence?.deliveryVersion ?? unpublishedEvidence?.commitSha.slice(0, 12)}`;
  const refresh = async () => { await load(); onChanged(); };
  const run = (suffix: string, body: Record<string, unknown>) => action.run(async () => { const result = await post<TaskView>(`/api/tasks/${task.id}/${suffix}`, body); await refresh(); return result; });
  const planBody = { expectedVersion: task.version, acceptance: lines(acceptance), allowedPaths: review ? [] : lines(paths), delivery: review ? 'report' : delivery };
  const savePlan = (start: boolean) => action.run(async () => {
    const saved = await post<TaskView>(`/api/tasks/${task.id}/plan`, planBody);
    syncPlan(saved.plan);
    if (start && saved.plan) await post(`/api/tasks/${task.id}/start`, { expectedVersion: saved.task.version, planVersionId: saved.plan.id });
    await refresh();
  });
  const sendNote = (upgrade = false) => action.run(async () => {
    const text = upgrade ? upgradeNote : note;
    if (!text?.trim()) return;
    const result = await post<TaskView & { requires?: string; decision?: string }>(`/api/tasks/${task.id}/messages`, { expectedVersion: task.version, text, ...(upgrade ? { upgrade: true } : {}) });
    if (result.requires === 'plan_upgrade' || result.decision === 'requires_plan_upgrade') { setUpgradeNote(text); setNotice('这条补充需要更新计划。确认更新后，需再次核对计划才能执行。'); }
    else { setUpgradeNote(null); setNote(''); setNotice(upgrade ? '已请求更新计划，请核对新的范围。' : '补充已保存，将随任务上下文提供给员工。'); }
    await refresh();
  });
  const employeeName = task.employeeName ?? '数字员工';
  const stageNames = ['理解范围', '确认计划', review ? '只读评审' : '执行任务', review ? '核验证据' : '验证交付', '人工验收'];
  const currentStage = task.state === 'understanding' || waitingQuestion ? 0 : waitingPlan ? 1
    : task.state === 'running' ? 2 : task.state === 'verifying' ? 3 : ['review', 'done', 'partial'].includes(task.state) ? 4 : -1;
  const statusKind = ['failed', 'cancelled', 'stopped'].includes(task.state) ? 'bad' : task.state === 'done' ? 'ok' : task.state === 'review' ? 'review' : ['waiting', 'partial'].includes(task.state) ? 'wait' : undefined;
  const locationLabel = ({ local: '本机', cloud: '云端', handoff: '接力中' } as Record<string, string>)[task.location] ?? task.location;
  const firstPlan = view.timeline.findIndex((item) => item.type === 'plan.drafted');
  const understandingEvents = firstPlan >= 0 ? view.timeline.slice(0, firstPlan + 1) : !view.plan && (task.state === 'understanding' || waitingQuestion) ? view.timeline : [];
  const executionEvents = firstPlan >= 0 ? view.timeline.slice(firstPlan + 1) : understandingEvents.length ? [] : view.timeline;
  const answeredQuestions = view.questions.flatMap((question) => {
    const answer = view.answers.find((item) => item.questionId === question.id);
    const option = question.options.find((item) => item.id === answer?.optionId);
    return option ? [{ id: question.id, prompt: question.prompt, answer: option.label }] : [];
  });
  const formatDuration = (ms: number) => ms >= 3_600_000 ? `${Math.round(ms / 360_000) / 10} 小时` : ms >= 60_000 ? `${Math.round(ms / 6000) / 10} 分钟` : `${Math.round(ms / 1000)} 秒`;
  const renderEvents = (events: TaskView['timeline']) => <ol className="rd-task-event-list">{events.map((item) => <li key={item.eventId}><span className="rd-task-event-dot" aria-hidden="true" /><span>{item.summary}</span></li>)}</ol>;
  return <div className="rd-task-layout">
    <section className="rd-task-conversation" aria-label="任务讨论">
      <div className="rd-task-scroll">
        <header className="rd-task-header">
          <div className="rd-task-title-row"><div><h1>{task.title}</h1></div><span className="rd-tag rd-task-status" data-kind={statusKind}>{taskLabel(task)}</span></div>
          <div className="rd-task-location"><span className="rd-tag">运行位置：{locationLabel}</span>{task.configuration?.simulated && <span className="rd-tag" data-kind="wait">模拟环境</span>}<span className="rd-task-live" data-connected={stream === 'connected'} role="status">{({ connecting: '连接进度更新…', connected: '进度实时更新中', reconnecting: '连接中断，正在续传…' })[stream]}</span>
            <div className="rd-task-actions">
            {allowed('pause', ['understanding', 'running', 'verifying'].includes(task.state)) && <button className="rd-btn-secondary" type="button" disabled={action.pending} onClick={() => void run('stop', { expectedVersion: task.version, intent: 'pause' })}>暂停</button>}
            {allowed('resume', task.state === 'stopped' || (task.state === 'waiting' && task.waitReason === 'resource')) && <button className="rd-btn" type="button" disabled={action.pending} onClick={() => void run('resume', { expectedVersion: task.version })}>继续</button>}
            {allowed('retry', task.state === 'failed') && <button className="rd-btn" type="button" disabled={action.pending} onClick={() => void run('retry', { expectedVersion: task.version })}>重试任务</button>}
            <button className="rd-btn-secondary rd-task-refresh" type="button" disabled={action.pending} onClick={() => void action.run(refresh)}>刷新任务</button>
            {allowed('cancel', !terminal) && <button className="rd-btn-danger" type="button" disabled={action.pending} onClick={() => { if (window.confirm(review ? '取消后不能恢复评审，已生成的报告会保留。' : '取消后不能恢复执行，已产生的交付会保留。')) void run('stop', { expectedVersion: task.version, intent: 'cancel' }); }}>取消任务</button>}
          </div>
          </div>
          <div className="rd-task-meta"><span className="rd-task-number">{task.publicNumber}</span><span className="rd-task-person"><Avatar name={employeeName} employeeId={task.employeeId} small />负责 {employeeName}</span><span>{review ? '只读评审' : '编码任务'}</span>{task.projectName && <span>项目 {task.projectName}</span>}<span>计划 v{task.planVersion ?? '—'} · 交付 v{task.deliveryVersion}</span><span className="rd-task-authorization">授权：{review ? '读取固定基线 · 交付评审报告' : view.plan && view.plan.status !== 'draft' ? `${view.plan.allowedPaths.length ? '按计划限定路径修改' : '写入范围待确认'} · ${DELIVERY_LABEL[view.plan.delivery] ?? view.plan.delivery}` : '等待确认执行计划'}</span></div>
          <ol className="rd-task-stage-strip" aria-label="任务阶段">{stageNames.map((name, index) => <li key={name} data-state={index < currentStage || task.state === 'done' ? 'done' : index === currentStage ? 'current' : 'pending'} aria-current={index === currentStage && task.state !== 'done' ? 'step' : undefined}>{name}</li>)}</ol>
        </header>
        {view.failure && <div className="rd-task-failure" role="alert"><strong>{view.failure.message}</strong><p>{view.failure.code}{view.failure.recoveryAction ? ` · ${view.failure.recoveryAction}` : ''}</p></div>}
        <div className="rd-task-thread">
          <TaskMessage name="你 · 任务目标" owner><p className="rd-preserve">{task.goal}</p></TaskMessage>
          {(understandingEvents.length > 0 || !view.plan) && <TaskMessage name={employeeName} employeeId={task.employeeId}>
            {understandingEvents.length > 0 && <details className="rd-task-tools" open={task.state === 'understanding'}><summary><span>{task.state === 'understanding' ? '正在理解任务' : '任务理解记录'}</span><small>{understandingEvents.length} 条记录</small></summary>{renderEvents(understandingEvents)}</details>}
            {!view.plan && <p className="rd-muted">{task.state === 'understanding' ? '正在理解目标，计划将在生成后显示。' : waitingQuestion ? '需要先澄清以下问题，再整理计划。' : '尚无已保存的计划。'}</p>}
          </TaskMessage>}
          {waitingQuestion && <TaskMessage name={employeeName} employeeId={task.employeeId}><section className="rd-task-question-card" id="rd-task-questions" tabIndex={-1}><div className="rd-task-section-heading"><h2>需要澄清</h2><span className="rd-tag" data-kind="wait">{view.questions.length} 个问题</span></div><fieldset disabled={action.pending} className="rd-form-group">{view.questions.map((question, index) => <fieldset className="rd-task-question" key={question.id}><legend><span className="rd-task-question-index">{index + 1} / {view.questions.length}</span>{question.prompt}</legend>{question.options.map((option) => <label key={option.id} className="rd-task-option" data-selected={answers[question.id] === option.id}><input type="radio" name={question.id} checked={answers[question.id] === option.id} onChange={() => setAnswers({ ...answers, [question.id]: option.id })} /><span>{option.label}</span>{option.recommended && <span className="rd-tag" data-kind="ok">推荐</span>}</label>)}</fieldset>)}
            <div className="rd-task-card-actions"><button className="rd-btn-secondary" type="button" onClick={() => void run('answers', { expectedVersion: task.version, answers: view.questions.map((question) => ({ questionId: question.id, optionId: question.options.find((option) => option.recommended)?.id ?? question.options[0]?.id })) })}>都按推荐</button><button className="rd-btn" type="button" onClick={() => void run('answers', { expectedVersion: task.version, answers: view.questions.map((question) => ({ questionId: question.id, optionId: answers[question.id] })) })}>提交回答</button></div>
          </fieldset></section></TaskMessage>}
          {answeredQuestions.length > 0 && <TaskMessage name="你 · 已保存的回答" owner><dl className="rd-task-answer-list">{answeredQuestions.map((item) => <div key={item.id}><dt>{item.prompt}</dt><dd>{item.answer}</dd></div>)}</dl></TaskMessage>}
          {view.plan && <TaskMessage name={employeeName} employeeId={task.employeeId}><details className="rd-task-plan" data-pending={waitingPlan} id="rd-task-plan" tabIndex={-1} open={waitingPlan || view.plan.status === 'draft'}>
            <summary className="rd-task-plan-heading"><h2 className="rd-grow">{review ? '评审计划' : '执行计划'}<span className="rd-task-caption">{view.plan.stages.length} 个阶段 · {view.plan.acceptance.length} 项验收条件</span></h2><span className="rd-tag" data-kind={waitingPlan ? 'wait' : undefined}>{waitingPlan ? '待你确认' : view.plan.status === 'draft' ? '草稿' : '已锁定'} · v{view.plan.version}</span><Icon name="chevron" size={14} /></summary>
            <div className="rd-task-plan-body">
            <p className="rd-preserve rd-task-plan-goal">{view.plan.goal}</p>
            <ol className="rd-task-plan-stages">{view.plan.stages.map((stage, index) => <li key={index}><span className="rd-task-plan-index" aria-hidden="true">{index + 1}</span><div><strong>{stage.name}</strong><p>{stage.detail}</p></div></li>)}</ol>
            <h3>禁止事项</h3><ul className="rd-task-list">{view.plan.forbidden.map((item, index) => <li key={index}>{item}</li>)}</ul>
            {waitingPlan ? <fieldset disabled={action.pending} className="rd-form-group">
              {draftConflict && <div className="rd-task-failure" role="alert">服务端计划已更新，本地草稿已保留。<button className="rd-btn-secondary" type="button" onClick={() => syncPlan(view.plan)}>采用服务端计划</button></div>}
              <label className="rd-field">验收条件（每行一条）<textarea rows={4} value={acceptance} onChange={(event) => { draft.current.dirty = true; setAcceptance(event.target.value); }} /></label>
              {review ? <p className="rd-task-scope-note">只读固定基线，写入路径为空。评审范围以目标与计划为准。</p> : <label className="rd-field">允许路径（每行一条）<textarea rows={3} value={paths} onChange={(event) => { draft.current.dirty = true; setPaths(event.target.value); }} /></label>}
              {review ? <p className="rd-task-scope-note">交付方式：评审报告</p> : <label className="rd-field">交付方式<select value={delivery} onChange={(event) => { draft.current.dirty = true; setDelivery(event.target.value); }}><option value="merge_request">推任务分支并创建 MR</option><option value="push">只推任务分支</option><option value="diff">只给 diff</option></select></label>}
              <div className="rd-task-card-actions"><button className="rd-btn-secondary" type="button" disabled={draftConflict || !lines(acceptance).length || (!review && !lines(paths).length)} onClick={() => void savePlan(false)}>保存计划修改</button><button className="rd-btn rd-task-primary" type="button" disabled={draftConflict || !lines(acceptance).length || (!review && !lines(paths).length)} onClick={() => void savePlan(true)}>确认并开始{review ? '评审' : '执行'}</button></div>
            </fieldset> : <><h3>验收条件</h3><ul className="rd-task-checklist">{view.plan.acceptance.map((item, index) => <li key={index}>{item}</li>)}</ul><dl className="rd-task-facts"><dt>写入范围</dt><dd>{review ? '无（只读评审）' : view.plan.allowedPaths.join('、')}</dd><dt>交付方式</dt><dd>{DELIVERY_LABEL[view.plan.delivery] ?? view.plan.delivery}</dd></dl><details className="rd-task-plan-hash"><summary>计划版本凭据</summary><p className="rd-mono">计划 hash {view.plan.planHash}</p></details></>}
            </div>
          </details></TaskMessage>}
          {executionEvents.length > 0 && <TaskMessage name={employeeName} employeeId={task.employeeId}><details className="rd-task-tools" open={['running', 'verifying', 'failed', 'stopped'].includes(task.state)}><summary><span>真实操作记录</span><small>{executionEvents.length} 条记录</small></summary>{renderEvents(executionEvents)}</details></TaskMessage>}
          {(view.notes?.length ?? 0) > 0 && <div className="rd-task-thread-divider">补充与返工记录</div>}
          {view.notes?.map((item) => <TaskNote key={item.id} note={item} />)}
        </div>
      </div>
      <footer className="rd-task-composer">
        {notice && <p className="rd-task-feedback" role="status">{notice}</p>}{action.pending && <p className="rd-task-feedback" role="status">正在提交…</p>}{action.error && <p className="rd-error rd-task-feedback" role="alert">{action.error}</p>}
        {!terminal ? <form onSubmit={(event) => { event.preventDefault(); void sendNote(); }}><fieldset disabled={action.pending} className="rd-form-group"><label className="rd-task-composer-label" htmlFor="rd-task-note">补充说明</label><div className="rd-task-composer-input"><textarea id="rd-task-note" rows={2} value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} placeholder="补充要求或回答员工的问题（沿原任务保存）" /><button className="rd-task-send" type="submit" disabled={!note.trim()} aria-label="发送补充" title="发送补充"><Icon name="arrow" size={19} /></button></div>{upgradeNote && <button className="rd-btn rd-task-upgrade" type="button" onClick={() => void sendNote(true)}>更新计划后重新确认</button>}</fieldset></form> : <p className="rd-task-closed-note">{taskLabel(task)} · 讨论与交付记录已保留</p>}
      </footer>
    </section>
    <aside className="rd-task-aside" aria-label="任务决定与交付证据">
      {view.pending && <section className="rd-task-side-card rd-task-decision" data-pending="true"><h2>需要你决定</h2><p>{view.pending.title}</p>{waitingQuestion && <button className="rd-btn" type="button" onClick={() => focusSection('rd-task-questions')}>查看澄清问题</button>}{waitingPlan && <button className="rd-btn" type="button" onClick={() => focusSection('rd-task-plan')}>核对执行计划</button>}{task.state === 'review' && selected && <button className="rd-btn-secondary" type="button" onClick={() => focusSection('rd-task-delivery')}>查看交付与验收</button>}</section>}
      {unpublishedEvidence && <section className="rd-task-side-card rd-task-delivery" aria-label="最近验证记录"><h2>最近验证记录 · 未交付</h2><p className="rd-banner">这是最近一次验证记录，尚未成为可验收交付。</p><CodingArtifactsPanel artifacts={unpublishedEvidence.codingArtifacts} baseSha={unpublishedEvidence.baseSha} commitSha={unpublishedEvidence.commitSha} name={verificationName} /><EvidencePanel evidence={unpublishedEvidence} name={verificationName} /></section>}
      <section className="rd-task-side-card rd-task-delivery" id="rd-task-delivery" tabIndex={-1}><div className="rd-task-section-heading"><h2>交付证据与报告</h2>{selected && <span className="rd-tag">v{selected.version}</span>}</div>
        {histories.length > 0 && <label className="rd-field rd-task-version-picker">交付版本<select value={selected?.version ?? ''} onChange={(event) => setSelectedVersion(Number(event.target.value))}>{histories.map((item) => <option key={item.version} value={item.version}>v{item.version}{item.version === task.deliveryVersion ? '（当前）' : '（历史）'}</option>)}</select></label>}
        {selected && !currentDelivery && <p className="rd-banner">正在查看历史交付。只有当前版本可以验收或打回。</p>}
        {selected ? <DeliveryPanel delivery={selected} name={task.publicNumber} /> : <div className="rd-task-empty">还没有交付版本<p>结果与验证证据将在交付后显示。</p></div>}
        {task.state === 'review' && currentDelivery && <fieldset className="rd-form-group rd-task-acceptance" disabled={action.pending}><label className="rd-field">验收 / 打回说明<textarea rows={3} value={rejectComment} onChange={(event) => setRejectComment(event.target.value)} maxLength={2000} /></label><label className="rd-task-checkbox"><input type="checkbox" checked={expand} onChange={(event) => setExpand(event.target.checked)} />扩大范围，重新确认计划</label><div className="rd-task-card-actions">
          <button className="rd-btn" type="button" onClick={() => void run(`deliveries/${task.deliveryVersion}/decision`, { expectedVersion: task.version, decision: 'accept', comment: rejectComment || (review ? '评审报告已验收。' : '验收通过。') })}>验收当前版本</button>
          <button className="rd-btn-secondary" type="button" disabled={!rejectComment.trim()} onClick={() => void run(`deliveries/${task.deliveryVersion}/decision`, { expectedVersion: task.version, decision: 'reject', comment: rejectComment, scopeChange: expand ? 'expand' : 'none' })}>打回修改</button>
          {selected?.evidence?.checks.some((check) => check.result === 'unverified') && <button className="rd-btn-secondary" type="button" onClick={() => void run(`deliveries/${task.deliveryVersion}/decision`, { expectedVersion: task.version, decision: 'partial', comment: rejectComment })}>标记部分完成</button>}
        </div></fieldset>}
        {review && selected?.report && <button className="rd-btn-secondary rd-task-new-coding" type="button" onClick={() => go(`/studio?kind=coding&source=${encodeURIComponent(task.id)}&sourceVersion=${selected.version}&project=${encodeURIComponent(task.projectId ?? '')}&employee=${encodeURIComponent(task.employeeId ?? '')}&goal=${encodeURIComponent(`依据 ${task.publicNumber} 的 v${selected.version} 评审报告，明确需要修复的问题和验收条件：`)}`)}>另建编码任务</button>}
      </section>
      <section className="rd-task-side-card rd-task-process"><h2>过程记录</h2><p className="rd-mono">固定基线 {task.baseSha ?? '正在解析'}</p>{review && <p className="rd-task-note">只读固定基线，交付评审报告。不会修改目标仓库、安装依赖、运行项目脚本或推送代码。</p>}
        <details className="rd-task-progress"><summary>进度与执行预算</summary><p className="rd-task-progress-state"><span className="rd-task-status-dot" data-state={task.state} aria-hidden="true" />当前：{taskLabel(task)}</p>{view.plan && <ol className="rd-task-side-stages">{view.plan.stages.map((stage, index) => <li key={index}><span>{index + 1}</span>{stage.name}</li>)}</ol>}
        {waitingQuestion && <p className="rd-task-note">等你回答 {view.questions.length} 个问题后继续</p>}{waitingPlan && <p className="rd-task-note">等你确认计划后开始{review ? '评审' : '执行'}</p>}
        <dl className="rd-task-facts"><dt>验证失败</dt><dd>{task.budget.verifyFails} / {task.budget.maxVerifyFails}</dd>{task.budget.spentMs !== undefined && <><dt>已用执行时间</dt><dd>{formatDuration(task.budget.spentMs)}</dd></>}{task.budget.maxWallMs !== undefined && <><dt>执行时间上限</dt><dd>{formatDuration(task.budget.maxWallMs)}</dd></>}</dl>
        </details>
        <details><summary>进展与操作记录 · {view.timeline.length} 条</summary>{view.timeline.length ? renderEvents(view.timeline) : <p className="rd-muted">暂无操作记录</p>}</details>
        {task.configuration && <details><summary>本任务固定配置</summary><dl className="rd-task-facts"><dt>员工版本</dt><dd>{task.configuration.revisionId ?? '待回读'}</dd><dt>配置 hash</dt><dd className="rd-mono">{task.configuration.bundleHash ?? '待回读'}</dd><dt>项目 / 环境版本</dt><dd>{task.configuration.projectVersion ?? '-'} / {task.configuration.environmentVersion ?? '-'}</dd><dt>运行 profile</dt><dd>{task.configuration.profileVersion ?? '待回读'}</dd><dt>装载</dt><dd>{task.configuration.loaded ? '已有装载回执' : '尚无装载回执'}{task.configuration.simulated ? ' · 模拟环境' : ''}</dd></dl></details>}
      </section>
    </aside>
  </div>;
}
