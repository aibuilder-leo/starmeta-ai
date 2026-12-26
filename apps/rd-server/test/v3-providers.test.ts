import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProjectSystem, SystemLoginState } from '@starmeta-ai/contracts/rd';
import {
  PodSandboxProvider, buildNetworkPolicy, buildPodManifest, createWebSocketPodExecChannel, podToolCommand, podSandboxFromEnv, sandboxLabels,
  type PodExecChannel,
} from '../src/providers/pod-sandbox';
import {
  AgentkitBrowserProvider, AgentkitWorkstationProvider, type AgentkitDeploymentClient, type ComputerBrokerClient,
} from '../src/providers/agentkit-workstation';
import { E2bCompatibleSandboxProvider, e2bSandboxFromEnv } from '../src/providers/e2b-sandbox';
import { inspectKsadkConfiguration } from '../scripts/ksadk-preflight';

/**
 * V13 提供方回归：全部用注入的 fetch / exec / 客户端，**不连接真实集群、AgentKit 或 E2B**。
 * 只证明“发出去的请求与拒绝边界”，真实环境准入由 `scripts/provider-probe/` 在授权后运行。
 */

const image = `registry.example.com/starmate/sandbox@sha256:${'a'.repeat(64)}`;
const limits = { wallMs: 3_600_000, memoryMb: 4096, cpus: 2 };
const system: ProjectSystem = {
  id: 'sys_1', projectId: 'prj_demo', kind: 'monitor', name: '监控', url: 'https://monitor.example.com/dashboard',
  environment: 'staging', accountLabel: 'readonly', howTo: '打开', readOnlyConfirmed: true,
} as unknown as ProjectSystem;

interface Call { method: string; url: string; body?: unknown }

/** 录制用的 Kubernetes API：只在内存里模拟 Pod/网络策略的创建、读取与删除。 */
function fakeKubernetes(options: { runningAfter?: number; releaseConfirmed?: boolean } = {}) {
  const calls: Call[] = [];
  const pods = new Map<string, { phase: string; polls: number }>();
  const policies = new Set<string>();
  const runningAfter = options.runningAfter ?? 0;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init.method ?? 'GET';
    calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/pods') && method === 'POST') {
      const name = (JSON.parse(String(init.body)) as { metadata: { name: string } }).metadata.name;
      pods.set(name, { phase: 'Pending', polls: 0 });
      return json({ metadata: { name } }, 201);
    }
    if (url.endsWith('/networkpolicies') && method === 'POST') {
      const name = (JSON.parse(String(init.body)) as { metadata: { name: string } }).metadata.name;
      policies.add(name);
      return json({ metadata: { name } }, 201);
    }
    const policyMatch = /\/networkpolicies\/([^/?]+)$/.exec(url);
    if (policyMatch) {
      const name = decodeURIComponent(policyMatch[1]!);
      if (method === 'DELETE') { policies.delete(name); return json({}, 200); }
      return policies.has(name) ? json({ metadata: { name } }) : json({}, 404);
    }
    const podMatch = /\/pods\/([^/?]+)$/.exec(url);
    if (podMatch) {
      const name = decodeURIComponent(podMatch[1]!);
      const pod = pods.get(name);
      if (method === 'DELETE') { pods.delete(name); return json({}, 200); }
      if (!pod) return json({ error: 'not_found' }, 404);
      pod.polls += 1;
      if (pod.polls > runningAfter) pod.phase = 'Running';
      return json({ metadata: { name }, status: { phase: pod.phase } });
    }
    if (url.includes('/pods?')) {
      return json({ items: [...pods.entries()].map(([name, pod]) => ({ metadata: { name, labels: { 'starmate.io/sandbox': name, 'starmate.io/task': 'tsk_1', 'starmate.io/purpose': 'work' } }, status: { phase: pod.phase } })) });
    }
    return json({ error: 'unexpected' }, 500);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, policies, pods, releaseConfirmed: options.releaseConfirmed };
}

function fakeExec(script: (command: string) => { exitCode?: number | null; stdout?: string; stderr?: string } = () => ({})): PodExecChannel & { commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    async exec(_pod, _container, command, opts) {
      const joined = command.join(' ');
      commands.push(joined);
      const result = script(joined);
      if (result.stdout) opts.onStdout?.(result.stdout);
      if (result.stderr) opts.onStderr?.(result.stderr);
      return { exitCode: result.exitCode ?? 0 };
    },
  };
}

function provider(options: { fetchImpl?: typeof fetch; execChannel?: PodExecChannel; pollIntervalMs?: number } = {}) {
  return new PodSandboxProvider({
    apiServerUrl: 'https://k8s.example.com', token: 'SERVICE_ACCOUNT_TOKEN', namespace: 'starmate-sandbox',
    image, serviceAccount: 'starmate-sandbox', ...options,
  });
}

