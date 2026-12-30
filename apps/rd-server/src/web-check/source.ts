import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitCommitSha, type WebMap } from '@starmeta-ai/contracts/rd';
import { gitEnv, gitOk } from '../git';
import { assertProtectedRepositoryPath } from '../runtime-files';

export class WebBlocked extends Error {}
export function requireWeb(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new WebBlocked(reason);
}
export const hash = (data: string | Buffer) => 'sha256:' + createHash('sha256').update(data).digest('hex');
export const now = () => new Date().toISOString();
const hidden = /(?:bearer\s+[\w.-]+|(?:password|api[_-]?key|access[_-]?token|authorization|private[_-]?key|secret)\s*[:=]\s*['"\x60]?[^\s,]{5,}|-----BEGIN|(?:sk-|ghp_|github_pat_)[\w-]{12,}|https?:\/\/[^/\s]*@)/i;
export const readable = (s: string) => !hidden.test(s) && !s.includes('\0');
const simple = /^[\w-][\w./-]{0,225}$/;
const sourceFile = /\.(?:m?[jt]sx?|vue|svelte|css|html)$/;
const special = /(?:^|\/)(?:node_modules|dist|build|vendor|coverage|test[s]?|e2e|__tests__|fixtures|deploy|server|scripts|auth|\.|[^/]*(?:\.test|\.spec|\.min|\.config|\.d)\.[^/]*)\b/i;
export type Change = { file: string; before: string; after: string };

export function head(repo: string, branch: string, home: string) {
  return GitCommitSha.parse(gitOk(repo, ['rev-parse', '--verify', '--end-of-options', branch + '^{commit}'], home));
}

// A run owns a bare view and index. No checkout, hooks or edits in the user's project.
export class WebSource {
  readonly path: string;
  readonly files: string[];
  readonly writable: string[];
  constructor(repo: string, readonly home: string, runId: string, readonly base: string, protectedPaths: string[]) {
    const objects = gitOk(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], home);
    requireWeb(!/[\n\r]/.test(objects), '仓库对象目录无效');
    const parent = join(home, 'web-check', 'repos');
    mkdirSync(parent, { mode: 0o700, recursive: true });
    this.path = join(parent, runId + '.git');
    gitOk(parent, ['init', '-q', '--bare', '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1'), this.path], home);
    writeFileSync(join(this.path, 'objects/info/alternates'), objects + '\n', { mode: 0o600, flag: 'wx' });
    const rows = this.git(['ls-tree', '-rz', base]).split('\0').filter(Boolean);
    this.files = rows.flatMap(row => {
      const name = row.slice(row.indexOf('\t') + 1);
      requireWeb(!/(^|\/)(?:\.env(?:\.(?!example$|sample$|template$).*)?|\.netrc|\.npmrc\.private|id_rsa|id_ed25519|[^/]+\.pem)$/.test(name),
        '检出含敏感文件，无法交给浏览器预览');
      if (!row.startsWith('100644 blob ') || !simple.test(name) || name.includes('..')) return [];
      try { assertProtectedRepositoryPath(name, protectedPaths); return [name]; } catch { return []; }
    });
    this.writable = this.files.filter(f => sourceFile.test(f) && !special.test(f) && !/\/(?:api|backend|[^/]+-server)\//.test('/' + f));
  }

  private git(args: string[], input?: string) {
    const result = spawnSync('git', args, { env: gitEnv(this.home), cwd: this.path, input, encoding: 'utf8',
      timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    requireWeb(result.status === 0, '无法读取固定的 Git 快照或生成候选');
    return result.stdout;
  }

  read(sha: string, file: string, limit = 96_000) {
    requireWeb(this.files.includes(file), '超出允许的源码范围');
    const spec = sha + ':' + file;
    if (Number(this.git(['cat-file', '-s', spec])) > limit) return '';
    const text = this.git(['cat-file', 'blob', spec]);
    return readable(text) && !text.includes('\ufffd') ? text : '';
  }

  discover() {
    const has = (file: string) => this.files.includes(file);
    const dev = has('package.json') && JSON.parse(this.read(this.base, 'package.json') || '{}').scripts?.dev;
    const preview: WebMap['preview'] = has('index.html') && (!dev || !has('pnpm-lock.yaml')) ? 'static' : 'dev';
    requireWeb(preview === 'static' || typeof dev === 'string', '没有标准静态首页或可用的离线 dev 预览');
    const sources = [preview === 'static' ? 'index.html' : 'package.json'];
    const entries = new Map<string, number>();
    const titles: string[] = [];
    const tests = this.files.filter(f => /(?:^|\/)(?:e2e|playwright)\/.*\.[jt]sx?$/.test(f)).slice(0, 36);
    for (const file of tests) {
      if (file.length > 120) continue;
      const source = this.read(this.base, file);
      if (!source) continue;
      const routes = source.match(/\/#\/[a-z0-9_/?=&.-]{0,96}(?=['"\x60])/gi) ?? [];
      for (const route of routes) {
        if (/^\/#\/[\w-]+(?:\?[\w-]+=[\w-]{1,12})?$/.test(route) && !/token|auth|delete|logout|session|invite/i.test(route))
          entries.set(route, (entries.get(route) ?? 0) + 1);
      }
      const names = Array.from(source.matchAll(/\b(?:test|it)\(['"]([^'"\n]{4,110})['"]/g), m => m[1]!).slice(0, 4);
      if (names.length || routes.length) sources.push(file);
      titles.push(...names);
    }
    const entryPath = [...entries].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '/';
    return { entryPath, preview, sources, titles: titles.join('\n').slice(0, 2800) };
  }

  // Rank changed components first. Never expose old blobs, a solution diff, or testing code.
  shortlist(sha: string, reference: string, keywords: string[]) {
    const changed = new Set(reference === sha ? [] :
      this.git(['diff', '--name-only', '-z', reference, sha]).split('\0'));
    const matches = new Set<string>();
    const words = [...new Set(keywords.filter(s => s.length >= 2 && s.length <= 32 && !s.includes('\n')))].slice(0, 10);
    if (words.length) {
      const result = spawnSync('git', ['grep', '-lzF', ...words.flatMap(w => ['-e', w]), sha, '--',
        '*.tsx', '*.jsx', '*.html', '*.ts', '*.js', '*.vue', '*.svelte'], { cwd: this.path, env: gitEnv(this.home), encoding: 'utf8', timeout: 6000 });
      if (!result.status) for (const path of result.stdout.split('\0')) matches.add(path.slice(sha.length + 1));
    }
    const score = (f: string) => Number(changed.has(f)) * 20 + Number(matches.has(f)) * 10 + Number(!f.endsWith('.css'));
    return [...this.writable].sort((a, b) => score(b) - score(a)).slice(0, 80);
  }

  apply(sha: string, changes: Change[], allowed: string[]) {
    this.git(['read-tree', sha]);
    const files = [...new Set(changes.map(c => c.file))];
    for (const file of files) {
      requireWeb(allowed.includes(file) && this.writable.includes(file), '候选涉及未授权文件');
      let body = this.read(sha, file);
      for (const { before, after } of changes.filter(c => c.file === file)) {
        requireWeb(body && before.trim() && before !== after && body.split(before).length === 2 &&
          readable(after) && !/child_process|process\.env|document\.cookie|https?:\/\/|eval\s*\(/.test(after),
        '模型修改未唯一命中原文或涉及敏感操作');
        body = body.replace(before, () => after);
      }
      const oid = this.git(['hash-object', '-w', '--stdin'], body).trim();
      this.git(['update-index', '--cacheinfo', '100644', oid, file]);
    }
    const tree = this.git(['write-tree']).trim();
    const candidate = this.git(['commit-tree', tree, '-p', sha, '-m', 'fix: restore verified browser behaviour']).trim();
    const diff = this.git(['diff', '--no-ext-diff', '--no-textconv', '--binary', this.base, candidate]);
    requireWeb(diff.trim() && diff.length < 60_000 && readable(diff), '候选为空、过大或含敏感信息');
    this.git(['update-ref', 'refs/heads/candidate', candidate]);
    return { sha: candidate, files, diff };
  }
}
