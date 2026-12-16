import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandExitError, SandboxNotFoundError } from 'e2b';
import type * as E2bSdk from 'e2b';
import { runKsadkProbe } from '../scripts/provider-probe/ksadk';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { releaseSandboxWithProvider } from '../src/control-plane/sandboxes';
import type { SandboxRow } from '../src/v3-store';
import { ksadkSandboxFromEnv } from '../src/providers/ksadk-sandbox';
import { PodSandboxProvider } from '../src/providers/pod-sandbox';
import { SANDBOX_LIMITS } from '../src/providers/sandbox';
import { contentHash } from '../src/runtime-files';
import { gitOk } from '../src/git';
import { exportBundle, importCandidate, initializeFromBundle } from '../src/runners/bundle';
import { ensureSeedRepo } from '../src/workspace';

const transport = vi.hoisted(() => ({
  create: vi.fn(), info: vi.fn(), kill: vi.fn(), command: vi.fn(), write: vi.fn(), read: vi.fn(),
}));

vi.mock('e2b', async importOriginal => {
  const sdk = await importOriginal<typeof E2bSdk>();
  class Sandbox {
    static getInfo = transport.info;
    static kill = transport.kill;
    static async create(template: string, options: object) {
      return Object.assign(new this(), await transport.create(template, options));
    }
    commands = { run: async (...args: unknown[]) => ({ wait: () => transport.command(...args), kill: async () => true }) };
    files = { write: transport.write, read: transport.read };
  }
  return { ...sdk, Sandbox };
});

const env = {
  E2B_API_URL: 'https://manager.example.invalid', E2B_DOMAIN: 'instance.example.invalid', E2B_API_KEY: 'management-only',
  KSADK_SANDBOX_TEMPLATE_ID: 'work', KSADK_SANDBOX_ALLOW_INTERNET_ACCESS: 'false',
  STARMATE_KSADK_SANDBOX_ENABLED: '1', STARMATE_PROVIDER_PROBE_AUTHORIZED: '1',
};
const acquire = { taskId: 'work', employeeId: 'employee', purpose: 'work' as const, epoch: 1, egress: [], limits: SANDBOX_LIMITS };
const request = { argv: ['true'], readOnly: false, timeoutMs: 1000, cwd: '.' };
const success = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const instance = { sandboxId: 'demo', sandboxDomain: env.E2B_DOMAIN, envdAccessToken: 'instance-only' };
const info = () => {
  const options = transport.create.mock.calls.at(-1)?.[1];
  const startedAt = new Date();
  return { sandboxId: instance.sandboxId, state: 'running', allowInternetAccess: false, network: { allowPublicTraffic: false },
    startedAt, endAt: new Date(startedAt.getTime() + options.timeoutMs), lifecycle: { onTimeout: 'kill', autoResume: false },
    metadata: options.metadata, memoryMB: 1024, cpuCount: 1 };
};
const newPod = () => new PodSandboxProvider({ apiServerUrl: 'https://api.example.invalid', namespace: 'test', serviceAccount: 'sa',
  token: 'fixture', image: 'example.invalid/task@sha256:' + 'a'.repeat(64), nodeSelector: { name: 'fixture' } });

