import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { parsePatch, type DiffRow } from './diff';
import { DiffView } from './DiffView';
import type { CandidateAnchor, CandidateCompareResult, CodingArtifacts } from '@starmeta-ai/contracts/rd';
import { post, rd } from '../http';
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
      <div className="v3-diff-scroll" aria-label="版本差异">
        {lines.map((entry, index) => <div key={index} className="v3-hstack v3-diff-line">
          {onAnchor && entry.path && entry.side && entry.line && !patch.redacted && <button type="button" className="v3-diff-line-btn"
            aria-label={'批注 ' + entry.path + ' ' + (entry.side === 'old' ? '旧行 ' : '新行 ') + entry.line}
            onClick={() => onAnchor({ baseSha: evidence.baseSha, commitSha: evidence.commitSha, path: entry.path!, side: entry.side!, line: entry.line! })}>
            {entry.line}
          </button>}
          <code className="v3-code-line">{entry.text}</code>
        </div>)}
      </div>
    </details>}
  </>;
}

const reviewedKey = (taskId: string, version: number) => `starmate:reviewed:${taskId}:${version}`;

function readReviewed(key: string): string[] {
  try { const value = JSON.parse(sessionStorage.getItem(key) ?? '[]') as unknown; return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; }
  catch { return []; }
}

/**
 * 审阅工作台（T10）：文件列表与“已看”、默认展开的逐行差异、行内批注，键盘 j/k 切文件、n/p 跳改动、c 在当前行批注。
 * 行评接口与退回时附带行评的逻辑不变。
 */
