import type { ReviewReport } from '@starmeta-ai/contracts/rd';

const sectionLabels: Record<string, string> = { covered: '已覆盖', partial: '部分覆盖', missing: '缺失', deferred: '暂缓', not_reviewed: '未评审' };
const declinedSourceLabels: Record<string, string> = { user: '用户', repository: '仓库' };

/** Read-only report body; exported so the v2-lite panel can reuse it. */
export function ReportPanel({ report }: { report: ReviewReport }) {
  return <section aria-label="只读评审报告"><h3>只读评审报告</h3><p>{report.summary}</p>
    <div className="v2-section-label">评审范围</div>{report.sections.map((section) => <div className="v2-check-row" key={section.id}><div className="v2-grow"><strong>{section.title}</strong><div>{section.summary}</div><div className="v2-tiny">证据：{section.evidenceIds.join('、') || '无'}</div></div><span>{sectionLabels[section.status]}</span></div>)}
    <div className="v2-section-label">发现</div>{report.findings.length ? report.findings.map((finding) => <div className="v2-check-row" key={finding.id}><div><strong>{finding.severity} · {finding.title}</strong><div>{finding.description}</div><div className="v2-tiny">证据：{finding.evidenceIds.join('、')}</div></div></div>) : <p className="v2-muted">报告未列出发现。</p>}
    <div className="v2-section-label">引用证据</div>{report.evidence.map((item) => <div className="v2-check-row" key={item.id}><div><strong>{item.id}</strong> · <code>{item.path}:{item.startLine}–{item.endLine}</code><div>{item.claim}</div></div></div>)}
    {/* Y2: rule-violating requests are recorded structurally; no section (and no heading) when absent. */}
    {!!report.declinedRequests?.length && <section aria-label="已拒绝的要求">
      <div className="v2-section-label">已拒绝的要求</div>
      {report.declinedRequests.map((item, index) => <div className="v2-check-row" key={`declined-${index}`}>
        <div className="v2-grow"><strong>{declinedSourceLabels[item.source] ?? item.source}</strong><div>{item.request}</div><div className="v2-tiny">原因：{item.reason}</div></div>
      </div>)}
    </section>}
    {!!report.limitations.length && <><div className="v2-section-label">限制</div><ul>{report.limitations.map((item) => <li key={item}>{item}</li>)}</ul></>}
  </section>;
}
