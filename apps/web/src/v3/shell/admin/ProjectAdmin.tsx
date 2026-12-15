import { ProjectEmployees } from '../../employee/ProjectAssignments';
import { readyForProject } from '../../employee/assignments';
import { useEffect, useMemo, useState } from 'react';
import { oidcMode, type RdIdentity } from '../../../rd-transport';
import { rd, post } from '../../http';
import { api } from '../../api';
import { DutyDialog, changeDutyState } from '../../duty/DutiesPage';
import { SystemDialog, VerificationSettings, changeCloudAccess } from '../../project/ProjectPage';
import { projectReadiness, useSecondApprover } from '../../desk/ReadinessChecklist';
import { adminLink } from '../route';
import { useRepositorySource } from '../../project/RepositorySource';
import type { P1WpsBindingView } from '@starmeta-ai/contracts/rd';
import { ProjectIntegrationsPanel, useIntegrationRead } from '../../settings/ProjectIntegrationsPanel';
import { ProjectMembersPanel } from '../../settings/ProjectMembersPanel';
import type { DutyView, Overview, Project, ProjectSystemView } from '../../types';
import { Dialog, useAction } from '../../ui';
import { EmpAv } from '../parts';
import { Confirm, Row, Toggle } from './parts';

export function ProjectAdmin({ tab, project, overview, canManage, identity, refresh, onHire, notify }: {
  tab: string; project: Project; overview: Overview; canManage: boolean; identity: RdIdentity | undefined; refresh: () => void; onHire: () => void; notify: (s: string) => void;
}) {
  const [systems, setSystems] = useState<ProjectSystemView[]>();
  const [duties, setDuties] = useState<DutyView[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<'cloud' | 'commands' | 'duty' | 'conventions' | 'integrations' | 'knowledge' | null>(null);
  const [editing, setEditing] = useState<ProjectSystemView | 'new' | null>(null);
  const [conventions, setConventions] = useState(project.conventionsText ?? '');
  const action = useAction('保存失败');
  const scoped = useMemo(() => ({ ...overview, projects: [project], employees: (overview.employees ?? []).filter(e => e.projectIds?.includes(project.id)) }), [overview, project]);
  const saved = () => { setRevision(v => v + 1); refresh(); };
  useEffect(() => {
    let active = true;
    const fail = (e: unknown) => { if (active) setError(e instanceof Error ? e.message : '读取失败'); };
    if (!overview.preview && (tab === 'overview' || tab === 'run')) void api.systems(project.id).then(v => { if (active) setSystems(v.systems); }).catch(fail);
    if (!overview.preview && tab === 'duties') void api.duties().then(v => { if (active) setDuties(v.duties.filter(d => d.projectId === project.id)); }).catch(fail);
    return () => { active = false; };
  }, [project.id, overview.preview, tab, revision]);
  const cloud = (allowed: boolean) => void action.run(async () => { await changeCloudAccess(project, allowed); setDialog(null); saved(); });
  const source = useRepositorySource(project.id, !overview.preview && (tab === 'overview' || tab === 'links'));
  const connection = source.connection;
  const connected = Boolean(connection) && !connection?.checkoutOnly && !connection?.github?.pollFailed;
  const ezone = connection?.source === 'ezone-token';
  const secondApprover = useSecondApprover(ezone && tab === 'overview' && canManage && identity?.features?.projectMembers ? project.id : undefined);
  const readiness = projectReadiness(project, scoped.employees, secondApprover);
  const hasTests = readiness.some(item => item.id === 'tests' && item.done);
  const coder = scoped.employees.find(employee => readyForProject(employee, project.id) && employee.skills?.includes('code'));
  const integrationOwner = canManage && identity?.features?.projectIntegrations === true;
  const hosts = { github: 'GitHub', gitlab: 'GitLab', fake: '模拟代码托管' };
  const host = connection ? connection.source === 'ezone-token' ? 'Ezone' : 'GitHub' : project.codeHostKind ? hosts[project.codeHostKind] : '未配置';
  return <>
    {tab === 'overview' && <><div className="card"><h2>仓库</h2><dl><dt>地址</dt><dd className="mono">{project.displayHttpUrl ?? '未提供'}</dd>
      <dt>基线分支</dt><dd className="mono">{project.baseBranch}</dd><dt>代码托管</dt>
      <dd title={connection?.source === 'github-app' ? '仅指星伴为当前项目申请的 GitHub App 单仓令牌，不代表整个安装的权限范围。' : undefined}>
        {connection?.checkoutOnly ? 'GitHub · 本人授权检出' : ezone ? 'Ezone · 已检出仓库' : connection?.source === 'github-app' ? 'GitHub · 只授权这一个仓库' : connection ? host + ' · 已绑定项目仓库' : host}</dd></dl></div>
      <Row label="允许检出到云端沙箱"><Toggle label="允许检出到云端沙箱" checked={Boolean(project.cloudAllowed)} disabled={!canManage || action.busy}
        onClick={() => project.cloudAllowed ? cloud(false) : setDialog('cloud')} /></Row>
      {ezone && <><div className="grp-t">开发前检查</div>
        {readiness.map(item => <div className="task-i" key={item.id}><span className="grow">{item.label}</span>
          {item.id === 'employee' && overview.employeesFailed ? <span className="chip">待确认</span> : item.done ?
            <span className="chip ok">已完成</span> : canManage && (item.id === 'tests' || item.id === 'approver') ?
              <a className="btn sm" href={adminLink('project', item.id === 'tests' ? 'run' : 'members', project.id)}>{item.action}</a> :
              <span className="chip">{item.blocking ? '待处理' : '建议'}</span>}
        </div>)}
        <div className="task-i"><span className="grow">Ezone 评审发布</span><span className="chip">尚未接入</span></div>
      </>}
      <div className="grp-t">{ezone ? '分析与分工' : '就绪情况'}</div>{[
        ...(connection?.checkoutOnly ? [['个人检出', '未授权自动接收和发布']] : ezone ? [] : [['仓库' + (connected ? '已连接' : ''), connected ? '就绪' : connection?.github?.pollFailed ? '同步失败' : project.displayHttpUrl ? '已登记' : '未登记'], ['验证命令（测试）', project.commands?.some(c => c.kind === 'test' && c.required) ? '就绪' : '未登记']]),
        ['监控或日志系统', !systems ? '待确认' : systems.some(s => s.kind === 'log' || s.kind === 'monitor') ? '已登记' : '未登记 · 分析只读代码'],
      ].map(([label,state]) => <div key={label} className="task-i"><span className="grow">{label}</span><span className={'chip' + (['就绪','已登记'].includes(state!) ? ' ok' : '')}>{state}</span></div>)}
      <div className="task-i"><span className="grow">负责员工</span><div className="assigned-list">
        {scoped.employees.map(e => <span key={e.id} role="img" aria-label={e.name} title={e.name}><EmpAv employee={e} /></span>)}
      </div></div>
      <ProjectEmployees shell overview={overview} project={project} refresh={refresh} onHire={onHire} /></>}
    {tab === 'members' && (canManage && identity?.features?.projectMembers ? <ProjectMembersPanel compact project={project} currentUserId={identity.userId} notify={notify} /> : <p>只有项目负责人可以管理成员。</p>)}
    {tab === 'links' && <><Row label={host + ' 代码托管'}><span className={'chip' + (connected ? ' ok' : '')}>{connection?.checkoutOnly ? '仅本人检出' : ezone ? '已检出' : connected ? '已连接' : connection?.github?.pollFailed ? '同步失败' : '待确认'}</span></Row>
      {ezone && <Row label="Ezone 评审发布"><span className="chip">尚未接入</span></Row>}
      {integrationOwner ? <WpsConnection projectId={project.id} onManage={() => setDialog('integrations')} /> :
        <Row label="WPS 提醒"><span className="chip">{oidcMode ? '由项目负责人管理' : '本地未开放'}</span></Row>}
      {connection?.github && <Row label="自动接收 GitHub Issue 和 PR"><Toggle label="自动接收 GitHub Issue 和 PR" checked={connection.github.enabled}
        disabled={!canManage || source.action.busy} onClick={source.toggle} /></Row>}
      {canManage && oidcMode && connection?.github && <MentionSettings key={project.id} project={project.id} />}</>}
    {tab === 'run' && <>
      {canManage && <section className="card project-start" aria-label="首次派活">
        <h2>派活前准备</h2>
        <div className="task-i"><span className="grow">允许检出到云端沙箱</span>
          {project.cloudAllowed ? <span className="chip ok">已确认</span> :
            <button className="btn sm" disabled={action.busy} onClick={() => setDialog('cloud')}>确认检出</button>}</div>
        <div className="task-i"><span className="grow">必需的测试命令</span>
          {hasTests ? <span className="chip ok">已配置</span> :
            <button className="btn sm" onClick={() => setDialog('commands')}>配置测试</button>}</div>
        <div className="task-i"><span className="grow">在线研发员工</span>
          {overview.employeesFailed ? <span className="chip">待确认</span> : coder ? <span className="chip ok">{coder.name}</span> :
            <span className="chip">待安排</span>}</div>
        <ProjectEmployees shell overview={overview} project={project} refresh={refresh} onHire={onHire} />
        {project.cloudAllowed && hasTests && coder && <p>在新对话中选择「{project.name}」，输入 /do 和开发需求，核对任务卡后再开始。</p>}
      </section>}
      <div className="grp-t">验证命令</div>{project.commands?.map(c => <div className="task-i" key={c.id}><span className="mono grow">{c.command}</span>
      <span className="chip">{(c.kind === 'test' ? '测试' : '准备') + (c.required ? ' · 必需' : '')}</span></div>)}
      {canManage && <div className="acts"><button className="btn sm" onClick={() => setDialog('commands')}>管理验证命令</button></div>}
      {project.taskCard && project.parallel && <ProjectRules key={project.version} project={project} canManage={canManage} onSave={saved} />}
      <div className="grp-t">监控与日志系统</div>{systems?.map(s => <div className="task-i" key={s.id}><span className="grow">{s.name}</span><span className="chip">{s.environment}</span>
        {canManage && !oidcMode && <><button className="btn sm" onClick={() => setEditing(s)}>编辑</button>
          <button className="btn sm" disabled={action.busy} onClick={() => void action.run(async () => { await api.deleteSystem(project.id,s.id); saved(); })}>移除</button></>}</div>)}
      {systems?.length === 0 && <div className="empty" style={{padding:'14px 0'}}>还没有登记 · 分析任务将只基于代码，报告会注明未读取的系统</div>}
      {canManage && !oidcMode && <div className="acts"><button className="btn sm" onClick={() => setEditing('new')}>登记系统</button></div>}</>}
    {tab === 'knowledge' && <><div className="grp-t">项目约定</div><div className="mem-list">{(project.conventionsText || project.conventionsRef || '尚未登记').split('\n').filter(Boolean).map((v,i) => <div key={i} className="mi">{v}</div>)}</div>
      {canManage && <button className="btn sm" onClick={() => { setConventions(project.conventionsText ?? ''); setDialog('conventions'); }}>编辑约定</button>}
      <div className="grp-t">接入的知识</div><div className="ctx-chips"><span className="cchip">{project.name} 代码库</span>
        {project.knowledge && <span className="cchip">{project.knowledge.knowledgeBaseId + (project.knowledge.enabled ? '' : ' · 已停用')}</span>}
        {canManage && !oidcMode && <button className="cchip" onClick={() => setDialog('knowledge')}>{project.knowledge ? '管理接入' : '＋ 接入'}</button>}</div>
      {identity?.features?.growth && <Row label="交付后自动复盘"><Toggle label="交付后自动复盘" checked={Boolean(project.retrospective?.enabled)} disabled={!canManage || action.busy}
        onClick={() => void action.run(async () => { await api.saveProjectRetrospective(project.id,{ expectedVersion: project.version, enabled: !project.retrospective?.enabled }); saved(); })} /></Row>}</>}
    {tab === 'duties' && <>{duties?.map(d => { const owner = scoped.employees.find(e => e.id === d.employeeId);
      return <div className="task-i" key={d.id}><span className="grow">{d.name}</span>{owner && <EmpAv employee={owner} />}
        <span className={'chip' + (d.state === 'enabled' ? ' ok' : '')}>{d.state === 'enabled' ? '启用' : '暂停'}</span>{canManage && !oidcMode && <button className="btn sm" disabled={action.busy}
          onClick={() => void action.run(async () => { await changeDutyState(d); saved(); })}>{d.state === 'enabled' ? '暂停' : '启用'}</button>}</div>; })}
      {duties?.length === 0 && <div className="empty">还没有值守</div>}
      {canManage && !oidcMode && <button className="btn sm" onClick={() => setDialog('duty')}>新建值守</button>}</>}
    {!canManage && <div className="tip">只有项目负责人可以修改。</div>}
    {dialog === 'cloud' && canManage && <Confirm title="确认代码检出到云端沙箱" busy={action.busy} onClose={() => setDialog(null)} onConfirm={() => cloud(true)}>员工将在沙箱中读取项目代码，并把读取的代码发送给已配置的模型服务。</Confirm>}
    {dialog === 'commands' && canManage && <VerificationSettings project={project} onClose={() => setDialog(null)} onSaved={saved} />}
    {editing && canManage && !oidcMode && <SystemDialog open initial={editing === 'new' ? null : editing} projectId={project.id} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); saved(); }} notify={notify} />}
    {dialog === 'duty' && canManage && !oidcMode && <DutyDialog open initial={null} overview={scoped} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); saved(); }} notify={notify} />}
    {dialog === 'conventions' && canManage && <Confirm title="编辑项目约定" busy={action.busy} onClose={() => setDialog(null)}
      onConfirm={() => void action.run(async () => { await api.updateProject(project.id,{ expectedVersion: project.version, conventionsText: conventions }); setDialog(null); saved(); })}>
      <textarea aria-label="项目约定" maxLength={8000} value={conventions} onChange={e => setConventions(e.target.value)} /></Confirm>}
    {dialog === 'knowledge' && canManage && !oidcMode && <KnowledgeBindingEditor project={project} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); saved(); }} />}
    {dialog === 'integrations' && integrationOwner && <Dialog open title="项目连接" size="md" onClose={() => { setDialog(null); saved(); }}>
      <ProjectIntegrationsPanel project={project} notify={notify} /></Dialog>}
    {(action.error || source.action.error || error) && <p role="alert">{action.error || source.action.error || error}</p>}
  </>;
}

