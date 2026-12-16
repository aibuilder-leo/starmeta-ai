import { projectStatus } from '../employee/assignments';
import { useContext, useEffect, useState } from 'react';
import type { GrowthTimelineItem } from '@starmeta-ai/contracts/rd/browser';
import type { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import { readGrowth, type ProjectHistory } from '../employee/growth-history';
import type { V3Employee } from '../types';
import { replayLink } from './EmployeeRecord';
import { GrowthScope, MemoryReview } from './MemoryReview';

type Project = { id: string; name: string };

export function EmployeeMemories({ employee, refreshStats }: { employee: V3Employee; refreshStats: () => void }) {
  const scope = useContext(GrowthScope);
  if (!oidcMode) return <LocalMemories key={employee.id} employee={employee} />;
  if (!scope) return <div className="tip">当前工作台未开放项目记忆。</div>;
  const projectIds = employee.projectIds ?? (employee.projectId ? [employee.projectId] : []);
  const visible = scope.projects.filter(project => projectIds.includes(project.id) && projectStatus(employee, project.id)?.status !== 'suspended');
  if (!visible.length) return <div className="tip">没有可查看记忆的项目。</div>;
  return <ProjectMemories key={JSON.stringify([scope.user, employee.id, visible.map(p => p.id)])}
    employeeId={employee.id} projects={visible} refreshStats={refreshStats} />;
}

function ProjectMemories({ employeeId, projects, refreshStats }: { employeeId: string; projects: Project[]; refreshStats: () => void }) {
  const [projectId, select] = useState(projects[0]!.id);
  return <section aria-label="项目记忆" className="profile-memory">
    {projects.length === 1 ? <div className="grp-t">{projects[0]!.name}</div>
      : <select aria-label="查看记忆的项目" value={projectId} onChange={event => select(event.target.value)}>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>}
    <MemoryList key={projectId} employeeId={employeeId} projectId={projectId} refreshStats={refreshStats} />
  </section>;
}

function MemoryList({ employeeId, projectId, refreshStats }: { employeeId: string; projectId: string; refreshStats: () => void }) {
  const [request, load] = useState<{ before?: ProjectHistory }>({});
  const [page, setPage] = useState<ProjectHistory>();
  useEffect(() => {
    const controller = new AbortController();
    void readGrowth(employeeId, projectId, controller.signal, request.before).then(value => {
      if (!controller.signal.aborted) setPage(value);
    });
    return () => controller.abort();
  }, [employeeId, projectId, request]);
  function reload() { setPage(undefined); load({}); }
  if (!page) return <div className="tip" role="status">正在读取项目记忆…</div>;
  if (page.denied) return <div className="tip" role="status">当前无法查看这个项目的记忆。</div>;
  if (page.failed) return <div className="tip" role="alert">项目记忆读取失败。<button type="button" className="btn sm" onClick={reload}>重新读取</button></div>;

  // 一个经验会出现提议、确认和多次引用。按记忆归并，已撤回的旧版本不再展示。
  const latest = new Map<string, GrowthTimelineItem>();
  for (const item of page.items) {
    const prior = latest.get(item.memoryId);
    if (!prior || prior.version < item.version || (prior.version === item.version && prior.revision < item.revision)) latest.set(item.memoryId, item);
  }
  // 优先展示能回到引用任务的经验，同类保留时间顺序。
  const rank = (item: GrowthTimelineItem) => item.state === 'proposed' ? 2 : item.useCount ? 0 : 1;
  const records = [...latest.values()].filter(item => item.summary && (item.state === 'active' || item.state === 'proposed'))
    .sort((a, b) => rank(a) - rank(b));
  return <>
    {records.length > 0 ? <div className="feed2">
      {records.map(item => <article key={item.memoryId} className={item.state === 'active' && item.useCount ? 'fi memory-used' : 'fi'}>
        <div className="fi-h">{item.state === 'active' ? <span className="chip ok">已生效</span> : <span className="chip warn">待确认</span>}
          <span className="t">{item.useCount ? `已带入 ${item.useCount} 次` : '尚未带入任务'}</span></div>
        <div className="fi-b">{item.summary}</div>
        <div className="fi-s">
          {item.sourceTaskPublicNumber && <span>来源 {item.sourceTaskPublicNumber}</span>}
          {item.lastUsedTaskPublicNumber && <span>最近使用 {item.lastUsedTaskPublicNumber}</span>}
          {item.taskId && item.taskPublicNumber && <a href={replayLink(item.taskId)}>回放 {item.taskPublicNumber}</a>}
          {(item.canConfirm || item.canForget) && (item.state === 'active' || item.state === 'proposed') &&
            <MemoryReview employeeId={employeeId} projectId={projectId} memoryId={item.memoryId} version={item.version}
              revision={item.revision} state={item.state} disabled={page.loading} onChanged={() => { reload(); refreshStats(); }} />}
        </div>
      </article>)}
    </div> : <div className="empty">{page.nextBefore ? '这批记录中没有可见的记忆。' : '当前项目还没有可见的记忆。'}</div>}
    {page.nextBefore && <button type="button" className="btn sm" disabled={page.loading} onClick={() => {
      setPage({ ...page, loading: true }); load({ before: page });
    }}>{page.loading ? '正在读取…' : '查看更早的记忆'}</button>}
    <div className="tip">待确认的建议不会带入新任务。使用次数来自这个项目的任务记录。</div>
  </>;
}

function LocalMemories({ employee }: { employee: V3Employee }) {
  const [memories, setMemories] = useState<MemoryRecord[] | 'error'>();
  useEffect(() => {
    let current = true;
    void api.employeeMemories(employee.id).then(value => {
      if (current) setMemories(value.memories.filter(item => !item.purgePending && (item.state === 'active' || item.state === 'proposed')));
    }).catch(() => { if (current) setMemories('error'); });
    return () => { current = false; };
  }, [employee.id]);
  if (!memories) return <div className="tip" role="status">正在读取员工记忆…</div>;
  if (memories === 'error') return <div className="tip" role="status">员工记忆暂时无法读取。</div>;
  return <>
    <div className="mem-list">{memories.length ? memories.map(memory => <div key={memory.id} className="mi">
      <span>{memory.text}</span>{memory.state === 'proposed' && <span className="chip warn">待确认</span>}
    </div>) : <div className="empty">还没有记忆。</div>}</div>
    <div className="tip">这里只列出{employee.name}的个人记忆。遇到冲突时由你决定保留哪一条。</div>
  </>;
}
