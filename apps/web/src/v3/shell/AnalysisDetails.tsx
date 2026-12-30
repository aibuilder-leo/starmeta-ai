import { useState, type ReactNode } from 'react';
import { incidentChanges, incidentPostmortem, type AnalysisEvidenceRef, type AnalysisReport, type IncidentMeta } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';
import { Markdown, TaskText } from '../Markdown';
import { unreadSummary } from './evidence';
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

/** 告警发起的排查才算线上问题：复盘草稿和相关变更只在这时出现。 */
export function incidentMetaOf(session: Pick<V3Session, 'task'>): IncidentMeta | undefined {
  const { task } = session;
  if (task.target?.type !== 'alert') return undefined;
  return { title: task.title, publicNumber: task.publicNumber, alertId: task.target.externalId, systemId: task.target.systemId,
    employeeName: task.employeeName };
}

function Postmortem({ report, incident }: { report: AnalysisReport; incident: IncidentMeta }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try { await navigator.clipboard.writeText(incidentPostmortem(report, incident)); setState('copied'); }
    catch { setState('failed'); }
  };
  return <div className="analysis-postmortem">
    <button type="button" className="btn sm" onClick={() => void copy()}>复制复盘草稿</button>
    <span role="status">{state === 'copied' ? '已复制，发布前请负责人核对' : state === 'failed' ? '无法写入剪贴板，请检查浏览器权限' : '按报告整理，已确认与待核实分开'}</span>
  </div>;
}

export function AnalysisDetails({ report, incident, children }: { report: AnalysisReport; incident?: IncidentMeta | undefined; children?: ReactNode }) {
  const unread = unreadSummary(report.unreadSystems ?? []);
  const changes = incident && report.claims ? incidentChanges(report) : [];
  return <div className="analysis-details">
    {incident && <p className="analysis-incident">线上问题 · 告警 <code>{incident.alertId}</code>{incident.systemId && <> · 系统 <code>{incident.systemId}</code></>}</p>}
    <div className="analysis-heading">
      <h3>{incident ? '排查结论' : '分析结论'}</h3>
      {report.confidence && <span>可信度{confidence[report.confidence]}</span>}
      {unread && <span title={report.unreadSystems.join('、')}>{unread}</span>}
    </div>
    <Markdown text={report.conclusion} className="shell-answer" headingTag="h3" />
    {report.recommendation && report.recommendation !== report.conclusion && <>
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
              <TaskText text={claim.text} />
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
      <ul className="analysis-limits">{report.notRuledOut.map((item, i) => <li key={i}><TaskText text={item}/></li>)}</ul>
    </>}
    {changes.length > 0 && <>
      <h3>相关变更</h3>
      <ul className="analysis-limits" aria-label="相关变更">{changes.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul>
    </>}
    {incident && <Postmortem report={report} incident={incident} />}
  </div>;
}
