import { type ReactNode, useState } from 'react';
import type { CandidateAnchor } from '@starmeta-ai/contracts/rd';
import { LARGE_FILE_ROWS, type DiffFile, type DiffRow } from './diff';

export interface DiffViewProps {
  file: DiffFile;
  /** 有值时每个可定位的行显示批注按钮。 */
  onComment?: ((path: string, anchor: { side: CandidateAnchor['side']; line: number }) => void) | undefined;
  /** 渲染在对应行下方的内容（已有批注、正在写的批注）。 */
  below?: ((path: string, row: DiffRow) => ReactNode) | undefined;
  reviewed?: boolean | undefined;
  onReviewed?: ((reviewed: boolean) => void) | undefined;
  binary?: boolean;
  stats?: { additions: number; deletions: number } | undefined;
  id?: string;
  active?: boolean;
}

/** 单个文件的逐行差异：增删底色、新旧行号、长文件折叠、可选“已看”与行内批注入口。 */
export function DiffView({ file, onComment, below, reviewed, onReviewed, binary, stats, id, active }: DiffViewProps) {
  const [open, setOpen] = useState(file.rows.length <= LARGE_FILE_ROWS);
  const additions = stats?.additions ?? file.additions;
  const deletions = stats?.deletions ?? file.deletions;
  return <section className={`v3-review-file${active ? ' v3-review-file-active' : ''}`} id={id} data-path={file.path} aria-label={file.path}>
    <header className="v3-review-file-head">
      <button type="button" className="v3-review-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span><span className="v3-mono v3-ellipsis">{file.path}</span>
      </button>
      <span className="v3-review-stat">{binary ? '二进制文件' : <><span className="v3-review-add">+{additions}</span> <span className="v3-review-del">−{deletions}</span></>}</span>
      {onReviewed && <label className="v3-review-seen"><input type="checkbox" checked={Boolean(reviewed)} onChange={(event) => onReviewed(event.target.checked)} />已看</label>}
    </header>
    {open && !binary && <div className="v3-review-rows" role="table" aria-label={`${file.path} 的改动`}>
      {file.rows.map((row, index) => <div key={index} role="rowgroup">
        <div role="row" className={`v3-review-row v3-review-${row.kind}`} data-kind={row.kind} tabIndex={row.kind === 'hunk' ? undefined : -1}
          data-line={row.anchor ? `${row.anchor.side}:${row.anchor.line}` : undefined}>
          <span role="cell" className="v3-review-no">{row.oldLine ?? ''}</span>
          <span role="cell" className="v3-review-no">{row.newLine ?? ''}</span>
          <span role="cell" className="v3-review-sign" aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</span>
          <code role="cell" className="v3-review-code">{row.text || ' '}</code>
          {onComment && row.anchor && <button type="button" className="v3-review-comment-btn"
            aria-label={'批注 ' + file.path + ' ' + (row.anchor.side === 'old' ? '旧行 ' : '新行 ') + row.anchor.line}
            onClick={() => onComment(file.path, row.anchor!)}>+</button>}
        </div>
        {below?.(file.path, row)}
      </div>)}
      {file.rows.length === 0 && <p className="v3-tiny v3-review-empty">没有文本改动。</p>}
    </div>}
    {!open && file.rows.length > LARGE_FILE_ROWS && <p className="v3-tiny v3-review-empty">改动有 {file.rows.length} 行，默认折叠。</p>}
  </section>;
}
