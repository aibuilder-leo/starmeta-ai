import { useRef, useState } from 'react';
import type { ManualConfirmation } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';
import { Markdown, TaskText, markdownText } from '../Markdown';
import { AcceptDelivery } from '../work/ManualAcceptance';
import { parsePatch } from '../work/diff';
import { AnalysisDetails, incidentMetaOf } from './AnalysisDetails';
import { currentReport, deliveryFocus, deliveryProof, manualStatus, testSummary, versionOf } from './evidence';
import './delivery-detail.css';

export function DeliveryDetail({ session, onAccept }: { session: V3Session; onAccept?: ((confirmation?: ManualConfirmation) => void) | undefined }) {
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const files = useRef(new Map<string, HTMLDetailsElement>());
  const delivery = versionOf(session);
  const report = currentReport(session);
  const artifacts = delivery?.codingArtifacts;
  const accept = onAccept && <div className="acts"><AcceptDelivery session={session} className="btn ink sm" disabled={false} accept={onAccept}/></div>;
  if (report) return <div className="report-detail">
    {'conclusion' in report ? <AnalysisDetails report={report} incident={incidentMetaOf(session)} /> : <>
      <h3>评审结论</h3><Markdown text={report.summary} className="shell-answer"/>
      {report.findings.map(item=><section key={item.id}><h3>{item.level === 'blocking' ? '需要先改 · ' : item.level === 'suggestion' ? '建议 · ' : ''}{markdownText(item.title)} · {item.severity}</h3><TaskText text={item.description} /></section>)}
      {!!report.limitations.length && <><h3>评审限制</h3><ul>{report.limitations.map((limit,i) => <li key={i}><TaskText text={limit}/></li>)}</ul></>}
    </>}
    {accept}
  </div>;
  if (!artifacts || artifacts.status !== 'available') return <div className="empty">提交成果后可以在这里逐行审阅。</div>;
  const diff = artifacts.patch.status === 'available' ? artifacts.patch : undefined;
  const patch = diff ? parsePatch(diff.text, {dropPartialLastLine:diff.truncated}) : [];
  const proof = deliveryProof(session);
  const focus = deliveryFocus(session);
  const tests = proof?.tests ?? [];
  const summary = testSummary(tests);
  const add = artifacts.files.reduce((n, file) => n + (file.additions ?? 0), 0);
  const del = artifacts.files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  const jump = (path: string) => {
    const section = files.current.get(path);
    if (!section) return;
    section.open = true;
    section.querySelector('summary')?.focus({preventScroll:true});
    section.scrollIntoView({block:'start'});
  };
  return <>
    {focus && <div className="tip">{markdownText(focus)}</div>}
    <div className="pr-sum">
      {tests.length > 0 && <span className={'chip ' + (summary.ok ? 'ok' : 'warn')}>{summary.text}</span>}
      <span className="muted">{artifacts.files.length} 个文件 +{add} −{del}</span>
      {patch.length > 0 && <span className="tiny">已看 {seen.size}/{patch.length}</span>}
    </div>
    {proof ? <details className="delivery-proof">
      <summary>本版验证记录{proof.commitSha && <code>{proof.commitSha.slice(0,10)}</code>}</summary>
      {tests.map(t => <div className="verification" key={t.commandId}>
        <code>{t.cmd ?? t.commandId}</code> · {testSummary([t]).text}
        {t.log?.status === 'available' && t.log.text && <details>
          <summary>测试输出{t.log.truncated ? '（已截断）' : ''}</summary>
          <pre role="region" tabIndex={0} aria-label={(t.cmd ?? t.commandId)+' 测试输出'}>{t.log.text}</pre>
        </details>}
      </div>)}
      {!tests.some(t => t.simulated) && proof.checks?.map((c,i) => <div className="verification" key={i}>
        <strong>{c.result === 'pass' ? '通过' : c.result === 'fail' ? '未通过' : manualStatus(delivery, proof, i)}</strong>
        <TaskText text={c.text}/>{c.basis && <TaskText text={c.basis}/>}
      </div>)}
    </details> : <p className="tiny" role="status">暂无与本版改动匹配的验证记录。</p>}
    {(diff?.truncated || artifacts.filesTruncated) && <p role="status">差异已截断，仅显示记录到的部分。</p>}
    {diff?.redacted && <p role="status">部分差异已脱敏。</p>}
    {patch.length === 0 ? <p role="status">此版本没有可展示的文本差异。</p> :
      <nav className="files" aria-label="改动文件">{patch.map(file =>
        <button type="button" key={file.path} className={'fchip' + (seen.has(file.path) ? ' seen' : '')}
          onClick={() => jump(file.path)} title={file.path} aria-label={'定位到 '+file.path}>
          {seen.has(file.path) ? '✓ ' : ''}{file.path.split('/').pop()} <small>+{file.additions}{file.deletions ? ' −'+file.deletions : ''}</small>
        </button>)}</nav>}
    {patch.map(file => (
      <details key={file.path} className="dfile" open={!seen.has(file.path)}
        ref={element => { if (element) files.current.set(file.path, element); else files.current.delete(file.path); }}>
        <summary className="fh"><span className="grow">{file.path}</span><small>+{file.additions}{file.deletions ? ' −'+file.deletions : ''}</small>
          <label className="seen-t" onClick={event => event.stopPropagation()}>
            <input type="checkbox" checked={seen.has(file.path)} aria-label={'已看 '+file.path} onChange={event => {
              const next = new Set(seen);
              if (event.target.checked) next.add(file.path); else next.delete(file.path);
              setSeen(next);
            }}/> 已看</label></summary>
        {file.rows.filter(row => row.kind !== 'hunk').map((row, i) => (
          <div key={i} className={'dl' + (row.kind === 'add' ? ' add' : row.kind === 'del' ? ' del' : '')}>
            <span className="n">{row.newLine ?? row.oldLine ?? ''}</span><span>{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span><span>{row.text}</span></div>))}
      </details>))}
    {accept}
  </>;
}
