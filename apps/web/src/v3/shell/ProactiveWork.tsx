import type { DiscoveryDraft } from '../assistant/Intake';
import DiscoveryPage from '../exploration/DiscoveryPage';
import { ExplorationPage } from '../exploration/ExplorationPage';
import type { Overview } from '../types';
import { IntakePanel } from './admin/IntakePanel';
import { shellLink, type ShellRoute } from './route';
import { WorkspaceIcon } from './WorkspaceIcon';
import { ProductMap } from '../web-check/ProductMap';
import './proactive.css';

type Project = { id:string; name:string };
type Props = {
  route: Extract<ShellRoute,{name:'explore'|'intake'|'check'}>; ready:boolean; discovery:boolean;
  specialProjects:Project[]; checkProjects:Project[]; intakeProjects:Project[]; intakePath:string;
  overview:Overview|null; refreshChats:()=>void; refresh:()=>void; onHire:(id:string)=>void;
  onDraft?: (draft:DiscoveryDraft)=>void;
};

export default function ProactiveWork({ route,ready,discovery,specialProjects,checkProjects,intakeProjects,
  intakePath,overview,refreshChats,refresh,onHire,onDraft }:Props) {
  const check = route.name === 'check';
  const focus = route.id ? checkProjects.find(p => p.id === route.id) : checkProjects[0];
  const intake = route.name === 'intake';
  const project = intakeProjects.find(p => p.id === route.id);
  const intakeStatus = !ready ? '正在核对接单权限…' : !route.id && intakeProjects.length
    ? '请先选择接单项目。' : '该项目未开放接单，或你没有管理权限。';
  return <main className={'pane mainpane proactive ' + (check ? 'wc-shell' : intake ? 'proactive-intake' : route.id ? 'xp-page' : 'xp-page discovery')}
    aria-label={check ? 'SkyCoder 自我走查' : intake ? 'SkyCoder 主动接单' : 'SkyCoder 主动探索'}>
    <header className="proactive-head">
      <strong><WorkspaceIcon name="compass" size={19}/>主动工作</strong>
      <nav className="workspace-tabs" aria-label="主动工作">
        {(discovery || specialProjects.length > 0) && <a href={shellLink('/explore')} aria-current={!intake && !check ? 'page' : undefined}>主动探索</a>}
        {!!intakeProjects.length && <a href={shellLink(intakePath)} aria-current={intake ? 'page' : undefined}>主动接单</a>}
        {!!checkProjects.length && <a href={shellLink('/check')} aria-current={check ? 'page' : undefined}>自我走查</a>}
      </nav>
      {check && !!checkProjects.length && <select aria-label="走查项目" value={focus?.id ?? ''}
        onChange={e => { location.hash = shellLink('/check/' + encodeURIComponent(e.target.value)); }}>
        {!focus && <option value="" disabled>选择走查项目</option>}
        {checkProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
      {intake && !!intakeProjects.length && <select aria-label="接单项目" value={project?.id ?? ''}
        onChange={e => { location.hash = shellLink('/intake/' + encodeURIComponent(e.target.value)); }}>
        {!project && <option disabled value="">选择接单项目</option>}
        {intakeProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
    </header>
    <div className="xp-scroll" key={JSON.stringify([route.name,route.id])}><div className="xp-content">
      {check && (focus ? <ProductMap key={focus.id} project={focus}/> :
        <p role="status">{ready ? '该项目未开放 Web 走查，或你没有管理权限。' : '正在核对权限…'}</p>)}
      {intake && (project
        ? <IntakePanel projectId={project.id} onHire={() => onHire(project.id)} refresh={refresh}/>
        : <p role="status">{intakeStatus}</p>)}
      {!intake && !check && route.id && <ExplorationPage projects={specialProjects} projectId={route.id} ready={ready} onDraft={refreshChats}/>}
      {!intake && !check && !route.id && <DiscoveryPage enabled={discovery} ready={ready} preview={!!overview?.preview} overview={overview}
        specialProjects={specialProjects} onDraft={onDraft} refreshChats={refreshChats}/>}
    </div></div>
  </main>;
}
