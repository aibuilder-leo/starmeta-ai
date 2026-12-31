import { TaskBudget } from '../settings/WorkBudget';
import { markdownText } from '../Markdown';
import { useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import { WatchTask } from '../assistant/Entry';
import { v3Link, workKindLabel } from '../copy';
import { toneOf, userStateLabelOf } from '../status';
import type { V3Session } from '../types';
import { ActionButton, Avatar, Button, InlineError, Status, useAction } from '../ui';

type EditableWorkKind = 'code' | 'analysis';

interface WorkHeaderProps {
  session: V3Session;
  readOnly: boolean;
  onOpenTeam: () => void;
  refresh: () => void;
  notify: (message: string) => void;
}

function WorkKindSelect({ task, refresh, notify }: { task: V3Session['task'] } & Pick<WorkHeaderProps, 'refresh' | 'notify'>) {
  const kindChange = useAction('改正类型失败');
  const [requested, setRequested] = useState<EditableWorkKind | null>(null);
  const correctKind = (workKind: EditableWorkKind) => {
    setRequested(workKind);
    void kindChange.run(async () => {
      await api.changeWorkKind(task.id, { expectedVersion: task.version, workKind });
      notify('工作项类型已改正');
      refresh();
    });
  };
  return <>
    <select className="v3-select" disabled={kindChange.busy} aria-label="改正工作项类型" value={task.workKind ?? 'code'}
      onChange={(event) => correctKind(event.target.value as EditableWorkKind)}>
      <option value="code">开发</option>
      <option value="analysis">分析</option>
    </select>
    <InlineError message={kindChange.error} onRetry={requested && !kindChange.busy ? () => correctKind(requested) : undefined} onDismiss={kindChange.clear} />
  </>;
}

export function WorkHeader({ session, readOnly, onOpenTeam, refresh, notify, handoff }: WorkHeaderProps & { handoff?: boolean }) {
  const task = session.task;
  const workHandoffs = session.workHandoffs;
  const pendingHandoff = workHandoffs?.handoffs.some(item => item.state === 'pending');
  const workLink = v3Link('/w/' + encodeURIComponent(task.publicNumber));
  const parent = session.session.parent;
  const canUseLegacyWrites = !readOnly && !oidcMode;
  // 评审绑定 MR 头提交，不能与其他类型互相改正（服务端同样拒绝）；只在开发与分析之间改正。
  const canCorrectKind = Boolean(!session.plan && task.workKind !== 'review' && ['understanding', 'queued', 'waiting'].includes(task.state));

  const onStop = async () => {
    await api.stop(task.id, { expectedVersion: task.version, intent: 'pause' });
    notify('已停止；已有改动和记录保留');
    refresh();
  };

  return (
    <header className="v3-work-head">
      <div className="v3-grow">
        <div className="v3-breadcrumb"><a href={v3Link('/w')}>工作项</a> /
          {parent && <> <a href={v3Link(`/w/${encodeURIComponent(parent.id)}`)}>父任务 {parent.publicNumber}</a> /</>}
          {' '}<span className="v3-mono">{task.publicNumber}</span></div>
        <h1 className="v3-work-title">{markdownText(task.title)}</h1>
        <div className="v3-work-meta">
          <Avatar name={task.employeeName ?? '员工'} id={task.employeeId} />
          <span>{task.employeeName}</span>
          <span className="v3-muted">·</span>
          <span>{workKindLabel[(task.workKind ?? (task.kind === 'review' ? 'review' : 'code')) as keyof typeof workKindLabel]}</span>
          <span className="v3-muted">·</span>
          <span>{task.projectName ?? '—'}</span>
          <span className="v3-muted">·</span>
          <span className="v3-mono v3-tiny">{task.branch}</span>
          {workHandoffs && <span className="v3-handoff-owner">负责人 {workHandoffs.responsible?.displayName ?? '未指定'}</span>}
        </div>
      </div>
      <div className="v3-work-actions">
        {!readOnly && !handoff && <TaskBudget key={task.id} session={session} onSaved={refresh} className="v3-btn v3-btn-default" />}
        {!readOnly && !handoff && <WatchTask task={task} className="v3-btn v3-btn-default" />}
        {handoff ? <a className="v3-btn v3-btn-default" href={workLink}>返回工作详情</a> :
          (workHandoffs?.canDraft || Boolean(workHandoffs?.handoffs.length)) &&
          <a className="v3-btn v3-btn-default" href={workLink + '?handoff=1'}>
            {pendingHandoff ? '查看交接 · 待接手' : workHandoffs?.handoffs.length ? '查看交接' : '交接给同事'}
          </a>}
        {!handoff && canUseLegacyWrites && canCorrectKind && <WorkKindSelect key={task.workKind ?? 'code'} task={task} refresh={refresh} notify={notify} />}
        {/* 入口即能力：组过队的工作项显示团队任务板，进行中开发工作项可拉人协作/调整成员。 */}
        {Boolean((session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length) && (
          <a className="v3-btn v3-btn-ghost" href={v3Link(`/team/${encodeURIComponent(task.id)}`)} data-testid="open-team-board">团队</a>
        )}
        {canUseLegacyWrites && (task.workKind ?? 'code') === 'code' && ['understanding', 'running', 'waiting', 'queued'].includes(task.state) && (
          <Button kind="ghost" testId="open-team-dialog" onClick={onOpenTeam}>
            {(session.session as unknown as { team?: { members?: unknown[] } } | null)?.team?.members?.length ? '调整成员' : '拉人协作'}
          </Button>
        )}
        {canUseLegacyWrites && task.state === 'stopped' && <ActionButton fallback="继续失败" testId="work-resume" action={async () => {
          await api.resume(task.id, { expectedVersion: task.version });
          notify('已继续');
          refresh();
        }}>继续</ActionButton>}
        <Status tone={toneOf(task.state, task.waitReason)}>{userStateLabelOf(task.state, task.waitReason)}</Status>
        {canUseLegacyWrites && ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(task.state) && <ActionButton danger testId="stop-work" action={onStop} fallback="停止失败">停止</ActionButton>}
      </div>
    </header>
  );
}
