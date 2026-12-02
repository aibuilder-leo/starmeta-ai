import type { EvidenceText, ProjectCommand } from '@starmeta-ai/contracts/rd';
import type { SandboxProvider } from '../providers/sandbox';

/**
 * One project-command result. The shape and meaning are unchanged from the
 * pre-X5 `commands.ts` definition (X5 does not add evidence fields); adding the
 * runner description to the evidence contract is an X6 item.
 */
export interface TestRecord {
  commandId: string;
  cmd: string;
  exitCode: number | null;
  passed: number;
  failed: number;
  notRun: number;
  unknown: number;
  status: 'pass' | 'fail' | 'unknown' | 'timeout' | 'cancelled';
  durationMs: number;
  timeoutMs?: number;
  reason?: string;
  log?: EvidenceText;
}

/** Execution-unit identifier. V5 adds the v3 verification-sandbox unit; X6 may add the VM runner. */
export type CommandRunnerId = 'seatbelt-single' | 'vm-dedicated' | 'sandbox-verify';

export interface CommandRunnerLimits {
  /** Wall clock used per command: the runner terminates at `ProjectCommand.timeoutMs`. */
  wallClockMs: number;
  /** Capture/termination threshold for output; the runner must record when it is exceeded. */
  maxOutputBytes: number;
  /** null means no enforced limit in this implementation. */
  maxProcesses: number | null;
  maxMemoryBytes: number | null;
  maxCpuMs: number | null;
}

export interface CommandRunnerDescriptor {
  id: CommandRunnerId;
  /** Implementation version; goes into the environment/project snapshot and evidence (X6). */
  version: string;
  isolation: string;
  forkAllowed: boolean;
  network: 'none' | 'controlled-proxy';
  limits: CommandRunnerLimits;
  /** e.g. policy hash, image digest, VM runtime version. Never host paths, tokens or user names. */
  attrs?: Record<string, string>;
}

export interface CommandRunnerSelection {
  /** Why this runner was selected; recorded for audit/evidence, never used for permission decisions. */
  reason: 'default' | 'requires_fork' | 'environment';
  projectId?: string;
}

/**
 * v3 verification-sandbox context: the command runs through the sandbox provider, never
 * through the control-plane host. `sandbox-verify` requires it and fails closed without it.
 */
export interface CommandRunnerSandbox {
  provider: SandboxProvider;
  sandboxId: string;
  baseSha: string;
  candidateSha: string;
}

export interface CommandRunnerInput {
  cwd: string;
  home: string;
  signal?: AbortSignal;
  readRoots?: string[];
  writeRoots?: string[];
  deniedWriteRoots?: string[];
  lockedDirectories?: string[];
  selection?: CommandRunnerSelection;
  sandbox?: CommandRunnerSandbox;
}

export interface CommandRunnerAvailability {
  available: boolean;
  reason?: string;
}

/**
 * Project-command execution unit (W5 admission design §6). Contract:
 * - `available()` answers "can this machine safely execute now"; it is not a permission decision;
 * - `run()` must fail closed when unavailable: status `unknown`, reason `runner_unavailable`,
 *   nothing started and no fallback to another runner;
 * - `describe()` must be JSON-serializable and free of host paths, credentials and user names.
 */
export interface CommandRunner {
  id: CommandRunnerId;
  available(): Promise<CommandRunnerAvailability>;
  describe(): CommandRunnerDescriptor;
  run(command: ProjectCommand, input: CommandRunnerInput): Promise<TestRecord>;
}
