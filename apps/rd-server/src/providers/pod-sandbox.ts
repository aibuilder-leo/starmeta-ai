import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { bundleChunks, bundleDigest } from '../runners/bundle';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RUNTIME_FILE_WRITE_MAX_BYTES, SandboxEgressEntry } from '@starmeta-ai/contracts/rd';
import type {
  SandboxAcquireRequest, SandboxCandidate, SandboxDescription, SandboxEntry, SandboxExecChunk, SandboxExecRequest,
  SandboxExecResult, SandboxHandle, SandboxHealth, SandboxProvider, SandboxReadResult, SandboxReconcileState, SandboxSearchMatch, SandboxWriteOptions,
} from './sandbox';
import { SANDBOX_POD_PREFIX, SANDBOX_READ_MAX_BYTES } from './sandbox';

/**
 * v3 沙箱提供方：Pod 后端（技术方案 5.1a / 开发计划 V13a）。
 *
 * 控制面部署在 Kubernetes 集群内，直接在**独立的沙箱命名空间**为每个沙箱创建一个
 * Pod（工作沙箱与验证沙箱各一个），用完删除。所有外部调用只经注入的 `fetch` 与
 * `exec` 通道；本模块自身不读文件系统、不启动进程，因此单测可以用录制响应证明
 * “发出去的请求长什么样”，而不需要真实集群。
 *
 * 安全基线全部由平台生成（模型与项目配置不能改）：非 root、只读根文件系统、
 * drop ALL 能力、`RuntimeDefault` seccomp、不自动挂载服务账号令牌、`restartPolicy: Never`、
 * 标签用于对账、命名空间默认拒绝出入站。
 */

export interface PodSandboxOptions {
  /** 形如 `https://kubernetes.default.svc`；只从服务端环境变量读取。 */
  apiServerUrl: string;
  /** 令牌或投影令牌读取器。每次请求重新读取，绝不进入证据、日志或错误。 */
  token: string | (() => string);
  /** 只允许这一个命名空间；其它命名空间一律拒绝。 */
  namespace: string;
  /** 项目构建镜像，按摘要固定（`image@sha256:…`）。 */
  image: string;
  /** 沙箱专用、无任何权限的服务账号名。 */
  serviceAccount: string;
  /** 沙箱 Pod 的节点选择与容忍（专用节点池）。 */
  nodeSelector?: Record<string, string>;
  tolerations?: Array<{ key: string; operator: 'Exists' | 'Equal'; value?: string; effect: 'NoSchedule' }>;
  /** 沙箱内工作目录（固定 `/workspace`，不允许项目配置覆盖）。 */
  workspaceDir?: string;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  /** Pod 状态轮询间隔。 */
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  /** pods/exec 通道；真实实现走 WebSocket，单测注入录制实现。 */
  execChannel?: PodExecChannel;
  now?: () => string;
}

/** pods/exec 的最小通道：真实实现使用 Kubernetes WebSocket 流，单测使用脚本化回放。 */
export interface PodExecChannel {
  exec(podName: string, container: string, command: string[], opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    stdin?: string | { bundle: string; length: number };
    /** The fixed workspace helper has the byte count and does not need stdin EOF. */
    stdinLengthFramed?: boolean;
    onStdout?: (text: string) => void;
    onStderr?: (text: string) => void;
  }): Promise<{ exitCode: number | null }>;
}

const WORKSPACE = '/workspace';
const TMP = '/tmp';
const HOME = '/home/starmate';
const POD_TOOL = '/opt/starmate/workspace-tool.mjs';
export const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const BUNDLE_TRANSFER_MS = 300_000;
const NETWORK_API = '/apis/networking.k8s.io/v1';
const CORE_API = '/api/v1';
const sandboxResourceName = (sandboxId: string) => SANDBOX_POD_PREFIX + sandboxId.replaceAll('_', '-');

function podAuthorization(token: PodSandboxOptions['token']): string {
  const value = typeof token === 'function' ? token() : token;
  if (!value || /\s/.test(value)) throw new PodSandboxError('pod_sandbox_unavailable', '沙箱集群凭证不可用');
  return `Bearer ${value}`;
}

/** Pod 标签：对账与孤儿清理按标签查询，不解析 Pod 名之外的信息。 */
export function sandboxLabels(input: { taskId: string; sandboxId: string; purpose: string }): Record<string, string> {
  return {
    'app.kubernetes.io/name': 'starmate-sandbox',
    'app.kubernetes.io/managed-by': 'starmate-control-plane',
    'starmate.io/task': input.taskId,
    'starmate.io/sandbox': input.sandboxId,
    'starmate.io/purpose': input.purpose,
  };
}

export interface PodManifestInput {
  sandboxId: string;
  taskId: string;
  employeeId: string;
  purpose: string;
  epoch: number;
  image: string;
  serviceAccount: string;
  workspaceDir?: string;
  limits: { wallMs: number; memoryMb: number; cpus: number };
  nodeSelector?: Record<string, string>;
  tolerations?: PodSandboxOptions['tolerations'];
}

/**
 * 生成沙箱 Pod 清单。**安全基线不接受任何外部覆盖**：模型、项目配置与请求体都不能
 * 关闭只读根文件系统、能力下降、seccomp 或服务账号令牌限制；只能经构造函数改镜像与
 * 节点池（由平台运维配置）。
 */
