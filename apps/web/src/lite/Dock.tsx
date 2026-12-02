import { useState } from 'react';
import { post, RdApiError } from '../studio/api';
import { BudgetCard, DeletePathsCard, usePublishReconcile } from '../v2/ActionDock';
import { errorText, formatDateTime, publishConflictText, publishOperations, publishReconcileExplanation, ruleLabels } from '../v2/common';
import type { SessionView } from '../v2/types';
import { eventLabels } from './status';

function counts(view: SessionView) {
  const delivery = view.deliveries?.find((item) => item.version === view.task.deliveryVersion);
  const evidence = delivery?.evidence ?? view.evidence;
  const files = delivery?.codingArtifacts?.totals?.files ?? delivery?.codingArtifacts?.files.length ?? 0;
  const unverified = evidence?.checks.filter((check) => check.result === 'unverified').length ?? 0;
  return { files, unverified, evidence };
}

/** The only place confirmations, questions, reviews, failures and publish checks appear. */
export function Dock({ view, refresh, openPanel, focusComposer, retry, busy: pageBusy }: {
  view: SessionView;
  refresh: () => Promise<void>;
  openPanel: (tab: 'plan' | 'changes', version?: number) => void;
  focusComposer: () => void;
  retry: () => Promise<void>;
  busy: boolean;
}) {
  const [note, setNote] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const publish = usePublishReconcile(view, refresh);
  const actions = view.allowedActions ?? [];
  const id = encodeURIComponent(view.task.id);
  const gate = view.session.gates.find((item) => item.state === 'pending');
  const questions = view.questions;
  const publishConflict = view.task.state === 'failed' && view.failure?.code === 'publish_conflict';
  const unverifiedFallback = counts(view).evidence?.tests.some((test) => test.reason === 'single_process_command_required');
  const timeoutNote = [...view.timeline].reverse().find((event) => ['question.assumed', 'question.reminder'].includes(event.type));

  const send = async (path: string, body: Record<string, unknown>) => {
    if (busy) return false;
    setBusy(true); setNotice('');
    try {
      await post(path, { expectedVersion: view.task.version, ...body });
      setNote('');
      await refresh();
      return true;
    } catch (err) {
      if (err instanceof RdApiError && err.status === 409) { await refresh(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(err));
      return false;
    } finally { setBusy(false); }
  };

  if (view.session.autonomyPolicy !== 'v2_publish') return null;
  // F2: a running session always carries `cancel`, so it must not make the dock appear on its own.
  const visible = view.task.state === 'failed'
    || actions.some((action) => ['decide_gate', 'answer', 'accept', 'retry', 'resume', 'reconcile_publish'].includes(action));
  if (!visible) return null;
  const disable = busy || pageBusy || publish.pending;
  return <section className="lt-dock" role="region" aria-label="需要你处理">
    {actions.includes('reconcile_publish') && <>
      <div className="lt-tt"><span className="lt-dot warn" />发布待核对</div>
      <p className="lt-q">{publishReconcileExplanation}</p>
      <dl className="lt-kv">
        {view.publishReconcile && <><dt>交付方式</dt><dd>{publishOperations[view.publishReconcile.operation] ?? '发布'}</dd></>}
        {view.publishReconcile && <><dt>核对次数</dt><dd>{view.publishReconcile.attempts} 次{view.publishReconcile.autoExhausted ? '（已停止自动核对）' : ''}</dd></>}
        {view.publishReconcile?.lastCheckedAt && <><dt>上次核对</dt><dd>{formatDateTime(view.publishReconcile.lastCheckedAt)}</dd></>}
        {view.publishReconcile && !view.publishReconcile.autoExhausted && view.publishReconcile.nextAt && <><dt>下次自动核对</dt><dd>{formatDateTime(view.publishReconcile.nextAt)}</dd></>}
      </dl>
      <div className="lt-acts"><button className="lt-btn pri" disabled={disable} onClick={() => void publish.reconcileNow()}>现在核对</button></div>
    </>}
    {actions.includes('decide_gate') && gate && <>
      <div className="lt-tt"><span className="lt-dot warn" /><b>需要你确认</b><span className="lt-fg3">· {gate.summary.ruleIds.map((rule) => ruleLabels[rule]).join('、')}</span></div>
      {gate.action.kind === 'delete_paths'
        ? <DeletePathsCard action={gate.action} prefix="lt" />
        : gate.action.kind === 'budget'
          ? <BudgetCard view={view} action={gate.action} prefix="lt" />
          : <p className="lt-q">{gate.summary.what}</p>}
      <details><summary>原因与影响</summary>
        <dl className="lt-kv"><dt>为什么</dt><dd>{gate.summary.why}</dd><dt>影响范围</dt><dd>{gate.summary.scope.join('、') || '见操作详情'}</dd><dt>不做的话</dt><dd>{gate.summary.consequence}</dd></dl>
      </details>
      {!rejecting ? <div className="lt-acts">
        <button className="lt-btn pri" disabled={disable} onClick={() => void send(`/api/sessions/${id}/gates/${encodeURIComponent(gate.id)}/decision`, { decision: 'approve' })}>批准</button>
        <button className="lt-btn" disabled={disable} onClick={() => setRejecting(true)}>拒绝</button>
      </div> : <div>
        <label className="lt-field">拒绝说明（可留空）<input className="lt-in" aria-label="拒绝说明" autoFocus value={note} onChange={(event) => setNote(event.target.value)} /></label>
        <div className="lt-acts">
          <button className="lt-btn pri" disabled={disable} onClick={() => {
            const fixed = note.trim() || '用户拒绝，未附说明';
            void send(`/api/sessions/${id}/gates/${encodeURIComponent(gate.id)}/decision`, { decision: 'reject', note: fixed }).then((ok) => { if (ok) { setRejecting(false); setNote(''); } });
          }}>确认拒绝</button>
          <button className="lt-btn ghost" disabled={disable} onClick={() => { setRejecting(false); setNote(''); }}>取消</button>
        </div>
      </div>}
    </>}
    {actions.includes('answer') && questions.length > 0 && <>
      <div className="lt-tt"><span className="lt-dot warn" /><b>需要你回答</b></div>
      {questions.map((question) => <div key={question.id}>
        <p className="lt-q">{question.prompt}</p>
        <div className="lt-opts">{question.options.map((option) => <button className="lt-opt" key={option.id}
          aria-pressed={answers[question.id] === option.id}
          onClick={() => {
            if (questions.length === 1) {
              void send(`/api/sessions/${id}/answers`, { answers: [{ questionId: question.id, optionId: option.id }] });
              return;
            }
            setAnswers({ ...answers, [question.id]: option.id });
          }}>
          <span className="lt-grow"><b style={{ fontWeight: 550 }}>{option.label}</b>{option.recommended && <span className="lt-pill">推荐</span>}</span>
        </button>)}</div>
      </div>)}
      {timeoutNote && <p className="lt-hint">{timeoutNote.summary && timeoutNote.summary !== timeoutNote.type ? timeoutNote.summary : eventLabels[timeoutNote.type]}</p>}
      {questions.length > 1 && <div className="lt-acts">
        <button className="lt-btn pri" disabled={disable || questions.some((question) => !answers[question.id])}
          onClick={() => void send(`/api/sessions/${id}/answers`, { answers: questions.map((question) => ({ questionId: question.id, optionId: answers[question.id] })) })}>提交回答</button>
      </div>}
    </>}
    {actions.includes('accept') && (() => {
      const { files, unverified } = counts(view);
      const kind = view.deliveries?.find((item) => item.version === view.task.deliveryVersion)?.kind ?? view.task.kind;
      const proposed = view.session.proposedMemories ?? [];
      return <>
        <div className="lt-tt"><span className="lt-dot warn" /><b>{kind === 'report' ? `报告 v${view.task.deliveryVersion}` : `交付 v${view.task.deliveryVersion}`} 待你审阅</b>
          <span className="lt-fg3">· {kind === 'report' ? '只读评审报告' : `${files} 个文件`} · {unverified} 项未验证</span></div>
        {proposed.map((item) => <div key={item.id} className="lt-row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
          <span className="lt-sm lt-grow">记为项目约定？「{item.text}」</span>
          <button className="lt-btn" disabled={disable} onClick={() => {
            void post(`/api/memories/${encodeURIComponent(item.id)}/confirm`, { expectedVersion: item.version }).then(() => refresh()).catch((e) => setNotice(errorText(e)));
          }}>保存为约定</button>
          <button className="lt-btn ghost" disabled={disable} onClick={() => {
            void post(`/api/memories/${encodeURIComponent(item.id)}/forget`, { expectedVersion: item.version }).then(() => refresh()).catch((e) => setNotice(errorText(e)));
          }}>只用于这次</button>
        </div>)}
        <div className="lt-acts">
          <button className="lt-btn pri" disabled={disable} onClick={() => void send(`/api/sessions/${id}/deliveries/${view.task.deliveryVersion}/decision`, { decision: 'accept' })}>通过</button>
          <button className="lt-btn" disabled={disable} onClick={() => openPanel('changes')}>看变更</button>
          <button className="lt-btn ghost" disabled={disable} onClick={focusComposer}>写返工意见</button>
        </div>
      </>;
    })()}
    {view.task.state === 'failed' && <>
      <div className="lt-tt"><span className="lt-dot err" /><b>{publishConflict ? '发布未完成' : '失败'}</b></div>
      <p className="lt-q">{publishConflict ? publishConflictText : view.failure?.message ?? '执行失败，请查看运行信息。'}</p>
      {!publishConflict && unverifiedFallback && <p className="lt-hint">本地只支持单进程命令，这条验证没有产生测试结论，不能当作通过。</p>}
      <div className="lt-acts">
        {!publishConflict && actions.includes('retry') && <button className="lt-btn" disabled={disable} onClick={() => void retry()}>重试</button>}
        <button className="lt-btn ghost" disabled={disable} onClick={() => setConfirmCancel(true)}>结束会话</button>
      </div>
    </>}
    {actions.includes('resume') && <>
      <div className="lt-tt">会话已停止</div>
      <div className="lt-acts">
        <button className="lt-btn" disabled={disable} onClick={() => void send(`/api/sessions/${id}/resume`, {})}>继续</button>
        <button className="lt-btn ghost" disabled={disable} onClick={() => setConfirmCancel(true)}>结束会话</button>
      </div>
    </>}
    <div className="lt-notice" role="status" aria-live="polite">{notice || publish.notice}</div>
    {confirmCancel && <div className="lt-mbg open" onClick={(event) => { if (event.target === event.currentTarget) setConfirmCancel(false); }}>
      <div className="lt-modal" role="dialog" aria-modal="true" aria-label="结束会话">
        <h1 style={{ fontSize: 15 }}>结束这个会话？</h1>
        <p className="lt-fg3 lt-sm">结束后不能恢复，已有改动和证据保留。</p>
        <div className="lt-mfoot">
          <button className="lt-btn ghost" onClick={() => setConfirmCancel(false)}>取消</button>
          <button className="lt-btn pri" disabled={disable} onClick={() => { setConfirmCancel(false); void send(`/api/sessions/${id}/stop`, { intent: 'cancel' }); }}>结束会话</button>
        </div>
      </div>
    </div>}
  </section>;
}
