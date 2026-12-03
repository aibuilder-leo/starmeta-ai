import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnalysisReport, ReviewReport } from '@starmeta-ai/contracts/rd';
import { api, openSessionStream, openSandboxStream } from '../api';
import { copy, eventText, gateRuleLabel, memoryScopeLabel, v3Link, workKindLabel } from '../copy';
import { LoginSessionButton } from '../LoginSessionDialog';
import { CompareFrozenDeliveries, FrozenDeliveryEvidence, FrozenDeliveryReview, PublishedDeliveryStatus } from './DeliveryReview';
import { FalsePassPanel } from './FalsePassPanel';
import { ObservationEvidencePanel } from './ObservationEvidencePanel';
import type { DeliveryView, SandboxDiffView, SandboxOutputPage, TimelineEvent, V3Employee, V3Session } from '../types';
import { toneOf, userStateLabelOf } from '../status';
import { Avatar, Button, Chip, DefinitionList, Dialog, Dot, Section, Segmented, Status, Tabs, Time } from '../ui';

interface WorkPageProps { id: string; requestedDeliveryVersion?: number; onChanged: () => void; notify: (message: string) => void }
type WorkKind = 'code' | 'review' | 'analysis';

/** 工作项详情：过程记录 + 停靠区 + 输入框 + 沙箱实况 / 计划 / 成果。 */
export function WorkPage({ id, requestedDeliveryVersion, onChanged, notify }: WorkPageProps) {
  void onChanged;
  const [session, setSession] = useState<V3Session | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'sandbox' | 'plan' | 'result'>(requestedDeliveryVersion === undefined ? 'sandbox' : 'result');
  const [tabInitialized, setTabInitialized] = useState(false);
  const [teamDialog, setTeamDialog] = useState(false);
  const [revision, setRevision] = useState(0);
  const [commentSelection, setCommentSelection] = useState<Record<number, string[]>>({});
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!session) setState('loading');
    api.session(id).then((value) => {
      if (cancelled) return;
      setSession(value);
      setState('ready');
      setError(null);
    }).catch((readError) => {
      if (cancelled) return;
      setSession(null);
      setState('failed');
      setError(readError instanceof Error ? readError.message : '请求失败');
    });
    return () => { cancelled = true; };
  }, [id, revision]);

  const readOnly = session?.p1Features?.readOnlyPreview === true;
  const hasSession = session !== null;
  useEffect(() => {
    if (!hasSession || readOnly) return;
    const controller = new AbortController();
    openSessionStream(id, refresh, () => undefined, controller.signal);
    return () => controller.abort();
  }, [id, hasSession, readOnly, refresh]);

  // FR-9.1：有待审成果时默认打开“成果”页签。
  useEffect(() => {
    if (!session || tabInitialized) return;
    setTabInitialized(true);
    if (session.deliveries.some((delivery) => delivery.status === 'submitted' || delivery.status === 'rejected')) setTab('result');
  }, [session, tabInitialized]);

  const task = session?.task;
  const pendingGates = session?.session.gates.filter((gate) => gate.state === 'pending') ?? [];
  const pendingGate = pendingGates.find((gate) => session?.p1Features?.approvableGateIds?.includes(gate.id)) ?? pendingGates[0];
  // 只有工作项本身在待审时才显示待审停靠区；评审自动完成后交付记录可能仍是 submitted。
  const reviewDelivery = session?.task.state === 'review' && session.p1Features?.canDecideDelivery !== false
    ? session.deliveries.find((delivery) => delivery.status === 'submitted'
      && (!session.task.deliveryVersion || delivery.version === session.task.deliveryVersion)
      && (requestedDeliveryVersion === undefined || delivery.version === requestedDeliveryVersion)) : undefined;
  const hasDock = Boolean(pendingGate || task?.waitReason === 'question' || (session?.p1Features && task?.waitReason === 'publish') ||
    reviewDelivery || session?.failure || task?.failure || task?.state === 'review');
  // 评审绑定 MR 头提交，不能与其他类型互相改正（服务端同样拒绝）；只在开发与分析之间改正。
  const canCorrectKind = Boolean(session && !session.plan && task && task.workKind !== 'review' && ['understanding', 'queued', 'waiting'].includes(task.state));

  if (state === 'loading' && !session) return <div className="v3-page"><div className="v3-skeleton" aria-busy="true"><span /><span /><span /></div></div>;
  if (state === 'failed') return <div className="v3-page"><div className="v3-error" role="alert">读取失败：{error} <Button kind="ghost" onClick={refresh}>重试</Button></div></div>;
  if (!session || !task) return <div className="v3-page"><div className="v3-empty">工作项不存在。</div></div>;
  const visibleTab = readOnly && tab === 'sandbox' ? 'result' : tab;

  const onStop = async () => {
    try {
      await api.stop(task.id, { expectedVersion: task.version, intent: 'pause' });
      notify('已停止；已有改动和记录保留');
      refresh();
    } catch (stopError) { notify(stopError instanceof Error ? stopError.message : '停止失败'); }
  };

  const correctKind = async (workKind: WorkKind) => {
    try {
      await api.changeWorkKind(task.id, { expectedVersion: task.version, workKind });
      notify('工作项类型已改正');
      refresh();
    } catch (changeError) { notify(changeError instanceof Error ? changeError.message : '改正类型失败'); }
  };

  return (
    <div className="v3-page v3-work">
      <header className="v3-work-head">
        <div className="v3-grow">
          <div className="v3-breadcrumb"><a href={v3Link('/w')}>工作项</a> /
            {session.session.parent && <> <a href={v3Link(`/w/${encodeURIComponent(session.session.parent.id)}`)}>父任务 {session.session.parent.publicNumber}</a> /</>}
            {' '}<span className="v3-mono">{task.publicNumber}</span></div>
          <h1 className="v3-work-title">{task.title}</h1>
          <div className="v3-work-meta">
            <Avatar name={task.employeeName ?? '员工'} id={task.employeeId} />
            <span>{task.employeeName}</span>
            <span className="v3-muted">·</span>
            <span>{workKindLabel[(task.workKind ?? (task.kind === 'review' ? 'review' : 'code')) as keyof typeof workKindLabel]}</span>
            <span className="v3-muted">·</span>
            <span>{task.projectName ?? '—'}</span>
            <span className="v3-muted">·</span>
            <span className="v3-mono v3-tiny">{task.branch}</span>
          </div>
        </div>
        <div className="v3-work-actions">
          {!readOnly && canCorrectKind && (
            <select className="v3-select" aria-label="改正工作项类型" defaultValue={task.workKind ?? 'code'}
              onChange={(event) => void correctKind(event.target.value as WorkKind)}>
              <option value="code">开发</option>
              <option value="analysis">分析</option>
            </select>
          )}
          {/* 入口即能力：组过队的工作项显示团队任务板，进行中开发工作项可拉人协作/调整成员。 */}
          {Boolean((session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length) && (
            <a className="v3-btn v3-btn-ghost" href={v3Link(`/team/${encodeURIComponent(task.id)}`)} data-testid="open-team-board">团队</a>
          )}
          {!readOnly && (task.workKind ?? 'code') === 'code' && ['understanding', 'running', 'waiting', 'queued'].includes(task.state) && (
            <Button kind="ghost" testId="open-team-dialog" onClick={() => setTeamDialog(true)}>
              {(session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length ? '调整成员' : '拉人协作'}
            </Button>
          )}
          <Status tone={toneOf(task.state, task.waitReason)}>{userStateLabelOf(task.state, task.waitReason)}</Status>
          {!readOnly && ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(task.state) && <Button danger testId="stop-work" onClick={() => void onStop()}>停止</Button>}
        </div>
      </header>
      <TeamMembersDialog open={teamDialog} session={session} onClose={() => setTeamDialog(false)} onSaved={() => { setTeamDialog(false); refresh(); }} notify={notify} />

      <PhaseProgress session={session} />
      {!!session.session.children?.length && (
        <Section title="子任务">
          <ul className="v3-rows">
            {session.session.children.map(child => (
              <li key={child.id} className="v3-row v3-gap">
                <div className="v3-stack v3-grow">
                  <a href={v3Link(`/w/${encodeURIComponent(child.id)}`)}>{child.publicNumber} · {child.goal}</a>
                  {child.state === 'queued' && child.queueReason && <span className="v3-tiny">{child.queueReason}</span>}
                </div>
                <Status tone={toneOf(child.state, child.waitReason)}>{userStateLabelOf(child.state, child.waitReason)}</Status>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <div className="v3-work-grid" data-testid="work-grid">
        <section className="v3-timeline" aria-label="过程记录">
          <div className="v3-timeline-scroll" data-testid="timeline">
            {session.timeline.length === 0 && <p className="v3-empty">{copy.empty.inbox}</p>}
            {groupTimeline(session.timeline).map((entry) => entry.kind === 'actions'
              ? <ActionGroup key={entry.key} items={entry.items} employee={task.employeeName ?? '员工'} />
              : <TimelineEntry key={entry.event.eventId} type={entry.event.type} summary={entry.event.summary} at={entry.event.at} employee={task.employeeName ?? '员工'} />)}
          </div>
          {!readOnly && hasDock && <Dock session={session} gate={pendingGate} reviewDelivery={reviewDelivery} commentIds={reviewDelivery ? commentSelection[reviewDelivery.version] : undefined} refresh={refresh} notify={notify} />}
          {!readOnly && <InputBox session={session} refresh={refresh} notify={notify} />}
        </section>

        <section className="v3-panel" aria-label="工作项面板">
          <Tabs tabs={[...(readOnly ? [] : [{ id: 'sandbox' as const, label: '沙箱实况' }]), { id: 'plan' as const, label: '计划' }, { id: 'result' as const, label: '成果' }]}
            value={visibleTab} onChange={setTab} testIdPrefix="work-tab" />
          <div className="v3-panel-body">
            {visibleTab === 'sandbox' && <SandboxPanel session={session} />}
            {visibleTab === 'plan' && <PlanPanel session={session} />}
            {visibleTab === 'result' && <Results session={session} requestedDeliveryVersion={requestedDeliveryVersion} reviewVersion={reviewDelivery?.version}
              commentSelection={commentSelection} onSelection={(version, ids) => setCommentSelection((previous) => ({ ...previous, [version]: ids }))} />}
          </div>
        </section>
      </div>
    </div>
  );
}

const humanTypes = /^input\.|^human\.|^user\./;
const agentMessageTypes = /^agent\.message|^assistant\.|^message\.agent/;
const actionTypes = /^timeline\.step|^agent\.action|^action\./;

const PHASES = [
  { id: 'understanding', label: '理解' },
  { id: 'executing', label: '执行' },
  { id: 'verifying', label: '验证' },
  { id: 'publishing', label: '发布' },
] as const;

/** 阶段由平台按当前执行节点推导（`plan.progress.phase`），没有时按任务状态给一个粗粒度值。 */
function phaseIndex(session: V3Session): number {
  const phase = session.plan?.progress?.phase;
  if (phase) {
    const index = PHASES.findIndex((item) => item.id === phase);
    if (index >= 0) return index;
  }
  switch (session.task.state) {
    case 'understanding': case 'queued': return 0;
    case 'running': case 'waiting': return 1;
    case 'verifying': return 2;
    case 'review': case 'done': case 'partial': return PHASES.length;
    default: return 1;
  }
}

/** 顶部阶段进度条：理解 / 执行 / 验证 / 发布。系统阶段事件不再平铺进左栏。 */
function TeamMembersDialog({ open, session, onClose, onSaved, notify }: {
  open: boolean; session: V3Session; onClose: () => void; onSaved: () => void; notify: (message: string) => void;
}) {
  const [employees, setEmployees] = useState<V3Employee[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    const existing = ((session.session as unknown as { team?: { members?: Array<{ employeeId: string; role: string; duty: string }> } } | null)?.team?.members ?? [])
      .filter((m) => m.role === 'member');
    const map: Record<string, string> = {};
    for (const m of existing) map[m.employeeId] = m.duty || '协作验证与评审';
    setSelected(map);
    api.employees().then((res) => setEmployees(res.employees.filter((e) => e.id !== session.task.employeeId && e.state === 'ready'))).catch(() => setEmployees([]));
  }, [open, session]);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const members = Object.entries(selected).map(([employeeId, duty]) => ({ employeeId, duty: duty.trim() || '协作开发与验证' }));
      await api.setTeam(session.task.id, { expectedVersion: session.task.version, members });
      notify(members.length ? '已更新团队协作配置' : '已移除协作成员');
      onSaved();
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存团队失败');
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} title="拉人协作 / 调整成员" onClose={onClose} testId="team-members-dialog">
      <div className="v3-form">
        {employees.length === 0 ? <p className="v3-muted">当前没有其他在线员工可加入协作（可先在侧栏新建员工）。</p> : employees.map((emp) => {
          const checked = Object.hasOwn(selected, emp.id);
          return (
            <div key={emp.id} className="v3-stack">
              <label className="v3-check">
                <input type="checkbox" checked={checked} onChange={(e) => {
                  const next = { ...selected };
                  if (e.target.checked) next[emp.id] = '负责独立验证与代码互审';
                  else delete next[emp.id];
                  setSelected(next);
                }} />
                <span>{emp.name}（{emp.skillLabel || '综合'}）</span>
              </label>
              {checked && <input value={selected[emp.id] ?? ''} placeholder="分工说明" onChange={(e) => setSelected({ ...selected, [emp.id]: e.target.value })} />}
            </div>
          );
        })}
        <p className="v3-tiny">每名成员拥有独立沙箱且互不可见；最终由主责员工统一合并交付一份成果。</p>
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={busy} onClick={() => void save()} testId="team-members-submit">保存团队</Button>
        </div>
      </div>
    </Dialog>
  );
}

function PhaseProgress({ session }: { session: V3Session }) {
  const current = phaseIndex(session);
  return (
    <ol className="v3-phase" data-testid="phase-progress" aria-label="阶段进度">
      {PHASES.map((phase, index) => {
        const state = index < current ? 'done' : index === current ? 'active' : 'todo';
        return (
          <li key={phase.id} className={`v3-phase-item v3-phase-${state}`} aria-current={state === 'active' ? 'step' : undefined}>
            <span className="v3-phase-dot" aria-hidden="true" />
            <span>{phase.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

type TimelineGroup = { kind: 'event'; event: TimelineEvent } | { kind: 'actions'; key: string; items: TimelineEvent[] };

/** 连续动作折叠成“N 个动作”；人的消息、员工消息与关键系统事件逐条保留。 */
function groupTimeline(events: TimelineEvent[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  for (const event of events) {
    if (!actionTypes.test(event.type)) { groups.push({ kind: 'event', event }); continue; }
    const last = groups[groups.length - 1];
    if (last?.kind === 'actions') last.items.push(event);
    else groups.push({ kind: 'actions', key: `actions-${event.eventId}`, items: [event] });
  }
  return groups;
}

function ActionGroup({ items, employee }: { items: TimelineEvent[]; employee: string }) {
  const [open, setOpen] = useState(false);
  if (items.length === 1) {
    const [item] = items;
    return <div className="v3-tl-action"><Avatar name={employee} muted /><span className="v3-tl-text v3-muted">{eventText(item!.type, item!.summary)}</span><Time value={item!.at} /></div>;
  }
  const last = items[items.length - 1]!;
  return (
    <div className="v3-tl-actions" data-testid="timeline-actions">
      <button type="button" className="v3-tl-actions-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Avatar name={employee} muted />
        <span className="v3-tl-text v3-muted">{items.length} 个动作</span>
        <span className="v3-tl-actions-summary">{eventText(last.type, last.summary)}</span>
        <Time value={last.at} />
        <span className="v3-tiny" aria-hidden="true">{open ? '收起' : '展开'}</span>
      </button>
      {open && items.map((item) => (
        <div key={item.eventId} className="v3-tl-action v3-tl-action-nested">
          <span className="v3-tl-text v3-muted">{eventText(item.type, item.summary)}</span>
          <Time value={item.at} />
        </div>
      ))}
    </div>
  );
}

function TimelineEntry({ type, summary, at, employee }: { type: string; summary: string; at: string; employee: string }) {
  const text = eventText(type, summary);
  if (humanTypes.test(type)) {
    return <div className="v3-tl-human"><div className="v3-bubble">{text}</div><div className="v3-tiny"><Time value={at} /></div></div>;
  }
  if (agentMessageTypes.test(type)) {
    return <div className="v3-tl-agent"><Avatar name={employee} /><div className="v3-grow"><div className="v3-tiny">{employee} · <Time value={at} /></div><div className="v3-tl-text">{text}</div></div></div>;
  }
  if (actionTypes.test(type)) {
    return <div className="v3-tl-action"><Avatar name={employee} muted /><span className="v3-tl-text v3-muted">{text}</span><Time value={at} /></div>;
  }
  return <div className="v3-tl-system"><span className="v3-tl-text">{text}</span> <Time value={at} /></div>;
}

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

function ClarificationQuestions({ questions, canAnswer, submit }: {
  questions: V3Session['questions']; canAnswer: boolean; submit: (answers: Array<{ questionId: string; optionId: string }>) => Promise<void>;
}) {
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const send = async (choices: Record<string, string>) => {
    if (sending) return;
    setSending(true);
    try { await submit(questions.map(q => ({ questionId: q.id, optionId: choices[q.id]! }))); }
    finally { setSending(false); }
  };
  return <div className="v3-dock" role="region" aria-label="阻塞问题" data-testid="dock">
    {questions.map(q => <fieldset key={q.id} disabled={!canAnswer || sending}>
      <legend>{q.prompt}</legend>
      <div className="v3-dock-actions">{q.options.map(option => questions.length === 1
        ? <Button key={option.id} kind={option.recommended ? 'primary' : 'default'} onClick={() => void send({ [q.id]: option.id })}>{option.label}{option.recommended && '（推荐）'}</Button>
        : <label key={option.id}><input type="radio" name={q.id} checked={selected[q.id] === option.id}
          onChange={() => setSelected(previous => ({ ...previous, [q.id]: option.id }))} />{option.label}{option.recommended && '（推荐）'}</label>)}</div>
    </fieldset>)}
    {canAnswer && questions.length > 1 && <Button kind="primary" disabled={sending || questions.some(q => !selected[q.id])} onClick={() => void send(selected)}>提交回答</Button>}
    {!canAnswer && <p className="v3-tiny">等待任务负责人或项目负责人回答。</p>}
  </div>;
}

function Dock({ session, gate, reviewDelivery, commentIds, refresh, notify }: {
  session: V3Session; gate?: V3Session['session']['gates'][number]; reviewDelivery?: V3Session['deliveries'][number];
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
  const answer = async (answers: Array<{ questionId: string; optionId: string }>) => {
    try {
      await api.answer(task.id, { expectedVersion: task.version, answers });
      notify('已回答');
      refresh();
    } catch (error) { notify(error instanceof Error ? error.message : '回答失败'); }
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
        <p className="v3-tiny">未批准前不会执行这次操作。</p>
      </div>
    );
  }
  if (task.waitReason === 'question' && session.questions.length) {
    return <ClarificationQuestions key={`${task.id}:${task.version}`} questions={session.questions}
      canAnswer={!session.p1Features || session.p1Features.canAnswer === true} submit={answer} />;
  }
  if (session.p1Features && task.waitReason === 'publish') {
    return <div className="v3-dock" role="region" aria-label="发布结果待核对" data-testid="dock">
      <strong>发布结果待核对</strong>
      {session.p1Features.canReconcilePublish && <Button onClick={async () => {
        try { await api.reconcilePublish(task.id, { expectedVersion: task.version }); refresh(); }
        catch (error) { notify(error instanceof Error ? error.message : '核对失败'); }
      }}>核对发布结果</Button>}
    </div>;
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
        <p className="v3-tiny">返工在原工作项里继续，产生新版本。{Boolean(commentIds?.length) && ' 将一并提交 ' + commentIds!.length + ' 条行评。'}</p>
      </div>
    );
  }
  if (failure) {
    return (
      <div className="v3-dock v3-dock-fail" role="region" aria-label="失败" data-testid="dock">
        <strong>没有完成：{failure.message}</strong>
        <div className="v3-dock-actions">
          {(!session.p1Features || session.p1Features.canRetry) && <Button onClick={() => void retry()}>重试</Button>}
          {!session.p1Features && <Button kind="ghost" onClick={async () => {
            try { await api.stop(task.id, { expectedVersion: task.version, intent: 'cancel' }); notify('已结束该工作项'); refresh(); }
            catch (stopError) { notify(stopError instanceof Error ? stopError.message : '结束失败'); }
          }}>结束</Button>}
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

function InputBox({ session, refresh, notify }: { session: V3Session; refresh: () => void; notify: (message: string) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await api.message(session.task.id, { expectedVersion: session.task.version, text: text.trim() });
      setText('');
      notify('已补充要求；下一个检查点生效');
      refresh();
    } catch (error) { notify(error instanceof Error ? error.message : '发送失败'); }
    finally { setBusy(false); }
  };
  return (
    <div className="v3-input">
      <textarea value={text} rows={2} placeholder="补充要求或返工意见；⌘/Ctrl + Enter 发送" onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void submit(); } }} />
      <Button kind="primary" onClick={() => void submit()} disabled={!text.trim() || busy}>发送</Button>
    </div>
  );
}

function SandboxPanel({ session }: { session: V3Session }) {
  const sandboxes = session.session.sandboxes;
  const [sandboxId, setSandboxId] = useState(sandboxes[0]?.id ?? '');
  const [view, setView] = useState<'terminal' | 'files' | 'browser'>('terminal');
  const [output, setOutput] = useState<SandboxOutputPage['chunks']>([]);
  const [stats, setStats] = useState<SandboxOutputPage['stats'] | null>(null);
  const [diff, setDiff] = useState<SandboxDiffView | null>(null);
  const [observations, setObservations] = useState<Array<{ id: string; systemId: string; url: string; capturedAt: string; text: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stick, setStick] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const sandbox = sandboxes.find((item) => item.id === sandboxId) ?? sandboxes[0];
  const analysis = session.task.workKind === 'analysis';

  useEffect(() => { setSandboxId(sandboxes[0]?.id ?? ''); }, [sandboxes]);
  useEffect(() => { setOutput([]); setStats(null); setUnseen(false); setStick(true); }, [sandboxId]);

  // 首次加载 + SSE 续读：只追加 seq 更大的分片，不从头重复拉取（复核 F8）。
  useEffect(() => {
    if (!sandbox) return;
    const controller = new AbortController();
    setError(null);
    api.sandboxOutput(session.task.id, sandbox.id, 0).then((page) => {
      if (controller.signal.aborted) return;
      setOutput(page.chunks);
      setStats(page.stats);
    }).catch((readError) => {
      if (controller.signal.aborted) return;
      setOutput([]); setStats(null);
      setError(readError instanceof Error ? readError.message : '读取失败');
    });
    openSandboxStream(session.task.id, sandbox.id, 0, (chunk) => {
      setOutput((previous) => previous.some((item) => item.seq === chunk.seq) ? previous : [...previous, chunk]);
      setUnseen(true);
    }, controller.signal);
    return () => controller.abort();
  }, [sandbox, session.task.id]);

  useEffect(() => {
    if (!sandbox || view !== 'files') return;
    let cancelled = false;
    api.sandboxDiff(session.task.id, sandbox.id).then((value) => { if (!cancelled) setDiff(value); })
      .catch((readError) => { if (!cancelled) { setDiff(null); setError(readError instanceof Error ? readError.message : '读取失败'); } });
    return () => { cancelled = true; };
  }, [sandbox, session.task.id, view]);

  useEffect(() => {
    if (!analysis || view !== 'browser' || session.p1Features?.observations) return;
    let cancelled = false;
    api.observations(session.task.id).then((value) => { if (!cancelled) setObservations(value.observations); })
      .catch(() => { if (!cancelled) setObservations([]); });
    return () => { cancelled = true; };
  }, [analysis, session.task.id, view, session.p1Features?.observations]);

  useEffect(() => {
    if (stick && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setUnseen(false);
    }
  }, [output, stick]);

  if (!sandbox && analysis && session.p1Features?.observations) return <ObservationEvidencePanel taskId={session.task.id} projectId={session.task.projectId ?? null} refreshKey={session.task.version} />;
  if (!sandbox) {
    return <div className="v3-empty">{session.task.workKind === 'release' ? '发布类工作项通过流水线接口触发，不在沙箱里执行。' : copy.empty.sandbox}</div>;
  }

  const options: Array<{ id: 'terminal' | 'files' | 'browser'; label: string }> = analysis
    ? [{ id: 'terminal', label: '终端' }, { id: 'browser', label: '浏览器' }]
    : [{ id: 'terminal', label: '终端' }, { id: 'files', label: '文件改动' }];

  return (
    <div className="v3-sandbox" data-testid="sandbox-panel">
      <div className="v3-sandbox-head">
        <Dot tone={sandbox.state === 'ready' ? 'run' : sandbox.state === 'released' ? 'muted' : 'warn'} />
        <span className="v3-mono">{sandbox.id.slice(0, 14)}</span>
        <span className="v3-muted">{sandbox.state === 'ready' ? '运行中' : sandbox.state === 'released' ? '留存记录' : sandbox.state === 'release_unconfirmed' ? '回收未确认' : '已停止'}</span>
        {sandboxes.length > 1 && (
          <select className="v3-select" aria-label="切换沙箱" value={sandbox.id} onChange={(event) => setSandboxId(event.target.value)}>
            {sandboxes.map((item) => <option key={item.id} value={item.id}>{item.label} {item.id.slice(0, 8)}</option>)}
          </select>
        )}
        <span className="v3-grow" />
        <Segmented options={options} value={view} onChange={setView} testId="sandbox-view" />
      </div>
      {error && <div className="v3-error" role="alert">读取失败：{error}</div>}
      {view === 'terminal' && (
        <div className="v3-terminal-wrap">
          <div className="v3-terminal" ref={scrollRef} data-testid="terminal" onScroll={(event) => {
            const element = event.currentTarget;
            const nextStick = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
            setStick(nextStick);
            if (nextStick) setUnseen(false);
          }}>
            {output.map((chunk) => (
              <div key={`${chunk.sandboxId}-${chunk.seq}`} className={`v3-term-line v3-term-${chunk.stream}`}>
                {chunk.stream === 'cmd' ? <><span className="v3-term-prompt">$</span> {chunk.text.replace(/^\$ /, '')}</> : chunk.text}
              </div>
            ))}
            {output.length === 0 && <div className="v3-term-line v3-muted">还没有输出。</div>}
            {stats?.truncated && <div className="v3-term-line v3-term-note">中间已省略较早输出；完整输出保留在留存记录里。</div>}
            {sandbox.state === 'ready' && <span className="v3-cursor" aria-hidden="true" />}
          </div>
          {unseen && !stick && <Button kind="ghost" onClick={() => { setStick(true); setUnseen(false); }}>有新输出 ↓</Button>}
        </div>
      )}
      {view === 'files' && (
        <div className="v3-diff" data-testid="diff">
          {(diff?.files ?? []).length === 0 && <div className="v3-empty">相对基线还没有文件改动。</div>}
          {(diff?.files ?? []).map((file) => (
            <div key={file.path} className="v3-diff-file">
              <div className="v3-diff-head"><span className="v3-mono">{file.path}</span><span className="v3-tiny">+{file.additions} −{file.deletions}{file.binary ? '（二进制）' : ''}</span></div>
              <pre className="v3-diff-body">{filePatch(diff?.patch ?? '', file.path)}</pre>
            </div>
          ))}
          {diff?.truncated && <p className="v3-tiny">改动较大，已截断。</p>}
        </div>
      )}
      {view === 'browser' && session.p1Features?.observations && <div className="v3-browser" data-testid="browser">
        <ObservationEvidencePanel taskId={session.task.id} projectId={session.task.projectId ?? null} refreshKey={session.task.version} />
      </div>}
      {view === 'browser' && !session.p1Features?.observations && (
        <div className="v3-browser" data-testid="browser">
          {observations === null ? <div className="v3-skeleton" aria-busy="true"><span /><span /></div>
            : observations.length === 0 ? <div className="v3-empty">还没有读取过页面。</div>
              : observations.map((observation) => (
                <div key={observation.id} className="v3-browser-shot">
                  <div className="v3-browser-bar"><span className="v3-mono v3-ellipsis">{observation.url}</span><Time value={observation.capturedAt} /></div>
                  <pre className="v3-browser-text">{observation.text.slice(0, 4000)}</pre>
                </div>
              ))}
          <p className="v3-tiny">{copy.browserNote}</p>
        </div>
      )}
      <p className="v3-tiny v3-sandbox-note">{copy.sandboxNote}</p>
    </div>
  );
}

/** 从 unified diff 里取出单个文件的片段（复核 F9：不再对整份补丁做行首过滤）。 */
function filePatch(patch: string, path: string): string {
  const blocks = patch.split(/^diff --git /m).slice(1);
  const block = blocks.find((item) => item.includes(` a/${path} `) || item.includes(` b/${path}`));
  if (!block) return '';
  return block.split('\n').filter((line, index) => index === 0 || !line.startsWith('index ') && !line.startsWith('---') && !line.startsWith('+++')).slice(0, 200).join('\n');
}

function PlanPanel({ session }: { session: V3Session }) {
  const plan = session.plan;
  if (!plan) return <div className="v3-empty">还没有公示计划。</div>;
  const authorization = plan.authorization;
  return (
    <div className="v3-plan">
      <p className="v3-muted">平台按阶段推进：{plan.progress?.phase === 'understanding' ? '理解中' : plan.progress?.phase === 'verifying' ? '验证中' : plan.progress?.phase === 'publishing' ? '发布中' : '执行中'}</p>
      <ol className="v3-steps">
        {plan.stages.map((stage, index) => (
          <li key={`${stage.name}-${index}`} className="v3-step"><span className="v3-step-index">{index + 1}</span><span>{stage.name}{stage.detail ? <span className="v3-tiny"> · {stage.detail}</span> : null}</span></li>
        ))}
      </ol>
      <Section title="授权范围">
        <DefinitionList items={[
          { label: '可直接做', value: authorization?.allowedPaths.join('、') || '—' },
          { label: '需要确认', value: (plan.extras?.riskyActions ?? []).map((action) => gateRuleLabel[action.ruleId] ?? action.ruleId).join('、') || '—' },
          { label: '不能做', value: (plan.forbidden ?? []).join('、') || '—' },
        ]} />
      </Section>
      <Section title="已应用的记忆">
        {(session.session.memories ?? []).length === 0 ? <p className="v3-tiny">没有已应用的记忆。</p> : (
          <ul className="v3-rows">{session.session.memories!.map((memory) => <li key={memory.id} className="v3-row"><span className="v3-grow">{memory.text}</span><span className="v3-tiny">{memoryScopeLabel[memory.scope] ?? '范围未知'}</span></li>)}</ul>
        )}
      </Section>
      {(plan.extras?.assumptions ?? []).length > 0 && <Section title="计划假设"><ul className="v3-rows">{plan.extras!.assumptions!.map((assumption) => <li key={assumption} className="v3-row">{assumption}</li>)}</ul></Section>}
    </div>
  );
}

function Results({ session, requestedDeliveryVersion, reviewVersion, commentSelection, onSelection }: {
  session: V3Session;
  requestedDeliveryVersion?: number | undefined;
  reviewVersion?: number | undefined;
  commentSelection: Readonly<Record<number, string[]>>;
  onSelection: (version: number, ids: string[]) => void;
}) {
  const selected = session.deliveries.find((delivery) => delivery.version === requestedDeliveryVersion);
  const deliveries = requestedDeliveryVersion === undefined ? session.deliveries : selected ? [selected] : [];
  const preview = session.p1Features?.readOnlyPreview === true;
  const report = requestedDeliveryVersion === undefined ? session.report : selected?.report;
  const review = report && 'taskKind' in report && report.taskKind === 'review' ? report as ReviewReport : null;
  const analysis = report && !('taskKind' in report) ? report as AnalysisReport : null;
  if (requestedDeliveryVersion !== undefined && !selected) {
    return <div className="v3-empty" data-testid="result"><p role="status">指定的成果版本不可用。</p>
      <a href={v3Link('/w/' + encodeURIComponent(session.task.publicNumber))}>查看工作项</a>
    </div>;
  }
  if (deliveries.length === 0) return <div className="v3-empty" data-testid="result">{preview ? '该工作项没有已发布的成果。' : copy.empty.deliveries}</div>;
  const versions = session.deliveries.length > 1 ? <nav className="v3-row v3-gap" aria-label="成果版本">
    {session.deliveries.map((delivery) => <a key={delivery.version} aria-current={requestedDeliveryVersion === delivery.version ? 'page' : undefined}
      href={v3Link('/w/' + encodeURIComponent(session.task.publicNumber) + '?delivery=' + delivery.version)}>v{delivery.version}</a>)}
  </nav> : null;
  if (preview) return <div className="v3-results" data-testid="result">
    {versions}
    {deliveries.map((delivery) => <PreviewDelivery key={delivery.version} delivery={delivery} />)}
  </div>;
  return (
    <div className="v3-results" data-testid="result">
      {versions}
      {session.mr && (requestedDeliveryVersion === undefined || requestedDeliveryVersion === session.task.deliveryVersion) && (
        <Section title="MR">
          <DefinitionList items={[
            { label: 'MR', value: <span className="v3-mono">!{session.mr.iid}{session.mr.simulated ? '（模拟）' : ''}</span> },
            { label: '候选提交', value: <span className="v3-mono">{session.mr.sha.slice(0, 12)}</span> },
            { label: '平台验证', value: session.evidence?.passed ? <Chip tone="ok">通过</Chip> : '未通过' },
            { label: '未验证项', value: (session.evidence?.checks ?? []).filter((check) => check.result === 'unverified').map((check) => check.text).join('；') || '无' },
          ]} />
          <p className="v3-tiny">{copy.mergeByHuman}</p>
        </Section>
      )}
      {session.p1Features?.deliveryComments && session.deliveries.length > 1 && <CompareFrozenDeliveries taskId={session.task.id} versions={session.deliveries.map((delivery) => delivery.version)} />}
      {review && <Section title="评审意见"><ReviewResult report={review} /></Section>}
      {analysis && <Section title="分析报告"><AnalysisResult report={analysis} /></Section>}
      {session.p1Features?.falsePass && deliveries.filter((delivery) => delivery.kind === 'report').map((delivery) =>
        <FalsePassPanel key={delivery.version} taskId={session.task.id} deliveryVersion={delivery.version} accepted={delivery.status === 'accepted'} />)}
      {deliveries.filter((delivery) => delivery.kind === 'coding').map((delivery) => (
        <Section key={delivery.version} title={`开发成果 v${delivery.version}`}>
          <DefinitionList items={[
            { label: '状态', value: <Chip tone={delivery.status === 'accepted' ? 'ok' : delivery.status === 'rejected' ? 'err' : 'warn'}>{delivery.status === 'accepted' ? '已通过' : delivery.status === 'rejected' ? '返工' : '待审'}</Chip> },
            { label: '基线', value: <span className="v3-mono">{delivery.baseSha.slice(0, 12)}</span> },
            { label: '候选', value: <span className="v3-mono">{(delivery.commitSha ?? '').slice(0, 12) || '—'}</span> },
            { label: '提交时间', value: <Time value={delivery.submittedAt} /> },
          ]} />
          {delivery.reworkComment && <p className="v3-tiny">返工意见：{delivery.reworkComment}</p>}
          {session.p1Features && !session.p1Features.deliveryComments && delivery.codingArtifacts &&
            <FrozenDeliveryEvidence evidence={delivery.codingArtifacts} />}
          {session.p1Features?.falsePass && <FalsePassPanel taskId={session.task.id} deliveryVersion={delivery.version} accepted={delivery.status === 'accepted'} />}
          {session.p1Features?.deliveryComments && <FrozenDeliveryReview taskId={session.task.id} version={delivery.version} evidence={delivery.codingArtifacts} refreshKey={session.task.version}
            selected={commentSelection[delivery.version]} onSelection={reviewVersion === delivery.version ? (ids) => onSelection(delivery.version, ids) : undefined} />}
          {session.deliveryDecisions?.filter((decision) => decision.deliveryVersion === delivery.version).map((decision) => (
            <p key={decision.id} className="v3-tiny">{decision.decidedBy} · <Time value={decision.decidedAt} />
              {decision.comment && decision.comment !== delivery.reworkComment && ' · ' + decision.comment}
              {decision.reworkState && reworkLabels[decision.reworkState] && ' · ' + reworkLabels[decision.reworkState]}
              {decision.needsReconciliation && decision.reworkState !== 'unknown' ? ' · 正在核对回执' : ''}
            </p>
          ))}
        </Section>
      ))}
    </div>
  );
}

const reworkLabels: Record<string, string> = {
  queued: '待派发返工', accepted: '已接收返工', running: '正在返工', unknown: '返工结果待核对',
  succeeded: '返工已交付', failed: '返工未完成',
};

const verificationStatus = {
  passed: { label: '通过', tone: 'ok' },
  not_passed: { label: '未通过', tone: 'err' },
  unverified: { label: '未验证', tone: 'muted' },
} as const;
const verificationCheckStatus = { pass: 'passed', fail: 'not_passed', unverified: 'unverified' } as const;

function PreviewDelivery({ delivery }: { delivery: DeliveryView }) {
  const report = delivery.report;
  const review = report && 'taskKind' in report && report.taskKind === 'review' ? report : null;
  const analysis = report && !('taskKind' in report) ? report : null;
  const verification = delivery.previewVerification;
  const state = verificationStatus[verification?.status ?? 'unverified'];
  const candidate = verification?.commitSha ?? delivery.commitSha;
  const kind = delivery.kind === 'coding' ? '开发成果' : review ? '评审报告' : analysis ? '分析报告' : '报告';
  return <Section title={`${kind} v${delivery.version}`}>
    <DefinitionList items={[
      { label: '状态', value: <PublishedDeliveryStatus status={delivery.status} /> },
      { label: '基线', value: <span className="v3-mono">{delivery.baseSha.slice(0, 12)}</span> },
      { label: '候选', value: <span className="v3-mono">{candidate?.slice(0, 12) || '—'}</span> },
      { label: '提交时间', value: <Time value={delivery.submittedAt} /> },
      { label: '验证状态', value: <Chip tone={state.tone}>{state.label}</Chip> },
    ]} />
    {delivery.reworkComment && <p className="v3-tiny">返工意见：{delivery.reworkComment}</p>}
    {verification?.checks.length ? <ul className="v3-rows" aria-label="验证检查">
      {verification.checks.map((check, index) => {
        const state = verificationStatus[verificationCheckStatus[check.result]];
        return <li key={index} className="v3-row"><span className="v3-grow">{check.text}</span><Chip tone={state.tone}>{state.label}</Chip></li>;
      })}
    </ul> : <p className="v3-tiny">该版本没有保留逐项验证记录。</p>}
    {review && <ReviewResult report={review} preview />}
    {analysis && <AnalysisResult report={analysis} />}
    {delivery.kind === 'report' && !review && !analysis && <p className="v3-tiny">该版本没有保留可查看的报告。</p>}
    {delivery.kind === 'coding' && <Section title="冻结差异"><FrozenDeliveryEvidence evidence={delivery.codingArtifacts} /></Section>}
  </Section>;
}

function ReviewResult({ report, preview = false }: { report: ReviewReport; preview?: boolean }) {
  const blocking = report.findings.filter((finding) => finding.level === 'blocking').length;
  const suggestions = report.findings.length - blocking;
  return (
    <div>
      <div className="v3-result-head">
        <Chip tone={blocking ? 'err' : 'muted'}>阻塞 {blocking}</Chip>
        <Chip tone="run">建议 {suggestions}</Chip>
        <span className="v3-grow" />
        {!preview && <span className="v3-tiny">已以员工账号发到 MR</span>}
      </div>
      {report.findings.length === 0 && <p className="v3-tiny">本次没有可行动的意见。</p>}
      {report.findings.map((finding) => (
        <div key={finding.id} className={`v3-finding v3-finding-${finding.level === 'blocking' ? 'blocking' : 'suggestion'}`}>
          <div className="v3-finding-title"><strong>{finding.level === 'blocking' ? '阻塞' : '建议'} · {finding.evidenceIds[0] ?? ''}</strong></div>
          <p>{finding.description}</p>
        </div>
      ))}
      {!preview && <p className="v3-tiny">{copy.reviewNoAction}</p>}
    </div>
  );
}

function AnalysisResult({ report }: { report: AnalysisReport }) {
  const tone = report.confidence === 'high' ? 'ok' : report.confidence === 'medium' ? 'warn' : 'err';
  return (
    <div>
      <h4>{report.conclusion} <Chip tone={tone}>可信度 {report.confidence === 'high' ? '高' : report.confidence === 'medium' ? '中' : '低'}</Chip></h4>
      {report.unreadSystems.length > 0 && <p className="v3-tiny">没有读取：{report.unreadSystems.join('、')}</p>}
      <Section title="依据">
        <ul className="v3-rows">{report.claims.map((claim, index) => (
          <li key={index} className="v3-row"><Chip tone={claim.status === 'confirmed' ? 'ok' : 'err'}>{claim.status === 'confirmed' ? '已确认' : '未能确认'}</Chip><span className="v3-grow">{claim.text}</span></li>
        ))}</ul>
      </Section>
      {report.notRuledOut.length > 0 && <Section title="没有排除的可能"><ul className="v3-rows">{report.notRuledOut.map((item) => <li key={item} className="v3-row">{item}</li>)}</ul></Section>}
      {report.recommendation && <Section title="建议"><p>{report.recommendation}</p></Section>}
    </div>
  );
}
