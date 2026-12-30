import { useState } from 'react';
import { meetingProgress, type MeetingAction, type MeetingActionPatch, type TaskState } from '@starmeta-ai/contracts/rd/browser';
import { WatchMinute, Receipt } from './MeetingReview';
import { Follow, type Participation } from './MeetingFollow';
import { post } from '../http';
import { userStateLabelOf } from '../status';
import { shellLink } from './route';
import './meeting-actions.css';

const stateLabels: Record<MeetingAction['state'], [string, string]> = { open: ['待处理', ''], doing: ['进行中', 'run'], done: ['已完成', 'ok'], dropped: ['不做了', ''] };

export function localDate(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

function Item({ action, canEdit, drafting, onChanged, onTask, ...people }: Participation & { watch?:{projectId:string;noteId:string}|undefined;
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
  const [fallback, tone] = stateLabels[action.state];
  const follow = action.tracking;
  const label = follow ? { offered: '待认领', claimed: '已认领', submitted: '待验收', accepted: '已验收', withdrawn: '已撤回' }[follow.phase] : fallback;
  const overdue = (follow ? Date.parse(follow.deadline) < Date.now() : action.due !== null && action.due < localDate()) && (action.state === 'open' || action.state === 'doing');
  return <li className="fi meeting-action" data-state={action.state}>
    <div className="fi-b">{action.text}</div>
    <div className="meeting-action-meta">
      <span className={'chip ' + tone}>{label}</span>
      {action.owner && <span>负责人 {action.owner}</span>}
      {action.due && <span className={overdue ? 'overdue' : ''}>{overdue ? '已逾期 · ' : '截止 '}{follow ? new Date(follow.deadline).toLocaleString('zh-CN', { hour12: false }) : action.due}</span>}
      {action.task && <a href={shellLink('/g/' + encodeURIComponent(action.task.id))}>{action.task.publicNumber} · {userStateLabelOf(action.task.state as TaskState, null)}</a>}
    </div>
    {action.receipt&&<Receipt item={action.receipt}/>}
    {people.watch&&<WatchMinute action={action} {...people.watch}/>}
    <Follow {...people} action={action} busy={busy} canEdit={canEdit} save={value => void save({ follow: value })}/>
    {editing ? <form className="meeting-action-form" onSubmit={e => { e.preventDefault(); void save({ owner: editing.owner.trim() || null, due: editing.due || null }); }}>
      <label>负责人<input type="text" maxLength={40} value={editing.owner} onChange={e => setEditing({ ...editing, owner: e.target.value })} /></label>
      <label>截止日期<input type="date" value={editing.due} onChange={e => setEditing({ ...editing, due: e.target.value })} /></label>
      <button className="btn sm ink" disabled={busy}>保存</button><button type="button" className="btn sm" disabled={busy} onClick={() => setEditing(undefined)}>取消</button>
    </form> : canEdit && <div className="acts">
      {(!follow ? action.state === 'open' : follow.phase === 'claimed') && !action.task && action.kind === 'development' && <>
        <button className="btn sm" disabled={drafting || busy} onClick={() => onTask(action, false)}>整理成任务</button>
        <button className="btn sm" disabled={drafting || busy} onClick={() => onTask(action, true)}>生成技术方案草稿</button></>}
      {!follow && !action.task && (action.state === 'open' ? <>
        <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'done' })}>标为完成</button>
        <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'dropped' })}>不做了</button></>
        : <button className="btn sm" disabled={busy} onClick={() => void save({ state: 'open' })}>重新打开</button>)}
      {!follow && <button className="btn sm" disabled={busy} onClick={() => setEditing({ owner: action.owner ?? '', due: action.due ?? '' })}>负责人与期限</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </li>;
}

/** 纪要里的行动项：跟踪到完成。转成任务后状态随任务更新。 */
export function MeetingActions({ actions, canEdit, drafting, onChanged, onTask, ...people }: Participation & { watch?:{projectId:string;noteId:string}|undefined;
  actions: MeetingAction[]; canEdit: boolean; drafting: boolean; onChanged: (action?: MeetingAction) => void; onTask: (action: MeetingAction, design: boolean) => void;
}) {
  const { done, total, overdue } = meetingProgress(actions, localDate());
  // Never hide tracked, scheduled or assigned work behind unassigned suggestions.
  const tentative = (item: MeetingAction) => item.kind === 'development' && item.state === 'open' &&
    !item.owner && !item.due && !item.tracking && !item.task && !item.receipt;
  const fold = !people.assigned && actions.length > 4 && actions.some(item => !tentative(item));
  const other = fold ? actions.filter(tentative) : [];
  const primary = other.length ? actions.filter(item => !tentative(item)) : actions;
  const list = (items: MeetingAction[]) => <ul className="meeting-actions">
    {items.map(action => <Item key={action.id + action.version} {...people} {...{ action, canEdit, drafting, onChanged, onTask }} />)}
  </ul>;
  return <section className="card note-actions" aria-label="行动项"><h3>{people.assigned ? '派给我的行动项' : '行动项'} {total > 0 && <small>{done}/{total} 已完成{overdue > 0 && ` · ${overdue} 逾期`}</small>}</h3>
    {actions.length ? <><p className="tip">{people.assigned ? '认领后，你可以改期或提交结果。发起人负责验收。' : '整理成任务时，只会带入你选中的这一条。确认草稿后才会开工。'}</p>
      {list(primary)}
      {other.length > 0 && <details className="meeting-suggestions">
        <summary>另有 {other.length} 条开发建议，尚未分工</summary>
        {list(other)}
      </details>}</>
      : <div className="empty">未提及</div>}
  </section>;
}
