import { useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import { useAction } from '../ui';
import { employeeStateLabel, v3Link } from '../copy';
import type { Overview, Project, V3Employee } from '../types';
import { employeeProjectIds, projectStatus, readyForProject } from './assignments';
import './assignments.css';

type Props = { overview: Overview; refresh: () => void; shell?: boolean };
type Assignment = { employee: V3Employee; project: Project };

function canAssign(employee: V3Employee) {
  return employee.state !== 'disabled' && employee.state !== 'creating' &&
    (employee.ownership === 'mine' || (employee.ownership === 'legacy' && employee.canManage));
}

export function EmployeeAvailability({ employee, refresh, shell }: Pick<Props, 'refresh' | 'shell'> & { employee: V3Employee }) {
  const action = useAction('员工状态更新失败');
  const setup = employee.state === 'needs_setup';
  if (!setup && !['ready', 'paused', 'offline'].includes(employee.state)) return null;
  const label = setup ? '重试员工配置' : employee.state === 'ready' ? '暂停接活' : employee.state === 'offline' ? '恢复在线' : '恢复接活';
  const update = () => setup ? api.retryEmployeeSetup(employee.id)
    : api.setEmployeeState(employee.id, { expectedVersion: employee.version, state: employee.state === 'ready' ? 'paused' : 'ready' });
  return <div className="employee-assignments">
    {setup && employee.setup?.message && <div className={shell ? 'tiny' : 'v3-tiny'}>{employee.setup.message}</div>}
    <div><button type="button" className={shell ? 'btn sm' : 'v3-btn v3-btn-default'} disabled={action.busy}
      onClick={() => void action.run(update, refresh)}>{label}</button></div>
    {action.error && <div role="alert">{action.error}</div>}
  </div>;
}

export function EmployeeProjects({ employee, ...props }: Props & { employee: V3Employee }) {
  const projects = props.overview.projects ?? [];
  const ids = employeeProjectIds(employee);
  const assigned = projects.filter(project => ids.includes(project.id)).map(project => ({ project, employee }));
  const available = projects.filter(project => !ids.includes(project.id) && canAssign(employee) && ids.length < 10);
  return <Assignments {...props} assigned={assigned} choices={available.map(project => ({ project, employee }))} />;
}

export function ProjectEmployees({ project, onHire, ...props }: Props & { project: Project; onHire?: (() => void) | undefined }) {
  const employees = props.overview.employees ?? [];
  const assigned = employees.filter(employee => employeeProjectIds(employee).includes(project.id)).map(employee => ({ project, employee }));
  const available = employees.filter(employee => canAssign(employee) &&
    !employeeProjectIds(employee).includes(project.id) && employeeProjectIds(employee).length < 10);
  return <Assignments {...props} project={project} onHire={onHire} assigned={assigned} choices={available.map(employee => ({ project, employee }))} />;
}

function Assignments({ overview, refresh, shell, assigned, choices, project, onHire }: Props & {
  assigned: Assignment[]; choices: Assignment[]; project?: Project; onHire?: (() => void) | undefined;
}) {
  const [chosen, choose] = useState('');
  const [removing, confirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canManage = (id: string) => !overview.preview && (overview.manageableProjectIds?.includes(id) ?? !oidcMode);
  const available = choices.filter(item => canManage(item.project.id));
  const option = (item: Assignment) => project ? item.employee : item.project;
  const selection = available.find(item => option(item).id === chosen);
  const button = shell ? 'btn sm' : 'v3-btn v3-btn-default';
  const note = shell ? 'tiny' : 'v3-tiny';
  const change = async ({ employee, project }: Assignment, method: 'PUT' | 'DELETE') => {
    setBusy(true);
    setError('');
    try {
      await api.changeEmployeeProject(employee.id, project.id, method, { expectedVersion: employee.version });
      choose('');
      confirm('');
      refresh();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '更新失败，请刷新后重试。');
    } finally { setBusy(false); }
  };
  const label = project ? '添加已有员工' : '分配项目';
  return <div className="employee-assignments" data-testid={project ? 'project-employees' : 'employee-projects'}>
    {assigned.length === 0 && <div className={note}>{project ? '还没有员工负责这个项目。' : '未分配项目。分配后，项目成员可以看到这名员工。'}</div>}
    {assigned.map(item => {
      const { employee, project: target } = item;
      const id = option(item).id;
      const state = projectStatus(employee, target.id);
      const ready = readyForProject(employee, target.id);
      const status = state?.status === 'suspended' ? '授权已暂停' : state?.status === 'needs_setup' ? '待配置'
        : ready ? '已就绪' : employee.state === 'ready' ? '待确认' : employeeStateLabel[employee.state] ?? '未就绪';
      const editable = canManage(target.id) && employee.ownership !== undefined;
      const lastLegacy = employee.ownership === 'legacy' && employeeProjectIds(employee).length === 1;
      const retry = canAssign(employee) && (state?.status === 'needs_setup' || state?.status === 'suspended');
      return <div key={id} className="assignment">
        <div className="assignment-line">
          <div className="assignment-name">{project
            ? <a href={v3Link((shell ? '/dm/' : '/e/') + encodeURIComponent(employee.id))}>{employee.name}</a>
            : <a href={v3Link('/p/' + encodeURIComponent(target.id) + '/run')}>{target.name}</a>}
            <div className={note}>{project && employee.skillLabel ? employee.skillLabel + ' · ' : ''}{status}</div>
          </div>
          {editable && retry && <button type="button" className={button} disabled={busy} onClick={() => void change(item, 'PUT')}>
            {state?.status === 'suspended' ? '恢复授权' : '重试配置'}</button>}
          {editable && !lastLegacy && removing !== id && <button type="button" className={button} disabled={busy} onClick={() => { confirm(id); setError(''); }}>移出</button>}
        </div>
        {!ready && state?.message && state.status !== 'ready' && <div className={note}>{state.message}</div>}
        {editable && lastLegacy && <div className={note}>历史员工需保留至少一个项目。</div>}
        {editable && !lastLegacy && removing === id && <>
          <div className={note}>将「{employee.name}」移出「{target.name}」？员工会退出该项目的群组，相关值守将停用，历史记录保留。</div>
          <div className="assignment-line">
            <button type="button" className={button} disabled={busy} onClick={() => confirm('')}>取消</button>
            <button type="button" className={button} disabled={busy} onClick={() => void change(item, 'DELETE')}>确认移出</button>
          </div>
        </>}
      </div>;
    })}
    {available.length > 0 && <div className="assignment-line">
      <select aria-label={project ? '选择已有员工' : '选择负责项目'} className={shell ? 'assignment-select' : 'v3-select'} value={selection ? chosen : ''}
        onChange={event => { choose(event.target.value); setError(''); }} disabled={busy}>
        <option value="">{project ? '选择已有员工' : '选择项目'}</option>
        {available.map(item => <option key={option(item).id} value={option(item).id}>{option(item).name}{project && item.employee.skillLabel ? ' · ' + item.employee.skillLabel : ''}</option>)}
      </select>
      <button type="button" className={button} disabled={busy || !selection} onClick={() => selection && void change(selection, 'PUT')}>{label}</button>
    </div>}
    {project && onHire && canManage(project.id) && <div><button type="button" className={button} disabled={busy} onClick={onHire}>为此项目新建员工</button></div>}
    {error && <div role="alert">{error} <button type="button" className={button} onClick={() => { setError(''); refresh(); }}>刷新</button></div>}
  </div>;
}
