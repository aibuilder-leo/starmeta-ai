import { useEffect, useRef, useState } from 'react';
import type { CandidateAnchor, CandidateCompareResult, CodingArtifacts } from '@starmeta-ai/contracts/rd';
import { post, rd } from '../../studio/api';
import type { DeliveryView } from '../types';
import { Button, Chip, Section, Time } from '../ui';

export interface DeliveryLineComment {
  id: string;
  anchor: CandidateAnchor;
  text: string;
  authorUserId: string;
  createdAt: string;
  reviewId: string | null;
}

interface DiffLine {
  text: string;
  path?: string;
  side?: CandidateAnchor['side'];
  line?: number;
}

export function scopedDiffLines(patch: string, files: CodingArtifacts['files']): DiffLine[] {
  const textFiles = new Set(files.filter((file) => !file.binary).map((file) => file.path));
  let previous: string | undefined;
  let current: string | undefined;
  let oldLine = 0;
  let newLine = 0;
  let inside = false;
  return patch.split('\n').map((text) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (text.startsWith('diff --git ')) { previous = undefined; current = undefined; inside = false; }
    if (!inside && text.startsWith('--- a/')) previous = text.slice(6).split('\t')[0];
    if (!inside && text.startsWith('+++ b/')) current = text.slice(6).split('\t')[0];
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inside = true; return { text }; }
    if (!inside) return { text };
    const tag = text[0];
    if (tag === '-') {
      const line = oldLine++;
      const path = (previous && textFiles.has(previous)) ? previous : current;
      return path && textFiles.has(path) && line > 0 ? { text, path, side: 'old', line } : { text };
    }
    if (tag === '+' || tag === ' ') {
      if (tag === ' ') oldLine++;
      const line = newLine++;
      return current && textFiles.has(current) && line > 0 ? { text, path: current, side: 'new', line } : { text };
    }
    if (!tag && patch.endsWith('\n')) return { text };
    return { text };
  });
}

const deliveryPath = (taskId: string, version: number) =>
  '/api/sessions/' + encodeURIComponent(taskId) + '/deliveries/' + version;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '请求失败';

const deliveryStatus = {
  accepted: { tone: 'ok', label: '已采纳' },
  rejected: { tone: 'err', label: '返工' },
  partial: { tone: 'warn', label: '部分通过' },
  submitted: { tone: 'muted', label: '待审' },
} as const;

export function PublishedDeliveryStatus({ status }: { status: DeliveryView['status'] }) {
  const { tone, label } = deliveryStatus[status];
  return <Chip tone={tone}>{label}</Chip>;
}

export function FrozenDeliveryEvidence({ evidence, onAnchor }: {
  evidence?: CodingArtifacts | undefined;
  onAnchor?: (anchor: CandidateAnchor) => void;
}) {
  const patch = evidence?.patch.status === 'available' ? evidence.patch : undefined;
  const lines = patch && evidence ? scopedDiffLines(patch.text, evidence.files) : [];
  if (patch?.truncated && !patch.text.endsWith('\n')) lines.pop();
  return <>
    {evidence?.status !== 'available' && <p className="v3-tiny">{onAnchor
      ? '该版本没有可核验的冻结差异，可以提交整版意见。' : '该版本没有保留可核验的冻结差异。'}</p>}
    {evidence?.status === 'available' && <>
      {(!onAnchor && evidence.files.length === 0) ? <p className="v3-tiny">该版本没有记录文件变更。</p> : <ul className="v3-rows">
        {evidence.files.map((file) => <li key={file.path} className="v3-row"><code className="v3-grow">{file.path}</code>
          {file.binary ? <Chip>二进制文件</Chip> : <span>+{file.additions} −{file.deletions}</span>}
        </li>)}
      </ul>}
      {!onAnchor && !patch?.text && <p className="v3-tiny">该版本没有可查看的文本差异。</p>}
    </>}
    {(patch?.truncated || evidence?.filesTruncated) && <p className="v3-tiny">差异已截断，只显示已记录的部分。</p>}
    {!onAnchor && patch?.redacted && <p className="v3-tiny">文本差异已脱敏。</p>}
    {patch && evidence && (onAnchor || patch.text) && lines.length > 0 && <details>
      <summary>展开文本差异</summary>
      <div style={{ overflow: 'auto', maxHeight: '25rem' }} aria-label="版本差异">
        {lines.map((entry, index) => <div key={index} className="v3-row v3-gap" style={{ alignItems: 'start' }}>
          {onAnchor && entry.path && entry.side && entry.line && !patch.redacted && <button type="button"
            aria-label={'批注 ' + entry.path + ' ' + (entry.side === 'old' ? '旧行 ' : '新行 ') + entry.line}
            onClick={() => onAnchor({ baseSha: evidence.baseSha, commitSha: evidence.commitSha, path: entry.path!, side: entry.side!, line: entry.line! })}>
            {entry.line}
          </button>}
          <code style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{entry.text}</code>
        </div>)}
      </div>
    </details>}
  </>;
}

