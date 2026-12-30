import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { classifyWrite, deletionGateRules, deletionStats, RUNTIME_FILE_READ_MAX_BYTES, RUNTIME_FILE_WRITE_MAX_BYTES,
  type GatePolicy, type RuntimeEditFileResult, type RuntimeFileEdit, type RuntimeSearchOptions } from '@starmeta-ai/contracts/rd';
import { matchGlob } from './verify';
import { studioFile } from './desktop/recipes';
import { deletionEntriesForWrite } from './deletion';
import type { AttemptContext } from './runtime';
import type { SandboxProvider } from './providers/sandbox';
import { portableSearchRegex } from './portable-search-regex';

const BUILTIN_PROTECTED = ['.git', '.git/**', '.local', '.local/**', '.env', '.env.local', '.env.production', '.env.development', '.env.test', '.env.*.local'];
const SECRET_PATHS = ['.git', '.local', '.ssh', '.aws', '.npmrc', 'id_rsa', 'id_ed25519'];
const ENV_TEMPLATES = ['.env.example', '.env.sample', '.env.template'];
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'target', 'vendor']);
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const contentHash = (text: string | Buffer): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/**
 * 路径守卫所需的上下文：`AttemptContext` 的结构子集。本机与沙箱两个后端共用同一组
 * 规则（`assertRelativeRepositoryPath` / `assertProtectedRepositoryPath` /
 * `assertRepositoryWriteScope`），沙箱内同样执行保护路径、越界与写权限检查。
 */
export interface PathGuardContext {
  cwd: string | null;
  home?: string | null;
  epoch: number;
  nodeType: string;
  signal?: AbortSignal;
  fence: (epoch: number) => void;
  gate?: AttemptContext['gate'];
  gatePolicy?: GatePolicy;
  snapshot: AttemptContext['snapshot'];
}

/** 纯路径规则：拒绝绝对路径、反斜杠、NUL、空段与 `..`；返回仓库内相对路径。 */
export function assertRelativeRepositoryPath(input: string): string {
  if (!input || input.includes('\0') || input.includes('\\') || input.startsWith('/') || /^[A-Za-z]:/.test(input)) throw new Error('路径越界');
  const parts = input.split('/');
  if (parts.some((part) => part === '..' || part === '' || (part === '.' && input !== '.'))) throw new Error('路径越界');
  return input === '.' ? '' : input;
}

/** 内置保护路径 + 工作项冻结的 `protectedPaths`。 */
export function assertProtectedRepositoryPath(rel: string, protectedPaths: string[]): void {
  if (rel.split('/').some((part) => SECRET_PATHS.includes(part) || (part.startsWith('.env') && !ENV_TEMPLATES.includes(part)))) throw new Error('保护路径不可访问');
  if ([...BUILTIN_PROTECTED, ...protectedPaths].some((pattern) => matchGlob(rel, pattern) || rel === pattern.replace(/\/\*\*$/, ''))) throw new Error('保护路径不可访问');
}

/** 写入时授权：阶段、只读、autonomy 授权快照与已确认允许路径。 */
export function assertRepositoryWriteScope(ctx: PathGuardContext, rel: string): void {
  if (ctx.snapshot.desktopPilot && !studioFile(rel)) throw new Error('桌面试点仅可修改 Studio 界面和回归测试');
  if (ctx.snapshot.positionWritablePaths && !ctx.snapshot.positionWritablePaths.some(pattern => matchGlob(rel, pattern))) throw new Error('岗位不允许写入该路径');
  if (ctx.snapshot.taskKind === 'review' || ctx.nodeType !== 'execute' || !ctx.snapshot.planConfirmed) throw new Error('当前阶段没有写权限');
  if (ctx.snapshot.autonomyPolicy === 'v2_publish' &&
    (!ctx.gate || !ctx.snapshot.authorization || ctx.snapshot.authorization.epoch !== ctx.epoch || !ctx.snapshot.authorization.capabilities.includes('edit_code'))) throw new Error('授权快照不允许写入');
  if (!ctx.gate && rel && !ctx.snapshot.allowedPaths.some((pattern) => matchGlob(rel, pattern))) throw new Error('路径不在已确认范围');
}

