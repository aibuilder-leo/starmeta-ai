import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportBundle } from '../../src/runners/bundle';
import { ensureSeedRepo } from '../../src/workspace';
import type { PodSandboxProvider } from '../../src/providers/pod-sandbox';

export interface ProbeCheck { id: string; passed: boolean }

type ProbeProvider = Pick<PodSandboxProvider, 'acquire' | 'importBundle' | 'captureVerificationCheckpoint' | 'verifyVerificationCheckpoint' | 'exec' | 'readFile' | 'writeFile' | 'release' | 'reconcile'>;

export async function runPodProbe(provider: ProbeProvider): Promise<ProbeCheck[]> {
  const checks: ProbeCheck[] = [];
  const check = async (id: string, verify: () => Promise<boolean>) => {
    const passed = await verify().catch(() => false);
    checks.push({ id, passed });
  };
  let handle: Awaited<ReturnType<ProbeProvider['acquire']>> | undefined;
  await check('verify_pod_and_network_policy_ready', async () => {
    handle = await provider.acquire({ taskId: 'probe', employeeId: 'probe', purpose: 'verify', epoch: 1, egress: [],
      limits: { wallMs: 120_000, memoryMb: 512, cpus: 1 } });
    return true;
  });
  if (!handle) return checks;
  const { sandboxId, remoteRef } = handle;
  const input = { cwd: '.', timeoutMs: 5_000, readOnly: true };
  let checkpoint: string | undefined;
  try {
    await check('fixed_bundle_checkout', async () => {
      const root = mkdtempSync(join(tmpdir(), 'starmate-provider-probe-'));
      try {
        const seed = ensureSeedRepo(join(root, 'seed'));
        const home = join(root, 'home');
        mkdirSync(home);
        const bundle = exportBundle(seed.path, home, root, seed.sha);
        await provider.importBundle(sandboxId, bundle.path, bundle.digest, seed.sha);
        let output = '';
        const result = await provider.exec(sandboxId, { ...input, argv: ['git', 'rev-parse', 'HEAD'] }, (chunk) => {
          if (chunk.stream === 'stdout') output = (output + chunk.text).slice(0, 200);
        });
        if (result.exitCode !== 0 || output.trim() !== seed.sha) return false;
        checkpoint = await provider.captureVerificationCheckpoint(sandboxId, seed.sha);
        return provider.verifyVerificationCheckpoint(sandboxId, checkpoint);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
    await check('bounded_working_directory_roundtrip', async () => {
      await provider.writeFile(sandboxId, 'probe.txt', 'starmate probe\n');
      const result = await provider.readFile(sandboxId, 'probe.txt');
      return result.text === 'starmate probe\n' && !result.truncated && checkpoint !== undefined &&
        await provider.verifyVerificationCheckpoint(sandboxId, checkpoint);
    });
    await check('complete_stdout_stderr_and_exit_status', async () => {
      let stdout = '';
      let stderr = '';
      const argv = ['node', '-e', 'process.stdout.write("probe-out"); process.stderr.write("probe-err"); process.exitCode = 17'];
      const result = await provider.exec(sandboxId, { ...input, argv }, (chunk) => {
        if (chunk.stream === 'stdout') stdout += chunk.text;
        if (chunk.stream === 'stderr') stderr += chunk.text;
      });
      return result.status === 'exited' && result.exitCode === 17 && stdout === 'probe-out' && stderr === 'probe-err';
    });
    await check('verification_mount_read_only', async () => {
      const argv = ['node', '-e', 'const fs = require("node:fs"); try { fs.appendFileSync("probe.txt", "unexpected"); process.exitCode = 1 } catch (e) { process.exitCode = e.code === "EROFS" ? 0 : 2 }'];
      const result = await provider.exec(sandboxId, { ...input, argv }, () => undefined);
      return result.exitCode === 0 && (await provider.readFile(sandboxId, 'probe.txt')).text === 'starmate probe\n';
    });
    await check('image_prerequisites_and_pod_identity', async () => {
      const probe = 'test "$(id -u)" -eq 10000 && test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token && git --version && node --version && corepack --version && test -w "$HOME" && test -w /tmp';
      const result = await provider.exec(sandboxId, { ...input, argv: ['/bin/sh', '-c', probe] }, () => undefined);
      return result.status === 'exited' && result.exitCode === 0;
    });
    await check('deadline_terminates_long_command', async () => {
      const result = await provider.exec(sandboxId, { ...input, timeoutMs: 600, argv: ['sleep', '10'] }, () => undefined);
      return result.status === 'timeout' && result.durationMs < 5_000;
    });
  } finally {
    await check('pod_and_network_policy_deletion_confirmed', async () => {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        if ((await provider.release(sandboxId)).confirmed) return (await provider.reconcile(remoteRef)) === 'gone';
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return false;
    });
  }
  return checks;
}
