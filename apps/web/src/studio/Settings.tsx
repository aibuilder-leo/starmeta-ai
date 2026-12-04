import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentCapability, ProjectCommand } from '@starmeta-ai/contracts/rd';
import { post, rd } from './api';
import type { Connections, Environment, Project } from './types';
import { errorText, lines, Readiness, useAction } from './ui';
import './Settings.css';

export function Settings({ connections, onChanged }: { connections: Connections; onChanged: () => void }) {
  const [audit, setAudit] = useState<Array<{ id: number; at: string; action: string; summary: string }>>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false), [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mounted = useRef(false), request = useRef<AbortController | null>(null);
  const action = useAction();
  const load = useCallback(async () => {
    if (!mounted.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    const current = () => mounted.current && request.current === controller && !controller.signal.aborted;
    try {
      const [a, e] = await Promise.all([
        rd<{ items: typeof audit }>('/api/audit?limit=100', { signal: controller.signal }),
        rd<{ environments: Environment[] }>('/api/environments', { signal: controller.signal }),
      ]);
      if (!current()) return;
      setAudit(a.items); setEnvironments(e.environments); setLoaded(true); setLoadError(null);
    } catch (err) {
      if (!current()) return;
      setAudit([]); setEnvironments([]); setLoaded(false); setLoadError(errorText(err));
    } finally {
      controller.abort();
      if (mounted.current && request.current === controller) { request.current = null; setLoading(false); }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); request.current = null; };
  }, [load, connections.killSwitch]);
  const modelName = connections.runtime === 'dsh' ? connections.modelProxy?.name ?? '尚未回读模型名称' : '模拟运行';
  const probe = ({ not_run: '尚未探测', configured: '已配置，待现场验证', fake: '模拟通道' } as Record<string, string>)[connections.gitlab.probe] ?? connections.gitlab.probe;
  return <div className="rd-settings">
    <section className="rd-card rd-settings-stop" data-active={connections.killSwitch} aria-labelledby="rd-stop-title">
      <div className="rd-settings-stop-row"><div className="rd-grow"><h2 id="rd-stop-title">紧急停用</h2><p className="rd-muted">{connections.killSwitch ? '全局紧急停用已开启。解除后，暂停的任务仍需单独继续。' : '需要中止执行时，可在这里停用全局任务。'}</p></div><button className="rd-btn-danger" type="button" disabled={action.pending} onClick={() => void action.run(async () => { await post('/api/settings/kill-switch', { enabled: !connections.killSwitch }); setMessage(connections.killSwitch ? '已解除紧急停用。暂停任务需单独继续。' : '已紧急停用。'); onChanged(); await load(); })}>{connections.killSwitch ? '解除紧急停用' : '紧急停用'}</button></div>
      {message && <p className="rd-muted" role="status">{message}</p>}{action.error && <p className="rd-error" role="alert">{action.error}</p>}
    </section>
    {loadError && <section className="rd-card rd-settings-error" role="alert"><div className="rd-grow"><h2>环境与审计暂不可用</h2><p className="rd-error">{loadError}</p><p className="rd-muted">重新读取成功后，可查看环境策略与操作记录。</p></div><button className="rd-btn-secondary" type="button" disabled={loading} onClick={() => void load()}>{loading ? '正在重新读取…' : '重新读取设置'}</button></section>}
    <div className="rd-settings-grid">
      <section className="rd-card rd-settings-connections" aria-labelledby="rd-connections-title"><h2 id="rd-connections-title">连接与运行状态</h2>
        <article className="rd-settings-connection"><div className="rd-row"><h3 className="rd-grow">模型</h3><span className="rd-tag">{connections.runtime === 'dsh' ? '本机运行' : '模拟运行'}</span></div>
          <p className="rd-settings-value">{modelName}</p><dl className="rd-settings-facts"><dt>模型通道</dt><dd>{connections.modelProxy?.configured ? '已配置通道' : '通道未配置'}</dd><dt>访问凭证</dt><dd>{connections.modelProxy?.apiKeyPresent ? '已配置' : '未配置'}</dd></dl>
        </article>
        <article className="rd-settings-connection"><div className="rd-row"><h3 className="rd-grow">代码交付</h3><span className="rd-tag">{connections.gitlab.mode === 'real' ? 'GitLab' : '模拟发布'}</span></div>
          <dl className="rd-settings-facts"><dt>交付通道</dt><dd>{connections.gitlab.mode === 'real' ? 'GitLab 适配器' : '模拟发布'}</dd><dt>访问凭证</dt><dd>{connections.gitlab.tokenPresent ? '已配置' : '未配置'}</dd><dt>探测状态</dt><dd>{probe}</dd></dl>
        </article>
        <p className="rd-settings-note">连接配置不等于现场验证通过。凭证由服务端管理，页面只显示配置状态。</p>
      </section>
      <section className="rd-card rd-settings-environments" aria-labelledby="rd-environments-title"><h2 id="rd-environments-title">运行环境</h2>
        {!loaded ? <p className="rd-muted" role={loadError ? undefined : 'status'}>{loadError ? '环境信息读取失败，暂不可查看或修改。' : '正在读取运行环境…'}</p> : environments.length ? environments.map((environment) => <article className="rd-settings-environment" key={`${environment.id}:${environment.version}`}>
          <div className="rd-row"><h3 className="rd-grow">{environment.name ?? environment.id}</h3><span className="rd-tag" data-kind={environment.status === 'ready' ? 'ok' : ['disabled', 'failed'].includes(environment.status) ? 'bad' : 'wait'}>{({ ready: '已就绪', blocked: '受阻', needs_setup: '需要配置', disabled: '已停用', failed: '失败' } as Record<string, string>)[environment.status] ?? environment.status}</span></div>
          <p className="rd-faint">{environment.version === undefined ? '环境版本待回读' : `环境配置 v${environment.version}`}</p><Readiness checks={environment.readiness} />
          <details className="rd-settings-technical"><summary>运行配置</summary><dl className="rd-settings-facts"><dt>运行 profile</dt><dd className="rd-mono">{environment.profileVersion ?? '待回读'}</dd><dt>模型路由</dt><dd className="rd-mono">{environment.modelRouteRef ?? '待回读'}</dd></dl></details>
          <EnvironmentEditor environment={environment} onSaved={load} />
        </article>) : <div className="rd-empty rd-settings-empty"><p>尚未接入运行环境</p><span>在本地服务中配置环境后，可在这里查看就绪状态。</span></div>}
        <p className="rd-settings-note">运行引擎与模型路由由服务端管理，页面不接收密钥。</p>
      </section>
    </div>
    <section className="rd-card rd-settings-audit" aria-labelledby="rd-audit-title"><h2 id="rd-audit-title">审计</h2>
      {!loaded ? <p className="rd-muted" role={loadError ? undefined : 'status'}>{loadError ? '审计记录读取失败。' : '正在读取操作记录…'}</p> : audit.length ? <ol className="rd-settings-audit-list">{audit.map((item) => <li key={item.id}><time className="rd-faint" dateTime={item.at}>{item.at}</time><span>{item.summary}</span></li>)}</ol> : <div className="rd-empty rd-settings-empty"><p>暂无记录</p><span>配置变更与管理操作会在这里留存。</span></div>}
    </section>
  </div>;
}

