import { useEffect, useMemo, useRef, useState } from 'react';
import { HandoffMarkdown, type ChatTurn, type WorkHandoff, type WorkHandoffs } from '@starmeta-ai/contracts/rd/browser';
import { DshConversation } from '../chat/DshConversation';
import { createChatApi, openChatStream } from '../chat/transport';
import { post } from '../http';
import { Avatar, Button, InlineError, Status, Time, useAction } from '../ui';
import '../chat/chat.css';
import './handoff.css';

interface WorkspaceProps {
  taskId: string;
  work: WorkHandoffs;
  refresh: () => void;
  notify: (message: string) => void;
}

const emptyTurns: readonly ChatTurn[] = [];
const handoffPath = (taskId: string) => '/api/sessions/' + encodeURIComponent(taskId) + '/handoffs';

export function HandoffWorkspace(props: WorkspaceProps) {
  const [startNew, setStartNew] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const { work } = props;
  const pending = work.handoffs.find(item => item.state === 'pending');
  const record = pending ?? (startNew ? undefined : work.handoffs.find(item => item.id === selectedId) ?? work.handoffs[0]);

  if (record) return <HandoffReview key={record.id} {...props} record={record}
    onNew={() => { setStartNew(true); setSelectedId(undefined); }}
    onSelect={setSelectedId} />;
  if (!work.canDraft) return <p className="v3-empty">当前工作项没有交接记录。</p>;
  return <HandoffDraft {...props} fresh={startNew} onSent={() => setStartNew(false)} />;
}

function HandoffDraft({ taskId, work, refresh, notify, fresh, onSent }: WorkspaceProps & { fresh: boolean; onSent: () => void }) {
  const collection = '/api/sessions/' + encodeURIComponent(taskId) + '/handoff/chats';
  const chat = useMemo(() => createChatApi(collection), [collection]);
  const currentChat = useRef<string | undefined>(undefined);
  const [chatId, setChatId] = useState<string>();
  const [turns, setTurns] = useState<readonly ChatTurn[]>(emptyTurns);
  const [ready, setReady] = useState(fresh);
  const [readError, setReadError] = useState<string | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [recipientId, setRecipientId] = useState('');
  const submit = useAction('交接发送失败');

  useEffect(() => {
    if (fresh) return;
    const controller = new AbortController();
    void chat.list(controller.signal).then(({ chats }) => {
      if (controller.signal.aborted) return;
      currentChat.current = chats[0]?.id;
      setChatId(currentChat.current);
      setReady(!currentChat.current);
      setReadError(null);
    }).catch(() => {
      if (!controller.signal.aborted) setReadError('无法读取交接对话');
    });
    return () => controller.abort();
  }, [chat, fresh, listRevision]);

  useEffect(() => {
    if (!chatId) return;
    const controller = new AbortController();
    openChatStream(chatId, controller.signal, {
      snapshot: (value) => { setTurns(value.turns); setReady(true); setReadError(null); },
      turn: (turn) => setTurns(previous => previous.some(item => item.id === turn.id)
        ? previous.map(item => item.id === turn.id ? turn : item)
        : [...previous, turn]),
      disconnected: (message) => { setReady(false); if (message) setReadError(message); },
    }, collection);
    return () => controller.abort();
  }, [chatId, collection, listRevision]);

  const send = async (text: string, signal?: AbortSignal) => {
    let id = currentChat.current;
    if (!id) {
      const created = await chat.create();
      id = currentChat.current = created.id;
    }
    signal?.throwIfAborted();
    const turn = await chat.send(id, text);
    if (signal?.aborted) return;
    if (id !== chatId) {
      setReady(false);
      setChatId(id);
    } else {
      setTurns(previous => previous.some(item => item.id === turn.id) ? previous : [...previous, turn]);
    }
    const mentioned = work.candidates.filter(person => person.displayName.trim().length > 1 && text.includes(person.displayName.trim()));
    if (mentioned.length === 1) setRecipientId(mentioned[0]!.userId);
  };

  const running = turns.at(-1)?.state === 'running' ? turns.at(-1) : undefined;
  const draftTurn = turns.findLast(turn => turn.state === 'completed');
  const draft = draftTurn ? HandoffMarkdown.safeParse(draftTurn.reply) : undefined;
  const draftIndex = draftTurn ? turns.indexOf(draftTurn) + 1 : 0;
  const document = draft?.success && draftTurn ? {
    path: draftIndex > 1 ? '交接草稿-' + draftIndex + '.md' : '交接草稿.md',
    version: draftTurn.id, text: draft.data,
  } : undefined;
  const recipient = work.candidates.find(person => person.userId === recipientId);
  const visibleTurns = useMemo(() => turns.map(turn => {
    if (turn.state !== 'completed') return { ...turn, reply: '' };
    const reply = HandoffMarkdown.safeParse(turn.reply).success
      ? '已整理交接草稿。可以在右栏查看，或继续补充信息。'
      : '这份草稿为空或超出长度限制，可以继续说一遍要交接的要点。';
    return { ...turn, reply };
  }), [turns]);

  const submitDraft = () => {
    if (!chatId || !document || !draftTurn || !recipient || !ready || running) return;
    void submit.run(async () => {
      await post<void>(handoffPath(taskId), {
        recipientId: recipient.userId,
        expectedResponsibleId: work.responsible?.userId ?? null,
        chatId, turnId: draftTurn.id,
      }, true);
      onSent();
      refresh();
      notify('交接已发送，等待 ' + recipient.displayName + ' 接手');
    });
  };

  const noCandidates = !work.candidates.length;
  const introduction = <div className="v3-handoff-intro">
    <h2>交接这项工作</h2>
    <p>{noCandidates ? '请先在项目成员中添加一位可以接手的同事。'
      : '说说要交给谁、已经做到哪、接下来需要做什么。SkyCoder 会把这些内容整理成可预览的交接草稿。'}</p>
  </div>;
  return <section className="v3-chat v3-handoff-workspace" aria-label="工作项交接对话">
    <DshConversation turns={visibleTurns}
      documentPreview={{ document }} placeholder="告诉 SkyCoder 要交接的内容…"
      panel={turns.length ? undefined : introduction} disabled={!ready || noCandidates || submit.busy}
      send={send} stop={async () => { if (chatId && running) await chat.stop(chatId, running.id); }}
      header={preview => <div className="v3-handoff-toolbar">
        <div className="v3-handoff-toolbar-main">
          <label className="v3-handoff-recipient">
            <span>接手人</span>
            <select value={recipient?.userId ?? ''} onChange={event => setRecipientId(event.target.value)} disabled={noCandidates || submit.busy}>
              <option value="">选择项目成员</option>
              {work.candidates.map(person => <option key={person.userId} value={person.userId}>{person.displayName}</option>)}
            </select>
          </label>
          <div className="v3-handoff-actions">
            {preview && <button type="button" className="v3-btn v3-btn-default" aria-expanded={preview.expanded} onClick={preview.toggle}>预览交接草稿</button>}
            <Button kind="primary" onClick={submitDraft} disabled={!recipient || !document || !ready || Boolean(running) || submit.busy}>确认发起交接</Button>
          </div>
        </div>
        <InlineError message={submit.error} onDismiss={submit.clear} />
        <InlineError message={readError} onRetry={() => setListRevision(value => value + 1)} onDismiss={() => setReadError(null)} />
      </div>} />
  </section>;
}

