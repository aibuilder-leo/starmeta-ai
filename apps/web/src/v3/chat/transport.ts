import { ChatTurn, ChatView, type ChatSummary } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import { post, rd, RdApiError } from '../http';

const base = '/api/chats';
const chatPath = (id: string) => base + '/' + encodeURIComponent(id);

export const chatApi = {
  list: (signal: AbortSignal) => rd<{ chats: ChatSummary[] }>(base, { signal }),
  create: () => post<ChatSummary>(base),
  send: (id: string, text: string) => post<ChatTurn>(chatPath(id) + '/messages', { text }, true),
  stop: (id: string, turnId: string) => post<void>(chatPath(id) + '/cancel', { turnId }),
};

export function openChatStream(id: string, signal: AbortSignal, handlers: {
  snapshot: (view: ChatView) => void;
  turn: (turn: ChatTurn) => void;
  disconnected: (error?: string) => void;
}): void {
  void (async () => {
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<string> | undefined;
      try {
        const response = await rdFetch(chatPath(id) + '/stream', { headers: { Accept: 'text/event-stream' }, signal });
        if (!response.ok || !response.body) throw new RdApiError('无法读取对话', response.status);
        reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value;
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const [event, data] = frame.split('\n', 2);
            if (!data?.startsWith('data: ') || signal.aborted) continue;
            if (event === 'event: snapshot') handlers.snapshot(ChatView.parse(JSON.parse(data.slice(6))));
            if (event === 'event: turn') handlers.turn(ChatTurn.parse(JSON.parse(data.slice(6))));
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RdApiError && [401, 403, 404].includes(error.status)) {
          handlers.disconnected(error.message);
          return;
        }
      } finally {
        await reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
      if (signal.aborted) return;
      handlers.disconnected();
      await new Promise<void>((resolve) => {
        const abort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 1500);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  })();
}
