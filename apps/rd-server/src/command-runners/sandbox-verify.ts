import { DEFAULT_PROJECT_COMMAND_TIMEOUT_MS, MAX_PROJECT_COMMAND_TIMEOUT_MS, optionalAcceptanceFailures } from '@starmeta-ai/contracts/rd';
import type { AcceptanceCheck, CodingArtifacts, ProjectCommand } from '@starmeta-ai/contracts/rd';
import { captureCodingArtifacts } from '../coding-artifacts';
import { sanitizeEvidenceText, unavailableEvidenceText } from '../evidence-text';
import { changedRepositoryPaths, git } from '../git';
import type { PodSandboxProvider } from '../providers/pod-sandbox';
import { SANDBOX_LIMITS, type SandboxExecResult, type SandboxLimits, type SandboxProvider } from '../providers/sandbox';
import { truncateTailUtf8 } from '../sandbox-output';
import type { VerifyResult } from '../verify';
import { commandCheck, matchGlob } from '../verify';
import { probeAvailability, runnerUnavailableRecord } from './fail-closed';
import type {
  CommandRunner,
  CommandRunnerAvailability,
  CommandRunnerDescriptor,
  CommandRunnerInput,
  CommandRunnerSandbox,
  TestRecord,
} from './types';

/** 单条命令输出留存上限；与 `seatbelt-single` 描述一致（超出只截断，不当作通过）。 */
const MAX_OUTPUT_BYTES = 65536;

export const SANDBOX_VERIFY_ID = 'sandbox-verify' as const;
export const SANDBOX_VERIFY_VERSION = '1.0.0';

/**
 * v3 验证沙箱执行单元（技术方案 5.2 / 开发计划 V5）：项目验证命令在 `purpose='verify'`
 * 的独立沙箱内执行，控制面本机不运行候选代码。验证沙箱对模型不可达——工具网关只接受
 * 工作沙箱，验证沙箱句柄只存在于平台内部。
 */
const DESCRIPTOR: CommandRunnerDescriptor = {
  id: SANDBOX_VERIFY_ID,
  version: SANDBOX_VERIFY_VERSION,
  isolation: 'sandbox-provider:verify-workspace',
  forkAllowed: true,
  network: 'none',
  limits: {
    wallClockMs: DEFAULT_PROJECT_COMMAND_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    maxProcesses: null,
    maxMemoryBytes: null,
    maxCpuMs: null,
  },
  attrs: {
    policy: 'verification-sandbox-no-host-exec',
    outputPolicy: 'truncate-not-kill',
    reachability: 'model-unreachable',
  },
};

function descriptor(): CommandRunnerDescriptor {
  return { ...DESCRIPTOR, limits: { ...DESCRIPTOR.limits }, ...(DESCRIPTOR.attrs ? { attrs: { ...DESCRIPTOR.attrs } } : {}) };
}

async function sandboxAvailability(provider: SandboxProvider): Promise<CommandRunnerAvailability> {
  return probeAvailability(async () => provider.health());
}

/** 沙箱内工作区路径只用于证据脱敏；真实提供方不暴露主机路径。 */
type SandboxTarget = Pick<CommandRunnerSandbox, 'provider' | 'sandboxId'>;

function sandboxPaths(sandbox: SandboxTarget): string[] {
  const workspace = sandbox.provider.workspacePath?.(sandbox.sandboxId);
  const home = sandbox.provider.sandboxHome?.(sandbox.sandboxId);
  return [workspace, home].filter((value): value is string => Boolean(value));
}

function unknownRecord(command: ProjectCommand, input: CommandRunnerInput, reason: string): TestRecord {
  return {
    ...runnerUnavailableRecord(command, input, { available: false, reason }),
    reason: `runner_unavailable:${reason}`,
  };
}

