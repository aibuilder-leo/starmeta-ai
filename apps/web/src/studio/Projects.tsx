import { useCallback, useEffect, useRef, useState } from 'react';
import { rd } from './api';
import { Avatar, Icon } from './Icons';
import { ProjectEditor } from './Settings';
import type { Employee, Project } from './types';
import { errorText, go } from './ui';

export function Projects() {
  const [projects, setProjects] = useState<Project[]>([]), [employees, setEmployees] = useState<Employee[]>([]);
  const [selected, setSelected] = useState(() => new URLSearchParams(location.hash.split('?')[1]).get('project') ?? '');
  const [error, setError] = useState<string | null>(null), [loading, setLoading] = useState(true);
  const mounted = useRef(false), request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    if (!mounted.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    const current = () => mounted.current && request.current === controller && !controller.signal.aborted;
    try {
      const [ps, es] = await Promise.all([
        rd<{ projects: Project[] }>('/api/projects', { signal: controller.signal }),
        rd<{ employees: Employee[] }>('/api/employees', { signal: controller.signal }),
      ]);
      if (!current()) return;
      setProjects(ps.projects); setEmployees(es.employees); setSelected((id) => id || ps.projects[0]?.id || ''); setError(null);
    } catch (err) {
      if (!current()) return;
      setProjects([]); setEmployees([]); setError(errorText(err));
    } finally {
      controller.abort();
      if (mounted.current && request.current === controller) { request.current = null; setLoading(false); }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); request.current = null; };
  }, [load]);
  useEffect(() => { const on = () => { const id = new URLSearchParams(location.hash.split('?')[1]).get('project'); if (id) setSelected(id); }; window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  return <><header className="rd-page-heading"><div><h1>项目</h1><p className="rd-muted">每个任务固定代码基线、项目约定和授权范围。</p></div><button className="rd-btn-secondary" type="button" disabled={loading} onClick={() => void load()}>刷新项目</button></header>
    {error ? <section className="rd-card" role="alert"><h2>项目信息暂不可用</h2><p className="rd-error">读取项目与员工失败：{error}</p><p className="rd-muted">暂时无法确认项目配置，重新读取成功后再查看或修改。</p><button className="rd-btn-secondary" type="button" disabled={loading} onClick={() => void load()}>{loading ? '正在重新读取…' : '重新读取项目'}</button></section>
      : loading && !project ? <div className="rd-loading" role="status">正在读取项目…</div> : !project ? <div className="rd-empty"><Icon name="projects" size={28} /><h2>尚未接入项目</h2><p>在本地服务中配置测试仓库后，即可绑定员工并派活。</p></div> : <>
      {projects.length > 1 && <div className="rd-project-tabs" role="tablist" aria-label="项目选择">{projects.map((item) => <button type="button" key={item.id} role="tab" aria-selected={item.id === project.id} onClick={() => { setSelected(item.id); go('/studio/projects?project=' + encodeURIComponent(item.id)); }}>{item.name}</button>)}</div>}
      <div className="rd-project-layout"><section className="rd-card"><div className="rd-row"><span className="rd-project-icon"><Icon name="projects" size={24} /></span><div className="rd-grow"><h2>{project.name}</h2><p className="rd-muted">项目配置 v{project.version}</p></div><span className="rd-tag">已接入</span></div>
        <dl className="rd-definition"><dt>仓库</dt><dd>{project.displayHttpUrl || '仓库已在本地服务中配置'}</dd><dt>基线分支</dt><dd><code>{project.baseBranch}</code></dd><dt>检查命令</dt><dd>{project.commands?.length ?? 0} 项已配置；仅编码任务按计划执行</dd><dt>保护路径</dt><dd>{project.protectedPaths?.join('、') || '由环境策略共同限制'}</dd></dl>
        <p className="rd-muted">项目配置更新生成新版本，已经创建的任务继续使用冻结配置。</p><ProjectEditor key={project.id + ':' + project.version} project={project} onSaved={load} />
      </section><aside className="rd-card"><h2>可用员工</h2><p className="rd-muted">已绑定此项目的员工，按各自就绪状态接活。</p>{employees.filter((item) => item.projectId === project.id).map((employee) => <div className="rd-project-employee" key={employee.id}><Avatar name={employee.name} employeeId={employee.id} /><div className="rd-grow"><strong>{employee.name}</strong><p className="rd-muted">{employee.scopeText || '后端工程师'}</p></div><button className="rd-btn-secondary" type="button" onClick={() => go('/studio/employees/' + employee.id)}>查看</button></div>)}{!employees.some((item) => item.projectId === project.id) && <div className="rd-empty rd-empty-plain">还没有绑定员工</div>}<button className="rd-link" type="button" onClick={() => go('/studio/employees/new')}>招聘并绑定员工</button></aside></div>
    </>}
  </>;
}