const CAPABILITIES: Array<{ id: AgentCapability; label: string }> = [
  { id: 'read_code', label: '读取代码' }, { id: 'submit_report', label: '提交评审报告' },
  { id: 'edit_code', label: '修改代码' }, { id: 'run_tests', label: '执行项目测试' },
  { id: 'publish_branch', label: '推送任务分支' }, { id: 'create_mr', label: '创建 MR' },
];

function EnvironmentEditor({ environment, onSaved }: { environment: Environment; onSaved: () => Promise<void> }) {
  const [capabilities, setCapabilities] = useState(environment.capabilities ?? []);
  const [policy, setPolicy] = useState(environment.dependencyPolicy ?? 'none');
  const [protectedPaths, setProtectedPaths] = useState(environment.protectedPaths?.join('\n') ?? '');
  const action = useAction();
  if (environment.version === undefined || !environment.capabilities || !environment.dependencyPolicy) return <p className="rd-muted">完整环境策略尚未回读，暂不可修改。</p>;
  return <details className="rd-project"><summary>修改环境策略 · v{environment.version}</summary><fieldset className="rd-form-group" disabled={action.pending}>
    <p className="rd-muted">保存为新版本供后续任务采用。能力勾选表示上限，实际执行还受岗位、任务类型、就绪检查和确认计划限制。</p>
    <fieldset className="rd-choice"><legend>环境能力上限</legend>{CAPABILITIES.map((capability) => <label className="rd-row" key={capability.id}><input type="checkbox" checked={capabilities.includes(capability.id)} onChange={(event) => setCapabilities(event.target.checked ? [...capabilities, capability.id] : capabilities.filter((value) => value !== capability.id))} />{capability.label}</label>)}</fieldset>
    <label className="rd-field">依赖准备策略<select value={policy} onChange={(event) => setPolicy(event.target.value as 'none' | 'approved_commands')}><option value="none">不执行依赖准备</option><option value="approved_commands">仅运行项目配置中的批准命令</option></select></label>
    <label className="rd-field">环境保护路径（每行一条）<textarea rows={3} value={protectedPaths} onChange={(event) => setProtectedPaths(event.target.value)} /></label>
    <button className="rd-btn" type="button" onClick={() => void action.run(async () => { await post(`/api/environments/${environment.id}/config`, { expectedVersion: environment.version, dependencyPolicy: policy, capabilities, protectedPaths: lines(protectedPaths) }); await onSaved(); })}>{action.pending ? '保存中…' : '保存环境新版本'}</button>
    {action.error && <p className="rd-error" role="alert">{action.error}</p>}
  </fieldset></details>;
}

