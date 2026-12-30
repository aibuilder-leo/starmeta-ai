import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChatPrompt, GroupAutoRequest, TASK_CARD_QUESTION_LIMIT, TaskCardGenerate, type ChatSummary, type ChatTurn } from '@starmeta-ai/contracts/rd/browser';
import { Markdown } from '../Markdown';
import { MarkdownCopy } from '../MarkdownCopy';
import { chatApi } from '../chat/transport';
import { Voice } from './Voice';
import { useComposer } from './DraftActivity';

const icons = {
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16',
  preview: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12ZM15 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  edit: 'm15 5 4 4M4 20l5-1L21 7a2.8 2.8 0 0 0-4-4L5 15Z',
  expand: 'M14 4h6v6m0-6-7 7m-3 9H4v-6m0 6 7-7',
  collapse: 'M20 10h-6V4m0 6 7-7M4 14h6v6m0-6-7 7',
  quote: 'M10 5 3 12l7 7M3 12h11c4 0 6 2 6 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  stop: 'M6 6h12v12H6Z',
  command: 'M7 7h10v10H7ZM7 7V5a2.5 2.5 0 1 0-2.5 2.5H7Zm10 0V5a2.5 2.5 0 1 1 2.5 2.5H17Zm0 10v2a2.5 2.5 0 1 0 2.5-2.5H17ZM7 17v2a2.5 2.5 0 1 1-2.5-2.5H7Z',
};
function Glyph({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill={name === 'stop' ? 'currentColor' : 'none'}><path d={icons[name]} /></svg>;
}

// The working copy survives navigation. Selection and preview belong to this view.
export function useChatDraft(scope: string, removed?: Pick<ChatSummary, 'id' | 'employeeId'>) {
  const {memory,value:current,patch}=useComposer(scope);
  const input = useRef<HTMLTextAreaElement>(null);
  const [previewFor, setPreview] = useState<string>();
  useLayoutEffect(() => {
    if (!removed) return;
    const key = removed.employeeId ? 'dm:' + removed.employeeId : 'chat:' + removed.id;
    setPreview(previous => previous === key ? undefined : previous);
  }, [removed]);
  const value = current?.text ?? '';
  const update = (text:string) => patch({text});
  const selection = useRef<{ scope: string; text: string; start: number; end: number } | null>(null);
  // Apply a programmatic selection with the value update. A later frame could overwrite a user's selection.
  useLayoutEffect(() => {
    const requested = selection.current;
    selection.current = null;
    const field = input.current;
    if (!requested || requested.scope !== scope || requested.text !== value || !field || field.hidden) return;
    field.focus();
    field.setSelectionRange(requested.start, requested.end);
  }, [current, scope, value]);
  const insert = (text: string, start = text.length, end = start) => {
    selection.current = { scope, text, start, end };
    update(text);
    setPreview(undefined);
  };
  return {
    input, value, update, insert, memory, current, patch, preview: previewFor === scope && Boolean(value),
    togglePreview: () => { if (previewFor === scope) insert(value); else setPreview(scope); },
    clearSent: (sent: string) => {
      if (memory.read(scope)?.text?.trim()===sent) memory.forget(scope);
      setPreview(previous => previous === scope ? undefined : previous);
    },
    // A failed background request can be reopened in its new, private chat.
    recoverIn: (chatId:string, sent:string) => {
      const target = 'chat:' + chatId;
      const original = memory.read(scope);
      if (original?.text?.trim() === sent && !memory.read(target)) memory.change(target,original);
    },
    command: (prefix: string) => insert(prefix + value.replace(/^\s*\/(?:do|review|team)?(?:\s+|$)/iu,'')),
    quote: (reply: string) => insert((value ? value + '\n\n' : '') + reply.split('\n').map(line => '> ' + line).join('\n') + '\n\n'),
  };
}

type Draft = ReturnType<typeof useChatDraft>;

export function Question({ text }: { text: string }) {
  const [original, setOriginal] = useState(false);
  const structured = /[`*_~[\]<>|\\]|^\s*(?:#{1,6}|[-+]|\d+[.)])\s|^ {4}\S|^[-=]{3,}\s*$/mu.test(text);
  return <div className="bubble">
    {structured && !original ? <Markdown className="shell-answer" headingTag="h2" text={text} /> : text}
    {structured && <button type="button" className="original-message" onClick={() => setOriginal(!original)}>
      {original ? '查看排版' : '查看原文'}
    </button>}
  </div>;
}

function MeetingActivity({ value }: { value: NonNullable<ChatTurn['meetingProgress']> }) {
  let label = '正在查询 WPS 会议';
  if (value.stage === 'result') label = '正在整理查询结果';
  if (value.stage === 'reading') label = '正在读取第 ' + (value.checked + 1) + ' / ' + value.target + ' 场转写';
  if (value.stage === 'writing') label = value.read ? '正在提炼会议要点' : '正在整理查询结果';
  return <div className="meeting-activity" role="status" aria-atomic="true">
    <span className="meeting-step">{label}</span>
    {'found' in value && <span>查到 {value.found} 场{value.target > 0 && <> · 已读 {value.read} 场</>}</span>}
    {value.stage === 'reading' && <progress value={value.checked} max={value.target} aria-label="已检查的会议" />}
  </div>;
}

export function ChatReply({ turn, draft }: { turn: ChatTurn; draft: Draft }) {
  const { state, reply } = turn;
  const [original, setOriginal] = useState(false);
  const sourceLabel = original ? '返回回复排版' : '查看回复原文';
  return <>
    {reply && (original ? <pre className="answer-source">{reply}</pre> :
      <Markdown text={reply} className="shell-answer" headingTag="h2" assistantReply />)}
    {state === 'running' && (turn.meetingProgress && !reply
      ? <MeetingActivity value={turn.meetingProgress} />
      : <span className="answer-status" role="status">{reply ? '正在生成…' : '正在思考…'}</span>)}
    {state === 'failed' && <span className="answer-status" role="status">上次回复失败，原问题仍然保留。</span>}
    {state === 'cancelled' && <span className="answer-status" role="status">已停止生成</span>}
    {state !== 'running' && <div className="answer-tools">
      {reply && <><MarkdownCopy text={reply} />
        <button type="button" className="source-mode" onClick={() => setOriginal(value => !value)}
          aria-label={sourceLabel} title={sourceLabel}><Glyph name={original ? 'preview' : 'code'} /><span>{original ? '排版' : '原文'}</span></button>
        <button type="button" onClick={() => draft.quote(reply)} title="将这条回复作为引用添加到草稿"><Glyph name="quote" />引用</button></>}
      {!turn.reviewTaskId && <button type="button" onClick={() => draft.insert(draft.value ? draft.value + '\n' + turn.text : turn.text)}
        title="将原问题放入输入框，不会自动发送"><Glyph name="edit" />{draft.value ? '追加原问题' : '编辑原问题'}</button>}
    </div>}
  </>;
}

type ComposerProps = {
  draft: Draft;
  children?: ReactNode;
  placeholder: string;
  speech: boolean;
  big?: boolean;
  mode?: 'chat' | 'analysis' | 'task';
  modeBar?: ReactNode;
  team?: { available: boolean; active: boolean; text: string; blocked: boolean };
  privateChat?: boolean;
  unavailable?: boolean;
  busy: boolean;
  send: () => void;
  chatId?: string;
  running?: ChatTurn;
};
const defaults = [
  { prefix: '/do ', label: '整理成任务', details: '生成任务卡，确认后开工' },
  { prefix: '/review ', label: '评审 PR', details: '输入 GitHub PR 链接' },
];
const teamCommands = [...defaults, { prefix: '/team ', label: '自动组队', details: '发送后建群、分工并开工' }];

export function ChatComposer({ draft, children, placeholder, speech, big, mode, modeBar, team, privateChat, unavailable, busy, send, chatId, running }: ComposerProps) {
  const [wide, setWide] = useState(false);
  const [showCommands, setShow] = useState(false);
  const [choice, setChoice] = useState(0);
  const [stopping, setStopping] = useState('');
  const [stopError, setStopError] = useState('');
  const hintId = useId();
  const { value, input, preview } = draft;
  const trimmed = value.trim();
  const commands = team?.available ? teamCommands : defaults;
  const task = !privateChat && /^\/do(?:\s|$)/iu.test(trimmed);
  const preparing = task || mode === 'task' || mode === 'analysis';
  const limit = mode === 'analysis' ? TASK_CARD_QUESTION_LIMIT :
    (team?.active ? GroupAutoRequest.shape.text : preparing ? TaskCardGenerate.shape.text.unwrap() : ChatPrompt).maxLength;
  const action = team?.active ? '组队并开工' : preparing ? '生成任务卡' : '发送';
  const size = team?.active ? team.text.length : task ? trimmed.slice(3).trim().length : trimmed.length;
  const exceeds = limit !== null && size > limit;
  const blocked = busy || unavailable || exceeds || (team?.active && team.blocked);
  const suggestions = !privateChat && !preview && showCommands;
  useLayoutEffect(() => {
    const box = input.current;
    if (!box || preview) return;
    box.style.height = 'auto';
    box.style.height = box.scrollHeight + 'px';
  }, [value, preview, wide, input]);
  const stop = async () => {
    if (!chatId || !running || stopping === running.id || unavailable) return;
    setStopping(running.id); setStopError('');
    try { await chatApi.stop(chatId, running.id); }
    catch { setStopError(running.id); }
    finally { setStopping(''); }
  };
  const submit = () => {
    if (blocked || running || !trimmed) return;
    setShow(false); send();
  };
  const choose = (index: number) => {
    const command = commands[index];
    if (command) draft.command(command.prefix);
    setShow(false);
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      if (suggestions) setShow(false);
      else setWide(false);
      return;
    }
    if (suggestions && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      setChoice((choice + (event.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (suggestions) choose(choice);
      else submit();
    }
  };
  const code = () => {
    const start = input.current?.selectionStart ?? value.length;
    const end = input.current?.selectionEnd ?? start;
    const selected = value.slice(start, end);
    const fence = '`'.repeat((selected.match(/`+/g) ?? []).reduce((width, run) => Math.max(width, run.length + 1), 3));
    const before = value.slice(0, start) + (start && value[start - 1] !== '\n' ? '\n' : '') + fence + '\n';
    draft.insert(before + selected + '\n' + fence + '\n' + value.slice(end), before.length, before.length + selected.length);
    setShow(false);
  };
  const toggleSize = wide ? '收起输入框' : '展开输入框';
  const toggleMode = preview ? '返回编辑' : '预览 Markdown';
  return <>
    <div className={'composer chat-composer' + (big ? ' big' : '') + (wide ? ' taller' : '')}>
      {modeBar}
      {suggestions && <div className="command-list" role="group" aria-label="可用指令">
        {commands.map((cmd, i) => <button key={cmd.prefix} type="button" className={choice === i ? 'chosen' : ''}
          onClick={() => choose(i)} onMouseEnter={() => setChoice(i)}><code>{cmd.prefix.trim()}</code>{cmd.label}<small>{cmd.details}</small></button>)}
      </div>}
      {preview && <div className="draft-preview" tabIndex={0} role="region" aria-label="发送前预览">
        <Markdown text={value} className="shell-answer" headingTag="h2" />
      </div>}
      <textarea hidden={preview} ref={input} placeholder={team?.active ? '描述开发需求和预期结果，发送后直接开工…' : placeholder} rows={1} value={value} readOnly={busy} onKeyDown={keyDown}
        onChange={event => {
          draft.update(event.target.value);
          setChoice(0); setShow(event.target.value.trimStart() === '/');
        }}
        aria-label={privateChat ? '私聊输入' : '输入消息'} aria-describedby={hintId} aria-invalid={exceeds || undefined} />
      <div className="cbar">
        {children}
        {!privateChat && <button type="button" className="compose-tool slash" aria-label="快捷指令" title="快捷指令" disabled={preview || busy}
          aria-expanded={suggestions} onClick={() => { setShow(!showCommands); setChoice(0); input.current?.focus(); }}><Glyph name="command" /><span>指令</span></button>}
        <button type="button" className="compose-tool" aria-label="插入代码块" title="插入代码块" onClick={code} disabled={preview || busy}><Glyph name="code" /><span>代码</span></button>
        <button type="button" className="compose-tool" aria-label={toggleMode} title={toggleMode} disabled={!trimmed || busy} aria-pressed={preview}
          onClick={() => { setShow(false); draft.togglePreview(); }}><Glyph name={preview ? 'edit' : 'preview'} /><span>{preview ? '编辑' : '预览'}</span></button>
        <button type="button" className="compose-tool expand" aria-label={toggleSize} title={toggleSize} aria-expanded={wide}
          onClick={() => setWide(!wide)}><Glyph name={wide ? 'collapse' : 'expand'} /></button>
        <span className="grow" />
        <span className={'edit-hint' + (exceeds ? ' over-limit' : '')} id={hintId}>{limit && size > limit * .8 ? size + ' / ' + limit : 'Shift + Enter 换行'}</span>
        <Voice enabled={speech} onText={text => draft.insert((input.current?.value ?? value) + text)} />
        {running ? <button type="button" className="send stop-answer" title="停止生成" aria-label="停止生成" disabled={unavailable || stopping === running.id}
          onClick={() => void stop()}><Glyph name="stop" /></button> :
          <button type="button" className={'send' + (preparing ? ' draft-send' : '')} title={action+'（Enter）'}
            aria-label={action === '发送' ? '发送（Enter）' : action} disabled={blocked || !trimmed} onClick={submit}>
            {preparing && <span>{busy ? '整理中…' : action}</span>}<Glyph name="send" /></button>}
      </div>
    </div>
    {exceeds && <div className="hint" role="alert">内容超出 {size - limit} 字，请精简后再发送。草稿已保留。</div>}
    {running && stopError === running.id && <div className="hint" role="alert">未能停止生成，请核对连接后重试。</div>}
    {!privateChat && !suggestions && task && <div className="hint">/do 直接整理成任务，确认任务卡后开工</div>}
    {!privateChat && !suggestions && /^\/review(?:\s|$)/iu.test(trimmed) && <div className="hint">/review 输入 GitHub PR 链接，发送后派给评审员</div>}
  </>;
}
