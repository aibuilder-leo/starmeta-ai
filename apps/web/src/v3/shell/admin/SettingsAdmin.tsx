import { EmployeeModelSettings } from '../../employee/EmployeeModelSettings';
import { useEffect, useState } from 'react';
import { DEFAULT_EMPLOYEE_BUDGET, initialBudget, type AuditPage, type MetricsView } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode, type RdIdentity } from '../../../rd-transport';
import { api } from '../../api';
import { logoutAccount } from '../../AccountCard';
import { formatHours } from '../../MetricsPanel';
import { publisherLabel, runtimeText } from '../../copy';
import { loadNotificationPrefs, notificationSupported, readNotificationPrefs, saveNotificationPrefs } from '../../notifications';
import { auditSummaryText } from '../../settings/auditLabels';
import type { Overview } from '../../types';
import { useAction } from '../../ui';
import { Av, meColor } from '../parts';
import { adminLink } from '../route';
import { Confirm, Row, Toggle } from './parts';

export function SettingsAdmin({ tab, overview, identity, refresh }: { tab: string; overview: Overview | null;
  identity: RdIdentity | undefined; refresh: () => void }) {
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
  return <>
    {tab === 'account' && <><div className="pro"><Av lg name={name} color={meColor} /><div className="grow"><b>{name}</b><div className="tiny">{oidcMode ? '企业登录' : '本地开发'}</div></div>
      {identity?.platformAdmin && <span className="chip">平台管理员</span>}</div>
      <Row label="负责的项目"><div className="assigned-list">
        {overview?.projects?.filter(p => !oidcMode || overview.manageableProjectIds?.includes(p.id))
          .map(p => <span key={p.id} className="chip">{p.name}</span>)}
      </div></Row>
      {oidcMode && identity && <div className="acts"><button className="btn" disabled={action.busy} onClick={() => void action.run(logoutAccount)}>退出登录</button></div>}</>}
    {tab === 'notify' && <Row label="有事等我时浏览器通知"><Toggle label="浏览器通知" description="当前浏览器需要允许本站发送通知。" checked={prefs.enabled} onClick={changeNotify} disabled={!loaded || readOnly || action.busy || !notificationSupported()} /></Row>}
    {['runtime','budget'].includes(tab) && values.map(([label,value]) => <Row key={label} label={label!}><span className={'chip' + (label === '模型连接' && value === '已配置' ? ' ok' : '')}>{value}</span></Row>)}
    {tab === 'runtime' && <RuntimeCapabilityEntries overview={overview} />}
    {tab === 'runtime' && !readOnly && !!overview?.employees?.length && <>
      <Row label="按员工配置模型">
        <select className="btn sm emp-model-picker" aria-label="选择员工配置模型" value={employeeId} onChange={event => setEmployeeId(event.target.value)}>
          <option value="">选择员工</option>
          {overview.employees.map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
        </select>
      </Row>
      {overview.employees.some(e => e.id === employeeId) && <EmployeeModelSettings key={employeeId} id={employeeId} onSave={refresh} />}
    </>}
    {tab === 'budget' && <>{metrics?.maxProjectSandboxes && <Row label="单项目沙箱上限"><span className="chip">{metrics.maxProjectSandboxes} 个</span></Row>}<div className="grp-t">本周用量</div>{metrics?.weeklyWallMs != null && metrics.weeklyWallLimitMs != null && metrics.weeklyWallLimitMs > 0 ?
      <><div className="meter"><i style={{ width: Math.min(100, Math.round(100 * metrics.weeklyWallMs / metrics.weeklyWallLimitMs)) + '%' }} /></div>
        <div className="tiny">{formatHours(metrics.weeklyWallMs).replace(/ 小时$/, '') + ' / ' + formatHours(metrics.weeklyWallLimitMs) + (overview?.employees && !overview.employeesFailed ? '（' + overview.employees.length + ' 名员工）' : '')}</div></> : <div className="tiny">数据未提供</div>}</>}
    {tab === 'stop' && <><div className="need"><div className="need-h"><b>紧急停用</b></div><div className="need-d">立即停止所有员工的执行和新任务；正在等待审批的任务保留，解除后照常处理。</div>
      {canStop && typeof killed === 'boolean' && <div className="acts" style={{ marginTop: 8 }}><button className="btn ink sm" disabled={action.busy} onClick={() => setConfirm(true)}>{killed ? '解除紧急停用' : '紧急停用'}</button></div>}</div>
      <Row label="当前状态"><span className={'chip' + (killed === false ? ' ok' : '')}>{typeof killed !== 'boolean' ? '待确认' : killed ? '已停用' : '正常运行'}</span></Row>
      {confirm && canStop && <Confirm title={killed ? '解除紧急停用' : '确认紧急停用'} busy={action.busy} onClose={() => setConfirm(false)} onConfirm={toggleStop}>
        {killed ? '解除后，已停止的工作项需要单独继续。' : '将停止所有员工的执行并回收沙箱。'}</Confirm>}</>}
    {tab === 'audit' && <>{items.map(item => <div className="task-i" key={item.id}><time className="mono muted" dateTime={item.at}>{new Date(item.at).toLocaleTimeString('zh-CN',{ hour: '2-digit', minute: '2-digit' })}</time>
      <span className="grow">{auditSummaryText(item.summary)}</span><span className="tiny">{item.actorId ?? item.actorKind ?? ''}</span></div>)}
      {readOnly ? <p className="tiny">预览不提供审计记录。</p> : loaded && !items.length && <p className="tiny">还没有审计记录。</p>}
      {cursor && <button className="btn sm" disabled={action.busy} onClick={() => void action.run(async () => {
        const page = await api.audit({before: cursor}); setItems(old => [...old,...page.items]); setCursor(page.nextBefore);
      })}>加载更多</button>}</>}
    {(action.error || error) && <p role="alert">{action.error || error}</p>}
  </>;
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
  return <>
    <div className="grp-t">知识库、记忆库和沙箱</div>
    <div className="need">
      <div className="task-i"><span className="grow"><b>知识库</b><span className="tiny"> {capabilities?.knowledge.bindingCount ?? 0} 个部署绑定</span></span>
        <span className={knowledge.className}>{knowledge.label}</span></div>
      <div className="tiny">项目负责人在项目的「约定与知识」中接入知识库。服务端凭证只在部署配置中保存，页面不会显示。</div>
      {projects.map(project => <div className="task-i" key={'knowledge-' + project.id}><span className="grow">{project.name}</span>
        <a className="btn sm" href={adminLink('project', 'knowledge', project.id)}>配置知识库</a></div>)}
      {projects.length === 0 && <div className="tiny">当前账号没有可管理的项目。</div>}
    </div>
    <div className="need">
      <div className="task-i"><span className="grow"><b>记忆库</b><span className="tiny"> {capabilities?.memory.bindingCount ?? 0} 个项目绑定</span></span>
        <span className={memory.className}>{memory.label}</span></div>
      <div className="tiny">员工确认后的经验会进入项目记忆。可以从员工档案的「记忆」页查看、确认或遗忘，远端同步凭证不会下发到浏览器。</div>
      {employees.slice(0, 20).map(employee => <div className="task-i" key={'memory-' + employee.id}><span className="grow">{employee.name}</span>
        <a className="btn sm" href={'#/v3/e/' + encodeURIComponent(employee.id)}>管理记忆</a></div>)}
      {employees.length === 0 && <div className="tiny">当前账号没有可管理的员工档案。</div>}
    </div>
    <div className="need">
      <div className="task-i"><span className="grow"><b>沙箱</b><span className="tiny"> {capabilities?.sandbox.namespace ? '命名空间 ' + capabilities.sandbox.namespace : ''}</span></span>
        <span className={sandbox.className}>{sandbox.label}</span></div>
      <div className="tiny">平台沙箱由部署管理员配置。项目负责人仍需在项目概览或运行页确认允许检出到云端沙箱。</div>
      {projects.map(project => <div className="task-i" key={'sandbox-' + project.id}><span className="grow">{project.name}</span>
        <a className="btn sm" href={adminLink('project', 'run', project.id)}>配置沙箱授权</a></div>)}
      {capabilities?.sandbox.projectLimit && <div className="tiny">单项目沙箱上限 {capabilities.sandbox.projectLimit} 个。</div>}
    </div>
  </>;
}
