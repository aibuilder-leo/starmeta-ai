import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ancillaryIndex, GitCommitSha, WebIndex, type WebMap, type WebHint, type WebSite } from '@starmeta-ai/contracts/rd';
import { gitEnv, gitOk } from '../git';
import { assertProtectedRepositoryPath } from '../runtime-files';
import { swapsStateText } from './state-text';

export class WebBlocked extends Error {}
export class StateTextSwap extends WebBlocked {}
export function requireWeb(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new WebBlocked(reason);
}
export const hash = (data: string | Buffer) => 'sha256:' + createHash('sha256').update(data).digest('hex');
export const now = () => new Date().toISOString();
const hidden = /(?:bearer\s+[\w.-]+|(?:password|api[_-]?key|access[_-]?token|authorization|private[_-]?key|secret)\s*[:=]\s*['"\x60]?[^\s,]{5,}|-----BEGIN|(?:sk-|ghp_|github_pat_)[\w-]{12,}|https?:\/\/[^/\s]*@)/i;
export const readable = (s: string) => !hidden.test(s) && !s.includes('\0');
const simple = /^[\w-][\w./-]{0,225}$/;
const sourceFile = /\.(?:m?[jt]sx?|vue|svelte|css|html)$/;
const endpointFile = /^app\/(?:api|routes?|routers?|controllers?|endpoints?)\/(?:[\w-]+\/)*[\w-]+\.py$/;
const sensitiveHandler = /(?:auth|account|token|permission|privilege|identity|credential|secret|admin|payment|billing|security|middleware|migration|__init__|(?:^|[/_])keys?\b)/i;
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
  readonly runtime?: 'dsh' | 'asgi';
  constructor(repo: string, readonly home: string, runId: string, readonly base: string, protectedPaths: string[]) {
    const objects = gitOk(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], home);
    requireWeb(!/[\n\r]/.test(objects), '仓库对象目录无效');
    const parent = join(home, 'web-check', 'repos');
    mkdirSync(parent, { mode: 0o700, recursive: true });
    this.path = join(parent, runId + '.git');
    gitOk(parent, ['init', '-q', '--bare', '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1'), this.path], home);
    writeFileSync(join(this.path, 'objects/info/alternates'), objects + '\n', { mode: 0o600, flag: 'wx' });
    // Object alternates do not inherit the source repository's shallow file.
    // This run starts at the approved base and only creates children of it.
    writeFileSync(join(this.path, 'shallow'), GitCommitSha.parse(base) + '\n', { mode: 0o600, flag: 'wx' });
    const rows = this.git(['ls-tree', '-rz', base]).split('\0').filter(Boolean);
    this.files = rows.flatMap(row => {
      const name = row.slice(row.indexOf('\t') + 1);
      requireWeb(!/(^|\/)(?:\.env(?:\.(?!example$|sample$|template$).*)?|\.netrc|\.npmrc\.private|id_rsa|id_ed25519|[^/]+\.pem)$/.test(name),
        '检出含敏感文件，无法交给浏览器预览');
      if (!row.startsWith('100644 blob ') || !simple.test(name) || name.includes('..')) return [];
      try { assertProtectedRepositoryPath(name, protectedPaths); return [name]; } catch { return []; }
    });
    this.runtime = this.detectRuntime();
    this.writable = this.files.filter(f => !special.test(f) && !ancillaryIndex(f) && (this.runtime === 'asgi' ?
      endpointFile.test(f) && !sensitiveHandler.test(f) :
      sourceFile.test(f) && !/\/(?:api|backend|[^/]+-server)\//.test('/' + f)));
  }

  // Resolve an executable surface before classifying a dual-surface package
  // as desktop-only. Product and repository names play no part in selection.
  private detectRuntime() {
    const has = (...names: string[]) => names.every(f => this.files.includes(f));
    if (has('package.json', 'pnpm-lock.yaml', 'dsh-pin.json')) {
      const pkg = JSON.parse(this.read(this.base, 'package.json') || '{}');
      if (pkg.dsh?.client?.platform === 'web' && pkg.dsh?.bundle &&
        (pkg.scripts?.prepack || pkg.scripts?.['build:client'])) return 'dsh' as const;
    }
    if (has('pyproject.toml', 'uv.lock', 'app/main.py') && /\bfastapi\b/i.test(this.read(this.base, 'pyproject.toml')) &&
      /^app\s*=\s*(?:fastapi\.)?FastAPI\s*\(/m.test(this.read(this.base, 'app/main.py'))) return 'asgi' as const;
  }

  private runtimeEntry(preview: 'dsh' | 'asgi') {
    const api = preview === 'asgi';
    const sources = api ? ['app/main.py', 'pyproject.toml', 'uv.lock'] : ['package.json', 'dsh-pin.json', 'pnpm-lock.yaml'];
    const tests = this.files.filter(f => f.length <= 120 && (api ? /^(?:tests?|smoke)\/.*test_[\w-]+\.py$/ :
      /^tests?\/.*(?:ui|client|sidebar|settings)[\w.-]*\.[cm]?[jt]sx?$/).test(f));
    const weight = (f: string) => Number(/smoke|e2e|integration/.test(f)) * 2 + Number(/lifecycle|readonly|sidebar|settings/.test(f));
    const hints: WebHint[] = [];
    for (const [file, code] of this.readBatch(tests.sort((a, b) => weight(b) - weight(a)).slice(0, 48))) {
      const pattern = api ? /^\s*(?:async\s+)?def\s+(test_\w+)\(/gm : /\b(?:test|it)\(\s*['"]([^'"\n]{4,110})['"]/g;
      for (const m of [...code.matchAll(pattern)].slice(0, 5)) {
        const title = m[1]!.trim();
        if (!title || title.length > 110 || /password|api.?key|token|secret|bearer|密钥|验证码|[\w.-]+@[\w.-]+\.\w+/i.test(title)) continue;
        hints.push({ file, line: code.slice(0, m.index).split('\n').length, title });
        if (!sources.includes(file)) sources.push(file);
        if (hints.length === 32) break;
      }
      if (hints.length === 32) break;
    }
    return { entryPath: '/', preview, site: undefined, sources, hints, titles: hints.map(h => h.title).join('\n').slice(0, 2800) };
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

  // Bound reads across a monorepo without launching a pair of Git processes for each file.
  readBatch(names: string[]) {
    const files = names.slice(0, 160);
    requireWeb(files.every(f => this.files.includes(f)), '超出允许的源码范围');
    const rows = this.git(['cat-file', '--batch-check=%(objectsize)'], files.map(f => this.base + ':' + f + '\n').join('')).split('\n');
    let bytes = 0;
    const chosen = files.filter((_, i) => {
      const size = Number(rows[i]);
      if (!(size > 0 && size <= 150_000 && bytes + size <= 3_800_000)) return false;
      bytes += size;
      return true;
    });
    const entries = new Map<string, string>();
    if (!chosen.length) return entries;
    const batch = spawnSync('git', ['cat-file', '--batch'], { cwd: this.path, env: gitEnv(this.home),
      input: chosen.map(f => this.base + ':' + f + '\n').join(''), timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    requireWeb(batch.status === 0, '无法读取当前提交的产品入口');
    let cursor = 0;
    for (const file of chosen) {
      const end = batch.stdout.indexOf(10, cursor);
      const size = Number(batch.stdout.toString('ascii', cursor, end).split(' ')[2]);
      requireWeb(end > cursor && size > 0 && batch.stdout[end + 1 + size] === 10, '无法核实入口文件');
      const text = batch.stdout.toString('utf8', end + 1, end + 1 + size);
      cursor = end + size + 2;
      if (readable(text) && !text.includes('\ufffd')) entries.set(file, text);
    }
    return entries;
  }

  // A nested HTML shell that points at missing build outputs is not an offline site.
  // Select only tracked, readable directories. The static server enforces the same root.
  private nestedSite(): WebSite {
    const unbuilt: string[] = [];
    let entry: string | undefined;
    const indexes = this.files.filter(f => f.endsWith('/index.html') && !special.test(f) && !ancillaryIndex(f) && WebIndex.safeParse(f).success)
      .sort((a, b) => a.split('/').length - b.split('/').length).slice(0, 24);
    for (const file of indexes) {
      const html = this.read(this.base, file, 256_000);
      if (!html || !/<(?:html|body|main|button|a|input|script)\b/i.test(html)) continue;
      const base = file.slice(0, -'index.html'.length);
      const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)];
      if (scripts.some(([, src]) => {
        const path = src!.split(/[?#]/)[0]!.replace(/^\.?\//, '');
        return !/^[\w-][\w./-]*\.m?js$/i.test(path) || !this.files.includes(base + path);
      })) unbuilt.push(file);
      else entry ??= file;
    }
    requireWeb(entry, this.files.some(f => f.endsWith('/index.html') && ancillaryIndex(f)) ?
      '只找到文档、宣传页或示例，已排除。尚未发现可验证的产品入口。' : unbuilt.length ? '发现子目录网页，但引用的脚本需要先构建或无法离线读取。未启动客户端' :
      '未找到可离线打开的网页或 dev 命令。原生客户端需要单独的桌面验收环境');
    const template = /\{\{\s*[\w.-]+\s*\}\}|<%[=-]\s*[\w.-]+/.test(this.read(this.base, entry, 256_000));
    return { entry, unbuilt: unbuilt.slice(0, 8), ...(template ? { template: true as const } : {}) };
  }

  discover() {
    if (this.runtime) return this.runtimeEntry(this.runtime);
    const has = (file: string) => this.files.includes(file);
    const dev = has('package.json') && JSON.parse(this.read(this.base, 'package.json') || '{}').scripts?.dev;
    const preview: WebMap['preview'] = typeof dev === 'string' && dev.trim() && (!has('index.html') || has('pnpm-lock.yaml')) ? 'dev' : 'static';
    const site = preview === 'static' && !has('index.html') ? this.nestedSite() : undefined;
    const sources = [site?.entry ?? (preview === 'static' ? 'index.html' : 'package.json')];
    const entries = new Map<string, number>();
    const hints: WebHint[] = [];
    const entryFiles = new Map<string, string[]>();
    const tests = site ? [] : this.files.filter(f => /(?:^|\/)(?:e2e|playwright)\/.*\.[jt]sx?$/.test(f)).slice(0, 36);
    for (const file of tests) {
      if (file.length > 120) continue;
      const source = this.read(this.base, file);
      if (!source) continue;
      const routes = source.match(/\/#\/[a-z0-9_/?=&.-]{0,96}(?=['"\x60])/gi) ?? [];
      entryFiles.set(file, routes);
      for (const route of routes) {
        if (/^\/#\/[\w-]+(?:\?[\w-]+=[\w-]{1,12})?$/.test(route) && !/token|auth|delete|logout|session|invite/i.test(route))
          entries.set(route, (entries.get(route) ?? 0) + 1);
      }
      const names = [...source.matchAll(/\b(?:test|it)\(\s*['"]([^'"\n]{4,110})['"]/g)].slice(0, 4);
      if (names.length || routes.length) sources.push(file);
      for (const match of names) {
        const title = match[1]!.trim();
        if (!title || /password|api.?key|token|secret|bearer|密钥|验证码|[\w.-]+@[\w.-]+\.\w+/i.test(title)) continue;
        hints.push({ file, title, line: source.slice(0, match.index).split('\n').length });
      }
    }
    const entryPath = [...entries].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '/';
    const score = new Map([...entryFiles].map(([file, paths]) => [file, paths.filter(path => path === entryPath).length]));
    const ranked = hints.sort((a, b) => (score.get(b.file) ?? 0) - (score.get(a.file) ?? 0)).slice(0, 32);
    return { entryPath, preview, site, sources, hints: ranked, titles: ranked.map(h => h.title).join('\n').slice(0, 2800) };
  }

  // Rank changed components first. Never expose old blobs, a solution diff, or testing code.
  shortlist(sha: string, reference: string, keywords: string[]) {
    // Compare the map with the failing checkout, never with our own work in progress.
    const changed = new Set(reference === this.base ? [] :
      this.git(['diff', '--name-only', '--no-renames', '-z', reference, this.base]).split('\0'));
    const matches = new Set<string>();
    const words = [...new Set(keywords.filter(s => s.length >= 2 && s.length <= 32 && !s.includes('\n')))].slice(0, 10);
    if (words.length) {
      const result = spawnSync('git', ['grep', '-lzF', ...words.flatMap(w => ['-e', w]), sha, '--',
        '*.tsx', '*.jsx', '*.html', '*.ts', '*.js', '*.mjs', '*.py', '*.vue', '*.svelte'], { cwd: this.path, env: gitEnv(this.home), encoding: 'utf8', timeout: 6000 });
      if (!result.status) for (const path of result.stdout.split('\0')) matches.add(path.slice(sha.length + 1));
    }
    const score = (f: string) => Number(changed.has(f)) * 20 + Number(matches.has(f)) * 10 + Number(!f.endsWith('.css'));
    const files = [...this.writable].sort((a, b) => score(b) - score(a)).slice(0, 80);
    return { files, changed: files.filter(file => changed.has(file)) };
  }

  private atMap(reference: string, file: string) {
    requireWeb(this.writable.includes(file), '超出允许的源码范围');
    return this.git(['ls-tree', reference, '--', file]).startsWith('100644 blob ') ? this.read(reference, file) : '';
  }

  // Point to a narrow changed span in the failing file. Never transmit the removed bytes.
  recentEdit(reference: string, file: string, code: string) {
    const old = this.atMap(reference, file);
    if (!old || old === code) return;
    let start = 0, tail = 0;
    while (start < old.length && old[start] === code[start]) start++;
    const rest = Math.min(old.length, code.length) - start;
    while (tail < rest && old.at(-tail - 1) === code.at(-tail - 1)) tail++;
    const end = code.length - tail;
    if (Math.max(end, old.length - tail) - start > 200) return;
    return { line: code.slice(0, start).split('\n').length, left: code.slice(Math.max(0, start - 60), start),
      text: code.slice(start, end), right: code.slice(end, end + 60) };
  }

  apply(sha: string, changes: Change[], allowed: string[], check?: { reference: string; expected: string[] }) {
    this.git(['read-tree', sha]);
    const files = [...new Set(changes.map(c => c.file))];
    for (const file of files) {
      requireWeb(allowed.includes(file) && this.writable.includes(file), '候选涉及未授权文件');
      const original = this.read(sha, file);
      let body = original;
      for (const { before, after } of changes.filter(c => c.file === file)) {
        requireWeb(body && before.trim() && before !== after && body.split(before).length === 2 &&
          readable(after) && !/child_process|process\.env|document\.cookie|https?:\/\/|eval\s*\(/.test(after),
        '模型修改未唯一命中原文或涉及敏感操作');
        body = body.replace(before, () => after);
      }
      if (check && check.reference !== this.base && swapsStateText(file, original, body, check.expected, () =>
        this.atMap(check.reference, file))) {
        throw new StateTextSwap('修改调换了原有的状态提示，其他分支的行为还需要核实。');
      }
      const oid = this.git(['hash-object', '-w', '--stdin'], body).trim();
      this.git(['update-index', '--cacheinfo', '100644', oid, file]);
    }
    const tree = this.git(['write-tree']).trim();
    const candidate = this.git(['commit-tree', tree, '-p', sha, '-m', 'fix: restore verified product behaviour']).trim();
    const diff = this.git(['diff', '--no-ext-diff', '--no-textconv', '--binary', this.base, candidate]);
    requireWeb(diff.trim() && diff.length < 60_000 && readable(diff), '候选为空、过大或含敏感信息');
    this.git(['update-ref', 'refs/heads/candidate', candidate]);
    return { sha: candidate, files, diff };
  }
}