export function FrozenDeliveryReview({ taskId, version, evidence, refreshKey, selected, onSelection, comments: commentsEnabled = true }: {
  taskId: string;
  version: number;
  /** 本地模式没有行评接口：只读审阅（差异、已看、键盘），不显示批注入口。 */
  comments?: boolean;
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
  const [reviewed, setReviewed] = useState<string[]>(() => readReviewed(reviewedKey(taskId, version)));
  const [activeFile, setActiveFile] = useState(0);
  const [openOverride, setOpenOverride] = useState<{ open: boolean; nonce: number }>();
  const root = useRef<HTMLDivElement>(null);
  const path = deliveryPath(taskId, version) + '/comments';
  useEffect(() => {
    if (!commentsEnabled) return;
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
  }, [path, refreshKey, commentRevision, commentsEnabled]);

  const patch = evidence?.status === 'available' && evidence.patch.status === 'available' ? evidence.patch : undefined;
  const textFiles = new Set((evidence?.files ?? []).filter((file) => !file.binary).map((file) => file.path));
  const parsed = patch ? parsePatch(patch.text, { commentable: patch.redacted ? new Set() : textFiles, dropPartialLastLine: patch.truncated }) : [];
  const byPath = new Map(parsed.map((file) => [file.path, file]));
  const files = evidence?.status === 'available' ? evidence.files : [];
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);

  const markReviewed = (file: string, value: boolean) => {
    const next = value ? [...new Set([...reviewed, file])] : reviewed.filter((item) => item !== file);
    setReviewed(next);
    try { sessionStorage.setItem(reviewedKey(taskId, version), JSON.stringify(next)); } catch { /* Review progress stays in memory. */ }
  };
  const openComment = (file: string, at: { side: CandidateAnchor['side']; line: number }) => {
    if (!evidence) return;
    setAnchor({ baseSha: evidence.baseSha, commitSha: evidence.commitSha, path: file, side: at.side, line: at.line });
    setNote('');
  };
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

  const focusFile = (index: number) => {
    const target = Math.max(0, Math.min(files.length - 1, index));
    setActiveFile(target);
    root.current?.querySelectorAll<HTMLElement>('.v3-review-file')[target]?.querySelector<HTMLElement>('.v3-review-toggle')?.focus();
  };
  const focusChange = (direction: 1 | -1) => {
    const rows = [...(root.current?.querySelectorAll<HTMLElement>('.v3-review-row[data-kind="add"], .v3-review-row[data-kind="del"]') ?? [])];
    if (!rows.length) return;
    const current = rows.findIndex((row) => row === document.activeElement);
    const next = rows[current === -1 ? (direction === 1 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, current + direction))];
    next?.focus();
    const file = next?.closest<HTMLElement>('.v3-review-file')?.dataset.path;
    const index = files.findIndex((item) => item.path === file);
    if (index >= 0) setActiveFile(index);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.metaKey || event.ctrlKey || event.altKey || target.closest('textarea, input, select')) return;
    if (event.key === 'j' || event.key === 'k') { event.preventDefault(); focusFile(activeFile + (event.key === 'j' ? 1 : -1)); }
    else if (event.key === 'n' || event.key === 'p') { event.preventDefault(); focusChange(event.key === 'n' ? 1 : -1); }
    else if (event.key === 'c') {
      const row = target.closest<HTMLElement>('.v3-review-row');
      const file = row?.closest<HTMLElement>('.v3-review-file')?.dataset.path;
      const [side, line] = row?.dataset.line?.split(':') ?? [];
      if (commentsEnabled && file && (side === 'old' || side === 'new') && line && !patch?.redacted) { event.preventDefault(); openComment(file, { side, line: Number(line) }); }
    }
  };

  const at = (file: string, row: DiffRow) => row.anchor ? (item: { path: string; side: string; line: number }) =>
    item.path === file && item.side === row.anchor!.side && item.line === row.anchor!.line : undefined;
  const below = (file: string, row: DiffRow) => {
    const match = at(file, row);
    if (!match) return null;
    const saved = (comments ?? []).filter((comment) => match(comment.anchor));
    const composing = anchor && match(anchor);
    if (!saved.length && !composing) return null;
    return <div className="v3-review-thread">
      {saved.map((comment) => <div key={comment.id} className="v3-review-comment"><span className="v3-tiny">{comment.authorUserId} · <Time value={comment.createdAt} /></span><p>{comment.text}</p></div>)}
      {composing && <form className="v3-form v3-review-comment v3-review-draft" onSubmit={(event) => { event.preventDefault(); void submit(); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && !busy) { event.preventDefault(); setAnchor(undefined); } }}>
        <label>行内批注 · {anchor.path} · {anchor.side === 'old' ? '旧行' : '新行'} {anchor.line}
          <textarea autoFocus required rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} />
        </label>
        <div className="v3-hstack">
          <Button type="submit" kind="primary" disabled={busy || !note.trim()}>保存批注</Button>
          <Button disabled={busy} onClick={() => { setAnchor(undefined); setNote(''); }}>取消</Button>
        </div>
      </form>}
    </div>;
  };

  return <Section title="审阅改动">
    {evidence?.status !== 'available' ? <p className="v3-tiny">该版本没有可核验的冻结差异，可以提交整版意见。</p> : <>
      <div className="v3-review-bar" data-testid="review-summary">
        <span>{files.length} 个文件</span><span>已看 {files.filter((file) => reviewed.includes(file.path)).length}</span>
        <span><span className="v3-review-add">+{additions}</span> <span className="v3-review-del">−{deletions}</span></span>
        <span className="v3-tiny v3-grow">{commentsEnabled ? 'j/k 切换文件 · n/p 上下处改动 · c 批注当前行' : 'j/k 切换文件 · n/p 上下处改动'}</span>
        {files.length > 1 && <span className="v3-hstack">
          <Button kind="ghost" onClick={() => setOpenOverride({ open: true, nonce: Date.now() })}>全部展开</Button>
          <Button kind="ghost" onClick={() => setOpenOverride({ open: false, nonce: Date.now() })}>全部折叠</Button>
        </span>}
      </div>
      {(patch?.truncated || evidence.filesTruncated) && <p className="v3-tiny">差异已截断，只显示已记录的部分。</p>}
      {patch?.redacted && <p className="v3-tiny">文本差异已脱敏，不能逐行批注。</p>}
      <div className="v3-review-workbench" ref={root} onKeyDown={onKeyDown} data-testid="review-workbench">
        <nav className="v3-review-files" aria-label="改动文件">
          <select className="v3-select v3-review-file-select" aria-label="切换文件" value={files[activeFile]?.path ?? ''} onChange={(event) => focusFile(files.findIndex((file) => file.path === event.target.value))}>
            {files.map((file) => <option key={file.path} value={file.path}>{file.path}</option>)}
          </select>
          <ul>{files.map((file, index) => <li key={file.path} className={index === activeFile ? 'v3-review-files-active' : undefined}>
            <button type="button" onClick={() => focusFile(index)}><span aria-hidden="true">{reviewed.includes(file.path) ? '✓' : '·'}</span>
              <span className="v3-ellipsis v3-mono">{file.path}</span></button>
          </li>)}</ul>
        </nav>
        <div className="v3-review-diffs" aria-label="版本差异">
          {files.map((file, index) => <DiffView key={file.path} active={index === activeFile} binary={file.binary}
            openOverride={openOverride}
            stats={file.binary ? undefined : { additions: file.additions ?? 0, deletions: file.deletions ?? 0 }}
            file={byPath.get(file.path) ?? { path: file.path, rows: [], additions: 0, deletions: 0 }}
            reviewed={reviewed.includes(file.path)} onReviewed={(value) => markReviewed(file.path, value)}
            onComment={commentsEnabled && patch && !patch.redacted ? openComment : undefined} below={below} />)}
          {files.length === 0 && <p className="v3-tiny">该版本没有记录文件变更。</p>}
        </div>
      </div>
    </>}
    {anchor && !byPath.get(anchor.path) && <p className="v3-tiny">批注位置不在当前差异中。</p>}
    {error && <p role="alert">{error}</p>}
    {comments?.length ? <ul className="v3-rows" aria-label="行评">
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
    <div className="v3-hstack">
      <label>起始版本 <select className="v3-select" value={from} onChange={(event) => { setResult(null); setError(undefined); setFrom(Number(event.target.value)); }}>
        {ordered.map((version) => <option key={version} value={version}>v{version}</option>)}
      </select></label>
      <label>目标版本 <select className="v3-select" value={to} onChange={(event) => { setResult(null); setError(undefined); setTo(Number(event.target.value)); }}>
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
      {result.patch.status === 'available' && <pre className="v3-diff-box v3-code-line">{result.patch.text}</pre>}
      {result.patch.status === 'available' && result.patch.truncated && <p>文本差异已截断。</p>}
    </>}
  </Section>;
}
