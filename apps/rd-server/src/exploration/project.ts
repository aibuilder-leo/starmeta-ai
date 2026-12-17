import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { matchGlob, RepositoryPath, type ExplorationProof, type ExplorationReport } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';
import { gitEnv } from '../git';
import type { Store, ProjectRow } from '../store';
import { cleanText, ExplorationFailure } from './feeds';

const run = promisify(execFile);
type FileInfo = { id: string; path: string; blob: string };
export interface Inventory {
  history: ExplorationReport['history']; files: FileInfo[]; work: string;
}
export type Selection = { file: string; terms: string[] };
export type Inspected = FileInfo & { lines: { number: number; text: string }[] };

// Read Git objects directly. Never check out a tree, follow a symlink, or invoke a test command supplied by a repository.
export class ProjectReader {
  constructor(private project: ProjectRow, private home: string, private denied: string[], private signal: AbortSignal) {}

  private async git(...args: string[]) {
    const { stdout } = await run('git', ['--no-pager', '--no-replace-objects', '-c', 'protocol.allow=never',
      '-c', 'core.fsmonitor=false', ...args], {
      cwd: this.project.repo_path, env: { ...gitEnv(this.home), GIT_NO_LAZY_FETCH: '1' }, signal: this.signal,
      timeout: 9000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
    });
    return stdout;
  }
  async baseline() {
    const branch = this.project.base_branch;
    if (!/^[\w][\w./-]*$/.test(branch) || branch.includes('..')) throw new ExplorationFailure('请先核实项目基线分支。');
    const id = (await this.git('rev-parse','--verify','--end-of-options', 'refs/heads/' + branch + '^{commit}')).trim();
    if (!/^[a-f0-9]{40,64}$/.test(id)) throw new ExplorationFailure('项目基线无法读取。');
    return id;
  }

  private allowed(path: string) {
    return path.length <= 300 && RepositoryPath.safeParse(path).success &&
      /(?:\.(?:[jt]sx?|[cm]js|py|go|java|kt|rs|cs|php|swift|rb|dart|vue|svelte|c|cc|cpp|h|hpp|css|md))$/i.test(path) &&
      !/(?:^|\/)(?:\.|node_modules\/|vendor\/|dist\/|target\/|build\/|coverage\/)|(?:secret|credentials?|private[_.-]?key|\.min\.|\.generated\.|\.lock\b)/i.test(path) &&
      !this.denied.some(pattern => matchGlob(path,pattern));
  }

