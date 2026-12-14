import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter, LlmError, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type RequestMessage, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm';
import type { DshModelConfig } from './dsh-coding';
export class OpenAiCompletionsAdapter extends LlmAdapter {
  /** `contextWindow` lets DSH meter token pressure; without it automatic compaction stays off. */
  constructor(private readonly config: DshModelConfig, private readonly fetchImpl: typeof fetch, private readonly contextWindow?: number) { super(); }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const info = await super.resolveModel(provider, model, signal);
    return { ...info, ...(this.contextWindow ? { context: { contextWindow: this.contextWindow } } : {}),
      ...(this.contextWindow && this.config.maxTokens ? { defaultMaxTokens: this.config.maxTokens } : {}) };
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const key = this.config.apiKey;
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream' };
    if (key) headers.authorization = `Bearer ${key}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: options.signal,
        headers,
        body: JSON.stringify({
          model: this.config.model,
          stream: true,
          temperature: 0,
          ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
          messages: openAiMessages(options),
          ...(options.tools?.length ? { tools: options.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
        }),
      });
    } catch (error) {
      throw new LlmError(redact(error instanceof Error ? error.message : '模型请求失败', key), 'TRANSPORT');
    }
    // The parent proxy answers 413 only for a recognised provider context overflow.
    if (response.status === 413) throw new LlmError('模型上下文超过上限', CONTEXT_WINDOW_EXCEEDED_CODE);
    if (!response.ok || !response.body) throw new LlmError(`模型请求失败（HTTP ${response.status}）`, `HTTP_${response.status}`);
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new LlmError('模型响应不是 SSE', 'INVALID_RESPONSE');
    yield* parseCompletions(response.body);
  }
}

function openAiMessages(options: GenerateOptions): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (options.system) messages.push({ role: 'system', content: options.system });
  for (const message of options.messages) messages.push(openAiMessage(message));
  return messages;
}

function openAiMessage(message: RequestMessage): Record<string, unknown> {
  const text = message.content.filter((item) => item.type === 'text').map((item) => item.text).join('');
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.source.callId, content: text };
  if (message.role === 'developer') return { role: 'system', content: text };
  if (message.role === 'assistant') {
    const calls = message.content.filter((item) => item.type === 'tool-call').map((item) => ({ id: item.id, type: 'function', function: { name: item.name, arguments: item.arguments } }));
    return { role: 'assistant', content: text || null, ...(calls.length > 0 ? { tool_calls: calls } : {}) };
  }
  return { role: message.role, content: text };
}

async function* parseCompletions(body: ReadableStream<Uint8Array>): AsyncIterable<StreamChunk> {
  const blocks = new Map<number, { kind: 'text'; text: string } | { kind: 'tool'; id: string; name: string; args: string }>();
  const toolIndexes = new Map<number, number>();
  const toolIds = new Set<string>();
  let nextIndex = 0;
  let textIndex: number | undefined;
  let buffer = '';
  let finish: 'stop' | 'tool-calls' | 'max-tokens' = 'stop';
  let usage: TokenUsage | undefined;
  let receivedDone = false;
  let receivedFinish = false;
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    // A CRLF separator can span two upstream chunks.
    buffer = (buffer + decoder.decode(bytes, { stream: true })).replaceAll('\r\n', '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (data === '[DONE]') receivedDone = true;
      else if (data) {
        const parsed = JSON.parse(data) as { usage?: unknown; choices?: Array<{ index?: number; delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }> };
        usage = tokenUsage(parsed.usage) ?? usage;
        const choice = parsed.choices?.[0];
        // The adapter requests one choice. Never join calls across alternatives.
        if ((parsed.choices?.length ?? 0) > 1 || (choice?.index !== undefined && choice.index !== 0)) {
          throw new LlmError('工具流包含意外的候选分支', 'INVALID_RESPONSE');
        }
        if (choice?.delta?.content) {
          if (textIndex === undefined) {
            textIndex = nextIndex++;
            blocks.set(textIndex, { kind: 'text', text: '' });
            yield { type: 'block-start', index: textIndex, blockType: 'text' };
          }
          const block = blocks.get(textIndex);
          if (block?.kind === 'text') block.text += choice.delta.content;
          yield { type: 'text-delta', index: textIndex, text: choice.delta.content };
        }
        for (const tool of choice?.delta?.tool_calls ?? []) {
          if (!Number.isSafeInteger(tool.index) || tool.index < 0) throw new LlmError('工具调用序号无效', 'INVALID_RESPONSE');
          let index = toolIndexes.get(tool.index);
          if (index === undefined) {
            if (typeof tool.id !== 'string' || !tool.id.trim() || toolIds.has(tool.id)) {
              throw new LlmError('工具调用编号缺失或重复', 'INVALID_RESPONSE');
            }
            toolIds.add(tool.id);
            index = nextIndex++;
            toolIndexes.set(tool.index, index);
            blocks.set(index, { kind: 'tool', id: tool.id, name: '', args: '' });
            yield { type: 'block-start', index, blockType: 'tool-call' };
          }
          const block = blocks.get(index);
          if (!block || block.kind !== 'tool') throw new LlmError('工具流块不正确', 'INVALID_RESPONSE');
          // Some providers send id: "" on every argument fragment. DSH requires
          // every delta and its final result to share the original tool source.
          if (tool.id != null && tool.id !== '' && tool.id !== block.id) {
            throw new LlmError('工具调用编号前后不一致', 'INVALID_RESPONSE');
          }
          block.name += tool.function?.name ?? '';
          block.args += tool.function?.arguments ?? '';
          yield { type: 'tool-call-delta', index, id: ToolCallId(block.id), argumentsDelta: tool.function?.arguments ?? '' };
        }
        if (choice?.finish_reason) {
          receivedFinish = true;
          finish = choice.finish_reason === 'tool_calls' ? 'tool-calls' : choice.finish_reason === 'length' ? 'max-tokens' : 'stop';
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  if (!receivedDone || !receivedFinish) throw new LlmError('模型流被截断', 'INVALID_RESPONSE');
  for (const [index, block] of blocks) {
    yield block.kind === 'text'
      ? { type: 'block-end', index, block: { type: 'text', text: block.text } }
      : { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(block.id), name: block.name, arguments: block.args } };
  }
  // Provider-reported usage lets the DSH token meter price context pressure exactly instead of estimating.
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: { kind: finish } };
}

/** OpenAI-compatible usage: prompt_tokens includes cached tokens, which DSH counts separately. */
function tokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown }; prompt_cache_hit_tokens?: unknown };
  const count = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? item : undefined;
  const prompt = count(value.prompt_tokens);
  const completion = count(value.completion_tokens);
  if (prompt === undefined || completion === undefined) return undefined;
  const cached = Math.min(prompt, count(value.prompt_tokens_details?.cached_tokens) ?? count(value.prompt_cache_hit_tokens) ?? 0);
  return { inputTokens: prompt - cached, outputTokens: completion, totalTokens: prompt + completion, ...(cached ? { cacheReadTokens: cached } : {}) };
}


function redact(text: string, secret?: string): string { return secret ? text.split(secret).join('[REDACTED]') : text; }
