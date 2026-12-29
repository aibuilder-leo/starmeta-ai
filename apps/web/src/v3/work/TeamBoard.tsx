import { Markdown, markdownText } from '../Markdown';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { v3Link } from '../copy';
import type { TeamView } from '../types';
import { ActionButton, Chip, ListShell, Section, Time } from '../ui';

const roleLabel: Record<string, string> = { lead: '组长', member: '成员' };
const stateLabel: Record<string, string> = { invited: '已邀请', working: '进行中', idle: '空闲', done: '已完成', left: '已离开' };
const taskStateLabel: Record<string, string> = { todo: '待办', doing: '进行中', done: '已完成' };
const kindLabel: Record<string, string> = { build: '写代码', review: '评审', test: '测试', other: '其它' };

/**
 * 团队任务板（S5，假设 A7：平台担任团队权威）。成员的沙箱互不可见；成员的闸门显示在
 * 团队工作项上。读取失败不显示旧数据（入口即能力）。
 */
export function TeamBoard({ id, notify }: { id: string; notify: (message: string) => void }) {
  const [team, setTeam] = useState<TeamView | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    setState((previous) => previous === 'ready' ? 'ready' : 'loading');
    api.team(id).then((value) => {
      if (cancelled) return;
      setTeam(value);
      setState(value.members.length ? 'ready' : 'empty');
      setError(undefined);
    }).catch((readError) => {
      if (cancelled) return;
      // 读取失败不显示旧数据。
      setTeam(null);
      setError(readError instanceof Error ? readError.message : '请求失败');
      setState('failed');
    });
    return () => { cancelled = true; };
  }, [id, revision]);

  const nameOf = (employeeId: string | null): string => {
    if (!employeeId) return '—';
    return team?.members.find((member) => member.employeeId === employeeId)?.name ?? employeeId;
  };

  const advance = async (taskId: string, state: 'doing' | 'done') => {
    const task = team?.tasks.find((item) => item.id === taskId);
    if (!task) return;
    await api.teamTaskUpdate(id, taskId, { expectedRevision: task.revision, state });
    notify(state === 'doing' ? '已领取任务' : '任务已完成');
    refresh();
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head"><h1>团队任务板</h1><span className="v3-muted">平台担任团队权威</span></header>
      <ListShell state={state} error={error} onRetry={refresh} empty="这个工作项还没有组队" testId="team-board">
        {team && (
          <div className="v3-stack" data-testid="team-board">
            <Section title="成员">
              <ul className="v3-rows">
                {team.members.map((member) => (
                  <li key={member.employeeId} className="v3-row" data-testid={`team-member-${member.employeeId}`}>
                    <div className="v3-stack v3-grow">
                      <div className="v3-hstack">
                        <strong className="v3-ellipsis">{member.name}</strong>
                        <Chip tone={member.role === 'lead' ? 'ok' : 'muted'}>{roleLabel[member.role]}</Chip>
                        <Chip tone={member.state === 'done' ? 'ok' : member.state === 'working' ? 'run' : 'muted'}>{stateLabel[member.state]}</Chip>
                      </div>
                      <div className="v3-tiny">{member.duty || '—'}</div>
                      <div className="v3-hstack v3-tiny">
                        <span>沙箱：{member.sandboxes.length ? member.sandboxes.map((sandbox) => `${sandbox.label}:${sandbox.state}`).join('、') : '无'}</span>
                        <span>成员沙箱只对本人可见</span>
                      </div>
                    </div>
                    {member.memberSessionId && (
                      <a className="v3-btn v3-btn-ghost" href={v3Link(`/w/${encodeURIComponent(member.memberSessionId)}`)}>成员工作项</a>
                    )}
                  </li>
                ))}
              </ul>
            </Section>
            <Section title="共享任务">
              {team.tasks.length ? (
                <ul className="v3-rows">
                  {team.tasks.map((task) => (
                    <li key={task.id} className="v3-row" data-testid={`team-task-${task.key}`}>
                      <div className="v3-stack v3-grow">
                        <div className="v3-hstack">
                          <span className="v3-mono v3-tiny">{task.key}</span>
                          <strong className="v3-ellipsis">{markdownText(task.subject)}</strong>
                          <Chip tone={task.state === 'done' ? 'ok' : task.state === 'doing' ? 'run' : 'muted'}>{taskStateLabel[task.state]}</Chip>
                          <Chip tone="muted">{kindLabel[task.kind]}</Chip>
                        </div>
                        <div className="v3-tiny"><Markdown text={task.description}/></div>
                        <div className="v3-hstack v3-tiny">
                          <span>负责人：{nameOf(task.ownerEmployeeId)}</span>
                          <span>写入范围：{task.writeScopes.length ? task.writeScopes.join('、') : '无'}</span>
                          <span>依赖：{task.blockedBy.length ? task.blockedBy.join('、') : '无'}</span>
                        </div>
                      </div>
                      <div className="v3-hstack">
                        {task.state === 'todo' && <ActionButton action={() => advance(task.id, 'doing')} testId={`team-task-claim-${task.key}`}>领取</ActionButton>}
                        {task.state === 'doing' && <ActionButton kind="primary" action={() => advance(task.id, 'done')} testId={`team-task-complete-${task.key}`}>完成</ActionButton>}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <p className="v3-muted">还没有共享任务。</p>}
            </Section>
            <Section title="成员闸门">
              {team.gates.length ? (
                <ul className="v3-rows">
                  {team.gates.map((gate) => (
                    <li key={gate.gateId} className="v3-row">
                      <span className="v3-grow v3-ellipsis">{nameOf(gate.employeeId)} · {gate.ruleId}</span>
                      <Chip tone="warn">等你确认</Chip>
                      <a className="v3-btn v3-btn-ghost" href={v3Link(`/w/${encodeURIComponent(gate.sessionId)}`)}>去处理</a>
                    </li>
                  ))}
                </ul>
              ) : <p className="v3-muted">没有待确认的成员闸门。</p>}
            </Section>
            <Section title="成员交接">
              {team.handoffs.length ? (
                <ul className="v3-rows">
                  {team.handoffs.map((handoff) => (
                    <li key={handoff.id} className="v3-row">
                      <span className="v3-grow v3-tiny">{nameOf(handoff.fromEmployeeId)} → {nameOf(handoff.toEmployeeId)}：{handoff.text}</span>
                      <Time value={handoff.at} />
                    </li>
                  ))}
                </ul>
              ) : <p className="v3-muted">还没有交接记录。</p>}
            </Section>
            <Section title="关联工作项">
              <a href={v3Link(`/w/${encodeURIComponent(team.rootTaskId)}`)}>回到团队工作项</a>
            </Section>
          </div>
        )}
      </ListShell>
    </div>
  );
}
