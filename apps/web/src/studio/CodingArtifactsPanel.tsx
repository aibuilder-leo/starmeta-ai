import type { CodingArtifacts, EvidenceText } from '@starmeta-ai/contracts/rd';
import './CodingArtifactsPanel.css';

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function limitation(text: EvidenceText) {
  return [text.truncated ? '内容已截断' : '', text.redacted ? '敏感内容已脱敏' : ''].filter(Boolean).join(' · ');
}

function patchLineKind(line: string) {
  if (/^(diff |index |--- |\+\+\+ |Binary files |new file |deleted file |old mode |new mode )/.test(line)) return 'header';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'delete';
  return 'context';
}

export function CodingArtifactsPanel({ artifacts, baseSha, commitSha, name }: {
  artifacts?: CodingArtifacts; baseSha?: string; commitSha?: string; name: string;
}) {
  const bound = artifacts && artifacts.baseSha === baseSha && artifacts.commitSha === commitSha;
  if (!artifacts || artifacts.status === 'unavailable') return <section aria-label="代码改动"><h3>代码改动</h3><p className="rd-banner">{!artifacts || artifacts.reason === 'legacy_not_recorded' ? '此版本未保存代码差异，无法提供补丁或改动统计。' : '此版本的代码差异不可用，不能据此核对全部改动。'}</p></section>;
  if (!bound) return <section aria-label="代码改动"><h3>代码改动</h3><p className="rd-error" role="alert">代码差异与当前交付的验证版本不一致，已停止展示与下载。</p></section>;
  const { patch, totals } = artifacts;
  const binary = (totals?.binaryFiles ?? 0) > 0 || artifacts.files.some((file) => file.binary);
  const completePatch = patch.status === 'available' && !patch.truncated && !patch.redacted && !binary && !artifacts.filesTruncated;
  return <section className="rd-coding-artifacts" aria-label="代码改动">
    <h3>代码改动</h3>
    {totals ? <p className="rd-change-summary">{totals.files} 个文件 · <span>+{totals.additions}</span> / <span>−{totals.deletions}</span>{binary && ` · ${totals.binaryFiles} 个二进制文件`}</p> : <p className="rd-muted">改动统计未完整保存</p>}
    <p className="rd-mono">基线 {artifacts.baseSha}<br />已验提交 {artifacts.commitSha}</p>
    <ul className="rd-change-files" aria-label="改动文件">{artifacts.files.map((file) => <li key={file.path}><code>{file.path}</code><span>{file.binary ? '二进制' : `+${file.additions ?? '?'} −${file.deletions ?? '?'}`}</span></li>)}</ul>
    {artifacts.filesTruncated && <p className="rd-banner">文件列表已截断；以上不是完整改动清单。</p>}
    {patch.status === 'available' ? <>
      {(patch.truncated || patch.redacted || binary || artifacts.filesTruncated) && <p className="rd-banner">{[limitation(patch), binary ? '二进制内容不在文本差异中展示' : '', artifacts.filesTruncated ? '文件清单不完整' : ''].filter(Boolean).join(' · ')}。下载内容仅供审阅，不能作为完整补丁应用。</p>}
      <div className="rd-row rd-artifact-actions"><button className="rd-btn-secondary" type="button" onClick={() => downloadText(`${name}.${completePatch ? 'patch' : 'diff.txt'}`, patch.text)}>{completePatch ? '下载补丁' : '下载审阅文本'}</button></div>
      <details className="rd-code-diff" open><summary>查看代码差异</summary><pre aria-label="代码差异">{patch.text ? patch.text.split('\n').map((line, index) => <span className="rd-diff-line" data-kind={patchLineKind(line)} key={index}>{line || ' '}</span>) : '没有可展示的文本差异。'}</pre></details>
    </> : <p className="rd-banner">此版本未保存可展示的补丁文本。</p>}
  </section>;
}

export function CommandLog({ log, name }: { log?: EvidenceText; name: string }) {
  if (!log || log.status === 'unavailable') return <p className="rd-muted">{!log || log.reason === 'legacy_not_recorded' ? '此版本未保存命令日志。' : '此命令没有可用日志（可能未启动或已取消），以验证状态为准。'}</p>;
  return <details className="rd-command-log"><summary>查看命令日志</summary>
    <p className="rd-muted">日志已按平台规则脱敏{limitation(log) ? ` · ${limitation(log)}` : ''}。日志属于当前交付版本，测试结论以结构化结果为准。</p>
    <button className="rd-btn-secondary" type="button" onClick={() => downloadText(`${name}.log.txt`, log.text)}>下载日志</button>
    <pre aria-label="命令日志">{log.text || '命令未输出文本。'}</pre>
  </details>;
}
