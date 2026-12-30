import { ProductMap } from '../web-check/ProductMap';
import { ProjectMap } from '../desktop/ProjectMap';
import { ProjectEmployees } from '../employee/ProjectAssignments';
import { browserRequestId } from '../../browser-request-id';
import { DEFAULT_PROJECT_COMMAND_TIMEOUT_MS, MAX_PROJECT_COMMAND_TIMEOUT_MS, type ProjectCommand } from '@starmeta-ai/contracts/rd/browser';
import { useEffect, useState } from 'react';
import { oidcMode, rdIdentity, type RdIdentity } from '../../rd-transport';
import { ReadinessChecklist } from '../desk/ReadinessChecklist';
import { api } from '../api';
import type { ProjectTab } from '../router';
import { ProjectIntegrationsPanel } from '../settings/ProjectIntegrationsPanel';
import { RepositorySource } from './RepositorySource';
import { ProjectKnowledge } from './ProjectKnowledge';
import { ProjectMembersPanel } from '../settings/ProjectMembersPanel';
import { LoginSessionButton } from '../LoginSessionDialog';
import { changeRequestTerm, copy, systemKindLabel, v3Link, withTerm } from '../copy';
import type { DeployTargetView, Overview, ProjectSystemView } from '../types';
import { ActionButton, Button, Chip, Dialog, ListShell, Section, Switch, Tabs } from '../ui';


