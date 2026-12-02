import { useState } from 'react';
import { post, RdApiError } from '../studio/api';
import { errorText, formatDateTime, publishConflictText, publishOperations, publishReconcileExplanation, ruleLabels } from './common';
import { BudgetCard, DeletePathsCard, usePublishReconcile } from './ActionDockShared';
import type { SessionView } from './types';

export function ActionDock({ view, refresh, compact = false }: { view: SessionView; refresh: () => Promise<void>; compact?: boolean }) {
  const [note, setNote] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const publish = usePublishReconcile(view, refresh);
  const actions = view.allowedActions ?? [];
  const gate = view.session.gates.find((item) => item.state === 'pending');
  const id = encodeURIComponent(view.task.id);
  const busy = pending || publish.pending;
  const send = async (path: string, body: Record<string, unknown>) => {
    if (busy) return;
    setPending(true); setNotice('');
    try { await post(path, { expectedVersion: view.task.version, ...body }); setNote(''); await refresh(); }
    catch (error) {
      if (error instanceof RdApiError && error.status === 409) { await refresh(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(error));
    } finally { setPending(false); }
  };
  const reconcile = view.publishReconcile;
  if (view.session.autonomyPolicy !== 'v2_publish') return <div className="v2-dock"><span>旧版任务需要在旧版工作台处理。</span> <a href={`#/studio/tasks/${id}`}>打开旧版任务</a></div>;
  if (!actions.some((action) => ['decide_gate', 'answer', 'accept', 'reject', 'retry', 'resume', 'reconcile_publish'].includes(action))) return null;
  const publishConflict = view.task.state === 'failed' && view.failure?.code === 'publish_conflict';
  return <section className={`v2-dock${compact ? ' compact' : ''}`} aria-label="处理会话">
    {actions.includes('reconcile_publish') && <>
      <div className="v2-dock-title"><span className="v2-dot warn" />发布待核对</div>
      <p>{publishReconcileExplanation}</p>
      <dl className="v2-kv">
        {reconcile && <><dt>交付方式</dt><dd>{publishOperations[reconcile.operation] ?? '发布'}</dd></>}
        {reconcile && <><dt>核对次数</dt><dd>{reconcile.attempts} 次{reconcile.autoExhausted ? '（已停止自动核对）' : ''}</dd></>}
        {reconcile?.lastCheckedAt && <><dt>上次核对</dt><dd>{formatDateTime(reconcile.lastCheckedAt)}</dd></>}
        {reconcile && !reconcile.autoExhausted && reconcile.nextAt && <><dt>下次自动核对</dt><dd>{formatDateTime(reconcile.nextAt)}</dd></>}
      </dl>
      <div className="v2-actions"><button className="v2-btn primary" disabled={busy} onClick={() => void publish.reconcileNow()}>现在核对</button></div>
    </>}
    {actions.includes('decide_gate') && gate && <>
      <div className="v2-dock-title"><span className="v2-dot warn" />需要你确认 · {gate.summary.ruleIds.map((rule) => ruleLabels[rule]).join('、')}</div>
      {gate.action.kind === 'delete_paths'
        ? <DeletePathsCard action={gate.action} />
        : gate.action.kind === 'budget'
          ? <BudgetCard view={view} action={gate.action} />
          : <><p>{gate.summary.what}</p>
            <dl className="v2-kv"><dt>影响范围</dt><dd>{gate.summary.scope.join('、') || '见操作详情'}</dd><dt>不批准</dt><dd>{gate.summary.consequence}</dd></dl></>}
      {gate.action.kind === 'delete_paths' || gate.action.kind === 'budget' ? <p className="v2-tiny">{gate.summary.consequence}</p> : null}
      <label className="v2-field">修改或拒绝说明<textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="修改后批准或拒绝时必填" /></label>
      <div className="v2-actions">
        <button className="v2-btn primary" disabled={busy} onClick={() => void send(`/api/sessions/${id}/gates/${encodeURIComponent(gate.id)}/decision`, { decision: 'approve' })}>批准</button>
        <button className="v2-btn" disabled={busy || !note.trim()} onClick={() => void send(`/api/sessions/${id}/gates/${encodeURIComponent(gate.id)}/decision`, { decision: 'approve_with_changes', note: note.trim() })}>修改后批准</button>
        <button className="v2-btn danger" disabled={busy || !note.trim()} onClick={() => void send(`/api/sessions/${id}/gates/${encodeURIComponent(gate.id)}/decision`, { decision: 'reject', note: note.trim() })}>拒绝</button>
      </div>
    </>}
    {actions.includes('answer') && view.questions.length > 0 && <>
      <div className="v2-dock-title"><span className="v2-dot warn" />需要你回答</div>
      {view.questions.map((question) => <fieldset className="v2-options" key={question.id}>
        <legend>{question.prompt}</legend>
        {question.options.map((option) => <label key={option.id}><input type="radio" name={`answer-${view.task.id}-${question.id}`} checked={answers[question.id] === option.id} onChange={() => setAnswers({ ...answers, [question.id]: option.id })} />
          {option.label}{option.recommended && <span className="v2-recommended">推荐</span>}</label>)}
      </fieldset>)}
      <button className="v2-btn primary" disabled={busy || view.questions.some((question) => !answers[question.id])}
        onClick={() => void send(`/api/sessions/${id}/answers`, { answers: view.questions.map((question) => ({ questionId: question.id, optionId: answers[question.id] })) })}>提交回答</button>
    </>}
    {actions.includes('accept') && <>
      <div className="v2-dock-title"><span className="v2-dot warn" />当前交付 v{view.task.deliveryVersion} 待你审阅</div>
      <p>请核对变更和验证结果，未验证的项目仍需人工确认。</p>
      <label className="v2-field">返工意见<textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="说明需要修改的内容" /></label>
      <div className="v2-actions">
        <button className="v2-btn primary" disabled={busy} onClick={() => void send(`/api/sessions/${id}/deliveries/${view.task.deliveryVersion}/decision`, { decision: 'accept' })}>标记完成</button>
        <button className="v2-btn" disabled={busy || !note.trim()} onClick={() => void send(`/api/sessions/${id}/deliveries/${view.task.deliveryVersion}/decision`, { decision: 'reject', comment: note.trim() })}>返工</button>
      </div>
    </>}
    {actions.includes('retry') && !publishConflict && <><div className="v2-dock-title"><span className="v2-dot err" />执行失败</div><p>{view.failure?.message ?? '请查看运行记录后重试。'}</p>
      <button className="v2-btn" disabled={busy} onClick={() => void send(`/api/sessions/${id}/retry`, {})}>重试</button></>}
    {publishConflict && <><div className="v2-dock-title"><span className="v2-dot err" />发布未完成</div><p>{publishConflictText}</p></>}
    {actions.includes('resume') && <><div className="v2-dock-title">会话已暂停</div><button className="v2-btn" disabled={busy} onClick={() => void send(`/api/sessions/${id}/resume`, {})}>继续</button></>}
    <div className="v2-notice" role="status" aria-live="polite">{notice || publish.notice}</div>
  </section>;
}