export function checkedRepositoryPath(ctx: PathGuardContext, input: string, write = false): string {
  ctx.fence(ctx.epoch);
  ctx.signal?.throwIfAborted();
  if (!ctx.cwd) throw new Error('路径越界');
  const rel = assertRelativeRepositoryPath(input);
  assertProtectedRepositoryPath(rel, ctx.snapshot.protectedPaths ?? []);
  if (write) assertRepositoryWriteScope(ctx, rel);
  const root = realpathSync(ctx.cwd);
  let current = root;
  for (const part of input.split('/')) {
    if (part === '.') continue;
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error('禁止符号链接路径');
    } catch (error) {
      if (!(write && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
    }
  }
  if (relative(root, current).split('/').includes('..')) throw new Error('路径越界');
  return current;
}

/**
 * 沙箱后端的路径守卫：与本机后端共用同一组纯路径规则与写权限规则，但不在本机解析
 * 真实路径——符号链接与沙箱根目录由提供方在沙箱内部强制（`FakeSandboxProvider` 同样
 * 拒绝符号链接与保护路径）。返回沙箱内相对路径。
 */
export function checkedSandboxPath(ctx: PathGuardContext, input: string, write = false): string {
  ctx.fence(ctx.epoch);
  ctx.signal?.throwIfAborted();
  const rel = assertRelativeRepositoryPath(input);
  assertProtectedRepositoryPath(rel, ctx.snapshot.protectedPaths ?? []);
  if (write) assertRepositoryWriteScope(ctx, rel);
  return rel;
}

/**
 * All write-time gates: path/authorization checks plus the `write_paths` rules (both from
 * `checkedRepositoryPath(..., true)`) and the cumulative session mass-deletion detector
 * (design §2.1 detection point 1). Callers that only probe a path must use
 * `checkedRepositoryPath(..., true)` directly: without pending content there is nothing to delete.
 * `writeRepositoryFile` runs this once before creating directories or truncating a file.
 */
export function assertWriteGates(ctx: PathGuardContext, rel: string, nextContent: string): string {
  const full = checkedRepositoryPath(ctx, rel, true);
  assertWritePathRules(ctx, rel);
  assertDeletionGate(ctx, rel, nextContent);
  return full;
}

/** 写入时的 `write_paths` 规则；本机与沙箱后端共用。 */
export function assertWritePathRules(ctx: PathGuardContext, rel: string): void {
  if (!rel || !ctx.gate) return;
  const ruleIds = classifyWrite([rel], { allowedPaths: ctx.snapshot.allowedPaths,
    isInScope: (path) => ctx.snapshot.allowedPaths.some((pattern) => matchGlob(path, pattern)), migrationDirs: ctx.snapshot.migrationDirs });
  ctx.gate({ action: { kind: 'write_paths', paths: [rel] }, ruleIds });
}

/**
 * Write-time mass deletion: cumulative deletions in the workspace relative to the pinned baseline,
 * with the path about to be written replaced by its pending content. `deletionGateRules` shares
 * the metric with the authoritative verify-phase detector (control plane, `deletionEntriesFromCommit`).
 * When the sandbox has no local checkout (`cwd` absent) the authoritative detector is the
 * candidate-import check (detection point 2), so this write-time probe is skipped.
 */
export function assertDeletionGate(ctx: PathGuardContext, rel: string, nextContent: string): void {
  if (ctx.snapshot.autonomyPolicy !== 'v2_publish' || !ctx.gate) return;
  const cwd = ctx.cwd;
  if (!cwd || !ctx.snapshot.baseSha) return;
  const stats = deletionStats(deletionEntriesForWrite({
    cwd, home: ctx.home ?? cwd, baseSha: ctx.snapshot.baseSha, path: rel, nextContent,
  }));
  if (!stats.files.length) return;
  // No frozen policy in the context means the caller forgot to pass one: fail closed and ask a
  // human for any cumulative deletion instead of skipping detection.
  const ruleIds = ctx.gatePolicy
    ? deletionGateRules(stats, ctx.gatePolicy, ctx.snapshot.protectedPaths ?? [])
    : ['mass_delete' as const];
  if (!ruleIds.length) return;
  ctx.gate({ action: { kind: 'delete_paths', paths: stats.files, deletedLines: stats.deletedLines }, ruleIds });
}

export function decodeWorkspaceText(bytes: Uint8Array): string {
  let text: string;
  try { text = TEXT_DECODER.decode(bytes); } catch { throw new Error('不读取二进制文件'); }
  if (text.includes('\0')) throw new Error('不读取二进制文件');
  return text;
}

export function readWorkspaceText(full: string, maxBytes = RUNTIME_FILE_READ_MAX_BYTES): string {
  let fd: number;
  try { fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('文件不存在', { cause: error });
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('文件过大或非普通文件');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = readSync(fd, bytes, used, bytes.length - used, null);
      if (!read) break;
      used += read;
    }
    if (used > stat.size) throw new Error('读取时文件已变化');
    return decodeWorkspaceText(bytes.subarray(0, used));
  } finally { closeSync(fd); }
}

