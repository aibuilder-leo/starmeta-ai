import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  explorationBusy, type ExplorationCommand, type ExplorationPhase, type ExplorationSettings, type ExplorationView,
} from '@starmeta-ai/contracts/rd/browser';
import { rd, RdApiError } from '../http';
import { shellLink } from '../shell/route';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { Report, SourceList } from './Report';
import { signalName, time } from './format';
import './exploration.css';

type Project = { id: string; name: string };
type Commands = (cmd: ExplorationCommand) => Promise<boolean>;
const endpoint = (id: string) => '/api/projects/' + encodeURIComponent(id) + '/exploration';
const phaseTitle: Record<ExplorationPhase, string> = {
  idle: '尚未开始', queued: '等待员工接手', collecting: '核对迭代记录和公开资料', reading: '员工正在选择和阅读源码',
  reviewing: '整理建议并核对引用', checking: '补读上下文，检查反例', completed: '已完成', failed: '本轮未完成', paused: '已暂停', unchanged: '依据没有变化，已跳过重复分析',
};
const cadenceLabel = { once: '仅本次', daily: '每天', weekly: '每周' };

const link = (project: Project) => '/explore/' + encodeURIComponent(project.id);

export function ExplorationNav({ go, active, current, projects }: {
  go: (path: string) => void; active: boolean; current: string | undefined; projects: Project[];
}) {
  const project = projects.find(p => p.id === current) ?? projects[0];
  if (!project) return null;
  return <button type="button" className="work-story" aria-current={active ? 'page' : undefined} onClick={() => go(link(project))}>
    <WorkspaceIcon name="compass"/> 主动探索
  </button>;
}

