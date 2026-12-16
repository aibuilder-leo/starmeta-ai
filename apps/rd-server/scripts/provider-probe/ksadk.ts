import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SandboxProvider } from '../../src/providers/sandbox';
import { SANDBOX_LIMITS } from '../../src/providers/sandbox';
import { exportBundle, importCandidate } from '../../src/runners/bundle';
import { ensureSeedRepo } from '../../src/workspace';
import type { ProbeCheck } from './pod';

type Provider = Pick<SandboxProvider, 'acquire' | 'importBundle' | 'readFile' | 'writeFile' | 'exec'
  | 'exportCandidate' | 'release' | 'reconcile'>;

// Control-plane policy alone is insufficient. Use one public HTTPS TCP endpoint, without sending data.
// A missing tool, local socket failure or unrelated error is not evidence of a blocked connection.
const outboundCheck = [
  'import errno,socket,sys',
  'with socket.socket() as s:',
  '    s.settimeout(3)',
  '    try: result = s.connect_ex(("1.1.1.1",443))',
  '    except TimeoutError: result = errno.ETIMEDOUT',
  '    blocked = result in (errno.EPERM,errno.EACCES,errno.ENETUNREACH,errno.EHOSTUNREACH,errno.ETIMEDOUT,errno.EAGAIN)',
  '    if not blocked: sys.exit(1)',
  '    print("blocked")',
].join('\n');

/** Only generated seed data is uploaded. No workplace checkout, model credentials or raw provider responses. */
export async function runKsadkProbe(provider: Provider): Promise<ProbeCheck[]> {
  const checks: ProbeCheck[] = [];
  const check = async (id: string, run: () => Promise<boolean>) => {
    const passed = await run().catch(() => false);
    checks.push({ id, passed });
    return passed;
  };
  let handle: Awaited<ReturnType<Provider['acquire']>> | undefined;
  await check('isolated_work_instance', async () => {
    handle = await provider.acquire({ taskId: 'probe', employeeId: 'probe', purpose: 'work', epoch: 1, egress: [],
      limits: { ...SANDBOX_LIMITS, wallMs: 180_000 } });
    return await provider.reconcile(handle.remoteRef) === 'alive';
  });
  if (!handle) return checks;
  const { sandboxId, remoteRef } = handle;
  const run = async (argv: string[]) => {
    let stdout = '';
    let stderr = '';
    const result = await provider.exec(sandboxId, { argv, cwd: '.', readOnly: false, timeoutMs: 12_000 }, chunk => {
      if (chunk.stream === 'stdout') stdout += chunk.text;
      if (chunk.stream === 'stderr') stderr += chunk.text;
    });
    return { ...result, stdout, stderr };
  };
  let dir: string | undefined;
  try {
    if (!checks[0]!.passed) return checks;
    dir = mkdtempSync(join(tmpdir(), 'starmate-ksadk-'));
    const home = join(dir, 'home');
    mkdirSync(home);
    const seed = ensureSeedRepo(join(dir, 'seed'));
    const baseline = exportBundle(seed.path, home, dir, seed.sha);
    if (!await check('fixed_bundle_checkout', async () => {
      await provider.importBundle(sandboxId, baseline.path, baseline.digest, seed.sha);
      const head = await run(['git', 'rev-parse', 'HEAD']);
      return head.status === 'exited' && head.exitCode === 0 && head.stdout.trim() === seed.sha;
    })) return checks;
    if (!await check('outbound_https_tcp_blocked', async () => {
      const result = await run(['python3', '-c', outboundCheck]);
      return result.status === 'exited' && result.exitCode === 0 && result.stdout.trim() === 'blocked';
    })) return checks;
    await check('stdout_stderr_exit_status', async () => {
      const result = await run(['/bin/sh', '-c', 'printf probe-out; printf probe-err >&2; exit 17']);
      return result.status === 'exited' && result.exitCode === 17 && result.stdout === 'probe-out' && result.stderr === 'probe-err';
    });
    const value = randomUUID() + '\n';
    if (!await check('workspace_write_and_read', async () => {
      await provider.writeFile(sandboxId, 'probe.txt', value);
      const file = await provider.readFile(sandboxId, 'probe.txt');
      return file.text === value && !file.truncated;
    })) return checks;
    await check('verified_candidate_transfer', async () => {
      if ((await run(['git', 'add', 'probe.txt'])).exitCode !== 0 ||
        (await run(['git', '-c', 'user.name=starmate', '-c', 'user.email=starmate@localhost', 'commit', '-qm', 'probe'])).exitCode !== 0) return false;
      const candidate = await provider.exportCandidate(sandboxId, seed.sha);
      const sha = importCandidate({ path: candidate.bundlePath, digest: candidate.digest, cwd: seed.path, home, expectedCurrent: seed.sha });
      return sha === candidate.headSha && sha !== seed.sha && readFileSync(join(seed.path, 'probe.txt'), 'utf8') === value;
    });
  } catch { checks.push({ id: 'seed_workspace', passed: false }); }
  finally {
    await check('instance_deletion_confirmed', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        if ((await provider.release(sandboxId)).confirmed && await provider.reconcile(remoteRef) === 'gone') return true;
        await delay(500);
      }
      return false;
    });
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return checks;
}