export function buildPodManifest(input: PodManifestInput) {
  const workspace = input.workspaceDir ?? WORKSPACE;
  const cpu = String(Math.max(1, Math.trunc(input.limits.cpus)));
  const memoryMi = `${Math.max(256, Math.trunc(input.limits.memoryMb))}Mi`;
  const ephemeralMi = `${Math.max(256, Math.trunc(input.limits.memoryMb / 2))}Mi`;
  const verification = input.purpose === 'verify';
  // Kubernetes owns the volume root. Trust only this mounted checkout for Git.
  const environment = [
    { name: 'HOME', value: HOME },
    { name: 'COREPACK_HOME', value: HOME + '/.cache/node/corepack' },
    { name: 'GIT_CONFIG_COUNT', value: '1' },
    { name: 'GIT_CONFIG_KEY_0', value: 'safe.directory' },
    { name: 'GIT_CONFIG_VALUE_0', value: workspace },
  ];
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: sandboxResourceName(input.sandboxId),
      namespace: undefined as string | undefined,
      labels: { ...sandboxLabels({ taskId: input.taskId, sandboxId: input.sandboxId, purpose: input.purpose }), 'starmate.io/employee': input.employeeId },
      annotations: { 'starmate.io/epoch': String(input.epoch) },
    },
    spec: {
      // 生命周期：不重启；到工作项上限由 kubelet 终止，控制面按标签对账。
      restartPolicy: 'Never',
      activeDeadlineSeconds: Math.max(60, Math.trunc(input.limits.wallMs / 1000)),
      terminationGracePeriodSeconds: 5,
      automountServiceAccountToken: false,
      serviceAccountName: input.serviceAccount,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      ...(input.nodeSelector ? { nodeSelector: { ...input.nodeSelector } } : {}),
      ...(input.tolerations ? { tolerations: input.tolerations.map((item) => ({ ...item })) } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 10000,
        runAsGroup: 10000,
        fsGroup: 10000,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [{
        name: 'sandbox',
        image: input.image,
        imagePullPolicy: 'IfNotPresent',
        workingDir: workspace,
        command: ['/usr/bin/sleep', 'infinity'],
        env: environment,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 10000,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
          seccompProfile: { type: 'RuntimeDefault' },
        },
        resources: {
          requests: { cpu, memory: memoryMi, 'ephemeral-storage': ephemeralMi },
          limits: { cpu, memory: memoryMi, 'ephemeral-storage': ephemeralMi },
        },
        volumeMounts: [
          { name: 'workspace', mountPath: workspace },
          { name: 'tmp', mountPath: TMP },
          { name: 'home', mountPath: HOME },
        ],
      }, {
        name: 'verify', image: input.image, imagePullPolicy: 'IfNotPresent', workingDir: workspace,
        command: ['/usr/bin/sleep', 'infinity'],
        env: environment,
        securityContext: {
          runAsNonRoot: true, runAsUser: 10000, allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' },
        },
        resources: { requests: { cpu, memory: memoryMi, 'ephemeral-storage': ephemeralMi }, limits: { cpu, memory: memoryMi, 'ephemeral-storage': ephemeralMi } },
        volumeMounts: [
          { name: 'workspace', mountPath: workspace, readOnly: true },
          { name: 'verify-tmp', mountPath: TMP },
          { name: verification ? 'home' : 'verify-home', mountPath: HOME },
        ],
      }],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: `${Math.max(1, Math.trunc(input.limits.memoryMb / 512))}Gi` } },
        { name: 'tmp', emptyDir: { sizeLimit: '1Gi' } },
        { name: 'home', emptyDir: { sizeLimit: '256Mi' } },
        { name: 'verify-tmp', emptyDir: { sizeLimit: '1Gi' } },
        ...(verification ? [] : [{ name: 'verify-home', emptyDir: { sizeLimit: '256Mi' } }]),
      ],
    },
  };
}

/** 命名空间网络策略：默认拒绝全部出入站，只放行 DNS 与项目登记的出网地址。 */
export function buildNetworkPolicy(input: { sandboxId: string; taskId: string; purpose: string; egress: string[] }) {
  const dns = { to: [{ namespaceSelector: {}, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }], ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] };
  const allowed = [...new Set(input.egress)].map((entry) => {
    const checked = SandboxEgressEntry.safeParse(entry);
    if (!checked.success) throw new PodSandboxError('pod_sandbox_rejected', 'Pod 出网白名单需要明确的 IPv4 地址或网段');
    const [host, port] = checked.data.split(':');
    return { to: [{ ipBlock: { cidr: host!.includes('/') ? host! : host! + '/32' } }], ports: [{ protocol: 'TCP', port: Number(port ?? 443) }] };
  });
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: sandboxResourceName(input.sandboxId),
      labels: sandboxLabels({ taskId: input.taskId, sandboxId: input.sandboxId, purpose: input.purpose }),
    },
    spec: {
      podSelector: { matchLabels: sandboxLabels({ taskId: input.taskId, sandboxId: input.sandboxId, purpose: input.purpose }) },
      policyTypes: ['Ingress', 'Egress'],
      // 入站全部拒绝：实际执行走 Kubernetes API 的 exec，不需要入站。
      ingress: [],
      // 出站只放行 DNS 与登记地址；空数组即完全断网。
      egress: [dns, ...allowed],
    },
  };
}

