import { useCallback, useEffect, useState } from 'react';
import { post, rd, RdApiError } from '../studio/api';
import { CodingArtifactsPanel } from '../studio/CodingArtifactsPanel';
import { ActionDock } from './ActionDock';
import { Avatar, checkpointLabels, Empty, errorText, Failure, formatDateTime, formatDuration, formatTime, publishConflictText, ruleLabels, short, sourceLabel, Status } from './common';
import { ReportPanel } from './ReportPanel';
import { sessionLink, routeLink } from './router';
import { useSession } from './useSession';
import type { EmployeeView, SessionBudgetView, SessionView } from './types';

type PanelTab = 'plan' | 'changes' | 'verify' | 'run';
const panelTabs: Array<[PanelTab, string]> = [['plan', '计划'], ['changes', '变更'], ['verify', '验证'], ['run', '运行']];
const testLabels: Record<string, string> = { pass: '通过', fail: '失败', unknown: '未验证', timeout: '超时', cancelled: '已取消' };
const eventLabels: Record<string, string> = { 'session.assigned': '已分配员工', 'task.updated': '会话状态已更新', 'plan.revised': '计划已修订' };
const executionLabels: Record<string, string> = {
  submitting: '提交中', accepted: '已接受', running: '运行中', succeeded: '已完成', failed: '失败',
  cancel_requested: '停止确认中', stop_unconfirmed: '停止确认中', reconciling: '停止确认中', stopped_confirmed: '已确认停止',
};

