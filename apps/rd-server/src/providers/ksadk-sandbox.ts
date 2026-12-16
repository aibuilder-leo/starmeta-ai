import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sandbox, SandboxInfo } from 'e2b';
import { contentHash } from '../runtime-files';
import { E2bCompatibleSandboxProvider, E2bSandboxError, shellQuote } from './e2b-sandbox';
import { inspectKsadkConfiguration } from './ksadk-config';
import type { PodSandboxProvider } from './pod-sandbox';
import type { SandboxAcquireRequest, SandboxCandidate, SandboxDescription, SandboxReconcileState } from './sandbox';

const maxBundleBytes = 32 * 1024 * 1024;
const maxOutputBytes = 4 * 1024 * 1024;
const gitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const leasePattern = /^ksadk_([a-f0-9-]{36})_([A-Za-z0-9_-]{1,128})$/;
const invalid = () => new E2bSandboxError('e2b_rejected', 'KSADK 沙箱配置或实例校验失败');
const unavailable = () => new E2bSandboxError('e2b_unknown_outcome', 'KSADK 沙箱请求结果不明');

function configuration(env: NodeJS.ProcessEnv) {
  const template = env.KSADK_SANDBOX_TEMPLATE_ID?.trim() || env.KSADK_SKILL_RUNTIME_TEMPLATE_ID?.trim();
  const timeout = Number(env.KSADK_SANDBOX_TIMEOUT ?? env.KSADK_SKILL_RUNTIME_TIMEOUT ?? 900);
  const source = env.KSADK_TRAFFIC_SOURCE || 'agentkit';
  if (!inspectKsadkConfiguration(env).configurationComplete || !env.E2B_DOMAIN || !template || template.length > 256 ||
    !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 3600 || !/^[\x20-\x7e]{1,128}$/.test(source) ||
    env.E2B_SANDBOX_URL || env.E2B_DEBUG || env.E2B_ACCESS_TOKEN) throw invalid();
  return {
    template, timeout,
    connection: {
      apiUrl: new URL(env.E2B_API_URL!).origin, apiKey: env.E2B_API_KEY!.trim(), domain: env.E2B_DOMAIN,
      debug: false, retries: 0, httpVersion: '2' as const, requestTimeoutMs: 30_000,
      headers: { 'X-Traffic-Source': source.trim() || 'agentkit' },
    },
  };
}

// Loading the SDK is opt-in. Its instance URL override can redirect envd independently of the manager.
async function loadSdk() {
  if (process.env.E2B_SANDBOX_URL || process.env.E2B_DEBUG || process.env.E2B_ACCESS_TOKEN) throw invalid();
  return import('e2b');
}

function validLease(info: SandboxInfo, timeoutMs: number) {
  const start = info.startedAt.getTime();
  const end = info.endAt.getTime();
  const now = Date.now();
  // Older compatible managers can omit lifecycle. The actual start and expiry are always required.
  return start <= now && end > now && end - start <= timeoutMs &&
    (!info.lifecycle || (info.lifecycle.onTimeout === 'kill' && info.lifecycle.autoResume !== true));
}

/** Native envd RPC. Reuse the gateway's repository guards, never its JSON /commands transport. */
export class KsadkSandboxProvider extends E2bCompatibleSandboxProvider {
  override readonly id = 'ksadk-e2b' as const;
  protected override readonly workspace = '/tmp/starmate-work';
  private readonly instances = new Map<string, Sandbox>();
  private readonly candidates = new Map<string, string>();

  constructor(private readonly config: ReturnType<typeof configuration>, readonly verificationProvider?: PodSandboxProvider) {
    super({ apiUrl: config.connection.apiUrl, apiKey: config.connection.apiKey, templateId: config.template });
  }

  override describe(): SandboxDescription {
    return { id: this.id, version: 'ksadk-sdk-v1', isolation: 'e2b', network: 'none',
      limits: { wallMs: this.config.timeout * 1000, memoryMb: 4096, cpus: 2 } };
  }

