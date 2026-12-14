import { describe, expect, it } from 'vitest';
import { OpenAiCompletionsAdapter } from '../src/dsh-model-adapter';

function packet(calls: unknown[], choice = 0) {
  return { choices: [{ index: choice, delta: { tool_calls: calls } }] };
}
const first = { index: 0, id: 'source-A', type: 'function', function: { name: 'read', arguments: '' } };
const second = { index: 1, id: 'source-B', type: 'function', function: { name: 'skill', arguments: '' } };
const part = { index: 0, id: '', type: 'function', function: { arguments: '{}' } };
const finish = { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };

function adapterFor(events: unknown[], split = false) {
  const lines = [...events, finish, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4 } }]
    .map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n';
  const bytes = new TextEncoder().encode(split ? lines.replaceAll('\n', '\r\n') : lines);
  return new OpenAiCompletionsAdapter({ baseUrl: 'http://127.0.0.1:9/v1', model: 'test' }, async () =>
    new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        else controller.enqueue(bytes);
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
}

async function collect(adapter: OpenAiCompletionsAdapter) {
  const chunks = [];
  for await (const chunk of adapter.stream({ model: 'test', provider: 'test', messages: [] })) chunks.push(chunk);
  return chunks;
}

describe('DSH tool call identity', () => {
  it('retains the source ID on every continuation and the completed block', async () => {
    const chunks = await collect(adapterFor([packet([first]), packet([part])]));
    expect(chunks.filter((chunk) => chunk.type === 'tool-call-delta').map((chunk) => chunk.id)).toEqual(['source-A', 'source-A']);
    expect(chunks.find((chunk) => chunk.type === 'block-end')).toMatchObject({
      block: { type: 'tool-call', id: 'source-A', name: 'read', arguments: '{}' },
    });
  });

  it('keeps parallel calls separate across UTF-8 and CRLF byte splits, text and usage', async () => {
    const chunks = await collect(adapterFor([
      { choices: [{ delta: { content: '查阅' } }] },
      packet([first, second]),
      packet([{ index: 1, function: { arguments: '{"文档":' } }, part]),
      packet([{ index: 1, id: 'source-B', function: { arguments: '"退款"}' } }]),
    ], true));
    expect(chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)).toEqual([
      { type: 'text', text: '查阅' },
      { type: 'tool-call', id: 'source-A', name: 'read', arguments: '{}' },
      { type: 'tool-call', id: 'source-B', name: 'skill', arguments: '{"文档":"退款"}' },
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } });
  });

  it.each([
    ['empty initial ID', [packet([part])]],
    ['missing initial ID', [packet([{ index: 0, function: first.function }])]],
    ['blank ID', [packet([{ ...first, id: ' ' }])]],
    ['non-string ID', [packet([{ ...first, id: 41 }])]],
    ['changed ID', [packet([first]), packet([{ ...part, id: 'source-C' }])]],
    ['reused ID', [packet([first, { ...second, id: first.id }])]],
    ['missing index', [packet([{ id: first.id, function: first.function }])]],
    ['negative index', [packet([{ ...first, index: -1 }])]],
    ['different choice', [packet([first]), packet([part], 1)]],
    ['combined choices', [{ choices: [...packet([first]).choices, ...packet([second], 1).choices] }]],
  ] as const)('rejects %s before emitting any completed tool', async (_, events) => {
    const adapter = adapterFor([...events]);
    let completed = 0;
    const drain = async () => {
      for await (const chunk of adapter.stream({ model: 'test', provider: 'test', messages: [] })) {
        if (chunk.type === 'block-end') completed++;
      }
    };
    await expect(drain()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(completed).toBe(0);
  });
});

describe('DSH context capacity and usage', () => {
  it('reports provider usage with cached prompt tokens counted separately', async () => {
    const chunks = await collect(adapterFor([packet([first])]));
    expect(chunks.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('declares the configured context window only when one is set', async () => {
    const respond = async () => new Response('', { headers: { 'content-type': 'text/event-stream' } });
    const plain = new OpenAiCompletionsAdapter({ baseUrl: 'http://127.0.0.1:9/v1', model: 'test' }, respond);
    expect((await plain.resolveModel('test', 'test')).context).toBeUndefined();
    const sized = new OpenAiCompletionsAdapter({ baseUrl: 'http://127.0.0.1:9/v1', model: 'test', maxTokens: 4096 }, respond, 131072);
    expect(await sized.resolveModel('test', 'test')).toMatchObject({ context: { contextWindow: 131072 }, defaultMaxTokens: 4096 });
  });

  it('maps the proxy context overflow status to the DSH overflow code without provider text', async () => {
    const adapter = new OpenAiCompletionsAdapter({ baseUrl: 'http://127.0.0.1:9/v1', model: 'test' },
      async () => new Response('{"error":"model_context_exceeded"}', { status: 413, headers: { 'content-type': 'application/json' } }));
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' });
  });
});
