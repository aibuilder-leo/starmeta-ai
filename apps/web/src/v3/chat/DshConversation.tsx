import { Context } from '@deepseek-ai/cordis';
import {
  MutableSessionEventSource, type ISessions, type SessionBinding, type SessionFace, type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client';
import { apply as installChat } from '@deepseek-ai/dsh-client-ui-chat/client';
import { apply as installConversation, type ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { apply as installFileDrag } from '@deepseek-ai/dsh-client-ui-file-drag/client';
import { apply as installRenderer } from '@deepseek-ai/dsh-client-ui-renderer/client';
import { apply as installSession } from '@deepseek-ai/dsh-client-ui-session/client';
import type { PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { createContext, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatPrompt, type ChatTurn } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { nativeEvents } from './native-events';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    main: { kind: 'keyed'; scope: 'root' };
  }
}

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
const accepted = { ok: true, value: { accepted: true } } as const;
const chatPanel = createContext<ReactNode>(undefined);

function ChatBody({ renderSlot }: ConversationViewsProps) {
  return useContext(chatPanel) ?? renderSlot('conversation.session', {});
}

function KeyboardHints() {
  return <div className="v3-chat-shortcuts"><kbd>Enter</kbd> 发送 <span aria-hidden="true">·</span> <kbd>Shift + Enter</kbd> 换行</div>;
}

const conversationSlots = { views: ChatBody };

interface ChatActions {
  send(text: string, signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

function createNativeView(chatId: string, actions: ChatActions) {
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
  const allowed = observable(true);
  const denied = observable(false);
  const failure = (op: 'send' | 'stop', cause: unknown) => {
    const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '对话请求失败';
    const error = Object.assign(new Error(message), {
      code: 'gateway/internal' as const, details: {}, isDSHRemoteError: true as const,
    });
    status.set({ ...status.getSnapshot(), promptError: { op, error } });
    return { ok: false, error } as const;
  };
  const prompt: SessionFace['prompt'] = async (content, _mode, signal) => {
    const input = content[0];
    if (content.length !== 1 || input?.type !== 'text') return failure('send', '此对话仅支持文字消息');
    const parsed = ChatPrompt.safeParse(input.text);
    if (!parsed.success) return failure('send', '请输入 1 到 8000 个字符');
    try {
      await actions.send(parsed.data, signal);
      status.set({ ...status.getSnapshot(), promptError: null });
      return accepted;
    } catch (error) {
      return failure('send', error);
    }
  };
  const cancel: SessionFace['cancel'] = async () => {
    try {
      await actions.stop();
      status.set({ ...status.getSnapshot(), promptError: null });
      return accepted;
    } catch (error) {
      return failure('stop', error);
    }
  };
  const beginSubmission: SessionFace['beginSubmission'] = () => ({
    requestId: browserRequestId() as ReturnType<SessionFace['beginSubmission']>['requestId'],
    abandon: idle,
  });
  const binding = {
    sessionId, ctx, eventSource: events,
    session: {
      sessionId, getSnapshot: status.getSnapshot, subscribe: status.subscribe,
      projections: { faceOf: () => empty },
      beginSubmission, prompt, cancel,
      loadOlder: async () => undefined, consumeOlder: idle, loadThrough: async () => undefined,
    },
  } as unknown as SessionBinding;
  const sessions = {
    binding: (id: SessionId) => id === sessionId ? binding : undefined,
    scope: (id: SessionId) => id === sessionId ? ctx : undefined,
    scopeOf: () => sessionId,
    sessionOf: () => binding.session,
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
  provide('remoteAccess', {
    source: (_kind: string, id: string, action: string) =>
      id === sessionId && (action === 'session/prompt' || action === 'session/cancel') ? allowed : denied,
  });
  provide('connection', { state: observable({ phase: 'connected' }) });
  provide('fileUpload', {});
  provide('uiWorkspace', { openSession: idle });
  provide('sidebarRight', { openResource: () => { throw new Error('对话无权访问项目文件'); } });

  installRenderer(ctx);
  const locale = new LocaleRuntime(ctx, undefined, { languages: ['zh-CN'], preference: 'zh-CN' });
  ctx.effect(() => locale.addLanguage({ id: 'zh-CN', label: '简体中文', fallback: 'zh' }));
  ctx.effect(() => locale.register('conversation', 'zh-CN', { 'placeholder.default': '输入研发问题…' }));
  provide('locale', locale);
  ctx.slots.installLocale(locale);
  ctx.slots.provideRoot({
    props: { useContextMenu: () => ({ getTriggerProps: () => ({}) }) },
    hooks: { workspaces: observable({ phase: 'ready', items: [] }) },
  });
  installFileDrag(ctx);
  installSession(ctx);
  installConversation(ctx);
  installChat(ctx);
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'starmate-keyboard-hints',
  }, KeyboardHints));

  function Root({ renderFactorySlot }: PropsRenderFactories & PropsRenderSlots<'main'>) {
    return <div className="v3-chat-native">
      {renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false }, { slots: conversationSlots })}
    </div>;
  }
  // Declaring the main slot registers DSH's Conversation factory. Render the
  // factory inside StarMate without mounting DSH's workspace navigation.
  ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' } } }, Root);

  let disposed = false;
  return {
    onReady(callback: () => void) {
      // ConversationController is installed by the native plugin. Rendering
      // its Composer before the service activates would fail slot injection.
      ctx.inject(['conversation'], () => { if (!disposed) callback(); });
    },
    update(turns: readonly ChatTurn[]) {
      if (disposed) return;
      events.replace(nativeEvents(turns), false);
      status.set({ ...status.getSnapshot(), running: turns.at(-1)?.state === 'running' });
    },
    setDisabled(disabled: boolean) {
      if (!disposed) ctx.conversation.blocks.set(sessionId, disabled ? { reason: '正在连接对话…' } : undefined);
    },
    render: () => disposed ? null : ctx.slots.renderSlot('root', {}),
    dispose: () => {
      // Lexical detaches the editor after the parent starts unmounting.
      // Keep its native services available until that commit has finished.
      disposed = true;
      queueMicrotask(() => { void ctx.root.fiber.dispose(); });
    },
  };
}

export function DshConversation({ chatId, turns, panel, disabled, send, stop }: {
  chatId?: string;
  turns: readonly ChatTurn[];
  panel?: ReactNode;
  disabled: boolean;
  send: ChatActions['send'];
  stop: ChatActions['stop'];
}) {
  const [native, setNative] = useState<NativeView>();
  const [problem, setProblem] = useState(false);
  const actions = useRef({ send, stop });
  useLayoutEffect(() => { actions.current = { send, stop }; }, [send, stop]);
  useLayoutEffect(() => {
    let view: NativeView | undefined;
    try {
      view = createNativeView(chatId ?? browserRequestId(), {
        send: (text, signal) => actions.current.send(text, signal),
        stop: () => actions.current.stop(),
      });
      const next = view;
      next.onReady(() => setNative(next));
    } catch {
      setProblem(true);
    }
    return () => view?.dispose();
  }, [chatId]);
  useEffect(() => { native?.update(turns); }, [native, turns]);
  useEffect(() => { native?.setDisabled(disabled); }, [native, disabled]);
  return <chatPanel.Provider value={panel}>
    {problem ? <p className="v3-error" role="alert">无法加载 DSH 对话界面，请刷新后重试。</p> : native?.render()}
  </chatPanel.Provider>;
}
