import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { GROUP_MENTION_LIMIT, isMentionStart, resolveGroupMentions } from '@starmeta-ai/contracts/rd/browser';
import type { V3Employee } from '../types';
import { EmpAv, employeeRole as role } from './parts';
import './group-mentions.css';

function tokenAt(text: string, caret: number, members: V3Employee[]) {
  const start = Math.max(text.lastIndexOf('@', caret - 1), text.lastIndexOf('＠', caret - 1));
  if (start < 0 || start >= caret || !isMentionStart(text, start)) return;
  const query = text.slice(start + 1, caret);
  if (/[\s，。！、；：？,!?;:()[\]（）]/u.test(query)) return;
  // Chinese text can immediately follow a completed mention, without a space.
  if (members.some(e => query.startsWith(e.name) && query.length > e.name.length) &&
    !members.some(e => e.name.startsWith(query))) return;
  return { start, caret, query: query.toLowerCase() };
}

/** The textarea keeps focus while choosing. The server resolves and checks the same names on send. */
export function useGroupMentions(members: V3Employee[], mode: 'discussion' | 'task', disabled: boolean, canManage = false, initialText = '') {
  const discussion = mode === 'discussion';
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false), restore = useRef<number | null>(null);
  const [text, setText] = useState(initialText), [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const mentionIds = resolveGroupMentions(text, members);
  const token = caret === null || disabled || (discussion && /^\/do(?:\s|$)/iu.test(text.trim())) ? undefined : tokenAt(text, caret, members);
  const reason = (e: V3Employee) => {
    if (!discussion) return '';
    if (members.some(row => row.name === e.name && row.id !== e.id)) return '同名，请先改名';
    if (e.state !== 'ready') return '未上线';
    if (mentionIds.includes(e.id) && token?.query !== e.name.toLowerCase()) return '已点名';
    if (mentionIds.length >= GROUP_MENTION_LIMIT && !mentionIds.includes(e.id)) return '已选满 3 位';
    return '';
  };
  const matches = token ? members.filter(e =>
    [e.name, role(e)].some(label => label.toLowerCase().includes(token.query))) : [];
  const choices = matches.filter(e => !reason(e));
  const current = choices[index] ?? choices[0];
  const rowId = (e: V3Employee) => id + '-' + members.indexOf(e);
  const empty = !members.length ? (discussion
    ? canManage ? '群里还没有数字员工。请在「管理群组」中添加已上线的项目员工。' : '群里还没有数字员工。请群创建人添加已上线的项目员工。'
    : '任务群里还没有可选员工。') : '没有匹配的员工，试试姓名或岗位';
  useLayoutEffect(() => {
    if (restore.current === null || disabled) return;
    const at = restore.current;
    restore.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(at, at);
  });
  useLayoutEffect(() => {
    if (current) document.getElementById(rowId(current))?.scrollIntoView({ block: 'nearest' });
  }, [current, id]);

  const latest = useRef(text);
  latest.current = text;
  const reset = (value = '', focus = false) => {
    setText(value); setCaret(null);
    if (focus) restore.current = value.length;
  };
  const insert = (employee?: V3Employee) => {
    const input = ref.current;
    if (!input || disabled || (employee && reason(employee))) return;
    const start = token?.start ?? input.selectionStart;
    const prefix = text.slice(0, start);
    const gap = /[\w@＠]$/u.test(prefix) ? ' ' : '';
    const tail = text.slice(token?.caret ?? input.selectionEnd);
    const replacement = gap + '@' + (employee ? employee.name + (tail.startsWith(' ') ? '' : ' ') : '');
    const at = prefix.length + replacement.length;
    setText(prefix + replacement + tail);
    setCaret(employee ? null : at);
    restore.current = at;
    setIndex(0);
  };
  const update = (el: HTMLTextAreaElement) => {
    setText(el.value);
    setCaret(!composing.current && el.selectionStart === el.selectionEnd ? el.selectionStart : null);
    setIndex(0);
  };
  const key = (e: KeyboardEvent<HTMLElement>, send: () => void) => {
    if (e.nativeEvent.isComposing || composing.current || e.nativeEvent.keyCode === 229 || disabled) return;
    if (token && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setCaret(null); ref.current?.focus(); return; }
    if (token && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (choices.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setIndex((choices.indexOf(current!) + (e.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length);
        return;
      }
      if (e.key === 'Enter' || (e.key === 'Tab' && current)) {
        e.preventDefault();
        if (current) insert(current);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  };

  const editor = (send: () => void, feedback = false) => <>
    {token && <div className="mention-popup" onMouseDown={e => e.preventDefault()}>
      <div className="mention-title">{discussion ? '邀请员工回复' : '添加任务成员姓名'}
        <span>{discussion ? '已点名 ' + mentionIds.length + ' / ' + GROUP_MENTION_LIMIT : '不会单独唤起员工'}</span></div>
      {matches.length > 0 ? <div id={id} role="listbox" aria-label="群内数字员工" className="mention-list"
        tabIndex={0} aria-activedescendant={current ? rowId(current) : undefined}
        onKeyDown={e => key(e, send)} onBlur={e => { if (e.relatedTarget !== ref.current) setCaret(null); }}>
        {matches.map(e => <div key={e.id} id={rowId(e)} role="option" aria-selected={current === e} aria-disabled={!!reason(e)}
          onMouseMove={() => { if (!reason(e)) setIndex(choices.indexOf(e)); }} onClick={() => insert(e)}>
          <EmpAv employee={e} /><div className="mention-label"><b>{e.name}</b><small>{role(e)}</small></div>
          <span className="mention-mark">{reason(e) || (current === e && <span aria-hidden="true">↵</span>)}</span>
        </div>)}
      </div> : <div role="status" className="mention-empty">{empty}</div>}
    </div>}
    <textarea ref={ref} aria-label={discussion ? '群消息' : '在群里说话'} rows={discussion ? 2 : 1}
      placeholder={discussion ? '讨论需求，输入 @ 邀请员工回复' : feedback ? '填写具体修改意见' : '补充任务说明，@ 仅标注成员'}
      aria-autocomplete="list" aria-controls={matches.length ? id : undefined} aria-activedescendant={current ? rowId(current) : undefined}
      disabled={disabled} value={text} onChange={e => update(e.currentTarget)} onKeyDown={e => key(e, send)}
      onBlur={e => { if (e.relatedTarget?.id !== id) setCaret(null); }} onClick={e => update(e.currentTarget)}
      onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) update(e.currentTarget); }}
      onCompositionStart={() => { composing.current = true; setCaret(null); }}
      onCompositionEnd={e => { composing.current = false; update(e.currentTarget); }} />
  </>;
  const button = <button type="button" className="mention-btn" aria-label={discussion ? '点名群内员工' : '标注任务成员'}
    aria-expanded={!!token} disabled={disabled} onMouseDown={e => e.preventDefault()}
    onClick={() => { if (token) { setCaret(null); ref.current?.focus(); } else insert(); }}>@</button>;
  return { text, mentionIds, reset, insert, reason, editor, button, empty, append: (value: string) => reset(latest.current + value, true) };
}