export function ProjectEditor({ project, onSaved }: { project: Project; onSaved: () => Promise<void> }) {
  const [baseBranch, setBaseBranch] = useState(project.baseBranch);
  const [protectedPaths, setProtectedPaths] = useState(project.protectedPaths?.join('\n') ?? '');
  const [commands, setCommands] = useState<ProjectCommand[]>(project.commands ?? []);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const update = (index: number, change: Partial<ProjectCommand>) => setCommands((current) => current.map((command, position) => index === position ? { ...command, ...change } : command));
  return <details className="rd-project"><summary>{project.name} · 配置 v{project.version}</summary><fieldset className="rd-form-group" disabled={action.pending}>
    <label className="rd-field">基线分支<input value={baseBranch} onChange={(event) => setBaseBranch(event.target.value)} /></label>
    <label className="rd-field">保护路径（每行一条）<textarea rows={3} value={protectedPaths} onChange={(event) => setProtectedPaths(event.target.value)} /></label>
    <h3>依赖准备与测试命令</h3><p className="rd-muted">这些命令用于编码任务的受控验证。只读评审不会执行项目命令。</p>
    {commands.map((command, index) => <div className="rd-command" key={index}>
      <div className="rd-row"><label className="rd-field">检查标识<input value={command.id} onChange={(event) => update(index, { id: event.target.value })} /></label><label className="rd-field">用途<select value={command.kind} onChange={(event) => update(index, { kind: event.target.value as 'prepare' | 'test' })}><option value="prepare">依赖准备</option><option value="test">测试</option></select></label></div>
      <label className="rd-field">命令<input value={command.command} onChange={(event) => update(index, { command: event.target.value })} /></label>
      <div className="rd-row"><label className="rd-field">相对工作目录<input value={command.cwd} onChange={(event) => update(index, { cwd: event.target.value })} /></label><label className="rd-field">超时（毫秒）<input type="number" min={1} value={command.timeoutMs} onChange={(event) => update(index, { timeoutMs: Number(event.target.value) })} /></label><label className="rd-field">结果格式<select value={command.resultFormat} onChange={(event) => update(index, { resultFormat: event.target.value as ProjectCommand['resultFormat'] })}><option value="exit_code">仅退出码</option><option value="starmate">结构化结果</option><option value="junit">JUnit</option><option value="vitest_json">Vitest JSON</option></select></label></div>
      <div className="rd-row"><label><input type="checkbox" checked={command.required} onChange={(event) => update(index, { required: event.target.checked })} />必需检查</label><button className="rd-btn-danger" type="button" onClick={() => setCommands(commands.filter((_, position) => position !== index))}>移除此命令</button></div>
    </div>)}
    <div className="rd-row"><button className="rd-btn-secondary" type="button" onClick={() => setCommands([...commands, { id: `check-${commands.length + 1}`, kind: 'test', command: '', required: true, cwd: '.', timeoutMs: 30_000, resultFormat: 'exit_code' }])}>添加命令</button><button className="rd-btn" type="button" disabled={!baseBranch.trim() || commands.some((command) => !command.id.trim() || !command.command.trim() || command.timeoutMs <= 0)} onClick={() => void action.run(async () => { await post(`/api/projects/${project.id}/config`, { expectedVersion: project.version, baseBranch: baseBranch.trim(), commands, protectedPaths: lines(protectedPaths) }); setSaved(true); await onSaved(); })}>{action.pending ? '保存中…' : '保存项目新版本'}</button></div>
    {saved && <p role="status">已保存新版本</p>}{action.error && <p className="rd-error" role="alert">{action.error}</p>}
  </fieldset></details>;
}
