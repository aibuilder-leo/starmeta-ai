import type { RuntimeSearchOptions, SandboxProviderId, SandboxPurpose } from '@starmeta-ai/contracts/rd';
export type { SandboxProviderId };

/** Persistent Pod references are also checked when validating delivery receipts. */
export const SANDBOX_POD_PREFIX = 'starmate-sbx-';

/**
 * v3 沙箱提供方接口（技术方案 5.1 / 开发计划 V4）。
 *
 * 不可用即失败，不回退到本机无隔离执行；`describe()` 的结果可进证据，且不得包含
 * 主机路径、凭证或用户名。`exec` 的 `readOnly=true` 用于计划公示前和评审 / 分析类
 * 工作项：提供方必须以只读方式挂载检出目录，做不到则拒绝。
 */
export type SandboxNetwork = 'none' | 'allowlist';
export type SandboxReconcileState = 'alive' | 'gone' | 'unknown';
export type SandboxExecStatus = 'exited' | 'timeout' | 'cancelled' | 'killed';
/** 与契约 `SandboxOutputChunk.stream` 同一组取值；提供方不依赖契约的持久化语义。 */
export type SandboxOutputStream = 'cmd' | 'stdout' | 'stderr' | 'note';

export interface SandboxLimits {
  /** 单个沙箱存活时长上限。 */
  wallMs: number;
  memoryMb: number;
  cpus: number;
}

export interface SandboxDescription {
  id: SandboxProviderId;
  version: string;
  isolation: string;
  network: SandboxNetwork;
  limits: SandboxLimits;
}

export interface SandboxHealth {
  available: boolean;
  reason?: string;
}

export interface SandboxAcquireRequest {
  taskId: string;
  employeeId: string;
  purpose: SandboxPurpose;
  /** 每次调用带工作项 epoch；过期调用被拒绝。 */
  epoch: number;
  /** 出网白名单（origin 列表）；空数组表示完全不出网。 */
  egress: string[];
  limits: SandboxLimits;
  /** Persist an isolated verifier identity synchronously, before the first provisioning request. */
  onProvision?: (handle: SandboxHandle) => void;
  signal?: AbortSignal;
}

export interface SandboxHandle {
  sandboxId: string;
  remoteRef: string;
}

export interface SandboxReadResult {
  text: string;
  /** 超出单次读取上限时置 true；调用方必须失败关闭而不是把截断内容当完整证据。 */
  truncated: boolean;
}

export interface SandboxEntry {
  path: string;
  kind: 'file' | 'directory';
}

export interface SandboxSearchMatch {
  path: string;
  line: number;
  text: string;
}

export type SandboxSearchResults = SandboxSearchMatch[] & { truncated?: boolean };
export type SandboxSearchOptions = RuntimeSearchOptions;

export interface SandboxWriteOptions {
  /** Existing file only. Verify this digest immediately before committing the edit. */
  expectedSha256?: string;
  signal?: AbortSignal;
}

export interface SandboxExecRequest {
  /** 与 `shell` 二选一：argv 直接执行，shell 按命令字符串回放 / 执行。 */
  argv?: string[];
  shell?: string;
  /** 沙箱内相对工作目录；绝对路径被拒绝。 */
  cwd: string;
  timeoutMs: number;
  readOnly: boolean;
  signal?: AbortSignal;
}

export interface SandboxExecChunk {
  stream: SandboxOutputStream;
  text: string;
}

export interface SandboxExecResult {
  /** Set by replay providers. Do not infer execution from the selected model. */
  simulated?: true;
  exitCode: number | null;
  status: SandboxExecStatus;
  durationMs: number;
}

export interface SandboxCandidate {
  bundlePath: string;
  digest: string;
  headSha: string;
}

export interface SandboxProvider {
  readonly id: SandboxProviderId;
  /** A work-only backend may delegate verification to an independently admitted provider. */
  readonly verificationProvider?: SandboxProvider;
  /** Stable environment identity for fixed-program, read-only shadow verification. */
  trialEnvironment?(): string | undefined;
  readonly supportsShallowImport?: boolean;
  health(purpose?: SandboxPurpose): SandboxHealth;
  describe(): SandboxDescription;
  acquire(req: SandboxAcquireRequest): Promise<SandboxHandle>;
  importBundle(sandboxId: string, bundlePath: string, digest: string, checkout: string, shallowBase?: string): Promise<void>;
  readFile(sandboxId: string, path: string, opts?: { startLine?: number; endLine?: number }): Promise<SandboxReadResult>;
  writeFile(sandboxId: string, path: string, content: string, options?: SandboxWriteOptions): Promise<void>;
  list(sandboxId: string, path: string, recursive?: boolean, forMap?: boolean): Promise<SandboxEntry[]>;
  /** The workspace gateway validates and folds regex patterns before passing them to providers. */
  search(sandboxId: string, query: string, paths?: string[], options?: SandboxSearchOptions): Promise<SandboxSearchResults>;
  exec(sandboxId: string, req: SandboxExecRequest, onOutput: (chunk: SandboxExecChunk) => void): Promise<SandboxExecResult>;
  exportCandidate(sandboxId: string, baseSha: string): Promise<SandboxCandidate>;
  release(sandboxId: string, verificationTask?: string): Promise<{ confirmed: boolean }>;
  reconcile(remoteRef: string): Promise<SandboxReconcileState>;
  listSandboxPods?(): Promise<Array<{ podName: string; sandboxId: string; taskId: string; purpose: string; phase: string }>>;
  /**
   * 本地检出根：只有本地 / 模拟提供方（`fake`）有。仅供本机脚本化运行时在沙箱工作区
   * 里提交候选；真实提供方不暴露主机路径，返回 `undefined`，调用方必须改在沙箱内执行。
   * 绝不进入模型输入、证据或接口响应。
   */
  workspacePath?(sandboxId: string): string | undefined;
  /** 与 `workspacePath` 配对的本地 HOME；仅本地 / 模拟提供方。 */
  sandboxHome?(sandboxId: string): string | undefined;
}

/** 沙箱默认资源上限；与工作项预算分开计算，由调用方在 acquire 时显式传入。 */
export const SANDBOX_LIMITS: SandboxLimits = { wallMs: 60 * 60 * 1000, memoryMb: 4096, cpus: 2 };

/** `starmate_exec` 单次默认超时 10 分钟、上限 30 分钟（技术方案 6 章）。 */
export const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_EXEC_TIMEOUT_MS = 30 * 60 * 1000;

/** 单次文件读取上限；与 `runtime-files.ts` 的本机后端一致。 */
export const SANDBOX_READ_MAX_BYTES = 2 * 1024 * 1024;
