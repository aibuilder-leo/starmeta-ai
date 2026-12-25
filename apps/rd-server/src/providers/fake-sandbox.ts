import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { SandboxPurpose } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../git';
import { initializeFromBundle, exportBundle } from '../runners/bundle';
import { assertProtectedRepositoryPath, assertRelativeRepositoryPath, readWorkspaceText, searchPathMatches, writeExistingWorkspaceFile } from '../runtime-files';
import {
  SANDBOX_LIMITS, SANDBOX_READ_MAX_BYTES,
  type SandboxAcquireRequest, type SandboxCandidate, type SandboxDescription, type SandboxEntry,
  type SandboxExecChunk, type SandboxExecRequest, type SandboxExecResult, type SandboxHandle, type SandboxHealth,
  type SandboxLimits, type SandboxProvider, type SandboxReadResult, type SandboxReconcileState, type SandboxSearchOptions,
  type SandboxSearchResults, type SandboxWriteOptions,
} from './sandbox';

/** 一条命令的预置回放：按命令字符串匹配，默认“模拟：未实际执行”。 */
export interface FakeSandboxReplay {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  durationMs?: number;
  /** 回放为超时（exitCode=null、status='timeout'）。 */
  timeout?: boolean;
}

/** 故障注入开关（开发计划 V4 步骤 1）。 */
export interface FakeSandboxFaults {
  /** 拉取基线失败。 */
  pullFailed?: boolean;
  /** 执行超时。 */
  execTimeout?: boolean;
  /** 回收未确认：沙箱保持 `release_unconfirmed`，写锁不释放。 */
  releaseUnconfirmed?: boolean;
  /** 提供方失联：`health().available=false`，申请与调用都失败。 */
  unreachable?: boolean;
}

export interface FakeSandboxProviderOptions {
  /** 沙箱根目录：`<dataDir>/sandboxes/<sandboxId>/{workspace,home}`。 */
  dataDir: string;
  replay?: Record<string, FakeSandboxReplay>;
  faults?: FakeSandboxFaults;
  limits?: SandboxLimits;
  version?: string;
}

type SandboxState = 'ready' | 'released' | 'release_unconfirmed' | 'failed';

interface SandboxRecord {
  sandboxId: string;
  remoteRef: string;
  taskId: string;
  employeeId: string;
  purpose: SandboxPurpose;
  epoch: number;
  root: string;
  workspace: string;
  home: string;
  state: SandboxState;
}

const DEFAULT_STDOUT = ['模拟：未实际执行'];
/**
 * 验证沙箱默认回放：模拟运行时的通过只记为“回归通过（模拟运行时）”。验证命令在独立
 * 验证沙箱内执行，工作沙箱里把测试脚本改成恒真不会改变这里的结果（AC-V3-07）。
 */
const VERIFY_DEFAULT_STDOUT = ['STARMATE_RESULT passed=1 failed=0'];
const DEFAULT_COMMAND_PREFIX = '$ ';
const MAP_EXCLUDED_DIRECTORIES = new Set(['dist', 'build', 'target', 'vendor']);

