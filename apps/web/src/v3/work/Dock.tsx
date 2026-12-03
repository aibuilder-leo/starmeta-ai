import { useEffect, useRef, useState } from 'react';
import type { AnalysisReport, QuestionAnswer, ReviewReport } from '@starmeta-ai/contracts/rd';
import { api } from '../api';
import { copy, gateRuleLabel, v3Link, type CodeHostKind } from '../copy';
import { ProposalDock } from '../proposal/ProposalsPage';
import { LoginSessionButton } from '../LoginSessionDialog';
import type { V3Session } from '../types';
import { Button, Chip, DefinitionList } from '../ui';

function DecisionActions({ accept, rejectDecision, labels, recurrenceOptions }: {
  accept: () => Promise<boolean>;
  rejectDecision: (note: string, recurrences: Array<{ memoryId: string; revision: number }>) => Promise<boolean>;
  labels: { accept: string; reject: string; reason: string; confirm: string };
  recurrenceOptions?: NonNullable<V3Session['session']['memories']> | undefined;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [recurrences, setRecurrences] = useState<string[]>([]);
  const reject = useRef<HTMLButtonElement>(null);
  const reason = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (rejecting) reason.current?.focus(); }, [rejecting]);

  const close = () => {
    setRejecting(false);
    setNote('');
    setRecurrences([]);
    requestAnimationFrame(() => reject.current?.focus());
  };
  const submit = async (decision: 'accept' | 'reject') => {
    setBusy(true);
    try {
      const selected = (recurrenceOptions ?? []).filter((memory) => recurrences.includes(memory.id))
        .map(({ id, revision }) => ({ memoryId: id, revision }));
      const accepted = await (decision === 'reject' ? rejectDecision(note.trim(), selected) : accept());
      if (accepted && decision === 'reject') close();
    } finally { setBusy(false); }
  };
  return (
    <>
      <div className="v3-dock-actions">
        <Button kind="primary" disabled={rejecting || busy} onClick={() => void submit('accept')}>{labels.accept}</Button>
        <button ref={reject} type="button" className="v3-btn v3-btn-default" disabled={rejecting || busy} aria-expanded={rejecting}
          onClick={() => setRejecting(true)}>{labels.reject}</button>
      </div>
      {rejecting && <form className="v3-form v3-gate-reject" onSubmit={(event) => {
        event.preventDefault();
        if (!busy && note.trim()) void submit('reject');
      }} onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) { event.preventDefault(); close(); }
      }}>
        <label>{labels.reason}<textarea ref={reason} rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} required /></label>
        {Boolean(recurrenceOptions?.length) && <fieldset disabled={busy}>
          <legend>本次返工涉及哪些已应用的经验（可选）</legend>
          {recurrenceOptions?.map(({ id, revision, text }) => <label key={id} className="v3-row">
            <input type="checkbox" checked={recurrences.includes(id)} onChange={(event) =>
              setRecurrences((current) => event.target.checked ? [...current, id] : current.filter((item) => item !== id))} />
            <span>{text}（修订 {revision}）</span>
          </label>)}
        </fieldset>}
        <div className="v3-dock-actions">
          <Button disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" danger kind="primary" disabled={busy || !note.trim()}>{labels.confirm}</Button>
        </div>
      </form>}
    </>
  );
}

