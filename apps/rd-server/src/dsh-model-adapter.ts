import { LlmAdapter, LlmError, ToolCallId, type GenerateOptions, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm';
import type { DshModelConfig } from './dsh-coding';
export class OpenAiCompletionsAdapter extends LlmAdapter {
  constructor(private readonly config: DshModelConfig, private readonly fetchImpl: typeof fetch) { super(); }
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
          messages: openAiMessages(options),
          ...(options.tools?.length ? { tools: options.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
        }),
      });
    } catch (error) {
      throw new LlmError(redact(error instanceof Error ? error.message : '模型请求失败', key), 'TRANSPORT');
    }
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
  let nextIndex = 0;
  let textIndex: number | undefined;
  let buffer = '';
  let finish: 'stop' | 'tool-calls' | 'max-tokens' = 'stop';
  let receivedDone = false;
  let receivedFinish = false;
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true }).replaceAll('\r\n', '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (data === '[DONE]') receivedDone = true;
      else if (data) {
        const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }> };
        const choice = parsed.choices?.[0];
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
          let index = toolIndexes.get(tool.index);
          if (index === undefined) {
            index = nextIndex++;
            toolIndexes.set(tool.index, index);
            blocks.set(index, { kind: 'tool', id: tool.id ?? `call_${index}`, name: '', args: '' });
            yield { type: 'block-start', index, blockType: 'tool-call' };
          }
          const block = blocks.get(index);
          if (!block || block.kind !== 'tool') throw new LlmError('工具流块不正确', 'INVALID_RESPONSE');
          block.id = tool.id ?? block.id;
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
  yield { type: 'finish', reason: { kind: finish } };
}


function redact(text: string, secret?: string): string { return secret ? text.split(secret).join('[REDACTED]') : text; }