/** 自测只使用当前工作沙箱的只读挂载。没有候选提交，也不生成平台验收证据。 */
export async function runWorkSandboxTest(command: ProjectCommand, input: CommandRunnerInput, target: SandboxTarget): Promise<TestRecord> {
  if (command.kind !== 'test') throw new Error('工作沙箱自测只允许已批准的测试');
  const availability = await sandboxAvailability(target.provider);
  if (!availability.available) return unknownRecord(command, input, 'work_sandbox_unavailable');
  const result = await executeInSandbox(command, input, target, true);
  if (result.reason?.startsWith('sandbox_exec_failed:')) result.reason = 'work_sandbox_exec_failed';
  return result;
}

/** 两个沙箱共用命令结果解析，只有独立验证沙箱能提供交付依据。 */
async function executeInSandbox(command: ProjectCommand, input: CommandRunnerInput, sandbox: SandboxTarget, readOnly: boolean): Promise<TestRecord> {
  const commandText = sanitizeEvidenceText(command.command, { maxBytes: 16384, paths: [input.cwd, input.home, ...sandboxPaths(sandbox)] });
  const record: TestRecord = { commandId: command.id, resultFormat: command.resultFormat, cmd: commandText.text, exitCode: null, passed: 0, failed: 0, notRun: 1, unknown: 1, status: 'unknown', durationMs: 0, timeoutMs: command.timeoutMs, log: unavailableEvidenceText('not_started') };
  if (input.signal?.aborted) return { ...record, status: 'cancelled' };
  if (!['exit_code', 'starmate'].includes(command.resultFormat)) return { ...record, reason: 'unsupported_result_format' };
  let output = '';
  let truncated = false;
  const collect = (chunk: { text: string }) => {
    output += chunk.text;
    const kept = truncateTailUtf8(output, MAX_OUTPUT_BYTES);
    truncated ||= kept.truncated;
    output = kept.text;
  };
  let result: SandboxExecResult;
  try {
    result = await sandbox.provider.exec(sandbox.sandboxId, {
      shell: command.command, cwd: command.cwd, timeoutMs: command.timeoutMs, readOnly, signal: input.signal,
    }, collect);
  } catch (error) {
    return { ...record, reason: `sandbox_exec_failed:${(error as Error).message.slice(0, 100)}` };
  }
  if (result.simulated) record.simulated = true;
  record.exitCode = result.exitCode;
  record.durationMs = result.durationMs;
  record.notRun = 0;
  record.log = sanitizeEvidenceText(output, {
    maxBytes: 16384, paths: [input.cwd, input.home, ...sandboxPaths(sandbox)], truncated, startsMidLine: truncated, balanced: true,
  });
  if (commandText.redacted) record.log.redacted = true;
  if (result.status !== 'exited') {
    record.status = result.status === 'timeout' ? 'timeout' : 'cancelled';
    record.unknown = 1;
    record.notRun = 1;
    return record;
  }
  if (truncated) {
    record.status = 'unknown';
    record.unknown = 1;
    return record;
  }
  if (command.resultFormat === 'exit_code') {
    record.passed = result.exitCode === 0 ? 1 : 0;
    record.failed = result.exitCode === 0 ? 0 : 1;
    record.unknown = result.exitCode === null ? 1 : 0;
    record.status = result.exitCode === 0 ? 'pass' : 'fail';
    return record;
  }
  const matches = [...output.matchAll(/^STARMATE_RESULT passed=(\d+) failed=(\d+)\s*$/gm)];
  const match = matches.length === 1 ? matches[0] : undefined;
  if (match) {
    record.passed = Number(match[1]);
    record.failed = Number(match[2]);
    record.unknown = record.passed + record.failed > 0 ? 0 : 1;
  }
  record.status = result.exitCode === 0 && record.unknown === 0 && record.failed === 0 ? 'pass' : record.unknown ? 'unknown' : 'fail';
  return record;
}

/** 验证沙箱执行单元：可用性失败时结构化 `unknown`，绝不回退本机。 */
export function createSandboxVerifyRunner(provider: SandboxProvider): CommandRunner {
  return {
    id: SANDBOX_VERIFY_ID,
    available: () => sandboxAvailability(provider),
    describe: descriptor,
    async run(command, input) {
      const availability = await sandboxAvailability(provider);
      if (!availability.available) return runnerUnavailableRecord(command, input, availability);
      if (!input.sandbox) return unknownRecord(command, input, 'sandbox_verification_context_required');
      const readOnly = command.kind === 'test' && input.sandbox.provider.describe().isolation === 'container-shared-kernel';
      return executeInSandbox(command, input, input.sandbox, readOnly);
    },
  };
}

