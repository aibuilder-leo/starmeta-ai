import type { SandboxProvider } from '../providers/sandbox';
import { createSeatbeltSingleRunner } from './seatbelt-single';
import { createSandboxVerifyRunner } from './sandbox-verify';
import type { CommandRunner, CommandRunnerDescriptor } from './types';

export type {
  CommandRunner,
  CommandRunnerAvailability,
  CommandRunnerDescriptor,
  CommandRunnerId,
  CommandRunnerInput,
  CommandRunnerLimits,
  CommandRunnerSandbox,
  CommandRunnerSelection,
  TestRecord,
} from './types';
export { createSeatbeltSingleRunner } from './seatbelt-single';
export { SEATBELT_SINGLE_ID, SEATBELT_SINGLE_VERSION } from './seatbelt-single';
export { createSandboxVerifyRunner, describeSandboxVerifyRunner, runSandboxVerification } from './sandbox-verify';
export type { SandboxVerificationHooks, SandboxVerificationRequest, SandboxVerificationResult } from './sandbox-verify';
export { SANDBOX_VERIFY_ID, SANDBOX_VERIFY_VERSION } from './sandbox-verify';

type RunnerFactory = () => CommandRunner;

const defaultFactory: RunnerFactory = () => createSeatbeltSingleRunner();
let factory: RunnerFactory = defaultFactory;

export interface RunnerSelectionOptions {
  /**
   * v3 会话的验证沙箱提供方。提供时固定选 `sandbox-verify`（验证命令只在独立沙箱内
   * 执行，控制面本机不运行候选代码）；缺失时保持既有 `seatbelt-single` 选择，v2/v2-lite
   * 行为不变。选择理由只用于审计/证据，不参与权限判断。
   */
  sandboxProvider?: SandboxProvider;
}

/**
 * Selects the execution unit for project commands.
 *
 * X5: without `sandboxProvider` the selection is deliberately static — the existing
 * single-process Seatbelt runner is the only implementation. V5: v3 sessions pass the
 * verification-sandbox provider and always get `sandbox-verify`; both runners are
 * fail-closed (`run()` returns a structured `unknown` when unavailable, never falls back).
 */
export function selectRunner(options: RunnerSelectionOptions = {}): CommandRunner {
  if (options.sandboxProvider) return createSandboxVerifyRunner(options.sandboxProvider);
  return factory();
}

/** Descriptor of the runner that would serve the next project command; safe for audit/snapshot. */
export function describeSelectedRunner(options: RunnerSelectionOptions = {}): CommandRunnerDescriptor {
  return selectRunner(options).describe();
}

/**
 * Test-only seam: X5 has no runtime configuration for runner selection, and
 * production code must not call this. Passing null restores the default factory.
 */
export function setRunnerFactoryForTest(next: RunnerFactory | null): void {
  factory = next ?? defaultFactory;
}
