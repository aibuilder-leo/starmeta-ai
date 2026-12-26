import { mkdtempSync, rmSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { matchGlob, optionalAcceptanceFailures } from '@starmeta-ai/contracts/rd';
import type { AcceptanceCheck, CodingArtifacts, ProjectCommand } from '@starmeta-ai/contracts/rd';
import { executeProjectCommand, type TestRecord } from './commands';
import { changedRepositoryPaths, git, gitOk } from './git';
import { restoreDependencyCache, saveDependencyCache, type DependencyCacheResult } from './dependency-cache';
import { captureCodingArtifacts } from './coding-artifacts';
import { sanitizeEvidenceText, unavailableEvidenceText } from './evidence-text';
export type { TestRecord } from './commands';

export interface VerifyResult {
  commitSha: string; baseSha: string; rangeCheck: 'pass' | 'fail'; changedPaths: string[];
  tests: TestRecord[];
  checks: Array<{ text: string; result: 'pass' | 'fail' | 'unverified'; basis: string }>;
  replayCmd: string; passed: boolean;
  codingArtifacts: CodingArtifacts;
  dependencyCache?: { restore: DependencyCacheResult; save?: DependencyCacheResult };
}
export { matchGlob } from '@starmeta-ai/contracts/rd';

/** Seatbelt caps compiled policies at 65535 bytes. For large checkouts, lock
 * whole tracked subtrees instead of relaxing any source-file protection. */
function sourceProtection(checkout: string, trackedFiles: string[]) {
  const locked = new Set<string>([checkout]);
  for (const file of trackedFiles) {
    let directory = dirname(file);
    while (directory !== checkout) { locked.add(directory); directory = dirname(directory); }
  }
  const withinBudget = (paths: string[]) => paths.reduce((size, path) => size + Buffer.byteLength(path) + 32, 0) <= 48 * 1024;
  const lockedDirectories = [...locked];
  if (process.platform !== 'darwin' || withinBudget([...trackedFiles, ...lockedDirectories])) {
    return { deniedWriteRoots: trackedFiles, lockedDirectories };
  }
  const roots = [...new Set(trackedFiles.map(file => join(checkout, relative(checkout, file).split(sep)[0]!)))];
  // A flat repository may still exceed the limit. Only the isolated HOME remains writable.
  return withinBudget(roots) ? { deniedWriteRoots: roots, lockedDirectories: [checkout] } : { writeRoots: [] };
}

/** Independent clean checkout of the exact submitted SHA; one preparation for all checks. */
export async function verifyCandidate(input: {
  repoPath: string; worktree: string; home: string; baseSha: string;
  claimedSha?: string; allowedPaths: string[]; positionWritablePaths?: string[]; protectedPaths?: string[]; acceptance: string[];
  acceptanceChecks?: AcceptanceCheck[]; testCommands: string[]; commands?: ProjectCommand[]; signal?: AbortSignal;
  cacheRoot?: string; environmentVersion?: string;
}): Promise<VerifyResult> {
  const commitSha = input.claimedSha ?? gitOk(input.worktree, ['rev-parse', 'HEAD'], input.home);
  const canonical = gitOk(input.worktree, ['rev-parse', '--verify', '--end-of-options', `${commitSha}^{commit}`], input.home);
  if (canonical !== commitSha) throw new Error('verify.invalid_candidate');
  const changedPaths = changedRepositoryPaths(input.worktree, input.home, input.baseSha, commitSha);
  const rangeCheck = changedPaths.length > 0 && changedPaths.every((path) =>
    (!input.positionWritablePaths || input.positionWritablePaths.some(pattern => matchGlob(path, pattern))) &&
    input.allowedPaths.some((pattern) => matchGlob(path, pattern)) &&
    !(input.protectedPaths ?? []).some((pattern) => matchGlob(path, pattern))) ? 'pass' : 'fail';
  const commands = input.commands ?? input.testCommands.map((command, i) => ({ id: `test-${i + 1}`, kind: 'test' as const, command, required: true, cwd: '.', timeoutMs: 30000, resultFormat: 'starmate' as const }));
  const dest = realpathSync(mkdtempSync(join(tmpdir(), 'starmate-verify-')));
  const checkout = join(dest, 'repo');
  const home = join(dest, 'home');
  mkdirSync(home);
  const tests: TestRecord[] = [];
  let dependencyCache: VerifyResult['dependencyCache'];
  let sourceIntegrity = true;
  try {
    gitOk(dest, ['clone', '--no-hardlinks', '--no-checkout', '--', input.worktree, checkout], home);
    gitOk(checkout, ['config', 'core.hooksPath', '/dev/null'], home);
    gitOk(checkout, ['checkout', '--detach', commitSha], home);
    const tracked = git(checkout, ['ls-files', '-z'], home);
    if (tracked.status !== 0) throw new Error('verify.tracked_files_unavailable');
    const protection = sourceProtection(checkout, tracked.stdout.split('\0').filter(Boolean).map(path => join(checkout, path)));
    const cacheInput = input.cacheRoot ? { repoPath: checkout, cacheRoot: input.cacheRoot, commands, environmentVersion: input.environmentVersion, signal: input.signal } : undefined;
    if (cacheInput) dependencyCache = { restore: await restoreDependencyCache(cacheInput) };
    let preparationFailed = false;
    let cacheSaved = false;
    for (const command of [...commands.filter((c) => c.kind === 'prepare'), ...commands.filter((c) => c.kind === 'test')]) {
      if (command.kind === 'test' && !cacheSaved && cacheInput && dependencyCache && !preparationFailed && !input.signal?.aborted) {
        dependencyCache.save = await saveDependencyCache(cacheInput);
        cacheSaved = true;
      }
      if (preparationFailed || input.signal?.aborted) {
        tests.push({ commandId: command.id, resultFormat: command.resultFormat, cmd: sanitizeEvidenceText(command.command, { maxBytes: 16384, paths: [input.worktree, input.home] }).text, exitCode: null, passed: 0, failed: 0, notRun: 1, unknown: 1, status: input.signal?.aborted ? 'cancelled' : 'unknown', durationMs: 0, log: unavailableEvidenceText('not_started') });
        continue;
      }
      const result = await executeProjectCommand(command, { cwd: checkout, home, signal: input.signal, ...protection });
      tests.push(result);
      sourceIntegrity &&= git(checkout, ['diff', '--quiet', 'HEAD', '--'], home).status === 0;
      if (!sourceIntegrity) preparationFailed = true;
      if (command.kind === 'prepare' && command.required && result.status !== 'pass') preparationFailed = true;
    }
  } finally { rmSync(dest, { recursive: true, force: true }); }
  const required = commands.filter((command) => command.required);
  const testsOk = commands.some((command) => command.kind === 'test' && command.required) && required.every((command) => tests.find((test) => test.commandId === command.id)?.status === 'pass');
  const checks = input.acceptance.map((text) => {
    return commandCheck(text, input.acceptanceChecks?.find(check => check.text === text), tests);
  });
  const requiredMappingsPass = (input.acceptanceChecks ?? []).filter((mapping) => mapping.required)
    .every((mapping) => input.acceptance.includes(mapping.text) && mapping.commandIds.length > 0 &&
      mapping.commandIds.every((id) => tests.find((test) => test.commandId === id)?.status === 'pass'));
  checks.push({ text: '固定提交源码保持不变', result: sourceIntegrity ? 'pass' : 'fail', basis: '操作系统禁止写入已跟踪源码；平台逐命令复核 Git 差异' });
  const optional = optionalAcceptanceFailures(input.acceptance, input.acceptanceChecks, commands, tests, checks);
  const codingArtifacts = captureCodingArtifacts({ cwd: input.worktree, home: input.home, baseSha: input.baseSha, commitSha });
  return { commitSha, baseSha: input.baseSha, rangeCheck, changedPaths, tests, checks, dependencyCache, codingArtifacts,
    replayCmd: tests.map((test) => test.cmd).join(' && ') || '(未配置测试命令)',
    passed: rangeCheck === 'pass' && testsOk && sourceIntegrity && requiredMappingsPass &&
      !checks.some((check,i) => check.result === 'fail' && !optional.has(i)) };
}

export function commandCheck(text: string, mapping: AcceptanceCheck | undefined, tests: Pick<TestRecord, 'commandId' | 'status'>[]) {
  const evidence = mapping?.commandIds.map((id) => tests.find((test) => test.commandId === id));
  const result = evidence?.length && evidence.every((test) => test?.status === 'pass') ? 'pass' as const
    : evidence?.some((test) => test?.status === 'fail') ? 'fail' as const : 'unverified' as const;
  // A green command does not prove that a mixed requirement about files or publication was respected.
  if (result === 'pass' && /(?:仅|只)(?:允许|能|可)?(?:新增|改动|修改|更改|改|交付|变更|触及)|不(?:得|允许)?(?:推送|修改其他|改动其他|创建合并请求)|only (?:change|edit|modify|touch|add)|do not (?:push|modify other)/iu.test(text)) {
    return { text, result: 'unverified' as const, basis: '命令已通过，文件范围或交付限制需人工核对' };
  }
  return { text, result, basis: result === 'unverified' ? '未配置可验证的验收与命令映射，需要人工核对' : `固定提交上的命令证据：${mapping!.commandIds.join(', ')}` };
}
