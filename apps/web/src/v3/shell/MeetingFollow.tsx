import { useState } from 'react';
import type { MeetingAction, MeetingFollow, MeetingMember } from '@starmeta-ai/contracts/rd/browser';

export type Participation = { viewerId?: string | undefined; members: MeetingMember[]; assigned?: boolean };
const delivery = { pending: '私信待发送', sent: '私信已发送', failed: '私信发送失败，请核对绑定', unknown: '私信送达待核对' };
function localMinute(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export function Follow({ action, members, viewerId, canEdit, assigned, busy, save }: Participation & {
  action: MeetingAction; canEdit: boolean; busy: boolean; save: (follow: MeetingFollow) => void;
}) {
  const follow = action.tracking;
  const host = canEdit && !assigned;
  const owner = follow && viewerId === follow.userId;
  const [mode, setMode] = useState<'assign' | 'reschedule' | 'submit' | 'return' | 'withdraw'>();
  const [user, setUser] = useState('');
  const [deadline, setDeadline] = useState(() => follow ? localMinute(new Date(follow.deadline))
    : action.due ? action.due + 'T18:00' : localMinute(new Date(Date.now() + 86400000)));
  const [text, setText] = useState('');
  const working = follow?.phase === 'offered' || follow?.phase === 'claimed';
  const ready = !action.task || action.task.state === 'done';
  const canAssign = host && members.some(m => m.userId === viewerId) && (working || (!follow && action.state === 'open'));
  const timed = mode === 'assign' || mode === 'reschedule';
  const deadlineMs = new Date(deadline).getTime();
  const valid = timed ? (mode !== 'assign' || !!user) && deadlineMs > Date.now() : mode === 'withdraw' || !!text.trim();
  if (!follow && !canAssign) return null;
  return <div className="meeting-follow">
    {follow?.delivery && <small role="status">{delivery[follow.delivery]}</small>}
    {follow?.evidence && <p>提交结果 · {follow.evidence}</p>}
    {follow?.reason && <p>退回原因 · {follow.reason}</p>}
    {mode ? <form className="meeting-action-form" onSubmit={event => {
      event.preventDefault();
      if (!valid || busy) return;
      if (mode === 'assign') save({ op: mode, deadline: new Date(deadlineMs).toISOString(), userId: user });
      else if (mode === 'reschedule') save({ op: mode, deadline: new Date(deadlineMs).toISOString() });
      else if (mode === 'submit') save({ op: mode, evidence: text });
      else if (mode === 'return') save({ op: mode, reason: text });
      else save({ op: mode });
    }}>
      {mode === 'assign' && <label>负责人账号<select required value={user} onChange={e => setUser(e.target.value)}>
        <option value="">选择已绑定 WPS 的同事</option>
        {members.map(m => <option key={m.userId} value={m.userId}>{m.displayName}{m.userId === viewerId ? '（我）' :
          members.some(other => other.userId !== m.userId && other.displayName === m.displayName) ? ' · ' + m.userId.slice(-6) : ''}</option>)}
      </select></label>}
      {timed && <label>截止时间（本地）<input type="datetime-local" required value={deadline} onChange={e => setDeadline(e.target.value)}/></label>}
      {mode === 'assign' && <p className="tip">将通过 WPS 私信发出这条行动项和期限。对方只能查看这一项，不能查看整份纪要。</p>}
      {mode === 'withdraw' && <p>撤回后将停止催办并通知负责人。</p>}
      {(mode === 'submit' || mode === 'return') && <label>{mode === 'submit' ? '完成结果或交付依据' : '退回原因'}
        <textarea required maxLength={mode === 'submit' ? 1000 : 500} value={text} onChange={e => setText(e.target.value)}/></label>}
      <button type="submit" className="btn sm ink" disabled={busy || !valid}>
        {{ assign: '确认指派并通知', reschedule: '确认改期', submit: '提交验收', return: '确认退回', withdraw: '确认撤回' }[mode]}</button>
      <button type="button" className="btn sm" disabled={busy} onClick={() => { setMode(undefined); setText(''); }}>取消</button>
    </form> : <div className="acts">
      {owner && follow.phase === 'offered' && <button className="btn sm ink" disabled={busy} onClick={() => save({ op: 'claim' })}>认领</button>}
      {owner && follow.phase === 'claimed' && (ready ? <button className="btn sm ink" disabled={busy} onClick={() => setMode('submit')}>提交结果</button> :
        <small>关联开发任务完成后可提交结果。</small>)}
      {host && follow?.phase === 'submitted' && <>
        <button className="btn sm ink" disabled={busy} onClick={() => save({ op: 'accept' })}>验收通过</button>
        <button className="btn sm" disabled={busy} onClick={() => setMode('return')}>退回补充</button></>}
      {canAssign && <button className="btn sm" disabled={busy} onClick={() => setMode('assign')}>{follow ? '重新指派' : '指派并跟进'}</button>}
      {(host || owner) && working && <button className="btn sm" disabled={busy} onClick={() => setMode('reschedule')}>改期</button>}
      {host && working && !action.task && <button className="btn sm" disabled={busy} onClick={() => setMode('withdraw')}>撤回指派</button>}
    </div>}
  </div>;
}