/** Fixed workspace helper. File data is sent on stdin, and user arguments remain argv. */
export function podToolCommand(workspace: string, operation: string, args: string[], timeoutMs: number): string[] {
  const seconds = String(Math.max(0.001, timeoutMs / 1000)) + 's';
  return ['/usr/bin/timeout', '--kill-after=2s', seconds, '/usr/local/bin/node', POD_TOOL, workspace, operation, ...args];
}

function* inputFrames(input: NonNullable<Parameters<PodExecChannel['exec']>[3]['stdin']>) {
  if (typeof input !== 'string') {
    for (const bytes of bundleChunks(input.bundle, MAX_BUNDLE_BYTES)) yield Buffer.from(bytes.toString('base64'), 'ascii');
    return;
  }
  const bytes = Buffer.from(input);
  for (let i = 0; i < bytes.length; i += 32768) yield bytes.subarray(i, i + 32768);
}

/** 提供方不可用：**不回退**到本机无隔离执行。 */
export class PodSandboxError extends Error {
  constructor(readonly code: 'pod_sandbox_unavailable' | 'pod_sandbox_rejected' | 'pod_sandbox_unknown_outcome' | 'pod_sandbox_release_unconfirmed',
    message: string) {
    super(message);
    this.name = 'PodSandboxError';
  }
}

/** 准入探针结果：`health()` 只反映探针结论，未运行探针时一律不可用。 */
export interface PodAdmissionResult {
  available: boolean;
  reason?: string;
  checkedAt?: string;
  checks?: Array<{ id: string; passed: boolean; detail?: string }>;
}

export class PodSandboxProvider implements SandboxProvider {
  readonly supportsShallowImport = true;
  readonly id = 'agentkit-e2b' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly namespace: string;
  private readonly image: string;
  private readonly serviceAccount: string;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly now: () => string;
  private readonly execConfigured: PodExecChannel | undefined;
  private admission: PodAdmissionResult = { available: false, reason: 'admission_probe_not_run' };
  /** 沙箱 id → Pod 名；只在控制面进程内保存，重启后按标签对账。 */
  private readonly pods = new Map<string, string>();
  private readonly verificationPods = new Set<string>();
  private readonly exportedBundles = new Map<string, string>();

