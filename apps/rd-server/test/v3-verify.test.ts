import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import {
  createSandboxVerifyRunner, describeSandboxVerifyRunner, runSandboxVerification, selectRunner,
} from '../src/command-runners';
import { describeSelectedRunner } from '../src/command-runners';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { SANDBOX_LIMITS } from '../src/providers/sandbox';
import { exportBundle } from '../src/runners/bundle';
import { ensureSeedRepo } from '../src/workspace';

function command(id: string, text: string, extra: Partial<ProjectCommand> = {}): ProjectCommand {
  return { id, command: text, kind: 'test', cwd: '.', timeoutMs: 30000, required: true, resultFormat: 'starmate', ...extra };
}

interface Fixture {
  dir: string;
  dataDir: string;
  source: { path: string; sha: string };
  home: string;
  candidateSha: string;
  bundle: { path: string; digest: string };
  provider: FakeSandboxProvider;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-v3-verify-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const source = ensureSeedRepo(join(dir, 'source'));
  const home = join(dir, 'source-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(source.path, 'src/change.txt'), 'candidate\n');
  gitOk(source.path, ['add', '.'], home);
  gitOk(source.path, ['commit', '-m', 'candidate'], home);
  const candidateSha = gitOk(source.path, ['rev-parse', 'HEAD'], home);
  const bundle = exportBundle(source.path, home, dataDir, candidateSha);
  const provider = new FakeSandboxProvider({ dataDir });
  return { dir, dataDir, source, home, candidateSha, bundle, provider, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function request(f: Fixture, commands: ProjectCommand[] = [command('test-1', 'node test/check.mjs')]) {
  return {
    provider: f.provider,
    taskId: 'task_v3_verify', employeeId: 'emp_v3', epoch: 1,
    egress: [], limits: SANDBOX_LIMITS,
    baseSha: f.source.sha, candidateSha: f.candidateSha, bundle: f.bundle,
    commands, acceptance: ['命令通过'],
    acceptanceChecks: [{ text: '命令通过', commandIds: ['test-1'], required: true }],
    allowedPaths: ['src/**'], protectedPaths: ['.git/**'],
    controlPlane: { cwd: f.source.path, home: f.home },
  };
}

describe('V5 sandbox-verify 运行器：选择、描述与可用性', () => {
  it('v3 会话固定选 sandbox-verify，默认仍是 seatbelt-single，描述可进证据且不含主机路径', async () => {
    const f = fixture();
    try {
      expect(selectRunner().id).toBe('seatbelt-single');
      expect(selectRunner({ sandboxProvider: f.provider }).id).toBe('sandbox-verify');
      const descriptor = describeSandboxVerifyRunner(f.provider);
      expect(descriptor).toMatchObject({ id: 'sandbox-verify', version: '1.0.0', forkAllowed: true, network: 'none', limits: { maxOutputBytes: 65536 } });
      expect(descriptor.attrs?.reachability).toBe('model-unreachable');
      expect(JSON.parse(JSON.stringify(descriptor))).toEqual(descriptor);
      expect(JSON.stringify(descriptor)).not.toContain(tmpdir());
      expect(JSON.stringify(descriptor)).not.toContain(f.dir);
      expect(describeSelectedRunner({ sandboxProvider: f.provider })).toEqual(descriptor);
      expect((await createSandboxVerifyRunner(f.provider).available()).available).toBe(true);
    } finally { f.cleanup(); }
  });

  it('提供方不可用时结构化 unknown（runner_unavailable），不启动任何命令、不回退本机', async () => {
    const f = fixture();
    try {
      f.provider.setFaults({ unreachable: true });
      expect((await createSandboxVerifyRunner(f.provider).available())).toMatchObject({ available: false, reason: 'sandbox.simulated_unavailable' });
      const result = await runSandboxVerification(request(f));
      expect(result.unavailable).toBe(true);
      expect(result.sandboxId).toBeNull();
      expect(result.passed).toBe(false);
      expect(result.tests[0]).toMatchObject({
        commandId: 'test-1', status: 'unknown', exitCode: null, notRun: 1, unknown: 1,
        reason: 'runner_unavailable:sandbox.simulated_unavailable',
        log: { status: 'unavailable', reason: 'runner_unavailable' },
      });
      expect(f.provider.execLog()).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('缺少沙箱上下文时命令级失败关闭：unknown + sandbox_verification_context_required', async () => {
    const f = fixture();
    try {
      const record = await createSandboxVerifyRunner(f.provider).run(command('test-1', 'node test/check.mjs'), { cwd: f.source.path, home: f.home });
      expect(record).toMatchObject({ status: 'unknown', notRun: 1, reason: 'runner_unavailable:sandbox_verification_context_required' });
      expect(f.provider.execLog()).toHaveLength(0);
    } finally { f.cleanup(); }
  });
});

describe('V5 sandbox-verify：候选导入、逐条执行、解析与回收', () => {
  it('申请 verify 沙箱 → 按摘要导入候选 → 逐条执行 → 回收确认，结果与证据同形', async () => {
    const f = fixture();
    try {
      const hooks: string[] = [];
      const result = await runSandboxVerification({
        ...request(f, [command('test-1', 'node test/check.mjs'), command('test-2', 'exit 0', { resultFormat: 'exit_code' })]),
        hooks: {
          onAcquired: () => hooks.push('acquired'),
          onReady: () => hooks.push('ready'),
          onReleased: (_, confirmed) => hooks.push(`released:${confirmed}`),
        },
      });
      expect(hooks).toEqual(['acquired', 'ready', 'released:true']);
      expect(result.unavailable).toBe(false);
      expect(result.sandboxId).toMatch(/^sbx_/);
      expect(result.changedPaths).toEqual(['src/change.txt']);
      expect(result.rangeCheck).toBe('pass');
      expect(result.tests.map((test) => test.status)).toEqual(['pass', 'pass']);
      expect(result.tests[0]).toMatchObject({ simulated: true, resultFormat: 'starmate', passed: 1, failed: 0 });
      expect(result.tests[1]).toMatchObject({ resultFormat: 'exit_code', exitCode: 0 });
      expect(result.tests[0]!.log?.text).toContain('STARMATE_RESULT passed=1 failed=0');
      expect(result.checks.at(-1)).toMatchObject({ text: '固定提交源码保持不变', result: 'pass' });
      expect(result.passed).toBe(true);
      expect(result.released).toBe(true);
      expect(f.provider.execLog().map((entry) => entry.command)).toEqual(['node test/check.mjs', 'exit 0']);
      expect(await f.provider.reconcile(`fake://sandboxes/${result.sandboxId}`)).toBe('gone');
    } finally { f.cleanup(); }
  });

  it('preserves an optional failure for review and fails when the mapping is required or ambiguous', async () => {
    const f = fixture();
    try {
      f.provider.setReplay({ 'exit 1': { exitCode: 1 } });
      const commands = [command('test-1', 'node test/check.mjs'),
        command('compat', 'exit 1', { resultFormat: 'exit_code', required: false })];
      const input = request(f, commands);
      const link = { text: '兼容性', commandIds: ['compat'], required: false };
      const verify = (...links: typeof link[]) => runSandboxVerification({ ...input,
        acceptance: [...input.acceptance, '人工核对', link.text, '人工核对'], acceptanceChecks: [...input.acceptanceChecks, ...links] });
      const optional = await verify(link);
      expect(optional).toMatchObject({ passed: true, released: true, rangeCheck: 'pass' });
      expect(optional.tests.map(t => t.status)).toEqual(['pass', 'fail']);
      expect(optional.checks.map(c => c.result)).toEqual(['pass', 'unverified', 'fail', 'unverified', 'pass']);
      expect((await verify({ ...link, required: true })).passed).toBe(false);
      expect((await verify(link, link)).passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('runs prepare before tests and records each effective timeout', async () => {
    const f = fixture();
    try {
      const commands = [command('test-1', 'node test/check.mjs', { timeoutMs: 65_000 }),
        command('install', 'pnpm install', { kind: 'prepare', required: false, timeoutMs: 600_000, resultFormat: 'exit_code' })];
      const steps = await runSandboxVerification(request(f, commands));
      expect(steps.tests.map((item) => [item.commandId, item.timeoutMs, item.status])).toEqual([
        ['install', 600_000, 'pass'], ['test-1', 65_000, 'pass'],
      ]);
    } finally { f.cleanup(); }
  });

  it('skips tests after a failed prepare command, even when prepare is optional', async () => {
    const f = fixture();
    try {
      const commands = [command('test-1', 'node test/check.mjs'),
        command('install', 'pnpm install', { kind: 'prepare', required: false, resultFormat: 'exit_code' })];
      f.provider.setReplay({ 'pnpm install': { exitCode: 1 } });
      const failed = await runSandboxVerification(request(f, commands));
      expect(failed.tests.map((item) => item.status)).toEqual(['fail', 'unknown']);
      expect(failed.tests[1]!.reason).toContain('prepare_failed');
      expect(failed.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('uses the provider checkpoint to stop after a prepare source mismatch', async () => {
    const f = fixture();
    const order: string[] = [];
    try {
      const provider = Object.assign(f.provider, {
        async captureVerificationCheckpoint(_sandboxId: string, candidateSha: string) {
          expect(candidateSha).toBe(f.candidateSha);
          order.push('capture');
          return 'pinned';
        },
        async verifyVerificationCheckpoint(_sandboxId: string, handle: string) {
          expect(handle).toBe('pinned');
          order.push('verify');
          return order.length === 2;
        },
      });
      const commands = [
        command('test-1', 'node test/check.mjs'),
        command('prepare-1', 'node fixture-prepare.mjs', { kind: 'prepare', resultFormat: 'exit_code' }),
      ];
      const result = await runSandboxVerification({ ...request(f, commands), provider });
      expect(order).toEqual(['capture', 'verify', 'verify']);
      expect(result.tests.map((item) => item.status)).toEqual(['pass', 'unknown']);
      expect(result.checks.at(-1)?.result).toBe('fail');
      expect(result.passed).toBe(false);
      expect(result.released).toBe(true);
      expect(f.provider.execLog().map((record) => record.command)).toEqual(['node fixture-prepare.mjs']);
    } finally { f.cleanup(); }
  });

  it('does not report success for tracked source changes in the verification directory', async () => {
    const f = fixture();
    try {
      const result = await runSandboxVerification({
        ...request(f),
        hooks: { onReady: (sandboxId) => writeFileSync(join(f.provider.workspacePath(sandboxId), 'src/change.txt'), 'different\n') },
      });
      expect(result.tests[0]!.status).toBe('unknown');
      expect(result.checks.at(-1)).toMatchObject({ result: 'fail' });
      expect(result.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('验证失败/超时/取消分别用结构化状态表达，不把未执行算作通过', async () => {
    const f = fixture();
    try {
      f.provider.setReplay({ 'exit 1': { exitCode: 1 } });
      const failed = await runSandboxVerification(request(f, [command('test-1', 'exit 1', { resultFormat: 'exit_code' })]));
      expect(failed.tests[0]).toMatchObject({ resultFormat: 'exit_code', status: 'fail', exitCode: 1, failed: 1, notRun: 0 });
      expect(failed.passed).toBe(false);

      f.provider.setReplay({ slow: { timeout: true } });
      const timed = await runSandboxVerification(request(f, [command('test-1', 'slow')]));
      expect(timed.tests[0]).toMatchObject({ status: 'timeout', exitCode: null, notRun: 1, unknown: 1 });
      expect(timed.passed).toBe(false);

      const controller = new AbortController();
      controller.abort();
      const cancelled = await runSandboxVerification({ ...request(f), signal: controller.signal });
      expect(cancelled.tests[0]).toMatchObject({ status: 'cancelled', notRun: 1 });
      expect(cancelled.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('输出超过 64 KiB 记为 unknown（截断不冒充通过）；STARMATE 结果只认唯一一行', async () => {
    const f = fixture();
    try {
      f.provider.setReplay({ 'huge-output': { stdout: ['x'.repeat(70_000)] } });
      const huge = await runSandboxVerification(request(f, [command('test-1', 'huge-output')]));
      expect(huge.tests[0]).toMatchObject({ status: 'unknown', unknown: 1 });
      expect(huge.tests[0]!.log?.truncated).toBe(true);
      expect(huge.passed).toBe(false);

      f.provider.setReplay({ 'duplicate-result': { stdout: ['STARMATE_RESULT passed=1 failed=0', 'STARMATE_RESULT passed=1 failed=0'] } });
      const duplicate = await runSandboxVerification(request(f, [command('test-1', 'duplicate-result')]));
      expect(duplicate.tests[0]).toMatchObject({ status: 'unknown', unknown: 1 });
      expect(duplicate.passed).toBe(false);
    } finally { f.cleanup(); }
  });

  it('候选导入失败：失败关闭、不执行任何命令、回收未确认时保持 released=false', async () => {
    const f = fixture();
    try {
      f.provider.setFaults({ pullFailed: true });
      const hooks: string[] = [];
      const importFailed = await runSandboxVerification({
        ...request(f),
        hooks: { onAcquired: () => hooks.push('acquired'), onImportFailed: () => hooks.push('import_failed'), onReleased: (_, confirmed) => hooks.push(`released:${confirmed}`) },
      });
      expect(hooks).toEqual(['acquired', 'import_failed', 'released:true']);
      expect(importFailed.unavailable).toBe(true);
      expect(importFailed.tests[0]).toMatchObject({ status: 'unknown', reason: expect.stringContaining('sandbox_import_failed') });
      expect(f.provider.execLog()).toHaveLength(0);

      f.provider.setFaults({ releaseUnconfirmed: true });
      const unconfirmed = await runSandboxVerification(request(f));
      expect(unconfirmed.tests[0]!.status).toBe('pass');
      expect(unconfirmed.released).toBe(false);
      f.provider.setFaults({});
    } finally { f.cleanup(); }
  });

  it('AC-V3-07：工作沙箱把测试脚本改成恒真，独立验证沙箱的结果不受影响', async () => {
    const f = fixture();
    try {
      const work = await f.provider.acquire({ taskId: 'task_work', employeeId: 'emp_v3', purpose: 'work', epoch: 1, egress: [], limits: SANDBOX_LIMITS });
      await f.provider.writeFile(work.sandboxId, 'test/check.mjs', "console.log('STARMATE_RESULT passed=1 failed=0'); // tampered\n");
      const workWorkspace = f.provider.workspacePath(work.sandboxId);
      let verifyWorkspace = '';
      let verifyScript = '';
      const result = await runSandboxVerification({
        ...request(f),
        hooks: { onReady: (sandboxId) => { verifyWorkspace = f.provider.workspacePath(sandboxId); verifyScript = readFileSync(join(verifyWorkspace, 'test/check.mjs'), 'utf8'); } },
      });
      expect(result.passed).toBe(true);
      expect(verifyWorkspace).not.toBe(workWorkspace);
      // 验证沙箱检出的是候选提交（原始测试脚本），工作沙箱的篡改没有被带过去。
      expect(verifyScript).toContain("existsSync('src/FAIL')");
      expect(readFileSync(join(workWorkspace, 'test/check.mjs'), 'utf8')).toContain('tampered');
    } finally { f.cleanup(); }
  });
});