export function describeSandboxVerifyRunner(provider: SandboxProvider): CommandRunnerDescriptor {
  return createSandboxVerifyRunner(provider).describe();
}

export interface SandboxVerificationHooks {
  /** 沙箱已申请；控制面据此写入 `purpose='verify'` 的审计行。 */
  onAcquired?: (handle: { sandboxId: string; remoteRef: string }) => void;
  /** 候选 bundle 已按摘要导入并检出。 */
  onReady?: (sandboxId: string) => void;
  /** 候选导入失败；调用方必须按失败处理，不回退本机。 */
  onImportFailed?: (sandboxId: string) => void;
  /** 回收结果；未确认时调用方保持 `release_unconfirmed` 并由调度器重试。 */
  onReleased?: (sandboxId: string, confirmed: boolean) => void;
}

export interface SandboxVerificationRequest {
  provider: SandboxProvider;
  taskId: string;
  employeeId: string;
  epoch: number;
  egress: string[];
  limits?: SandboxLimits;
  baseSha: string;
  candidateSha: string;
  /** 控制面导出的候选 bundle（含摘要）；沙箱只按摘要检出。 */
  bundle: { path: string; digest: string; shallowBase?: string };
  commands: ProjectCommand[];
  acceptance: string[];
  acceptanceChecks?: AcceptanceCheck[];
  allowedPaths: string[];
  positionWritablePaths?: string[];
  protectedPaths?: string[];
  /** 控制面工作区：仅用于证据脱敏与源码完整性复核；命令在沙箱内执行。 */
  controlPlane: { cwd: string; home: string };
  signal?: AbortSignal;
  hooks?: SandboxVerificationHooks;
}

export interface SandboxVerificationResult {
  sandboxId: string | null;
  runner: CommandRunnerDescriptor;
  commitSha: string;
  baseSha: string;
  tests: TestRecord[];
  changedPaths: string[];
  rangeCheck: VerifyResult['rangeCheck'];
  checks: VerifyResult['checks'];
  replayCmd: string;
  passed: boolean;
  codingArtifacts: CodingArtifacts;
  /** 回收是否确认；未确认时调用方必须保持写锁。 */
  released: boolean;
  /** 提供方不可用或候选导入失败：没有任何验证命令执行，调用方必须按失败处理。 */
  unavailable: boolean;
}


type SourceIntegrity = 'pass' | 'fail' | 'unverified';
type VerificationCheckpointProvider = SandboxProvider & Pick<PodSandboxProvider, 'captureVerificationCheckpoint' | 'verifyVerificationCheckpoint'>;

function supportsVerificationCheckpoint(provider: SandboxProvider): provider is VerificationCheckpointProvider {
  const candidate = provider as Partial<VerificationCheckpointProvider>;
  return typeof candidate.captureVerificationCheckpoint === 'function' && typeof candidate.verifyVerificationCheckpoint === 'function';
}

/**
 * 验证沙箱完整流程：申请 `purpose='verify'` 沙箱 → 导入候选摘要 → 逐条运行项目验证命令
 * → 回收。提供方不可用或候选导入失败时返回结构化 `unknown` 记录，绝不回退本机执行。
 */