  constructor(private readonly options: PodSandboxOptions) {
    if (!options.apiServerUrl || !options.token || !options.namespace || !options.image || !options.serviceAccount) {
      throw new PodSandboxError('pod_sandbox_unavailable', '沙箱集群连接尚未配置');
    }
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.namespace)) throw new PodSandboxError('pod_sandbox_unavailable', '沙箱命名空间不合法');
    if (!/^[^@\s]+@sha256:[0-9a-f]{64}$/.test(options.image)) throw new PodSandboxError('pod_sandbox_unavailable', '沙箱镜像必须按摘要固定');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.namespace = options.namespace;
    this.image = options.image;
    this.serviceAccount = options.serviceAccount;
    this.timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.pollMs = options.pollIntervalMs ?? 500;
    this.now = options.now ?? (() => new Date().toISOString());
    this.execConfigured = options.execChannel;
  }

  /** 由准入探针写入结论；未运行探针时提供方不可用（不回退）。 */
  setAdmission(result: PodAdmissionResult): void {
    this.admission = { ...result, checkedAt: result.checkedAt ?? this.now() };
  }

  health(): SandboxHealth {
    return this.admission.available ? { available: true } : { available: false, reason: this.admission.reason ?? 'admission_probe_failed' };
  }

  trialEnvironment() {
    if (!this.execConfigured || !/@sha256:[0-9a-f]{64}$/.test(this.image)) return undefined;
    return createHash('sha256').update(JSON.stringify([this.options.apiServerUrl, this.namespace, this.image,
      this.serviceAccount, this.options.workspaceDir ?? WORKSPACE, this.options.nodeSelector, this.options.tolerations,
      this.describe()])).digest('hex');
  }

  describe(): SandboxDescription {
    return {
      id: this.id, version: 'pod-v1',
      // 没有 gVisor/Kata 时不得写成虚拟机隔离（技术方案 5.1a 剩余风险）。
      isolation: 'container-shared-kernel',
      network: 'allowlist',
      limits: { wallMs: 60 * 60 * 1000, memoryMb: 4096, cpus: 2 },
    };
  }

  /** 沙箱 Pod 名（对账按标签查询，名称只作幂等键）。 */
  podNameOf(sandboxId: string): string {
    return this.pods.get(sandboxId) ?? sandboxResourceName(sandboxId);
  }

  private url(path: string, api: string): string {
    return `${this.options.apiServerUrl.replace(/\/$/, '')}${api}${path}`;
  }

  private async request(path: string, init: { method?: string; body?: unknown } = {}, api = CORE_API, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(this.url(path, api), {
        method: init.method ?? 'GET',
        headers: { authorization: podAuthorization(this.options.token), 'content-type': 'application/json' },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // 绝不把底层错误（可能含 URL/令牌）透出。
      throw new PodSandboxError('pod_sandbox_unknown_outcome', '沙箱集群请求结果不明');
    }
  }

  async acquire(req: SandboxAcquireRequest): Promise<SandboxHandle> {
    if (!this.health().available) throw new PodSandboxError('pod_sandbox_unavailable', '沙箱提供方不可用，未创建沙箱');
    const sandboxId = `sbx_${randomUUID()}`;
    const manifest = buildPodManifest({
      sandboxId, taskId: req.taskId, employeeId: req.employeeId, purpose: req.purpose, epoch: req.epoch,
      image: this.image, serviceAccount: this.serviceAccount,
      ...(this.options.workspaceDir ? { workspaceDir: this.options.workspaceDir } : {}),
      limits: req.limits,
      ...(this.options.nodeSelector ? { nodeSelector: this.options.nodeSelector } : {}),
      ...(this.options.tolerations ? { tolerations: this.options.tolerations } : {}),
    });
    const resource = '/namespaces/' + encodeURIComponent(this.namespace);
    const policy = buildNetworkPolicy({ sandboxId, taskId: req.taskId, purpose: req.purpose, egress: req.egress });
    req.signal?.throwIfAborted();
    req.onProvision?.({ sandboxId, remoteRef: manifest.metadata.name });
    // Do not tear down an in-flight write on caller cancellation. Observe its
    // response (or provider timeout), then stop before the next operation.
    const applied = await this.request(resource + '/networkpolicies', { method: 'POST', body: policy }, NETWORK_API);
    if (!applied.ok) throw new PodSandboxError('pod_sandbox_rejected', '沙箱网络策略创建被拒绝');
    const podName = manifest.metadata.name;
    const podPath = resource + '/pods/' + encodeURIComponent(podName);
    this.pods.set(sandboxId, podName);
    try {
      req.signal?.throwIfAborted();
      const created = await this.request(resource + '/pods', { method: 'POST', body: manifest }, CORE_API);
      req.signal?.throwIfAborted();
      if (created.status === 409) {
        this.pods.delete(sandboxId);
        if (!req.onProvision) await this.request(resource + '/networkpolicies/' + encodeURIComponent(podName), { method: 'DELETE' }, NETWORK_API);
        throw new PodSandboxError('pod_sandbox_rejected', '沙箱名称冲突，未创建沙箱');
      }
      if (!created.ok) throw new PodSandboxError('pod_sandbox_rejected', '沙箱创建被拒绝');
      const deadline = Date.now() + (this.options.startupTimeoutMs ?? this.timeoutMs);
      while (Date.now() < deadline) {
        const status = await this.request(podPath, {}, CORE_API, req.signal);
        if (status.status === 404) break;
        if (status.ok) {
          const json = await status.json() as { status?: { phase?: string; containerStatuses?: Array<{ ready?: boolean }> } };
          if (json.status?.phase === 'Running' && (json.status.containerStatuses?.every((container) => container.ready) ?? true)) {
            if (req.purpose === 'verify') this.verificationPods.add(sandboxId);
            return { sandboxId, remoteRef: podName };
          }
          if (['Failed', 'Succeeded'].includes(json.status?.phase ?? '')) break;
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
      }
      throw new PodSandboxError('pod_sandbox_rejected', '沙箱 Pod 启动失败或超时');
    } catch (error) {
      if (!req.onProvision && this.pods.has(sandboxId)) await this.release(sandboxId).catch(() => undefined);
      throw error;
    }
  }

  private channel(): PodExecChannel {
    if (!this.execConfigured) throw new PodSandboxError('pod_sandbox_unavailable', '沙箱执行通道不可用');
    return this.execConfigured;
  }

  private runTool(sandboxId: string, container: string, operation: string, args: string[], timeoutMs: number,
    options: Omit<Parameters<PodExecChannel['exec']>[3], 'timeoutMs'> = {}) {
    return this.channel().exec(this.podNameOf(sandboxId), container, podToolCommand(this.options.workspaceDir ?? WORKSPACE, operation, args, timeoutMs),
      { ...options, timeoutMs: timeoutMs + 5_000 });
  }

  private async query(sandboxId: string, operation: string, args: string[], options: { stdin?: string | { bundle: string; length: number }; timeoutMs?: number; maxOutput?: number; container?: 'sandbox' | 'verify'; signal?: AbortSignal } = {}) {
    let stdout = '';
    let overflow = false;
    const limit = options.maxOutput ?? 4 * 1024 * 1024;
    const stdin = options.stdin;
    const stdinLengthFramed = stdin !== undefined && (operation === 'import' || operation === 'write');
    const toolArgs = stdinLengthFramed ? [...args, String(typeof stdin === 'string' ? Buffer.byteLength(stdin) : stdin.length)] : args;
    const result = await this.runTool(sandboxId, options.container ?? 'sandbox', operation, toolArgs, options.timeoutMs ?? 60_000, {
      ...(stdin !== undefined ? { stdin, stdinLengthFramed } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onStdout: (text) => { if (stdout.length + text.length > limit) overflow = true; if (!overflow) stdout += text; },
    });
    if (overflow) throw new PodSandboxError('pod_sandbox_rejected', '沙箱输出超出上限');
    if (result.exitCode === 42 && operation === 'write') throw new Error('edit_stale');
    if (result.exitCode !== 0) throw new PodSandboxError('pod_sandbox_rejected', '沙箱工具执行失败');
    return stdout;
  }


  /** The handle binds the read-only execution container's private manifest to its trusted digest. */
  async captureVerificationCheckpoint(sandboxId: string, candidateSha: string, signal?: AbortSignal): Promise<string> {
    if (!this.verificationPods.has(sandboxId)) throw new PodSandboxError('pod_sandbox_rejected', '候选检查点需要验证沙箱');
    const handle = (await this.query(sandboxId, 'checkpoint', [candidateSha], {
      container: 'verify', timeoutMs: 30_000, maxOutput: 128, ...(signal ? { signal } : {}),
    })).trim();
    if (!/^[a-f0-9-]{36}:sha256:[a-f0-9]{64}$/.test(handle)) throw new PodSandboxError('pod_sandbox_rejected', '候选检查点无效');
    return handle;
  }

  async verifyVerificationCheckpoint(sandboxId: string, handle: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.verificationPods.has(sandboxId)) throw new PodSandboxError('pod_sandbox_rejected', '候选检查点需要验证沙箱');
    const result = (await this.query(sandboxId, 'verify-checkpoint', [handle], {
      container: 'verify', timeoutMs: 30_000, maxOutput: 32, ...(signal ? { signal } : {}),
    })).trim();
    if (result === 'match') return true;
    if (result === 'mismatch') return false;
    throw new PodSandboxError('pod_sandbox_rejected', '无法核对候选检查点');
  }

  async importBundle(sandboxId: string, bundlePath: string, digest: string, checkout: string, shallowBase?: string): Promise<void> {
    const { size } = statSync(bundlePath);
    if (!size || size > MAX_BUNDLE_BYTES || bundleDigest(bundlePath) !== digest)
      throw new PodSandboxError('pod_sandbox_rejected', '基线 bundle 超过 200 MiB、为空或摘要校验失败');
    const refs = shallowBase ? [checkout, digest, shallowBase] : [checkout, digest];
    const result = await this.query(sandboxId, 'import', refs, {
      stdin: { bundle: bundlePath, length: Math.ceil(size / 3) * 4 }, timeoutMs: BUNDLE_TRANSFER_MS,
    });
    if (result.trim() !== checkout) throw new PodSandboxError('pod_sandbox_rejected', '沙箱基线提交与固定基线不一致');
  }

  async readFile(sandboxId: string, path: string, opts: { startLine?: number; endLine?: number } = {}): Promise<SandboxReadResult> {
    const relative = this.checkedPath(path);
    const args = [relative, String(opts.startLine ?? 1), opts.endLine === undefined ? '' : String(opts.endLine), String(SANDBOX_READ_MAX_BYTES)];
    return JSON.parse(await this.query(sandboxId, 'read', args, { maxOutput: SANDBOX_READ_MAX_BYTES * 6 + 100 })) as SandboxReadResult;
  }

  async writeFile(sandboxId: string, path: string, content: string, options?: SandboxWriteOptions): Promise<void> {
    const relative = this.checkedPath(path);
    if (options?.expectedSha256 !== undefined && !/^sha256:[a-f0-9]{64}$/.test(options.expectedSha256)) throw new Error('edit_stale');
    if (Buffer.byteLength(content) > RUNTIME_FILE_WRITE_MAX_BYTES) throw new PodSandboxError('pod_sandbox_rejected', '沙箱写入超出上限');
    await this.query(sandboxId, 'write', [relative, options?.expectedSha256 ?? ''], {
      ...(options?.signal ? { signal: options.signal } : {}), stdin: Buffer.from(content, 'utf8').toString('base64'),
    });
  }

  async list(sandboxId: string, path: string, recursive = false, forMap = false): Promise<SandboxEntry[]> {
    const relative = path === '' || path === '.' ? '.' : this.checkedPath(path);
    return JSON.parse(await this.query(sandboxId, 'list', [relative, String(recursive), String(forMap)])) as SandboxEntry[];
  }

  async search(sandboxId: string, query: string, paths: string[] = [], opts?: { regex?: boolean; glob?: string; ignoreCase?: boolean; maxResults?: number }): Promise<SandboxSearchMatch[] & { truncated?: boolean }> {
    const scopes = (paths.length ? paths : ['.']).map((path) => path === '' || path === '.' ? '.' : this.checkedPath(path));
    const result = JSON.parse(await this.query(sandboxId, 'search', [query, JSON.stringify(opts ?? {}), ...scopes])) as {
      matches: SandboxSearchMatch[]; truncated: boolean;
    };
    return Object.assign(result.matches, { truncated: result.truncated });
  }

  async exec(sandboxId: string, req: SandboxExecRequest, onOutput: (chunk: SandboxExecChunk) => void): Promise<SandboxExecResult> {
    const started = Date.now();
    if (req.signal?.aborted) return { exitCode: null, status: 'cancelled', durationMs: 0 };
    const command = req.argv ?? (req.shell?.trim() ? ['/bin/sh', '-c', req.shell] : []);
    if (!command[0]) throw new PodSandboxError('pod_sandbox_rejected', '命令不能为空');
    const cwd = req.cwd === '' || req.cwd === '.' ? '.' : this.checkedPath(req.cwd);
    const result = await this.runTool(sandboxId, req.readOnly ? 'verify' : 'sandbox', 'run', [cwd, ...command], req.timeoutMs, {
      ...(req.signal ? { signal: req.signal } : {}),
      onStdout: (text) => onOutput({ stream: 'stdout', text }),
      onStderr: (text) => onOutput({ stream: 'stderr', text }),
    });
    const durationMs = Date.now() - started;
    if (req.signal?.aborted) return { exitCode: result.exitCode, status: 'cancelled', durationMs };
    if (result.exitCode === 124) return { exitCode: 124, status: 'timeout', durationMs };
    if (result.exitCode === 137 || result.exitCode === null) return { exitCode: result.exitCode, status: 'killed', durationMs };
    return { exitCode: result.exitCode, status: 'exited', durationMs };
  }

  async exportCandidate(sandboxId: string, baseSha: string): Promise<SandboxCandidate> {
    const bundlePath = join(mkdtempSync(join(tmpdir(), 'starmate-bundle-')), 'candidate.bundle');
    try {
      const fd = openSync(bundlePath, 'wx', 0o600);
      let headSha = '', pending = '', size = 0, padded = false;
      const invalid = () => new PodSandboxError('pod_sandbox_rejected', '候选 bundle 格式错误、为空或超过 200 MiB');
      // The exec channel may split the head line or a base64 quantum across frames.
      const onStdout = (text: string) => {
        pending += text;
        if (!headSha) {
          const end = pending.indexOf('\n');
          if (end < 0 && pending.length <= 64) return;
          if (end < 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pending.slice(0, end))) throw invalid();
          headSha = pending.slice(0, end);
          pending = pending.slice(end + 1);
        }
        const end = pending.length - pending.length % 4;
        if (!end) return;
        const encoded = pending.slice(0, end);
        pending = pending.slice(end);
        const bytes = Buffer.from(encoded, 'base64');
        size += bytes.length;
        if (padded || size > MAX_BUNDLE_BYTES || bytes.toString('base64') !== encoded) throw invalid();
        padded = encoded.endsWith('=');
        writeFileSync(fd, bytes);
      };
      try {
        const result = await this.runTool(sandboxId, 'sandbox', 'export', [baseSha], BUNDLE_TRANSFER_MS, { onStdout });
        if (result.exitCode !== 0 || !headSha || !size || pending) throw invalid();
      } finally { closeSync(fd); }
      const digest = bundleDigest(bundlePath);
      const previous = this.exportedBundles.get(sandboxId);
      this.exportedBundles.set(sandboxId, dirname(bundlePath));
      if (previous) rmSync(previous, { recursive: true, force: true });
      return { bundlePath, digest, headSha };
    } catch (error) { rmSync(dirname(bundlePath), { recursive: true, force: true }); throw error; }
  }

  /** A crashed shadow acquisition may have only created the network policy. Check ownership
   * and pin deletion to the resource UID read back from the cluster, even after a restart. */
  private async removeResource(path: string, api: string, sandboxId: string, verificationTask?: string) {
    let body: unknown;
    if (verificationTask) {
      const found = await this.request(path, {}, api);
      if (found.status === 404) return;
      if (!found.ok) throw new PodSandboxError('pod_sandbox_release_unconfirmed', '无法确认沙箱归属');
      const { metadata } = await found.json() as { metadata?: { labels?: Record<string, string>; uid?: string } };
      const expected = sandboxLabels({ taskId: verificationTask, purpose: 'verify', sandboxId });
      if (!metadata?.uid || Object.entries(expected).some(([key, value]) => metadata.labels?.[key] !== value)) {
        throw new PodSandboxError('pod_sandbox_release_unconfirmed', '沙箱归属已变化');
      }
      body = { preconditions: { uid: metadata.uid } };
    }
    await this.request(path, { method: 'DELETE', body }, api).catch(() => undefined);
  }

  async release(sandboxId: string, verificationTask?: string): Promise<{ confirmed: boolean }> {
    const podName = this.podNameOf(sandboxId);
    const resource = '/namespaces/' + encodeURIComponent(this.namespace);
    const podPath = resource + '/pods/' + encodeURIComponent(podName);
    const policyPath = resource + '/networkpolicies/' + encodeURIComponent(podName);
    try { await this.removeResource(podPath, CORE_API, sandboxId, verificationTask); }
    catch { return { confirmed: false }; }
    // Kubernetes acknowledges DELETE before the Pod disappears. A rework must
    // wait for the previous workspace, never overlap it or drop its policy early.
    const deadline = Date.now() + Math.min(this.timeoutMs, 30_000);
    let readback = await this.request(podPath).catch(() => undefined);
    for (let poll = 0; readback?.ok && poll < 60 && Date.now() < deadline; poll++) {
      const pod = await readback.json().catch(() => null) as { metadata?: { deletionTimestamp?: unknown } } | null;
      if (typeof pod?.metadata?.deletionTimestamp !== 'string') break;
      await new Promise(resolve => setTimeout(resolve, Math.min(this.pollMs, Math.max(0, deadline - Date.now()))));
      if (Date.now() >= deadline) break;
      readback = await this.request(podPath).catch(() => undefined);
    }
    if (readback?.status !== 404) return { confirmed: false };
    try { await this.removeResource(policyPath, NETWORK_API, sandboxId, verificationTask); }
    catch { return { confirmed: false }; }
    const policy = await this.request(policyPath, {}, NETWORK_API).catch(() => undefined);
    if (policy?.status !== 404) return { confirmed: false };
    this.pods.delete(sandboxId);
    this.verificationPods.delete(sandboxId);
    const exported = this.exportedBundles.get(sandboxId);
    if (exported) rmSync(exported, { recursive: true, force: true });
    this.exportedBundles.delete(sandboxId);
    return { confirmed: true };
  }

  async reconcile(remoteRef: string): Promise<SandboxReconcileState> {
    try {
      const response = await this.request(`/namespaces/${encodeURIComponent(this.namespace)}/pods/${encodeURIComponent(remoteRef)}`);
      if (response.status === 404) return (await this.release(remoteRef.replace(/^starmate-sbx-/, ''))).confirmed ? 'gone' : 'unknown';
      if (!response.ok) return 'unknown';
      return 'alive';
    } catch {
      return 'unknown';
    }
  }

  /** 启动时与每分钟按标签列出沙箱 Pod，供控制面与 `sandboxes` 表对账。 */
  async listSandboxPods(): Promise<Array<{ podName: string; sandboxId: string; taskId: string; purpose: string; phase: string }>> {
    const response = await this.request(`/namespaces/${encodeURIComponent(this.namespace)}/pods?labelSelector=${encodeURIComponent('app.kubernetes.io/name=starmate-sandbox')}`);
    if (!response.ok) throw new PodSandboxError('pod_sandbox_unavailable', '列出沙箱 Pod 失败');
    const json = await response.json() as { items?: Array<{ metadata?: { name?: string; labels?: Record<string, string> }; status?: { phase?: string } }> };
    return (json.items ?? []).flatMap((item) => {
      const name = item.metadata?.name;
      const labels = item.metadata?.labels ?? {};
      if (!name || !labels['starmate.io/sandbox']) return [];
      return [{ podName: name, sandboxId: labels['starmate.io/sandbox'], taskId: labels['starmate.io/task'] ?? '', purpose: labels['starmate.io/purpose'] ?? '', phase: item.status?.phase ?? 'Unknown' }];
    });
  }

  /** 沙箱内路径：只接受仓库相对路径（拒绝绝对路径、`..` 段与 .git）。 */
  private checkedPath(path: string): string {
    const normalized = path.replace(/^\.\//, '');
    if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\\') || normalized.includes('\0') ||
      normalized.split('/').some((segment) => ['..', '.', '', '.git'].includes(segment))) {
      throw new PodSandboxError('pod_sandbox_rejected', '沙箱路径必须是仓库相对路径');
    }
    return normalized;
  }
}