function BlockingQuestions({ session, refresh, notify }: {
  session: V3Session; refresh: () => void; notify: (message: string) => void;
}) {
  const [drafts, setDrafts] = useState<Map<string, QuestionAnswer>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const select = (answer: QuestionAnswer) => setDrafts((old) => new Map(old).set(answer.questionId, answer));
  const answers = session.questions.flatMap<QuestionAnswer>(({ id }) => {
    const answer = drafts.get(id);
    if (!answer) return [];
    if ('optionId' in answer) return [answer];
    const text = answer.text.trim();
    return text ? [{ questionId: id, text }] : [];
  });
  const complete = answers.length === session.questions.length;
  const submit = async () => {
    if (busy || !complete) return;
    setBusy(true);
    try {
      await api.answer(session.task.id, { expectedVersion: session.task.version, answers });
      setDrafts(new Map());
      notify('已回答');
      refresh();
    } catch (error) { notify(error instanceof Error ? error.message : '回答失败'); }
    finally { setBusy(false); }
  };
  return (
    <form className="v3-dock" aria-label="阻塞问题" data-testid="dock" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {session.questions.map((question) => {
        const answer = drafts.get(question.id);
        const writing = answer !== undefined && 'text' in answer;
        return <fieldset key={question.id} disabled={busy} className="v3-form">
          <legend><strong>{question.prompt}</strong></legend>
          <div className="v3-dock-actions">
            {question.options.map((option) => {
              const active = answer !== undefined && 'optionId' in answer && answer.optionId === option.id;
              return <button type="button" key={option.id} aria-pressed={active} className={active ? 'v3-btn v3-btn-primary' : 'v3-btn v3-btn-default'}
                onClick={() => select({ questionId: question.id, optionId: option.id })}>{option.label}{option.recommended ? '（推荐）' : ''}</button>;
            })}
            <button type="button" aria-pressed={writing} className={writing ? 'v3-btn v3-btn-primary' : 'v3-btn v3-btn-default'}
              onClick={() => { if (!writing) select({ questionId: question.id, text: '' }); }}>自己写</button>
          </div>
          {writing && <label>你的回答<textarea maxLength={500} rows={2} value={answer.text}
            onChange={(event) => select({ questionId: question.id, text: event.target.value })} /></label>}
        </fieldset>;
      })}
      <Button kind="primary" type="submit" disabled={busy || !complete}>提交回答</Button>
      <p className="v3-note">只有会让结果方向完全不同的问题才会问你；超时只按只读方式推进。</p>
    </form>
  );
}

