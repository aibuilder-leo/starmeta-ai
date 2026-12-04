import { browserRequestId } from '../browser-request-id';
import { useEffect, useState } from 'react';
import { GateLevel, defaultGatePolicy, isAtLeastAsStrict, validatePolicyTightening } from '@starmeta-ai/contracts/rd/browser';
import type { GatePolicy } from '@starmeta-ai/contracts/rd';
import { post, rd } from '../studio/api';
import { Empty, errorText, Failure, formatDateTime, ruleLabels } from './common';
import { routeLink } from './router';
import type { Overview, Project, Runners } from './types';

export function ProjectsPage({ projects, runners, changed }: { projects: Project[] | null; runners: Runners | null; changed: () => void }) {
  const [selected, setSelected] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const update = async () => {
    if (!selected || busy) return;
    setBusy(true); setError('');
    try {
      await post(`/api/projects/${encodeURIComponent(selected.id)}/cloud`, {
        expectedVersion: selected.version, allowed: !selected.cloudAllowed,
        ...(!selected.cloudAllowed ? { acknowledgeUpload: true } : {}),
      });
      setSelected(null); changed();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="v2-wrap"><div className="v2-page-heading"><div><h1>项目</h1><p className="v2-muted">项目约定和平台验证命令。</p></div><a className="v2-btn" href="#/studio/projects">在旧版编辑</a></div>
    {projects === null ? <Failure error="项目列表不可用" /> : projects.length ? projects.map((project) => <section className="v2-project" key={project.id}><h2>{project.name}</h2>
      <dl className="v2-kv"><dt>基线分支</dt><dd>{project.baseBranch}</dd><dt>验证命令</dt><dd>{project.commands?.length ? project.commands.map((command) => <div key={command.id}><code>{command.command}</code> · {command.kind}</div>) : '未配置'}</dd><dt>保护路径</dt><dd>{project.protectedPaths?.join('、') || '无'}</dd></dl>
      <button className="v2-btn" role="switch" aria-checked={Boolean(project.cloudAllowed)} aria-label={`${project.name} 允许云端运行`} onClick={() => setSelected(project)}>
        允许云端运行 · {project.cloudAllowed ? '已开启' : '已关闭'}
      </button>
    </section>) : <Empty title="没有项目" />}
    {selected && <div className="v2-modal-backdrop" onClick={() => setSelected(null)}><div className="v2-modal" role="dialog" aria-modal="true" aria-label={selected.cloudAllowed ? '关闭云端运行' : '确认首次上传'} onClick={(event) => event.stopPropagation()}>
      <h2>{selected.cloudAllowed ? '改为仅本地运行？' : '确认允许云端运行'}</h2>
      <p>{selected.cloudAllowed ? '正在云端运行的会话将停止，直到确认停止才释放写锁。' : '运行时将复制项目基线或检查点源码，保留时间为 24 小时。'}</p>
      {!selected.cloudAllowed && runners?.cloud.simulated && <p>模拟云端：仅复制到本机 cloud-sim 目录</p>}
      {!selected.cloudAllowed && runners?.cloud.simulated && <p>未确认停止的执行会保留到停止确认，以防重复执行。</p>}
      {!selected.cloudAllowed && !runners?.cloud.simulated && <p>AgentKit 尚未准入，不会连接真实云端。</p>}
      {error && <div className="v2-error" role="alert">{error}</div>}
      <div className="v2-actions"><button className="v2-btn" disabled={busy} onClick={() => setSelected(null)}>取消</button><button className="v2-btn primary" disabled={busy} onClick={() => void update()}>{selected.cloudAllowed ? '确认关闭' : '确认上传'}</button></div>
    </div></div>}
  </div>;
}

export function OtherPage({ name, tab }: { name: string; tab?: string }) {
  const titles: Record<string, [string, string]> = {
    auto: ['自动任务', '按计划或事件自动开始会话'],
    memory: ['记忆', '保存经确认的经验并在后续工作中使用'],
    skills: ['技能', '管理可复用的工程技能'],
    wiki: ['Wiki', '整理项目知识并在会话中查阅'],
  };
  const [title, description] = titles[name === 'auto' ? 'auto' : tab ?? 'memory'] ?? titles.memory!;
  return <div className="v2-wrap"><h1>{name === 'auto' ? title : '知识'}</h1>{name === 'knowledge' && <div className="v2-tabs"><a className={tab === 'memory' || !tab ? 'on' : ''} href={routeLink('/knowledge/memory')}>记忆</a><a className={tab === 'skills' ? 'on' : ''} href={routeLink('/knowledge/skills')}>技能</a><a className={tab === 'wiki' ? 'on' : ''} href={routeLink('/knowledge/wiki')}>Wiki</a></div>}
    <Empty title={title}>{description}。将在后续版本开放。</Empty>
  </div>;
}

const settingsTabs = [['engineers', '工程师配置'], ['runners', '运行器'], ['gates', '高风险规则'], ['connections', '连接与数据'], ['safety', '紧急停用与审计']] as const;
const levels: Record<GateLevel, string> = { allow: '允许', publish: '公示', confirm: '确认', forbid: '禁止' };
/** Number params that may only be lowered relative to the platform default and the saved policy. */
const tightenOnlyParams: Record<string, readonly string[]> = { mass_delete: ['maxFiles', 'maxLines'], budget_exceed: ['maxExtensions'] };
const paramLabels: Record<string, string> = { maxFiles: '文件数', maxLines: '行数', maxExtensions: '可追加次数' };
interface Audit { id: number; at: string; action: string; summary: string }

interface WpsSettings {
  enabled: boolean; secretConfigured: boolean; ownerUserIds: string[]; botName: string; chatProjects: Record<string, string>;
}
function WpsConnection({ projects }: { projects: Project[] | null }) {
  const [settings, setSettings] = useState<WpsSettings | null>(null);
  const [owners, setOwners] = useState('');
  const [mappings, setMappings] = useState<Array<{ chatId: string; projectId: string }>>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void rd<{ wps: WpsSettings }>('/api/settings/inbound', { signal: controller.signal }).then(({ wps }) => {
      setSettings(wps); setOwners(wps.ownerUserIds.join('\n'));
      setMappings(Object.entries(wps.chatProjects).map(([chatId, projectId]) => ({ chatId, projectId })));
    }).catch((err: unknown) => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, []);
  const save = async () => {
    if (!settings || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const ownerUserIds = owners.split(/\n/).map((item) => item.trim()).filter(Boolean);
      const chatProjects = Object.fromEntries(mappings.map(({ chatId, projectId }) => [chatId.trim(), projectId]));
      if (mappings.some((item) => !item.chatId.trim() || !item.projectId) || Object.keys(chatProjects).length !== mappings.length) throw new Error('请填写不重复的会话和项目映射');
      const result = await rd<{ wps: WpsSettings }>('/api/settings/inbound/wps', { method: 'PUT',
        body: { enabled: settings.enabled, ownerUserIds, botName: settings.botName, chatProjects } });
      setSettings(result.wps); setNotice('已保存');
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <section><div className="v2-section-label">WPS 连接</div>
    {settings ? <><p>{settings.enabled && settings.secretConfigured ? '已配置（模拟）' : '未连接'} · 真实 WPS 未连接</p>
      <p className="v2-muted">所有者映射 {settings.ownerUserIds.length} 人；签名密钥仅通过环境变量配置。</p>
      <label className="v2-checkbox"><input type="checkbox" checked={settings.enabled} onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} />启用模拟 WPS</label>
      <label className="v2-field">机器人名称<input aria-label="机器人名称" value={settings.botName} onChange={(event) => setSettings({ ...settings, botName: event.target.value })} /></label>
      <label className="v2-field">所有者用户 ID（每行一个）<textarea aria-label="所有者用户 ID" value={owners} onChange={(event) => setOwners(event.target.value)} /></label>
      <div className="v2-section-label">会话与项目映射</div>
      {mappings.map((item, index) => <div className="v2-row" key={index}>
        <input aria-label={`会话 ID ${index + 1}`} value={item.chatId} onChange={(event) => setMappings(mappings.map((row, i) => i === index ? { ...row, chatId: event.target.value } : row))} />
        <select aria-label={`映射项目 ${index + 1}`} value={item.projectId} onChange={(event) => setMappings(mappings.map((row, i) => i === index ? { ...row, projectId: event.target.value } : row))}>
          <option value="">请选择项目</option>{projects?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
        <button className="v2-btn" onClick={() => setMappings(mappings.filter((_, i) => i !== index))}>删除</button>
      </div>)}
      <div className="v2-actions"><button className="v2-btn" onClick={() => setMappings([...mappings, { chatId: '', projectId: '' }])}>添加映射</button>
        <button className="v2-btn primary" disabled={busy} onClick={() => void save()}>保存 WPS 设置</button></div>
      {notice && <p role="status">{notice}</p>}</> : <p className="v2-muted">读取连接设置中</p>}
    {error && <p className="v2-error" role="alert">{error}</p>}
  </section>;
}

function Gates() {
  const [policy, setPolicy] = useState<GatePolicy | null>(null);
  const [initial, setInitial] = useState<GatePolicy | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async (signal?: AbortSignal) => {
    try { const result = await rd<GatePolicy>('/api/settings/gate-policy', { signal }); if (!signal?.aborted) { setPolicy(result); setInitial(result); setError(''); } }
    catch (err) { if (!signal?.aborted) { setPolicy(null); setError(errorText(err)); } }
  };
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, []);
  const baseline = defaultGatePolicy();
  // Number params that may only be lowered; the server still validates against the saved policy.
  const bound = (ruleId: string, key: string) => {
    const standardValue = Number(baseline.rules.find((item) => item.id === ruleId)?.params[key] ?? 0);
    const saved = initial?.rules.find((item) => item.id === ruleId)?.params[key];
    const savedValue = typeof saved === 'number' && Number.isFinite(saved) ? saved : standardValue;
    return { standardValue: Number.isFinite(standardValue) ? standardValue : 0, max: Math.min(standardValue, savedValue) };
  };
  const loosened = policy?.rules.some((rule) => (tightenOnlyParams[rule.id] ?? []).some((key) => {
    const saved = initial?.rules.find((item) => item.id === rule.id)?.params[key];
    const value = rule.params[key];
    return typeof saved === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > saved);
  })) ?? false;
  const save = async () => {
    if (!policy || busy || loosened) return;
    const valid = validatePolicyTightening(baseline, policy);
    if (!valid.ok) { setError(valid.issues.map((issue) => `${issue.ruleId}: ${issue.reason}`).join('；')); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const updated = await rd<GatePolicy>('/api/settings/gate-policy', { method: 'PUT', body: policy, idempotencyKey: browserRequestId() });
      setPolicy(updated); setInitial(updated); setNotice('已保存高风险规则');
    } catch (err) {
      const detail = err && typeof err === 'object' && 'details' in err ? (err as { details?: { issues?: unknown } }).details?.issues : undefined;
      setError(`${errorText(err)}${detail ? `：${JSON.stringify(detail)}` : ''}`);
    } finally { setBusy(false); }
  };
  if (!policy) return error ? <Failure error={error} retry={() => void load()} /> : <p className="v2-muted">正在读取规则…</p>;
  return <><h2>高风险规则</h2><p className="v2-muted">规则只能比平台默认值更严格。</p>
    {policy.rules.map((rule, index) => {
      const standard = baseline.rules.find((item) => item.id === rule.id)!;
      const params = tightenOnlyParams[rule.id] ?? [];
      return <div className="v2-rule" key={rule.id}><div className="v2-grow"><strong>{ruleLabels[rule.id]}</strong><div className="v2-tiny">{rule.id}</div>
        {rule.id === 'network_egress' && <div className="v2-tiny">当前运行环境禁止访问外部网络，此规则暂不会被触发</div>}
      </div>
        {params.length > 0 && <div className="v2-thresholds">{params.map((key) => {
          const max = bound(rule.id, key).max;
          return <label key={key}>{paramLabels[key] ?? key}
            <input aria-label={`${ruleLabels[rule.id]}${paramLabels[key] ?? key}`} type="number" min={0} max={max}
              value={String(rule.params[key] ?? '')} onChange={(event) => {
                const value = Math.max(0, Math.min(max, Math.trunc(Number(event.target.value))));
                setPolicy({ ...policy, rules: policy.rules.map((item, i) => i === index ? { ...item, params: { ...item.params, [key]: value } } : item) });
              }} /></label>;
        })}</div>}
        <select aria-label={`${ruleLabels[rule.id]}级别`} value={rule.level} onChange={(event) => setPolicy({ ...policy, rules: policy.rules.map((item, i) => i === index ? { ...item, level: event.target.value as GateLevel } : item) })}>
          {GateLevel.options.filter((level) => isAtLeastAsStrict(level, standard.level)).map((level) => <option key={level} value={level}>{levels[level]}</option>)}</select>
      </div>;
    })}
    {loosened && <div className="v2-error" role="alert">数值参数只能比已保存的规则更严格，请先调回允许范围。</div>}
    {error && <div className="v2-error" role="alert">{error}</div>}<div className="v2-notice" role="status">{notice}</div><button className="v2-btn primary" disabled={busy || loosened} onClick={() => void save()}>保存规则</button>
  </>;
}

export function SettingsPage({ tab, data, changed }: { tab: string; data: Overview; changed: () => void }) {
  const [audit, setAudit] = useState<Audit[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (tab !== 'safety') return;
    const controller = new AbortController();
    void rd<{ items: Audit[] }>('/api/audit?limit=100', { signal: controller.signal }).then((result) => setAudit(result.items)).catch((err: unknown) => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, [tab]);
  const toggle = async () => {
    if (!data.connections || !window.confirm(data.connections.killSwitch ? '解除紧急停用？' : '紧急停用将暂停运行中的任务，确认继续？')) return;
    setBusy(true); setError('');
    try { await post('/api/settings/kill-switch', { enabled: !data.connections.killSwitch }); changed(); const result = await rd<{ items: Audit[] }>('/api/audit?limit=100'); setAudit(result.items); }
    catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="v2-wrap"><h1>设置</h1><p className="v2-muted">工程师、运行环境和安全边界。</p><div className="v2-settings"><nav>{settingsTabs.map(([key, label]) => <a className={tab === key ? 'on' : ''} href={routeLink(`/settings/${key}`)} key={key}>{label}</a>)}</nav><div>
    {tab === 'gates' && <Gates />}
    {tab === 'engineers' && <><h2>工程师配置</h2><p className="v2-muted">平台提供的配置 · 只读</p>{data.templates === null ? <Failure error="配置列表不可用" /> : data.templates.map((item) => <div className="v2-rule" key={item.id}><strong className="v2-grow">{item.name}</strong><span>{item.version}</span></div>)}</>}
    {tab === 'runners' && <><h2>运行器</h2>{data.runners ? <>
      <div className="v2-rule"><strong className="v2-grow">本地</strong><span>容量 {data.runners.local.capacity} · 运行中 {data.runners.local.running}</span></div>
      <div className="v2-rule"><strong className="v2-grow">{data.runners.cloud.label}</strong><span>{data.runners.cloud.available ? `可用 · 空闲 ${data.runners.cloud.freeSlots}` : data.runners.cloud.reason === 'agentkit_not_admitted' ? '未准入' : '不可用'}</span></div>
    </> : <Failure error="运行器状态不可用" />}</>}
    {tab === 'connections' && <><h2>连接与数据</h2>{data.connections ? <dl className="v2-kv"><dt>运行时</dt><dd>{data.connections.runtime === 'fake' ? '模拟运行' : data.connections.runtime}</dd><dt>发布器</dt><dd>{data.connections.gitlab.mode}</dd><dt>模型</dt><dd>{data.connections.modelProxy?.configured ? '已配置' : '未配置'}</dd><dt>模型名称</dt><dd>{data.connections.modelProxy?.name ?? '未配置'}</dd><dt>GitLab</dt><dd>{data.connections.gitlab.configured ? '已配置' : '未配置'}</dd></dl> : <Failure error="连接状态不可用" />}
      <WpsConnection projects={data.projects} /></>}
    {tab === 'safety' && <><h2>紧急停用</h2><p className="v2-muted">暂停运行中的任务并阻止新任务和闸门批准。</p>
      <button className="v2-btn danger" disabled={busy || !data.connections} onClick={() => void toggle()}>{data.connections?.killSwitch ? '解除紧急停用' : '紧急停用'}</button>
      <div className="v2-section-label">审计记录</div>{audit === null ? <p className="v2-muted">审计记录不可用或加载中</p> : audit.length ? audit.map((item) => <div className="v2-check-row" key={item.id}><span className="v2-grow">{item.summary}</span><time className="v2-tiny">{formatDateTime(item.at)}</time></div>) : <Empty title="暂无审计记录" />}</>}
    {error && <div className="v2-error" role="alert">{error}</div>}
  </div></div></div>;
}
