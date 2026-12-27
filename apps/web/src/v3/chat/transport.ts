import { ChatTurn, ChatView, type ChatSummary, type DiscoverySource } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import { post, rd, RdApiError } from '../http';

const defaultCollection = '/api/chats';
const chatPath = (collection: string, id: string) => collection + '/' + encodeURIComponent(id);

export function createChatApi(collection = defaultCollection) {
  return {
    list: (signal: AbortSignal) => rd<{ chats: ChatSummary[] }>(collection, { signal }),
    create: (projectId?: string, employeeId?: string) => post<ChatSummary>(collection, projectId || employeeId ? { ...(projectId ? { projectId } : {}), ...(employeeId ? { employeeId } : {}) } : undefined),
    send: (id: string, text: string) => post<ChatTurn>(chatPath(collection, id) + '/messages', { text }, true),
    stop: (id: string, turnId: string) => post<void>(chatPath(collection, id) + '/cancel', { turnId }),
  };
}
export const chatApi = {
  ...createChatApi(),
  fromDiscovery:(projectId:string,discovery:DiscoverySource)=>post<ChatSummary>(defaultCollection,{projectId,discovery}),
  remove: (id: string) => rd<void>(chatPath(defaultCollection, id), { method: 'DELETE' }),
};

export function openChatStream(id: string, signal: AbortSignal, handlers: {
  snapshot: (view: ChatView) => void;
  turn: (turn: ChatTurn) => void;
  disconnected: (error?: string) => void;
}, collection = defaultCollection): void {
  void (async () => {
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<string> | undefined;
      try {
        const response = await rdFetch(chatPath(collection, id) + '/stream', { headers: { Accept: 'text/event-stream' }, signal });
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
