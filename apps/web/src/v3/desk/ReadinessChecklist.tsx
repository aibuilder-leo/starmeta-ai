import { readyForProject } from '../employee/assignments';
import { useEffect, useState } from 'react';
import { oidcMode, rdIdentity } from '../../rd-transport';
import { api } from '../api';
import { v3Link } from '../copy';
import type { Project, V3Employee } from '../types';

export interface ReadinessItem { id: 'project' | 'checkout' | 'tests' | 'employee' | 'approver'; done: boolean; label: string; action: string; href?: string; blocking: boolean }

const hasRequiredTest = (project: Project) => Boolean(project.commands?.some((command) => command.kind === 'test' && command.required));

/** 一个项目能否派活：检出已确认、有必需验证命令、有绑定该项目的在线员工。 */
export function projectReadiness(project: Project | undefined, employees: readonly V3Employee[], approver?: boolean): ReadinessItem[] {
  const id = project ? encodeURIComponent(project.id) : '';
  const bound = project ? employees.filter((employee) => (employee.projectIds ?? []).includes(project.id)) : [];
  const ready = bound.find(employee => readyForProject(employee, project?.id));
  const items: ReadinessItem[] = [
    { id: 'project', done: Boolean(project), label: '接入一个项目仓库', action: '接入项目', blocking: true },
    { id: 'checkout', done: Boolean(project?.cloudAllowed), label: '负责人确认代码可以检出到云端沙箱', action: '去确认', ...(project ? { href: v3Link(`/p/${id}/run`) } : {}), blocking: true },
    { id: 'tests', done: Boolean(project && hasRequiredTest(project)), label: '配置一条必需的验证命令', action: '去配置', ...(project ? { href: v3Link(`/p/${id}/run`) } : {}), blocking: true },
    { id: 'employee', done: Boolean(ready), label: bound.length && !ready ? '让绑定该项目的员工恢复在线' : '为该项目安排一名在线员工',
      action: bound.length && !ready ? '查看员工' : (project ? '安排员工' : '新建员工'), ...(bound[0] ? { href: v3Link(`/e/${encodeURIComponent(bound[0].id)}`) } : project ? { href: v3Link(`/p/${id}/run`) } : {}), blocking: true },
  ];
  if (approver !== undefined) items.push({ id: 'approver', done: approver, label: '添加第二位负责人或审批人，高风险操作才有人审批', action: '去添加',
    ...(project ? { href: v3Link(`/p/${id}/members`) } : {}), blocking: false });
  return items;
}

export const projectReady = (project: Project | undefined, employees: readonly V3Employee[]) =>
  projectReadiness(project, employees).every((item) => !item.blocking || item.done);

/** 企业模式下读取项目成员，判断除自己外是否还有负责人或审批人；读取失败时不显示该项。 */
export function useSecondApprover(projectId: string | undefined): boolean | undefined {
  const [value, setValue] = useState<boolean | undefined>();
  useEffect(() => {
    setValue(undefined);
    if (!oidcMode || !projectId) return;
    let cancelled = false;
    Promise.all([rdIdentity(), api.projectMembers(projectId)]).then(([identity, roster]) => {
      if (cancelled || !identity) return;
      setValue(roster.members.some((member) => member.userId !== identity.userId && (member.role === 'owner' || member.role === 'approver')));
    }).catch(() => { if (!cancelled) setValue(undefined); });
    return () => { cancelled = true; };
  }, [projectId]);
  return value;
}

export function ReadinessChecklist({ project, employees, onNewProject, onNewEmployee, title = '开始派活前还差几步', testId = 'readiness-checklist' }: {
  project: Project | undefined; employees: readonly V3Employee[]; onNewProject?: (() => void) | undefined; onNewEmployee?: (() => void) | undefined;
  title?: string; testId?: string;
}) {
  const approver = useSecondApprover(project?.id);
  const items = projectReadiness(project, employees, approver);
  const doneCount = items.filter((item) => item.done).length;
  return <section className="v3-readiness" aria-label={title} data-testid={testId}>
    <div className="v3-readiness-head"><h2>{title}</h2><span className="v3-muted">{doneCount} / {items.length} 已完成{project ? ` · ${project.name}` : ''}</span></div>
    <ol className="v3-readiness-list">
      {items.map((item) => {
        const onClick = item.id === 'project' ? onNewProject : item.id === 'employee' && !item.href ? onNewEmployee : undefined;
        return <li key={item.id} className={item.done ? 'v3-readiness-item v3-readiness-done' : 'v3-readiness-item'} data-testid={`readiness-${item.id}`}>
          <span className="v3-readiness-mark" aria-hidden="true">{item.done ? '✓' : ''}</span>
          <span className="v3-grow">{item.label}{!item.blocking && <span className="v3-tiny"> · 建议</span>}</span>
          {item.done ? <span className="v3-tiny">已完成</span>
            : item.href ? <a className="v3-btn v3-btn-default v3-link-btn" href={item.href}>{item.action}</a>
              : onClick ? <button type="button" className="v3-btn v3-btn-default" onClick={onClick}>{item.action}</button>
                : <span className="v3-tiny">需要管理员处理</span>}
        </li>;
      })}
    </ol>
  </section>;
}
