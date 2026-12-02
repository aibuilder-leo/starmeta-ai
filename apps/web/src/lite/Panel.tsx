import { useRef } from 'react';
import { CodingArtifactsPanel } from '../studio/CodingArtifactsPanel';
import { formatDuration } from '../v2/common';
import { ReportPanel } from '../v2/SessionPage';
import type { SessionView } from '../v2/types';
import { KnowledgeReferences, StepList, reasonLabel } from './Flow';
import { checkLabels, modeLabel, queueReasonText, testLabels } from './status';

export type PanelTab = 'plan' | 'changes';
const tabs: Array<[PanelTab, string]> = [['plan', '计划'], ['changes', '变更']];

export function Panel({ view, tab, setTab, version, setVersion, close, baseBranch, runtime }: {
  view: SessionView;
  tab: PanelTab;
  setTab: (tab: PanelTab) => void;
  version: number;
  setVersion: (version: number) => void;
  close: () => void;
  baseBranch: string | null;
  runtime?: string;
}) {
  const tabRefs = useRef<Record<PanelTab, HTMLButtonElement | null>>({ plan: null, changes: null });
  const delivery = view.deliveries?.find((item) => item.version === version);
  const evidence = delivery?.evidence ?? (version === view.task.deliveryVersion ? view.evidence : null);
  const publishing = view.task.state === 'waiting' && view.task.waitReason === 'publish';
  const publishConflict = view.task.state === 'failed' && view.failure?.code === 'publish_conflict';
  const isReport = delivery?.kind === 'report' || (delivery === undefined && view.task.kind === 'review');
  const files = delivery?.codingArtifacts?.totals?.files ?? delivery?.codingArtifacts?.files.length;
  const plan = view.plan;
  const extras = view.session.plan?.extras;
  const budget = view.task.budget;
  const select = (next: PanelTab) => { setTab(next); tabRefs.current[next]?.focus(); };
  return <aside className="lt-panel" aria-label="工作面板">
    <div className="lt-tabs" role="tablist" aria-label="工作面板" onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const index = tabs.findIndex(([value]) => value === tab);
      const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]![0];
      select(next);
    }}>
      {tabs.map(([value, label]) => <button key={value} role="tab" id={`lt-tab-${value}`} aria-selected={tab === value} aria-controls={`lt-tabpanel-${value}`}
        ref={(node) => { tabRefs.current[value] = node; }} className={tab === value ? 'on' : ''} tabIndex={tab === value ? 0 : -1}
        onClick={() => setTab(value)}>{label}{value === 'changes' && files !== undefined ? ` ${files}` : ''}</button>)}
      <button className="lt-icon-btn lt-x" aria-label="关闭面板" onClick={close}>×</button>
    </div>
    <div className="lt-pbody" role="tabpanel" id={`lt-tabpanel-${tab}`} aria-labelledby={`lt-tab-${tab}`}>
      {tab === 'plan' && <>
        <div className="lt-psec">步骤</div>
        {plan ? <StepList view={view} /> : <div className="lt-empty">计划尚未公示</div>}
        <KnowledgeReferences knowledge={view.session.knowledge} />
        {plan && <>
          <div className="lt-psec">验收条件</div>
          <ul className="lt-steps">{plan.acceptance.map((item) => <li key={item}><span className="lt-fg3">·</span><span>{item}</span></li>)}</ul>
          <div className="lt-psec">改动范围</div>
          <div className="lt-sm">{view.task.kind === 'review' ? '只读' : plan.allowedPaths.join('、') || '无'}</div>
        </>}
        {!!extras?.assumptions?.length && <><div className="lt-psec">计划假设</div>{extras.assumptions.map((item) => <div className="lt-sm" key={item}>{item}</div>)}</>}
        {!!extras?.apiChanges?.length && <><div className="lt-psec">接口变更</div>{extras.apiChanges.map((item) => <div className="lt-sm" key={item}>{item}</div>)}</>}
        <div className="lt-psec">运行信息</div>
        <dl className="lt-kv lt-sm">
          <dt>负责</dt><dd>{view.task.employeeName ?? '全栈研发'} · {modeLabel(view.task.kind)}</dd>
          <dt>运行位置</dt><dd>{runtime === 'fake' ? '本地 · 模拟运行' : view.session.runner === 'cloud' ? '模拟云端' : '本地 · 隔离工作区'}</dd>
          <dt>配置版本</dt><dd>{view.task.configuration?.revisionId ?? '—'}</dd>
          <dt>基线</dt><dd className="lt-mono">{baseBranch ? `${baseBranch}@` : ''}{(view.task.baseSha ?? '').slice(0, 7) || '—'}</dd>
          <dt>用时</dt><dd>{formatDuration(budget.spentMs ?? 0)}</dd>
          {view.session.queueReason && <><dt>排队原因</dt><dd>{queueReasonText(view.session.queueReason) ?? '排队中'}</dd></>}
        </dl>
      </>}
      {tab === 'changes' && <>
        {(view.deliveries?.length ?? 0) > 1 && <label className="lt-field">交付版本
          <select className="lt-in" aria-label="交付版本" value={version} onChange={(event) => setVersion(Number(event.target.value))}>
            {view.deliveries!.map((item) => <option key={item.version} value={item.version}>v{item.version} · {{ submitted: '待审阅', accepted: '已完成', rejected: '已返工' }[item.status as 'submitted' | 'accepted' | 'rejected'] ?? item.status}</option>)}
          </select>
        </label>}
        {version !== view.task.deliveryVersion && <p className="lt-hint">正在查看历史交付；处理区操作针对当前 v{view.task.deliveryVersion}。</p>}
        <p className="lt-sm lt-fg3">分支 <code>{view.task.branch}</code>{publishing ? ' · 结果未确认' : publishConflict ? ' · 发布未完成' : delivery?.mr?.url && <> · <a href={delivery.mr.url} target="_blank" rel="noreferrer">{delivery.mr.simulated ? '模拟 MR' : `MR !${delivery.mr.iid}`}</a></>}</p>
        {publishing && <p className="lt-hint" role="status">发布结果未确认，不会显示为已完成。平台会自动核对远端，也可以在处理区手动核对。</p>}
        {!delivery && !publishing && <div className="lt-empty">还没有交付记录。</div>}
        {delivery?.kind === 'coding' && <div style={{ marginTop: 10 }}><CodingArtifactsPanel artifacts={delivery.codingArtifacts} baseSha={delivery.baseSha ?? evidence?.baseSha} commitSha={evidence?.commitSha} name={`${view.task.publicNumber}-v${delivery.version}`} /></div>}
        {delivery?.kind === 'report' && (delivery.report ? <ReportPanel report={delivery.report} /> : <div className="lt-empty">评审报告不可用。</div>)}
        {!delivery && isReport && view.evidence === null && view.task.kind === 'review' && <p className="lt-hint">只读评审交付的是报告；完成后会显示在版本选择器里。</p>}
        {evidence ? <section aria-label="验证结果">
          <div className="lt-psec">验证 · 提交 <code>{evidence.commitSha}</code></div>
          {evidence.checks.some((check) => check.result === 'unverified') && <p className="lt-hint">部分验收项未验证，仍需人工核对。</p>}
          {evidence.tests.map((test, index) => <div className="lt-vr" key={`test-${index}`}>
            <span className={`lt-dot ${test.status === 'pass' ? 'ok' : test.status === 'fail' ? 'err' : 'warn'}`} />
            <span className="lt-c lt-grow lt-ell">{test.cmd}</span>
            <span>{test.status ? testLabels[test.status] ?? test.status : '状态未记录'}</span>
            {test.reason && <span className="lt-chip">{reasonLabel(test.reason)}</span>}
          </div>)}
          {evidence.checks.map((check, index) => <div className="lt-vr" key={`check-${index}`}>
            <span className={`lt-dot ${check.result === 'pass' ? 'ok' : check.result === 'fail' ? 'err' : 'warn'}`} />
            <span className="lt-grow">{check.text}{check.basis && <span className="lt-hint" style={{ display: 'block' }}>{check.basis}</span>}</span>
            <span>{checkLabels[check.result] ?? check.result}</span>
          </div>)}
        </section> : <p className="lt-hint">还没有验证记录。</p>}
      </>}
    </div>
  </aside>;
}
