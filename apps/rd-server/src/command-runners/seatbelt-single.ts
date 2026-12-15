import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { buildSandboxLaunch, minimalChildEnvironment } from '../runtime-sandbox';
import { sanitizeEvidenceText, unavailableEvidenceText } from '../evidence-text';
import { probeAvailability, runnerUnavailableRecord } from './fail-closed';
import type {
  CommandRunner,
  CommandRunnerAvailability,
  CommandRunnerDescriptor,
  CommandRunnerInput,
  TestRecord,
} from './types';

export const SEATBELT_SINGLE_ID = 'seatbelt-single' as const;
export const SEATBELT_SINGLE_VERSION = '1.0.0';

/**
 * Descriptor of the implementation that existed before X5. Numbers describe what
 * the code actually enforces: fork is denied by the OS, output above 64 KiB is
 * truncated but not terminated, and CPU/memory are unbounded (admission A4 fail,
 * unchanged by X5).
 */
const DESCRIPTOR: CommandRunnerDescriptor = {
  id: SEATBELT_SINGLE_ID,
  version: SEATBELT_SINGLE_VERSION,
  isolation: 'macos-seatbelt',
  forkAllowed: false,
  network: 'none',
  limits: {
    wallClockMs: 30_000,
    maxOutputBytes: 65536,
    maxProcesses: 1,
    maxMemoryBytes: null,
    maxCpuMs: null,
  },
  attrs: {
    policy: 'seatbelt-deny-process-fork-network-none',
    outputPolicy: 'truncate-not-kill',
    wallClockPolicy: 'command-timeout-no-global-ceiling',
  },
};

/** This local profile accepts one program invocation, never a shell pipeline/list. */
function isSingleCommand(value: string): boolean {
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return false;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote === "'") { if (char === "'") quote = ''; continue; }
    if (char === '\\') { index += 1; if (index === value.length) return false; continue; }
    if (char === '$' || char === '`') return false;
    if (quote === '"') { if (char === '"') quote = ''; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (';&|<>()\n\r#'.includes(char)) return false;
  }
  return quote === '';
}

/**
 * Verbatim X5 move of the pre-existing `executeProjectCommand` body. Behavior,
 * sanitization, timeout/cancel handling, process-group cleanup and Seatbelt
 * launch parameters are unchanged.
 */
