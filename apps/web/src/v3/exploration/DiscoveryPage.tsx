import { useCallback, useEffect, useRef, useState } from 'react';
import { DiscoveryView, type DiscoveryCommand, type DiscoveryReport, type DiscoveryStep } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import type { Overview } from '../types';
import type { DiscoveryDraft } from '../assistant/Intake';
import { rd, RdApiError } from '../http';
import { Daybreak } from '../shell/Brand';
import { shellLink } from '../shell/route';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { DiscoveryFindings } from './DiscoveryFindings';
import { time } from './format';
import './discovery.css';

type Props = {
  enabled: boolean; ready: boolean; preview: boolean; overview: Overview | null; refreshChats: () => void;
  specialProjects: DiscoveryView['projects']; onDraft?: (draft: DiscoveryDraft) => void;
};
type Command = (cmd: DiscoveryCommand) => Promise<boolean>;
const cadenceLabel = { once: '仅本次', daily: '每天', weekly: '每周' };
const phaseLabel = {
  idle: '尚未开启', queued: '等待开始', collecting: '收集线索', researching: '团队研究中', completed: '已完成',
  unchanged: '依据未变，已跳过重复研究', failed: '本轮未完成', paused: '已暂停',
};
const stepLabel = { pending: '等待', running: '进行中', done: '已完成', failed: '未完成' };