function presentWorkspaceText(ctx: AttemptContext, path: string, text: string, startLine: number, endLine?: number): WorkspaceReadResult {
  const lines = text.split('\n');
  // Git counts newline-terminated records. A final separator has no line of its own.
  if (lines.at(-1) === '') lines.pop();
  const start = Math.max(1, Math.trunc(startLine));
  const focused = ctx.snapshot.intakeRepair || ctx.snapshot.desktopPilot;
  const defaultLines = focused ? 60 : 200;
  const maxLines = focused ? 120 : 500;
  const end = Math.min(lines.length, endLine === undefined ? start + defaultLines - 1 : Math.max(start, Math.trunc(endLine)), start + maxLines - 1);
  ctx.fence(ctx.epoch);
  const numbered = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n');
  return { path, baseSha: ctx.snapshot.baseSha, sha256: contentHash(text), startLine: start, endLine: end, totalLines: lines.length,
    truncated: end < lines.length || numbered.length > 48_000, text: numbered.slice(0, 48_000) };
}

export function readRepositoryFile(ctx: AttemptContext, path: string, startLine = 1, endLine?: number) {
  return presentWorkspaceText(ctx, path, readWorkspaceText(checkedRepositoryPath(ctx, path)), startLine, endLine);
}

export function listRepository(ctx: AttemptContext, path = '.', recursive = false, bounded = false) {
  const rows: Array<{ path: string; kind: 'file' | 'directory' }> = [];
  function visit(current: string) {
    const full = checkedRepositoryPath(ctx, current);
    for (const item of readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (rows.length >= 1500) return;
      const rel = current === '.' ? item.name : `${current}/${item.name}`;
      if (item.isSymbolicLink()) continue;
      try { checkedRepositoryPath(ctx, rel); } catch { continue; }
      if (!item.isFile() && !item.isDirectory()) continue;
      rows.push({ path: rel, kind: item.isDirectory() ? 'directory' : 'file' });
      if (recursive && item.isDirectory() && item.name !== 'node_modules' && (!bounded || !SKIPPED_DIRECTORIES.has(item.name))) visit(rel);
    }
  }
  visit(path);
  return { entries: rows, truncated: rows.length >= 1500 };
}

export function searchPathMatches(path: string, glob: string | undefined): boolean {
  return glob === undefined || posix.matchesGlob(path, glob);
}

export function searchRepository(ctx: AttemptContext, query: string, path = '.', options: RuntimeSearchOptions = {}) {
  if (!query || query.length > 300) throw new Error('搜索串长度应为1到300');
  if (options.regex) throw new Error('正则搜索只在云端沙箱可用');
  const limit = options.maxResults ?? 100;
  const needle = options.ignoreCase ? query.toLowerCase() : query;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const full = checkedRepositoryPath(ctx, path);
  const listed = lstatSync(full).isFile()
    ? { entries: [{ path, kind: 'file' }], truncated: false }
    : listRepository(ctx, path, true);
  for (const entry of listed.entries) {
    if (matches.length > limit) break;
    if (entry.kind !== 'file' || !searchPathMatches(entry.path, options.glob)) continue;
    try {
      const text = readWorkspaceText(checkedRepositoryPath(ctx, entry.path), 256 * 1024);
      const lines = text.split('\n');
      for (let index = 0; index < lines.length && matches.length <= limit; index++) {
        const line = lines[index]!;
        if ((options.ignoreCase ? line.toLowerCase() : line).includes(needle)) {
          matches.push({ path: entry.path, line: index + 1, text: line.slice(0, 500) });
        }
      }
    } catch { /* unreadable, protected, symlink and binary files never become source evidence */ }
  }
  return { query, matches: matches.slice(0, limit), truncated: listed.truncated || matches.length > limit };
}

