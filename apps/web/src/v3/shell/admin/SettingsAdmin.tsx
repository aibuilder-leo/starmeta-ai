import { WpsConnector } from '../WpsConnector';
import { MyConnectors } from './Connectors';
import { EmployeeModelSettings } from '../../employee/EmployeeModelSettings';
import { KstaffReports } from '../../settings/KstaffReports';
import { useEffect, useState } from 'react';
import { DEFAULT_EMPLOYEE_BUDGET, initialBudget, type AuditPage, type MetricsView } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode, type RdIdentity } from '../../../rd-transport';
import { api } from '../../api';
import { logoutAccount } from '../../AccountCard';
import { formatHours } from '../../MetricsPanel';
import { publisherLabel, runtimeText } from '../../copy';
import { loadNotificationPrefs, notificationSupported, readNotificationPrefs, saveNotificationPrefs } from '../../notifications';
import { auditSummaryText } from '../../settings/auditLabels';
import type { Overview, RuntimeIntegrationsView } from '../../types';
import { useAction } from '../../ui';
import { Av, meColor } from '../parts';
import { adminLink } from '../route';
import { Confirm, Row, Toggle } from './parts';

export function SettingsAdmin({ tab, overview, identity, refresh, onHire }: { tab: string; overview: Overview | null;
  identity: RdIdentity | undefined; refresh: () => void; onHire: () => void }) {
  const [employeeId, setEmployeeId] = useState('');
  const [prefs, setPrefs] = useState(readNotificationPrefs);
  const [metrics, setMetrics] = useState<MetricsView>();
  const [items, setItems] = useState<AuditPage['items']>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const action = useAction('保存失败');
  const readOnly = Boolean(overview?.preview);
  useEffect(() => {
    const controller = new AbortController();
    if (!readOnly && tab === 'notify') void loadNotificationPrefs(api.notificationPrefs).then(v => { if (!controller.signal.aborted) { setPrefs(v); setLoaded(true); } });
    if (!readOnly && tab === 'budget') void api.metrics().then(v => { if (!controller.signal.aborted) setMetrics(v); }).catch(() => {});
    if (!readOnly && tab === 'audit' && overview) void api.audit({}, controller.signal).then(v => {
      if (!controller.signal.aborted) { setItems(v.items); setCursor(v.nextBefore); setLoaded(true); }
    }).catch(() => { if (!controller.signal.aborted) setError('无法读取审计记录'); });
    return () => controller.abort();
  }, [readOnly, tab, Boolean(overview)]);
  const name = identity?.displayName ?? (oidcMode ? '正在读取账号…' : '本机开发会话');
  const killed = overview?.killSwitch ?? overview?.connections?.killSwitch;
  const canStop = !readOnly && (!oidcMode || Boolean(identity?.platformAdmin && identity.features?.killSwitch));
  const toggleStop = () => void action.run(async () => { if (typeof killed !== 'boolean' || !canStop) return;
    await api.setKillSwitch(!killed); setConfirm(false); refresh(); });
  const changeNotify = () => void action.run(async () => {
    if (!notificationSupported()) throw Error('当前浏览器不支持通知');
    if (!prefs.enabled && (Notification.permission === 'denied' || (Notification.permission === 'default' && await Notification.requestPermission() !== 'granted')))
      throw Error('请在浏览器设置里允许本站发送通知');
    const next = { ...prefs, enabled: !prefs.enabled };
    const stored = await api.saveNotificationPrefs(next);
    saveNotificationPrefs(stored.prefs); setPrefs(stored.prefs);
  });
  const model = overview?.model ?? overview?.connections?.model;
  const publisher = overview?.publisher ?? overview?.connections?.publisher;
  const sandbox = overview?.sandbox;
  const values = tab === 'runtime' ? [
    ['模型连接', overview?.runtime?.simulated ? '模拟运行' : typeof model?.baseConfigured === 'boolean' ? model.baseConfigured ? '已配置' : '未配置' : '待确认'],
    ['沙箱隔离', sandbox ? sandbox.isolation + ' · ' + sandbox.network : '待确认'], ['发布方式', publisher === 'github' ? 'GitHub PR' : publisher === 'gitlab' ? 'GitLab MR' : publisher ? publisherLabel[publisher as keyof typeof publisherLabel] ?? publisher : '待确认'],
    ['运行时', overview?.runtime?.id === 'dsh' ? 'DSH' : runtimeText(overview?.runtime?.id)],
  ] : [['每名员工每周用量上限', formatHours(DEFAULT_EMPLOYEE_BUDGET.weeklyWallMs)], ['单个工作项运行上限', formatHours(initialBudget().maxWallMs)],
    ['同时进行的工作项', DEFAULT_EMPLOYEE_BUDGET.maxConcurrentWorkItems + ' 个']];
  return <div className={`admin-settings admin-settings-${tab}`}>
    {tab==='connectors'&&identity?.provider!=='wps'&&<div className="cx-stack">
      <div>
        <h2>我的连接器</h2>
        <p>每个平台只需连接一次。项目单独授权，成员看不到你的凭据。</p>
      </div>
      {overview?.projectRegistration?.wpsConnector&&<WpsConnector key={'wps-'+identity?.userId}/>}
      {overview?.projectRegistration?.selfService?.connectors&&<MyConnectors key={identity?.userId} refresh={refresh}/>}
    </div>}
    {tab === 'account' && <><section className="admin-card admin-profile-card"><div className="pro"><Av lg name={name} color={meColor} /><div className="grow"><b>{name}</b><div className="tiny">{oidcMode ? '企业登录' : '本地开发'}</div></div>
      {identity?.platformAdmin && <span className="chip">平台管理员</span>}</div>
      <Row label="负责的项目"><div className="assigned-list">
        {overview?.projects?.filter(p => !oidcMode || overview.manageableProjectIds?.includes(p.id))
          .map(p => <span key={p.id} className="chip">{p.name}</span>)}
      </div></Row>
      {identity?.provider!=='wps'&&(overview?.projectRegistration?.selfService?.connectors||overview?.projectRegistration?.wpsConnector)&&<Row label="我的连接器"><a className="btn sm" href={adminLink('settings','connectors')}>管理个人账号</a></Row>}
      {oidcMode&&!readOnly&&<Row label="与我共享"><div className="assigned-list">{overview?.projects?.filter(p=>!overview.manageableProjectIds?.includes(p.id))
        .map(p=><a key={p.id} className="chip" href={adminLink('project','overview',p.id)}>{p.name}</a>)}</div></Row>}
      </section>
      {oidcMode && identity && <div className="acts admin-actions"><button className="btn" disabled={action.busy} onClick={() => void action.run(logoutAccount)}>退出登录</button></div>}</>}
    {tab === 'notify' && <section className="admin-card"><Row label="有事等我时浏览器通知"><Toggle label="浏览器通知" description="当前浏览器需要允许本站发送通知。" checked={prefs.enabled} onClick={changeNotify} disabled={!loaded || readOnly || action.busy || !notificationSupported()} /></Row><p className="tiny admin-card-note">开启后，工作项需要你处理时会在当前浏览器提醒。通知权限仍由浏览器控制。</p></section>}
    {['runtime','budget'].includes(tab) && <section className="admin-card admin-summary-card"><div className="admin-summary-grid">{values.map(([label,value]) => <div className="admin-summary-item" key={label}><span>{label}</span><strong className={label === '模型连接' && value === '已配置' ? 'is-ok' : ''}>{value}</strong></div>)}</div></section>}
    {tab === 'runtime' && <RuntimeCapabilityEntries overview={overview} />}
    {tab === 'integrations' && identity?.platformAdmin && <RuntimeIntegrationsAdmin overview={overview} />}
    {tab === 'kstaff' && !readOnly && (!oidcMode || identity?.platformAdmin) && <KstaffReports />}
    {tab === 'runtime' && !readOnly && overview && (!oidcMode || identity?.features?.employeeRoles) &&
      <section className="admin-card"><Row label="SkyCoder 的执行岗位"><button type="button" className="btn sm" onClick={onHire}>配置新岗位</button></Row>
        <p className="tiny admin-card-note">岗位限定项目权限、工具和模型。SkyCoder 根据任务选择岗位，统一汇总工作成果。</p></section>}
    {tab === 'runtime' && !readOnly && !!overview?.employees?.length && <>
      <section className="admin-card admin-employee-model"><div className="admin-card-heading"><div><strong>员工模型</strong><span className="tiny">为特定员工覆盖平台默认模型</span></div><select className="btn sm emp-model-picker" aria-label="选择员工配置模型" value={employeeId} onChange={event => setEmployeeId(event.target.value)}>
          <option value="">选择员工</option>
          {overview.employees.map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
        </select></div>
      {overview.employees.some(e => e.id === employeeId) && <EmployeeModelSettings key={employeeId} id={employeeId} onSave={refresh} />}
      </section>
    </>}
    {tab === 'budget' && <section className="admin-card admin-budget-card">{metrics?.maxProjectSandboxes && <Row label="单项目沙箱上限"><span className="chip">{metrics.maxProjectSandboxes} 个</span></Row>}<div className="grp-t">本周用量</div>{metrics?.weeklyWallMs != null && metrics.weeklyWallLimitMs != null && metrics.weeklyWallLimitMs > 0 ?
      <><div className="meter"><i style={{ width: Math.min(100, Math.round(100 * metrics.weeklyWallMs / metrics.weeklyWallLimitMs)) + '%' }} /></div>
        <div className="tiny">{formatHours(metrics.weeklyWallMs).replace(/ 小时$/, '') + ' / ' + formatHours(metrics.weeklyWallLimitMs) + (overview?.employees && !overview.employeesFailed ? '（' + overview.employees.length + ' 名员工）' : '')}</div></> : <div className="tiny">数据未提供</div>}</section>}
    {tab === 'stop' && <section className="admin-card admin-stop-card"><div className="need"><div className="need-h"><b>紧急停用</b></div><div className="need-d">立即停止所有员工的执行和新任务；正在等待审批的任务保留，解除后照常处理。</div>
      {canStop && typeof killed === 'boolean' && <div className="acts" style={{ marginTop: 8 }}><button className="btn ink sm" disabled={action.busy} onClick={() => setConfirm(true)}>{killed ? '解除紧急停用' : '紧急停用'}</button></div>}</div>
      <div className="admin-stop-status"><Row label="当前状态"><span className={'chip' + (killed === false ? ' ok' : '')}>{typeof killed !== 'boolean' ? '待确认' : killed ? '已停用' : '正常运行'}</span></Row></div>
      {confirm && canStop && <Confirm title={killed ? '解除紧急停用' : '确认紧急停用'} busy={action.busy} onClose={() => setConfirm(false)} onConfirm={toggleStop}>
        {killed ? '解除后，已停止的工作项需要单独继续。' : '将停止所有员工的执行并回收沙箱。'}</Confirm>}</section>}
    {tab === 'audit' && <section className="admin-card admin-audit-card">{items.map(item => <div className="task-i" key={item.id}><time className="mono muted" dateTime={item.at}>{new Date(item.at).toLocaleTimeString('zh-CN',{ hour: '2-digit', minute: '2-digit' })}</time>
      <span className="grow">{auditSummaryText(item.summary)}</span><span className="tiny">{item.actorId ?? item.actorKind ?? ''}</span></div>)}
      {readOnly ? <p className="tiny">预览不提供审计记录。</p> : loaded && !items.length && <p className="tiny">还没有审计记录。</p>}
      {cursor && <button className="btn sm" disabled={action.busy} onClick={() => void action.run(async () => {
        const page = await api.audit({before: cursor}); setItems(old => [...old,...page.items]); setCursor(page.nextBefore);
      })}>加载更多</button>}</section>}
    {(action.error || error) && <p className="admin-error" role="alert">{action.error || error}</p>}
  </div>;
}

function capabilityLabel(configured: boolean, detail: string): { label: string; className: string } {
  return configured ? { label: detail, className: 'chip ok' } : { label: '未配置', className: 'chip' };
}

function RuntimeCapabilityEntries({ overview }: { overview: Overview | null }) {
  const capabilities = overview?.capabilities;
  const projects = overview?.projects?.filter(project => overview.manageableProjectIds?.includes(project.id)) ?? [];
  const employees = overview?.employees?.filter(employee => projects.some(project => employee.projectIds?.includes(project.id))) ?? [];
  const knowledge = capabilityLabel(Boolean(capabilities?.knowledge.configured), capabilities?.knowledge.provider ?? '知识库');
  const memory = capabilityLabel(Boolean(capabilities?.memory.configured), capabilities?.memory.provider ?? '记忆库');
  const sandbox = capabilityLabel(Boolean(capabilities?.sandbox.configured), capabilities?.sandbox.provider ?? '沙箱');
  return <div className="admin-capabilities"><div className="admin-section-heading"><div><strong>资源状态</strong><span>平台能力与项目入口</span></div><span className="tiny">只读状态</span></div><div className="admin-capability-grid">
    <div className="need admin-capability-card">
      <div className="task-i"><span className="grow"><b>知识库</b><span className="tiny"> {capabilities?.knowledge.bindingCount ?? 0} 个部署绑定</span></span>
        <span className={knowledge.className}>{knowledge.label}</span></div>
      <div className="tiny">项目负责人在项目的「约定与知识」中接入知识库。服务端凭证只在部署配置中保存，页面不会显示。</div>
      {projects.map(project => <div className="task-i" key={'knowledge-' + project.id}><span className="grow">{project.name}</span>
        <a className="btn sm" href={adminLink('project', 'knowledge', project.id)}>配置知识库</a></div>)}
      {projects.length === 0 && <div className="tiny">当前账号没有可管理的项目。</div>}
    </div>
    <div className="need admin-capability-card">
      <div className="task-i"><span className="grow"><b>记忆库</b><span className="tiny"> {capabilities?.memory.bindingCount ?? 0} 个项目绑定</span></span>
        <span className={memory.className}>{memory.label}</span></div>
      <div className="tiny">员工确认后的经验会进入项目记忆。可以从员工档案的「记忆」页查看、确认或遗忘，远端同步凭证不会下发到浏览器。</div>
      {employees.slice(0, 20).map(employee => <div className="task-i" key={'memory-' + employee.id}><span className="grow">{employee.name}</span>
        <a className="btn sm" href={'#/v3/e/' + encodeURIComponent(employee.id)}>管理记忆</a></div>)}
      {employees.length === 0 && <div className="tiny">当前账号没有可管理的员工档案。</div>}
    </div>
    <div className="need admin-capability-card">
      <div className="task-i"><span className="grow"><b>沙箱</b><span className="tiny"> {capabilities?.sandbox.namespace ? '命名空间 ' + capabilities.sandbox.namespace : ''}</span></span>
        <span className={sandbox.className}>{sandbox.label}</span></div>
      <div className="tiny">平台沙箱由部署管理员配置。项目负责人仍需在项目概览或运行页确认允许检出到云端沙箱。</div>
      {projects.map(project => <div className="task-i" key={'sandbox-' + project.id}><span className="grow">{project.name}</span>
        <a className="btn sm" href={adminLink('project', 'run', project.id)}>配置沙箱授权</a></div>)}
      {capabilities?.sandbox.projectLimit && <div className="tiny">单项目沙箱上限 {capabilities.sandbox.projectLimit} 个。</div>}
    </div>
  </div></div>;
}

function RuntimeIntegrationsAdmin({ overview }: { overview: Overview | null }) {
  const [value, setValue] = useState<RuntimeIntegrationsView>();
  const [knowledgeBindings, setKnowledgeBindings] = useState<Record<string, string>>({});
  const [memoryBindings, setMemoryBindings] = useState<Record<string, { collectionId: string; namespace: string; sendConfirmed: true; sendTaskGoals: true }>>({});
  const [memoryProvider, setMemoryProvider] = useState<'local' | 'mem0' | 'ksmem'>('local');
  const [timeoutMs, setTimeoutMs] = useState(3000);
  const [sandbox, setSandbox] = useState({ namespace: '', image: '', serviceAccount: '', nodeSelector: '', projectLimit: 6 });
  const [loaded, setLoaded] = useState(false);
  const action = useAction('保存接入配置失败');
  const projects = overview?.projects ?? [];
  useEffect(() => {
    void api.runtimeIntegrations().then(next => {
      setValue(next); setKnowledgeBindings(next.knowledge.bindings); setMemoryBindings(next.memory.bindings); setMemoryProvider(next.memory.provider);
      setTimeoutMs(next.knowledge.timeoutMs);
      const desired = next.sandbox.desired ?? next.sandbox.current;
      if (desired) setSandbox({ namespace: desired.namespace, image: desired.image, serviceAccount: desired.serviceAccount,
        nodeSelector: Object.entries(desired.nodeSelector).map(([key, item]) => `${key}=${item}`).join(', '), projectLimit: desired.projectLimit });
      setLoaded(true);
    }).catch(() => setLoaded(true));
  }, []);
  const save = () => void action.run(async () => {
    const bindings = Object.fromEntries(Object.entries(knowledgeBindings).filter(([, item]) => item.trim()));
    const memories = memoryProvider === 'local' ? {} : Object.fromEntries(Object.entries(memoryBindings).filter(([, item]) => item.collectionId.trim()).map(([id, item]) => [id, item]));
    const nodeSelector = Object.fromEntries(sandbox.nodeSelector.split(',').map(item => item.trim()).filter(Boolean).map(item => {
      const index = item.indexOf('='); return index > 0 ? [item.slice(0, index).trim(), item.slice(index + 1).trim()] : [item, ''];
    }).filter(([, item]) => item));
    const next = await api.saveRuntimeIntegrations({ knowledge: { bindings, timeoutMs: Number(timeoutMs) },
      memory: { provider: memoryProvider, bindings: memories }, sandbox: { ...sandbox, nodeSelector } });
    setValue(next); setKnowledgeBindings(next.knowledge.bindings); setMemoryBindings(next.memory.bindings); setLoaded(true);
  });
  const setMemory = (projectId: string, field: 'collectionId' | 'namespace', item: string) => {
    setMemoryBindings(old => ({ ...old, [projectId]: { collectionId: old[projectId]?.collectionId ?? '', namespace: old[projectId]?.namespace ?? 'prod', sendConfirmed: true, sendTaskGoals: true, [field]: item } }));
  };
  if (!loaded) return <p role="status">正在读取平台接入配置…</p>;
  return <div className="integration-admin">
    <div className="need"><div className="task-i"><b>平台接入配置</b><span className="grow" /><span className="chip">{value?.source ?? '部署环境'}</span></div>
      <div className="tiny">这里保存的是服务选择器、项目绑定和沙箱参数。API Key、令牌、签名密钥和 Kubernetes Token 仍由部署 Secret 提供，页面不会接收或显示。</div>
      {value?.restartRequired && <p className="tiny" role="status">沙箱参数已保存，命名空间、镜像或服务账号将在下一次滚动重启后生效。项目的云端检出开关即时生效。</p>}
    </div>
    <div className="need"><div className="task-i"><b>知识库</b><span className="grow" /><span className={'chip' + (value?.knowledge.credentialsPresent ? ' ok' : '')}>{value?.knowledge.credentialsPresent ? '服务端凭证已就绪' : '等待部署 Secret'}</span></div>
      <div className="tiny">当前服务 {value?.knowledge.provider ?? 'unknown'}，检索超时（毫秒）</div>
      <input className="text-input" type="number" min={100} max={30000} value={timeoutMs} onChange={event => setTimeoutMs(Number(event.target.value))} aria-label="知识库检索超时" />
      {projects.map(project => <div className="task-i" key={'kb-config-' + project.id}><span className="grow">{project.name}<span className="tiny"> · {project.id}</span></span>
        <input className="text-input integration-id" value={knowledgeBindings[project.id] ?? ''} onChange={event => setKnowledgeBindings(old => ({ ...old, [project.id]: event.target.value }))} placeholder="知识库 ID" aria-label={`${project.name} 知识库 ID`} /></div>)}
    </div>
    <div className="need"><div className="task-i"><b>记忆库</b><span className="grow" /><span className={'chip' + (value?.memory.credentialsPresent ? ' ok' : '')}>{value?.memory.credentialsPresent ? '服务端凭证已就绪' : '等待部署 Secret'}</span></div>
      <div className="tiny">确认后的经验才会同步。选择本地记忆时不会调用远端服务。</div>
      <select className="btn sm" value={memoryProvider} onChange={event => setMemoryProvider(event.target.value as typeof memoryProvider)} aria-label="记忆库提供方">
        <option value="local">本地记忆</option><option value="mem0">mem0</option><option value="ksmem">金山云记忆库</option>
      </select>
      {memoryProvider !== 'local' && projects.map(project => <div className="task-i" key={'memory-config-' + project.id}><span className="grow">{project.name}<span className="tiny"> · collection UUID / namespace</span></span>
        <input className="text-input integration-id" value={memoryBindings[project.id]?.collectionId ?? ''} onChange={event => setMemory(project.id, 'collectionId', event.target.value)} placeholder="collection UUID" aria-label={`${project.name} 记忆 collection`} />
        <input className="text-input integration-ns" value={memoryBindings[project.id]?.namespace ?? 'prod'} onChange={event => setMemory(project.id, 'namespace', event.target.value)} placeholder="namespace" aria-label={`${project.name} 记忆 namespace`} /></div>)}
    </div>
    <div className="need"><div className="task-i"><b>沙箱</b><span className="grow" /><span className={'chip' + (value?.sandbox.configured ? ' ok' : '')}>{value?.sandbox.configured ? value.sandbox.provider : '未连接'}</span></div>
      <div className="tiny">镜像必须固定到 sha256 摘要。节点选择器使用 key=value，以逗号分隔。Token、CA 和 RBAC 仍由部署配置提供。</div>
      <label className="integration-field">命名空间<input className="text-input" value={sandbox.namespace} onChange={event => setSandbox(old => ({ ...old, namespace: event.target.value }))} /></label>
      <label className="integration-field">镜像<input className="text-input" value={sandbox.image} onChange={event => setSandbox(old => ({ ...old, image: event.target.value }))} /></label>
      <label className="integration-field">服务账号<input className="text-input" value={sandbox.serviceAccount} onChange={event => setSandbox(old => ({ ...old, serviceAccount: event.target.value }))} /></label>
      <label className="integration-field">节点选择器<input className="text-input" value={sandbox.nodeSelector} onChange={event => setSandbox(old => ({ ...old, nodeSelector: event.target.value }))} placeholder="kubernetes.io/arch=amd64" /></label>
      <label className="integration-field">单项目沙箱上限<input className="text-input" type="number" min={1} max={100} value={sandbox.projectLimit} onChange={event => setSandbox(old => ({ ...old, projectLimit: Number(event.target.value) }))} /></label>
    </div>
    <div className="acts"><button className="btn ink" disabled={action.busy} onClick={save}>保存接入配置</button></div>
    {action.error && <p role="alert">{action.error}</p>}
  </div>;
}
