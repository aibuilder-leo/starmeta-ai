import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AnalysisReport, QuestionAnswer, ReviewReport } from '@starmeta-ai/contracts/rd';
import { api } from '../api';
import { copy, gateRuleLabel, v3Link, type CodeHostKind } from '../copy';
import { ProposalDock } from '../proposal/ProposalsPage';
import { LoginSessionButton } from '../LoginSessionDialog';
import type { V3Session } from '../types';
import { ActionButton, Button, Chip, DefinitionList, InlineError, useAction, useNow, waitText } from '../ui';
import { HandlerNotice } from './HandlerNotice';

function DecisionActions({ accept, rejectDecision, labels, recurrenceOptions }: {
  accept: () => Promise<void>;
  rejectDecision: (note: string, recurrences: Array<{ memoryId: string; revision: number }>) => Promise<void>;
  labels: { accept: string; reject: string; reason: string; confirm: string };
  recurrenceOptions?: NonNullable<V3Session['session']['memories']> | undefined;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const approval = useAction('处理失败');
  const rejection = useAction('处理失败');
  const busy = approval.busy || rejection.busy;
  const [recurrences, setRecurrences] = useState<string[]>([]);
  const reject = useRef<HTMLButtonElement>(null);
  const reason = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (rejecting) reason.current?.focus(); }, [rejecting]);

  const close = () => {
    rejection.clear();
    setRejecting(false);
    setNote('');
    setRecurrences([]);
    requestAnimationFrame(() => reject.current?.focus());
  };
  const confirmRejection = () => {
    if (busy || !note.trim()) return;
    const selected = (recurrenceOptions ?? []).filter((memory) => recurrences.includes(memory.id))
      .map(({ id, revision }) => ({ memoryId: id, revision }));
    void rejection.run(() => rejectDecision(note.trim(), selected), close);
  };
  const approve = () => { if (!busy && !rejecting) void approval.run(accept); };
  return (
    <>
      <div className="v3-dock-actions">
        <Button kind="primary" disabled={rejecting || busy} onClick={approve}>{labels.accept}</Button>
        <InlineError message={approval.error} onRetry={!busy && !rejecting ? approve : undefined} onDismiss={approval.clear} />
        <button ref={reject} type="button" className="v3-btn v3-btn-default" disabled={rejecting || busy} aria-expanded={rejecting}
          onClick={() => setRejecting(true)}>{labels.reject}</button>
      </div>
      {rejecting && <form className="v3-form v3-gate-reject" onSubmit={(event) => {
        event.preventDefault();
        confirmRejection();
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
          <InlineError message={rejection.error} onRetry={!busy && note.trim() ? confirmRejection : undefined} onDismiss={rejection.clear} />
        </div>
      </form>}
    </>
  );
}

function BlockingQuestions({ session, refresh, notify }: {
  session: V3Session; refresh: () => void; notify: (message: string) => void;
}) {
  const [drafts, setDrafts] = useState<Map<string, QuestionAnswer>>(() => new Map());
  const { run, busy, error, clear } = useAction('回答失败');
  const canAnswer = !session.p1Features || session.p1Features.canAnswer === true;
  const select = (answer: QuestionAnswer) => setDrafts((old) => new Map(old).set(answer.questionId, answer));
  const answers = session.questions.flatMap<QuestionAnswer>(({ id }) => {
    const answer = drafts.get(id);
    if (!answer) return [];
    if ('optionId' in answer) return [answer];
    const text = answer.text.trim();
    return text ? [{ questionId: id, text }] : [];
  });
  const complete = answers.length === session.questions.length;
  const submit = () => {
    if (!canAnswer || busy || !complete) return;
    void run(() => api.answer(session.task.id, { expectedVersion: session.task.version, answers }), () => {
      setDrafts(new Map());
      notify('已回答');
      refresh();
    });
  };
  return (
    <form className="v3-dock v3-dock-questions" aria-label="阻塞问题" data-testid="dock" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      {session.questions.map((question) => {
        const answer = drafts.get(question.id);
        const writing = answer !== undefined && 'text' in answer;
        return <fieldset key={question.id} disabled={!canAnswer || busy} className="v3-form">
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
      {canAnswer ? <>
        <Button kind="primary" type="submit" disabled={busy || !complete}>提交回答</Button>
        <InlineError message={error} onRetry={!busy && complete ? submit : undefined} onDismiss={clear} />
      </> : session.handling ? <HandlerNotice taskId={session.task.id} handling={session.handling} canRemind={Boolean(session.p1Features?.canRemind)} notify={notify} />
        : <p className="v3-tiny">等待任务负责人或项目负责人回答。</p>}
      <p className="v3-note">只有会让结果方向完全不同的问题才会问你；超时只按只读方式推进。</p>
    </form>
  );
}

export function Dock({ session, codeHostKind, gate, reviewDelivery, commentIds, refresh, notify, onViewChanges }: {
  session: V3Session; codeHostKind: CodeHostKind; gate?: V3Session['session']['gates'][number]; reviewDelivery?: V3Session['deliveries'][number];
  commentIds?: string[] | undefined; refresh: () => void; notify: (message: string) => void; onViewChanges?: (() => void) | undefined;
}) {
  const task = session.task;
  const failure = session.failure ?? task.failure;
  const report = reviewDelivery?.report;
  const reviewReport = report && 'taskKind' in report && report.taskKind === 'review' ? report as ReviewReport : null;
  const analysisReport = report && !('taskKind' in report) ? report as AnalysisReport : null;
  const loginSystemId = analysisReport?.unreadSystems?.[0];

  const decideGate = async (decision: 'approve' | 'reject', note?: string) => {
    if (!gate) return;
    await api.decideGate(task.id, gate.id, { expectedVersion: task.version, decision, ...(note ? { note } : {}) });
    notify(decision === 'approve' ? '已批准' : '已拒绝');
    refresh();
  };
  const decideDelivery = async (decision: 'accept' | 'reject', comment?: string, recurrences?: Array<{ memoryId: string; revision: number }>) => {
    if (!reviewDelivery) return;
    await api.decideDelivery(task.id, reviewDelivery.version, { expectedVersion: task.version, decision, ...(comment ? { comment } : {}),
      ...(decision === 'reject' && commentIds?.length ? { commentIds } : {}),
      ...(decision === 'reject' && recurrences?.length ? { recurringMemoryRevisionIds: recurrences } : {}) });
    notify(decision === 'accept' ? '已通过该成果' : '已退回返工');
    refresh();
  };
  const derive = async () => {
    const derived = await api.derive(task.id);
    notify(`已转为开发工作项 ${derived.task.publicNumber}`);
    location.hash = v3Link(`/w/${encodeURIComponent(derived.task.publicNumber)}`);
  };
  const retry = async () => {
    await api.retry(task.id, { expectedVersion: task.version });
    notify('已重试');
    refresh();
  };

  // 升级前在旧 Studio 创建、仍待确认计划的 v1 任务：确认后才开始执行，不自动批准。
  if (session.session.autonomyPolicy === 'v1_confirm' && task.state === 'waiting' && task.waitReason === 'plan' && session.plan) {
    const plan = session.plan;
    return <section className="v3-dock" data-testid="dock" aria-label="待处理">
      <strong>计划待确认</strong>
      <p className="v3-tiny">这是升级前创建的任务。确认后按下面这份计划执行，不会再次询问。</p>
      <div className="v3-dock-plan" tabIndex={0} aria-label="待确认的计划"><DefinitionList items={[
        { label: '允许修改', value: plan.allowedPaths.length ? plan.allowedPaths.join('、') : '不修改文件' },
        { label: '验收条件', value: plan.acceptance.length ? <ul className="v3-plain-list">{plan.acceptance.map((item, index) => <li key={index}>{item}</li>)}</ul> : '—' },
        { label: '交付方式', value: deliveryLabel[plan.delivery ?? ''] ?? plan.delivery ?? '—' },
        ...(plan.forbidden.length ? [{ label: '禁止', value: plan.forbidden.join('、') }] : []),
      ]} /></div>
      <div className="v3-row v3-gap">
        <ActionButton kind="primary" fallback="确认失败" testId="confirm-plan" action={async () => {
          await api.start(task.id, { expectedVersion: task.version, planVersionId: plan.id });
          notify('已确认计划，开始执行');
          refresh();
        }}>确认计划并开始</ActionButton>
      </div>
    </section>;
  }
  if (gate) {
    const canApprove = !session.p1Features || session.p1Features.approvableGateIds?.includes(gate.id);
    return (
      <div className="v3-dock" role="region" aria-label="待处理" data-testid="dock">
        <DockTitle handling={session.handling}>{canApprove ? '需要你确认' : '等待同项目审批人处理'}：{gateRuleLabel[gate.ruleId] ?? gate.ruleId}</DockTitle>
        <DefinitionList items={[
          { label: '做什么', value: gate.summary.what },
          { label: '为什么', value: gate.summary.why === 'matched rule' || gate.summary.why === '匹配规则'
            ? `命中闸门规则「${(gate.summary.ruleIds.length ? gate.summary.ruleIds : [gate.ruleId]).map((id) => gateRuleLabel[id] ?? id).join('、')}」，需要人工确认` : gate.summary.why },
          { label: '范围', value: gate.summary.scope.join('、') || '—' },
          { label: '未批准', value: gate.summary.consequence },
        ]} />
        {canApprove ? <DecisionActions key={gate.id} accept={() => decideGate('approve')} rejectDecision={(note) => decideGate('reject', note)}
          labels={{ accept: '批准', reject: '拒绝', reason: '拒绝理由', confirm: '确认拒绝' }} />
          : <HandlerNotice taskId={task.id} handling={session.handling} canRemind={Boolean(session.p1Features?.canRemind)} notify={notify} />}
      </div>
    );
  }
  if (task.waitReason === 'question' && session.questions.length) {
    return <BlockingQuestions key={JSON.stringify(session.questions)} session={session} refresh={refresh} notify={notify} />;
  }
  if (session.p1Features && task.waitReason === 'publish') {
    return <div className="v3-dock" role="region" aria-label="发布结果待核对" data-testid="dock">
      <strong>发布结果待核对</strong>
      {session.p1Features.canReconcilePublish && <ActionButton fallback="核对失败" action={async () => {
        await api.reconcilePublish(task.id, { expectedVersion: task.version });
        refresh();
      }}>核对发布结果</ActionButton>}
    </div>;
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
          <ActionButton kind="primary" action={derive} fallback="转开发失败">同意结论，转成开发工作项</ActionButton>
          <LoginSessionButton key={`${task.id}:${loginSystemId ?? ''}`} projectId={task.projectId} systemId={loginSystemId} notify={notify} />
          <ActionButton kind="ghost" action={() => decideDelivery('reject', '不处理，关闭')}>不处理，关闭</ActionButton>
        </div>
      </div>
    );
  }
  if (reviewDelivery) {
    const proposed = session.session.proposedMemories ?? [];
    return (
      <div className="v3-dock" role="region" aria-label="成果待审" data-testid="dock">
        <DockTitle handling={session.handling}>成果 v{reviewDelivery.version} 待审</DockTitle>
        {reviewReport ? <ReviewSummary report={reviewReport} /> : <DeliverySummary session={session} delivery={reviewDelivery} onViewChanges={onViewChanges} />}
        {proposed.map((mem) => (
          <div key={mem.id} className="v3-row v3-gap" data-testid={`proposed-convention-${mem.id}`}>
            <span className="v3-tiny v3-grow">记为项目约定？「{mem.text}」</span>
            <ActionButton kind="ghost" fallback="保存失败" action={async () => {
              await api.confirmMemory(mem.id, mem.version);
              notify('已保存为项目约定');
              refresh();
            }}>记住</ActionButton>
            <ActionButton kind="ghost" fallback="操作失败" action={async () => {
              await api.forgetMemory(mem.id, mem.version);
              notify('仅用于本次工作项');
              refresh();
            }}>只用于这次</ActionButton>
          </div>
        ))}
        {session.p1Features?.canDecideDelivery === false
          ? <HandlerNotice taskId={task.id} handling={session.handling} canRemind={Boolean(session.p1Features.canRemind)} notify={notify} />
          : <DecisionActions key={reviewDelivery.version} accept={() => decideDelivery('accept')} rejectDecision={(comment, recurrences) => decideDelivery('reject', comment, recurrences)}
            recurrenceOptions={session.p1Features?.growth ? session.session.memories : undefined}
            labels={{ accept: '通过', reject: '退回返工', reason: '返工理由', confirm: '确认退回' }} />}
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
          {(!session.p1Features || session.p1Features.canRetry) && <ActionButton action={retry} fallback="重试失败">重试</ActionButton>}
          {!session.p1Features && <ActionButton kind="ghost" fallback="结束失败" action={async () => {
            await api.stop(task.id, { expectedVersion: task.version, intent: 'cancel' });
            notify('已结束该工作项');
            refresh();
          }}>结束</ActionButton>}
        </div>
        {session.p1Features && !session.p1Features.canRetry && <HandlerNotice taskId={task.id} handling={session.handling} canRemind={Boolean(session.p1Features.canRemind)} notify={notify} />}
      </div>
    );
  }
  return null;
}

const deliveryLabel: Record<string, string> = { none: '只出报告，不提交', local_commit: '本地提交', push: '推送任务分支', merge_request: '推送并创建合并请求' };

/** 成果待审的一行摘要：改动规模、平台验证结论、范围检查，附“查看改动”入口。 */
function DeliverySummary({ session, delivery, onViewChanges }: { session: V3Session; delivery: V3Session['deliveries'][number]; onViewChanges?: (() => void) | undefined }) {
  const files = delivery.codingArtifacts?.status === 'available' ? delivery.codingArtifacts.files : undefined;
  const additions = files?.reduce((sum, file) => sum + (file.additions ?? 0), 0) ?? 0;
  const deletions = files?.reduce((sum, file) => sum + (file.deletions ?? 0), 0) ?? 0;
  const evidence = session.evidence;
  const parts = [
    files ? `改动 ${files.length} 个文件 +${additions} −${deletions}` : undefined,
    evidence ? (evidence.passed ? '平台验证通过' : '平台验证未通过') : undefined,
    evidence?.rangeCheck === 'pass' ? '改动都在计划范围内' : evidence?.rangeCheck ? '有计划外改动' : undefined,
  ].filter(Boolean);
  if (!parts.length && !onViewChanges) return null;
  return <p className="v3-dock-summary" data-testid="dock-summary">
    {parts.map((part, index) => <span key={index} className={part === '平台验证未通过' || part === '有计划外改动' ? 'v3-text-err' : undefined}>{part}</span>)}
    {onViewChanges && <button type="button" className="v3-tl-link" onClick={onViewChanges}>查看改动</button>}
  </p>;
}

function DockTitle({ handling, children }: { handling: V3Session['handling']; children: ReactNode }) {
  const now = useNow();
  return <div className="v3-dock-title"><strong>{children}</strong>{handling?.actionableByMe && <span className="v3-tiny">{waitText(handling.since, now)}</span>}</div>;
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