function Config({ view, busy, command, cancel }: {
  view: ExplorationView; busy: boolean; command: Commands; cancel?: () => void;
}) {
  const [goal,setGoal] = useState(view.settings?.goal ?? '');
  const [cadence,setCadence] = useState<ExplorationSettings['cadence']>(view.settings?.cadence ?? 'once');
  const [employee,setEmployee] = useState(view.settings?.employeeId ?? view.employees[0]?.id ?? '');
  const selected = view.employees.find(e => e.id === employee);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (selected && goal.trim()) void command({ action:'start', expectedVersion:view.version, goal:goal.trim(), cadence, employeeId:employee });
  };
  return <form onSubmit={submit} className="xp-config">
    <div className="xp-kicker"><WorkspaceIcon name="compass" size={20}/>项目目标</div>
    <h1>你希望员工持续关注什么？</h1>
    <p>员工会回看项目迭代，对照公开资料，再回到代码里找依据。每条建议都会带上验证方法。</p>
    <textarea aria-label="探索目标" maxLength={600} value={goal} onChange={e => setGoal(e.target.value)}
      placeholder="例如，找出新用户从接入项目到拿到首次交付时最容易卡住的地方。" rows={4} required />
    <div className="xp-pair">
      <label>负责员工<select value={employee} onChange={e => setEmployee(e.target.value)} required>
        {!selected && <option value="">选择可用员工</option>}
        {view.employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select></label>
      <label>检查频率<select value={cadence} onChange={e => setCadence(e.target.value as ExplorationSettings['cadence'])}>
        {Object.entries(cadenceLabel).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select></label>
    </div>
    <p className="xp-note">{cadence !== 'once' && '立即检查一次。之后按频率复查，并每 15 分钟查看基线是否有新提交，可随时暂停。'}
      仅读取授权分支的提交和代码片段。{view.fromSnapshot ? '公开资料来自已采集的快照，报告会标明采集时间。' : '公开资料由服务端单独获取。'}分析会使用员工的模型额度，不会自动改代码、派活或发布。</p>
    <details><summary>已配置的公开资料 · {view.feeds.length}</summary>
      <ul className="xp-links">{view.feeds.map(f => <li key={f.url}><span>{signalName[f.kind]}</span>
        <a href={f.url} target="_blank" rel="noreferrer">{f.title} ↗</a></li>)}</ul>
    </details>
    <div className="xp-actions">{cancel && <button type="button" onClick={cancel}>取消</button>}
      <button className="xp-primary" type="submit" disabled={busy || !selected || !goal.trim() || !!view.unavailable}>
        <WorkspaceIcon name="compass" />{cadence === 'once' ? '开始探索' : '开启持续探索'}</button>
    </div>
  </form>;
}

function Progress({ phase }: {phase: ExplorationPhase}) {
  const stages = ['queued','collecting','reading','reviewing','checking'] as const;
  const step = stages.findIndex(key => phase === key);
  return <div className="xp-progress">
    <div className="xp-kicker"><WorkspaceIcon name="compass" size={19}/>探索中</div>
    <h2>{phaseTitle[phase]}</h2>
    <ol>{stages.map((k,i) => <li key={k} data-current={step === i} data-finished={step > i}>
      <span>{step > i ? '✓' : i+1}</span>{['接手目标','收集依据','核对代码','准备建议','检查反例'][i]}</li>)}</ol>
    <p>可以离开本页，员工会在后台继续。完成后在「主动探索」查看结果。</p>
  </div>;
}

function Workspace({ projectId, onDraft }: {projectId:string; onDraft:()=>void}) {
  const [view, set] = useState<ExplorationView>();
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  const [editing, edit] = useState(false);
  const [reportId, select] = useState('');
  const [sources,showSources] = useState(false);
  const request = useRef(0);
  const update = useCallback(async (cmd?:ExplorationCommand) => {
    const current = ++request.current;
    if (cmd) lock(true);
    try {
      const data = await rd<ExplorationView>(endpoint(projectId),cmd ? {method:'POST',body:cmd} : {});
      if (request.current !== current) return false;
      set(data);
      fail('');
      if (cmd && cmd.action !== 'decide') { edit(false); select(''); showSources(false); }
      return true;
    } catch (e) {
      if (request.current === current) {
        if (e instanceof RdApiError && [401,403,404].includes(e.status)) set(undefined);
        fail(e instanceof Error ? e.message : '暂时无法读取探索记录');
      }
      return false;
    } finally { if (cmd) lock(false); }
  },[projectId]);
  useEffect(() => { void update(); return () => { request.current++; }; },[update]);
  const running = view && explorationBusy(view.phase);
  useEffect(() => {
    if (!view || busy || editing || error) return;
    const poll = () => { if (!document.hidden) void update(); };
    const timer = setInterval(poll,running ? 2400 : 45000);
    document.addEventListener('visibilitychange',poll);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange',poll); };
  },[busy, editing, error, running, update, view]);
  const report = view?.reports.find(r => r.id === reportId) ?? view?.reports[0];
  const settings = view?.settings;
  return <>
    {error && <div className="xp-issue" role="alert">{error}<button disabled={busy} onClick={() => void update()}>刷新</button></div>}
    {!view ? !error && <p role="status">正在读取探索记录…</p> : <>
      {view.unavailable && <p className="xp-issue">{view.unavailable}</p>}
      {view.issue && !editing && <div className="xp-issue" role="alert">{view.issue}</div>}
      {!settings || editing ? <Config key={view.version} view={view} busy={busy} command={update}
        {...(settings ? { cancel: () => edit(false) } : {})} /> : <>
        <div className="xp-mandate">
          <div className="xp-stack">
            <div className="xp-meta">
              <b>{view.employees.find(e => e.id === settings.employeeId)?.name ?? '员工不可用'}</b>
              <span>{cadenceLabel[settings.cadence]}</span>
              <span role="status" className="xp-status">{phaseTitle[view.phase]}</span>
              {view.nextCheckAt && <span>下次复查 {time(view.nextCheckAt)}</span>}
            </div>
            <p>{settings.goal}</p>
          </div>
          <div className="xp-actions">
            {!running && <button disabled={busy} onClick={() => edit(true)}>调整目标</button>}
            {(running || view.nextCheckAt) && <button disabled={busy} onClick={() => void update({ action:'pause', expectedVersion:view.version })}>暂停</button>}
            {!running && <button disabled={busy || !!view.unavailable} onClick={() => void update({
              action:view.phase === 'paused' ? 'resume' : 'check',expectedVersion:view.version })}>
              {view.phase === 'paused' ? '恢复检查' : '立即复查'}</button>}
          </div>
        </div>
        {running && <Progress phase={view.phase}/>}
        {report && <div className="xp-report" key={report.id}>
          <div className="xp-tabs">
            <button aria-pressed={!sources} onClick={() => showSources(false)}>{running ? '上次发现' : '发现与建议'} · {report.ideas.length}</button>
            <button aria-pressed={sources} onClick={() => showSources(true)}>资料与依据</button>
            {view.reports.length > 1 && <select aria-label="查看历史报告" value={report.id} onChange={e => select(e.target.value)}>
              {view.reports.map(r => <option value={r.id} key={r.id}>{time(r.createdAt)} · {r.base.slice(0,7)}</option>)}
            </select>}
          </div>
          {sources ? <SourceList report={report}/> :
            <Report report={report} projectId={projectId} version={view.version} onDraft={onDraft}
              current={report.id === view.reports[0]?.id && !running && !busy && !view.unavailable && !error}
              command={update}/>}
        </div>}
      </>}
    </>}
  </>;
}

export function ExplorationPage({ projects, projectId, ready, onDraft }:{
  projects: Project[]; projectId:string; ready:boolean; onDraft:()=>void;
}) {
  const project = projects.find(p => p.id === projectId);
  return <main className="pane mainpane xp-page">
    <header className="xp-header"><WorkspaceIcon name="compass" size={20}/><strong>主动探索</strong>
      {project && (projects.length > 1 ? <select aria-label="探索项目" value={projectId}
        onChange={e => { location.hash = shellLink('/explore/' + encodeURIComponent(e.target.value)); }}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select> : <span>{project.name}</span>)}
    </header>
    <div className="xp-scroll"><div className="xp-content">
      {project ? <Workspace projectId={project.id} onDraft={onDraft}/> :
        <p role="status">{ready ? '该项目未开启探索，或你没有管理权限。' : '正在核对项目权限…'}</p>}
    </div></div>
  </main>;
}
