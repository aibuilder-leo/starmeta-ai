import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { replyStyle } from '../src/plain-language';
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
    for (const request of requests) {
      const system = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      expect(system).toContain(replyStyle);
      expect(system).toContain('只有文字对话能力');
    }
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

it('sends only this turn to history planning and answering, and no source to the model on denial', async () => {
  const data = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'starmate-history-'));
  const model = await startMockModel({frames: () => sseText('旧回答不可重放')});
  const plans: object[] = [];
  const runtime = new DshChatRuntime(data, {baseUrl:model.baseUrl, model:'chat-fixture'}, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.stream) return fetch(url,init);
    plans.push(body.messages);
    return Response.json({choices:[{message:{tool_calls:[{function:{
      name:'read_my_history', arguments:JSON.stringify({kind:'messages',group:'验收群'}),
    }}]}}]});
  });
  try {
    const history = vi.fn().mockResolvedValue({active:()=>true,data:{messages:['资料原文']}});
    const turn = {chatId:randomUUID(), text:'查验收群的群消息', emit:vi.fn(), signal:AbortSignal.timeout(40000), history};
    await runtime.run(turn);
    await runtime.run(turn);
    history.mockResolvedValue(undefined);
    turn.emit.mockClear();
    await runtime.run(turn);
    expect(JSON.stringify(plans)).not.toMatch(/旧回答不可重放|资料原文/);
    expect(plans).toHaveLength(3);
    expect(JSON.stringify(plans)).not.toContain(JSON.stringify(replyStyle).slice(1,-1));
    expect(model.seen[1]!.body.messages[0]?.content).toContain(replyStyle);
    expect(model.seen).toHaveLength(2);
    expect(JSON.stringify(model.seen[1]!.body.messages)).toContain('资料原文');
    expect(JSON.stringify(model.seen[1]!.body.messages)).not.toContain('旧回答不可重放');
    expect(model.seen[1]!.body.tools).toBeUndefined();
    expect(turn.emit).toHaveBeenCalledWith(expect.stringContaining('我只能查你保存的纪要和已核验的群'));
  } finally {
    await model.close();
    rmSync(data,{recursive:true,force:true});
  }
});