describe('V13a Pod 沙箱提供方（合成运行时）', () => {
  it('未运行准入探针时不可用，描述写明容器隔离（不写虚拟机隔离）', () => {
    const sandbox = provider();
    expect(sandbox.health()).toEqual({ available: false, reason: 'admission_probe_not_run' });
    expect(sandbox.describe()).toMatchObject({ id: 'agentkit-e2b', isolation: 'container-shared-kernel', network: 'allowlist' });
    sandbox.setAdmission({ available: true, checks: [{ id: 'psa_restricted', passed: true }] });
    expect(sandbox.health()).toEqual({ available: true });
  });

  it('Pod 清单固定安全基线，不接受外部覆盖', () => {
    const manifest = buildPodManifest({ sandboxId: 'sbx_1', taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 2, image,
      serviceAccount: 'starmate-sandbox', limits, nodeSelector: { pool: 'sandbox' } });
    const spec = manifest.spec as unknown as Record<string, unknown>;
    const container = (spec.containers as Array<Record<string, unknown>>)[0]!;
    const security = container.securityContext as Record<string, unknown>;
    expect(spec).toMatchObject({ restartPolicy: 'Never', terminationGracePeriodSeconds: 5, automountServiceAccountToken: false, hostNetwork: false, hostPID: false, hostIPC: false, serviceAccountName: 'starmate-sandbox' });
    expect(spec.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 10000, seccompProfile: { type: 'RuntimeDefault' } });
    expect(security).toMatchObject({ runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    expect(container.image).toBe(image);
    for (const item of manifest.spec.containers) {
      expect(item.resources.requests).toMatchObject({ 'ephemeral-storage': '2048Mi' });
      expect(item.resources.limits).toMatchObject({ 'ephemeral-storage': '2048Mi' });
      expect(item.env).toContainEqual({ name: 'GIT_CONFIG_VALUE_0', value: '/workspace' });
    }
    // 只有 workspace / tmp / home 三个可写 emptyDir，且不挂宿主机目录与 Secret。
    expect((container.volumeMounts as Array<{ mountPath: string }>).map((mount) => mount.mountPath).sort()).toEqual(['/home/starmate', '/tmp', '/workspace']);
    const volumes = spec.volumes as Array<Record<string, unknown>>;
    expect(volumes.every((volume) => 'emptyDir' in volume)).toBe(true);
    const readonly = manifest.spec.containers.find((item) => item.name === 'verify');
    expect(readonly).toMatchObject({
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      volumeMounts: [
        { name: 'workspace', mountPath: '/workspace', readOnly: true },
        { name: 'verify-tmp', mountPath: '/tmp' },
        { name: 'verify-home', mountPath: '/home/starmate' },
      ],
    });
    expect(volumes).toContainEqual({ name: 'verify-home', emptyDir: { sizeLimit: '256Mi' } });
    expect(JSON.stringify(manifest)).not.toMatch(/secret|hostPath/);
    // 标签用于对账。
    expect(manifest.metadata.labels).toMatchObject(sandboxLabels({ taskId: 'tsk_1', sandboxId: 'sbx_1', purpose: 'work' }));
  });

  it('网络策略默认拒绝出入站，只放行 DNS 与登记的出网地址；空清单即断网', () => {
    const closed = buildNetworkPolicy({ sandboxId: 'sbx_1', taskId: 'tsk_1', purpose: 'work', egress: [] });
    const spec = closed.spec as unknown as Record<string, unknown>;
    expect(spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(spec.ingress).toEqual([]);
    expect((spec.egress as unknown[])).toHaveLength(1);
    const open = buildNetworkPolicy({ sandboxId: 'sbx_2', taskId: 'tsk_1', purpose: 'work', egress: [`${[10, 1, 2, 0].join('.')}/24:8080`] });
    expect((open.spec as unknown as { egress: unknown[] }).egress.length).toBeGreaterThan(1);
    expect(() => buildNetworkPolicy({ sandboxId: 'sbx_2', taskId: 'tsk_1', purpose: 'work', egress: ['gitlab.example.com'] })).toThrow('出网白名单');
  });

  it('keeps file inputs as argv behind the fixed workspace helper and a process deadline', () => {
    const query = 'price $? [value]';
    expect(podToolCommand('/workspace', 'search', [query], 60_000)).toEqual([
      '/usr/bin/timeout', '--kill-after=2s', '60s', '/usr/local/bin/node', '/opt/starmate/workspace-tool.mjs', '/workspace', 'search', query,
    ]);
  });

  it.each(['v4', 'v5'])('frames Pod write and import on WebSocket %s and keeps bytes off the request URL', async (version) => {
    const checkout = 'a'.repeat(40);
    const content = 'synthetic file £\n'.repeat(3000);
    const bundle = Buffer.alloc(90_001, 0xfe);
    const digest = 'sha256:' + createHash('sha256').update(bundle).digest('hex');
    const protocol = `${version}.channel.k8s.io`;
    const calls: Array<{ url: URL; frames: Uint8Array[] }> = [];
    const channel = createWebSocketPodExecChannel({
      apiServerUrl: 'https://k8s.example.com', namespace: 'starmate-sandbox', token: 'sa-token',
      createSocket(url, protocols) {
        expect(protocols).toEqual(['v5.channel.k8s.io', 'v4.channel.k8s.io']);
        const parsed = new URL(url);
        const frames: Uint8Array[] = [];
        calls.push({ url: parsed, frames });
        const listeners: Record<string, (event: { data?: unknown }) => void> = {};
        queueMicrotask(() => {
          listeners.open?.({});
          if (parsed.searchParams.getAll('command').includes('import')) {
            listeners.message?.({ data: Buffer.concat([Buffer.from([1]), Buffer.from(checkout)]) });
          }
          listeners.message?.({ data: Buffer.concat([Buffer.from([3]), Buffer.from('{"status":"Success"}')]) });
          listeners.close?.({});
        });
        return {
          protocol, readyState: 1, send: (frame) => { frames.push(frame); }, close() {},
          addEventListener(type, listener) { listeners[type] = listener; },
        };
      },
    });
    const sandbox = provider({ fetchImpl: fakeKubernetes().fetchImpl, execChannel: channel });
    sandbox.setAdmission({ available: true });
    const { sandboxId } = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    const dir = mkdtempSync(join(tmpdir(), 'starmate-pod-stdin-'));
    try {
      const bundlePath = join(dir, 'synthetic.bundle');
      writeFileSync(bundlePath, bundle);
      await sandbox.writeFile(sandboxId, 'example.txt', content);
      await sandbox.importBundle(sandboxId, bundlePath, digest, checkout);
      await expect(sandbox.writeFile(sandboxId, 'example.txt', '£'.repeat(256 * 1024 + 1)))
        .rejects.toMatchObject({ code: 'pod_sandbox_rejected' });
      const writePayload = Buffer.from(content).toString('base64');
      const importPayload = bundle.toString('base64');
      expect(calls).toHaveLength(2);
      for (const [call, args, payload] of [
        [calls[0]!, ['write', 'example.txt', ''], writePayload],
        [calls[1]!, ['import', checkout, digest], importPayload],
      ] as const) {
        expect(call.url.searchParams.get('stdin')).toBe('true');
        expect(call.url.searchParams.getAll('command').slice(-4)).toEqual([...args, String(payload.length)]);
        expect(call.url.toString()).not.toContain(payload);
        const dataFrames = call.frames.filter((frame) => frame[0] === 0);
        expect(dataFrames.every((frame) => frame.length <= 32_769)).toBe(true);
        expect(Buffer.concat(dataFrames.map((frame) => frame.subarray(1))).toString('ascii')).toBe(payload);
        expect(call.frames.filter((frame) => frame[0] !== 0)).toEqual(version === 'v5' ? [Uint8Array.of(255, 0)] : []);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a bundle over 200 MiB before opening exec and checks fragmented candidate frames', async () => {
    const sha = 'a'.repeat(40);
    const bytes = Buffer.alloc(100_007, 0xab);
    let response = sha + '\n' + bytes.toString('base64');
    let calls = 0;
    const sandbox = provider({ fetchImpl: fakeKubernetes().fetchImpl, execChannel: {
      async exec(_name, _container, _command, opts) {
        calls++;
        for (let i = 0; i < response.length; i += 3051) opts.onStdout?.(response.slice(i, i + 3051));
        return { exitCode: 0 };
      },
    } });
    sandbox.setAdmission({ available: true });
    const { sandboxId } = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    const dir = mkdtempSync(join(tmpdir(), 'starmate-pod-bounds-'));
    try {
      const oversized = join(dir, 'oversized.bundle');
      writeFileSync(oversized, '');
      truncateSync(oversized, 200 * 1024 * 1024 + 1);
      await expect(sandbox.importBundle(sandboxId, oversized, 'unused', sha)).rejects.toThrow('200 MiB');
      expect(calls).toBe(0);
      const candidate = await sandbox.exportCandidate(sandboxId, sha);
      expect(candidate.headSha).toBe(sha);
      expect(candidate.digest).toBe('sha256:' + createHash('sha256').update(bytes).digest('hex'));
      expect(readFileSync(candidate.bundlePath).equals(bytes)).toBe(true);
      for (const invalid of ['bad-head\nYQ==', sha + '\nYQ', sha + '\nYQ==XXXX', sha + '\n####']) {
        response = invalid;
        await expect(sandbox.exportCandidate(sandboxId, sha)).rejects.toThrow();
        expect(existsSync(candidate.bundlePath)).toBe(true);
      }
      await sandbox.release(sandboxId);
      expect(existsSync(candidate.bundlePath)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires v5 for unframed Pod stdin before sending any bytes', async () => {
    const sent: Uint8Array[] = [];
    const channel = createWebSocketPodExecChannel({
      apiServerUrl: 'https://k8s.example.com', namespace: 'starmate-sandbox', token: 'sa-token',
      createSocket(_url, protocols) {
        expect(protocols).toEqual(['v5.channel.k8s.io']);
        return {
          protocol: 'v4.channel.k8s.io', readyState: 1, send(frame) { sent.push(frame); }, close() {},
          addEventListener(type, listener) { if (type === 'open') queueMicrotask(() => listener({})); },
        };
      },
    });
    await expect(channel.exec('pod-1', 'sandbox', ['synthetic-command'], { stdin: 'synthetic input', timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: 'pod_sandbox_unavailable' });
    expect(sent).toHaveLength(0);
  });

  it('reports a missing exit status after sending framed Pod stdin without retrying', async () => {
    let sockets = 0;
    const sent: Uint8Array[] = [];
    const channel = createWebSocketPodExecChannel({
      apiServerUrl: 'https://k8s.example.com', namespace: 'starmate-sandbox', token: 'sa-token',
      createSocket() {
        sockets += 1;
        const listeners: Record<string, (event: { data?: unknown }) => void> = {};
        queueMicrotask(() => { listeners.open?.({}); listeners.close?.({}); });
        return {
          protocol: 'v4.channel.k8s.io', readyState: 1, send(frame) { sent.push(frame); }, close() {},
          addEventListener(type, listener) { listeners[type] = listener; },
        };
      },
    });
    await expect(channel.exec('pod-1', 'sandbox', ['synthetic-helper'], {
      stdin: 'dGVzdA==', stdinLengthFramed: true, timeoutMs: 1000,
    })).rejects.toMatchObject({ code: 'pod_sandbox_unknown_outcome' });
    expect(sent).toHaveLength(1);
    expect(sockets).toBe(1);
  });

  it('创建沙箱：建 Pod + 网络策略并等 Running；镜像必须按摘要固定', async () => {
    const k8s = fakeKubernetes();
    const sandbox = provider({ fetchImpl: k8s.fetchImpl, execChannel: fakeExec() });
    sandbox.setAdmission({ available: true });
    const acquired = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [`${[10, 1, 2, 0].join('.')}/24:8080`], limits });
    expect(acquired.sandboxId).toMatch(/^sbx_/);
    expect(acquired.remoteRef).toMatch(/^starmate-sbx-[a-z0-9-]+$/);
    expect(k8s.policies.size).toBe(1);
    expect(k8s.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname)).toEqual([
      '/apis/networking.k8s.io/v1/namespaces/starmate-sandbox/networkpolicies', '/api/v1/namespaces/starmate-sandbox/pods',
    ]);
    expect(() => new PodSandboxProvider({ apiServerUrl: 'https://k8s.example.com', token: 't', namespace: 'ns', image: 'latest', serviceAccount: 'sa' }))
      .toThrow('沙箱镜像必须按摘要固定');
  });

  it.each(['/networkpolicies', '/pods'])('finishes an in-flight %s write on cancellation without starting another operation', async resource => {
    const cluster = fakeKubernetes();
    const control = new AbortController();
    let postAborted = false;
    const sandbox = provider({ execChannel: fakeExec(), fetchImpl: async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith(resource)) {
        control.abort();
        postAborted = Boolean(init.signal?.aborted);
      }
      return cluster.fetchImpl(url, init);
    } });
    sandbox.setAdmission({ available: true });
    await expect(sandbox.acquire({ taskId: 'trial_cancel-off', employeeId: 'emp_1', purpose: 'verify', epoch: 1,
      egress: [], limits, signal: control.signal, onProvision: () => {} })).rejects.toThrow();
    expect(postAborted).toBe(false);
    expect(cluster.calls.at(-1)?.url.endsWith(resource)).toBe(true);
    expect(cluster.calls.at(-1)?.method).toBe('POST');
  });

  it('records identity before provisioning and reclaims only the matching verification resources', async () => {
    const cluster = fakeKubernetes();
    let provisioned = false;
    const sandbox = provider({ execChannel: fakeExec(), fetchImpl: async (url, init) => {
      expect(provisioned).toBe(true);
      const response = await cluster.fetchImpl(url, init);
      if (!response.ok || init?.method !== 'GET') return response;
      const actual = await response.json() as { metadata: { name: string } };
      const resource = String(url).includes('/pods/') ? '/pods' : '/networkpolicies';
      const create = cluster.calls.find(c => c.url.endsWith(resource) && c.method === 'POST')!.body as { metadata: object };
      return Response.json({ ...actual, metadata: { ...create.metadata, uid: 'sample-' + resource } });
    } });
    sandbox.setAdmission({ available: true });
    const input = { taskId: 'trial_one-off', employeeId: 'emp_1', purpose: 'verify' as const, epoch: 1, egress: [], limits };
    await expect(sandbox.acquire({ ...input, onProvision: () => { throw new Error('persist interrupted'); } })).rejects.toThrow('interrupted');
    expect(cluster.calls).toHaveLength(0);
    const { sandboxId } = await sandbox.acquire({ ...input, onProvision: () => { provisioned = true; } });
    expect(await sandbox.release(sandboxId, 'different-task')).toEqual({ confirmed: false });
    expect(cluster.calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
    expect(await sandbox.release(sandboxId, input.taskId)).toEqual({ confirmed: true });
    expect(cluster.calls.filter(c => c.method === 'DELETE').map(c => c.body)).toEqual([
      { preconditions: { uid: 'sample-/pods' } }, { preconditions: { uid: 'sample-/networkpolicies' } },
    ]);
  });

  it('回收只有回读 404 才算确认；未确认时保持未确认', async () => {
    const k8s = fakeKubernetes();
    const sandbox = provider({ fetchImpl: k8s.fetchImpl, execChannel: fakeExec() });
    sandbox.setAdmission({ available: true });
    const acquired = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    expect(await sandbox.release(acquired.sandboxId)).toEqual({ confirmed: true });
    // 已删除：回读 404 仍然确认。
    expect(await sandbox.reconcile(acquired.remoteRef)).toBe('gone');
  });

  it('waits for terminating Pods before releasing the network policy, and refuses uncertain reads', async () => {
    for (const uncertain of [false, true]) {
      const cluster = fakeKubernetes();
      let deleting = false, reads = 0;
      const sandbox = provider({ pollIntervalMs: 1, fetchImpl: async (url, init) => {
        if (String(url).includes('/pods/')) {
          if (init?.method === 'DELETE') deleting = true;
          else if (deleting && ++reads <= 2)
            return Response.json({ metadata: { deletionTimestamp: new Date().toISOString() } });
          else if (deleting && uncertain) return new Response(null, { status: 503 });
        }
        return cluster.fetchImpl(url, init);
      } });
      sandbox.setAdmission({ available: true });
      const pod = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
      expect(await sandbox.release(pod.sandboxId)).toEqual({ confirmed: !uncertain });
      expect(reads).toBe(3);
      expect(cluster.calls.some(c => c.method === 'DELETE' && c.url.includes('/networkpolicies/'))).toBe(!uncertain);
    }
  });

  it('runs read-only commands in the read-only sidecar on both work and verification Pods', async () => {
    const containers: string[] = [];
    const sandbox = provider({ fetchImpl: fakeKubernetes().fetchImpl, execChannel: { async exec(_pod, container, _args, opts) {
      containers.push(container);
      opts.onStdout?.('stdout');
      opts.onStderr?.('stderr');
      return { exitCode: 17 };
    } } });
    sandbox.setAdmission({ available: true });
    const acquire = (purpose: 'verify' | 'work') => sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose, epoch: 1, egress: [], limits });
    const verify = await acquire('verify');
    const work = await acquire('work');
    const chunks: string[] = [];
    const command = { argv: ['node', '--version'], cwd: '.', timeoutMs: 500, readOnly: true };
    expect(await sandbox.exec(verify.sandboxId, command, (chunk) => chunks.push(chunk.text))).toMatchObject({ exitCode: 17, status: 'exited' });
    expect(await sandbox.exec(work.sandboxId, command, () => {})).toMatchObject({ exitCode: 17, status: 'exited' });
    expect(await sandbox.exec(work.sandboxId, { ...command, readOnly: false }, () => {})).toMatchObject({ exitCode: 17, status: 'exited' });
    expect(containers).toEqual(['verify', 'verify', 'sandbox']);
    expect(chunks).toEqual(['stdout', 'stderr']);
  });

  it('keeps candidate checkpoint calls in the dedicated read-only container', async () => {
    const calls: Array<[string, string]> = [];
    const handle = 'a'.repeat(36) + ':sha256:' + 'b'.repeat(64);
    const sandbox = provider({ fetchImpl: fakeKubernetes().fetchImpl, execChannel: { async exec(_pod, container, argv, opts) {
      const operation = argv[6]!;
      calls.push([container, operation]);
      opts.onStdout?.(operation === 'checkpoint' ? handle : 'mismatch');
      return { exitCode: 0 };
    } } });
    sandbox.setAdmission({ available: true });
    const verify = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'verify', epoch: 1, egress: [], limits });
    const work = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    await expect(sandbox.captureVerificationCheckpoint(work.sandboxId, 'c'.repeat(40))).rejects.toMatchObject({ code: 'pod_sandbox_rejected' });
    await expect(sandbox.verifyVerificationCheckpoint(work.sandboxId, handle)).rejects.toMatchObject({ code: 'pod_sandbox_rejected' });
    const captured = await sandbox.captureVerificationCheckpoint(verify.sandboxId, 'c'.repeat(40));
    expect(captured).toBe(handle);
    expect(await sandbox.verifyVerificationCheckpoint(verify.sandboxId, captured)).toBe(false);
    expect(calls).toEqual([['verify', 'checkpoint'], ['verify', 'verify-checkpoint']]);
  });

  it('超时（退出码 124）标记为 timeout；绝对路径与 .. 被拒绝', async () => {
    const sandbox = provider({ fetchImpl: fakeKubernetes().fetchImpl, execChannel: fakeExec(() => ({ exitCode: 124 })) });
    sandbox.setAdmission({ available: true });
    const acquired = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    expect(await sandbox.exec(acquired.sandboxId, { shell: 'sleep 999', cwd: '.', timeoutMs: 1000, readOnly: false }, () => {}))
      .toMatchObject({ exitCode: 124, status: 'timeout' });
    await expect(sandbox.readFile(acquired.sandboxId, '../host-secret.txt')).rejects.toMatchObject({ code: 'pod_sandbox_rejected' });
    await expect(sandbox.readFile(acquired.sandboxId, '/etc/passwd')).rejects.toMatchObject({ code: 'pod_sandbox_rejected' });
  });

  it('未配置环境变量时不装配提供方（不回退到本机执行）', () => {
    expect(podSandboxFromEnv({})).toBeUndefined();
    expect(e2bSandboxFromEnv({})).toBeUndefined();
    expect(podSandboxFromEnv({ STARMATE_K8S_API_URL: 'https://k8s.example.com', STARMATE_K8S_TOKEN: 't', STARMATE_K8S_SANDBOX_NAMESPACE: 'ns' })).toBeUndefined();
  });

  it('每次请求读取当前投影令牌', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-token-rotation-'));
    const path = join(root, 'token');
    const seen: Array<string | null> = [];
    const sandbox = podSandboxFromEnv({
      STARMATE_K8S_API_URL: 'https://k8s.example.com', STARMATE_K8S_TOKEN_FILE: path,
      STARMATE_K8S_SANDBOX_NAMESPACE: 'starmate-sandbox', STARMATE_K8S_SANDBOX_IMAGE: image,
      STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT: 'starmate-sandbox', STARMATE_K8S_SANDBOX_NODE_SELECTOR: 'dedicated=sandbox',
    }, { fetchImpl: async (_url, init) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return new Response(null, { status: 404 });
    } })!;
    try {
      writeFileSync(path, 'first-fixture-token\n');
      await sandbox.reconcile('fixture-pod');
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(['Bearer first-fixture-token']));
      seen.length = 0;
      writeFileSync(path, 'second-fixture-token\n');
      await sandbox.reconcile('fixture-pod');
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(['Bearer second-fixture-token']));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('V13b AgentKit 工位与浏览器（合成客户端）', () => {
  it('工位 ensure / status / stop 只经部署客户端；底层错误不泄漏地址与令牌', async () => {
    const calls: string[] = [];
    const client: AgentkitDeploymentClient = {
      async createAgent(input) { calls.push(`create:${input.name}`); return { agentId: 'agent_1', remoteRef: 'ws_1', state: 'online' }; },
      async computerStatus() { return { state: 'online', lastSeenAt: '2026-11-13T00:00:00.000Z' }; },
      async deleteAgent() { return { confirmed: true }; },
    };
    const workstation = new AgentkitWorkstationProvider(client);
    expect(await workstation.ensure('emp_1', { name: '阿程', templateId: 'fullstack-engineer', projectIds: ['prj_demo'] }))
      .toEqual({ remoteRef: 'ws_1', state: 'online' });
    expect((await workstation.status('ws_1')).state).toBe('online');
    expect(await workstation.stop('ws_1')).toEqual({ confirmed: true });
    expect(calls).toEqual(['create:阿程']);
    const failing: AgentkitDeploymentClient = {
      async createAgent() { throw new Error('https://agentkit.example.com/token=secret'); },
      async computerStatus() { throw new Error('boom'); },
      async deleteAgent() { throw new Error('boom'); },
    };
    const broken = new AgentkitWorkstationProvider(failing);
    await expect(broken.ensure('emp_1', { name: 'x', templateId: 't', projectIds: [] }))
      .rejects.toMatchObject({ code: 'workstation_unavailable', message: '工位提供方不可用，未拉起工位' });
    await expect(broken.stop('ws_1')).rejects.toMatchObject({ code: 'workstation_stop_unconfirmed' });
  });

  it('云浏览器地址策略：拒绝私网、回环、元数据与非 80/443', () => {
    const urls = [
      `https://${[10, 0, 0, 1].join('.')}/x`,
      'https://127.0.0.1/x',
      `https://${[169, 254, 169, 254].join('.')}/latest`,
      `https://${[192, 168, 1, 1].join('.')}/`,
      `https://${[172, 16, 0, 1].join('.')}/`,
      `https://${[100, 64, 0, 1].join('.')}/`,
      `https://${['monitor', 'example', 'internal'].join('.')}/`,
      `https://${['log', 'local'].join('.')}/`,
      'https://api.example.com:8080/',
      'ftp://api.example.com/',
      'https://[::1]/',
    ];
    for (const url of urls) {
      expect(AgentkitBrowserProvider.urlAllowed(url), url).toBe(false);
    }
    expect(AgentkitBrowserProvider.urlAllowed('https://monitor.example.com/dashboard')).toBe(true);
    expect(AgentkitBrowserProvider.urlAllowed('http://gitlab.example.com/')).toBe(true);
  });

  it('浏览器只用读类动作；租约、同源与一次性桌面 permit 都有界', async () => {
    const actions: string[] = [];
    const leases: string[] = [];
    const client: ComputerBrokerClient = {
      async acquireLease() { return { leaseId: 'lease_1', expiresAt: new Date(Date.now() + 60_000).toISOString() }; },
      async renewLease() { return { expiresAt: new Date(Date.now() + 60_000).toISOString() }; },
      async releaseLease(leaseId) { leases.push(leaseId); },
      async action(input) {
        actions.push(input.action);
        return input.action === 'snapshot' ? { url: 'https://monitor.example.com/dashboard', text: '页面文字', login: 'ok' as SystemLoginState } : { url: 'https://monitor.example.com/dashboard' };
      },
      async desktopPermit() { return { url: 'https://desktop.example.com/permit/1', expiresAt: new Date(Date.now() + 30_000).toISOString(), jti: 'jti_1' }; },
    };
    const browser = new AgentkitBrowserProvider(client);
    const page = await browser.open('emp_1', system, '/dashboard');
    expect(page).toMatchObject({ url: 'https://monitor.example.com/dashboard', login: 'ok' });
    expect(await browser.act(page.pageId, { type: 'click', target: '#refresh' })).toMatchObject({ url: 'https://monitor.example.com/dashboard' });
    expect(await browser.capture(page.pageId)).toMatchObject({ text: '页面文字' });
    await browser.close(page.pageId);
    expect(actions).toEqual(['open', 'click', 'snapshot', 'screenshot', 'close']);
    expect(leases).toEqual(['lease_1']);
    const permit = await browser.loginSession('emp_1', system);
    expect(Date.parse(permit.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
    // 跳出同源（非允许地址）时失败关闭。
    await expect(browser.open('emp_1', { ...system, url: `https://${[10, 1, 2, 3].join('.')}/dashboard` } as ProjectSystem, '/'))
      .rejects.toMatchObject({ code: 'browser_unavailable' });
  });
});

describe('V13c E2B 兼容沙箱（合成 HTTP）', () => {
  it('checks KSADK configuration offline and reports only flags', () => {
    const env = { E2B_API_URL: 'https://manager.example.invalid', E2B_DOMAIN: 'instances.example.invalid',
      E2B_API_KEY: 'fixture-management-only', KSADK_SANDBOX_TEMPLATE_ID: 'fixture-template',
      KSADK_SANDBOX_ALLOW_INTERNET_ACCESS: 'false' };
    const checked = inspectKsadkConfiguration(env);
    expect(checked).toMatchObject({ configurationComplete: true, deliveryVerification: 'requires_admitted_pod' });
    for (const value of [env.E2B_API_KEY, env.E2B_DOMAIN, env.E2B_API_URL]) expect(JSON.stringify(checked)).not.toContain(value);
    expect(inspectKsadkConfiguration({ ...env, KSADK_SANDBOX_ALLOW_INTERNET_ACCESS: undefined }).configurationComplete).toBe(false);
    expect(inspectKsadkConfiguration({ ...env, KSADK_SANDBOX_BACKEND: 'local_process' }).configurationComplete).toBe(false);
    expect(inspectKsadkConfiguration({ ...env, E2B_DOMAIN: undefined, KSADK_SANDBOX_BACKEND: '  E2B ' }).configurationComplete).toBe(true);
    expect(inspectKsadkConfiguration({ ...env, E2B_DOMAIN: 'https://wrong.invalid' }).configurationComplete).toBe(false);
    expect(inspectKsadkConfiguration({ ...env, E2B_API_URL: 'https://user@manager.example.invalid' }).configurationComplete).toBe(false);
    expect(() => e2bSandboxFromEnv({ STARMATE_E2B_API_URL: env.E2B_API_URL })).toThrow();
  });

  it.each([undefined, 'manager-only'])('refuses instance requests when secure creation has no separate token', async (envdAccessToken) => {
    let requests = 0;
    const sandbox = new E2bCompatibleSandboxProvider({ apiUrl: 'https://manager.invalid', apiKey: 'manager-only', templateId: 'tmpl',
      envdUrlTemplate: 'https://{sandboxId}.commands.invalid',
      fetchImpl: (async () => { requests++; return Response.json({ sandboxID: 'sbx', envdAccessToken }); }) as typeof fetch });
    sandbox.setAdmission({ available: true });
    const handle = await sandbox.acquire({ taskId: 'task', employeeId: 'employee', epoch: 1, purpose: 'work', egress: [], limits });
    await expect(sandbox.readFile(handle.sandboxId, 'file.txt')).rejects.toMatchObject({ code: 'e2b_unavailable' });
    expect(requests).toBe(1);
  });
  it('出网白名单非空时拒绝（不把按主机放行降级为全通）', async () => {
    const sandbox = new E2bCompatibleSandboxProvider({ apiUrl: 'https://e2b.example.com', apiKey: 'key', templateId: 'tmpl_1',
      fetchImpl: (async () => new Response('{}', { status: 201 })) as unknown as typeof fetch });
    sandbox.setAdmission({ available: true });
    await expect(sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [[10, 0, 0, 1].join('.')], limits }))
      .rejects.toMatchObject({ code: 'e2b_not_supported' });
  });

  it('创建沙箱断网运行；回收以回读 404 确认', async () => {
    const calls: string[] = [];
    let deleted = false;
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : String(input);
      calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
      if (url.endsWith('/sandboxes') && (init.method ?? 'GET') === 'POST') {
        const body = JSON.parse(String(init.body)) as { allowInternetAccess: boolean };
        expect(body.allowInternetAccess).toBe(false);
        return new Response(JSON.stringify({ sandboxID: 'sbx_e2b' }), { status: 201 });
      }
      if ((init.method ?? 'GET') === 'DELETE') { deleted = true; return new Response('{}', { status: 204 }); }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: deleted ? 404 : 200 });
    }) as unknown as typeof fetch;
    const sandbox = new E2bCompatibleSandboxProvider({ apiUrl: 'https://e2b.example.com', apiKey: 'key', templateId: 'tmpl_1', fetchImpl });
    sandbox.setAdmission({ available: true });
    const acquired = await sandbox.acquire({ taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work', epoch: 1, egress: [], limits });
    expect(acquired.remoteRef).toBe('sbx_e2b');
    expect(await sandbox.release(acquired.sandboxId)).toEqual({ confirmed: true });
    expect(await sandbox.reconcile('sbx_e2b')).toBe('gone');
    expect(calls).toContain('POST /sandboxes');
    // 未接入真实环境的动作必须失败关闭。
    await expect(sandbox.exec('sbx_e2b', { shell: 'ls', cwd: '.', timeoutMs: 1000, readOnly: true }, () => {}))
      .rejects.toMatchObject({ code: 'e2b_not_supported' });
  });

  it('命令网关只接收所属实例的令牌，可读写文件；拒绝只读执行及独立验证', async () => {
    const commands: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : String(input);
      const headers = new Headers(init.headers);
      if (url.endsWith('/sandboxes') && init.method === 'POST') {
        expect(headers.get('x-api-key')).toBe('key');
        expect(JSON.parse(String(init.body))).toMatchObject({ secure: true, allowInternetAccess: false });
        return Response.json({ sandboxID: 'sbx_1', envdAccessToken: 'instance-only' });
      }
      if (url.endsWith('/commands')) {
        expect(headers.has('x-api-key')).toBe(false);
        expect(headers.get('x-access-token')).toBe('instance-only');
        const payload = JSON.parse(String(init.body)) as { args: string[] };
        const script = payload.args[1] ?? '';
        commands.push(script);
        if (script.includes('head -c')) return new Response(JSON.stringify({ exitCode: 0, stdout: Buffer.from('hello e2b\n').toString('base64'), stderr: '' }), { status: 200 });
        return new Response(JSON.stringify({ exitCode: 0, stdout: 'ok\n', stderr: '' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const sandbox = new E2bCompatibleSandboxProvider({
      apiUrl: 'https://e2b.example.com', apiKey: 'key', templateId: 'tmpl_1',
      envdUrlTemplate: 'https://49983-{sandboxId}.e2b.example.com', fetchImpl,
    });
    sandbox.setAdmission({ available: true });
    const req = { taskId: 'tsk_1', employeeId: 'emp_1', purpose: 'work' as const, epoch: 1, egress: [], limits };
    expect(sandbox.health('verify')).toEqual({ available: false, reason: 'independent_verifier_unavailable' });
    await expect(sandbox.acquire({ ...req, purpose: 'verify' })).rejects.toMatchObject({ code: 'e2b_not_supported' });
    await sandbox.acquire(req);
    await expect(sandbox.readFile('sbx_2', 'file.txt')).rejects.toMatchObject({ code: 'e2b_unavailable' });
    await sandbox.writeFile('sbx_1', 'src/hello.txt', 'hello e2b\n');
    expect(await sandbox.readFile('sbx_1', 'src/hello.txt')).toEqual({ text: 'hello e2b\n', truncated: false });
    const chunks: string[] = [];
    const before = commands.length;
    await expect(sandbox.exec('sbx_1', { shell: 'ls', cwd: '.', timeoutMs: 3000, readOnly: true }, () => {}))
      .rejects.toMatchObject({ code: 'e2b_not_supported' });
    expect(commands).toHaveLength(before);
    const execRes = await sandbox.exec('sbx_1', { shell: 'echo ok', cwd: '.', timeoutMs: 3000, readOnly: false }, (c) => chunks.push(c.text));
    expect(execRes.status).toBe('exited');
    expect(chunks.join('')).toContain('ok');
    await expect(sandbox.readFile('sbx_1', '../secret')).rejects.toMatchObject({ code: 'e2b_rejected' });
    await sandbox.release('sbx_1');
    await expect(sandbox.readFile('sbx_1', 'file.txt')).rejects.toMatchObject({ code: 'e2b_unavailable' });
  });

  it('Pod WebSocket v5 通道正确解码 stdout/stderr 与退出码状态帧', async () => {
    const channel = createWebSocketPodExecChannel({
      apiServerUrl: 'https://k8s.example.com', namespace: 'starmate-sbx', token: 'sa-token',
      createSocket(url: string, protocols: string[], headers: Record<string, string>) {
        expect(url).toContain('wss://k8s.example.com/api/v1/namespaces/starmate-sbx/pods/pod-1/exec');
        expect(protocols[0]).toBe('v5.channel.k8s.io');
        expect(headers.authorization).toBe('Bearer sa-token');
        const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
        setTimeout(() => {
          listeners.open?.forEach((fn) => fn({}));
          listeners.message?.forEach((fn) => fn({ data: Uint8Array.from([1, ...Buffer.from('out-line\n')]) }));
          listeners.message?.forEach((fn) => fn({ data: Uint8Array.from([2, ...Buffer.from('err-line\n')]) }));
          const statusJson = JSON.stringify({ status: 'Failure', details: { causes: [{ reason: 'ExitCode', message: '7' }] } });
          listeners.message?.forEach((fn) => fn({ data: Uint8Array.from([3, ...Buffer.from(statusJson)]) }));
          listeners.close?.forEach((fn) => fn({}));
        }, 5);
        return {
          protocol: 'v5.channel.k8s.io',
          readyState: 1,
          send() {},
          close() {},
          addEventListener(type: string, fn: (ev: { data?: unknown }) => void) { (listeners[type] ??= []).push(fn); },
        };
      },
    });
    let stdout = ''; let stderr = '';
    const res = await channel.exec('pod-1', 'sandbox', ['/bin/sh', '-c', 'exit 7'], {
      timeoutMs: 2000, onStdout: (t: string) => { stdout += t; }, onStderr: (t: string) => { stderr += t; },
    });
    expect(res.exitCode).toBe(7);
    expect(stdout).toBe('out-line\n');
    expect(stderr).toBe('err-line\n');
  });
});
