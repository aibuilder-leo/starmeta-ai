import type { ReactNode } from 'react';
import type { AnalysisEvidenceRef, AnalysisReport } from '@starmeta-ai/contracts/rd';
import { Markdown } from '../Markdown';
import './analysis-details.css';

const confidence = { high: '高', medium: '中', low: '低' };

function Reference({ reference }: { reference: AnalysisEvidenceRef }) {
  if (reference.type === 'observation') return <>观察记录 <code>{reference.observationId}</code></>;
  if (reference.type === 'change') return <>变更 <code>{reference.ref}</code></>;
  const { path, startLine, endLine, sha } = reference;
  return <>
    <code>{path}:{startLine}{endLine !== startLine && '–' + endLine}</code>
    <code title={sha}>@{sha.slice(0, 8)}</code>
  </>;
}

export function AnalysisDetails({ report, children }: { report: AnalysisReport; children?: ReactNode }) {
  const unread = report.unreadSystems?.map(name => name === 'monitor' ? '监控' : name === 'log' ? '日志' : name);
  return <div className="analysis-details">
    <div className="analysis-heading">
      <h3>分析结论</h3>
      {report.confidence && <span>可信度{confidence[report.confidence]}</span>}
      {!!unread?.length && <span>未读取{unread.join('、')}</span>}
    </div>
    <Markdown text={report.conclusion} className="shell-answer" headingTag="h3" />
    {report.recommendation && <>
      <h3>员工建议</h3>
      <Markdown text={report.recommendation} className="shell-answer" headingTag="h3" />
    </>}
    {children}
    {!!report.claims?.length && <>
      <div className="analysis-heading"><h3>分析依据</h3><span>{report.claims.length} 条</span></div>
      <ol className="analysis-claims" aria-label="分析依据">
        {report.claims.map((claim, index) => (
          <li key={index}>
            <span className={'analysis-status ' + claim.status}>{claim.status === 'confirmed' ? '已确认' : '待核实'}</span>
            <div>
              <p>{claim.text}</p>
              {!!claim.evidence.length && <ul aria-label="引用来源">
                {claim.evidence.map((ref, i) => <li key={i}><Reference reference={ref} /></li>)}
              </ul>}
            </div>
          </li>
        ))}
      </ol>
    </>}
    {!!report.notRuledOut?.length && <>
      <h3>尚未排除</h3>
      <ul className="analysis-limits">{report.notRuledOut.map((item, i) => <li key={i}>{item}</li>)}</ul>
    </>}
  </div>;
}
