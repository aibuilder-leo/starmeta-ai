import { useEffect, useRef, useState } from 'react';
import { rd } from './api';
import { Icon } from './Icons';
import type { Employee, Project, TaskCard } from './types';
import { errorText, go } from './ui';

interface Result { id: string; title: string; detail: string; path: string }
export function StudioSearch({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(''), [items, setItems] = useState<Result[]>([]), [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const origin = document.activeElement, element = dialog.current;
    element?.showModal(); input.current?.focus(); let active = true;
    void Promise.all([rd<{ employees: Employee[] }>('/api/employees'), rd<{ projects: Project[] }>('/api/projects'), ...['inbox', 'active', 'recent'].map((view) => rd<{ tasks: TaskCard[] }>('/api/tasks?view=' + view))]).then(([employees, projects, ...lists]) => {
      if (!active) return;
      const es = employees as { employees: Employee[] }, ps = projects as { projects: Project[] };
      const tasks = Array.from(new Map((lists as Array<{ tasks: TaskCard[] }>).flatMap((list) => list.tasks).map((task) => [task.id, task])).values());
      setItems([...tasks.map((task) => ({ id: 'task:' + task.id, title: task.title, detail: task.publicNumber + ' · 任务', path: '/studio/tasks/' + task.id })), ...es.employees.map((employee) => ({ id: 'employee:' + employee.id, title: employee.name, detail: '员工', path: '/studio/employees/' + employee.id })), ...ps.projects.map((project) => ({ id: 'project:' + project.id, title: project.name, detail: '项目 · ' + project.baseBranch, path: '/studio/projects?project=' + project.id }))]);
    }).catch((err: unknown) => { if (active) setError(errorText(err)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; element?.close(); if (origin instanceof HTMLElement && origin.isConnected) origin.focus(); };
  }, []);
  const results = items.filter((item) => (item.title + ' ' + item.detail).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).slice(0, 30);
  return <dialog ref={dialog} className="rd-search-dialog" aria-label="全局搜索" onCancel={close} onClick={(event) => { if (event.target === event.currentTarget) close(); }}><div className="rd-search-dialog-inner"><div className="rd-search-input"><Icon name="search" size={19} /><input ref={input} aria-label="搜索内容" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务、员工、项目" /><button className="rd-icon-button" aria-label="关闭搜索" type="button" onClick={close}><Icon name="close" /></button></div>
    <div className="rd-search-results">{loading ? <p role="status">正在读取…</p> : error ? <p className="rd-error" role="alert">{error}</p> : results.length ? results.map((item) => <button type="button" key={item.id} onClick={() => { go(item.path); close(); }}><span><strong>{item.title}</strong><small>{item.detail}</small></span><Icon name="chevron" size={14} /></button>) : <div className="rd-empty rd-empty-plain">没有匹配的任务、员工或项目</div>}</div><footer className="rd-faint">使用 Tab 选择结果，Enter 打开，Esc 关闭。</footer></div></dialog>;
}
