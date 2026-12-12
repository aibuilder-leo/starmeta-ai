import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { GitCommitSha, RepositoryPath } from '@starmeta-ai/contracts/rd';
import { gitEnv } from '../git';
import type { TaskRow } from '../store';

export type ReviewAddition = { path: string; line: number; change: number; text: string; omittedPrefix?: number };
export type BuiltinImport = { change: number; line: number; name: string; module: string };

// The caller has checked every path against the current protected paths. Only
// read regular blobs at that exact commit, never the mutable checkout or a link.
function immutableLines(cwd: string, home: string, sha: string, path: string, deadline: number) {
  const read = (args: string[]) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) return;
    const result = spawnSync('git',['--no-replace-objects',...args],{
      cwd, timeout, maxBuffer: 96 * 1024,
      env: {...gitEnv(home), GIT_ALLOW_PROTOCOL:'', GIT_NO_LAZY_FETCH:'1'},
    });
    if (result.status!==0 || result.error) return;
    return new TextDecoder('utf-8',{fatal:true}).decode(result.stdout);
  };
  const entry = read(['ls-tree','-z','--full-tree',sha,'--',':(literal)'+path]);
  const blob = entry && /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/u.exec(entry);
  if (!blob || !blob[1] || blob[2]!==path) return;
  const source = read(['cat-file','blob',blob[1]]);
  if (!source || source.includes('\0')) return;
  return source.split('\n');
}

// Restrict hints to leading whole-line imports of actual Node built-ins whose
// local names are already visible in added lines. Never send raw header text.
export function reviewBuiltinImports(task: Pick<TaskRow,'workspace_path'|'home_path'>, sha: string, additions: ReviewAddition[]) {
  const {workspace_path:cwd,home_path:home} = task;
  const hints: BuiltinImport[] = [];
  if (!cwd || !home || !GitCommitSha.safeParse(sha).success) return hints;
  const deadline = performance.now() + 1000;
  const files = additions.filter(a=>a.omittedPrefix && /\.[cm]?[jt]sx?$/u.test(a.path)).slice(0,3);
  for (const {path,omittedPrefix} of files) {
    if (!omittedPrefix || !RepositoryPath.safeParse(path).success) continue;
    try {
      const lines = immutableLines(cwd,home,sha,path,deadline);
      if (!lines) continue;
      const changes = additions.filter(a=>a.path===path);
      if (changes.some(a=>lines[a.line-1]!==a.text)) continue;
      const header = lines.slice(0,Math.min(omittedPrefix,24));
      for (const [i,line] of header.entries()) {
        if (!line.trim()) continue;
        const match = /^\s*import\s+(?:\*\s+as\s+)?([A-Za-z_]\w{0,63})\s+from\s+(['"])(node:[a-z0-9_./-]{1,64})\2\s*;?\s*$/u.exec(line);
        if (!match) break;
        const name=match[1]!, module=match[3]!;
        if (!isBuiltin(module)) continue;
        const use = new RegExp('(?:^|[^.$\\w])'+name+'\\s*\\.','u');
        const row = changes.find(a=>use.test(a.text));
        if (row) hints.push({change:row.change,line:i+1,name,module});
        if (hints.length===8) return hints;
      }
    } catch { /* A failed optional read must not block patch review. */ }
  }
  return hints;
}
