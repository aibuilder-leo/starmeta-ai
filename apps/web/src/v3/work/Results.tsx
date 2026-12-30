import type { AnalysisReport, ReviewReport } from '@starmeta-ai/contracts/rd';
import { changeRequestTerm, copy, v3Link, withTerm, type CodeHostKind } from '../copy';
import { currentReport, deliveryProof, manualStatus, reviewPublication, testSummary, unreadSummary } from '../shell/evidence';
import { Markdown, markdownText } from '../Markdown';
import type { DeliveryView, V3Session } from '../types';
import { Chip, DefinitionList, Section, Time } from '../ui';
import { CompareFrozenDeliveries, FrozenDeliveryEvidence, FrozenDeliveryReview, PublishedDeliveryStatus } from './DeliveryReview';
import { FalsePassPanel } from './FalsePassPanel';

// A PR can still point at the previous candidate while its replacement is running.
function requestEvidence(session: V3Session) {
  const sha = session.mr?.sha;
  if (!sha) return;
  for (const delivery of session.deliveries) {
    if (delivery.kind !== 'coding' || (delivery.commitSha && delivery.commitSha !== sha)) continue;
    const evidence = delivery.evidence ?? session.evidence;
    if (evidence?.commitSha !== sha || (evidence.deliveryVersion ?? 1) !== delivery.version) continue;
    if (evidence.baseSha && delivery.baseSha && evidence.baseSha !== delivery.baseSha) continue;
    return { delivery, evidence };
  }
}

export function Results({ session, codeHostKind, requestedDeliveryVersion, reviewVersion, commentSelection, onSelection }: {
  session: V3Session;
  codeHostKind: CodeHostKind;
  requestedDeliveryVersion?: number | undefined;
  reviewVersion?: number | undefined;
  commentSelection: Readonly<Record<number, string[]>>;
  onSelection: (version: number, ids: string[]) => void;
}) {
  const term = changeRequestTerm(codeHostKind);
  const proof = deliveryProof(session);
  const request = requestEvidence(session);
  const selected = session.deliveries.find((delivery) => delivery.version === requestedDeliveryVersion);
  const deliveries = requestedDeliveryVersion === undefined ? session.deliveries : selected ? [selected] : [];
  const preview = session.p1Features?.readOnlyPreview === true;
  const report = requestedDeliveryVersion === undefined ? currentReport(session) : selected?.report;
  const version = requestedDeliveryVersion ?? session.task.deliveryVersion;
  const posted = codeHostKind !== 'fake' && !!reviewPublication(session, version);
  const review = report && 'taskKind' in report && report.taskKind === 'review' ? report as ReviewReport : null;
  const analysis = report && !('taskKind' in report) ? report as AnalysisReport : null;
  if (requestedDeliveryVersion !== undefined && !selected) {
    return <div className="v3-empty" data-testid="result"><p role="status">指定的成果版本不可用。</p>
      <a href={v3Link('/w/' + encodeURIComponent(session.task.publicNumber))}>查看工作项</a>
    </div>;
  }
  if (deliveries.length === 0) return <div className="v3-empty" data-testid="result">{preview ? '该工作项没有已发布的成果。' : copy.empty.deliveries}</div>;
  const versions = session.deliveries.length > 1 ? <nav className="v3-version-nav" aria-label="成果版本">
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
        <Section title={term}>
          <DefinitionList items={[
            { label: term, value: <span className="v3-mono">{codeHostKind === 'github' ? '#' : codeHostKind === 'gitlab' ? '!' : ''}{session.mr.iid}{session.mr.simulated ? '（模拟）' : ''}</span> },
            { label: '候选提交', value: <span className="v3-mono">{session.mr.sha.slice(0, 12)}</span> },
            ...(session.mr.changeRequest ? [{ label: '合并状态', value: <span data-testid="change-request-state">
              <Chip tone={session.mr.changeRequest.state === 'merged' ? 'ok' : session.mr.changeRequest.state === 'closed' ? 'err' : 'muted'}>
                {changeRequestStateLabel[session.mr.changeRequest.state]}</Chip> <span className="v3-tiny">核对于 <Time value={session.mr.changeRequest.checkedAt} /></span></span> }] : []),
            ...(request ? [{ label: '对应交付', value: 'v' + request.delivery.version }] : []),
            { label: '平台验证', value: !request ? '暂无验证记录' : request.evidence.tests?.some(t => t.simulated) ? '含模拟结果' : request.evidence.passed ? <Chip tone="ok">通过</Chip> : '未通过' },
            { label: '人工判断', value: !request ? '暂无记录' : (request.evidence.checks ?? []).flatMap((check,i) =>
              check.result === 'unverified' ? [manualStatus(request.delivery,request.evidence,i)+' · '+check.text] : []).join('；') || '无' },
          ]} />
          <p className="v3-tiny">{copy.mergeByHuman}</p>
        </Section>
      )}
      {session.p1Features?.deliveryComments && session.deliveries.length > 1 && <CompareFrozenDeliveries taskId={session.task.id} versions={session.deliveries.map((delivery) => delivery.version)} />}
      {review && <Section title="评审意见"><ReviewResult report={review} posted={posted} codeHostKind={codeHostKind} /></Section>}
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
          {delivery.reworkComment && <div className="v3-tiny">返工意见<Markdown text={delivery.reworkComment}/></div>}
          {delivery.version === session.task.deliveryVersion && proof && <VerificationBlock evidence={proof} delivery={delivery} />}
          {!session.p1Features?.deliveryComments && delivery.codingArtifacts && <FrozenDeliveryReview taskId={session.task.id} version={delivery.version}
            evidence={delivery.codingArtifacts} comments={false} />}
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