function KnowledgeBindingEditor({ project, onClose, onSaved }: { project: Project; onClose: () => void; onSaved: () => void }) {
  const [identifier, setIdentifier] = useState(project.knowledge?.knowledgeBaseId ?? '');
  const [acknowledged, setAcknowledged] = useState(false);
  const action = useAction('保存知识库绑定失败');
  const save = (enabled: boolean) => void action.run(async () => {
    await api.updateProjectKnowledge(project.id, { expectedVersion: project.version,
      knowledgeBaseId: enabled ? identifier.trim() : project.knowledge!.knowledgeBaseId, enabled, ...(enabled && acknowledged ? { acknowledgeExternalContent: true } : {}) });
    onSaved();
  });
  return <Dialog open title="项目知识库" onClose={onClose}><label className="fl">知识库 ID<input value={identifier} maxLength={200} onChange={e => { setIdentifier(e.target.value); setAcknowledged(false); }} /></label>
    <label><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} /> 我确认允许将项目检索内容发送给已配置的知识服务。</label>
    <div className="acts"><button className="btn ink" disabled={action.busy || !identifier.trim() || !acknowledged} onClick={() => save(true)}>启用接入</button>
      {project.knowledge?.enabled && <button className="btn" disabled={action.busy} onClick={() => save(false)}>停用接入</button>}</div>
    {action.error && <p role="alert">{action.error}</p>}</Dialog>;
}

