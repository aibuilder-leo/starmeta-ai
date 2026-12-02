import { useEffect, useState } from 'react';
import { nextCronSlot } from '@starmeta-ai/contracts/rd/browser';
import type { TaskKind, TriggerSpec, TriggerState } from '@starmeta-ai/contracts/rd';
import { post, rd } from '../studio/api';
import { Empty, errorText, Failure, formatDateTime } from './common';
import { routeLink } from './router';
import type { Overview, TriggerView } from './types';

const stateLabels: Record<TriggerState, string> = { draft: '草稿', trial: '试运行', enabled: '已启用', paused: '已暂停', auto_paused: '自动暂停', disabled: '已停用' };
const kindLabels: Record<TriggerSpec['kind'], string> = { schedule: '定时', api: 'API', gitlab_event: 'GitLab', alert: '告警' };
const outcomes: Record<string, string> = { created: '已创建', appended: '已追加', reworked: '已返工', skipped_limit: '达到每日上限',
  skipped_concurrency: '达到并发上限', skipped_dedupe: '重复事件', skipped_disabled: '规则未启用', skipped_killswitch: '紧急停用' };
const stateTone = (state: TriggerState) => state === 'enabled' ? 'ok' : state === 'auto_paused' ? 'err' : state === 'paused' || state === 'trial' ? 'warn' : '';

