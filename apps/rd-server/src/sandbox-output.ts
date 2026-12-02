import type { SandboxOutputChunk } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from './evidence-text';

/**
 * 沙箱输出管道（技术方案第 6 章 / 开发计划 V4 步骤 3）：
 *
 * 1. 入库前脱敏（复用 `evidence-text.ts` 的规则，另加 GitLab 令牌样式）；
 * 2. 按契约单条 ≤ 8 KiB 分片写入 `sandbox_output`；
 * 3. 通过广播回调交给 SSE / 会话过程事件；
 * 4. 返回给模型的内容再脱敏一次，并截断到末尾 ≤ 20 KiB。
 *
 * 调用方（控制面）只在沙箱存在时创建它；没有沙箱时 `starmate_exec` 直接失败。
 */

/** 返回给模型的输出上限（技术方案 6 章：截断到末尾 20 KB）。 */
export const MODEL_OUTPUT_MAX_BYTES = 20 * 1024;
/** 契约 `SandboxOutputChunk.text` 的上限：单条输出最多 8 KiB。 */
export const SANDBOX_CHUNK_MAX_BYTES = 8192;

/** `Store.v3` 的最小结构；只依赖追加方法，避免把存储实现拖进提供方装配。 */
export interface SandboxOutputStore {
  v3: {
    appendSandboxOutput(input: { sandboxId: string; stream: SandboxOutputChunk['stream']; text: string }): {
      seq: number;
      truncated: boolean;
      droppedBytes: number;
    };
  };
}

export interface SandboxOutputOptions {
  sandboxId: string;
  store: SandboxOutputStore;
  /** SSE / 会话过程事件广播：每个已入库分片调用一次，参数已脱敏。 */
  broadcast?: (chunk: SandboxOutputChunk) => void;
  now?: () => string;
  /** 额外需要脱敏的宿主路径（数据目录、工作区根）；不进入模型或证据。 */
  paths?: string[];
}

export interface SandboxOutputSink {
  readonly sandboxId: string;
  /** 脱敏 → 8 KiB 分片 → 入库 → 广播；返回最后一条已入库分片。 */
  emit(stream: SandboxOutputChunk['stream'], text: string): SandboxOutputChunk;
  /** 模型可见内容：再脱敏一次后的末尾，至多 `MODEL_OUTPUT_MAX_BYTES` 个 UTF-8 字节。 */
  modelOutput(): string;
  /** 已入库分片（不含完整输出的额外内存副本之外的通道）。 */
  readonly chunks: SandboxOutputChunk[];
  readonly truncated: boolean;
}

function isContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

/** 取末尾不超过 `maxBytes` 且不切断多字节字符的 UTF-8 后缀。 */
export function truncateTailUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let start = buffer.length - Math.max(0, maxBytes);
  while (start < buffer.length && isContinuationByte(buffer[start]!)) start += 1;
  return { text: buffer.subarray(start).toString('utf8'), truncated: true };
}

/** 按 UTF-8 字符边界把文本切成不超过 `maxBytes` 的分片。 */
function splitUtf8(text: string, maxBytes: number): string[] {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    let end = Math.min(buffer.length, offset + maxBytes);
    while (end < buffer.length && isContinuationByte(buffer[end]!)) end -= 1;
    if (end === offset) {
      // 单个码点被 maxBytes 切断且无法前进：保留剩余全部内容，避免死循环。
      end = buffer.length;
    }
    parts.push(buffer.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  return parts;
}

/** `sanitizeEvidenceText` 未覆盖的 GitLab 令牌样式（glpat-… / glrt-… 等）。 */
const GITLAB_TOKEN = /\bgl(?:pat|rt|ptt|oas|dt|soat|imt|ft|cbt)-[A-Za-z0-9_-]{20,}\b/g;

function redactGitlabTokens(text: string): { text: string; redacted: boolean } {
  const next = text.replace(GITLAB_TOKEN, '[REDACTED]');
  return { text: next, redacted: next !== text };
}

/** 入库与返回模型各做一次：终端装饰、环境凭证、路径与 GitLab 令牌。 */
export function sanitizeSandboxOutput(text: string, options: { maxBytes: number; paths?: string[] }): { text: string; redacted: boolean; truncated: boolean } {
  const first = redactGitlabTokens(text);
  const sanitized = sanitizeEvidenceText(first.text, { maxBytes: options.maxBytes, paths: options.paths });
  const second = redactGitlabTokens(sanitized.text);
  return { text: second.text, redacted: first.redacted || sanitized.redacted || second.redacted, truncated: sanitized.truncated };
}

/** 返回模型前的最后一次截断：末尾 ≤ 20 KiB。 */
export function truncateModelOutput(text: string): string {
  return truncateTailUtf8(text, MODEL_OUTPUT_MAX_BYTES).text;
}

export function createSandboxOutput(options: SandboxOutputOptions): SandboxOutputSink {
  const now = options.now ?? (() => new Date().toISOString());
  const chunks: SandboxOutputChunk[] = [];
  // 只保留模型可见的后缀；沙箱完整输出以 `sandbox_output` 表为准。
  let tail = '';
  let truncated = false;

  function emit(stream: SandboxOutputChunk['stream'], text: string): SandboxOutputChunk {
    const sanitized = sanitizeSandboxOutput(text, { maxBytes: SANDBOX_CHUNK_MAX_BYTES, paths: options.paths });
    const parts = splitUtf8(sanitized.text, SANDBOX_CHUNK_MAX_BYTES);
    let last: SandboxOutputChunk | undefined;
    for (const part of parts) {
      const at = now();
      const appended = options.store.v3.appendSandboxOutput({ sandboxId: options.sandboxId, stream, text: part });
      const chunk: SandboxOutputChunk = { sandboxId: options.sandboxId, seq: appended.seq, stream, text: part, at };
      chunks.push(chunk);
      options.broadcast?.(chunk);
      last = chunk;
      if (appended.truncated) truncated = true;
    }
    // 模型可见后缀：保留 4 倍上限再截断，避免每次 emit 都做完整编码。
    const kept = truncateTailUtf8(tail + sanitized.text, MODEL_OUTPUT_MAX_BYTES * 4);
    if (kept.truncated) truncated = true;
    tail = kept.text;
    // `splitUtf8` 至少返回一个分片，因此 `last` 一定有值（空输出也形成可审计分片）。
    return last!;
  }

  return {
    sandboxId: options.sandboxId,
    emit,
    modelOutput: () => {
      const visible = truncateTailUtf8(tail, MODEL_OUTPUT_MAX_BYTES);
      if (visible.truncated) truncated = true;
      return visible.text;
    },
    chunks,
    get truncated() { return truncated; },
  };
}
