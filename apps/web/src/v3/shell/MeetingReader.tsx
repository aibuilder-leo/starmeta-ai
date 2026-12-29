import { Fragment, useState, type ReactNode } from 'react';
import { meetingProgress, type MeetingNote } from '@starmeta-ai/contracts/rd/browser';
import { localDate } from './MeetingActions';
import { WorkspaceIcon } from './WorkspaceIcon';
import './meeting-reader.css';

const source = { manual: '手动整理', wps_group: '来自 WPS 群讨论', wps_host_import: 'WPS 会议 · 主持人导入', wps_meeting: '来自 WPS 会议' };
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const stamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short', hour12: false });

export function NoteList({ notes, current, open, remove, pending }: {
  notes: MeetingNote[]; current: string | undefined; open: (note: MeetingNote) => void;
  remove?:((note:MeetingNote)=>void)|undefined;pending?:boolean;
}) {
  return <div className="notes-index">{notes.map(note => {
    const { done, total, overdue } = meetingProgress(note.actions ?? [], localDate());
    const saved = new Date(note.createdAt);
    const day = saved.getFullYear() === new Date().getFullYear() ? shortDate.format(saved) : saved.toLocaleDateString('zh-CN');
    const wps = !!note.source && note.source !== 'manual';
    return <div className="notes-entry" key={note.id}><button type="button" className="notes-row" title={note.title}
      aria-current={current === note.id ? 'page' : undefined} onClick={() => open(note)}>
      <WorkspaceIcon name={wps ? 'people' : 'note'} size={17}/>
      <span className="notes-name">{note.title}</span>
      <span className="notes-info"><time dateTime={note.createdAt}>{day}</time>
        {wps && <span>{note.source === 'wps_group' ? 'WPS 群聊' : 'WPS 会议'}</span>}
        {total > 0 && <span className={overdue ? 'late' : 'notes-count'}>{overdue ? overdue + ' 项逾期' :
          done === total ? '全部完成' : total - done + ' 项待办'}</span>}</span>
    </button>
    {remove&&<button type="button" className="notes-remove" title="删除纪要" aria-label={'删除纪要 '+note.title} disabled={pending} onClick={()=>remove(note)}>
      <WorkspaceIcon name="trash" size={15}/></button>}</div>;
  })}</div>;
}

function highlight(text: string, keyword: string) {
  if (!keyword) return text;
  const pieces = text.split(keyword);
  return pieces.map((part, i) => <Fragment key={i}>{i > 0 && <mark>{keyword}</mark>}{part}</Fragment>);
}

function Transcript({ note }: { note: MeetingNote }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const keyword = search.trim();
  const speakers = new Map<string, number>();
  const lines = note.text.split(/\r?\n/u).map((line, index) => {
    const label = note.source?.startsWith('wps_') && /^([^：]{1,40})：/u.exec(line);
    const speaker = label ? label[1]! : '';
    if (speaker && !speakers.has(speaker)) speakers.set(speaker, speakers.size);
    return { index, speaker, line, text: label ? line.slice(label[0].length) : line };
  });
  const visible = lines.filter(l => (!filter || l.speaker === filter) && l.line.includes(keyword));
  return <section className="note-transcript" aria-label="会议原文">
    <div className="notes-tools">
      <label><WorkspaceIcon name="search" size={16}/>
        <input type="search" placeholder="搜索原文" aria-label="搜索原文" value={search} onChange={e => setSearch(e.target.value)}/></label>
      {speakers.size > 1 && <select value={filter} aria-label="筛选发言人" onChange={e => setFilter(e.target.value)}>
        <option value="">全部发言人</option>
        {Array.from(speakers.keys(), name => <option key={name} value={name}>{name}</option>)}
      </select>}
      <small role="status">{keyword || filter ? '匹配 ' : '共 '}{visible.length} 段</small>
    </div>
    {!visible.length && <div className="empty">没有匹配的原文</div>}
    {visible.map(({ speaker, index, text }, i) => {
      const same = i > 0 && visible[i-1]!.index === index - 1 && visible[i-1]!.speaker === speaker;
      return <div key={index} className={'notes-line' + (same ? ' continued' : '') + (!speaker ? ' plain' : '')}>
        {speaker && !same && <div className="notes-speaker" data-tone={speakers.get(speaker)! % 4}>
          <span aria-hidden="true">{Array.from(speaker)[0]}</span><strong>{highlight(speaker, keyword)}</strong>
        </div>}
        <p>{highlight(text, keyword)}</p>
      </div>;
    })}
  </section>;
}

export function MeetingReader({ note, children }: { note: MeetingNote; children: ReactNode }) {
  const [original, setOriginal] = useState(false);
  function changeView(button: HTMLButtonElement, showOriginal: boolean) {
    if (showOriginal === original) return;
    button.closest('.notes-thread')?.scrollTo({ top: 0 });
    setOriginal(showOriginal);
  }
  return <article className="notes-reader">
    <header>
      <h2>{note.title}</h2>
      <div className="notes-meta">
        <span><WorkspaceIcon name="note" size={15}/>{source[note.source ?? 'manual']}</span>
        <time dateTime={note.createdAt}>{stamp.format(new Date(note.createdAt))} 整理</time>
        <span>仅本人可见</span>
        {note.knowledgeIndexed && <span><WorkspaceIcon name="search" size={13}/>已建立个人纪要索引</span>}
        {note.simulated && <span>本地模拟整理</span>}
      </div>
    </header>
    <div className="notes-tabs" role="group" aria-label="查看会议">
      <button type="button" aria-pressed={!original} onClick={event => changeView(event.currentTarget, false)}>智能纪要</button>
      <button type="button" aria-pressed={original} onClick={event => changeView(event.currentTarget, true)}>会议原文</button>
    </div>
    {original ? <Transcript note={note}/> : <div className="notes-summary">{children}</div>}
  </article>;
}
