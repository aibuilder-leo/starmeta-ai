import { replyStyle } from '../plain-language';
import { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { HarnessSdkJsonRpcServer } from '@deepseek-ai/dsh-sdk-jsonrpc-server';
import { OpenAiCompletionsAdapter } from '../dsh-model-adapter';

export const name = 'starmate-chat-bridge';
export const inject = ['llm', 'agents', 'tools', 'systemPrompt', 'sessionPersistence'];

export function apply(ctx: Context, config: { port: number; token: string; home: string; chatId: string; system?: string }): void {
  const transport = new JsonRpcLineTransport(process.stdin, process.stdout);
  const sdk = new HarnessSdkJsonRpcServer(ctx, transport);
  const sessionId = SessionId(config.chatId);
  const provider = 'starmate';
  const model = 'proxy-bound';

  const system = config.system ?? ('你是星伴的研发对话助手。你可以解释技术问题、分析用户提供的内容和拟定方案。当前会话只有文字对话能力。需要修改代码或执行命令时，请用户把需求转成任务卡。\n' + replyStyle);
  ctx.systemPrompt.section({ name: 'starmate-conversation', order: -1000, text: system, interpolate: false });
  class ChatAdapter extends OpenAiCompletionsAdapter {
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (options.tools?.length) throw new Error('chat.tools_unavailable');
      for await (const chunk of super.stream(options)) {
        if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') throw new Error('chat.tools_unavailable');
        if (chunk.type === 'text-delta') transport.notify('starmate.chat.delta', { text: chunk.text });
        yield chunk;
      }
    }
  }
  ctx.llm.registerAdapter([provider], new ChatAdapter({
    baseUrl: `http://127.0.0.1:${config.port}/model`, model, apiKey: config.token,
  }, fetch));

  transport.onRequest(async (method, params) => {
    if (method === 'initialize') {
      await (ctx.get('loader') as unknown as { await(): Promise<void> }).await();
      const initialized = await sdk.initialize({ cwd: config.home, provider, model });
      const persistence = ctx.get('sessionPersistence') as unknown as { stat(id: string): Promise<unknown> };
      if (await persistence.stat(sessionId)) await sdk.resume({ sessionId });
      return initialized;
    }
    if (method === 'shutdown') {
      setImmediate(() => { void (async () => {
        await sdk.shutdown();
        await ctx[Context.root].fiber.dispose();
        process.exit(0);
      })().catch(() => process.exit(1)); });
      return {};
    }
    if (method === 'session/wait') return sdk.wait({ sessionId });
    if (method === 'session/prompt' && typeof params.text === 'string') {
      return sdk.prompt({ sessionId, contentBlocks: [{ type: 'text', text: params.text }] });
    }
    throw new Error('chat.method_unavailable');
  });
  transport.start();
}