export function AutoPage({ data, changed }: { data: Overview; changed: () => void }) {
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<TriggerView | null>(null);
  const [token, setToken] = useState('');
  const [sample, setSample] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [inbound, setInbound] = useState<{ gitlab: { enabled: boolean; secretConfigured: boolean } } | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<TriggerSpec['kind']>('schedule');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [zone, setZone] = useState<'Asia/Shanghai' | 'UTC'>('Asia/Shanghai');
  const [gitEvent, setGitEvent] = useState<'issue_labeled' | 'mr_comment' | 'pipeline_failed'>('issue_labeled');
  const [label, setLabel] = useState('');
  const [prefix, setPrefix] = useState('@starmate');
  const [goal, setGoal] = useState('处理自动任务：{{text}}');
  const [employee, setEmployee] = useState('');
  const [project, setProject] = useState('');
  const [taskKind, setTaskKind] = useState<TaskKind>('review');
  const [daily, setDaily] = useState(10);
  const [concurrency, setConcurrency] = useState(2);
  useEffect(() => {
    const controller = new AbortController();
    void rd<{ gitlab: { enabled: boolean; secretConfigured: boolean } }>('/api/settings/inbound', { signal: controller.signal }).then(setInbound).catch((err: unknown) => { if (!controller.signal.aborted) setError(errorText(err)); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!employee && data.employees?.length) setEmployee(data.employees[0]!.id);
    if (!project && data.projects?.length) setProject(data.projects[0]!.id);
  }, [data.employees, data.projects, employee, project]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { setCreating(false); setSelected(null); setToken(''); } };
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, []);
  const load = async (id: string) => {
    try { const result = await rd<{ trigger: TriggerView }>(`/api/triggers/${encodeURIComponent(id)}`); setSelected(result.trigger); setError(''); }
    catch (err) { setError(errorText(err)); }
  };
  const create = async () => {
    if (!name.trim() || !goal.trim() || !employee || !project || busy) return;
    const spec: TriggerSpec = kind === 'schedule' ? { kind, cron, timeZone: zone } : kind === 'api' ? { kind }
      : { kind, event: gitEvent, ...(gitEvent === 'issue_labeled' ? { label } : {}), ...(gitEvent === 'mr_comment' ? { commentPrefix: prefix } : {}) };
    setBusy(true); setError('');
    try {
      const result = await post<{ trigger: TriggerView; apiToken?: string }>('/api/triggers', {
        name: name.trim(), spec, taskKind, employeeId: employee, projectId: project, goalTemplate: goal,
        runnerPref: 'auto', budget: { maxWallMs: 7200000, maxModelCostMilli: 0, maxRetries: 3 },
        dailyLimit: daily, maxConcurrency: concurrency, consecutiveFailureLimit: 3,
      }, true);
      setCreating(false); setToken(result.apiToken ?? ''); setName(''); changed(); await load(result.trigger.id);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const transition = async (event: 'start_trial' | 'enable' | 'pause' | 'resume' | 'disable') => {
    if (!selected || busy) return;
    const coding = selected.taskKind === 'coding' && (event === 'enable' || event === 'resume');
    if (coding && !window.confirm('启用后员工将根据事件自主分析并修改代码，按已配置的闸门与权限运行。确认启用？')) return;
    if (event === 'disable' && !window.confirm('停用后此规则不能再启用，确认停用？')) return;
    setBusy(true); setError('');
    try {
      await post(`/api/triggers/${encodeURIComponent(selected.id)}/state`, { expectedVersion: selected.version, event,
        ...(coding ? { acknowledgeCodingAutonomy: true } : {}), ...(event === 'start_trial' && sample ? { sample: { text: sample, refs: {} } } : {}) });
      changed(); await load(selected.id);
    } catch (err) { await load(selected.id); setError(errorText(err)); } finally { setBusy(false); }
  };
  let preview: string | null = null;
  if (kind === 'schedule') { try { const next = nextCronSlot(cron, new Date(), zone); preview = next ? formatDateTime(next.toISOString()) : null; } catch { /* Invalid cron remains editable. */ } }
  const connected = inbound?.gitlab.enabled && inbound.gitlab.secretConfigured;
  return <div className="v2-wrap">
    <div className="v2-page-heading"><div><h1>自动任务</h1><p className="v2-muted">按计划或事件自动开始会话。</p></div><button className="v2-btn primary" onClick={() => { setError(''); setCreating(true); }}>新建规则</button></div>
    {error && <div className="v2-error" role="alert">{error}</div>}
    {data.triggers === null ? <Failure error="规则列表不可用" retry={changed} /> : data.triggers.length ? data.triggers.map((rule) => <button className="v2-auto-row" key={rule.id} onClick={() => void load(rule.id)}>
      <span className={`v2-dot ${stateTone(rule.state)}`} /><span className="v2-grow"><strong>{rule.name}</strong><span className="v2-subline">{kindLabels[rule.kind]} · {stateLabels[rule.state]} · {rule.employee?.name ?? '员工不可用'} · {rule.project?.name ?? '项目不可用'} · {rule.taskKind === 'coding' ? '改代码' : '只读评审'}</span></span>
      <span className="v2-tiny">今天 {rule.todayCount}/{rule.dailyLimit}<br />{rule.lastRun ? outcomes[rule.lastRun.outcome] ?? rule.lastRun.outcome : '尚未运行'}</span>
    </button>) : <Empty title="暂无自动规则">创建规则后可定时或通过事件启动会话。</Empty>}
    {creating && <div className="v2-modal-backdrop" onClick={() => setCreating(false)}><div className="v2-modal" role="dialog" aria-modal="true" aria-label="新建规则" onClick={(event) => event.stopPropagation()}>
      <div className="v2-row"><h2 className="v2-grow">新建自动规则</h2><button className="v2-icon" aria-label="关闭" onClick={() => setCreating(false)}>×</button></div>
      <label className="v2-field">名称<input value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label className="v2-field">类型<select value={kind} onChange={(event) => setKind(event.target.value as TriggerSpec['kind'])}><option value="schedule">定时</option><option value="api">API</option><option value="gitlab_event">GitLab 事件</option></select></label>
      {kind === 'schedule' && <><label className="v2-field">Cron 表达式<input value={cron} onChange={(event) => setCron(event.target.value)} /></label><label className="v2-field">时区<select value={zone} onChange={(event) => setZone(event.target.value as typeof zone)}><option value="Asia/Shanghai">Asia/Shanghai</option><option value="UTC">UTC</option></select></label><p className="v2-tiny">下次运行：{preview ?? '请填写有效时间'}</p></>}
      {kind === 'gitlab_event' && <><p className="v2-tiny">{connected ? 'GitLab 回调已连接' : inbound ? 'GitLab 回调未连接' : '正在读取 GitLab 回调状态'}</p><label className="v2-field">事件<select value={gitEvent} onChange={(event) => setGitEvent(event.target.value as typeof gitEvent)}><option value="issue_labeled">Issue 标签</option><option value="mr_comment">MR 评论</option><option value="pipeline_failed">流水线失败</option></select></label>
        {gitEvent === 'issue_labeled' && <label className="v2-field">标签<input value={label} onChange={(event) => setLabel(event.target.value)} /></label>}
        {gitEvent === 'mr_comment' && <label className="v2-field">评论前缀<input value={prefix} onChange={(event) => setPrefix(event.target.value)} /></label>}</>}
      <label className="v2-field">员工<select value={employee} onChange={(event) => setEmployee(event.target.value)}>{data.employees?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label className="v2-field">项目<select value={project} onChange={(event) => setProject(event.target.value)}>{data.projects?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label className="v2-field">模式<select value={taskKind} onChange={(event) => setTaskKind(event.target.value as TaskKind)}><option value="review">只读评审</option><option value="coding">改代码</option></select></label>
      <label className="v2-field">目标模板<textarea value={goal} onChange={(event) => setGoal(event.target.value)} /></label>
      <label className="v2-field">每日上限<input type="number" min={1} max={50} value={daily} onChange={(event) => setDaily(Number(event.target.value))} /></label>
      <label className="v2-field">并发上限<input type="number" min={1} max={10} value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))} /></label>
      {error && <div className="v2-error" role="alert">{error}</div>}<div className="v2-actions"><button className="v2-btn" onClick={() => setCreating(false)}>取消</button><button className="v2-btn primary" disabled={busy || !name.trim() || !goal.trim() || !employee || !project} onClick={() => void create()}>创建规则</button></div>
    </div></div>}
    {selected && <div className="v2-modal-backdrop v2-auto-backdrop" onClick={() => setSelected(null)}><aside className="v2-auto-drawer" role="dialog" aria-modal="true" aria-label="规则详情" onClick={(event) => event.stopPropagation()}>
      <div className="v2-row"><h2 className="v2-grow">{selected.name}</h2><button className="v2-icon" aria-label="关闭详情" onClick={() => setSelected(null)}>×</button></div>
      <p><span className={`v2-dot ${stateTone(selected.state)}`} /> {stateLabels[selected.state]} · {kindLabels[selected.kind]}</p>
      {selected.stateReason && <p className="v2-error">{selected.stateReason === 'consecutive_failures' ? '连续失败，已自动暂停' : selected.stateReason === 'needs_reconfirm' ? '配置已改变，需要重新确认' : selected.stateReason === 'policy_forbidden' ? '闸门策略禁止自动改代码' : selected.stateReason}</p>}
      <dl className="v2-kv"><dt>员工</dt><dd>{selected.employee?.name ?? '不可用'}</dd><dt>项目</dt><dd>{selected.project?.name ?? '不可用'}</dd><dt>模式</dt><dd>{selected.taskKind === 'coding' ? '改代码' : '只读评审'}</dd><dt>今日运行</dt><dd>{selected.todayCount}/{selected.dailyLimit}</dd><dt>下次运行</dt><dd>{selected.nextRunAt ? formatDateTime(selected.nextRunAt) : '—'}</dd></dl>
      {selected.state === 'draft' && <label className="v2-field">试运行样本（可选）<textarea value={sample} onChange={(event) => setSample(event.target.value)} /></label>}
      <div className="v2-actions">
        {selected.state === 'draft' && <button className="v2-btn" disabled={busy} onClick={() => void transition('start_trial')}>试运行</button>}
        {['draft', 'trial'].includes(selected.state) && <button className="v2-btn primary" disabled={busy} onClick={() => void transition('enable')}>启用</button>}
        {selected.state === 'enabled' && <button className="v2-btn" disabled={busy} onClick={() => void transition('pause')}>暂停</button>}
        {['paused', 'auto_paused'].includes(selected.state) && <button className="v2-btn" disabled={busy} onClick={() => void transition('resume')}>恢复</button>}
        {selected.state !== 'disabled' && <button className="v2-btn danger" disabled={busy} onClick={() => void transition('disable')}>停用</button>}
      </div>
      {error && <div className="v2-error" role="alert">{error}</div>}
      <div className="v2-section-label">最近运行</div>{selected.runs?.length ? selected.runs.map((run) => <div className="v2-check-row" key={run.id}><span className="v2-grow">{outcomes[run.outcome] ?? run.outcome}{run.trial ? ' · 试运行' : ''} · {formatDateTime(run.at)}</span>{run.session_id && <a href={routeLink(`/s/${encodeURIComponent(run.public_number ?? run.session_id)}`)}>查看会话</a>}</div>) : <Empty title="尚未运行" />}
    </aside></div>}
    {token && <div className="v2-modal-backdrop"><div className="v2-modal" role="dialog" aria-modal="true" aria-label="API 令牌"><h2>API 令牌</h2><p>令牌只显示一次，请立即安全保存；关闭后无法再次查看。</p><code className="v2-token">{token}</code><div className="v2-actions"><button className="v2-btn" onClick={() => void navigator.clipboard.writeText(token)}>复制令牌</button><button className="v2-btn primary" onClick={() => setToken('')}>已保存</button></div></div></div>}
  </div>;
}