export async function runSandboxVerification(request: SandboxVerificationRequest): Promise<SandboxVerificationResult> {
  const { provider } = request;
  const deadline = Date.now() + (request.limits ?? SANDBOX_LIMITS).wallMs;
  const commands = [...request.commands.filter((command) => command.kind === 'prepare'), ...request.commands.filter((command) => command.kind === 'test')];
  const runner = createSandboxVerifyRunner(provider);
  const controlPlane = { cwd: request.controlPlane.cwd, home: request.controlPlane.home };
  const changedPaths = changedRepositoryPaths(controlPlane.cwd, controlPlane.home, request.baseSha, request.candidateSha);
  const rangeCheck: VerifyResult['rangeCheck'] = changedPaths.length > 0 && changedPaths.every((path) =>
    (!request.positionWritablePaths || request.positionWritablePaths.some(pattern => matchGlob(path, pattern))) &&
    request.allowedPaths.some((pattern) => matchGlob(path, pattern)) &&
    !(request.protectedPaths ?? []).some((pattern) => matchGlob(path, pattern))) ? 'pass' : 'fail';
  let sandboxId: string | null = null;
  let released = false;
  const finishUnavailable = (reason: string): SandboxVerificationResult => {
    const tests = commands.map((command) => unknownRecord(command, controlPlane, reason));
    return {
      sandboxId, runner: runner.describe(), commitSha: request.candidateSha, baseSha: request.baseSha,
      tests, changedPaths, rangeCheck, checks: acceptanceChecks(request, tests, 'unverified'),
      replayCmd: tests.map((test) => test.cmd).join(' && ') || '(未配置测试命令)',
      passed: false, codingArtifacts: codingArtifacts(request), released, unavailable: true,
    };
  };
  const availability = await sandboxAvailability(provider);
  if (!availability.available) return finishUnavailable(availability.reason ?? 'sandbox_unavailable');
  try {
    const handle = await provider.acquire({
      taskId: request.taskId, employeeId: request.employeeId, purpose: 'verify', epoch: request.epoch,
      egress: request.egress, limits: request.limits ?? SANDBOX_LIMITS,
    });
    sandboxId = handle.sandboxId;
    request.hooks?.onAcquired?.(handle);
  } catch (error) {
    return finishUnavailable(`sandbox_acquire_failed:${(error as Error).message.slice(0, 100)}`);
  }
  const id = sandboxId;
  let checkSource: () => Promise<SourceIntegrity> = () => sandboxSourceIntegrity(request, id);
  try {
    if (request.bundle.shallowBase && request.bundle.shallowBase !== request.baseSha) throw new Error('sandbox_base_mismatch');
    await provider.importBundle(sandboxId, request.bundle.path, request.bundle.digest, request.candidateSha, request.bundle.shallowBase);
    if (supportsVerificationCheckpoint(provider)) {
      const checkpoint = await provider.captureVerificationCheckpoint(id, request.candidateSha, request.signal);
      checkSource = async () => {
        if (request.signal?.aborted) return 'unverified';
        try { return await provider.verifyVerificationCheckpoint(id, checkpoint, request.signal) ? 'pass' : 'fail'; }
        catch { return 'unverified'; }
      };
    } else if (provider.describe().isolation === 'container-shared-kernel') {
      throw new Error('sandbox_verification_checkpoint_unsupported');
    }
    request.hooks?.onReady?.(sandboxId);
  } catch (error) {
    request.hooks?.onImportFailed?.(sandboxId);
    try { released = (await provider.release(sandboxId)).confirmed; } catch { released = false; }
    request.hooks?.onReleased?.(sandboxId, released);
    return finishUnavailable(`sandbox_import_failed:${(error as Error).message.slice(0, 100)}`);
  }
  const tests: TestRecord[] = [];
  let prepFailed = false;
  let source: SourceIntegrity;
  try {
    source = await checkSource();
    for (const command of commands) {
      if (request.signal?.aborted) {
        tests.push({ ...unknownRecord(command, controlPlane, 'cancelled'), status: 'cancelled' });
        continue;
      }
      if (source !== 'pass' || prepFailed || deadline <= Date.now()) {
        const reason = prepFailed ? 'prepare_failed' : source !== 'pass' ? 'candidate_source_unverified' : 'sandbox_deadline_exhausted';
        tests.push(unknownRecord(command, controlPlane, reason));
        continue;
      }
      const effective = { ...command, timeoutMs: Math.max(1, Math.min(command.timeoutMs, MAX_PROJECT_COMMAND_TIMEOUT_MS, deadline - Date.now())) };
      const result = await runner.run(effective, { ...controlPlane, signal: request.signal,
        sandbox: { provider, sandboxId, baseSha: request.baseSha, candidateSha: request.candidateSha } });
      tests.push(result);
      if (command.kind === 'prepare' && result.status !== 'pass') prepFailed = true;
      source = await checkSource();
    }
  } finally {
    try { released = (await provider.release(sandboxId)).confirmed; } catch { released = false; }
    request.hooks?.onReleased?.(sandboxId, released);
  }
  const checks = acceptanceChecks(request, tests, source);
  const optional = optionalAcceptanceFailures(request.acceptance, request.acceptanceChecks, request.commands, tests, checks);
  return {
    sandboxId, runner: runner.describe(), commitSha: request.candidateSha, baseSha: request.baseSha,
    tests, changedPaths, rangeCheck, checks,
    replayCmd: tests.map((test) => test.cmd).join(' && ') || '(未配置测试命令)',
    passed: !prepFailed && source === 'pass' && passed(request, tests, rangeCheck) &&
      !checks.some((check,i) => check.result === 'fail' && !optional.has(i)),
    codingArtifacts: codingArtifacts(request), released, unavailable: false,
  };
}