/** Check and replace in one synchronous platform-owned operation. */
export function writeExistingWorkspaceFile(full: string, content: string, expectedSha256: string, fence: () => void): void {
  const verify = () => {
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile() || contentHash(readWorkspaceText(full)) !== expectedSha256) throw new Error('edit_stale');
    return stat;
  };
  const mode = verify().mode & 0o777;
  const staging = join(dirname(full), `.starmate-edit-${randomUUID()}`);
  const fd = openSync(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    try {
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      writeFileSync(fd, content);
    } finally { closeSync(fd); }
    fence();
    verify();
    renameSync(staging, full);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function writeRepositoryFile(ctx: AttemptContext, path: string, content: string, expectedSha256?: string) {
  if (Buffer.byteLength(content) > RUNTIME_FILE_WRITE_MAX_BYTES) throw new Error('单次写入超出限制');
  // Every write gate, including cumulative mass deletion, runs before mkdir/truncate.
  const full = assertWriteGates(ctx, path, content);
  if (expectedSha256 !== undefined) {
    writeExistingWorkspaceFile(full, content, expectedSha256, () => { checkedRepositoryPath(ctx, path, true); });
    return { path, sha256: contentHash(content) };
  }
  mkdirSync(dirname(full), { recursive: true });
  checkedRepositoryPath(ctx, path, true);
  ctx.fence(ctx.epoch); ctx.signal?.throwIfAborted();
  // O_NOFOLLOW closes the final-component link race; no untrusted shell runs concurrently.
  const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, content); } finally { closeSync(fd); }
  return { path, sha256: contentHash(content) };
}

export function applyEdits(content: string, edits: RuntimeFileEdit[]): { next: string; replacements: number; firstChangedLine: number } {
  let next = content;
  let replacements = 0;
  for (const { oldText, newText, replaceAll } of edits) {
    const first = oldText.length ? next.indexOf(oldText) : -1;
    if (first < 0) throw new Error('edit_no_match');
    let count = 1;
    for (let at = next.indexOf(oldText, first + (replaceAll ? oldText.length : 1)); at >= 0;
      at = next.indexOf(oldText, at + (replaceAll ? oldText.length : 1))) count++;
    if (!replaceAll && count > 1) throw new Error(`edit_ambiguous: ${count} matches`);
    const bytes = Buffer.byteLength(next) + count * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
    if (bytes > RUNTIME_FILE_READ_MAX_BYTES) throw new Error('单次写入超出限制');
    next = replaceAll ? next.replaceAll(oldText, () => newText) : next.slice(0, first) + newText + next.slice(first + oldText.length);
    replacements += count;
  }
  if (next === content) throw new Error('edit_no_change');
  if (Buffer.byteLength(next) > RUNTIME_FILE_WRITE_MAX_BYTES) throw new Error('单次写入超出限制');
  let at = 0;
  while (at < next.length && at < content.length && next[at] === content[at]) at++;
  const firstChangedLine = content.slice(0, at).split('\n').length;
  return { next, replacements, firstChangedLine };
}

export interface WorkspaceReadResult {
  path: string;
  baseSha: string | undefined;
  sha256: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  text: string;
}

export interface WorkspaceListResult {
  entries: Array<{ path: string; kind: 'file' | 'directory' }>;
  truncated: boolean;
}

export interface WorkspaceSearchResult {
  query: string;
  matches: Array<{ path: string; line: number; text: string }>;
  truncated: boolean;
}

export interface WorkspaceWriteResult {
  path: string;
  sha256: string;
}

/**
 * 工具网关的文件后端：v3 会话指向沙箱，其余会话保持本机工作区。方法统一为异步，
 * 这样本机与沙箱两个实现可以在 `runtime-proxy.ts` / `runtime.ts` 里同形调用。
 */
export interface WorkspaceBackend {
  readFile(path: string, startLine?: number, endLine?: number): Promise<WorkspaceReadResult>;
  readText(path: string): Promise<string>;
  list(path?: string, recursive?: boolean, forMap?: boolean): Promise<WorkspaceListResult>;
  search(query: string, path?: string, options?: RuntimeSearchOptions): Promise<WorkspaceSearchResult>;
  writeFile(path: string, content: string): Promise<WorkspaceWriteResult>;
  editFile(path: string, edits: RuntimeFileEdit[], expectedSha256?: string): Promise<RuntimeEditFileResult>;
}

function prepareEdit(text: string, edits: RuntimeFileEdit[], expectedSha256?: string) {
  const sha256 = contentHash(text);
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) throw new Error('edit_stale');
  return { ...applyEdits(text, edits), sha256 };
}

