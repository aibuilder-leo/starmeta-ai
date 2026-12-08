import { useEffect, useRef, useState } from 'react';
import type { ChatSummary, ChatTurn, ChatView } from '@starmeta-ai/contracts/rd/browser';
import { v3Link } from '../copy';
import { NavIcon, PlusIcon, TrashIcon } from '../icons';
import { Button, Dialog, IconButton, InlineError, useAction } from '../ui';
import { RdApiError } from '../http';
import { chatApi, openChatStream } from './transport';
import { DshConversation } from './DshConversation';
import './chat.css';

const chatLink = (id?: string) => v3Link(id ? '/chat/' + encodeURIComponent(id) : '/chat');
const emptyTurns: readonly ChatTurn[] = [];

export function ChatPage({ id, onDraft }: { id?: string; onDraft: (text: string) => void }) {
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [view, setView] = useState<ChatView>();
  const [problem, setProblem] = useState<string>();
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'retrying'>('connecting');
  const [draftRevision, setDraftRevision] = useState(0);
  const [toRemove, setToRemove] = useState<ChatSummary>();
  const removal = useAction('无法删除对话，请重试');
  const draftChat = useRef<{ id?: string }>({});
  const listRequest = useRef<AbortController | undefined>(undefined);

  const refresh = () => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    void chatApi.list(request.signal).then((result) => {
      if (!request.signal.aborted) setChats(result.chats);
    }).catch(() => undefined);
  };

  useEffect(() => {
    refresh();
    return () => listRequest.current?.abort();
  }, []);

  useEffect(() => {
    setProblem(undefined);
    setConnection('connecting');
    if (!id) return;
    const controller = new AbortController();
    openChatStream(id, controller.signal, {
      snapshot: (snapshot) => { setView(snapshot); setConnection('ready'); },
      turn: (turn) => {
        setView(current => {
          if (!current || current.chat.id !== id) return current;
          const turns = current.turns.map(item => item.id === turn.id ? turn : item);
          return { ...current, turns: turns.some(item => item.id === turn.id) ? turns : [...turns, turn] };
        });
        if (turn.state !== 'running') refresh();
      },
      disconnected: (message) => {
        setProblem(message);
        setConnection('retrying');
        if (message) refresh();
      },
    });
    return () => controller.abort();
  }, [id]);

  const current = view?.chat.id === id ? view : undefined;
  const turns = current?.turns ?? emptyTurns;
  const last = turns.at(-1);
  const active = last?.state === 'running' ? last : undefined;
  const title = chats.find(chat => chat.id === id)?.title ?? current?.chat.title ?? '新对话';
  const disabled = Boolean(id && connection !== 'ready');
  const newChat = () => {
    draftChat.current = {};
    setDraftRevision(revision => revision + 1);
    location.hash = chatLink();
  };
  const send = async (text: string, signal?: AbortSignal) => {
    if (active) throw new Error('请等待当前回复完成');
    if (disabled || problem) throw new Error('请等待对话重新连接');
    const route = location.hash;
    const draft = draftChat.current;
    let target = id ?? draft.id;
    if (!target) {
      const chat = await chatApi.create();
      setChats(previous => [chat, ...previous.filter(item => item.id !== chat.id)]);
      draft.id = target = chat.id;
    }
    signal?.throwIfAborted();
    const turn = await chatApi.send(target, text);
    if (id) {
      setView(previous => previous?.chat.id === target && !previous.turns.some(item => item.id === turn.id)
        ? { ...previous, turns: [...previous.turns, turn] } : previous);
    } else if (draft === draftChat.current) {
      draftChat.current = {};
      refresh();
      if (!signal?.aborted && location.hash === route) location.hash = chatLink(target);
    }
  };
  const stop = async () => {
    if (active && id) await chatApi.stop(id, active.id);
  };
  const removeChat = () => {
    if (!toRemove) return;
    const target = toRemove.id;
    void removal.run(async () => {
      try { await chatApi.remove(target); }
      catch (error) {
        if (!(error instanceof RdApiError && error.status === 404)) throw error;
      }
      setChats(previous => previous.filter(chat => chat.id !== target));
      setToRemove(undefined);
      if (location.hash === chatLink(target)) newChat();
      refresh();
    });
  };
  const closeRemoval = () => {
    if (removal.busy) return;
    removal.clear();
    setToRemove(undefined);
  };
  const panel = problem ? <InlineError message={problem} onDismiss={newChat} />
    : id && !current ? <p role="status" className="v3-chat-loading">正在读取对话…</p>
      : turns.length ? undefined : <div className="v3-chat-welcome">
        <span className="v3-chat-welcome-mark" aria-hidden="true">星</span>
        <h3>想聊聊什么研发问题？</h3>
        <p>可以发来一段报错、一个需求，或一份待讨论的方案。</p>
      </div>;

  return <div className="v3-page v3-chat-page">
    <div className="v3-chat-layout">
      <aside className="v3-chat-sidebar">
        <header className="v3-chat-sidebar-head">
          <h1>对话</h1>
          <Button onClick={newChat}><PlusIcon size={14} />新对话</Button>
        </header>
        <nav className="v3-chat-history" aria-label="对话历史">
          {chats.map(chat => <div className="v3-chat-history-row" key={chat.id}>
            <a href={chatLink(chat.id)} title={chat.title} aria-current={id === chat.id ? 'page' : undefined}>
              <NavIcon name="chat" /><span className="v3-ellipsis">{chat.title}</span>
            </a>
            <IconButton label={`删除对话 ${chat.title}`} onClick={() => setToRemove(chat)}><TrashIcon size={14} /></IconButton>
          </div>)}
          {!chats.length && <p>暂无历史对话</p>}
        </nav>
      </aside>
      <section className="v3-chat" aria-label={title}>
        <DshConversation key={id ?? draftRevision} chatId={id}
          turns={turns} panel={panel} disabled={disabled || Boolean(problem)} send={send} stop={stop}
          header={preview => <header className="v3-chat-head">
            <div className="v3-chat-heading">
              <span className="v3-chat-heading-icon"><NavIcon name="chat" /></span>
              <h2 className="v3-ellipsis" title={title}>{title}</h2>
            </div>
            {id && connection === 'retrying' && !problem && <span className="v3-muted" role="status">正在重新连接…</span>}
            {preview && <button type="button" className="v3-btn v3-btn-default" aria-expanded={preview.expanded}
              onClick={preview.toggle}>预览</button>}
            {last && !active && <Button onClick={() => onDraft(last.text)}>转为工作项</Button>}
          </header>} />
        {last?.state === 'cancelled' && <p className="v3-muted v3-chat-state" role="status">已停止回复</p>}
      </section>
    </div>
    <Dialog open={Boolean(toRemove)} title="删除对话" onClose={closeRemoval}>
      <p>将永久删除「{toRemove?.title}」及其消息。</p>
      <InlineError message={removal.error} onDismiss={removal.clear} />
      <div className="v3-dialog-actions">
        <Button onClick={closeRemoval} disabled={removal.busy}>取消</Button>
        <Button danger kind="primary" onClick={removeChat} disabled={removal.busy}>{removal.busy ? '正在删除…' : '永久删除'}</Button>
      </div>
    </Dialog>
  </div>;
}