/**
 * 模拟沙箱提供方：每个沙箱是数据目录下的一个 Git 工作区。
 *
 * `exec` **绝不启动真实进程**：按“命令字符串 → 预置输出回放表”返回，默认输出
 * “模拟：未实际执行”并以退出码 0 结束。这样模拟回归不依赖本机 OS 隔离。
 * `importBundle` / `exportCandidate` 复用 `runners/bundle.ts`，与真实提供方同形。
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly id = 'fake' as const;
  private readonly dataDir: string;
  private readonly limits: SandboxLimits;
  private readonly version: string;
  private replay: Record<string, FakeSandboxReplay>;
  private faults: FakeSandboxFaults;
  private readonly records = new Map<string, SandboxRecord>();
  private readonly commands: Array<{ command: string; readOnly: boolean; cwd: string }> = [];

  constructor(options: FakeSandboxProviderOptions) {
    this.dataDir = options.dataDir;
    this.limits = options.limits ?? SANDBOX_LIMITS;
    this.version = options.version ?? 'fake-sandbox-1.0.0';
    this.replay = options.replay ?? {};
    this.faults = options.faults ?? {};
  }

  health(): SandboxHealth {
    return this.faults.unreachable ? { available: false, reason: 'sandbox.simulated_unavailable' } : { available: true };
  }

  describe(): SandboxDescription {
    return { id: this.id, version: this.version, isolation: 'simulated-git-worktree', network: 'none', limits: { ...this.limits } };
  }

  setFaults(faults: FakeSandboxFaults): void {
    this.faults = { ...faults };
  }

  setReplay(replay: Record<string, FakeSandboxReplay>): void {
    this.replay = { ...replay };
  }

  /** 本地检出根；仅用于路径守卫与测试，不进入模型输入或证据。 */
  workspacePath(sandboxId: string): string {
    return this.mustRecord(sandboxId).workspace;
  }

  sandboxHome(sandboxId: string): string {
    return this.mustRecord(sandboxId).home;
  }

  /** 断言“exec 未启动真实进程”用的调用记录。 */
  execLog(): ReadonlyArray<{ command: string; readOnly: boolean; cwd: string }> {
    return [...this.commands];
  }

  /** 测试清理：删除所有模拟工作区。 */
  releaseAll(): void {
    for (const record of this.records.values()) {
      try { rmSync(record.root, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
      record.state = 'released';
    }
  }

  async acquire(req: SandboxAcquireRequest): Promise<SandboxHandle> {
    this.assertAvailable();
    if (!req.taskId || !req.employeeId || !Number.isInteger(req.epoch) || req.epoch < 1) throw new Error('sandbox.invalid_acquire_request');
    const sandboxId = `sbx_${randomUUID()}`;
    const root = join(this.dataDir, 'sandboxes', sandboxId);
    const record: SandboxRecord = {
      sandboxId, remoteRef: `fake://sandboxes/${sandboxId}`, taskId: req.taskId, employeeId: req.employeeId,
      purpose: req.purpose, epoch: req.epoch, root, workspace: join(root, 'workspace'), home: join(root, 'home'),
      state: 'ready',
    };
    mkdirSync(record.workspace, { recursive: true, mode: 0o700 });
    mkdirSync(record.home, { recursive: true, mode: 0o700 });
    this.records.set(sandboxId, record);
    return { sandboxId, remoteRef: record.remoteRef };
  }

  async importBundle(sandboxId: string, bundlePath: string, digest: string, checkout: string): Promise<void> {
    const record = this.mustRecord(sandboxId);
    this.assertAvailable();
    if (this.faults.pullFailed) throw new Error('sandbox.pull_failed');
    initializeFromBundle({ path: bundlePath, digest, cwd: record.workspace, home: record.home, expectedHead: checkout });
  }

  async readFile(sandboxId: string, path: string, _opts?: { startLine?: number; endLine?: number }): Promise<SandboxReadResult> {
    this.assertAvailable();
    const full = this.sandboxPath(sandboxId, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) throw new Error('文件不存在');
    if (stat.isSymbolicLink()) throw new Error('禁止符号链接路径');
    if (!stat.isFile()) throw new Error('文件过大或非普通文件');
    if (stat.size > SANDBOX_READ_MAX_BYTES) return { text: '', truncated: true };
    return { text: readWorkspaceText(full), truncated: false };
  }

  async writeFile(sandboxId: string, path: string, content: string, options?: SandboxWriteOptions): Promise<void> {
    this.assertAvailable();
    const full = this.sandboxPath(sandboxId, path);
    if (options?.expectedSha256 !== undefined) {
      writeExistingWorkspaceFile(full, content, options.expectedSha256, () => {
        this.assertAvailable();
        this.sandboxPath(sandboxId, path);
      });
      return;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, { mode: 0o600 });
  }

  async list(sandboxId: string, path: string, recursive = false, forMap = false): Promise<SandboxEntry[]> {
    this.assertAvailable();
    const entries = this.entriesUnder(sandboxId, path || '.', recursive, forMap);
    return entries.slice(0, 1500);
  }

  async search(sandboxId: string, query: string, paths?: string[], options: SandboxSearchOptions = {}): Promise<SandboxSearchResults> {
    this.assertAvailable();
    const limit = (options.maxResults ?? 100) + 1;
    const roots = paths && paths.length > 0 ? paths : ['.'];
    const files = new Map<string, string>();
    let truncated = false;
    for (const root of roots) {
      const path = root || '.';
      const full = this.sandboxPath(sandboxId, path);
      const entries = lstatSync(full).isFile() ? [{ path, kind: 'file' }] : this.entriesUnder(sandboxId, path, true);
      truncated ||= entries.length >= 1500;
      for (const entry of entries) {
        if (entry.kind === 'file' && searchPathMatches(entry.path, options.glob)) {
          files.set(entry.path, this.sandboxPath(sandboxId, entry.path));
        }
      }
    }
    // Simulated provider only. A worker can be terminated even when a synchronous match backtracks.
    if (options.regex) return searchRegexInWorker(query, files, limit, options.ignoreCase ?? false, truncated);
    const matches: SandboxSearchResults = [];
    const needle = options.ignoreCase ? query.toLowerCase() : query;
    for (const [path, full] of files) {
      if (matches.length === limit) break;
      try {
        const lines = readWorkspaceText(full, 256 * 1024).split('\n');
        for (let index = 0; index < lines.length && matches.length < limit; index++) {
          const line = lines[index]!;
          if ((options.ignoreCase ? line.toLowerCase() : line).includes(needle)) {
            matches.push({ path, line: index + 1, text: line.slice(0, 500) });
          }
        }
      } catch { /* unreadable, protected, symlink and binary files never become source evidence */ }
    }
    if (truncated) matches.truncated = true;
    return matches;
  }

  /**
   * 回放脚本化输出，绝不启动真实进程。`readOnly` 只记录（沙箱内没有真实副作用）；
   * 调用方在计划公示前与评审 / 分析类工作项必须传 `true`。
   */
  async exec(sandboxId: string, req: SandboxExecRequest, onOutput: (chunk: SandboxExecChunk) => void): Promise<SandboxExecResult> {
    this.assertAvailable();
    const record = this.mustRecord(sandboxId);
    const command = commandText(req);
    this.assertSandboxCwd(sandboxId, req.cwd);
    this.commands.push({ command, readOnly: req.readOnly, cwd: req.cwd });
    onOutput({ stream: 'cmd', text: `${DEFAULT_COMMAND_PREFIX}${command}\n` });
    if (req.signal?.aborted) return { simulated: true, exitCode: null, status: 'cancelled', durationMs: 0 };
    const started = Date.now();
    if (this.faults.execTimeout || this.replay[command]?.timeout) {
      onOutput({ stream: 'stderr', text: '模拟：执行超时\n' });
      return { simulated: true, exitCode: null, status: 'timeout', durationMs: Math.max(0, req.timeoutMs) };
    }
    const replay = this.replay[command] ?? {};
    const defaults = record.purpose === 'verify' ? VERIFY_DEFAULT_STDOUT : DEFAULT_STDOUT;
    for (const line of replay.stdout ?? defaults) onOutput({ stream: 'stdout', text: `${line}\n` });
    for (const line of replay.stderr ?? []) onOutput({ stream: 'stderr', text: `${line}\n` });
    // 模拟执行不写入、不提交，避免模拟结果伪装成真实执行证据。
    return { simulated: true, exitCode: replay.exitCode ?? 0, status: 'exited', durationMs: replay.durationMs ?? Math.max(1, Date.now() - started) };
  }

  async exportCandidate(sandboxId: string, baseSha: string): Promise<SandboxCandidate> {
    this.assertAvailable();
    const record = this.mustRecord(sandboxId);
    const headSha = gitOk(record.workspace, ['rev-parse', 'HEAD'], record.home);
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(headSha)) throw new Error('sandbox.invalid_head');
    void baseSha;
    const exported = exportBundle(record.workspace, record.home, this.dataDir, headSha);
    return { bundlePath: exported.path, digest: exported.digest, headSha };
  }

  async release(sandboxId: string): Promise<{ confirmed: boolean }> {
    const record = this.records.get(sandboxId);
    const root = record?.root ?? this.recoveredRoot(sandboxId);
    if (!root) throw new Error('sandbox.not_found');
    if (this.faults.releaseUnconfirmed) {
      if (record) record.state = 'release_unconfirmed';
      return { confirmed: false };
    }
    rmSync(root, { recursive: true, force: true });
    if (record) record.state = 'released';
    return { confirmed: true };
  }

  private recoveredRoot(sandboxId: string): string | undefined {
    // Only release directories produced by acquire(), also when this process did not create them.
    if (!/^sbx_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sandboxId)) return;
    const parent = join(this.dataDir, 'sandboxes');
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    return join(parent, sandboxId);
  }

  async reconcile(remoteRef: string): Promise<SandboxReconcileState> {
    const record = [...this.records.values()].find((item) => item.remoteRef === remoteRef);
    if (!record) {
      const prefix = 'fake://sandboxes/';
      const root = remoteRef.startsWith(prefix) ? this.recoveredRoot(remoteRef.slice(prefix.length)) : undefined;
      return root ? (lstatSync(root, { throwIfNoEntry: false }) ? 'alive' : 'gone') : 'unknown';
    }
    if (record.state === 'released') return 'gone';
    if (record.state === 'failed') return 'unknown';
    return 'alive';
  }

  private assertAvailable(): void {
    if (!this.health().available) throw new Error('sandbox.unavailable');
  }

  private mustRecord(sandboxId: string): SandboxRecord {
    const record = this.records.get(sandboxId);
    if (!record) throw new Error('sandbox.not_found');
    return record;
  }

  private assertSandboxCwd(sandboxId: string, cwd: string): void {
    assertRelativeRepositoryPath(cwd);
    const record = this.mustRecord(sandboxId);
    const full = cwd === '.' ? record.workspace : join(record.workspace, cwd);
    const rel = relative(record.workspace, full);
    if (isAbsolute(rel) || rel.split('/').includes('..')) throw new Error('路径越界');
  }

  /** 沙箱内路径守卫：与 `runtime-files.ts` 共用同一组保护路径与越界规则。 */
  private sandboxPath(sandboxId: string, path: string): string {
    const record = this.mustRecord(sandboxId);
    const rel = assertRelativeRepositoryPath(path);
    assertProtectedRepositoryPath(rel, []);
    let full = record.workspace;
    for (const part of rel ? rel.split('/') : []) {
      full = join(full, part);
      if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('禁止符号链接路径');
    }
    const inside = relative(record.workspace, full);
    if (isAbsolute(inside) || inside.split(/[\\/]/u).includes('..')) throw new Error('路径越界');
    return full;
  }

  private entriesUnder(sandboxId: string, path: string, recursive: boolean, forMap = false): SandboxEntry[] {
    const rows: SandboxEntry[] = [];
    const visit = (current: string): void => {
      const full = this.sandboxPath(sandboxId, current);
      const base = current === '.' ? '' : `${current}/`;
      for (const item of readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (rows.length >= 1500) return;
        const rel = `${base}${item.name}`;
        if (item.isSymbolicLink()) continue;
        try { this.sandboxPath(sandboxId, rel); } catch { continue; }
        if (!item.isFile() && !item.isDirectory()) continue;
        rows.push({ path: rel, kind: item.isDirectory() ? 'directory' : 'file' });
        if (recursive && item.isDirectory() && item.name !== 'node_modules' && (!forMap || !MAP_EXCLUDED_DIRECTORIES.has(item.name))) visit(rel);
      }
    };
    visit(path);
    return rows;
  }
}

function searchRegexInWorker(query: string, files: Map<string, string>, limit: number, ignoreCase: boolean, truncated: boolean): Promise<SandboxSearchResults> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fake-sandbox-search.mjs', import.meta.url), { workerData: { query, files: [...files], limit, ignoreCase } });
    const finish = () => { clearTimeout(timeout); void worker.terminate(); };
    const timeout = setTimeout(() => {
      finish();
      const matches: SandboxSearchResults = [];
      matches.truncated = true;
      resolve(matches);
    }, 2000);
    worker.once('message', (result: { matches?: SandboxSearchResults; truncated?: boolean }) => {
      finish();
      if (!result.matches) { reject(new Error('搜索正则无效')); return; }
      if (truncated || result.truncated) result.matches.truncated = true;
      resolve(result.matches);
    });
    worker.once('error', () => { finish(); reject(new Error('模拟沙箱检索失败')); });
  });
}

function commandText(req: SandboxExecRequest): string {
  if (req.shell !== undefined && req.shell !== '') return req.shell;
  if (req.argv?.length) return req.argv.join(' ');
  throw new Error('sandbox.missing_command');
}
