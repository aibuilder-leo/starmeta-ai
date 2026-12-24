import { Context } from '@deepseek-ai/cordis';
import {
  MutableSessionEventSource, type ISessions, type SessionBinding, type SessionFace, type SessionReference, type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client';
import { apply as installResources } from '@deepseek-ai/dsh-client-resources/client';
import Shortcuts from '@deepseek-ai/dsh-client-shortcuts/client';
import { apply as installChat } from '@deepseek-ai/dsh-client-ui-chat/client';
import { apply as installContextMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client';
import { apply as installConversation, type ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { apply as installFileDrag } from '@deepseek-ai/dsh-client-ui-file-drag/client';
import { apply as installRenderer } from '@deepseek-ai/dsh-client-ui-renderer/client';
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx';
import { bindDocumentViewport } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-viewport.ts';
import Responsive from '@deepseek-ai/dsh-client-ui-responsive/client';
import { apply as installSession } from '@deepseek-ai/dsh-client-ui-session/client';
import { apply as installDocumentPreview } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client';
import { apply as installRightbar } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { createContext, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChatPrompt, type ChatTurn } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { nativeEvents } from './native-events';
import { createPreviewFiles, type DshPreviewDocument } from './preview-files';

interface PreviewControl {
  readonly expanded: boolean;
  toggle(): void;
}

type ChatHeader = (preview?: PreviewControl) => ReactNode;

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
// Embedded conversations use the DSH defaults without a desktop settings host.
function fixedSetting<const T>(value: T) {
  return { get: () => value, getSnapshot: () => value, subscribe: () => idle };
}
const accepted = { ok: true, value: { accepted: true } } as const;
const chatFrame = createContext<{
  panel?: ReactNode;
  header?: ChatHeader;
  hasPreview: boolean;
  document?: DshPreviewDocument;
}>({ hasPreview: false });

function ChatBody({ renderSlot }: ConversationViewsProps) {
  return useContext(chatFrame).panel ?? renderSlot('conversation.session', {});
}

function KeyboardHints() {
  return <div className="v3-chat-shortcuts"><kbd>Enter</kbd> 发送 <span aria-hidden="true">·</span> <kbd>Shift + Enter</kbd> 换行</div>;
}

const conversationSlots = { views: ChatBody };

interface ChatActions {
  send(text: string, signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

function createNativeView(chatId: string, actions: ChatActions, placeholder = '输入研发问题…') {
  const ctx = new Context();
  const sessionId = chatId as SessionId;
  const files = createPreviewFiles(sessionId);
  const panelInfo = observable({ activePanelId: null });
  const rightbar = observable({ shown: false, track: false, fullscreen: false });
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
  const retain: ISessions['retain'] = (id): SessionReference => {
    if (id !== sessionId) throw new Error('预览只能使用当前会话');
    let released = false;
    const release = () => { released = true; };
    return {
      sessionId,
      get binding() {
        if (released) throw new Error('预览会话已释放');
        return binding;
      },
      ready: Promise.resolve(binding),
      release,
      [Symbol.dispose]: release,
    };
  };
  const sessions = {
    retain,
    binding: (id: SessionId) => id === sessionId ? binding : undefined,
    scope: (id: SessionId) => id === sessionId ? ctx : undefined,
    scopeOf: () => sessionId,
    sessionOf: () => binding.session,
    retainInfo: () => retention,
    list: observable({ phase: 'ready', ids: [sessionId], projectionsBySession: {},
      byId: { [sessionId]: { id: sessionId, retainedBy: { mainView: 1 } } } }),
    fork: async () => { throw new Error('此对话不支持分支'); },
  } as unknown as ISessions;
  const settings = observable({ value: {} });
  // The V3 BFF supplies the only Session. Desktop-only actions have no transport.
  const provide = (name: string, service: unknown) => ctx.provide(name as never, service as never);
  provide('sessions', sessions);
  provide('configForms', {
    get: () => ({ ...settings, set: async () => undefined }),
    whileServed: () => idle,
    developerTools: { enabled: observable(false) },
  });
  provide('remote', { $on: () => idle, workspaceFiles: files.workspaceFiles });
  provide('remoteAccess', {
    source: (_kind: string, id: string, action: string) =>
      id === sessionId && (action === 'session/prompt' || action === 'session/cancel') ? allowed : denied,
  });
  provide('connection', { state: observable({ phase: 'connected' }) });
  provide('fileUpload', {});
  provide('uiWorkspace', { openSession: idle });
  provide('layout', {
    panelInfo,
    openRightbar: (track: boolean, fullscreen: boolean) => rightbar.set({ shown: true, track, fullscreen }),
    closeRightbar: () => rightbar.set({ shown: false, track: false, fullscreen: false }),
  });

  installRenderer(ctx);
  ctx.plugin(Responsive);
  installResources(ctx);
  ctx.effect(() => ctx.resources.register(files.provider));
  const locale = new LocaleRuntime(ctx, undefined, { languages: ['zh-CN'], preference: 'zh-CN' });
  ctx.effect(() => locale.addLanguage({ id: 'zh-CN', label: '简体中文', fallback: 'zh' }));
  ctx.effect(() => locale.register('conversation', 'zh-CN', { 'placeholder.default': placeholder }));
  provide('locale', locale);
  ctx.slots.installLocale(locale);
  const DocumentPortal = createDocumentPortal(document);
  ctx.slots.provideRoot({
    props: { useDocumentPortal: () => DocumentPortal, useDocumentViewport: bindDocumentViewport(document) },
    // This BFF has no native pending interactions or desktop read marks.
    hooks: { panelInfo, workspaces: observable({ phase: 'ready', items: [] }), sessionStatus: fixedSetting(new Map()) },
  });
  installFileDrag(ctx);
  installSession(ctx);
  installConversation(ctx, { busyEnter: fixedSetting('queue'), maxConcurrentFileUploads: fixedSetting(2) });
  installChat(ctx);
  ctx.plugin(Shortcuts, { stopSequenceMs: fixedSetting(500) });
  ctx.inject(['shortcuts'], (scope) => {
    installContextMenus(scope, { resolutionTimeoutMs: fixedSetting(1000) });
    scope.inject(['contextMenus'], (sidebarScope) => {
      installRightbar(sidebarScope);
      sidebarScope.inject(['sidebarRightTabs'], scope => installDocumentPreview(scope, {
        office: fixedSetting(undefined), excel: fixedSetting(undefined), newFilePreview: fixedSetting(false),
      }));
    });
  });
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'starmate-keyboard-hints',
  }, KeyboardHints));

  function Root({ renderFactorySlot, renderSlot }: PropsRenderFactories & PropsRenderSlots<'main' | 'rightbar' | 'shell.overlay'>) {
    const { header, hasPreview, document } = useContext(chatFrame);
    const presentation = useSyncExternalStore(rightbar.subscribe, rightbar.getSnapshot);
    const frame = useRef<HTMLDivElement>(null);
    const [frameWidth, setFrameWidth] = useState(0);
    const openedDocument = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
      const element = frame.current;
      if (!element) return;
      const measure = () => setFrameWidth(Math.floor(element.clientWidth));
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      measure();
      return () => observer.disconnect();
    }, []);
    useEffect(() => {
      if (!document || !frameWidth || openedDocument.current === document.version) return;
      const address = files.selectDocument(document);
      openedDocument.current = document.version;
      if (frameWidth >= 768) ctx.sidebarRight.openResource(address);
    }, [document, frameWidth]);
    const width = Math.min(560, Math.max(300, Math.round(frameWidth * .44)));
    const preview: PreviewControl = {
      expanded: presentation.shown,
      toggle() {
        if (presentation.shown) ctx.sidebarRight.toggleExpanded();
        else for (const file of files.latest()) ctx.sidebarRight.openResource(file.address);
      },
    };
    return <>
      {header?.(hasPreview || presentation.shown ? preview : undefined)}
      <div className="v3-dsh-workspace" ref={frame} data-right-track={presentation.track ? '' : undefined}
        style={{ gridTemplateColumns: presentation.track ? `minmax(0, 1fr) ${width}px` : undefined }}>
        <div className="v3-chat-native">
          {renderFactorySlot('conversation.content', {
            variant: 'embedded', phase: 'active', hero: false,
            // StarMate binds this view to a single authorized session.
            onWorkspaceSelected: async () => { throw new Error('此对话不支持切换工作区'); },
          }, { slots: conversationSlots })}
        </div>
        <div className="v3-dsh-rightbar" data-fullscreen={presentation.fullscreen ? '' : undefined}>
          {renderSlot('rightbar', { width, viewportWidth: frameWidth, canShow: frameWidth >= 700 })}
        </div>
      </div>
      {renderSlot('shell.overlay', {})}
    </>;
  }
  // Declaring the main slot registers DSH's Conversation factory. Render the
  // factory inside StarMate without mounting DSH's workspace navigation.
  ctx.slots.register({ name: 'root', children: {
    main: { kind: 'keyed', scope: 'root' },
    rightbar: { kind: 'single', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
  } }, Root);

  let disposed = false;
  return {
    onReady(callback: () => void) {
      // ConversationController is installed by the native plugin. Rendering
      // its Composer before the service activates would fail slot injection.
      ctx.inject(['conversation', 'contextMenus', 'sidebarRight', 'documentPreviews'], () => {
        if (!disposed) callback();
      });
    },
    update(turns: readonly ChatTurn[], useReplyPreview: boolean) {
      if (disposed) return;
      if (useReplyPreview) files.update(turns);
      events.replace(nativeEvents(turns), false);
      status.set({ ...status.getSnapshot(), running: turns.at(-1)?.state === 'running' });
    },
    setDisabled(disabled: boolean) {
      if (disposed) return;
      if (!disabled) files.ready();
      ctx.conversation.blocks.set(sessionId, disabled ? { reason: '正在连接对话…' } : undefined);
    },
    render: () => disposed ? null : ctx.slots.renderSlot('root', {}),
    dispose: () => {
      // Lexical detaches the editor after the parent starts unmounting.
      // Keep its native services available until that commit has finished.
      disposed = true;
      files.ready();
      queueMicrotask(() => { void ctx[Context.root].fiber.dispose(); });
    },
  };
}

export function DshConversation({ chatId, turns, panel, header, disabled, send, stop, documentPreview, placeholder }: {
  chatId?: string;
  turns: readonly ChatTurn[];
  panel?: ReactNode;
  header: ChatHeader;
  documentPreview?: { document?: DshPreviewDocument };
  placeholder?: string;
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
      }, placeholder);
      const next = view;
      next.onReady(() => setNative(next));
    } catch {
      setProblem(true);
    }
    return () => view?.dispose();
  }, [chatId, placeholder]);
  const useReplyPreview = documentPreview === undefined;
  useEffect(() => { native?.update(turns, useReplyPreview); }, [native, turns, useReplyPreview]);
  useEffect(() => { native?.setDisabled(disabled); }, [native, disabled]);
  const document = documentPreview?.document;
  const hasPreview = useReplyPreview ? turns.some(turn => turn.state !== 'running' && turn.reply.trim()) : Boolean(document);
  return <chatFrame.Provider value={{ panel, header, hasPreview, document }}>
    {native?.render() ?? <>{header()}
      {problem && <p className="v3-error" role="alert">无法加载 DSH 对话界面，请刷新后重试。</p>}
    </>}
  </chatFrame.Provider>;
}
