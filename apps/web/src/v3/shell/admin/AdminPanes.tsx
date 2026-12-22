import { useState } from 'react';
import { oidcMode, type RdIdentity } from '../../../rd-transport';
import { ProjectReleases, ReleaseDetail } from './ProjectReleases';
import type { Overview, ReleaseView } from '../../types';
import { Av, meColor } from '../parts';
import { adminLink, projectTabs, settingsTabs } from '../route';
import { ProjectAdmin } from './ProjectAdmin';
import { SettingsAdmin } from './SettingsAdmin';

import { help } from './help';
import '../project-entry.css';

export function AdminPanes({ section, tab, projectId, overview, identity, onHire, onChanged, collapsed, onToggle }: {
  section: 'settings' | 'project'; tab: string; projectId: string | undefined; overview: Overview | null; identity: RdIdentity | undefined;
  onHire: (id: string) => void; onChanged: () => void; collapsed: boolean; onToggle: () => void;
}) {
  const [selectedRelease, select] = useState<ReleaseView>();
  const [notice, setNotice] = useState('');
  const project = overview?.projects?.find(p => p.id === projectId);
  const canManage = Boolean(project && !overview?.preview && (!oidcMode || overview?.manageableProjectIds?.includes(project.id)));
  const tabs = Object.entries(section === 'project' ? projectTabs : settingsTabs).filter(([key]) =>
    (key !== 'members' || identity?.features?.projectMembers) && (key !== 'integrations' || identity?.platformAdmin));
  const selected = tab === 'members' && !identity?.features?.projectMembers ? 'overview' : tab;
  return <><main className="pane mainpane"><div className="main-head">
    {section === 'project' ? <span className="grp">⌂</span> : <Av name={identity?.displayName ?? '本机'} color={meColor} lg />}
    <div className="title"><h1><b>{section === 'project' ? project?.name ?? '项目管理' : '设置'}</b></h1><div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>
      {section === 'project' ? canManage ? '项目管理 · 你是负责人' : '项目管理 · 只读' : '账号、运行状态与平台管理'}</div></div></div>
    <div className="thread"><div className="thread-inner"><div className="seg2" role="tablist">{tabs.map(([id,label]) =>
      <button key={id} role="tab" aria-selected={id === selected} className={id === selected ? 'on' : ''} onClick={() => { location.hash = adminLink(section, id, projectId); }}>{label}</button>)}</div>
      {section === 'project' ? !overview ? <p role="status">正在读取项目…</p> : !project ? <p role="status">项目不存在或当前账号不可见。</p> :
        selected === 'releases' ? <ProjectReleases projectId={project.id} select={value => {
          select(value);
          if (collapsed) onToggle();
          window.dispatchEvent(new Event('sm-open-right'));
        }} /> : <ProjectAdmin tab={selected} project={project} onHire={() => onHire(project.id)} overview={overview} canManage={canManage} identity={identity} refresh={onChanged} notify={setNotice} /> :
        <SettingsAdmin tab={selected} overview={overview} identity={identity} refresh={onChanged} />}
      {notice && <p className="tiny" role="status">{notice}</p>}</div></div></main>
    <section aria-label={selectedRelease ? '发布详情' : '说明'} className={'pane' + (collapsed ? ' collapsed' : '')}><div className="rail"><button className="icon" title="展开" onClick={onToggle}>◫</button></div>
      {selectedRelease ? <ReleaseDetail key={selectedRelease.id} release={selectedRelease} back={() => select(undefined)} /> :
      <><div className="ph"><h2>说明</h2><button className="icon" title="收起" onClick={onToggle}>⟩</button></div><div className="pb"><div className="feed2">
        {help[selected]?.map(line => <div key={line} className="fi"><div className="fi-b">{line}</div></div>)}</div><div className="tip">管理页是低频操作；日常派活、审阅不需要来这里。</div></div></>}</section></>;
}
