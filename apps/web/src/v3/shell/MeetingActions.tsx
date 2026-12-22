import { useState } from 'react';
import { meetingProgress, type MeetingAction, type MeetingActionPatch, type TaskState } from '@starmeta-ai/contracts/rd/browser';
import { post } from '../http';
import { userStateLabelOf } from '../status';
import { shellLink } from './route';
import './meeting-actions.css';

const stateLabels: Record<MeetingAction['state'], [string, string]> = { open: ['待处理', ''], doing: ['进行中', 'run'], done: ['已完成', 'ok'], dropped: ['不做了', ''] };

export function localDate(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

function Item({ action, canEdit, drafting, onChanged, onTask }: {
  action: MeetingAction; canEdit: boolean; drafting: boolean; onChanged: (action?: MeetingAction) => void; onTask: (action: MeetingAction, design: boolean) => void;
}) {
  const [editing, setEditing] = useState<{ owner: string; due: string }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const save = async (patch: Omit<MeetingActionPatch, 'expectedVersion'>) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const saved = await post<MeetingAction>('/api/meetings/actions/' + encodeURIComponent(action.id), { ...patch, expectedVersion: action.version });
      setEditing(undefined);
      onChanged(saved);
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败，请重试'); onChanged(); } finally { setBusy(false); }
  };
  const [label, tone] = stateLabels[action.state];
  const overdue = action.due !== null && action.due < localDate() && (action.state === 'open' || action.state === 'doing');
  return <li className="fi meeting-action" data-state={action.state}>
    <div className="fi-b">{action.text}</div>
    <div className="meeting-action-meta">
      <span className={'chip ' + tone}>{label}</span>
      <span>{action.owner ? '负责人 ' + action.owner : '未指定负责人'}</span>
      <span className={overdue ? 'overdue' : ''}>{action.due ? (overdue ? '已逾期 · ' : '截止 ') + action.due : '未定截止时间'}</span>
      {action.task && <a href={shellLink('/g/' + encodeURIComponent(action.task.id))}>{action.task.publicNumber} · {userStateLabelOf(action.task.state as TaskState, null)}</a>}
    </div>
    {editing ? <form className="meeting-action-form" onSubmit={e => { e.preventDefault(); void save({ owner: editing.owner.trim() || null, due: editing.due || null }); }}>
      <label>负责人<input type="text" maxLength={40} value={editing.owner} onChange={e => setEditing({ ...editing, owner: e.target.value })} /></label>
      <label>截止日期<input type="date" value={editing.due} onChange={e => setEditing({ ...editing, due: e.target.value })} /></label>
      <button className="btn sm ink" disabled={busy}>保存</button><button type="button" className="btn sm" disabled={busy} onClick={() => setEditing(undefined)}>取消</button>
    </form> : canEdit && <div className="acts">
      {action.state === 'open' && action.kind === 'development' && <>
        <button className="btn sm" disabled={drafting || busy} onClick={() => onTask(action, false)}>整理成任务</button>
        <button className="btn sm" disabled={drafting || busy} onClick={() => onTask(action, true)}>生成技术方案草稿</button></>}
      {!action.task && (action.state === 'open' ? <>
        <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'done' })}>标为完成</button>
        <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'dropped' })}>不做了</button></>
        : <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'open' })}>重新打开</button>)}
      <button className="btn sm" disabled={busy} onClick={() => setEditing({ owner: action.owner ?? '', due: action.due ?? '' })}>负责人与期限</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </li>;
}

/** 纪要里的行动项：跟踪到完成。转成任务后状态随任务更新。 */
export function MeetingActions({ actions, canEdit, drafting, onChanged, onTask }: {
  actions: MeetingAction[]; canEdit: boolean; drafting: boolean; onChanged: (action?: MeetingAction) => void; onTask: (action: MeetingAction, design: boolean) => void;
}) {
  const { done, total, overdue } = meetingProgress(actions, localDate());
  return <section className="card" aria-label="行动项"><h3>行动项 {total > 0 && <small>{done}/{total} 已完成{overdue > 0 && ` · ${overdue} 逾期`}</small>}</h3>
    {actions.length ? <><p className="tip">转成任务后，状态随任务自动更新。任务卡确认后才会开工。</p>
      <ul className="meeting-actions">{actions.map(action => <Item key={action.id} {...{ action, canEdit, drafting, onChanged, onTask }} />)}</ul></>
      : <div className="empty">未提及</div>}
  </section>;
}