/** 审阅时的验证与范围：逐条命令的退出码与耗时、未验证项、范围检查（T10）。 */
function VerificationBlock({ evidence, delivery }: { evidence: NonNullable<V3Session['evidence']>; delivery: DeliveryView }) {
  const simulated = evidence.tests?.some(test => test.simulated);
  return <div className="v3-review-verify" data-testid="review-verification">
    <p className="v3-review-verify-head"><strong>验证</strong>{simulated ? <Chip tone="warn">{testSummary(evidence.tests).text}</Chip> : evidence.passed ? <Chip tone="ok">平台验证通过</Chip> : <Chip tone="err">平台验证未通过</Chip>}
      {evidence.rangeCheck && <span className="v3-tiny">范围：{evidence.rangeCheck === 'pass' ? '所有改动都在计划列出的路径内' : '有计划外改动'}</span>}</p>
    {(evidence.tests ?? []).length > 0 && <ul className="v3-rows">{evidence.tests!.map((test) => <li key={test.commandId} className="v3-row">
      <span>{testSummary([test]).text}</span>
      <code className="v3-grow v3-ellipsis">{test.cmd ?? test.commandId}</code>
      <span className="v3-tiny">退出码 {test.exitCode ?? '—'}</span>
      {typeof test.durationMs === 'number' && <span className="v3-tiny">{(test.durationMs / 1000).toFixed(1)} 秒</span>}
    </li>)}</ul>}
    {evidence.checks?.map((check, index) => check.result === 'unverified' && <p key={index} className="v3-tiny">{manualStatus(delivery,evidence,index)} · {check.text}</p>)}
  </div>;
}

const changeRequestStateLabel = { open: '未合并', merged: '已合并', closed: '已关闭未合并', unknown: '状态待核对' } as const;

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
    {delivery.reworkComment && <div className="v3-tiny">返工意见<Markdown text={delivery.reworkComment}/></div>}
    {verification?.checks.length ? <ul className="v3-rows" aria-label="验证检查">
      {verification.checks.map((check, index) => {
        const state = verificationStatus[verificationCheckStatus[check.result]];
        return <li key={index} className="v3-row"><Markdown className="v3-grow" text={check.text}/><Chip tone={state.tone}>{state.label}</Chip></li>;
      })}
    </ul> : <p className="v3-tiny">该版本没有保留逐项验证记录。</p>}
    {review && <ReviewResult report={review} preview />}
    {analysis && <AnalysisResult report={analysis} />}
    {delivery.kind === 'report' && !review && !analysis && <p className="v3-tiny">该版本没有保留可查看的报告。</p>}
    {delivery.kind === 'coding' && <Section title="冻结差异"><FrozenDeliveryEvidence evidence={delivery.codingArtifacts} /></Section>}
  </Section>;
}

function ReviewResult({ report, preview = false, posted, codeHostKind }: { report: ReviewReport; preview?: boolean; posted?: boolean; codeHostKind?: CodeHostKind }) {
  const blocking = report.findings.filter((finding) => finding.level === 'blocking').length;
  const suggestions = report.findings.length - blocking;
  return (
    <div>
      {report.summary && <Markdown text={report.summary} />}
      <div className="v3-result-head">
        <Chip tone={blocking ? 'err' : 'muted'}>阻塞 {blocking}</Chip>
        <Chip tone="run">建议 {suggestions}</Chip>
        <span className="v3-grow" />
        {!preview && posted && <span className="v3-tiny">{withTerm(`员工已将评审意见发到 ${changeRequestTerm(codeHostKind)}`)}</span>}
      </div>
      {report.findings.length === 0 && <p className="v3-tiny">本次没有提出修改意见。</p>}
      {report.findings.map((finding) => (
        <div key={finding.id} className={`v3-finding v3-finding-${finding.level === 'blocking' ? 'blocking' : 'suggestion'}`}>
          <div className="v3-finding-title"><strong>{finding.level === 'blocking' ? '阻塞' : '建议'} · {finding.title ? markdownText(finding.title) : finding.evidenceIds[0]}</strong></div>
          <Markdown text={finding.description} />
          {!!finding.title && !!finding.evidenceIds.length && <span className="v3-tiny">依据 {finding.evidenceIds.join('、')}</span>}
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
      <h4>分析结论 <Chip tone={tone}>可信度 {report.confidence === 'high' ? '高' : report.confidence === 'medium' ? '中' : '低'}</Chip></h4>
      <Markdown text={report.conclusion}/>
      {report.unreadSystems.length > 0 && <p className="v3-tiny" title={report.unreadSystems.join('、')}>{unreadSummary(report.unreadSystems)}</p>}
      {report.recommendation && report.recommendation !== report.conclusion && <Section title="下一步建议"><Markdown text={report.recommendation} /></Section>}
      <Section title="依据">
        <ul className="v3-rows">{report.claims.map((claim, index) => (
          <li key={index} className="v3-row"><Chip tone={claim.status === 'confirmed' ? 'ok' : 'err'}>{claim.status === 'confirmed' ? '已确认' : '未能确认'}</Chip><Markdown className="v3-grow" text={claim.text}/></li>
        ))}</ul>
      </Section>
      {report.notRuledOut.length > 0 && <Section title="没有排除的可能"><ul className="v3-rows">{report.notRuledOut.map((item) => <li key={item} className="v3-row">{item}</li>)}</ul></Section>}
    </div>
  );
}
