import { Context } from '@deepseek-ai/cordis';
import {
  MutableSessionEventSource, type ISessions, type SessionBinding, type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client';
import { apply as installChat } from '@deepseek-ai/dsh-client-ui-chat/client';
import { apply as installConversation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { apply as installFileDrag } from '@deepseek-ai/dsh-client-ui-file-drag/client';
import { apply as installRenderer } from '@deepseek-ai/dsh-client-ui-renderer/client';
import { apply as installSession } from '@deepseek-ai/dsh-client-ui-session/client';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { useEffect, useState } from 'react';
import type { ChatTurn } from '@starmeta-ai/contracts/rd/browser';
import { nativeEvents } from './native-events';

function observable<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: T) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

type NativeView = ReturnType<typeof createNativeView>;
const idle = () => undefined;

function createNativeView(chatId: string) {
  const ctx = new Context();
  const sessionId = chatId as SessionId;
  const events = new MutableSessionEventSource();
  const status = observable<SessionSnapshot>({
    sessionId, running: false, pendingSubmissions: [], subagent: null, removed: false,
    openState: 'open', openError: null, hasMore: false, historyWasPartial: false,
    loadingOlder: false, historyLoadStatus: 'idle', promptError: null,
    blank: false, lastAgentError: null, promptAttempted: false, awaitingFirstTurn: false,
  });
  const empty = observable(undefined);
  const retention = observable({ referenceCount: 1, retainedBy: { mainView: 1 } });
  const binding = {
    sessionId, ctx, eventSource: events,
    session: {
      sessionId, getSnapshot: status.getSnapshot, subscribe: status.subscribe,
      projections: { faceOf: () => empty },
      loadOlder: async () => undefined, consumeOlder: idle, loadThrough: async () => undefined,
    },
  } as unknown as SessionBinding;
  const sessions = {
    binding: (id: SessionId) => id === sessionId ? binding : undefined,
    retainInfo: () => retention,
    list: observable({ phase: 'ready', ids: [sessionId], byId: { [sessionId]: { id: sessionId, retainedBy: { mainView: 1 } } } }),
    fork: async () => { throw new Error('此对话不支持分支'); },
  } as unknown as ISessions;
  const settings = observable({ value: {} });
  // The V3 BFF supplies the only Session. Desktop-only actions have no transport.
  const provide = (name: string, service: unknown) => ctx.provide(name as never, service as never);
  provide('sessions', sessions);
  provide('configForms', {
    get: () => ({ ...settings, set: async () => undefined }),
    developerTools: { enabled: observable(false) },
  });
  provide('remote', { $on: () => idle });
  provide('remoteAccess', { source: () => observable(false) });
  provide('connection', { state: observable({ phase: 'connected' }) });
  provide('fileUpload', {});
  provide('uiWorkspace', { openSession: idle });
  provide('sidebarRight', { openResource: () => { throw new Error('对话无权访问项目文件'); } });

  installRenderer(ctx);
  const locale = new LocaleRuntime(ctx, undefined, { languages: ['zh-CN'], preference: 'zh' });
  provide('locale', locale);
  ctx.slots.installLocale(locale);
  ctx.slots.provideRoot({ props: { useContextMenu: () => ({ getTriggerProps: () => ({}) }) } });
  installFileDrag(ctx);
  installSession(ctx);
  installConversation(ctx);
  installChat(ctx);

  function Root({ renderSlot }: PropsRenderSlots<'conversation.view'>) {
    return <>{renderSlot('conversation.view', { inspectCall: undefined, viewRequest: null, openView: idle, completeViewRequest: idle })}</>;
  }
  ctx.slots.register({ name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } }, Root);

  return {
    update(turns: readonly ChatTurn[]) {
      events.replace(nativeEvents(turns), false);
      status.set({ ...status.getSnapshot(), running: turns.at(-1)?.state === 'running' });
    },
    render: () => ctx.slots.renderSlot('root', {}),
    dispose: () => { void ctx.root.fiber.dispose(); },
  };
}

export function DshTranscript({ chatId, turns }: { chatId: string; turns: ChatTurn[] }) {
  const [native, setNative] = useState<NativeView>();
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    let view: NativeView | undefined;
    try {
      view = createNativeView(chatId);
      setNative(view);
    } catch {
      setProblem(true);
    }
    return () => view?.dispose();
  }, [chatId]);
  useEffect(() => { native?.update(turns); }, [native, turns]);
  return <div className="v3-chat-transcript" aria-label="消息" data-conversation-scroll="">
    {problem ? <p className="v3-error" role="alert">无法加载 DSH 对话界面，请刷新后重试。</p> : native?.render()}
  </div>;
}
