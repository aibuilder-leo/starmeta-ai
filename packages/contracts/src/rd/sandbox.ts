import { z } from 'zod';

export const SandboxPurpose = z.enum(['work', 'verify']);
export type SandboxPurpose = z.infer<typeof SandboxPurpose>;

/** 工作沙箱对应的验证提供方。原生 E2B 只执行工作，验证必须由独立 Pod 完成。 */
export const SANDBOX_VERIFIER_BY_WORK = {
  fake: 'fake',
  'agentkit-e2b': 'agentkit-e2b',
  'ksadk-e2b': 'agentkit-e2b',
} as const;
export type SandboxProviderId = keyof typeof SANDBOX_VERIFIER_BY_WORK;

export const SandboxState = z.enum(['acquiring', 'ready', 'releasing', 'released', 'failed', 'release_unconfirmed']);
export type SandboxState = z.infer<typeof SandboxState>;

/** 工作项视图里的沙箱实况：只读快照，不暴露提供方的主机路径或凭证。 */
export const SandboxView = z.object({
  id: z.string().min(1),
  purpose: SandboxPurpose,
  state: SandboxState,
  label: z.string(),
  employeeId: z.string().min(1),
  hasTerminal: z.boolean(),
  hasFiles: z.boolean(),
  hasBrowser: z.boolean(),
  outputTruncated: z.boolean(),
}).strict();
export type SandboxView = z.infer<typeof SandboxView>;

/** 本轮执行实际接入的工作沙箱。复用沙箱时，从接入前的最后一条输出之后读取。 */
export const SessionWorkOutput = z.strictObject({
  runId: z.string().min(1),
  sandboxId: z.string().min(1),
  afterSeq: z.number().int().nonnegative(),
});
export type SessionWorkOutput = z.infer<typeof SessionWorkOutput>;

/** 一次命令输出分片。入库前与返回模型前各脱敏一次（技术方案 6 章）。 */
export const SandboxOutputChunk = z.object({
  sandboxId: z.string().min(1),
  seq: z.number().int().positive(),
  stream: z.enum(['cmd', 'stdout', 'stderr', 'note']),
  text: z.string().max(8192),
  at: z.string().datetime(),
}).strict();
export type SandboxOutputChunk = z.infer<typeof SandboxOutputChunk>;

/** 单个沙箱留存输出的总上限；超过后丢弃中间部分、保留头部与最新内容。 */
export const SANDBOX_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;

export const WorkstationState = z.enum(['provisioning', 'online', 'offline', 'failed', 'stopped']);
export type WorkstationState = z.infer<typeof WorkstationState>;
