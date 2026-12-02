import { RepositoryPath } from './evidence';
import { canonicalJson, sha256 } from './hash';
import { GateRuleId, type GateAction, type GatePolicy } from './gate-policy';
export * from './gate-policy';

export function gateActionDigest(action: GateAction): string {
  const normalized = action.kind === 'write_paths' || action.kind === 'delete_paths'
    ? { ...action, paths: [...action.paths].sort() }
    : action.kind === 'dependency'
      ? { ...action, changes: [...action.changes].sort((a, b) => a.name.localeCompare(b.name) || canonicalJson(a).localeCompare(canonicalJson(b))) }
      : action;
  return sha256(canonicalJson(normalized));
}
function normalizeEntry(entry: string): string | null {
  const trimmed = entry.endsWith('/**') ? entry.slice(0, -3) : entry.replace(/\/+$/, '');
  return RepositoryPath.safeParse(trimmed).success ? trimmed : null;
}
export function pathWithin(path: string, entries: readonly string[]): boolean {
  if (!RepositoryPath.safeParse(path).success) return false;
  return entries.some((entry) => {
    const normalized = normalizeEntry(entry);
    return normalized !== null && (path === normalized || path.startsWith(`${normalized}/`));
  });
}

const manifests = new Set(['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'go.mod', 'go.sum', 'Pipfile', 'Pipfile.lock', 'pyproject.toml', 'poetry.lock', 'Cargo.toml', 'Cargo.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock']);
export function classifyWrite(paths: string[], opts: { allowedPaths: string[]; migrationDirs?: string[]; extraCiPaths?: string[]; extraDependencyManifests?: string[]; isInScope?: (path: string) => boolean }): GateRuleId[] {
  const found = new Set<GateRuleId>();
  for (const path of paths) {
    if (!RepositoryPath.safeParse(path).success) { found.add('out_of_scope'); continue; }
    const basename = path.split('/').at(-1) ?? '';
    if (manifests.has(basename) || /^requirements.*\.txt$/.test(basename) || pathWithin(path, opts.extraDependencyManifests ?? []) || (opts.extraDependencyManifests ?? []).includes(basename)) found.add('dependency_change');
    if (basename === '.gitlab-ci.yml' || /^Dockerfile/.test(basename) || /^docker-compose.*\.ya?ml$/.test(basename) || basename === 'Jenkinsfile' ||
      pathWithin(path, ['.github', '.gitlab', 'deploy', ...(opts.extraCiPaths ?? [])])) found.add('ci_config');
    if (pathWithin(path, opts.migrationDirs ?? [])) found.add('db_migration');
    if (!(opts.isInScope ? opts.isInScope(path) : pathWithin(path, opts.allowedPaths))) found.add('out_of_scope');
  }
  return GateRuleId.options.filter((id) => found.has(id));
}
/**
 * 文本行模型：统一换行符后按 \n 切分，结尾换行不产生额外空行，空串为 0 行。
 * 该模型只用于删除量度量，不写回文件。
 */
function textLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/**
 * 基线文本中、在新文本里不再出现的行数（多重集合差）。O(n)，确定性，偏保守：
 * 只看行内容与出现次数，不依赖 diff 算法；换行符统一为 LF，结尾换行差异不计删除。
 */
export function removedLineCount(baseText: string, nextText: string): number {
  const base = textLines(baseText);
  if (!base.length) return 0;
  const available = new Map<string, number>();
  for (const line of textLines(nextText)) available.set(line, (available.get(line) ?? 0) + 1);
  let removed = 0;
  for (const line of base) {
    const count = available.get(line) ?? 0;
    if (count > 0) available.set(line, count - 1);
    else removed += 1;
  }
  return removed;
}

/** 相对基线的删除度量。两个检测点（写入时、验证前）共用同一函数。 */
export interface DeletionStats {
  /** 有行删除或被整体删除的路径，排序去重。 */
  files: string[];
  deletedFiles: number;
  deletedLines: number;
}

/**
 * 一个被改动的路径。baseText 为 null 表示基线不存在；nextText 为 null 表示被删除。
 * 二进制/超大文件由运行时 git 读取层标记 baseBinary/nextBinary（设计 §2.1 检测点 1）：
 * 二进制内容不参与行数计算，只有基线存在且新内容为空/被删除时才计为删除文件。
 */
export interface DeletionEntry {
  path: string;
  baseText: string | null;
  nextText: string | null;
  baseBinary?: boolean;
  nextBinary?: boolean;
}

/** 相对基线的删除度量（文本 + 二进制标记）。两个检测点（写入时、验证前）共用同一函数。 */
export function deletionStats(entries: DeletionEntry[]): DeletionStats {
  const files = new Set<string>();
  let deletedFiles = 0;
  let deletedLines = 0;
  for (const entry of entries) {
    const baseBinary = entry.baseBinary === true;
    const nextBinary = entry.nextBinary === true;
    const deleted = entry.baseText !== null && (entry.nextText === null || (!nextBinary && entry.nextText.trim() === ''));
    let removed = 0;
    if (entry.baseText !== null && !baseBinary) {
      if (entry.nextText === null || nextBinary) removed = textLines(entry.baseText).length;
      else removed = removedLineCount(entry.baseText, entry.nextText);
    }
    if (deleted) deletedFiles += 1;
    if (removed > 0 || deleted) files.add(entry.path);
    deletedLines += removed;
  }
  return { files: [...files].sort(), deletedFiles, deletedLines };
}

/** 已批准的 delete_paths 是否覆盖当前删除：路径是子集且行数不超过批准值。 */
export function deletionCovered(approved: { paths: string[]; deletedLines: number }, current: { paths: string[]; deletedLines: number }): boolean {
  const approvedPaths = new Set(approved.paths);
  return current.paths.every((path) => approvedPaths.has(path)) && current.deletedLines <= approved.deletedLines;
}

/**
 * 命中删除闸门的规则。语义保持“严格大于阈值才命中”；另外，若删除路径命中快照
 * protectedPaths，则无论数量多少都命中（受保护路径本来写不进去，此条用于防回归）。
 */
export function classifyDeletion(
  count: { files: number; lines: number },
  policy: GatePolicy,
  options?: { paths?: readonly string[]; protectedPaths?: readonly string[] },
): GateRuleId[] {
  const params = policy.rules.find((rule) => rule.id === 'mass_delete')?.params;
  const protectedPaths = options?.protectedPaths ?? [];
  if (protectedPaths.length && (options?.paths ?? []).some((path) => pathWithin(path, protectedPaths))) return ['mass_delete'];
  const files = params?.maxFiles;
  const lines = params?.maxLines;
  if (typeof files !== 'number' || !Number.isFinite(files) || typeof lines !== 'number' || !Number.isFinite(lines)) return ['mass_delete'];
  return count.files > files || count.lines > lines ? ['mass_delete'] : [];
}

/** deletionStats 结果 + 策略 + 受保护路径 → 闸门规则，供两个检测点统一调用。 */
export function deletionGateRules(stats: DeletionStats, policy: GatePolicy, protectedPaths: readonly string[] = []): GateRuleId[] {
  return classifyDeletion({ files: stats.deletedFiles, lines: stats.deletedLines }, policy, { paths: stats.files, protectedPaths });
}
const mutations: Record<string, readonly string[]> = {
  npm: ['install', 'i', 'add', 'uninstall', 'remove', 'rm', 'update', 'up', 'upgrade'],
  pnpm: ['add', 'remove', 'rm', 'update', 'up'], yarn: ['add', 'remove', 'upgrade', 'up'],
  pip: ['install', 'uninstall'], pip3: ['install', 'uninstall'], poetry: ['add', 'remove', 'update'],
  go: ['get'], cargo: ['add', 'remove', 'update'], bundle: ['add', 'update'],
  composer: ['require', 'remove', 'update'], gem: ['install'], brew: ['install'],
};
export function classifyCommand(argv: string[]): GateRuleId[] {
  let executable = (argv[0] ?? '').split('/').at(-1) ?? '';
  let args = argv.slice(1);
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(executable) && args[0] === '-m' && args[1] === 'pip') {
    executable = 'pip'; args = args.slice(2);
  }
  const subcommand = args[0];
  const changed = subcommand !== undefined && (
    (mutations[executable]?.includes(subcommand) ?? false) ||
    (executable === 'go' && subcommand === 'mod' && args[1] === 'tidy') ||
    (executable === 'pnpm' && ['install', 'i'].includes(subcommand) && args.slice(1).some((arg) => !arg.startsWith('-')))
  );
  return changed ? ['dependency_change'] : [];
}