  async inventory(base: string, work: string): Promise<Inventory> {
    const [log, entries] = await Promise.all([
      this.git('log', '--first-parent','--no-show-signature','--format=%H%x00%aI%x00%s%x00%b%x00','-30',base,'--'),
      this.git('ls-tree', '-rz', '-l', base),
    ]);
    const parts = log.split('\0');
    const history: Inventory['history'] = [];
    for (let i = 0; i + 3 < parts.length; i += 4) {
      const sha = parts[i]!.trim(), date = parts[i + 1]!;
      const title = parts[i + 2]!, body = parts[i + 3]!;
      const extra = /^Merge pull request /.test(title) ? ' ' + body.split('\n')[0] : '';
      history.push({ sha, date, subject: cleanText(title + extra,300) || '无标题' });
    }
    if (history[0]?.sha !== base) throw new ExplorationFailure('无法核对迭代记录。');
    const recent = new Set<string>();
    if (history.length > 1) {
      const changed = await this.git('diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',
        history[Math.min(history.length - 1, 12)]!.sha,base,'--');
      for (const name of changed.split('\0')) recent.add(name);
    }
    const sources: {path:string;blob:string;rank:number}[] = [];
    for (const row of entries.split('\0')) {
      const m = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t([^\n\r\t]+)$/u.exec(row);
      if (!m || Number(m[2]) > 240_000 || Number(m[2]) < 16 || !this.allowed(m[3]!)) continue;
      const path = m[3]!;
      const rank = (recent.has(path) ? 8 : 0) + (path === 'README.md' ? 9 : 0)
        + (/\/src\//.test(path) ? 2 : 0) - (/(?:\/test[s]?\/|\.test\.|\/e2e\/)/.test(path) ? 3 : 0);
      sources.push({ path, blob: m[1]!, rank });
    }
    const files = sources.sort((a,b) => b.rank - a.rank).slice(0,200)
      .map(({ path, blob },i) => ({ path, blob, id: 'F' + (i+1) }));
    if (!files.length) throw new ExplorationFailure('没有可在授权范围内核对的源码文件。');
    return { history, files, work };
  }

  async changes(base: string, files: FileInfo[]) {
    const rows: NonNullable<ExplorationReport['changes']> = [];
    for (const file of files) {
      const result = await this.git('--literal-pathspecs','log', '-1','--no-show-signature',
        '--format=%H%x00%aI%x00%s',base,'--',file.path);
      const [sha,date,subject] = result.trim().split('\0');
      if (sha && date && subject) rows.push({ path:file.path, sha, date, subject:cleanText(subject,300) });
    }
    return rows;
  }

  async introduction(files: FileInfo[]) {
    const readme = files.find(f => /^readme\.md$/i.test(f.path));
    if (!readme) return '';
    const raw = await this.git('cat-file','blob',readme.blob);
    if (raw.includes('-----BEGIN ') || raw.includes('\0')) return '';
    return cleanText(raw,1400);
  }

  async context(files: Inspected[], proof: ExplorationProof[]) {
    const extended: Inspected[] = [];
    for (const file of files) {
      const refs = proof.filter(p => p.path === file.path && file.blob === p.blob);
      if (!refs.length) continue;
      const raw = await this.git('cat-file','blob',file.blob);
      const source = sanitizeEvidenceText(raw,{ maxBytes: 250_000 }).text.split('\n');
      // Inspect both sides of the proposed location, including early exits and callers beyond the first excerpts.
      const nums = new Set<number>();
      for (let d = 0; d < 24 && nums.size < 128; d++) {
        for (const p of refs) for (const n of [p.line-d,p.line+d]) if (source[n-1]?.trim()) nums.add(n);
      }
      for (const n of [1,2,3,4,5,6,7,8]) if (source[n-1]?.trim()) nums.add(n);
      let remaining = 8700;
      const lines = [...nums].flatMap(number => {
        const text = source[number-1]!.trim().slice(0,400);
        if (!text || text.includes('[REDACTED') || text.length > remaining) return [];
        remaining -= text.length;
        return [{ number,text }];
      }).sort((a,b) => a.number-b.number);
      extended.push({ ...file, lines });
    }
    return extended;
  }

  async inspect(files: FileInfo[], selection: Selection[]): Promise<Inspected[]> {
    const inspected: Inspected[] = [];
    for (const {file, terms} of selection) {
      const item = files.find(f => f.id === file);
      if (!item || inspected.some(f => f.id === file)) continue;
      const raw = await this.git('cat-file', 'blob', item.blob);
      if (raw.includes('\0') || raw.includes('-----BEGIN ') || raw.startsWith('version https://git-lfs.github.com/')) continue;
      const source = sanitizeEvidenceText(raw,{ maxBytes: 250_000 }).text.split('\n');
      const anchors: number[] = [];
      for (const term of terms) {
        const found = source.map((text,i) => text.toLowerCase().includes(term.toLowerCase()) ? i : -1).filter(i => i !== -1);
        if (found.length) anchors.push(...found.slice(0,2));
      }
      if (source.length <= 72) {
        anchors.unshift(...source.map((_,i) => i));
      } else if (!anchors.length) {
        source.forEach((text,i) => { if (anchors.length < 6 && /^(?:export |function |def |class |## |func )/.test(text)) anchors.push(i); });
      }
      if (!anchors.length) anchors.push(0);
      const ids = new Set<number>();
      for (let offset = 0; offset <= 10 && ids.size < 64; offset++) {
        for (const i of anchors) {
          for (const n of [i + offset,i - offset]) if (source[n]?.trim()) ids.add(n);
        }
      }
      let budget = 6500;
      const lines = [...ids].sort((a,b) => a - b).flatMap(i => {
        const text = source[i]!.trim().slice(0,400);
        if (!text || text.includes('[REDACTED') || text.length > budget) return [];
        budget -= text.length;
        return [{ number: i+1, text }];
      });
      if (lines.length) inspected.push({ ...item, lines });
    }
    if (!inspected.length) throw new ExplorationFailure('员工选取的文件没有可核对的正文，请重新检查。');
    return inspected;
  }
}

export function projectOutcomes(store: Store, projectId: string) {
  const tasks = store.database.all<{id:string;state:string; rejected:number}>(
    'SELECT t.id,t.state,(SELECT count(*) FROM reviews r WHERE r.task_id=t.id AND r.decision=?) AS rejected ' +
    'FROM tasks t WHERE t.project_id=? AND t.trial=0 ORDER BY t.created_at DESC LIMIT 50', 'reject', projectId);
  if (!tasks.length) return '该工作台没有此项目的非试用任务记录，无法判断真实使用、转化或留存。';
  return '本工作台最近 ' + tasks.length + ' 个非试用工作项中，已完成 ' + tasks.filter(t => t.state === 'done').length +
    ' 个，有退回记录 ' + tasks.filter(t => t.rejected > 0).length + ' 个。包含未结束任务，不代表产品活跃或客户留存。';
}