export function localWorkspaceBackend(ctx: AttemptContext): WorkspaceBackend {
  return {
    readFile: async (path, startLine, endLine) => readRepositoryFile(ctx, path, startLine, endLine),
    readText: async (path) => readWorkspaceText(checkedRepositoryPath(ctx, path)),
    list: async (path = '.', recursive = false, forMap = false) => listRepository(ctx, path, recursive, forMap),
    search: async (query, path = '.', options) => searchRepository(ctx, query, path, options),
    writeFile: async (path, content) => writeRepositoryFile(ctx, path, content),
    async editFile(path, edits, expectedSha256) {
      const text = readWorkspaceText(checkedRepositoryPath(ctx, path, true));
      const { next, sha256, replacements, firstChangedLine } = prepareEdit(text, edits, expectedSha256);
      return { ...writeRepositoryFile(ctx, path, next, sha256), replacements, firstChangedLine };
    },
  };
}

/** 沙箱后端：路径守卫在本机执行，读写经提供方在沙箱内完成。 */
export function sandboxWorkspaceBackend(ctx: AttemptContext, provider: SandboxProvider, sandboxId: string): WorkspaceBackend {
  const pendingWrites = new Map<string, Promise<WorkspaceWriteResult>>();
  const readText = async (path: string): Promise<string> => {
    const rel = checkedSandboxPath(ctx, path);
    const raw = await provider.readFile(sandboxId, rel);
    if (raw.truncated || Buffer.byteLength(raw.text) > RUNTIME_FILE_READ_MAX_BYTES) throw new Error('文件过大或非普通文件');
    if (raw.text.includes('\0')) throw new Error('不读取二进制文件');
    ctx.fence(ctx.epoch); ctx.signal?.throwIfAborted();
    return raw.text;
  };
  const write = async (path: string, content: string, expectedSha256?: string): Promise<WorkspaceWriteResult> => {
    if (Buffer.byteLength(content) > RUNTIME_FILE_WRITE_MAX_BYTES) throw new Error('单次写入超出限制');
    const rel = checkedSandboxPath(ctx, path, true);
    const previous = pendingWrites.get(rel)?.catch(() => undefined) ?? Promise.resolve();
    const current = previous.then(async () => {
      checkedSandboxPath(ctx, rel, true);
      assertWritePathRules(ctx, rel);
      assertDeletionGate(ctx, rel, content);
      ctx.fence(ctx.epoch); ctx.signal?.throwIfAborted();
      await provider.writeFile(sandboxId, rel, content, expectedSha256 === undefined ? undefined : { expectedSha256 });
      return { path: rel, sha256: contentHash(content) };
    });
    pendingWrites.set(rel, current);
    try { return await current; }
    finally { if (pendingWrites.get(rel) === current) pendingWrites.delete(rel); }
  };
  return {
    async readFile(path, startLine = 1, endLine) {
      return presentWorkspaceText(ctx, path, await readText(path), startLine, endLine);
    },
    readText,
    async list(path = '.', recursive = false, forMap = false) {
      const rel = checkedSandboxPath(ctx, path);
      const entries = await provider.list(sandboxId, rel || '.', recursive, forMap);
      const rows: Array<{ path: string; kind: 'file' | 'directory' }> = [];
      for (const entry of entries) {
        if (rows.length >= 1500) break;
        try { checkedSandboxPath(ctx, entry.path); } catch { continue; }
        rows.push({ path: entry.path, kind: entry.kind });
      }
      return { entries: rows, truncated: rows.length >= 1500 || entries.length > rows.length };
    },
    async search(query, path = '.', options = {}) {
      if (!query || query.length > 300) throw new Error('搜索串长度应为1到300');
      const rel = checkedSandboxPath(ctx, path);
      const limit = options.maxResults ?? 100;
      const pattern = options.regex ? portableSearchRegex(query, options.ignoreCase) : query;
      const matches = await provider.search(sandboxId, pattern, [rel || '.'], options.regex ? { ...options, ignoreCase: false } : options);
      ctx.fence(ctx.epoch); ctx.signal?.throwIfAborted();
      const filtered = matches.filter((match) => {
        try { checkedSandboxPath(ctx, match.path); return searchPathMatches(match.path, options.glob); } catch { return false; }
      });
      return { query, matches: filtered.slice(0, limit), truncated: Boolean(matches.truncated) || matches.length > limit };
    },
    writeFile: write,
    async editFile(path, edits, expectedSha256) {
      const rel = checkedSandboxPath(ctx, path, true);
      const { next, sha256, replacements, firstChangedLine } = prepareEdit(await readText(rel), edits, expectedSha256);
      return { ...await write(rel, next, sha256), replacements, firstChangedLine };
    },
  };
}