const stateLabel = { pending: '待接手', accepted: '已接手', withdrawn: '已撤回' } as const;

function HandoffReview({ taskId, work, record, onNew, onSelect, refresh, notify }: WorkspaceProps & {
  record: WorkHandoff; onNew: () => void; onSelect: (id: string) => void;
}) {
  const action = useAction();
  const decide = (decision: 'accept' | 'withdraw') => {
    void action.run(async () => {
      await post<void>(handoffPath(taskId) + '/' + encodeURIComponent(record.id) + '/decision', { decision });
      refresh();
      notify(decision === 'accept' ? '已接手，工作项负责人已更新' : '交接已撤回');
    });
  };
  const summary = <div className="v3-handoff-review-body">
    <Status tone={record.state === 'pending' ? 'warn' : record.state === 'accepted' ? 'ok' : 'muted'}>{stateLabel[record.state]}</Status>
    <h2>{record.state === 'accepted' ? '交接已完成' : record.state === 'withdrawn' ? '交接已撤回' : '工作项交接'}</h2>
    <dl className="v3-handoff-details">
      <div><dt>发起人</dt><dd>{record.sender.displayName}</dd></div>
      <div><dt>接手人</dt><dd><Avatar name={record.recipient.displayName} id={record.recipient.userId} /><span>{record.recipient.displayName}</span></dd></div>
      <div><dt>当前负责人</dt><dd>{work.responsible?.displayName ?? '未指定'}</dd></div>
      <div><dt>{record.decidedAt ? '处理时间' : '发起时间'}</dt><dd><Time value={record.decidedAt ?? record.createdAt} /></dd></div>
    </dl>
    {record.state === 'pending' && <p>接手人确认后，工作项负责人会更新。</p>}
  </div>;
  return <section className="v3-chat v3-handoff-workspace v3-handoff-review" aria-label="交接记录">
    <DshConversation chatId={record.id} turns={emptyTurns} panel={summary} disabled={false}
      send={async () => { throw new Error('交接记录为只读'); }} stop={async () => undefined}
      documentPreview={{ document: { path: '交接说明.md', version: record.id, text: record.markdown } }}
      header={preview => <div className="v3-handoff-toolbar">
        <div className="v3-handoff-toolbar-main">
          {work.handoffs.length > 1 && !work.handoffs.some(item => item.state === 'pending') ? <label className="v3-handoff-recipient">
            <span>交接记录</span>
            <select value={record.id} onChange={event => onSelect(event.target.value)}>
              {work.handoffs.map(item => <option key={item.id} value={item.id}>{item.recipient.displayName} · {stateLabel[item.state]}</option>)}
            </select>
          </label> : <strong>交接记录</strong>}
          <div className="v3-handoff-actions">
            {preview && <button type="button" className="v3-btn v3-btn-default" aria-expanded={preview.expanded} onClick={preview.toggle}>预览交接说明</button>}
            {record.canWithdraw && <Button kind="ghost" disabled={action.busy} onClick={() => decide('withdraw')}>撤回交接</Button>}
            {record.canAccept && <Button kind="primary" disabled={action.busy} onClick={() => decide('accept')}>确认接手</Button>}
            {work.canDraft && !work.handoffs.some(item => item.state === 'pending') && <Button onClick={onNew}>发起新交接</Button>}
          </div>
        </div>
        <InlineError message={action.error} onDismiss={action.clear} />
      </div>} />
  </section>;
}