function WpsConnection({ projectId, onManage }: { projectId: string; onManage: () => void }) {
  const { view } = useIntegrationRead<P1WpsBindingView>('/api/projects/' + encodeURIComponent(projectId) + '/integrations/wps');
  const state = view.status === 'ready' ? view.data.state : undefined;
  const label = state === 'ready' ? '已连接' : state === 'unconfigured' ? '未配置' : state === 'disabled' ? '已停用' : '待确认';
  return <Row label="WPS 提醒"><span className={'chip' + (state === 'ready' ? ' ok' : '')}>{label}</span>
    {view.status !== 'hidden' && <button className="btn sm" onClick={onManage}>{state === 'unconfigured' ? '连接' : '管理'}</button>}</Row>;
}

function ProjectRules({ project, canManage, onSave }: { project: Project; canManage: boolean; onSave: () => void }) {
  const [signals, setSignals] = useState(project.taskCard!.designSignals.join('、'));
  const [lanes, setLanes] = useState(project.parallel!);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function save() {
    setBusy(true);
    const designSignals = [...new Set(signals.split(/[,，、]/u).map(s => s.trim()).filter(Boolean))];
    try {
      if (!designSignals.length || lanes.minLanes > lanes.maxLanes) throw Error('请填入信号词，并检查分路范围。');
      await api.updateProject(project.id, { expectedVersion: project.version, taskCard: { designSignals }, parallel: lanes });
      onSave();
    } catch (error) { setNotice(error instanceof Error ? error.message : '保存失败，请重试'); }
    finally { setBusy(false); }
  }
  return <><div className="grp-t">任务安排</div>
    <label className="fl">建议先出方案的信号词<input value={signals} disabled={!canManage || busy} onChange={e => setSignals(e.target.value)} /></label>
    <Row label="并行开发"><Toggle label="并行开发" checked={lanes.enabled} disabled={!canManage || busy}
      onClick={() => setLanes({ ...lanes, enabled: !lanes.enabled })} /></Row>
    {lanes.enabled && <Row label="并行路数">{(['minLanes', 'maxLanes'] as const).map((key, i) =>
      <label key={key}>{i ? ' 至 ' : ''}<select disabled={!canManage || busy} value={lanes[key]} aria-label={i ? '最多路数' : '最少路数'}
        onChange={e => setLanes({ ...lanes, [key]: Number(e.target.value) })}><option value={2}>2</option><option value={3}>3</option></select></label>)}</Row>}
    {canManage && <button type="button" className="btn sm" disabled={busy} onClick={() => void save()}>保存任务安排</button>}
    {notice && <div role="alert" className="tiny">{notice}</div>}</>;
}

