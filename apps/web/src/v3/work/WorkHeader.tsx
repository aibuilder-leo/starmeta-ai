import { api } from '../api';
import { v3Link, workKindLabel } from '../copy';
import { toneOf, userStateLabelOf } from '../status';
import type { V3Session } from '../types';
import { Avatar, Button, Status } from '../ui';

type WorkKind = 'code' | 'review' | 'analysis';

interface WorkHeaderProps {
  session: V3Session;
  readOnly: boolean;
  onOpenTeam: () => void;
  refresh: () => void;
  notify: (message: string) => void;
}

export function WorkHeader({ session, readOnly, onOpenTeam, refresh, notify }: WorkHeaderProps) {
  const task = session.task;
  // 评审绑定 MR 头提交，不能与其他类型互相改正（服务端同样拒绝）；只在开发与分析之间改正。
  const canCorrectKind = Boolean(!session.plan && task.workKind !== 'review' && ['understanding', 'queued', 'waiting'].includes(task.state));

  const onStop = async () => {
    try {
      await api.stop(task.id, { expectedVersion: task.version, intent: 'pause' });
      notify('已停止；已有改动和记录保留');
      refresh();
    } catch (stopError) { notify(stopError instanceof Error ? stopError.message : '停止失败'); }
  };

  const correctKind = async (workKind: WorkKind) => {
    try {
      await api.changeWorkKind(task.id, { expectedVersion: task.version, workKind });
      notify('工作项类型已改正');
      refresh();
    } catch (changeError) { notify(changeError instanceof Error ? changeError.message : '改正类型失败'); }
  };

  return (
    <header className="v3-work-head">
      <div className="v3-grow">
        <div className="v3-breadcrumb"><a href={v3Link('/w')}>工作项</a> / <span className="v3-mono">{task.publicNumber}</span></div>
        <h1 className="v3-work-title">{task.title}</h1>
        <div className="v3-work-meta">
          <Avatar name={task.employeeName ?? '员工'} id={task.employeeId} />
          <span>{task.employeeName}</span>
          <span className="v3-muted">·</span>
          <span>{workKindLabel[(task.workKind ?? (task.kind === 'review' ? 'review' : 'code')) as keyof typeof workKindLabel]}</span>
          <span className="v3-muted">·</span>
          <span>{task.projectName ?? '—'}</span>
          <span className="v3-muted">·</span>
          <span className="v3-mono v3-tiny">{task.branch}</span>
        </div>
      </div>
      <div className="v3-work-actions">
        {!readOnly && canCorrectKind && (
          <select className="v3-select" aria-label="改正工作项类型" defaultValue={task.workKind ?? 'code'}
            onChange={(event) => void correctKind(event.target.value as WorkKind)}>
            <option value="code">开发</option>
            <option value="analysis">分析</option>
          </select>
        )}
        {/* 入口即能力：组过队的工作项显示团队任务板，进行中开发工作项可拉人协作/调整成员。 */}
        {Boolean((session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length) && (
          <a className="v3-btn v3-btn-ghost" href={v3Link(`/team/${encodeURIComponent(task.id)}`)} data-testid="open-team-board">团队</a>
        )}
        {!readOnly && (task.workKind ?? 'code') === 'code' && ['understanding', 'running', 'waiting', 'queued'].includes(task.state) && (
          <Button kind="ghost" testId="open-team-dialog" onClick={onOpenTeam}>
            {(session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length ? '调整成员' : '拉人协作'}
          </Button>
        )}
        <Status tone={toneOf(task.state, task.waitReason)}>{userStateLabelOf(task.state, task.waitReason)}</Status>
        {!readOnly && ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(task.state) && <Button danger testId="stop-work" onClick={() => void onStop()}>停止</Button>}
      </div>
    </header>
  );
}