function codingArtifacts(request: SandboxVerificationRequest): CodingArtifacts {
  return captureCodingArtifacts({ cwd: request.controlPlane.cwd, home: request.controlPlane.home, baseSha: request.baseSha, commitSha: request.candidateSha });
}

async function sandboxSourceIntegrity(request: SandboxVerificationRequest, sandboxId: string): Promise<SourceIntegrity> {
  if (request.signal?.aborted) return 'unverified';
  const provider = request.provider;
  const args = ['status', '--porcelain=v2', '--branch', '--untracked-files=no'];
  try {
    let stdout = '';
    const local = provider.workspacePath?.(sandboxId);
    if (local) {
      const result = git(local, args, provider.sandboxHome?.(sandboxId) ?? request.controlPlane.home);
      if (result.status !== 0) return 'unverified';
      stdout = result.stdout;
    } else {
      const result = await provider.exec(sandboxId, { argv: ['git', ...args], cwd: '.', timeoutMs: 10_000, readOnly: false, signal: request.signal }, (chunk) => {
        if (chunk.stream === 'stdout') stdout = (stdout + chunk.text).slice(0, 1024);
      });
      if (result.status !== 'exited' || result.exitCode !== 0) return 'unverified';
    }
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const head = lines.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
    if (!head) return 'unverified';
    return head === request.candidateSha && lines.every((line) => line.startsWith('# ')) ? 'pass' : 'fail';
  } catch { return 'unverified'; }
}

function passed(request: SandboxVerificationRequest, tests: TestRecord[], rangeCheck: VerifyResult['rangeCheck']): boolean {
  const required = request.commands.filter((command) => command.required);
  const testsOk = request.commands.some((command) => command.kind === 'test' && command.required) &&
    required.every((command) => tests.find((test) => test.commandId === command.id)?.status === 'pass');
  const requiredMappingsPass = (request.acceptanceChecks ?? []).filter((mapping) => mapping.required)
    .every((mapping) => request.acceptance.includes(mapping.text) && mapping.commandIds.length > 0 &&
      mapping.commandIds.every((id) => tests.find((test) => test.commandId === id)?.status === 'pass'));
  return rangeCheck === 'pass' && testsOk && requiredMappingsPass;
}

/** 与 `verify.ts` 相同的验收映射口径（检测点二在 `sandbox-verify` 路径复用）。 */
function acceptanceChecks(request: SandboxVerificationRequest, tests: TestRecord[], source: SourceIntegrity): VerifyResult['checks'] {
  const checks: VerifyResult['checks'] = request.acceptance.map((text) => {
    return commandCheck(text, request.acceptanceChecks?.find(check => check.text === text), tests);
  });
  checks.push({ text: '固定提交源码保持不变', result: source, basis: '平台在独立验证沙箱核对候选提交和受 Git 跟踪的源码' });
  return checks;
}