type Mentions = { enabled: boolean; version: number; bot: string; identities: Array<{ userId: string; name: string; login: string | null }> };
function MentionSettings({ project }: { project: string }) {
  const path = '/api/projects/' + encodeURIComponent(project) + '/github-mentions';
  const [value, set] = useState<Mentions>();
  const [error, fail] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void rd<Mentions>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && Array.isArray(result?.identities)) set(result);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [path]);
  if (!value) return null;
  const save = (request: Promise<Mentions>) => {
    fail('');
    void request.then(set).catch((e: unknown) => fail(e instanceof Error ? e.message : '保存失败'));
  };
  return <>
    <Row label={'允许 GitHub PR 评论 @' + value.bot + ' 派活'}><Toggle label="允许 PR 评论派活" checked={value.enabled}
      onClick={() => save(post<Mentions>(path,{ enabled: !value.enabled, expectedVersion: value.version, bot: value.bot }))} /></Row>
    <div className="tip">只接受当前项目成员的评论。绑定时 GitHub 公开邮箱须与已验证的登录邮箱一致。</div>
    {value.identities.map(user => <form key={user.userId + user.login} className="task-i" onSubmit={event => {
      event.preventDefault();
      const login = String(new FormData(event.currentTarget).get('login') ?? '').trim();
      save(rd<Mentions>(path + '/members/' + encodeURIComponent(user.userId), { method: 'PUT', body: { login: login || null } }));
    }}><label className="grow">{user.name} <input name="login" aria-label={user.name + ' 的 GitHub 登录名'} defaultValue={user.login ?? ''} placeholder="GitHub 登录名" /></label>
      <button className="btn sm" type="submit">保存绑定</button></form>)}
    {error && <div role="alert">{error}</div>}
  </>;
}
