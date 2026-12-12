import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { git, gitOk } from './git';

/** Task clones never share writable Git metadata or hard links with the source. */
export class Workspace {
  constructor(readonly dataDir: string) {}

  resolveBaseline(repoPath: string, branch: string): string {
    const home = join(this.dataDir, 'platform-home');
    mkdirSync(home, { recursive: true });
    return gitOk(repoPath, ['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`], home);
  }

  readView(input: { repoPath: string; publicNumber: string; baseSha: string }) {
    const cwd = join(this.dataDir, 'read-views', input.publicNumber);
    const home = this.homeFor(input.publicNumber);
    mkdirSync(home, { recursive: true });
    this.recoverIncomplete(cwd, home);
    if (!existsSync(cwd)) this.cloneAt(input.repoPath, cwd, home, input.baseSha);
    if (gitOk(cwd, ['rev-parse', 'HEAD'], home) !== input.baseSha) throw new Error('Baseline mismatch');
    return { cwd, home, baseSha: input.baseSha };
  }

  /** Only incomplete service-owned destinations can be removed, never valid work. */
  private recoverIncomplete(cwd: string, home: string) {
    if (!existsSync(cwd)) return;
    const taskPath = relative(resolve(this.dataDir), resolve(cwd));
    const [scope, child] = taskPath.split(sep);
    if (isAbsolute(taskPath) || !child || (scope !== 'read-views' && scope !== 'workspaces')) throw new Error('workspace.unmanaged_destination');
    const actualParent = relative(realpathSync(this.dataDir), realpathSync(dirname(cwd)));
    if (isAbsolute(actualParent) || actualParent.split(sep)[0] === '..') throw new Error('workspace.unmanaged_destination');
    if (lstatSync(cwd).isSymbolicLink() || !lstatSync(cwd).isDirectory()) throw new Error('workspace.unsafe_destination');
    const top = git(cwd, ['rev-parse', '--show-toplevel'], home);
    const ownRepository = top.status === 0 && resolve(top.stdout.trim()) === realpathSync(cwd);
    if (ownRepository && git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], home).status === 0) return;
    rmSync(cwd, { recursive: true, force: true });
  }

  private cloneAt(repoPath: string, cwd: string, home: string, sha: string, branch?: string) {
    mkdirSync(dirname(cwd), { recursive: true });
    const staging = mkdtempSync(join(dirname(cwd), '.clone-'));
    const checkout = join(staging, 'repo');
    try {
      gitOk(staging, ['clone', '--no-hardlinks', '--no-checkout', '--', repoPath, checkout], home);
      gitOk(checkout, ['config', 'core.hooksPath', '/dev/null'], home);
      gitOk(checkout, ['remote', 'remove', 'origin'], home);
      gitOk(checkout, ['checkout', '--detach', sha], home);
      if (branch) gitOk(checkout, ['checkout', '-b', branch], home);
      if (gitOk(checkout, ['rev-parse', 'HEAD'], home) !== sha) throw new Error('workspace.baseline_mismatch');
      renameSync(checkout, cwd);
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }

  homeFor(publicNumber: string): string {
    return join(this.dataDir, 'homes', publicNumber);
  }

  pathFor(publicNumber: string): string {
    return join(this.dataDir, 'workspaces', publicNumber, 'main');
  }

  prepare(input: { repoPath: string; publicNumber: string; branch: string; baseSha?: string }): { cwd: string; home: string; baseSha: string } {
    const home = this.homeFor(input.publicNumber);
    const cwd = this.pathFor(input.publicNumber);
    mkdirSync(home, { recursive: true });
    const baseSha = input.baseSha ?? gitOk(input.repoPath, ['rev-parse', 'HEAD'], home);
    this.recoverIncomplete(cwd, home);
    if (!existsSync(cwd)) this.cloneAt(input.repoPath, cwd, home, baseSha, input.branch);
    return { cwd, home, baseSha };
  }

  recover(input: { source: string; publicNumber: string; branch: string; sha: string; epoch: number; readOnly: boolean }) {
    const cwd = join(this.dataDir, 'workspaces', input.publicNumber, `recovery-${input.epoch}`);
    const home = join(this.dataDir, 'homes', input.publicNumber, `recovery-${input.epoch}`);
    mkdirSync(home, { recursive: true });
    this.recoverIncomplete(cwd, home);
    if (!existsSync(cwd)) this.cloneAt(input.source, cwd, home, input.sha, input.readOnly ? undefined : `${input.branch}-recovery-${input.epoch}`);
    if (gitOk(cwd, ['rev-parse', 'HEAD'], home) !== input.sha) throw new Error('workspace.recovery_mismatch');
    return { cwd, home };
  }

  digest(cwd: string, home: string): string {
    const hash = createHash('sha256');
    for (const args of [['rev-parse', 'HEAD'], ['status', '--porcelain=v1', '-z'], ['diff', '--binary', 'HEAD', '--']] as const) {
      const value = git(cwd, [...args], home);
      if (value.status !== 0) throw new Error('workspace.digest_failed');
      hash.update(String(Buffer.byteLength(value.stdout))).update(':').update(value.stdout);
    }
    const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], home);
    if (untracked.status !== 0) throw new Error('workspace.digest_failed');
    for (const path of untracked.stdout.split('\0').filter(Boolean).sort()) {
      if (isAbsolute(path) || path.split('/').some((part) => part === '..' || part === '')) throw new Error('workspace.invalid_path');
      const full = join(cwd, path); const stat = lstatSync(full);
      const contents = stat.isSymbolicLink() ? Buffer.from(readlinkSync(full)) : stat.isFile() ? readFileSync(full) : Buffer.alloc(0);
      hash.update(String(Buffer.byteLength(path))).update(':').update(path).update(String(contents.length)).update(':').update(contents);
    }
    return `sha256:${hash.digest('hex')}`;
  }
}

