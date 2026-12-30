import type { EmployeeGrowthEvidence } from '@starmeta-ai/contracts/rd/browser';

type Evidence = Omit<EmployeeGrowthEvidence, 'windowDays' | 'byProject'>;

function Rejections({ counts }: { counts: Evidence }) {
  return <div className="tiny">
    {counts.rejected ? <>退回 {counts.rejected} 项 · 同一原因 {counts.sameCause} · 其他原因 {counts.unrelated} · 待确认 {counts.unknown} · 未关联经验 {counts.unlinked}</>
      : '暂无退回记录'}
  </div>;
}

export function GrowthEvidence({ evidence }: { evidence?: EmployeeGrowthEvidence | undefined }) {
  if (!evidence) return null;
  return <section aria-label="成长证据">
    <div className="grp-t">成长证据 <span>近 {evidence.windowDays} 天新建的 {evidence.total} 项主任务</span></div>
    <div className="kpis four">
      <div className="kpi"><b>{evidence.selected}</b><span>附带经验</span></div>
      <div className="kpi"><b>{evidence.executed}</b><span>用过工具</span></div>
      <div className="kpi"><b>{evidence.verified}</b><span>独立验证通过</span></div>
      <div className="kpi"><b>{evidence.reviewed}</b><span>已审阅</span></div>
    </div>
    <Rejections counts={evidence} />
    {evidence.byProject.length > 0 && <details>
      <summary>按项目查看</summary>
      {evidence.byProject.map(row => <div key={row.projectId}>
        <div className="grp-t">{row.projectName} <span>{row.total} 项主任务</span></div>
        <div className="tiny">附带经验 {row.selected} · 用过工具 {row.executed} · 独立验证通过 {row.verified} · 已审阅 {row.reviewed}</div>
        <Rejections counts={row} />
      </div>)}
    </details>}
    <div className="tip">每项单独统计。同一主任务退回多次只算一次，优先统计因相同原因退回的任务。想知道员工有没有照着经验做，请看具体操作。</div>
  </section>;
}