describe('KSADK native work sandbox', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    for (const key of ['E2B_DEBUG', 'E2B_SANDBOX_URL', 'E2B_ACCESS_TOKEN']) vi.stubEnv(key, undefined);
    transport.create.mockResolvedValue(instance);
    transport.info.mockImplementation(async () => info());
    transport.kill.mockImplementation(async () => {
      transport.info.mockRejectedValue(new SandboxNotFoundError('gone'));
      return true;
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('requires explicit selection, complete connection, offline policy and admission', async () => {
    expect(ksadkSandboxFromEnv({ ...env, STARMATE_KSADK_SANDBOX_ENABLED: undefined })).toBeUndefined();
    expect(ksadkSandboxFromEnv({ ...env, STARMATE_K8S_SANDBOX_REQUIRED: '1' })).toBeUndefined();
    for (const changes of [{ E2B_API_URL: 'https://manager.example.invalid/path' }, { E2B_DOMAIN: undefined },
      { E2B_SANDBOX_URL: 'https://other.invalid' }, { KSADK_SANDBOX_ALLOW_INTERNET_ACCESS: 'true' },
      { KSADK_SANDBOX_TIMEOUT: '0' }, { KSADK_TRAFFIC_SOURCE: 'test\n' }]) {
      expect(() => ksadkSandboxFromEnv({ ...env, ...changes })).toThrow(/KSADK/);
    }
    const disabled = ksadkSandboxFromEnv({ ...env, STARMATE_PROVIDER_PROBE_AUTHORIZED: undefined })!;
    await expect(disabled.acquire(acquire)).rejects.toMatchObject({ code: 'e2b_unavailable' });
    const provider = ksadkSandboxFromEnv(env)!;
    await expect(provider.acquire({ ...acquire, purpose: 'verify' })).rejects.toMatchObject({ code: 'e2b_not_supported' });
    await expect(provider.acquire({ ...acquire, egress: ['example.invalid'] })).rejects.toMatchObject({ code: 'e2b_not_supported' });
    vi.stubEnv('E2B_SANDBOX_URL', 'https://other.invalid');
    await expect(provider.acquire(acquire)).rejects.toThrow();
    expect(transport.create).not.toHaveBeenCalled();
  });

  it('preserves independent Pod admission and confines SDK events and command errors', async () => {
    const pod = newPod();
    const provider = ksadkSandboxFromEnv(env, pod)!;
    expect(provider.health('verify').available).toBe(false);
    expect(provider.verificationProvider?.health().available).toBe(false);
    pod.setAdmission({ available: true });
    expect(provider.verificationProvider?.health().available).toBe(true);
    const { sandboxId } = await provider.acquire(acquire);
    expect(transport.create).toHaveBeenCalledWith('work', expect.objectContaining({
      allowInternetAccess: false, apiUrl: env.E2B_API_URL, apiKey: env.E2B_API_KEY, domain: env.E2B_DOMAIN,
      network: { allowPublicTraffic: false }, lifecycle: { onTimeout: 'kill', autoResume: false },
      headers: { 'X-Traffic-Source': 'agentkit' }, timeoutMs: 900_000, retries: 0,
    }));
    await expect(provider.exec(sandboxId, { ...request, readOnly: true }, () => {})).rejects.toMatchObject({ code: 'e2b_not_supported' });
    await expect(provider.readFile(sandboxId, '../x')).rejects.toMatchObject({ code: 'e2b_rejected' });
    expect(transport.command).not.toHaveBeenCalled();
    transport.command.mockRejectedValueOnce(new CommandExitError({ stdout: 'out', stderr: 'err', exitCode: 17 }));
    const chunks: string[] = [];
    expect(await provider.exec(sandboxId, request, chunk => chunks.push(chunk.text))).toMatchObject({ status: 'exited', exitCode: 17 });
    expect(chunks).toEqual(['out', 'err']);
    expect(JSON.stringify(transport.command.mock.calls)).not.toContain(env.E2B_API_KEY);
    transport.command.mockRejectedValueOnce(new Error(env.E2B_API_KEY));
    await expect(provider.exec(sandboxId, request, () => {})).rejects.toThrow(/^KSADK 沙箱请求结果不明$/);
    expect((await provider.release(sandboxId)).confirmed).toBe(true);
    await expect(provider.writeFile(sandboxId, 'x', 'data')).rejects.toMatchObject({ code: 'e2b_unavailable' });
  });

  it.each([
    { allowInternetAccess: true },
    { network: { allowPublicTraffic: true } },
    { network: undefined },
    { network: { allowPublicTraffic: false, allowOut: ['example.invalid'] } },
    { volumeMounts: [{ name: 'shared', path: '/mnt/shared' }] },
    { lifecycle: { onTimeout: 'pause', autoResume: false } },
    { lifecycle: { onTimeout: 'kill', autoResume: true } },
    { startedAt: new Date(0), endAt: new Date(1000) },
    { startedAt: new Date(NaN) },
    { endAt: new Date(NaN) },
    { endAt: new Date(Date.now() + 3_600_000) },
  ])('closes unsafe instances before a repository can be sent (%#)', async overrides => {
    const provider = ksadkSandboxFromEnv(env)!;
    transport.info.mockImplementationOnce(async () => ({ ...info(), ...overrides }));
    await expect(provider.acquire(acquire)).rejects.toMatchObject({ code: 'e2b_rejected' });
    expect(transport.kill).toHaveBeenCalledTimes(1);
    expect(transport.write).not.toHaveBeenCalled();
    expect(transport.command).not.toHaveBeenCalled();
  });

  it('accepts an older lease response with explicit expiry and a private traffic token', async () => {
    const provider = ksadkSandboxFromEnv(env)!;
    transport.create.mockResolvedValueOnce({ ...instance, trafficAccessToken: 'private-traffic' });
    transport.info.mockImplementationOnce(async () => ({ ...info(), lifecycle: undefined, network: undefined }));
    const { sandboxId } = await provider.acquire({ ...acquire, limits: { ...SANDBOX_LIMITS, wallMs: 180_250 } });
    expect(transport.create).toHaveBeenCalledWith('work', expect.objectContaining({ timeoutMs: 180_000 }));
    expect((await provider.release(sandboxId)).confirmed).toBe(true);
  });

  it('never deletes an unrelated instance when creation returns a stale handle', async () => {
    transport.info.mockImplementation(async () => ({ ...info(), metadata: { starmateLease: 'unrelated' } }));
    await expect(ksadkSandboxFromEnv(env)!.acquire(acquire)).rejects.toMatchObject({ code: 'e2b_unknown_outcome' });
    expect(transport.kill).not.toHaveBeenCalled();
    expect(transport.write).not.toHaveBeenCalled();
  });

  it('does not kill a recycled ID or report a missing confirmation as a successful release', async () => {
    const { sandboxId } = await ksadkSandboxFromEnv(env)!.acquire(acquire);
    const restarted = ksadkSandboxFromEnv(env)!;
    transport.info.mockResolvedValueOnce({ ...info(), metadata: {} });
    expect(await restarted.release(sandboxId)).toEqual({ confirmed: false });
    expect(transport.kill).not.toHaveBeenCalled();
    transport.kill.mockResolvedValueOnce(true);
    expect(await restarted.release(sandboxId)).toEqual({ confirmed: false });
    expect(await restarted.reconcile('starmate-sbx-foreign')).toBe('unknown');
    expect(await restarted.release(sandboxId)).toEqual({ confirmed: true });
  });

  it('routes a stored verifier to Pod and keeps a KSADK work lease unconfirmed on rollback', async () => {
    const pod = newPod();
    const release = vi.spyOn(pod, 'release').mockResolvedValue({ confirmed: true });
    const provider = ksadkSandboxFromEnv(env, pod)!;
    const updateSandbox = vi.fn();
    const deps = { store: { v3: { updateSandbox }, getTask: () => undefined }, sandboxReleaseRetries: new Map() } as unknown as ControlPlaneDeps;
    const box = { id: 'sbx_verify', remote_ref: 'pod', provider: pod.id } as SandboxRow;
    await releaseSandboxWithProvider(deps, provider, box);
    expect(release).toHaveBeenCalledWith('sbx_verify');
    expect(updateSandbox).toHaveBeenLastCalledWith('sbx_verify', expect.objectContaining({ state: 'released' }));
    await releaseSandboxWithProvider(deps, pod, { ...box, id: 'work', provider: provider.id });
    expect(release).toHaveBeenCalledTimes(1);
    expect(updateSandbox).toHaveBeenLastCalledWith('work', { state: 'release_unconfirmed' });
    expect(deps.sandboxReleaseRetries.has('work')).toBe(true);
  });

  it('keeps a failed real probe distinct from a successful cleanup', async () => {
    transport.write.mockRejectedValue(new Error(env.E2B_API_KEY));
    const result = await runKsadkProbe(ksadkSandboxFromEnv(env)!);
    expect(result).toEqual([
      { id: 'isolated_work_instance', passed: true },
      { id: 'fixed_bundle_checkout', passed: false },
      { id: 'instance_deletion_confirmed', passed: true },
    ]);
    expect(JSON.stringify(result)).not.toContain(env.E2B_API_KEY);
  });

  it('immediately releases the probe instance if outbound traffic is possible', async () => {
    const provider = ksadkSandboxFromEnv(env)!;
    vi.spyOn(provider, 'importBundle').mockImplementation(async (_id, _path, _digest, sha) => {
      transport.command.mockResolvedValueOnce(success(sha));
      transport.command.mockRejectedValueOnce(new CommandExitError({ exitCode: 1, stdout: '', stderr: '' }));
    });
    expect(await runKsadkProbe(provider)).toEqual([
      { id: 'isolated_work_instance', passed: true },
      { id: 'fixed_bundle_checkout', passed: true },
      { id: 'outbound_https_tcp_blocked', passed: false },
      { id: 'instance_deletion_confirmed', passed: true },
    ]);
    expect(transport.command).toHaveBeenCalledTimes(2);
    expect(transport.create).toHaveBeenCalledTimes(1);
    expect(transport.kill).toHaveBeenCalledTimes(1);
    expect(transport.write).not.toHaveBeenCalled();
  });

  it('checks both directions of the Git bundle transfer using a genuine generated candidate', async () => {
    const provider = ksadkSandboxFromEnv(env)!;
    const { sandboxId } = await provider.acquire(acquire);
    const dir = mkdtempSync(join(tmpdir(), 'ksadk-bundle-test-'));
    try {
      const seed = ensureSeedRepo(join(dir, 'seed'));
      const home = join(dir, 'seed-home');
      const baseline = exportBundle(seed.path, home, dir, seed.sha);
      await expect(provider.importBundle(sandboxId, baseline.path, 'wrong', seed.sha)).rejects.toThrow();
      expect(transport.write).not.toHaveBeenCalled();
      const cwd = join(dir, 'remote');
      transport.write.mockImplementation(async (_path, bytes: ArrayBuffer) => {
        const path = join(dir, 'uploaded.bundle');
        writeFileSync(path, Buffer.from(bytes));
        initializeFromBundle({ path, digest: baseline.digest, cwd, home, expectedHead: seed.sha });
      });
      transport.command.mockResolvedValueOnce(success(seed.sha));
      await provider.importBundle(sandboxId, baseline.path, baseline.digest, seed.sha);
      writeFileSync(join(cwd, 'probe.txt'), 'data');
      gitOk(cwd, ['add', '.'], home);
      gitOk(cwd, ['commit', '-m', 'candidate'], home);
      const head = gitOk(cwd, ['rev-parse', 'HEAD'], home);
      transport.command.mockImplementation(async (command: string) => {
        const ref = /refs\/starmate\/export\/[a-f0-9-]{36}/.exec(command)?.[0];
        if (!ref) throw new Error('missing export ref');
        gitOk(cwd, ['update-ref', ref, head], home);
        const path = join(dir, 'generated.bundle');
        gitOk(cwd, ['bundle', 'create', path, ref, '^' + seed.sha], home);
        const bytes = readFileSync(path);
        transport.read.mockResolvedValueOnce(new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }));
        return success(head + '\n' + contentHash(bytes).slice(7) + '  -\n');
      });
      const candidate = await provider.exportCandidate(sandboxId, seed.sha);
      expect(importCandidate({ path: candidate.bundlePath, digest: candidate.digest, cwd: seed.path, home, expectedCurrent: seed.sha })).toBe(head);
      expect(readFileSync(join(seed.path, 'probe.txt'), 'utf8')).toBe('data');
      expect((await provider.release(sandboxId)).confirmed).toBe(true);
      expect(existsSync(candidate.bundlePath)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