function useDiscovery() {
  const [view, set] = useState<DiscoveryView>();
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const refresh = useCallback(async (cmd?: DiscoveryCommand, verify?: (value: DiscoveryView) => boolean) => {
    if (writing.current || (!cmd && request.current)) return false;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (cmd) { writing.current = true; lock(true); }
    try {
      const result = await rd('/api/discovery', {
        signal: controller.signal, ...(cmd ? { method: 'POST', body: cmd } : {}),
      });
      if (controller.signal.aborted) return false;
      const data = DiscoveryView.safeParse(result);
      if (!data.success) { set(undefined); fail('探索记录不完整，请刷新重试。'); return false; }
      set(data.data);
      fail('');
      return verify ? verify(data.data) : true;
    } catch (e) {
      if (controller.signal.aborted) return false;
      if (e instanceof RdApiError && [401, 403, 404].includes(e.status)) {
        set(undefined);
        fail(e.message === '请求失败' ? '暂时无法访问探索记录，请核对登录状态和项目权限。' : e.message);
        return false;
      }
      fail(e instanceof RdApiError && e.status === 409 ? '探索状态有变化，请刷新后核对。'
        : e instanceof Error ? e.message : '暂时无法读取探索记录。');
      return false;
    } finally {
      if (request.current === controller) request.current = null;
      if (cmd) { writing.current = false; lock(false); }
    }
  }, []);
  const running = !!view && ['queued', 'collecting', 'researching'].includes(view.phase);
  useEffect(() => {
    void refresh();
    return () => { request.current?.abort(); request.current = null; };
  }, [refresh]);
  useEffect(() => {
    if (!view || error) return;
    const read = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(read, running ? 2400 : 45000);
    document.addEventListener('visibilitychange', read);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [refresh, running, error, view]);
  return { view, busy, error, running, refresh };
}

function Settings({ view, disabled, submit, cancel }: {
  view: DiscoveryView; disabled: boolean; submit: Command; cancel?: () => void;
}) {
  const [cadence, choose] = useState(view.cadence);
  const [focus, change] = useState(view.focus);
  return <form className="discovery-settings" onSubmit={e => {
    e.preventDefault();
    if (!disabled) void submit({ action: 'start', expectedVersion: view.version, focus: focus.trim(), cadence });
  }}>
    <div className="discovery-method">
      <div><WorkspaceIcon name="inbox"/><strong>需求与反馈</strong><small>任务、Galaxy 卡片、复盘</small></div>
      <div><WorkspaceIcon name="review"/><strong>工程与交付</strong><small>提交、源码、评审和交付指标</small></div>
      <div><WorkspaceIcon name="analyze"/><strong>外部变化</strong><small>竞品发布、社区讨论、研究和市场数据</small></div>
    </div>
    <label>关注方向（选填）
      <textarea value={focus} maxLength={400} rows={2} onChange={e => change(e.target.value)}
        placeholder="留空让星伴自己找方向，或告诉它你最近最关心什么。" />
    </label>
    <div className="xp-actions">
      <label>探索频率
        <select value={cadence} onChange={e => choose(e.target.value as DiscoveryView['cadence'])}>
          {Object.entries(cadenceLabel).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      {cancel && <button type="button" onClick={cancel}>取消</button>}
      <button className="xp-primary" type="submit" disabled={disabled}>
        <WorkspaceIcon name="compass"/>{cadence === 'once' ? '开始探索' : '开启持续探索'}
      </button>
    </div>
    <p className="xp-note">{cadence !== 'once' && '立即探索一轮，之后按所选频率自动复查。'}只分析可访问的材料，报告会列出实际来源和信息缺口。研究会使用模型额度，结果仅自己可见，不自动派单或修改项目。</p>
  </form>;
}

function Team({ steps, running }: { steps: DiscoveryStep[]; running: boolean }) {
  const complete = steps.filter(step => step.state === 'done').length;
  return <section className="discovery-team" aria-label="探索团队">
    <h2><WorkspaceIcon name="people"/>探索团队 <small>{complete} / {steps.length}</small></h2>
    <ol>{steps.map(step => <li key={step.id} data-state={step.state}>
      <span aria-hidden="true"/>{step.title}<small>{stepLabel[step.state]}</small>
    </li>)}</ol>
    {running && <p className="xp-note">可以离开此页，研究将在后台继续。</p>}
  </section>;
}

function Coverage({ projects }: { projects: DiscoveryReport['projects'] }) {
  return <section className="discovery-scope" aria-label="探索范围">
    <h2><WorkspaceIcon name="folder"/>探索范围 <small>{projects.length} 个项目</small></h2>
    <ul>{projects.map(project => <li key={project.id}>
      <span>{project.name}</span>{project.base && <code title={project.base}>{project.base.slice(0,8)}</code>}
    </li>)}</ul>
  </section>;
}

function Specials({ projects }: { projects: Props['specialProjects'] }) {
  if (!projects.length) return null;
  return <section className="discovery-special">
    <h2><WorkspaceIcon name="analyze"/>项目专项</h2>
    <p className="xp-note">查看按项目委托给员工的源码检查与历史报告。</p>
    {projects.map(p => <a key={p.id} href={shellLink('/explore/' + encodeURIComponent(p.id))}>{p.name} →</a>)}
  </section>;
}

function taskProjects(overview: Overview | null, view: DiscoveryView) {
  if (!overview?.discovery || overview.preview || overview.killSwitch || overview.connections?.killSwitch ||
    (view.phase !== 'completed' && view.phase !== 'unchanged')) return [];
  return (overview.projects ?? []).filter(p => view.projects.some(v => v.id === p.id) &&
    (overview.dispatchableProjectIds?.includes(p.id) ?? !oidcMode));
}

function Workspace({ onDraft, specialProjects, overview, refreshChats }: Pick<Props, 'onDraft' | 'specialProjects' | 'overview' | 'refreshChats'>) {
  const { view, error, running, busy, refresh } = useDiscovery();
  const [editing, edit] = useState(false);
  const [reportId, select] = useState('');
  const command: Command = async cmd => {
    if (!(await refresh(cmd))) return false;
    if (cmd.action !== 'decide') { edit(false); select(''); }
    return true;
  };
  const report = view?.reports.find(r => r.id === reportId) ?? view?.reports[0];
  // A newer report can be hidden when one of its sources is revoked.
  const latestId = (data:DiscoveryView) => data.actionableReportId===undefined ? data.reports[0]?.id : data.actionableReportId;
  const current = !!report && !!view && report.id===latestId(view);
  const settings = !running && (view?.phase === 'idle' || editing);
  const steps = running || !report || (current && view?.phase === 'failed') ? view?.team : report.team;
  const blocked = busy || !!error;
  const verifyTask = async (projectId:string) => {
    const latest = await api.overview();
    const valid = await refresh(undefined, data => data.version === view?.version && !!report && latestId(data) === report.id &&
      taskProjects(latest,data).some(p => p.id === projectId));
    if (!valid) throw Error('探索记录或项目权限已变化，请刷新后重新核对。');
  };
  return <>
    {error && <div className="xp-issue" role="alert">{error}<button disabled={busy} onClick={() => void refresh()}>刷新</button></div>}
    {!view ? !error && <p role="status">正在读取探索记录…</p> : <>
      <div className="discovery-status">
        <div className="xp-meta">
          <span className="discovery-phase" role="status" data-running={running}>{phaseLabel[view.phase]}</span>
          {view.phase !== 'idle' && <span>{cadenceLabel[view.cadence]}</span>}
          {view.lastCheckedAt && <span>上次检查 {time(view.lastCheckedAt)}</span>}
          {view.nextCheckAt && <span>下次检查 {time(view.nextCheckAt)}</span>}
        </div>
        {!settings && <div className="xp-actions">
          {!running && view.projects.length > 0 && <button disabled={blocked} onClick={() => edit(true)}>探索设置</button>}
          {(running || view.nextCheckAt) && <button disabled={blocked}
            onClick={() => void command({action:'pause',expectedVersion:view.version})}>暂停</button>}
          {!running && <button className="xp-primary" disabled={blocked || !view.projects.length}
            onClick={() => void command({ action: view.phase === 'paused' ? 'resume' : 'check', expectedVersion:view.version })}>
            {view.phase === 'paused' ? '恢复探索' : '立即复查'}
          </button>}
        </div>}
      </div>
      {view.issue && <p role="alert" className="xp-issue">{view.issue}</p>}
      <div className="discovery-layout">
        <div className="discovery-main">
          {!view.projects.length ? <p role="status">暂无获准探索的项目，请先核对项目访问范围。</p> : <>
            {settings && <div className="discovery-start">
              <div className="discovery-lead">
                <Daybreak/>
                <h1>{editing ? '调整探索方向' : '让星伴主动发现问题和机会'}</h1>
                <p>星伴会对照项目进展和外部变化，组织团队查找依据、质疑假设，再给出值得验证的迭代建议。</p>
              </div>
              <Settings key={JSON.stringify([view.cadence,view.focus])} view={view} disabled={blocked} submit={command} cancel={editing ? () => edit(false) : undefined}/>
            </div>}
            {running && <div className="discovery-live">
              <WorkspaceIcon name="compass" size={26}/>
              <div><h2>{view.team.filter(s => s.state === 'running').map(s => s.title).join('、') || phaseLabel[view.phase]}</h2>
                <p>星伴正在组织本轮探索。{report ? '下方保留已完成的报告。' : '结果将在这里更新。'}</p>
              </div>
            </div>}
            {!report && !running && !settings && <p>暂无已完成的报告。</p>}
            {report && <DiscoveryFindings key={report.id} report={report} reports={view.reports} select={select} links={view.links??[]}
              task={{projects:taskProjects(overview,view),verify:verifyTask,refresh:refreshChats}}
              version={view.version} current={current} disabled={blocked || running || settings || view.phase === 'paused'} command={command} onDraft={onDraft}/>}
          </>}
        </div>
        <div className="discovery-side">
          {!!view.projects.length && !!steps?.length && <Team steps={steps} running={running}/>}
          <Coverage projects={view.projects.length && report && !running && !settings ? report.projects : view.projects}/>
          {!!view.projects.length && view.focus && !settings && <section><h2><WorkspaceIcon name="compass"/>当前关注方向</h2><p>{view.focus}</p></section>}
          <Specials projects={specialProjects}/>
        </div>
      </div>
    </>}
  </>;
}

export default function DiscoveryPage({ enabled, ready, preview, specialProjects, onDraft, overview, refreshChats }: Props) {
  return <main className="pane mainpane xp-page discovery" aria-label="星伴主动探索">
    <header className="xp-header"><WorkspaceIcon name="compass" size={20}/><strong>主动探索</strong><span>星伴 · 全局</span></header>
    <div className="xp-scroll"><div className="xp-content">
      {enabled ? <Workspace overview={overview} refreshChats={refreshChats} onDraft={onDraft} specialProjects={specialProjects}/> :
        <><p role="status">{!ready ? '正在核对探索权限…' : preview ? '只读预览不提供主动探索。' :
          '当前账号暂时无法使用全局探索，请核对项目权限和模型配置。'}</p>
          <Specials projects={specialProjects}/></>}
    </div></div>
  </main>;
}
