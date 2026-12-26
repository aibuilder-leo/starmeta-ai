import type { EmployeeGrowthEvidence } from '@starmeta-ai/contracts/rd/browser';

type Evidence = Omit<EmployeeGrowthEvidence, 'windowDays' | 'byProject'>;

function Rejections({ counts }: { counts: Evidence }) {
  return <div className="tiny">
    {counts.rejected ? <>退回 {counts.rejected} 项 · 同因 {counts.sameCause} · 无关 {counts.unrelated} · 未判定 {counts.unknown} · 未关联经验 {counts.unlinked}</>
      : '暂无退回记录'}
  </div>;
}

export function GrowthEvidence({ evidence }: { evidence?: EmployeeGrowthEvidence | undefined }) {
  if (!evidence) return null;
  return <section aria-label="成长证据">
    <div className="grp-t">成长证据 <span>近 {evidence.windowDays} 天新建的 {evidence.total} 个主工作项</span></div>
    <div className="kpis four">
      <div className="kpi"><b>{evidence.selected}</b><span>选入经验</span></div>
      <div className="kpi"><b>{evidence.executed}</b><span>有工具操作</span></div>
      <div className="kpi"><b>{evidence.verified}</b><span>独立验证通过</span></div>
      <div className="kpi"><b>{evidence.reviewed}</b><span>已审阅</span></div>
    </div>
    <Rejections counts={evidence} />
    {evidence.byProject.length > 0 && <details>
      <summary>按项目查看</summary>
      {evidence.byProject.map(row => <div key={row.projectId}>
        <div className="grp-t">{row.projectName} <span>{row.total} 个主工作项</span></div>
        <div className="tiny">选入经验 {row.selected} · 有工具操作 {row.executed} · 独立验证通过 {row.verified} · 已审阅 {row.reviewed}</div>
        <Rejections counts={row} />
      </div>)}
    </details>}
    <div className="tip">每项指标独立计数。同一主工作项多次退回只计一次，优先计已确认的同因。经验选入和工具操作都无法证明员工采纳了某条经验。</div>
  </section>;
}