export function VerificationSettings({ project, onClose, onSaved }: {
  project: { id: string; version: number; commands?: ProjectCommand[]; egress?: string[] };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [commands, setCommands] = useState(project.commands ?? []);
  const [egress, setEgress] = useState((project.egress ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (id: string, fields: Partial<ProjectCommand>) => {
    setCommands((current) => current.map((command) => command.id === id ? { ...command, ...fields } : command));
  };
  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const valid = commands.every((command) => Number.isInteger(command.timeoutMs)
        && command.timeoutMs > 0 && command.timeoutMs <= MAX_PROJECT_COMMAND_TIMEOUT_MS && command.command.trim());
      if (!valid) { setError('请填写命令和有效超时。'); return; }
      await api.updateProject(project.id, { expectedVersion: project.version, commands,
        egress: egress.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) });
      onSaved();
      onClose();
    } catch (err) { setError(err instanceof Error ? err.message : '保存验证配置失败'); }
    finally { setBusy(false); }
  };
  return (
    <Dialog open title="编辑验证配置" size="lg" onClose={onClose} testId="verification-settings">
      <form className="v3-form" onSubmit={(event) => void save(event)}>
        <fieldset disabled={busy} className="v3-form">
          {commands.map((command, index) => (
            <fieldset key={command.id} className="v3-form v3-fieldset">
              <legend>命令 {index + 1}</legend>
              <label>类型<select value={command.kind} onChange={(e) => change(command.id, { kind: e.target.value as ProjectCommand['kind'] })}>
                <option value="prepare">准备</option><option value="test">测试</option>
              </select></label>
              <label>命令<input required maxLength={4000} value={command.command} onChange={(e) => change(command.id, { command: e.target.value })} /></label>
              <label>工作目录<input required value={command.cwd} onChange={(e) => change(command.id, { cwd: e.target.value })} /></label>
              <label>超时（秒）<input type="number" required min={0.001} max={MAX_PROJECT_COMMAND_TIMEOUT_MS / 1000} step={0.001}
                value={Number.isNaN(command.timeoutMs) ? '' : command.timeoutMs / 1000} onChange={(e) => change(command.id, { timeoutMs: Math.round(e.target.valueAsNumber * 1000) })} /></label>
              <label>结果格式<select value={command.resultFormat} onChange={(e) => change(command.id, { resultFormat: e.target.value as ProjectCommand['resultFormat'] })}>
                <option value="exit_code">退出码</option><option value="starmate">结构化结果行</option>
                <option value="junit" disabled>JUnit</option><option value="vitest_json" disabled>Vitest JSON</option>
              </select></label>
              <div className="v3-hstack">
                <label className="v3-check v3-grow"><input type="checkbox" checked={command.required} onChange={(e) => change(command.id, { required: e.target.checked })} />必须通过</label>
                <button type="button" className="v3-btn v3-btn-ghost v3-btn-danger" onClick={() => setCommands((current) => current.filter((item) => item.id !== command.id))}>移除命令</button>
              </div>
            </fieldset>
          ))}
          <div><button type="button" className="v3-btn v3-btn-default" disabled={commands.length >= 20} onClick={() => setCommands((current) => [...current, {
            id: 'verify-' + browserRequestId(), command: '', kind: 'test', cwd: '.', required: true,
            timeoutMs: DEFAULT_PROJECT_COMMAND_TIMEOUT_MS, resultFormat: 'exit_code',
          }])}>添加验证命令</button></div>
          <label>沙箱出网白名单<textarea rows={4} value={egress} onChange={(e) => setEgress(e.target.value)}
            placeholder="每行一个 IPv4 地址或网段，可以指定端口" /></label>
        </fieldset>
        {error && <p className="v3-error" role="alert">{error}</p>}
        <div className="v3-dialog-actions">
          <Button disabled={busy} onClick={onClose}>取消</Button>
          <button type="submit" className="v3-btn v3-btn-primary" disabled={busy}>{busy ? '保存中…' : '保存验证配置'}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function changeCloudAccess(project: { id: string; version: number }, allowed: boolean) {
  return api.updateProjectCloud(project.id, { expectedVersion: project.version, allowed, ...(allowed ? { acknowledgeUpload: true as const } : {}) });
}

export function ProjectPage({ id, tab, overview, onChanged, notify, onDraft, onHire }: {
  onHire?: (() => void) | undefined;
  id: string; tab: ProjectTab; overview: Overview | null; onChanged: () => void; notify: (message: string) => void;
  onDraft: (text: string) => void;
}) {
  const project = overview?.projects?.find((item) => item.id === id) ?? null;
  const readOnly = Boolean(overview?.preview);
  const visibleProjectId = project?.id;
  const canManage = !readOnly && (overview?.manageableProjectIds?.includes(id) ?? !oidcMode);
  const [identity, setIdentity] = useState<RdIdentity>();
  useEffect(() => {
    let active = true;
    void rdIdentity().then((value) => { if (active) setIdentity(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const [systems, setSystems] = useState<ProjectSystemView[] | null>(null);
  const [systemsRefreshing, setSystemsRefreshing] = useState(false);
  const [targets, setTargets] = useState<DeployTargetView[] | null>(null);
  const [targetsOff, setTargetsOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingSystem, setEditingSystem] = useState<ProjectSystemView | 'new' | null>(null);
  const [targetsDialog, setTargetsDialog] = useState(false);
  const [cloudDialog, setCloudDialog] = useState(false);
  const [verificationOpen, setVerificationOpen] = useState(false);
  const [conventions, setConventions] = useState('');
  const [conventionsDirty, setConventionsDirty] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => { setRevision((value) => value + 1); onChanged(); };

  useEffect(() => {
    setConventions(project?.conventionsText ?? '');
    setConventionsDirty(false);
  }, [project?.id, project?.version, project?.conventionsText]);

  useEffect(() => {
    let cancelled = false;
    if (tab !== 'run' || !visibleProjectId || readOnly) { setSystems(null); setTargets(null); return; }
    setSystemsRefreshing(true);
    setError(null);
    api.systems(visibleProjectId).then((value) => { if (!cancelled) { setSystems(value.systems); setError(null); } })
      .catch((readError) => { if (!cancelled) { setSystems(null); setError(readError instanceof Error ? readError.message : '请求失败'); } })
      .finally(() => { if (!cancelled) setSystemsRefreshing(false); });
    // 发布环境清单（S4）：读取失败即入口未接通，整节不渲染，不显示旧数据。
    api.deployTargets(visibleProjectId).then((value) => { if (!cancelled) { setTargets(value.targets); setTargetsOff(false); } })
      .catch(() => { if (!cancelled) { setTargets(null); setTargetsOff(true); } });
    return () => { cancelled = true; };
  }, [visibleProjectId, readOnly, revision, tab]);

  const setCloud = async (allowed: boolean) => {
    if (!project) return;
    await changeCloudAccess(project, allowed);
    notify(allowed ? '已确认：代码会检出到云端沙箱' : '已撤销确认：不能再创建会检出代码的工作项');
    setCloudDialog(false);
    refresh();
  };

  const setRetrospective = async (enabled: boolean) => {
    if (!project) return;
    await api.saveProjectRetrospective(project.id, { expectedVersion: project.version, enabled });
    notify(enabled ? '已开启任务复盘' : '已关闭任务复盘');
    refresh();
  };

  const saveConventions = async () => {
    if (!project) return;
    await api.updateProject(project.id, { expectedVersion: project.version, conventionsText: conventions });
    notify('项目约定已保存，对新工作项生效');
    setConventionsDirty(false);
    refresh();
  };

  const removeSystem = async (system: ProjectSystemView) => {
    await api.deleteSystem(id, system.id);
    notify(`已移除 ${system.name}`);
    refresh();
  };

  if (!overview) return <div className="v3-page"><ListShell state="loading">{null}</ListShell></div>;
  if (!project) return <div className="v3-page"><div className="v3-empty">项目不存在或当前账号不可见。</div></div>;

  const tabs: Array<{ id: ProjectTab; label: string }> = [
    { id: 'overview', label: '概览' },
    ...(identity?.features?.projectMembers ? [{ id: 'members' as const, label: '成员' }] : []),
    ...(identity?.features?.projectIntegrations ? [{ id: 'integrations' as const, label: '连接' }] : []),
    ...(!readOnly ? [{ id: 'run' as const, label: '运行' }] : []), { id: 'conventions', label: '约定与知识' },
  ];
  const visibleTab = tabs.some((item) => item.id === tab) ? tab : 'overview';
  const activeItems = overview?.active?.filter((item) => item.projectId === id);
  return (
    <div className="v3-page">
      <header className="v3-page-head"><h1>{project.name}</h1><span className="v3-muted">项目</span></header>
      <Tabs tabs={tabs} value={visibleTab} onChange={(next) => { location.hash = v3Link(`/p/${encodeURIComponent(id)}/${next}`); }} testIdPrefix="project-tab" />
      <div className="v3-stack">
        {overview.webCheckProjectIds?.includes(project.id) && canManage && visibleTab === 'run' &&
          <ProductMap key={project.id} project={project}/>}
        {project.desktopPilot && canManage && (visibleTab === 'overview' || visibleTab === 'run') &&
          <ProjectMap key={project.id} projectId={project.id} onChanged={onChanged} />}
        {visibleTab === 'overview' && <>
          <ReadinessChecklist project={project} employees={overview?.employees ?? []} title="项目就绪度" testId="project-readiness" />
          <Section title="进行中的工作项">
            <ListShell state={!activeItems ? 'failed' : activeItems.length ? 'ready' : 'empty'} error="无法读取工作项" onRetry={refresh} empty="本项目没有进行中的工作项。">
              <ul className="v3-rows">{activeItems?.map((item) => <li key={item.id} className="v3-row">
                <a href={v3Link(`/w/${encodeURIComponent(item.publicNumber)}`)}>{item.publicNumber} · {item.title}</a>
              </li>)}</ul>
            </ListShell>
          </Section>

        </>}
        {overview && (visibleTab === 'overview' || visibleTab === 'run') && <Section title="可用员工">
          <ProjectEmployees project={project} overview={overview} refresh={refresh} onHire={onHire} />
        </Section>}
        {visibleTab === 'members' && identity?.features?.projectMembers && <ProjectMembersPanel project={project} currentUserId={identity.userId} notify={notify} />}
        {visibleTab === 'integrations' && identity?.features?.projectIntegrations && <ProjectIntegrationsPanel project={project} notify={notify} />}
        {visibleTab === 'run' && <>
          <Section title="仓库">
            <dl className="v3-dl">
              <div className="v3-dl-row"><dt>仓库</dt><dd className="v3-mono v3-ellipsis">{project.displayHttpUrl}</dd></div>
              <div className="v3-dl-row"><dt>基线分支</dt><dd className="v3-mono">{project.baseBranch}</dd></div>
              <div className="v3-dl-row"><dt>任务分支</dt><dd className="v3-mono">starmate/&lt;工作项编号&gt;</dd></div>
              <div className="v3-dl-row"><dt>验证命令</dt><dd>{project.commands?.map((command) => command.command).join('；') || '—'}</dd></div>
              <div className="v3-dl-row"><dt>云端检出确认</dt><dd>{project.cloudAllowed
                ? <><Chip tone="ok">已确认</Chip> {canManage && <ActionButton kind="ghost" action={() => setCloud(false)} fallback="保存失败">撤销确认</ActionButton>}</>
                : <><Chip tone="warn">未确认：不能创建会检出代码的工作项</Chip> {canManage && <Button kind="primary" onClick={() => setCloudDialog(true)} testId="cloud-confirm-open">确认</Button>}</>}</dd></div>
            </dl>
            {canManage && <Button onClick={() => setVerificationOpen(true)}>编辑验证配置</Button>}
            {verificationOpen && <VerificationSettings key={project.id + ':' + project.version} project={project} onClose={() => setVerificationOpen(false)} onSaved={refresh} />}
          </Section>
          <RepositorySource projectId={id} canManage={canManage}
            {...(!oidcMode || overview?.dispatchableProjectIds?.includes(id) ? { onDraft } : {})} />
          <Section title="监控、日志、流水线地址登记" actions={!oidcMode ? <Button onClick={() => setEditingSystem('new')}>登记地址</Button> : undefined}>
            <ListShell state={systems === null ? (error ? 'failed' : 'loading') : systems.length ? 'ready' : 'empty'} error={error ?? undefined} onRetry={refresh} empty={copy.empty.systems} testId="project-systems">
              <div className="v3-card-grid">
                {(systems ?? []).map((system) => (
                  <div key={system.id} className="v3-card" data-testid={`system-card-${system.id}`}>
                    <div className="v3-hstack"><Chip tone="muted">{systemKindLabel[system.kind]}</Chip><span className="v3-grow v3-ellipsis">{system.name}</span><Chip tone="muted">{system.environment}</Chip></div>
                    <div className="v3-mono v3-ellipsis v3-tiny">{system.url}</div>
                    <div className="v3-hstack"><span className="v3-tiny">账号：{system.accountLabel || '—'}</span><span className="v3-grow" /><span className="v3-tiny">{system.readOnlyConfirmed ? '只读账号已确认' : '未确认只读'}</span></div>
                    <div className="v3-hstack">
                      <span className="v3-tiny v3-grow v3-ellipsis">怎么看：{system.howTo || '—'}</span>
                      {!oidcMode && <>
                        <Button kind="ghost" disabled={systemsRefreshing} onClick={() => setEditingSystem(system)}>编辑</Button>
                        <ActionButton kind="ghost" disabled={systemsRefreshing} action={() => removeSystem(system)} fallback="删除失败">删除</ActionButton>
                        <LoginSessionButton key={`${id}:${system.id}`} kind="ghost" projectId={id} systemId={system.id} notify={notify} />
                      </>}
                    </div>
                  </div>
                ))}
              </div>
            </ListShell>
          </Section>
          {/* 入口即能力：发布环境清单（S4）读取失败即整节不渲染，不显示“当期未接通”以外的假入口。 */}
          {!targetsOff && (
            <Section title="发布环境清单" actions={!oidcMode ? <Button testId="edit-deploy-targets-open" onClick={() => setTargetsDialog(true)}>编辑发布环境</Button> : undefined}>
              <ListShell state={targets === null ? 'loading' : targets.length ? 'ready' : 'empty'} empty="还没有非生产发布环境"
                testId="project-deploy-targets">
                <ul className="v3-rows" data-testid="project-deploy-targets">
                  {(targets ?? []).map((target) => (
                    <li key={target.id} className="v3-row" data-testid={`deploy-target-${target.id}`}>
                      <Chip tone={target.class === 'nonprod' ? 'ok' : 'err'}>{target.class === 'nonprod' ? '非生产' : '生产'}</Chip>
                      <span className="v3-grow v3-ellipsis">{target.name}</span>
                      <span className="v3-mono v3-tiny">{target.ref}</span>
                      <span className="v3-tiny">{target.autoApprove ? '免确认' : '需确认'}</span>
                      <span className="v3-tiny">回看 {target.watchSystemIds.length} 个系统 · {target.watchMinutes} 分钟</span>
                    </li>
                  ))}
                </ul>
              </ListShell>
            </Section>
          )}
        </>}
        {visibleTab === 'conventions' && (
          <>
            <Section title="项目约定" actions={canManage && conventionsDirty ? <ActionButton kind="primary" action={saveConventions} fallback="保存项目约定失败" testId="save-conventions">保存约定</ActionButton> : undefined}>
              <div className="v3-form">
                <p className="v3-tiny">仓库约定文件：<span className="v3-mono">{project.conventionsRef ?? 'README.md'}</span>；下方手写约定会在工作项启动时作为项目数据注入。</p>
                <textarea rows={3} maxLength={8000} readOnly={!canManage} value={conventions} placeholder="填写项目编码规范、目录边界、验证要求等"
                  onChange={(e) => { setConventions(e.target.value); setConventionsDirty(true); }} />
              </div>
            </Section>
            <Section title="接入的知识">
              <ProjectKnowledge key={project.id} project={project} canManage={canManage} onSaved={refresh} />
            </Section>
            {identity?.features?.growth && (
              <Section title={copy.project_retrospective}>
                <div className="v3-form">
                  {canManage
                    ? <Switch checked={Boolean(project.retrospective?.enabled)} onChange={(checked) => { void setRetrospective(checked); }} label={copy.project_retrospective_label} />
                    : <p className="v3-tiny">{copy.project_retrospective_readonly}</p>}
                  <p className="v3-tiny">{copy.project_retrospective_hint}</p>
                </div>
              </Section>
            )}
          </>
        )}
      </div>
      <Dialog open={cloudDialog} title="确认代码检出到云端沙箱" onClose={() => setCloudDialog(false)} testId="cloud-confirm">
        <p>确认后，这个项目的代码会检出到云端沙箱，员工在沙箱里读写代码、运行命令；员工读到的代码会发给已配置的模型服务。</p>
        <p className="v3-tiny">{withTerm(`沙箱里没有模型凭证和各系统的连接凭证；推送和创建 ${changeRequestTerm(project.codeHostKind)} 由平台在验证通过后完成。确认会写入审计，之后可以撤销。`)}</p>
        <div className="v3-dialog-actions"><Button onClick={() => setCloudDialog(false)}>取消</Button><ActionButton kind="primary" action={() => setCloud(true)} fallback="保存失败" testId="cloud-confirm-submit">确认</ActionButton></div>
      </Dialog>
      <SystemDialog open={editingSystem !== null} initial={editingSystem === 'new' ? null : editingSystem} projectId={id} onClose={() => setEditingSystem(null)} onSaved={() => { setEditingSystem(null); refresh(); }} notify={notify} />
      <DeployTargetsDialog open={targetsDialog} projectVersion={project.version} projectId={id} initial={targets ?? []} systems={systems ?? []} onClose={() => setTargetsDialog(false)} onSaved={() => { setTargetsDialog(false); refresh(); }} notify={notify} />
    </div>
  );
}

export function SystemDialog({ open, initial, projectId, onClose, onSaved, notify }: {
  open: boolean; initial: ProjectSystemView | null; projectId: string; onClose: () => void; onSaved: () => void; notify: (message: string) => void;
}) {
  const [kind, setKind] = useState<'monitor' | 'log' | 'pipeline'>('monitor');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [accountLabel, setAccountLabel] = useState('');
  const [howTo, setHowTo] = useState('');
  const [environment, setEnvironment] = useState('');
  const [readOnlyConfirmed, setReadOnlyConfirmed] = useState(false);
  useEffect(() => {
    if (!open) return;
    if (initial) {
      setKind(initial.kind); setName(initial.name); setUrl(initial.url);
      setAccountLabel(initial.accountLabel); setHowTo(initial.howTo);
      setEnvironment(initial.environment); setReadOnlyConfirmed(initial.readOnlyConfirmed);
    } else {
      setKind('monitor'); setName(''); setUrl(''); setAccountLabel(''); setHowTo(''); setEnvironment(''); setReadOnlyConfirmed(false);
    }
  }, [open, initial]);
  const submit = async () => {
    if (initial) {
      await api.updateSystem(projectId, initial.id, {
        expectedVersion: initial.version ?? 1, kind, name: name.trim(), url: url.trim(),
        environment: environment.trim(), accountLabel, howTo, readOnlyConfirmed: kind === 'pipeline' ? true : readOnlyConfirmed,
      });
      notify('已更新系统地址');
    } else {
      await api.createSystem(projectId, { kind, name: name.trim(), url: url.trim(), environment: environment.trim(), accountLabel, howTo, readOnlyConfirmed: kind === 'pipeline' ? true : readOnlyConfirmed });
      notify('已登记地址');
    }
    onSaved();
  };
  return (
    <Dialog open={open} title={initial ? '编辑系统地址' : '登记系统地址'} onClose={onClose} testId="system-dialog">
      <div className="v3-form">
        <label>类别<select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}><option value="monitor">监控</option><option value="log">日志</option><option value="pipeline">流水线</option></select></label>
        <label>名称<input value={name} maxLength={60} onChange={(event) => setName(event.target.value)} /></label>
        <label>URL（必须 https）<input value={url} placeholder="https://" onChange={(event) => setUrl(event.target.value)} /></label>
        <label>对应环境<input value={environment} maxLength={40} placeholder="例如 prod、staging" onChange={(event) => setEnvironment(event.target.value)} /></label>
        <label>账号标识<input value={accountLabel} maxLength={80} onChange={(event) => setAccountLabel(event.target.value)} /></label>
        <label>怎么看<textarea value={howTo} rows={2} maxLength={1000} onChange={(event) => setHowTo(event.target.value)} /></label>
        {kind !== 'pipeline' && <label className="v3-check"><input type="checkbox" checked={readOnlyConfirmed} onChange={(event) => setReadOnlyConfirmed(event.target.checked)} />我确认这是只读账号</label>}
        <p className="v3-tiny">监控和日志必须使用只读账号；未勾选不能保存。没有登记的系统，员工不会也不能去访问。</p>
        <div className="v3-dialog-actions"><Button onClick={onClose}>取消</Button><ActionButton kind="primary" action={submit} fallback="保存失败" disabled={!name.trim() || !url.trim() || !environment.trim() || (kind !== 'pipeline' && !readOnlyConfirmed)}>保存</ActionButton></div>
      </div>
    </Dialog>
  );
}

function DeployTargetsDialog({ open, projectId, projectVersion, initial, systems, onClose, onSaved, notify }: {
  open: boolean; projectId: string; projectVersion: number; initial: DeployTargetView[]; systems: ProjectSystemView[];
  onClose: () => void; onSaved: () => void; notify: (message: string) => void;
}) {
  const [items, setItems] = useState<DeployTargetView[]>([]);
  useEffect(() => {
    if (open) setItems(initial.filter((t) => t.class === 'nonprod').map((t) => ({ ...t })));
  }, [open, initial]);
  const addRow = () => setItems([...items, { id: `env-${items.length + 1}`, name: `staging-${items.length + 1}`, class: 'nonprod', ref: 'main', watchSystemIds: systems.filter((s) => s.kind !== 'pipeline').slice(0, 1).map((s) => s.id), watchMinutes: 5, autoApprove: false }]);
  const save = async () => {
    await api.replaceDeployTargets(projectId, {
      expectedVersion: projectVersion,
      targets: items.map((t) => ({
        id: t.id.trim(),
        name: t.name.trim(),
        class: 'nonprod' as const,
        trigger: { ref: t.ref.trim() || 'main', variables: {} },
        watch: { systemIds: t.watchSystemIds, minutes: Math.max(0, Math.min(120, Number(t.watchMinutes) || 5)) },
        autoApprove: t.autoApprove,
      })),
    });
    notify('非生产发布环境清单已保存');
    onSaved();
  };
  return (
    <Dialog open={open} title="编辑非生产发布环境清单" size="lg" onClose={onClose} testId="deploy-targets-dialog">
      <div className="v3-form">
        <p className="v3-tiny">仅允许登记非生产环境（如 dev / test / staging）；生产环境由契约层硬性禁止发布。</p>
        {items.map((item, idx) => (
          <div key={idx} className="v3-card v3-stack">
            <div className="v3-hstack">
              <strong className="v3-grow">环境 {idx + 1}</strong>
              <Button kind="ghost" danger onClick={() => setItems(items.filter((_, i) => i !== idx))}>移除</Button>
            </div>
            <div className="v3-form-grid">
              <label>环境标识<input value={item.id} placeholder="例如 staging" onChange={(e) => setItems(items.map((x, i) => i === idx ? { ...x, id: e.target.value } : x))} /></label>
              <label>显示名称<input value={item.name} placeholder="例如 预发环境" onChange={(e) => setItems(items.map((x, i) => i === idx ? { ...x, name: e.target.value } : x))} /></label>
              <label>触发分支<input value={item.ref} placeholder="例如 main" onChange={(e) => setItems(items.map((x, i) => i === idx ? { ...x, ref: e.target.value } : x))} /></label>
              <label>回看时长（分钟）<input type="number" min={1} max={120} value={item.watchMinutes} onChange={(e) => setItems(items.map((x, i) => i === idx ? { ...x, watchMinutes: Number(e.target.value) } : x))} /></label>
            </div>
            <label className="v3-check"><input type="checkbox" checked={item.autoApprove} onChange={(e) => setItems(items.map((x, i) => i === idx ? { ...x, autoApprove: e.target.checked } : x))} />免确认自动触发</label>
          </div>
        ))}
        <div><Button onClick={addRow}>+ 添加非生产环境</Button></div>
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <ActionButton kind="primary" disabled={items.some((t) => !t.id.trim() || !t.name.trim())} action={save} fallback="保存发布环境失败" testId="deploy-targets-submit">保存</ActionButton>
        </div>
      </div>
    </Dialog>
  );
}