async function executeSingleProcess(command: ProjectCommand, input: CommandRunnerInput): Promise<TestRecord> {
  const started = Date.now();
  const commandText = sanitizeEvidenceText(command.command, { maxBytes: 16384, paths: [input.cwd, input.home] });
  const record: TestRecord = { commandId: command.id, resultFormat: command.resultFormat, cmd: commandText.text, exitCode: null, passed: 0, failed: 0, notRun: 1, unknown: 1, status: 'unknown', durationMs: 0, log: unavailableEvidenceText('not_started') };
  if (input.signal?.aborted) return { ...record, status: 'cancelled' };
  if (!['exit_code', 'starmate'].includes(command.resultFormat)) return { ...record, reason: 'unsupported_result_format' };
  if (!isSingleCommand(command.command)) return { ...record, reason: 'single_process_command_required' };
  const root = realpathSync(input.cwd);
  const cwd = realpathSync(resolve(root, command.cwd));
  const rel = relative(root, cwd);
  if (rel.startsWith('..') || rel.startsWith('/')) throw new Error('command.invalid_cwd');
  const executableRoots = ['/bin', '/usr/bin', dirname(process.execPath), join(root, 'node_modules/.bin')].filter(existsSync);
  const launch = buildSandboxLaunch({
    executable: '/bin/sh', args: ['-c', /^(?:exit(?:\s+[0-9]+)?|true|false)\s*$/.test(command.command) ? command.command : `exec ${command.command}`], cwd, home: input.home,
    readRoots: [root, ...executableRoots, ...(input.readRoots ?? [])],
    writeRoots: [input.home, ...(input.writeRoots ?? [root])],
    network: 'none', executableRoots, allowFork: false,
    deniedReadRoots: [join(root, '.git')], deniedWriteRoots: [join(root, '.git'), ...(input.deniedWriteRoots ?? [])],
    lockedDirectories: input.lockedDirectories,
  });
  return new Promise((resolveResult) => {
    const child = spawn(launch.command, launch.args, { cwd, env: minimalChildEnvironment(input.home), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let truncated = false;
    let spawnFailed = false;
    let reason: 'timeout' | 'cancelled' | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (why: 'timeout' | 'cancelled') => {
      reason = why;
      try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ }
      killTimer = setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ } }, 300);
      killTimer.unref();
    };
    const timer = setTimeout(() => kill('timeout'), command.timeoutMs);
    const abort = () => kill('cancelled');
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) abort();
    const collect = (chunk: Buffer) => { const next = output + chunk.toString(); truncated ||= next.length > 65536; output = next.slice(-65536); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', () => { record.unknown = 1; spawnFailed = true; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // A successful/terminated shell can leave detached stdio children in its group.
      // Fork is denied by the OS; this group contains only the directly launched process.
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* group already empty */ }
      input.signal?.removeEventListener('abort', abort);
      record.exitCode = code;
      record.durationMs = Date.now() - started;
      record.notRun = 0;
      record.log = spawnFailed ? unavailableEvidenceText('capture_failed') : sanitizeEvidenceText(output, {
        maxBytes: 16384, paths: [root, cwd, input.home], truncated, startsMidLine: truncated, balanced: true,
      });
      if (commandText.redacted) record.log.redacted = true;
      if (/EPERM|Operation not permitted/.test(output)) record.reason = 'sandbox_policy_denied';
      if (spawnFailed) { record.status = 'unknown'; record.unknown = 1; record.notRun = 1; }
      else if (truncated) { record.status = 'unknown'; record.unknown = 1; }
      else if (reason) { record.status = reason; record.unknown = 1; }
      else if (command.resultFormat === 'exit_code') {
        record.passed = code === 0 ? 1 : 0; record.failed = code === 0 ? 0 : 1;
        record.unknown = code === null ? 1 : 0; record.status = code === 0 ? 'pass' : 'fail';
      } else {
        const matches = [...output.matchAll(/^STARMATE_RESULT passed=(\d+) failed=(\d+)\s*$/gm)];
        const match = matches.length === 1 ? matches[0] : undefined;
        if (match) {
          record.passed = Number(match[1]); record.failed = Number(match[2]);
          record.unknown = record.passed + record.failed > 0 ? 0 : 1;
        }
        record.status = code === 0 && record.unknown === 0 && record.failed === 0 ? 'pass' : record.unknown ? 'unknown' : 'fail';
      }
      output = '';
      resolveResult(record);
    });
  });
}

export interface SeatbeltSingleOptions {
  /** Test-only seam: replace the platform availability probe (production callers omit it). */
  available?: () => Promise<CommandRunnerAvailability>;
}

/** Default platform check, preserving the pre-X5 `buildSandboxLaunch` precondition. */
async function platformAvailable(): Promise<CommandRunnerAvailability> {
  if (process.platform !== 'darwin') return { available: false, reason: `platform_unsupported:${process.platform}` };
  if (!existsSync('/usr/bin/sandbox-exec')) return { available: false, reason: 'sandbox_exec_missing' };
  return { available: true };
}

/**
 * The X5 default runner: the unchanged single-process Seatbelt implementation.
 * `run()` refuses (structured `unknown`, no spawn, no fallback) when the OS
 * sandbox is missing or the availability probe fails.
 */
export function createSeatbeltSingleRunner(options: SeatbeltSingleOptions = {}): CommandRunner {
  const check = options.available ?? platformAvailable;
  return {
    id: SEATBELT_SINGLE_ID,
    available: check,
    describe: () => ({
      ...DESCRIPTOR,
      limits: { ...DESCRIPTOR.limits },
      ...(DESCRIPTOR.attrs ? { attrs: { ...DESCRIPTOR.attrs } } : {}),
    }),
    async run(command, input) {
      const availability = await probeAvailability(check);
      if (!availability.available) return runnerUnavailableRecord(command, input, availability);
      return executeSingleProcess(command, input);
    },
  };
}
