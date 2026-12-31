import { useState } from 'react';
import { oidcMode, type RdIdentity } from '../../../rd-transport';
import { ProjectReleases, ReleaseDetail } from './ProjectReleases';
import type { Overview, ReleaseView } from '../../types';
import { Av, meColor } from '../parts';
import { adminLink, meetingLink, projectTabs, settingsTabs } from '../route';
import { ProjectAdmin } from './ProjectAdmin';
import { SettingsAdmin } from './SettingsAdmin';

import { help } from './help';
import '../project-entry.css';

export function AdminPanes({ section, tab, projectId, overview, identity, meetings, onHire, onChanged, collapsed, onToggle }: {
  section: 'settings' | 'project'; tab: string; projectId: string | undefined; overview: Overview | null; identity: RdIdentity | undefined;
  meetings: boolean;
  onHire: (id?: string) => void; onChanged: () => void; collapsed: boolean; onToggle: () => void;
}) {
  const [selectedRelease, select] = useState<ReleaseView>();
  const [notice, setNotice] = useState('');
  const project = overview?.projects?.find(p => p.id === projectId);
  const canManage = Boolean(project && !overview?.preview && (!oidcMode || overview?.manageableProjectIds?.includes(project.id)));
  const tabs = Object.entries(section === 'project' ? projectTabs : settingsTabs).filter(([key]) =>
    (key !== 'connectors'||(identity?.provider!=='wps'&&(overview?.projectRegistration?.selfService?.connectors||overview?.projectRegistration?.wpsConnector))) &&
    (key !== 'intake' || (canManage && project && overview?.intakeProjectIds?.includes(project.id))) &&
    (key !== 'members' || identity?.features?.projectMembers) && (key !== 'integrations' || identity?.platformAdmin) &&
    (key !== 'kstaff' || (!overview?.preview && (!oidcMode || identity?.platformAdmin))));
  const selected = tabs.some(([key]) => key === tab) ? tab : section === 'project' ? 'overview' : 'account';
  return <><main className="pane mainpane admin-mainpane" data-admin-section={section}><div className="main-head admin-main-head">
    {section === 'project' ? <span className="grp">⌂</span> : <Av name={identity?.displayName ?? '本机'} color={meColor} lg />}
    <div className="title"><h1><b>{section === 'project' ? project?.name ?? '项目管理' : '设置'}</b></h1><div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>
      {section === 'project' ? canManage ? '项目管理 · 你是负责人' : '项目管理 · 只读' : '账号、运行状态与平台管理'}</div></div>
    {section==='project'&&canManage&&project&&identity?.features?.projectMembers&&selected!=='members'&&
      <a className="btn sm" href={adminLink('project','members',project.id)}>分享项目</a>}
    {section === 'project' && project && selected === 'overview' && meetings &&
      <a className="btn sm ink" href={meetingLink(project.id) + '?shell=3'}>会议纪要</a>}</div>
    <div className="thread admin-thread"><div className="thread-inner admin-thread-inner"><div className="seg2 admin-tabs" role="tablist" aria-label={section === 'project' ? '项目管理' : '平台设置'}>{tabs.map(([id,label]) =>
      <button key={id} role="tab" aria-selected={id === selected} aria-current={id === selected ? 'page' : undefined}
        className={id === selected ? 'on' : ''} onClick={() => { location.hash = adminLink(section, id, projectId); }}>{label}</button>)}</div>
      {section === 'project' ? !overview ? <p role="status">正在读取项目…</p> : !project ? <p role="status">项目不存在或当前账号不可见。</p> :
        selected === 'releases' ? <ProjectReleases projectId={project.id} select={value => {
          select(value);
          if (collapsed) onToggle();
          window.dispatchEvent(new Event('sm-open-right'));
        }} /> : <div className="admin-project-content"><ProjectAdmin tab={selected} project={project} onHire={() => onHire(project.id)} overview={overview} canManage={canManage} identity={identity} refresh={onChanged} notify={setNotice} /></div> :
        <SettingsAdmin onHire={() => onHire()} tab={selected} overview={overview} identity={identity} refresh={onChanged} />}
      {notice && <p className="tiny" role="status">{notice}</p>}</div></div></main>
    <section aria-label={selectedRelease ? '发布详情' : '说明'} className={'pane admin-help-pane' + (collapsed ? ' collapsed' : '')}><div className="rail"><button className="icon" title="展开" onClick={onToggle}>◫</button></div>
      {selectedRelease ? <ReleaseDetail key={selectedRelease.id} release={selectedRelease} back={() => select(undefined)} /> :
      <><div className="ph admin-help-head"><div><span className="admin-eyebrow">当前页面</span><h2>说明</h2></div><button className="icon" title="收起" onClick={onToggle}>⟩</button></div><div className="pb admin-help-body"><div className="admin-help-intro">{section === 'project' ? '项目级设置会影响这个项目的新工作项和交付流程。' : selected === 'budget' ? '预算保存在你的账号下，其他人的设置保持不变。' : '平台级设置用于了解运行状态和管理低频配置。'}</div><div className="feed2 admin-help-list">
        {help[selected]?.map((line, index) => <div key={line} className="fi admin-help-item"><span className="admin-help-index">{index + 1}</span><div className="fi-b">{line}</div></div>)}</div><div className="tip admin-help-tip">{selected === 'budget' ? '单独修改已有任务时，保留已用时长、重试记录和审批要求。' : '日常派活和审阅可以直接从工作台完成。'}</div></div></>}</section></>;
}
