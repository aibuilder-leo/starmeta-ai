import { TaskText } from '../Markdown';
import { projectStatus } from '../employee/assignments';
import { useContext, useEffect, useState } from 'react';
import { ProjectMemoryReceipt, ProjectMemorySuggestion, type GrowthTimelineItem } from '@starmeta-ai/contracts/rd/browser';
import type { LocalMemoryList, MemoryRecord } from '@starmeta-ai/contracts/rd';
import { oidcMode } from '../../rd-transport';
import { post, rd } from '../http';
import { Dialog, useAction } from '../ui';
import { readGrowth, type ProjectHistory } from '../employee/growth-history';
import type { V3Employee } from '../types';
import { replayLink } from './EmployeeRecord';
import { GrowthScope, MemoryReview } from './MemoryReview';
import { MemoryConflict } from '../employee/MemoryConflict';

type Project = { id: string; name: string };

export function EmployeeMemories({ employee, refreshStats }: { employee: V3Employee; refreshStats: () => void }) {
  const scope = useContext(GrowthScope);
  if (!oidcMode) {
    const projects = employee.projectIds ?? (employee.projectId ? [employee.projectId] : []);
    const assigned = projects.filter(id => projectStatus(employee, id)?.status !== 'suspended').join(',');
    if (employee.state !== 'ready' || !assigned) return <div className="tip">没有可查看记忆的项目。</div>;
    return <LocalMemories key={JSON.stringify([employee.id, employee.version, assigned])} employee={employee} assigned={assigned} />;
  }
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

function SuggestMemory({ employeeId, projectId, reload }: { employeeId: string; projectId: string; reload: () => void }) {
  const scope = useContext(GrowthScope);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const { run, busy, error, clear } = useAction();
  const project = scope?.projects.find(p => p.id === projectId);
  if (!scope?.manageableProjectIds.includes(projectId) || !project) return null;
  const submit = () => run(async () => {
    const body = ProjectMemorySuggestion.parse({ projectId, text });
    ProjectMemoryReceipt.parse(await post('/api/employees/' + encodeURIComponent(employeeId) + '/growth/suggestions', body));
  }, () => {
    scope.notify('已加入待确认列表，核对后才会生效');
    reload();
  });
  return <>
    <button type="button" className="btn sm memory-add" aria-haspopup="dialog"
      onClick={() => { clear(); setText(''); setOpen(true); }}>提出项目约定</button>
    {open && <div className="memory-review" onKeyDown={event => event.stopPropagation()}>
      <Dialog open title="提出项目约定" onClose={() => { if (!busy) setOpen(false); }}>
        <label className="memory-compose">项目约定 · {project.name}
          <textarea rows={4} maxLength={500} disabled={busy} value={text} onChange={e => setText(e.target.value)}
            placeholder="写一条能在后续工作中复用的约定" />
        </label>
        <p className="tip">提交后仅在项目内待确认。确认生效后，项目可在后续任务中使用这条约定，并按项目配置同步到记忆库。</p>
        {error && <p role="alert">{error}</p>}
        <div className="acts">
          <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>取消</button>
          <button type="button" className="btn ink" disabled={busy || !text.trim()}
            onClick={() => void submit()}>{busy ? '正在提交…' : '提交待确认'}</button>
        </div>
      </Dialog>
    </div>}
  </>;
}

function MemoryList({ employeeId, projectId, refreshStats }: { employeeId: string; projectId: string; refreshStats: () => void }) {
  const scope = useContext(GrowthScope);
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
  const rank = (item: GrowthTimelineItem) => item.conflict ? -1 : item.state === 'proposed' ? 2 : item.useCount ? 0 : 1;
  const records = [...latest.values()].filter(item => item.summary && (item.state === 'active' || item.state === 'proposed'))
    .sort((a, b) => rank(a) - rank(b));
  return <>
    <SuggestMemory employeeId={employeeId} projectId={projectId} reload={reload} />
    {records.length > 0 ? <div className="feed2">
      {records.map(item => <article key={item.memoryId} className={item.state === 'active' && item.useCount ? 'fi memory-used' : 'fi'}>
        <div className="fi-h">{item.state === 'active' ? <span className="chip ok">已生效</span> : <span className="chip warn">待确认</span>}
          <span className="t">{item.selectedRootCount === undefined ? `历史选入 ${item.useCount} 次` :
            item.selectedRootCount ? `近 30 天选入 ${item.selectedRootCount} 个主工作项` : '近 30 天未选入'}</span></div>
        {item.conflict ? <MemoryConflict projectId={projectId} memoryId={item.memoryId} version={item.version} conflict={item.conflict}
          disabled={page.loading} notify={scope?.notify} onChanged={() => { reload(); refreshStats(); }} /> : <div className="fi-b">{item.summary && <TaskText text={item.summary}/>}</div>}
        <div className="fi-s">
          {item.sourceTaskPublicNumber && <span>来源 {item.sourceTaskPublicNumber}</span>}
          {item.lastUsedTaskPublicNumber && <span>最近选入 {item.lastUsedTaskPublicNumber}</span>}
          {item.taskId && item.taskPublicNumber && <a href={replayLink(item.taskId)}>回放 {item.taskPublicNumber}</a>}
          {!item.conflict && (item.canConfirm || item.canForget) && (item.state === 'active' || item.state === 'proposed') &&
            <MemoryReview employeeId={employeeId} projectId={projectId} memoryId={item.memoryId} version={item.version}
              revision={item.revision} state={item.state} disabled={page.loading} onChanged={() => { reload(); refreshStats(); }} />}
        </div>
      </article>)}
    </div> : <div className="empty">{page.nextBefore ? '这批记录中没有可见的记忆。' : '当前项目还没有可见的记忆。'}</div>}
    {page.nextBefore && <button type="button" className="btn sm" disabled={page.loading} onClick={() => {
      setPage({ ...page, loading: true }); load({ before: page });
    }}>{page.loading ? '正在读取…' : '查看更早的记忆'}</button>}
    <div className="tip">待确认的建议不会带入新任务。选入次数按本项目、本员工和当前修订统计，不能证明经验已被采纳。</div>
  </>;
}

type LocalGroup = { title: string; windowDays: number | undefined; memories: MemoryRecord[] };

function lastUsed(at: string | null) {
  const minutes = at ? Math.floor((Date.now() - Date.parse(at)) / 60_000) : NaN;
  if (!Number.isFinite(minutes)) return '';
  return minutes < 60 ? '最近 1 小时内选入' : minutes < 1440 ? `最近 ${Math.floor(minutes / 60)} 小时前选入` : `最近 ${Math.floor(minutes / 1440)} 天前选入`;
}

/** 本机模式按员工、项目和修订统计选入记录，不使用企业审阅接口。 */
function LocalMemories({ employee, assigned }: { employee: V3Employee; assigned: string }) {
  const [groups, setGroups] = useState<LocalGroup[] | 'error'>();
  useEffect(() => {
    let current = true;
    const visible = (items: MemoryRecord[]) => items.filter(item => !item.purgePending && (item.state === 'active' || item.state === 'proposed'))
      .sort((a, b) => (a.state === 'proposed' ? 0 : 1) - (b.state === 'proposed' ? 0 : 1) || b.useCount - a.useCount);
    const load = async (scope: 'project' | 'employee', scopeRef: string, title: string): Promise<LocalGroup> => {
      const params = new URLSearchParams({ scope, scopeRef, selectionEmployeeId: employee.id });
      const { memories, selection } = await rd<LocalMemoryList>('/api/memories?' + params);
      if (selection && selection.employeeId !== employee.id) throw new Error('员工范围已变化');
      return { title, windowDays: selection?.windowDays, memories: visible(memories.filter(item =>
        item.scope === scope && item.scopeRef === scopeRef)) };
    };
    // 某个来源读不到时仍展示其余来源；全部失败才报错。
    void Promise.allSettled([
      ...assigned.split(',').filter(Boolean).map(projectId => load('project', projectId, '项目约定')),
      load('employee', employee.id, `${employee.name}的个人记忆`),
    ]).then(results => {
      if (!current) return;
      const loaded = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      setGroups(loaded.length ? loaded : 'error');
    });
    return () => { current = false; };
  }, [employee.id, employee.name, assigned]);
  if (!groups) return <div className="tip" role="status">正在读取经验…</div>;
  if (groups === 'error') return <div className="tip" role="status">经验暂时无法读取。</div>;
  const total = groups.reduce((n, group) => n + group.memories.length, 0);
  return <section aria-label="经验库" className="profile-memory">
    {groups.map((group, index) => group.memories.length > 0 && <div key={index}>
      <div className="grp-t">{group.title} <span>{group.memories.length}</span></div>
      <div className="feed2">{group.memories.map(memory => <article key={memory.id} className={memory.useCount ? 'fi memory-used' : 'fi'}>
        <div className="fi-h">{memory.state === 'active' ? <span className="chip ok">已生效</span> : <span className="chip warn">待确认</span>}
          <span className="t">{group.windowDays === undefined ? `历史累计选入 ${memory.useCount} 次` :
            `近 ${group.windowDays} 天选入 ${memory.useCount} 个主工作项`}</span></div>
        <div className="fi-b"><TaskText text={memory.text}/></div>
        <div className="fi-s">
          <span>版本 {memory.revision}</span>
          {memory.lastUsedAt && <span>{lastUsed(memory.lastUsedAt)}</span>}
          {memory.source.sessionId && <a href={replayLink(memory.source.sessionId)}>查看来源任务</a>}
        </div>
      </article>)}</div>
    </div>)}
    {!total && <div className="empty">还没有经验。验收任务后，员工会提出可以记下的约定，经你确认后生效。</div>}
    <div className="tip">待确认的建议不会带入新任务。{groups.some(group => group.windowDays === undefined)
      ? '历史累计可能包含其他员工和旧修订。' : '选入记录按本员工和当前修订统计，无法证明是否采纳。'}</div>
  </section>;
}
