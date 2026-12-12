import type { CodeHostDiffFile } from './codehost';

/** GitHub RIGHT-side review locations are added or context lines actually returned in a hunk.
 * Never infer omitted context, comment on removed lines, or move a finding to unrelated code. */
export function reviewLineIndex(files: Pick<CodeHostDiffFile,'path'|'patch'|'truncated'>[]) {
  const paths = new Map<string, Set<number>>();
  for (const file of files) {
    if (file.truncated || !file.patch) continue;
    const rows = new Set<number>();
    let line = 0, remaining = 0, previous = 0;
    let valid = true;
    for (const text of file.patch.split('\n')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/u.exec(text);
      if (header) {
        if (remaining || previous) { valid = false; break; }
        previous = Number(header[2] ?? 1);
        line = Number(header[3]);
        remaining = Number(header[4] ?? 1);
        if (![line, remaining, previous].every(Number.isSafeInteger)) { valid = false; break; }
        continue;
      }
      if (!remaining && !previous) continue;
      if (text.startsWith('\\ No newline at end of file')) continue;
      const op = text[0];
      if (op === '-' || op === ' ') previous--;
      if (op === '+' || op === ' ') { rows.add(line++); remaining--; }
      if (previous < 0 || remaining < 0 || (op !== '-' && op !== '+' && op !== ' ')) { valid=false; break; }
    }
    if (valid && !remaining && !previous) paths.set(file.path,rows);
  }
  return (path:string,line:number) => line>0 && paths.get(path)?.has(line)===true;
}