export function ensureSeedRepo(dir: string): { path: string; sha: string } {
  const home = join(dirname(dir), `${basename(dir)}-home`);
  mkdirSync(home, { recursive: true });
  if (!existsSync(join(dir, '.git'))) {
    mkdirSync(dir, { recursive: true });
    gitOk(dir, ['init', '-b', 'main'], home);
    writeFileSync(join(dir, 'README.md'), '# 本地演示仓库\n\n只读试跑应能读到本文件，且不改动工作区。\n');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/.gitkeep'), '');
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test/check.mjs'), [
      "import { existsSync } from 'node:fs';",
      "if (existsSync('src/FAIL')) {",
      "  console.log('STARMATE_RESULT passed=0 failed=1');",
      '  process.exit(1);',
      '}',
      "console.log('STARMATE_RESULT passed=1 failed=0');",
      '',
    ].join('\n'));
    gitOk(dir, ['add', '.'], home);
    gitOk(dir, ['commit', '-m', 'init seed repo'], home);
  }
  return { path: dir, sha: gitOk(dir, ['rev-parse', 'HEAD'], home) };
}

export function readOnlyProbe(repoPath: string, baseBranch = 'HEAD'): { ok: boolean; message: string } {
  const home = join(dirname(repoPath), `${basename(repoPath)}-probe-home`);
  mkdirSync(home, { recursive: true });
  // Connections use bare repositories. Probe the registered commit, without a checkout or a change to HEAD.
  const bare = git(repoPath, ['rev-parse', '--is-bare-repository'], home);
  if (bare.status === 0 && bare.stdout.trim() === 'true') {
    const resolveBase = () => git(repoPath, ['rev-parse', '--verify', '--end-of-options', baseBranch + '^{commit}'], home);
    const before = resolveBase();
    if (before.status !== 0) return { ok: false, message: '无法读取登记的基线分支' };
    const entry = git(repoPath, ['ls-tree', before.stdout.trim(), '--', 'README.md'], home);
    if (entry.status !== 0 || !/^100(?:644|755) blob [a-f0-9]+\tREADME\.md$/u.test(entry.stdout.trimEnd())) {
      return { ok: false, message: '未能在基线根目录读到 README' };
    }
    const after = resolveBase();
    if (after.status !== 0 || before.stdout !== after.stdout) return { ok: false, message: '检查过程中基线发生变化' };
    return { ok: true, message: '已核对裸仓库基线和 README，基线无改动' };
  }
  const before = git(repoPath, ['status', '--porcelain'], home);
  if (before.status !== 0) return { ok: false, message: '无法读取仓库状态' };
  const readme = existsSync(join(repoPath, 'README.md'));
  const after = git(repoPath, ['status', '--porcelain'], home);
  if (!readme) return { ok: false, message: '未能在仓库根目录读到 README 或测试约定' };
  if (after.status !== 0 || before.stdout !== after.stdout) return { ok: false, message: '只读试跑改动了工作区' };
  return { ok: true, message: '已读到 README，工作区无改动' };
}
