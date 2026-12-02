import type { ReviewReport } from '@starmeta-ai/contracts/rd';
import type { Delivery, Evidence } from './types';
import { DELIVERY_LABEL } from './ui';
import { CodingArtifactsPanel, CommandLog } from './CodingArtifactsPanel';

const COVERAGE: Record<string, string> = { covered: '已覆盖', partial: '部分覆盖', missing: '缺失', deferred: '明确后续', not_reviewed: '未评审' };
const RESULT: Record<string, string> = { pass: '通过', fail: '失败', unverified: '未验证' };

function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function reportMarkdown(report: ReviewReport): string {
  return [`# 只读评审报告`, `基线：${report.baseSha}`, report.summary, '## 需求覆盖',
    ...report.sections.map((item) => `### ${item.title}（${COVERAGE[item.status]}）\n${item.summary}\n依据：${item.evidenceIds.join('、') || '无'}`),
    '## 发现', ...report.findings.map((item) => `### ${item.severity} ${item.title}\n${item.description}\n依据：${item.evidenceIds.join('、')}`),
    '## 证据', ...report.evidence.map((item) => `- ${item.id} ${item.path}:${item.startLine}–${item.endLine}：${item.claim}${item.sha256 ? ` (${item.sha256})` : ''}`),
    '## 限制', ...report.limitations.map((item) => `- ${item}`)].join('\n\n');
}

export function ReportPanel({ report, name }: { report: ReviewReport; name: string }) {
  const citation = (ids: string[]) => <div className="rd-row rd-citations">{ids.map((id) => <a key={id} href={`#rd-evidence-${name}-${id}`} onClick={(event) => { event.preventDefault(); const evidence = document.getElementById(`rd-evidence-${name}-${id}`); if (evidence instanceof HTMLDetailsElement) evidence.open = true; evidence?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }}>依据 {id}</a>)}</div>;
  return <section aria-label="评审报告">
    <h3>只读评审报告</h3><p>{report.summary}</p><p className="rd-mono">固定基线 {report.baseSha}</p>
    <div className="rd-row"><button className="rd-btn-secondary" type="button" onClick={() => download(`${name}.md`, reportMarkdown(report), 'text/markdown;charset=utf-8')}>下载 Markdown</button><button className="rd-btn-secondary" type="button" onClick={() => download(`${name}.json`, JSON.stringify(report, null, 2), 'application/json')}>下载 JSON</button></div>
    <h3>需求覆盖</h3><div className="rd-table-wrap"><table className="rd-table"><thead><tr><th>需求</th><th>覆盖状态</th><th>结论与依据</th></tr></thead><tbody>{report.sections.map((item) => <tr key={item.id}><td>{item.title}</td><td><span className="rd-tag" data-kind={item.status === 'covered' ? 'ok' : 'wait'}>{COVERAGE[item.status]}</span></td><td>{item.summary}{citation(item.evidenceIds)}</td></tr>)}</tbody></table></div>
    <h3>发现</h3>{report.findings.length === 0 && <p className="rd-muted">本次阅读范围内未记录可定位问题。评审限制见下方。</p>}
    {report.findings.map((item) => <article className="rd-finding" key={item.id}><h4>{item.severity} · {item.title}</h4><p>{item.description}</p>{citation(item.evidenceIds)}</article>)}
    <h3>文件与行证据</h3>{report.evidence.map((item) => <details className="rd-evidence" id={`rd-evidence-${name}-${item.id}`} key={item.id}><summary>{item.id} · {item.path}:{item.startLine}–{item.endLine}</summary><p>{item.claim}</p>{item.quote && <pre>{item.quote}</pre>}<p className="rd-muted">来源 {item.source} · {item.sha256 ? '文件内容已核验' : '没有文件 hash 回执'}</p>{item.sha256 && <p className="rd-mono">{item.sha256}</p>}</details>)}
    <h3>未覆盖与限制</h3><ul>{report.limitations.map((item, index) => <li key={index}>{item}</li>)}</ul>
    <p className="rd-muted">报告通过文件引用校验不代表项目已通过运行测试。只读评审不执行目标项目命令。</p>
  </section>;
}

export function EvidencePanel({ evidence, name }: { evidence: Evidence; name: string }) {
  return <section aria-label="交付证据"><h3>验证证据</h3>
    <p><span className="rd-tag" data-kind={evidence.passed ? 'ok' : 'bad'}>{evidence.passed ? '必需技术检查通过' : '检查未通过'}</span> · 范围 {evidence.rangeCheck}</p>
    <p className="rd-mono">候选 {evidence.commitSha}<br />基线 {evidence.baseSha}</p>
    {evidence.tests.map((test, index) => <div className="rd-test" key={`${test.cmd}-${index}`}><code>{test.cmd}</code><p>退出码 {test.exitCode ?? '未知'} · 通过 {test.passed} · 失败 {test.failed} · 未知 {test.unknown}{test.durationMs !== undefined && ` · ${test.durationMs} ms`}</p><CommandLog log={test.log} name={`${name}-command-${index + 1}`} /></div>)}
    <h3>逐项验收</h3><ul className="rd-checks">{evidence.checks.map((check, index) => <li key={index}><span className="rd-tag" data-kind={check.result === 'pass' ? 'ok' : check.result === 'fail' ? 'bad' : 'wait'}>{RESULT[check.result] ?? check.result}</span><span>{check.text}</span>{check.basis && <small>{check.basis}</small>}{check.evidenceIds?.length ? <small className="rd-muted">依据 {check.evidenceIds.join('、')}</small> : null}</li>)}</ul>
    {evidence.replayCmd && <details><summary>复跑方法</summary><pre>{evidence.replayCmd}</pre></details>}
  </section>;
}

export function DeliveryPanel({ delivery, name }: { delivery: Delivery; name: string }) {
  const url = delivery.mr?.url;
  const safeUrl = url && /^https?:\/\//i.test(url) ? url : null;
  return <>
    <p className="rd-muted">交付 v{delivery.version} · {DELIVERY_LABEL[delivery.kind] ?? delivery.kind} · {({ submitted: '已交付', review: '待验收', rejected: '已打回', accepted: '已验收', done: '已验收' } as Record<string, string>)[delivery.status] ?? delivery.status}</p>
    {delivery.report && <ReportPanel report={delivery.report} name={`${name}-v${delivery.version}`} />}
    {delivery.kind === 'report' && delivery.reportHash && <details className="rd-evidence"><summary>报告校验信息</summary><p className="rd-mono">报告 {delivery.reportHash}</p></details>}
    {delivery.kind !== 'report' && <CodingArtifactsPanel artifacts={delivery.codingArtifacts ?? delivery.evidence?.codingArtifacts} baseSha={delivery.evidence?.baseSha} commitSha={delivery.evidence?.commitSha} name={`${name}-v${delivery.version}`} />}
    {delivery.evidence && <EvidencePanel evidence={delivery.evidence} name={`${name}-v${delivery.version}`} />}
    {delivery.mr && <section><h3>MR {delivery.mr.simulated ? '（模拟交付）' : ''}</h3>{safeUrl ? <a href={safeUrl} target="_blank" rel="noreferrer">打开 MR !{delivery.mr.iid}</a> : <p>{url ?? '尚无远端链接'}</p>}<p className="rd-mono">{delivery.mr.sha}</p></section>}
  </>;
}
