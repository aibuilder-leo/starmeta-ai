import { useEffect, useRef, useState } from 'react';
import type { ChatSummary, ChatView } from '@starmeta-ai/contracts/rd/browser';
import { v3Link } from '../copy';
import { Button, InlineError, useAction } from '../ui';
import { chatApi, openChatStream } from './transport';
import { DshTranscript } from './DshTranscript';
import './chat.css';

const chatLink = (id?: string) => v3Link(id ? '/chat/' + encodeURIComponent(id) : '/chat');

export function ChatPage({ id, onDraft }: { id?: string; onDraft: (text: string) => void }) {
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [view, setView] = useState<ChatView>();
  const [problem, setProblem] = useState<string>();
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'retrying'>('connecting');
  const [input, setInput] = useState('');
  const { busy, error, run, clear } = useAction('对话请求失败');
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
      disconnected: (message) => { setProblem(message); setConnection('retrying'); },
    });
    return () => controller.abort();
  }, [id]);

  const current = view?.chat.id === id ? view : undefined;
  const turns = current?.turns ?? [];
  const last = turns.at(-1);
  const active = last?.state === 'running' ? last : undefined;
  const title = chats.find(chat => chat.id === id)?.title ?? current?.chat.title ?? '新对话';
  const canSend = input.trim().length > 0 && !busy && !problem && !active && (!id || connection === 'ready');
  const send = () => {
    if (!canSend) return;
    void run(async () => {
      if (!id) {
        const chat = await chatApi.create();
        setChats(previous => [chat, ...previous]);
        try { await chatApi.send(chat.id, input.trim()); }
        catch (error) { location.hash = chatLink(chat.id); throw error; }
        location.hash = chatLink(chat.id);
      } else {
        const turn = await chatApi.send(id, input.trim());
        setView(previous => previous?.chat.id === id && !previous.turns.some(item => item.id === turn.id)
          ? { ...previous, turns: [...previous.turns, turn] } : previous);
      }
      setInput('');
    });
  };

  return <div className="v3-page v3-chat-page">
    <header className="v3-page-head"><h1>对话</h1><Button kind="default" onClick={() => { setInput(''); location.hash = chatLink(); }}>新对话</Button></header>
    <div className="v3-chat-layout">
      <nav className="v3-chat-history" aria-label="对话历史">
        {chats.map(chat => <a key={chat.id} className="v3-ellipsis" href={chatLink(chat.id)} aria-current={id === chat.id ? 'page' : undefined}>{chat.title}</a>)}
        {!chats.length && <p className="v3-muted">暂无历史对话</p>}
      </nav>
      <section className="v3-chat" aria-label={title}>
        <header className="v3-chat-head">
          <h2 className="v3-ellipsis">{title}</h2>
          {id && connection === 'retrying' && !problem && <span className="v3-muted" role="status">正在重新连接…</span>}
          {last && !active && <Button kind="ghost" onClick={() => onDraft(last.text)}>转为工作项</Button>}
        </header>
        {problem ? <InlineError message={problem} onDismiss={() => { location.hash = chatLink(); }} /> : id && !current
          ? <p role="status" className="v3-chat-empty">正在读取对话…</p>
          : turns.length ? <DshTranscript key={id} chatId={id ?? ''} turns={turns} /> : <p className="v3-chat-empty">要讨论什么研发问题？</p>}
        {last?.state === 'cancelled' && <p className="v3-muted v3-chat-state" role="status">已停止回复</p>}
        <form className="v3-chat-composer" onSubmit={event => { event.preventDefault(); send(); }}>
          <textarea aria-label="对话消息" value={input} maxLength={8000} rows={2}
            placeholder="输入消息，⌘/Ctrl + Enter 发送"
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (!event.nativeEvent.isComposing && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                send();
              }
            }} />
          <div className="v3-chat-actions">
            {active && id ? <Button kind="default" type="button" disabled={busy} onClick={() => { void run(() => chatApi.stop(id, active.id)); }}>停止回复</Button>
              : <Button type="submit" disabled={!canSend}>发送</Button>}
          </div>
        </form>
        {error && <InlineError message={error} onDismiss={clear} />}
      </section>
    </div>
  </div>;
}