export function Dock({ session, codeHostKind, gate, reviewDelivery, commentIds, refresh, notify }: {
  session: V3Session; codeHostKind: CodeHostKind; gate?: V3Session['session']['gates'][number]; reviewDelivery?: V3Session['deliveries'][number];
  commentIds?: string[] | undefined; refresh: () => void; notify: (message: string) => void;
}) {
  const task = session.task;
  const failure = session.failure ?? task.failure;
  const report = reviewDelivery?.report;
  const reviewReport = report && 'taskKind' in report && report.taskKind === 'review' ? report as ReviewReport : null;
  const analysisReport = report && !('taskKind' in report) ? report as AnalysisReport : null;
  const loginSystemId = analysisReport?.unreadSystems?.[0];

  const decideGate = async (decision: 'approve' | 'reject', note?: string) => {
    if (!gate) return false;
    try {
      await api.decideGate(task.id, gate.id, { expectedVersion: task.version, decision, ...(note ? { note } : {}) });
      notify(decision === 'approve' ? '已批准' : '已拒绝');
      refresh();
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : '处理失败');
      return false;
    }
  };
  const decideDelivery = async (decision: 'accept' | 'reject', comment?: string, recurrences?: Array<{ memoryId: string; revision: number }>) => {
    if (!reviewDelivery) return false;
    try {
      await api.decideDelivery(task.id, reviewDelivery.version, { expectedVersion: task.version, decision, ...(comment ? { comment } : {}),
        ...(decision === 'reject' && commentIds?.length ? { commentIds } : {}),
        ...(decision === 'reject' && recurrences?.length ? { recurringMemoryRevisionIds: recurrences } : {}) });
      notify(decision === 'accept' ? '已通过该成果' : '已退回返工');
      refresh();
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : '处理失败');
      return false;
    }
  };
  const derive = async () => {
    try {
      const derived = await api.derive(task.id, { requestId: crypto.randomUUID() });
      notify(`已转为开发工作项 ${derived.task.publicNumber}`);
      location.hash = v3Link(`/w/${encodeURIComponent(derived.task.publicNumber)}`);
    } catch (error) { notify(error instanceof Error ? error.message : '转开发失败'); }
  };
  const retry = async () => {
    try {
      await api.retry(task.id, { expectedVersion: task.version });
      notify('已重试');
      refresh();
    } catch (error) { notify(error instanceof Error ? error.message : '重试失败'); }
  };

  if (gate) {
    const canApprove = !session.p1Features || session.p1Features.approvableGateIds?.includes(gate.id);
    return (
      <div className="v3-dock" role="region" aria-label="待处理" data-testid="dock">
        <strong>{canApprove ? '需要你确认' : '等待同项目审批人处理'}：{gateRuleLabel[gate.ruleId] ?? gate.ruleId}</strong>
        <DefinitionList items={[
          { label: '做什么', value: gate.summary.what },
          { label: '为什么', value: gate.summary.why },
          { label: '范围', value: gate.summary.scope.join('、') || '—' },
          { label: '未批准', value: gate.summary.consequence },
        ]} />
        {canApprove && <DecisionActions key={gate.id} accept={() => decideGate('approve')} rejectDecision={(note) => decideGate('reject', note)}
          labels={{ accept: '批准', reject: '拒绝', reason: '拒绝理由', confirm: '确认拒绝' }} />}
        <p className="v3-note">未批准前不会执行这次操作。</p>
      </div>
    );
  }
  if (task.waitReason === 'question' && session.questions.length) {
    return <BlockingQuestions key={JSON.stringify(session.questions)} session={session} refresh={refresh} notify={notify} />;
  }
  if (task.workKind === 'proposal' && (task.state === 'review' || task.state === 'waiting')) {
    // 企业模式的提议清单和决定接口尚未开放。
    return session.p1Features ? null : <ProposalDock key={task.id} taskId={task.id} version={task.version} refresh={refresh} notify={notify} />;
  }
  if (analysisReport) {
    return (
      <div className="v3-dock" role="region" aria-label="分析报告待看" data-testid="dock">
        <strong>分析报告待你看</strong>
        <p className="v3-tl-text">{analysisReport.conclusion}</p>
        <div className="v3-dock-actions">
          <Button kind="primary" onClick={() => void derive()}>同意结论，转成开发工作项</Button>
          <LoginSessionButton key={`${task.id}:${loginSystemId ?? ''}`} projectId={task.projectId} systemId={loginSystemId} notify={notify} />
          <Button kind="ghost" onClick={() => void decideDelivery('reject', '不处理，关闭')}>不处理，关闭</Button>
        </div>
      </div>
    );
  }
  if (reviewDelivery) {
    const proposed = session.session.proposedMemories ?? [];
    return (
      <div className="v3-dock" role="region" aria-label="成果待审" data-testid="dock">
        <strong>成果 v{reviewDelivery.version} 待审</strong>
        {reviewReport && <ReviewSummary report={reviewReport} />}
        {proposed.map((mem) => (
          <div key={mem.id} className="v3-row v3-gap" data-testid={`proposed-convention-${mem.id}`}>
            <span className="v3-tiny v3-grow">记为项目约定？「{mem.text}」</span>
            <Button kind="ghost" onClick={async () => { try { await api.confirmMemory(mem.id, mem.version); notify('已保存为项目约定'); refresh(); } catch (e) { notify(e instanceof Error ? e.message : '保存失败'); } }}>记住</Button>
            <Button kind="ghost" onClick={async () => { try { await api.forgetMemory(mem.id, mem.version); notify('仅用于本次工作项'); refresh(); } catch (e) { notify(e instanceof Error ? e.message : '操作失败'); } }}>只用于这次</Button>
          </div>
        ))}
        <DecisionActions key={reviewDelivery.version} accept={() => decideDelivery('accept')} rejectDecision={(comment, recurrences) => decideDelivery('reject', comment, recurrences)}
          recurrenceOptions={session.p1Features?.growth ? session.session.memories : undefined}
          labels={{ accept: '通过', reject: '退回返工', reason: '返工理由', confirm: '确认退回' }} />
        <p className="v3-note">返工在原工作项里继续，产生新版本。{Boolean(commentIds?.length) && ' 将一并提交 ' + commentIds!.length + ' 条行评。'}</p>
      </div>
    );
  }
  if (failure) {
    const reason = failure.code === 'verification_failed' && !session.mr && (task.workKind ?? 'code') === 'code'
      ? copy.failure.verifyFailed(codeHostKind, failure.message) : failure.message;
    return (
      <div className="v3-dock v3-dock-fail" role="region" aria-label="失败" data-testid="dock">
        <strong>没有完成：{reason}</strong>
        <div className="v3-dock-actions">
          <Button onClick={() => void retry()}>重试</Button>
          <Button kind="ghost" onClick={async () => {
            try { await api.stop(task.id, { expectedVersion: task.version, intent: 'cancel' }); notify('已结束该工作项'); refresh(); }
            catch (stopError) { notify(stopError instanceof Error ? stopError.message : '结束失败'); }
          }}>结束</Button>
        </div>
      </div>
    );
  }
  return null;
}

function ReviewSummary({ report }: { report: ReviewReport }) {
  const blocking = report.findings.filter((finding) => finding.level === 'blocking').length;
  return (
    <div className="v3-tiny">
      <Chip tone={blocking ? 'err' : 'muted'}>阻塞 {blocking}</Chip>
      <Chip tone="run">建议 {report.findings.length - blocking}</Chip>
    </div>
  );
}
