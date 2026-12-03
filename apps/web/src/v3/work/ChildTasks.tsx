import { v3Link } from '../copy';
import { toneOf, userStateLabelOf } from '../status';
import type { V3Session } from '../types';
import { Section, Status } from '../ui';

export function ChildTasks({ tasks }: { tasks: V3Session['session']['children'] }) {
  if (!tasks?.length) return null;
  return (
    <Section title="子任务">
      <ul className="v3-rows">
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
    </Section>
  );
}
