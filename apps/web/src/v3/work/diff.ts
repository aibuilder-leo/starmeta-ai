import type { CandidateAnchor } from '@starmeta-ai/contracts/rd';

export type DiffRowKind = 'hunk' | 'add' | 'del' | 'ctx';
export interface DiffRow { kind: DiffRowKind; text: string; oldLine?: number; newLine?: number; anchor?: { side: CandidateAnchor['side']; line: number } }
export interface DiffFile { path: string; rows: DiffRow[]; additions: number; deletions: number }

/** 单文件改动超过这个行数时默认折叠该文件。 */
export const LARGE_FILE_ROWS = 400;

/**
 * 把 unified diff 按文件拆开，逐行带上新旧行号。`commentable` 给出可批注的文本文件路径：
 * 删除行按旧文件定位，新增与上下文行按新文件定位（与服务端的行评锚点一致）。
 */
export function parsePatch(patch: string, options: { commentable?: ReadonlySet<string>; dropPartialLastLine?: boolean } = {}): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let previous: string | undefined;
  let current: string | undefined;
  let oldLine = 0;
  let newLine = 0;
  let inside = false;
  const lines = patch.split('\n');
  if (options.dropPartialLastLine && !patch.endsWith('\n')) lines.pop();
  else if (patch.endsWith('\n')) lines.pop();
  const allowed = (path: string | undefined) => Boolean(path && (!options.commentable || options.commentable.has(path)));
  for (const text of lines) {
    if (text.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(text);
      file = { path: match?.[2] ?? text.slice(11), rows: [], additions: 0, deletions: 0 };
      files.push(file);
      previous = match?.[1]; current = match?.[2]; inside = false;
      continue;
    }
    if (!file) continue;
    if (!inside) {
      if (text.startsWith('--- ')) { previous = text.startsWith('--- a/') ? text.slice(6).split('\t')[0] : undefined; continue; }
      if (text.startsWith('+++ ')) {
        current = text.startsWith('+++ b/') ? text.slice(6).split('\t')[0] : undefined;
        if (current) file.path = current; else if (previous) file.path = previous;
        continue;
      }
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inside = true; file.rows.push({ kind: 'hunk', text }); continue; }
    if (!inside) continue;
    const tag = text[0];
    if (tag === '-') {
      const line = oldLine++;
      const path = allowed(previous) ? previous : current;
      file.deletions += 1;
      file.rows.push({ kind: 'del', text: text.slice(1), oldLine: line, ...(allowed(path) && line > 0 ? { anchor: { side: 'old' as const, line } } : {}) });
    } else if (tag === '+' || tag === ' ') {
      const old = tag === ' ' ? oldLine++ : undefined;
      const line = newLine++;
      if (tag === '+') file.additions += 1;
      file.rows.push({ kind: tag === '+' ? 'add' : 'ctx', text: text.slice(1), newLine: line, ...(old !== undefined ? { oldLine: old } : {}),
        ...(allowed(current) && line > 0 ? { anchor: { side: 'new' as const, line } } : {}) });
    }
  }
  return files;
}