  override async acquire(req: SandboxAcquireRequest) {
    if (!this.health().available) throw new E2bSandboxError('e2b_unavailable', 'KSADK 沙箱未获准入');
    if (req.purpose !== 'work' || req.egress.length) throw new E2bSandboxError('e2b_not_supported', 'KSADK 仅支持断网工作沙箱');
    const { connection, template, timeout } = this.config;
    const timeoutMs = Math.min(timeout, Math.floor(req.limits.wallMs / 1000)) * 1000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) throw invalid();
    const lease = randomUUID();
    const sdk = await loadSdk();
    class Instance extends sdk.Sandbox {
      hasInstanceToken() { return Boolean(this.envdAccessToken && this.envdAccessToken !== connection.apiKey); }
    }
    const instance = await Instance.create(template, {
      ...connection, timeoutMs, allowInternetAccess: false, network: { allowPublicTraffic: false },
      lifecycle: { onTimeout: 'kill', autoResume: false },
      metadata: { starmateLease: lease, purpose: 'work', epoch: String(req.epoch) },
    }).catch(() => { throw unavailable(); });
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(instance.sandboxId)) throw unavailable();
    const id = `ksadk_${lease}_${instance.sandboxId}`;
    try {
      const info = await sdk.Sandbox.getInfo(instance.sandboxId, connection);
      // Some compatible managers issue the dedicated traffic token without echoing the flag.
      const publicTraffic = info.network?.allowPublicTraffic ?? !instance.trafficAccessToken;
      if (!instance.hasInstanceToken() || instance.sandboxDomain !== connection.domain ||
        info.sandboxId !== instance.sandboxId || info.metadata.starmateLease !== lease ||
        info.state !== 'running' || !validLease(info, timeoutMs) || info.volumeMounts?.length ||
        info.allowInternetAccess !== false || info.network?.allowOut?.length || publicTraffic !== false ||
        !(info.cpuCount > 0 && info.cpuCount <= req.limits.cpus && info.memoryMB > 0 && info.memoryMB <= req.limits.memoryMb)) throw invalid();
      this.instances.set(id, instance);
      return { sandboxId: id, remoteRef: id };
    } catch {
      // Use the same ownership check as a restart. A stale or mismatched ID must never be killed.
      if (!(await this.release(id)).confirmed) throw unavailable();
      throw invalid();
    }
  }

  private instance(id: string) {
    const instance = this.instances.get(id);
    if (!instance) throw new E2bSandboxError('e2b_unavailable', '缺少当前沙箱的实例授权');
    return instance;
  }

  protected override async runEnvdShell(id: string, command: string, timeoutMs: number, signal?: AbortSignal) {
    const instance = this.instance(id);
    const sdk = await loadSdk();
    const cancelled = { exitCode: 130, stdout: '', stderr: '' };
    if (signal?.aborted) return cancelled;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw invalid();
    let received = 0;
    const boundOutput = (text: string) => {
      received += Buffer.byteLength(text);
      if (received > maxOutputBytes) throw invalid();
    };
    try {
      let script = '-c ' + shellQuote(command);
      // Large edits exceed execve's single-argument limit. Keep the script outside the repository.
      if (Buffer.byteLength(script) > 96 * 1024) {
        const path = '/tmp/starmate-' + randomUUID() + '.sh';
        await instance.files.write(path, command, { signal, requestTimeoutMs: 30_000 });
        script = path;
      }
      const processHandle = await instance.commands.run(`timeout --kill-after=2s ${timeoutMs / 1000}s /bin/sh ${script}`, {
        background: true, signal, timeoutMs: timeoutMs + 5000, requestTimeoutMs: 30_000, onStdout: boundOutput, onStderr: boundOutput,
      });
      const result = await processHandle.wait().catch(async error => {
        // Disconnecting the RPC alone does not terminate the process in the sandbox.
        if (!(error instanceof sdk.CommandExitError)) await processHandle.kill().catch(() => undefined);
        throw error;
      });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (signal?.aborted) return cancelled;
      if (error instanceof sdk.CommandExitError) return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
      throw unavailable();
    }
  }

  override async importBundle(id: string, path: string, digest: string, checkout: string) {
    const bundle = readFileSync(path);
    if (bundle.length > maxBundleBytes || contentHash(bundle) !== digest || !gitSha.test(checkout)) throw invalid();
    const remote = '/tmp/starmate-' + randomUUID() + '.bundle';
    const bytes = bundle.buffer.slice(bundle.byteOffset, bundle.byteOffset + bundle.byteLength);
    await this.instance(id).files.write(remote, bytes, { requestTimeoutMs: 60_000 }).catch(() => { throw unavailable(); });
    const result = await this.runEnvdShell(id, [
      `printf '%s  %s\\n' ${digest.slice(7)} ${remote} | sha256sum -c --status -`,
      `mkdir -m 700 ${this.workspace}`, `cd ${this.workspace}`,
      'git init -q', 'git config core.hooksPath /dev/null',
      `git fetch -q --no-tags -- ${remote} 'refs/starmate/export/*:refs/starmate/export/*'`,
      `git checkout -q --detach ${checkout}`, 'git rev-parse HEAD',
    ].join(' && '), 120_000);
    if (result.exitCode || result.stdout.trim() !== checkout) throw invalid();
  }

  override async exportCandidate(id: string, baseSha: string): Promise<SandboxCandidate> {
    if (!gitSha.test(baseSha)) throw invalid();
    const ref = 'refs/starmate/export/' + randomUUID();
    const remote = '/tmp/starmate-' + randomUUID() + '.bundle';
    const result = await this.runEnvdShell(id, [
      `cd ${this.workspace}`, `git merge-base --is-ancestor ${baseSha} HEAD`,
      `git update-ref ${ref} HEAD`, `git bundle create ${remote} ${ref} ^${baseSha}`,
      `git rev-parse ${ref}`, `sha256sum < ${remote}`,
    ].join(' && '), 120_000);
    const [headSha, sha] = result.stdout.trim().split(/\s+/);
    if (result.exitCode || !headSha || !gitSha.test(headSha) || !sha || !/^[a-f0-9]{64}$/.test(sha)) throw invalid();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      const stream = await this.instance(id).files.read(remote, { format: 'stream', requestTimeoutMs: 60_000 });
      for await (const part of stream) {
        if ((size += part.byteLength) > maxBundleBytes) throw invalid();
        parts.push(part);
      }
    } catch { throw unavailable(); }
    const bundle = Buffer.concat(parts);
    const digest = contentHash(bundle);
    if (!size || digest !== 'sha256:' + sha) throw invalid();
    const bundlePath = join(tmpdir(), 'starmate-' + randomUUID() + '.bundle');
    this.cleanCandidate(id);
    writeFileSync(bundlePath, bundle, { mode: 0o600, flag: 'wx' });
    this.candidates.set(id, bundlePath);
    return { bundlePath, digest, headSha };
  }

  private cleanCandidate(id: string) {
    const path = this.candidates.get(id);
    if (path) rmSync(path, { force: true });
    this.candidates.delete(id);
  }

  override async release(id: string) {
    this.instances.delete(id);
    this.cleanCandidate(id);
    const state = await this.reconcile(id);
    if (state !== 'alive') return { confirmed: state === 'gone' };
    const sdk = await loadSdk();
    await sdk.Sandbox.kill(leasePattern.exec(id)![2]!, this.config.connection).catch(() => undefined);
    return { confirmed: await this.reconcile(id) === 'gone' };
  }

  override async reconcile(id: string): Promise<SandboxReconcileState> {
    const match = leasePattern.exec(id);
    if (!match) return 'unknown';
    const sdk = await loadSdk();
    try {
      const info = await sdk.Sandbox.getInfo(match[2]!, this.config.connection);
      return info.sandboxId === match[2] && info.metadata.starmateLease === match[1] ? 'alive' : 'unknown';
    } catch (error) {
      return error instanceof sdk.SandboxNotFoundError ? 'gone' : 'unknown';
    }
  }
}

export function ksadkSandboxFromEnv(env: NodeJS.ProcessEnv, pod?: PodSandboxProvider) {
  if (env.STARMATE_KSADK_SANDBOX_ENABLED !== '1' || env.STARMATE_K8S_SANDBOX_REQUIRED === '1') return undefined;
  const provider = new KsadkSandboxProvider(configuration(env), pod);
  if (env.STARMATE_PROVIDER_PROBE_AUTHORIZED === '1') provider.setAdmission({ available: true });
  return provider;
}
