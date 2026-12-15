import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { sandboxPlatform } from '../src/runtime-sandbox';
import { executeProjectCommand } from '../src/commands';
import { describeSelectedRunner, selectRunner, setRunnerFactoryForTest } from '../src/command-runners';
import { createSeatbeltSingleRunner } from '../src/command-runners/seatbelt-single';

function command(id: string, text: string, extra: Partial<ProjectCommand> = {}): ProjectCommand {
  return { id, command: text, kind: 'test', cwd: '.', timeoutMs: 3000, required: true, resultFormat: 'exit_code', ...extra };
}

function fixture(): { dir: string; cwd: string; home: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rd-command-runner-'));
  const cwd = join(dir, 'workspace');
  const home = join(dir, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  return { dir, cwd, home, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

afterEach(() => setRunnerFactoryForTest(null));

describe('X5 command runner abstraction', () => {
  it('selects only the existing seatbelt-single runner and describes it reproducibly', async () => {
    const runner = selectRunner();
    expect(runner.id).toBe('seatbelt-single');
    const descriptor = describeSelectedRunner();
    expect(descriptor).toEqual(runner.describe());
    expect(descriptor).toMatchObject({
      id: 'seatbelt-single',
      isolation: 'macos-seatbelt',
      forkAllowed: false,
      network: 'none',
      limits: { maxOutputBytes: 65536, maxProcesses: 1, maxMemoryBytes: null, maxCpuMs: null },
    });
    expect(descriptor.version).toMatch(/^\d+\.\d+\.\d+$/);
    // P1 acceptance: describe() is JSON-serializable and must not leak host paths.
    const serialized = JSON.stringify(descriptor);
    expect(JSON.parse(serialized)).toEqual(descriptor);
    expect(serialized).not.toContain(tmpdir());
    expect(serialized).not.toContain(process.cwd());

    const availability = await selectRunner().available();
    if (sandboxPlatform() === 'macos-seatbelt') {
      expect(availability).toEqual({ available: true });
    } else {
      expect(availability.available).toBe(false);
      expect(availability.reason).toBeTruthy();
    }
  });

  it('fails closed when the runner is unavailable: unknown + reason, no command, no fallback', async () => {
    const f = fixture();
    const marker = join(f.cwd, 'not-executed.txt');
    let factoryCalls = 0;
    try {
      setRunnerFactoryForTest(() => {
        factoryCalls += 1;
        return createSeatbeltSingleRunner({ available: async () => ({ available: false, reason: 'synthetic_runner_down' }) });
      });
      const result = await executeProjectCommand(command('blocked', `node -e "require('fs').writeFileSync('${marker}','x')"`), { cwd: f.cwd, home: f.home });
      expect(result.status).toBe('unknown');
      expect(result.reason).toBe('runner_unavailable:synthetic_runner_down');
      expect(result.resultFormat).toBe('exit_code');
      expect(result.exitCode).toBeNull();
      expect(result.passed + result.failed).toBe(0);
      expect(result.notRun).toBe(1);
      expect(result.unknown).toBe(1);
      expect(result.durationMs).toBe(0);
      expect(result.log).toEqual({ status: 'unavailable', text: '', truncated: false, redacted: false, reason: 'runner_unavailable' });
      // Nothing ran and only one runner was consulted: no fallback execution path.
      expect(existsSync(marker)).toBe(false);
      expect(factoryCalls).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it('fails closed when the availability probe itself throws', async () => {
    const f = fixture();
    try {
      setRunnerFactoryForTest(() => createSeatbeltSingleRunner({
        available: async () => { throw new Error('synthetic probe failure'); },
      }));
      const result = await executeProjectCommand(command('probe-crash', 'exit 0'), { cwd: f.cwd, home: f.home });
      expect(result.status).toBe('unknown');
      expect(result.reason).toMatch(/^runner_unavailable:availability_check_failed/);
      expect(result.notRun).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it('keeps single-process behavior and freezes the result format with command evidence', async () => {
    if (sandboxPlatform() !== 'macos-seatbelt') return;
    const f = fixture();
    try {
      const passed = await executeProjectCommand(command('ok', 'exit 0'), { cwd: f.cwd, home: f.home });
      expect(passed.status).toBe('pass');
      expect(passed.exitCode).toBe(0);
      expect(passed.passed).toBe(1);
      expect(passed.failed).toBe(0);
      expect(passed.notRun).toBe(0);
      expect(passed.resultFormat).toBe('exit_code');
      expect(Object.keys(passed).sort()).toEqual([
        'cmd', 'commandId', 'durationMs', 'exitCode', 'failed', 'log', 'notRun', 'passed', 'resultFormat', 'status', 'unknown',
      ]);

      const failed = await executeProjectCommand(command('bad', 'exit 1'), { cwd: f.cwd, home: f.home });
      expect(failed.status).toBe('fail');
      expect(failed.failed).toBe(1);

      const compound = await executeProjectCommand(command('compound', 'echo a; echo b'), { cwd: f.cwd, home: f.home });
      expect(compound.status).toBe('unknown');
      expect(compound.reason).toBe('single_process_command_required');
      expect(compound.notRun).toBe(1);

      const unsupported = await executeProjectCommand(command('junit', 'exit 0', { resultFormat: 'junit' }), { cwd: f.cwd, home: f.home });
      expect(unsupported.status).toBe('unknown');
      expect(unsupported.reason).toBe('unsupported_result_format');

      await expect(executeProjectCommand(command('outside', 'exit 0', { cwd: 'missing' }), { cwd: f.cwd, home: f.home })).rejects.toThrow();
    } finally {
      f.cleanup();
    }
  });
});
