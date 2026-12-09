import { useState } from 'react';
import { v3Link } from '../copy';
import { toneOf, userStateLabelOf } from '../status';
import type { V3Session } from '../types';
import { Status } from '../ui';

export function ChildTasks({ tasks }: { tasks: V3Session['session']['children'] }) {
  const [open, setOpen] = useState(true);
  if (!tasks?.length) return null;
  const doneCount = tasks.filter((child) => child.state === 'done' || child.state === 'partial').length;
  return (
    <section className="v3-child-tasks" aria-label="子任务">
      <div className="v3-hstack">
        <button type="button" className="v3-disclosure" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span>
          <h3>子任务</h3>
          <span className="v3-tiny">{doneCount} / {tasks.length} 已完成</span>
        </button>
      </div>
      {open && (
        <ul className="v3-rows v3-child-tasks-list">
          {tasks.map((child) => (
            <li key={child.id} className="v3-row v3-gap">
              <div className="v3-stack v3-grow">
                <a href={v3Link(`/w/${encodeURIComponent(child.id)}`)}>{child.publicNumber} · {child.goal}</a>
                {child.state === 'queued' && child.queueReason && <span className="v3-tiny">{child.queueReason}</span>}
              </div>
              <Status tone={toneOf(child.state, child.waitReason)}>{userStateLabelOf(child.state, child.waitReason)}</Status>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