function Timeline({ view, openPlan }: { view: SessionView; openPlan: () => void }) {
  const entries = [
    ...view.timeline.map((event) => ({ kind: 'event' as const, at: event.at, event })),
    ...view.session.checkpoints.map((checkpoint) => ({ kind: 'checkpoint' as const, at: checkpoint.createdAt, checkpoint })),
    ...(view.notes ?? []).filter((note) => note.kind === 'note' || note.kind === 'pending_scope')
      .map((note) => ({ kind: 'note' as const, at: note.createdAt ?? '', note })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const groups: Array<{ kind: 'steps'; at: string; summaries: string[] } | (typeof entries)[number]> = [];
  for (const entry of entries) {
    if (entry.kind === 'event' && ['timeline.step', 'task.updated', 'session.assigned'].includes(entry.event.type)) {
      const summary = entry.event.summary === entry.event.type ? eventLabels[entry.event.type] ?? entry.event.summary : entry.event.summary;
      const last = groups.at(-1);
      if (last?.kind === 'steps') last.summaries.push(summary);
      else groups.push({ kind: 'steps', at: entry.at, summaries: [summary] });
    } else groups.push(entry);
  }
  return <div className="v2-stream-inner">
    <div className="v2-user-bubble">{view.task.goal}</div>
    {view.session.parent && <p className="v2-muted">属于 <a href={sessionLink(view.session.parent.publicNumber)}>{view.session.parent.publicNumber}</a></p>}
    {view.plan && <button className="v2-plan-chip" onClick={openPlan}>计划 · {view.plan.stages.length} 个阶段 · {view.plan.status === 'published' ? '已公示' : view.plan.status} <span>查看计划 →</span></button>}
    {!!view.session.children?.length && <section aria-label="并行子会话"><div className="v2-section-label">并行子会话</div>
      {view.session.children.map((child) => <a className="v2-check-row" key={child.id} href={sessionLink(child.publicNumber)}>
        <div className="v2-grow"><strong>{child.childKey} · {child.goal}</strong><div className="v2-tiny">{child.publicNumber}{child.queueReason ? ` · ${child.queueReason}` : ''}</div></div>
        <Status state={child.state} wait={child.waitReason} /><span>{child.runner === 'cloud' ? '模拟云端' : child.runner === 'local' ? '本地' : '排队中'}</span>
      </a>)}
    </section>}
    {groups.map((entry, index) => entry.kind === 'steps'
      ? <details className="v2-step" key={`steps-${index}`}><summary>已执行 {entry.summaries.length} 步</summary><ul>{entry.summaries.map((summary, n) => <li key={n}>{summary}</li>)}</ul></details>
      : entry.kind === 'checkpoint'
        ? <div className="v2-checkpoint" key={`cp-${entry.checkpoint.seq}`}><span>{checkpointLabels[entry.checkpoint.kind] ?? entry.checkpoint.kind}</span><time>{formatDateTime(entry.at)}</time></div>
        : entry.kind === 'note'
          ? <div className="v2-user-bubble" key={`note-${entry.note.id}`}>{entry.note.text}{entry.note.kind === 'pending_scope' && <div className="v2-tiny">范围调整尚未纳入执行</div>}</div>
        : <div className="v2-event" key={entry.event.eventId}><span className="v2-tiny">{view.task.employeeName} · {formatTime(entry.at)}</span><p>{entry.event.summary === entry.event.type ? eventLabels[entry.event.type] ?? entry.event.summary : entry.event.summary}</p></div>)}
  </div>;
}


function WorkspacePanel({ view, tab, setTab, close }: { view: SessionView; tab: PanelTab; setTab: (tab: PanelTab) => void; close: () => void }) {
  const [version, setVersion] = useState(view.task.deliveryVersion);
  useEffect(() => setVersion(view.task.deliveryVersion), [view.task.deliveryVersion]);
  const delivery = view.deliveries?.find((item) => item.version === version);
  const evidence = delivery?.evidence ?? (version === view.task.deliveryVersion ? view.evidence : null);
  const auth = view.session.plan?.authorization;
  const budget = view.task.budget as SessionBudgetView;
  const costMetered = budget.costUnknown === false;
  const wallUsage = `${formatDuration(budget.spentMs ?? 0)} / ${formatDuration(budget.maxWallMs ?? 0)}`;
  const costUsage = !costMetered ? '未计量'
    : (budget.maxModelCostMilli ?? 0) > 0
      ? `${Math.trunc(budget.spentModelCostMilli ?? 0)} / ${Math.trunc(budget.maxModelCostMilli ?? 0)} 毫`
      : `已计量 ${Math.trunc(budget.spentModelCostMilli ?? 0)} 毫`;
  const publishing = view.task.state === 'waiting' && view.task.waitReason === 'publish';
  const publishConflict = view.task.state === 'failed' && view.failure?.code === 'publish_conflict';
  return <aside className="v2-panel" aria-label="工作面板">
    <div className="v2-panel-tabs" role="tablist" aria-label="工作面板">
      {panelTabs.map(([value, label]) => <button role="tab" aria-selected={tab === value} className={tab === value ? 'on' : ''} onClick={() => setTab(value)} key={value}>{label}</button>)}
      <button className="v2-panel-close" aria-label="收起工作面板" onClick={close}>×</button>
    </div>
    <div className="v2-panel-body">
      {tab === 'plan' && <>{view.plan ? <>
        <div className="v2-section-label">计划 · {view.plan.status === 'published' ? '已公示' : view.plan.status} · v{view.plan.version}</div>
        <ol className="v2-plan-steps">{view.plan.stages.map((stage, index) => <li key={index}><strong>{stage.name}</strong><span>{stage.detail}</span></li>)}</ol>
        <div className="v2-section-label">验收条件</div><ul>{view.plan.acceptance.map((item) => <li key={item}>{item}</li>)}</ul>
        <div className="v2-section-label">范围与授权</div><dl className="v2-kv"><dt>允许路径</dt><dd>{view.plan.allowedPaths.join('、') || '无'}</dd>
          <dt>计划哈希</dt><dd title={view.plan.planHash}><code>{short(view.plan.planHash)}</code></dd>
          <dt>能力</dt><dd>{auth ? auth.capabilities.join('、') || '无' : '尚未提供'}</dd><dt>命令</dt><dd>{auth ? auth.commands.join('、') || '无' : '尚未提供'}</dd><dt>租约 epoch</dt><dd>{auth?.epoch ?? '—'}</dd>
        <dt>计划修订</dt><dd>{view.timeline.filter((event) => event.type === 'plan.revised').length} 次</dd></dl>
        {view.timeline.filter((event) => event.type === 'plan.revised').map((event) => <div className="v2-checkpoint-item" key={event.eventId}>计划已修订 · {formatDateTime(event.at)}</div>)}
        {!!view.session.plan?.extras.riskyActions?.length && <><div className="v2-section-label">风险动作</div><ul>{view.session.plan.extras.riskyActions.map((item, index) => <li key={index}>{ruleLabels[item.ruleId]}：{item.detail}</li>)}</ul></>}
        {!!view.session.plan?.extras.assumptions?.length && <><div className="v2-section-label">假设</div><ul>{view.session.plan.extras.assumptions.map((item) => <li key={item}>{item}</li>)}</ul></>}
        {!!view.session.plan?.extras.apiChanges?.length && <><div className="v2-section-label">接口变更</div><ul>{view.session.plan.extras.apiChanges.map((item) => <li key={item}>{item}</li>)}</ul></>}
      </> : <Empty title="计划尚未公示" />}
        <div className="v2-section-label">已应用记忆 ({view.session.memories?.length ?? 0})</div>
        {view.session.memories?.map((item) => <div className="v2-check-row" key={item.id}>{item.text}</div>)}
        <div className="v2-section-label">已应用技能 ({view.session.skills?.length ?? 0})</div>
        {view.session.skills?.map((item) => <div className="v2-check-row" key={`${item.skillId}:${item.version}`}>{item.skillId} · {item.version}</div>)}
      </>}
      {tab === 'changes' && <>
        {!!view.deliveries?.length && <label className="v2-field">交付版本<select aria-label="交付版本" value={version} onChange={(event) => setVersion(Number(event.target.value))}>{view.deliveries.map((item) => <option value={item.version} key={item.version}>v{item.version} · {({ submitted: '待审阅', accepted: '已完成', rejected: '已返工' } as Record<string, string>)[item.status] ?? item.status}</option>)}</select></label>}
        {version !== view.task.deliveryVersion && <p className="v2-muted">正在查看历史交付；下方操作处理当前 v{view.task.deliveryVersion}。</p>}
        <p className="v2-muted">分支 <code>{view.task.branch}</code>{publishing ? <> · 结果未确认</> : delivery?.mr?.url && <> · <a href={delivery.mr.url} target="_blank" rel="noreferrer">{delivery.mr.simulated ? '模拟 MR' : `MR !${delivery.mr.iid}`}</a></>}</p>
        {publishing && <p className="v2-muted" role="status">发布结果未确认，不会显示为已完成。平台会自动核对远端，也可以在处理区手动核对。</p>}
        {publishConflict && <p className="v2-error" role="alert">{publishConflictText}</p>}
        {!!delivery?.abandonedChildren?.length && <p className="v2-muted" role="note">未完成的子任务：{delivery.abandonedChildren.map((child) => `${child.childKey} · ${child.goal}`).join('、')}</p>}
        {delivery?.kind === 'coding' ? <div className="v2-artifacts"><CodingArtifactsPanel artifacts={delivery.codingArtifacts} baseSha={delivery.baseSha ?? evidence?.baseSha} commitSha={evidence?.commitSha} name={`${view.task.publicNumber}-v${delivery.version}`} /></div>
          : delivery?.kind === 'report' ? delivery.report ? <ReportPanel report={delivery.report} /> : <Empty title="评审报告不可用" /> : <Empty title="还没有交付记录" />}
      </>}
      {tab === 'verify' && (evidence ? <><div className="v2-section-label">平台验证 · {evidence.passed ? '通过' : '未通过'}</div>
        {evidence.checks.some((check) => check.result === 'unverified') && <p className="v2-muted">部分验收项未验证，仍需人工核对。</p>}
        <p className="v2-muted">提交 <code>{short(evidence.commitSha)}</code> · 范围检查 {evidence.rangeCheck === 'pass' ? '通过' : '未通过'}</p>
        {evidence.tests.map((test, index) => <div className="v2-check-row" key={index}><span className={`v2-dot ${test.status === 'pass' ? 'ok' : test.status === 'fail' ? 'err' : 'warn'}`} /><span className="v2-grow">{test.cmd}</span><span>{test.status ? testLabels[test.status] ?? test.status : '状态未记录'}</span></div>)}
        {evidence.checks.map((check, index) => <div className="v2-check-row" key={index}><span className={`v2-dot ${check.result === 'pass' ? 'ok' : check.result === 'fail' ? 'err' : 'warn'}`} /><div className="v2-grow">{check.text}{check.basis && <div className="v2-tiny">{check.basis}</div>}</div><span>{check.result === 'pass' ? '通过' : check.result === 'fail' ? '失败' : '未验证'}</span></div>)}
      </> : <Empty title="还没有验证记录" />)}
      {tab === 'run' && <><dl className="v2-kv"><dt>墙钟预算</dt><dd>{wallUsage}</dd><dt>模型费用</dt><dd>{costUsage}</dd><dt>运行位置</dt><dd>{view.session.runner === 'cloud' ? '模拟云端' : view.session.runner === 'local' ? '本地' : '排队中'}</dd><dt>来源</dt><dd>{sourceLabel(view.session.sourceKind, view.session.triggerName, view.session.sourceRef.targetRef)}</dd><dt>工程师配置</dt><dd>{view.task.configuration?.revisionId ?? '—'}</dd>
        <dt>Bundle</dt><dd title={view.task.configuration?.bundleHash}><code>{short(view.task.configuration?.bundleHash)}</code></dd><dt>配置装载</dt><dd>{view.task.configuration?.loaded ? '已装载' : view.task.configuration?.simulated ? '模拟运行' : '未确认'}</dd>
        <dt>运行回执</dt><dd>{view.runtimeReceipt ? `${view.runtimeReceipt.verification} · ${view.runtimeReceipt.profile} · ${formatDateTime(view.runtimeReceipt.loadedAt)}` : '暂无'}</dd>
        {view.runtimeReceipt && <><dt>已装载工具</dt><dd>{view.runtimeReceipt.effectiveTools.join('、') || '无'}</dd></>}</dl>
        <div className="v2-section-label">执行记录</div>{view.session.executionHandles?.length ? view.session.executionHandles.map((handle) =>
          <div className="v2-checkpoint-item" key={handle.id}><strong>{handle.runnerKind === 'cloud' ? '模拟云端' : '本地'} · {executionLabels[handle.state] ?? handle.state}</strong>
            <span>epoch {handle.epoch} · 租约 {handle.leaseUntil ? formatDateTime(handle.leaseUntil) : '—'}</span></div>) : <Empty title="尚无执行记录" />}
        <div className="v2-section-label">检查点</div>{view.session.checkpoints.length ? view.session.checkpoints.map((checkpoint) => <div className="v2-checkpoint-item" key={checkpoint.seq}><strong>{checkpoint.seq} · {checkpointLabels[checkpoint.kind] ?? checkpoint.kind}</strong><span>{formatDateTime(checkpoint.createdAt)} · epoch {checkpoint.epoch}</span></div>) : <Empty title="尚未产生检查点" />}</>}
    </div>
  </aside>;
}

export interface SessionPageProps { id: string; employees: EmployeeView[]; changed: () => void }

export function SessionPage({ id, employees, changed }: SessionPageProps) {
  const { view, error, refresh } = useSession(id);
  const [tab, setTab] = useState<PanelTab>('plan');
  const [panel, setPanel] = useState(() => window.innerWidth > 1100);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [source, setSource] = useState<{ source: { chatId: string; messageId: string; sentAt: string; goal: string };
    cards: Array<{ kind: string; state: string; at: string; summary: string; card?: {
      publicNumber?: string; employee?: string; project?: string; reassignmentSummary?: string;
      actions?: Array<{ label: string }>; questions?: Array<{ id: string; prompt: string; options: Array<{ id: string; label: string }> }>;
      ruleLabel?: string; paths?: string[]; consequence?: string; deliveryVersion?: number; branch?: string;
      counts?: { pass: number; fail: number; unverified: number };
    } }> } | null>(null);
  const refreshAll = useCallback(async () => { await refresh(); changed(); }, [refresh, changed]);
  useEffect(() => {
    const esc = (event: KeyboardEvent) => { if (event.key === 'Escape') setPanel(false); };
    window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc);
  }, []);
  if (error) return <div className="v2-wrap"><Failure error={error} retry={() => void refresh()} /></div>;
  if (!view) return <div className="v2-wrap v2-muted">正在读取会话…</div>;
  const employee = employees.find((item) => item.id === view.task.employeeId);
  const terminal = ['done', 'partial', 'cancelled'].includes(view.task.state);
  const recoverable = view.task.state !== 'failed' || view.failure?.retryable !== false;
  const perform = async (path: string, body: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true); setNotice('');
    try {
      const result = await post<{ requires?: string }>(path, { expectedVersion: view.task.version, ...body });
      setMessage(''); await refreshAll();
      if (result.requires === 'plan_upgrade') setNotice('补充涉及计划外范围，尚未纳入执行；请另建会话或等待计划调整流程。');
    }
    catch (err) {
      if (err instanceof RdApiError && err.status === 409) { await refreshAll(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(err));
    } finally { setBusy(false); }
  };
  const url = `/api/sessions/${encodeURIComponent(view.task.id)}`;
  return <div className={`v2-session${panel ? ' panel-open' : ''}`}>
    <div className="v2-session-main">
      <header className="v2-session-header"><div className="v2-grow"><div className="v2-row"><h1>{view.task.title}</h1><Status state={view.task.state} wait={view.task.waitReason} /></div>
        <div className="v2-meta"><a href={routeLink(`/e/${encodeURIComponent(view.task.employeeId ?? '')}`)}><Avatar name={view.task.employeeName ?? '员工'} color={employee?.color} id={employee?.id} /> {view.task.employeeName}</a>
          <span>{sourceLabel(view.session.sourceKind, view.session.triggerName, view.session.sourceKind === 'im_wps' ? view.session.sourceRef.chatId : view.session.sourceRef.targetRef)}</span>{view.session.trial && <span>试运行</span>}<span>{view.task.projectName}</span><span>{view.session.runner === 'cloud' ? '模拟云端' : view.session.runner === 'local' ? '本地' : '排队中'}</span><span>{view.task.publicNumber}</span>{view.session.queueReason && <span>{view.session.queueReason}</span>}</div>
          {(view.task.stopping || view.session.executionHandles?.some((handle) => ['cancel_requested', 'stop_unconfirmed', 'reconciling'].includes(handle.state))) && <div className="v2-tiny">停止确认中</div>}</div>
        {['stopped', 'failed'].includes(view.task.state) && recoverable && view.session.autonomyPolicy === 'v2_publish' && <details className="v2-header-menu"><summary className="v2-btn">运行选项</summary>
          <div><button className="v2-btn" disabled={busy} onClick={() => void perform(`${url}/runner`, { runner: 'local' })}>转到本地</button>
            <button className="v2-btn" disabled={busy} onClick={() => void perform(`${url}/runner`, { runner: 'cloud' })}>转到云端</button>
            <button className="v2-btn" disabled={busy} onClick={() => void perform(`${url}/recover`, {})}>从检查点恢复</button></div>
        </details>}
        {view.session.sourceKind === 'im_wps' && <button className="v2-btn" onClick={() => {
          void rd<typeof source>(`${url}/source`).then(setSource).catch((err: unknown) => setNotice(errorText(err)));
        }}>查看来源线程</button>}
        {view.session.autonomyPolicy === 'v2_publish' && ['review', 'done'].includes(view.task.state) && <button className="v2-btn" disabled={busy} onClick={() => {
          setBusy(true);
          void post<{ skill: { id: string } }>(`${url}/package-skill`, {}).then((result) => { location.hash = routeLink(`/knowledge/skills?draft=${encodeURIComponent(result.skill.id)}`); })
            .catch((err: unknown) => setNotice(errorText(err))).finally(() => setBusy(false));
        }}>打包为技能</button>}
        {view.allowedActions?.includes('pause') && <button className="v2-btn quiet" disabled={busy} onClick={() => void perform(`${url}/stop`, { intent: 'pause' })}>暂停</button>}
        {view.allowedActions?.includes('cancel') && <button className="v2-btn quiet danger" disabled={busy} onClick={() => { if (window.confirm('取消后不能恢复此会话，已产生的交付会保留。')) void perform(`${url}/stop`, { intent: 'cancel' }); }}>取消</button>}
        <button className="v2-btn" onClick={() => setPanel(!panel)} aria-label={panel ? '收起工作面板' : '打开工作面板'}>☰ <span className="v2-hide-mobile">工作面板</span></button>
      </header>
      <div className="v2-stream"><Timeline view={view} openPlan={() => { setTab('plan'); setPanel(true); }} /></div>
      <div className="v2-bottom"><div className="v2-bottom-inner">
        <ActionDock key={view.task.id} view={view} refresh={refreshAll} />
        <div className="v2-compose"><textarea aria-label="补充要求" value={message} disabled={terminal || busy} onChange={(event) => setMessage(event.target.value)} placeholder={terminal ? '会话已结束' : '补充要求或调整计划'} onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (message.trim()) void perform(`${url}/messages`, { text: message.trim() }); }
        }} /><div className="v2-compose-bar"><span className="v2-tiny">Enter 发送 · Shift + Enter 换行</span><button className="v2-send" aria-label="发送补充要求" disabled={terminal || busy || !message.trim()} onClick={() => void perform(`${url}/messages`, { text: message.trim() })}>↑</button></div></div>
        <div className="v2-notice" role="status" aria-live="polite">{notice}</div>
      </div></div>
    </div>
    {panel && <><button className="v2-panel-backdrop" aria-label="关闭工作面板" onClick={() => setPanel(false)} /><WorkspacePanel view={view} tab={tab} setTab={setTab} close={() => setPanel(false)} /></>}
    {source && <div className="v2-modal-backdrop" onClick={() => setSource(null)}><div className="v2-modal" role="dialog" aria-label="WPS 来源线程" onClick={(event) => event.stopPropagation()}>
      <div className="v2-row"><h2 className="v2-grow">WPS 来源线程</h2><button className="v2-icon" aria-label="关闭来源线程" onClick={() => setSource(null)}>×</button></div>
      <p>会话：{source.source.chatId}</p><p>消息 ID：{source.source.messageId}</p><p>时间：{formatDateTime(source.source.sentAt)}</p>
      <div className="v2-section-label">派发目标</div><p>{source.source.goal}</p><div className="v2-section-label">发出的卡片</div>
      {source.cards.map((item, index) => <div className="v2-check-row" key={`${item.at}:${index}`}><div>
        <strong>{item.summary}</strong> · {item.kind} · {item.state} · {formatDateTime(item.at)}
        {item.card?.publicNumber && <div>{[item.card.publicNumber, item.card.employee, item.card.project].filter(Boolean).join(' · ')}</div>}
        {item.card?.reassignmentSummary && <div>{item.card.reassignmentSummary}</div>}
        {item.card?.ruleLabel && <div>{item.card.ruleLabel} · {item.card.paths?.join('、')} · {item.card.consequence}</div>}
        {item.card?.counts && <div>交付 v{item.card.deliveryVersion} · {item.card.branch} · 通过 {item.card.counts.pass} / 失败 {item.card.counts.fail} / 未验证 {item.card.counts.unverified}</div>}
        {item.card?.questions?.map((question) => <div key={question.id}>{question.prompt}：{question.options.map((option) => option.label).join(' / ')}</div>)}
        {item.card?.actions?.length ? <div>{item.card.actions.map((action) => action.label).join(' / ')}</div> : null}
      </div></div>)}
    </div></div>}
  </div>;
}
