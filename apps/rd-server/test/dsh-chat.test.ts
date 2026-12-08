import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DshChatRuntime } from '../src/chat/runtime';
import { sseText, startMockModel } from './helpers/mock-model';

it('keeps DSH chat history across isolated worker restarts and sends no tools to the model', async () => {
  const data = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'starmate-dsh-chat-'));
  const model = await startMockModel({ frames: () => sseText('合成回复') });
  try {
    const runtime = new DshChatRuntime(data, { baseUrl: model.baseUrl, model: 'chat-fixture', apiKey: 'synthetic-test-key' });
    const chatId = randomUUID();
    const emit = (delta: string) => chunks.push(delta);
    const chunks: string[] = [];
    const signal = AbortSignal.timeout(40_000);
    await runtime.run({ chatId, text: '第一轮', emit, signal });
    await runtime.run({ chatId, text: '第二轮', emit, signal });
    expect(chunks.join('')).toBe('合成回复合成回复');
    expect(model.seen).toHaveLength(2);
    const requests = model.seen.map(request => request.body);
    expect(requests.every(request => request.tools === undefined)).toBe(true);
    expect(requests[1]?.messages.filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => message.content)).toEqual(['第一轮', '合成回复', '第二轮']);
    const history = join(data, 'chat-runtime', chatId);
    expect(existsSync(history)).toBe(true);
    await runtime.removeHistory(chatId);
    expect(existsSync(history)).toBe(false);
  } finally {
    await model.close();
    rmSync(data, { recursive: true, force: true });
  }
});