/**
 * 基于 Node 22 内置 WebSocket 的 Kubernetes `pods/exec` 真实通道。
 * 帧首字节表示流编号：0=stdin, 1=stdout, 2=stderr, 3=error/status JSON。
 */
export interface WebSocketLike {
  binaryType?: string;
  readonly bufferedAmount?: number;
  readonly protocol: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

const POD_EXEC_V5 = 'v5.channel.k8s.io';
const POD_EXEC_V4 = 'v4.channel.k8s.io';

export function createWebSocketPodExecChannel(options: {
  apiServerUrl: string;
  namespace: string;
  token: PodSandboxOptions['token'];
  createSocket?: (url: string, protocols: string[], headers: Record<string, string>) => WebSocketLike;
}): PodExecChannel {
  const wsBase = options.apiServerUrl.replace(/\/$/, '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const openSocket = options.createSocket ?? ((url, protocols, headers) => {
    const WS = globalThis.WebSocket as unknown as new (u: string, init?: { protocols?: string[]; headers?: Record<string, string> } | string[]) => WebSocketLike;
    if (!WS) throw new PodSandboxError('pod_sandbox_unavailable', '当前运行时不支持 WebSocket');
    return new WS(url, { protocols, headers });
  });
  return {
    exec(podName, container, command, opts) {
      return new Promise<{ exitCode: number | null }>((resolveResult, rejectResult) => {
        const params = new URLSearchParams({ container, stdout: 'true', stderr: 'true', tty: 'false', ...(opts.stdin !== undefined ? { stdin: 'true' } : {}) });
        for (const item of command) params.append('command', item);
        const url = `${wsBase}/api/v1/namespaces/${encodeURIComponent(options.namespace)}/pods/${encodeURIComponent(podName)}/exec?${params.toString()}`;
        let settled = false;
        let exitCode: number | null = null;
        const protocols = opts.stdin === undefined || opts.stdinLengthFramed ? [POD_EXEC_V5, POD_EXEC_V4] : [POD_EXEC_V5];
        const stdoutDecoder = new TextDecoder('utf-8');
        const stderrDecoder = new TextDecoder('utf-8');
        let ws: WebSocketLike;
        try {
          ws = openSocket(url, protocols, { authorization: podAuthorization(options.token) });
          ws.binaryType = 'arraybuffer';
        } catch {
          rejectResult(new PodSandboxError('pod_sandbox_unavailable', '无法建立沙箱执行通道'));
          return;
        }
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', abort);
          const stdoutTail = stdoutDecoder.decode();
          const stderrTail = stderrDecoder.decode();
          try {
            if (!err && stdoutTail) opts.onStdout?.(stdoutTail);
            if (!err && stderrTail) opts.onStderr?.(stderrTail);
          } catch { err = new PodSandboxError('pod_sandbox_rejected', '沙箱输出无效或无法写入'); }
          try { ws.close(); } catch { /* closed */ }
          if (err) rejectResult(err);
          else resolveResult({ exitCode });
        };
        const timer = setTimeout(() => { exitCode = 124; finish(); }, opts.timeoutMs);
        const abort = () => { exitCode = null; finish(); };
        if (opts.signal?.aborted) return abort();
        opts.signal?.addEventListener('abort', abort, { once: true });
        ws.addEventListener('open', async () => {
          if (settled) return;
          if (!protocols.includes(ws.protocol)) {
            finish(new PodSandboxError('pod_sandbox_unavailable', '沙箱执行通道未协商受支持的协议'));
            return;
          }
          if (opts.stdin === undefined) return;
          try {
            for (const chunk of inputFrames(opts.stdin)) {
              while (!settled && (ws.bufferedAmount ?? 0) > 1024 * 1024) await delay(5);
              if (settled) return;
              const frame = new Uint8Array(chunk.length + 1);
              frame.set(chunk, 1);
              ws.send(frame);
            }
            if (ws.protocol === POD_EXEC_V5) ws.send(new Uint8Array([255, 0]));
          } catch {
            finish(new PodSandboxError('pod_sandbox_unknown_outcome', '沙箱执行通道中断'));
          }
        });
        ws.addEventListener('message', (event) => {
          if (settled) return;
          const raw = event.data instanceof ArrayBuffer ? new Uint8Array(event.data)
            : ArrayBuffer.isView(event.data) ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
              : typeof event.data === 'string' ? Buffer.from(event.data, 'utf8') : null;
          if (!raw || raw.length < 1) return;
          const channel = raw[0];
          if (channel === 1) {
            try { opts.onStdout?.(stdoutDecoder.decode(raw.subarray(1), { stream: true })); }
            catch { finish(new PodSandboxError('pod_sandbox_rejected', '沙箱输出无效或无法写入')); }
          }
          else if (channel === 2) opts.onStderr?.(stderrDecoder.decode(raw.subarray(1), { stream: true }));
          else if (channel === 3) {
            const text = new TextDecoder('utf-8').decode(raw.subarray(1));
            try {
              const status = JSON.parse(text) as { status?: string; details?: { causes?: Array<{ reason?: string; message?: string }> } };
              if (status.status === 'Success') exitCode = 0;
              else {
                const cause = status.details?.causes?.find((item) => item.reason === 'ExitCode');
                const parsed = cause?.message ? Number(cause.message) : NaN;
                exitCode = Number.isInteger(parsed) ? parsed : null;
              }
            } catch { exitCode = null; }
          }
        });
        ws.addEventListener('error', () => finish(new PodSandboxError('pod_sandbox_unknown_outcome', '沙箱执行通道中断')));
        ws.addEventListener('close', () => finish(exitCode === null ? new PodSandboxError('pod_sandbox_unknown_outcome', '沙箱执行未回传退出状态') : undefined));
      });
    },
  };
}

