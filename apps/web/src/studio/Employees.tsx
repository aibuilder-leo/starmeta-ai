import { useCallback, useEffect, useRef, useState } from 'react';
import { rd } from './api';
import { Avatar, Icon, Meter } from './Icons';
import type { Employee, Project } from './types';
import { errorText, go, STATE_LABEL } from './ui';

export function Employees() {
  const [employees, setEmployees] = useState<Employee[]>([]), [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null), [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const mounted = useRef(false), request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    if (!mounted.current || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    const current = () => mounted.current && request.current === controller && !controller.signal.aborted;
    try {
      const [es, ps] = await Promise.all([
        rd<{ employees: Employee[] }>('/api/employees', { signal: controller.signal }),
        rd<{ projects: Project[] }>('/api/projects', { signal: controller.signal }),
      ]);
      if (!current()) return;
      setEmployees(es.employees); setProjects(ps.projects); setError(null); setLoaded(true);
    } catch (err) {
      if (!current()) return;
      setEmployees([]); setProjects([]); setLoaded(false); setError(errorText(err));
    } finally {
      controller.abort();
      if (mounted.current && request.current === controller) { request.current = null; setLoading(false); }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => { mounted.current = false; clearInterval(timer); request.current?.abort(); request.current = null; };
  }, [load]);
  return <><header className="rd-page-heading"><div><h1>员工</h1><p className="rd-muted">员工是长期身份；任务各自隔离，按确认的职责和授权开展工作。</p></div><button className="rd-btn" type="button" onClick={() => go('/studio/employees/new')}><Icon name="plus" />招聘员工</button></header>
    {error ? <section className="rd-card" role="alert"><h2>员工信息暂不可用</h2><p className="rd-error">读取员工与项目失败：{error}</p><p className="rd-muted">尚未确认最新就绪状态，员工列表与派活入口已暂停。重新读取成功后恢复。</p><button className="rd-btn-secondary" type="button" disabled={loading} onClick={() => void load()}>{loading ? '正在重新读取…' : '重新读取员工'}</button></section>
      : !loaded ? <div className="rd-loading" role="status">正在读取员工…</div> : <div className="rd-employee-grid">{employees.map((employee) => {
      const caps = Object.entries(employee.caps).filter(([, state]) => state !== 'na'), ready = caps.filter(([, state]) => state === 'ready').length;
      return <article className="rd-card rd-employee-card" key={employee.id}>
        <div className="rd-row"><Avatar name={employee.name} employeeId={employee.id} /><div className="rd-grow"><h2>{employee.name}</h2><span className="rd-muted">{employee.templateId === 'backend-engineer' ? '后端工程师' : employee.templateId}</span></div><span className="rd-tag" data-kind={employee.state === 'ready' ? 'ok' : employee.state === 'disabled' ? 'bad' : employee.state === 'creating' ? 'active' : 'wait'}>{STATE_LABEL[employee.state] ?? employee.state}</span></div>
        <p className="rd-employee-duty">{employee.scopeText || '按确认计划理解需求、处理代码与交付证据。'}</p>
        <dl className="rd-directory-facts">
          <dt>可用项目</dt><dd>{projects.find((project) => project.id === employee.projectId)?.name ?? (employee.projectId ? '项目信息待回读' : '尚未绑定项目')}</dd>
          <dt>当前工作</dt><dd>{employee.activeTaskCount} 项进行中或待处理</dd>
          <dt>能力就绪</dt><dd><span>{ready} / {caps.length}</span><Meter value={caps.length ? ready / caps.length * 100 : 0} label={`${employee.name}能力就绪`} /></dd>
        </dl>
        <div className="rd-row rd-employee-actions"><button className="rd-btn" type="button" disabled={employee.state !== 'ready'} onClick={() => go(`/studio?employee=${employee.id}&project=${employee.projectId ?? ''}&focus=1`)}>交给他一个任务</button><button className="rd-btn-secondary" type="button" onClick={() => go(`/studio/employees/${employee.id}`)}>进入员工详情</button></div>
      </article>;
    })}<button className="rd-hire-card" type="button" onClick={() => go('/studio/employees/new')}><Icon name="plus" size={27} /><strong>招聘一名员工</strong><span>选择岗位，绑定项目，准备开始工作。</span></button></div>}
    <section className="rd-directory-teams" aria-labelledby="rd-directory-teams-title"><div className="rd-grow"><div className="rd-row"><h2 id="rd-directory-teams-title">员工小组</h2><span className="rd-tag">后续能力</span></div><p>小组协作尚未接入，当前由单名员工承接任务。</p></div><button className="rd-btn-secondary" type="button" onClick={() => go('/studio/teams')}>查看小组说明</button></section>
  </>;
}