export function FrozenDeliveryReview({ taskId, version, evidence, refreshKey, selected, onSelection }: {
  taskId: string;
  version: number;
  evidence?: CodingArtifacts | undefined;
  refreshKey?: number;
  selected?: readonly string[] | undefined;
  onSelection?: ((ids: string[]) => void) | undefined;
}) {
  const [comments, setComments] = useState<DeliveryLineComment[] | null>(null);
  const [commentRevision, setCommentRevision] = useState(0);
  const commentsRead = useRef<AbortController | null>(null);
  const [anchor, setAnchor] = useState<CandidateAnchor>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const path = deliveryPath(taskId, version) + '/comments';
  useEffect(() => {
    const request = new AbortController();
    commentsRead.current = request;
    rd<{ comments: DeliveryLineComment[] }>(path, { signal: request.signal }).then((result) => {
      if (!request.signal.aborted) setComments(result.comments);
    }).catch((problem) => {
      if (!request.signal.aborted) setError(errorMessage(problem));
    });
    return () => {
      request.abort();
      if (commentsRead.current === request) commentsRead.current = null;
    };
  }, [path, refreshKey, commentRevision]);

  const submit = async () => {
    if (!anchor || !note.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const comment = await post<DeliveryLineComment>(path, { anchor, text: note.trim() });
      commentsRead.current?.abort();
      setComments((previous) => [...(previous ?? []).filter((item) => item.id !== comment.id), comment]);
      setCommentRevision((revision) => revision + 1);
      setAnchor(undefined);
      setNote('');
    } catch (problem) { setError(errorMessage(problem)); }
    finally { setBusy(false); }
  };

  return <Section title="冻结差异与行评">
    <FrozenDeliveryEvidence evidence={evidence} onAnchor={setAnchor} />
    {anchor && <form className="v3-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label>行内批注 · {anchor.path} · {anchor.side === 'old' ? '旧行' : '新行'} {anchor.line}
        <textarea required rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <div className="v3-row v3-gap">
        <Button type="submit" kind="primary" disabled={busy || !note.trim()}>保存批注</Button>
        <Button disabled={busy} onClick={() => { setAnchor(undefined); setNote(''); }}>取消</Button>
      </div>
    </form>}
    {error && <p role="alert">{error}</p>}
    {comments?.length ? <ul className="v3-rows">
      {comments.map((comment) => <li key={comment.id}>
        <p><code>{comment.anchor.path}</code> · {comment.anchor.side === 'old' ? '旧行' : '新行'} {comment.anchor.line}
          {' · '}{comment.authorUserId} · <Time value={comment.createdAt} /></p>
        <p>{comment.text}</p>
        {comment.reviewId ? <Chip>已提交返工</Chip> : onSelection && <label>
          <input type="checkbox" checked={(selected ?? []).includes(comment.id)} onChange={(event) => onSelection(event.target.checked
            ? [...(selected ?? []).filter((id) => id !== comment.id), comment.id] : (selected ?? []).filter((id) => id !== comment.id))} />
          纳入本次返工
        </label>}
      </li>)}
    </ul> : comments && <p className="v3-tiny">没有行评。</p>}
  </Section>;
}

export function CompareFrozenDeliveries({ taskId, versions }: { taskId: string; versions: readonly number[] }) {
  const ordered = [...versions].sort((a, b) => a - b);
  const [from, setFrom] = useState(ordered[0]);
  const [to, setTo] = useState(ordered.at(-1));
  const [result, setResult] = useState<CandidateCompareResult | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!from || !to || from >= to) return;
    const request = new AbortController();
    const query = new URLSearchParams({ from: String(from), to: String(to) });
    rd<CandidateCompareResult>('/api/sessions/' + encodeURIComponent(taskId) + '/deliveries/compare?' + query, { signal: request.signal }).then((view) => {
      if (!request.signal.aborted) { setResult(view); setError(undefined); }
    }).catch((problem) => {
      if (!request.signal.aborted) { setResult(null); setError(errorMessage(problem)); }
    });
    return () => request.abort();
  }, [taskId, from, to]);

  if (ordered.length < 2) return null;
  return <Section title="比较交付版本">
    <div className="v3-row v3-gap">
      <label>起始版本 <select value={from} onChange={(event) => { setResult(null); setError(undefined); setFrom(Number(event.target.value)); }}>
        {ordered.map((version) => <option key={version} value={version}>v{version}</option>)}
      </select></label>
      <label>目标版本 <select value={to} onChange={(event) => { setResult(null); setError(undefined); setTo(Number(event.target.value)); }}>
        {ordered.map((version) => <option key={version} value={version}>v{version}</option>)}
      </select></label>
    </div>
    {from && to && from >= to ? <p role="status">请选择比起始版本更新的目标版本。</p> : null}
    {error && <p role="alert">{error}</p>}
    {result?.status === 'unavailable' && <p role="status">{{
      missing_object: '相关 Git 对象已不可用。',
      missing_evidence: '旧成果缺少可比较的证据。',
      incompatible_history: '两版的历史无法比较。',
    }[result.reason]}</p>}
    {result?.status === 'available' && <>
      <p>v{result.fromVersion} → v{result.toVersion}</p>
      <p className="v3-mono">{result.fromSha.slice(0, 12)} → {result.toSha.slice(0, 12)}</p>
      {result.files.map((file) => <p key={file.path}><code>{file.path}</code> {file.binary ? '二进制' : '+' + file.additions + ' −' + file.deletions}</p>)}
      {result.filesTruncated && <p>文件列表已截断。</p>}
      {result.patch.status === 'available' && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{result.patch.text}</pre>}
      {result.patch.status === 'available' && result.patch.truncated && <p>文本差异已截断。</p>}
    </>}
  </Section>;
}