/**
 * 从服务端环境变量装配 Pod 沙箱提供方。支持 Kubernetes 投影令牌文件；缺少配置则返回
 * `undefined`（由调用方决定“未配置即失败”，本函数绝不回退到本机执行）。
 */
export function podSandboxFromEnv(env: NodeJS.ProcessEnv = process.env, deps: { fetchImpl?: typeof fetch; execChannel?: PodExecChannel; startupTimeoutMs?: number } = {}): PodSandboxProvider | undefined {
  const apiServerUrl = env.STARMATE_K8S_API_URL?.trim();
  const tokenFile = env.STARMATE_K8S_TOKEN_FILE?.trim();
  const token = env.STARMATE_K8S_TOKEN?.trim() || (tokenFile ? () => readFileSync(tokenFile, 'utf8').trim() : undefined);
  const namespace = env.STARMATE_K8S_SANDBOX_NAMESPACE?.trim();
  const image = env.STARMATE_K8S_SANDBOX_IMAGE?.trim();
  const serviceAccount = env.STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT?.trim();
  const selector = /^([a-zA-Z0-9][a-zA-Z0-9./_-]{0,252})=([a-zA-Z0-9][a-zA-Z0-9._-]{0,61}[a-zA-Z0-9]|[a-zA-Z0-9])$/.exec(env.STARMATE_K8S_SANDBOX_NODE_SELECTOR?.trim() ?? '');
  if (!apiServerUrl || !token || !namespace || !image || !serviceAccount || !selector) return undefined;
  const execChannel = deps.execChannel ?? createWebSocketPodExecChannel({ apiServerUrl, namespace, token });
  const provider = new PodSandboxProvider({
    apiServerUrl, token, namespace, image, serviceAccount, startupTimeoutMs: deps.startupTimeoutMs,
    nodeSelector: { [selector[1]!]: selector[2]! },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    execChannel,
  });
  if (env.STARMATE_PROVIDER_PROBE_AUTHORIZED === '1') {
    provider.setAdmission({ available: true, reason: 'authorized_env' });
  }
  return provider;
}
