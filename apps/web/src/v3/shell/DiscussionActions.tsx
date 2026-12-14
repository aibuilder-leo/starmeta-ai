import { useId, useRef, useState } from 'react';
import { WorkspaceIcon } from './WorkspaceIcon';

type Props = {
  taskCount: number;
  truncated: boolean;
  minutesCount: number;
  onMinutes: () => void;
  onTask: () => void;
  busy: boolean;
};

export function DiscussionActions({taskCount, truncated, minutesCount, busy, onMinutes, onTask}: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const close = () => { setOpen(false); trigger.current?.focus(); };
  if (!taskCount && !minutesCount) return null;
  return <div className="discussion-actions" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={e => { if (open && e.key === 'Escape') { e.stopPropagation(); close(); } }}>
    <button type="button" ref={trigger} className="organize" aria-expanded={open} aria-controls={open ? panel : undefined}
      disabled={busy} onClick={() => setOpen(!open)}>
      <WorkspaceIcon name="tools"/>{busy ? '正在起草…' : '整理讨论'}<WorkspaceIcon name="chevron" size={13}/>
    </button>
    {open && <div id={panel} role="group" aria-label="整理群聊内容" className="discussion-options">
      {taskCount>0 && <button type="button" onClick={() => { close(); onTask(); }}>
        <WorkspaceIcon name="task" size={20}/><span><b>起草任务</b>
          <small>取最近 {taskCount} 条成员发言{truncated && '的末尾 3000 字'}，确认后才开工</small></span>
      </button>}
      {minutesCount>0 && <button type="button" onClick={() => { close(); onMinutes(); }}>
        <WorkspaceIcon name="note" size={20}/><span><b>起草纪要</b>
          <small>最近 {minutesCount} 条发言，编辑后再共享给项目成员</small></span>
      </button>}
    </div>}
  </div>;
}
