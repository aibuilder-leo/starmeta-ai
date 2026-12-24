import { EmployeeModelSettings } from '../employee/EmployeeModelSettings';
import { KstaffReports } from '../employee/KstaffReports';
import { EmployeeAvailability, EmployeeProjects } from '../employee/ProjectAssignments';
import { useEffect, useState } from 'react';
import { hasReadyProject } from '../employee/assignments';
import { evaluationLabel, METRICS_MIN_RATIO_SAMPLE } from '@starmeta-ai/contracts/rd/browser';
import { rd, post } from '../http';
import type { SkillReview, MetricsView } from '@starmeta-ai/contracts/rd';
import { api } from '../api';
import type { Overview, V3Employee } from '../types';
import { shellApi, type EmployeeStats } from './api';
import { EmpAv } from './parts';
import { EmployeeMemories } from './EmployeeMemories';
import { useEmployeeStats, outcomeLabel, replayLink, type EmployeeRecordData } from './EmployeeRecord';

/**
 * 员工档案（概览 / 工作 / 成长 / 记忆 / 设置）。数据来自员工统计、员工指标与员工范围记忆；
 * 成长阶段按指标在前端计算，只做展示，不改变权限（决定 D6）。
 */
const STAGES = ['试用', '上手', '熟练', '资深'];
const reasonLabel: Record<string, string> = {
  rework: '退回返工', verification_failed: '测试失败', out_of_scope: '超出计划范围', execution_failed: '执行失败',
  environment_failed: '环境问题', sandbox_unavailable: '环境问题', runner_lost: '环境问题', setup_failed: '环境问题',
  execution_timeout: '执行超时', budget_exhausted: '预算用尽', integration_conflict: '合并冲突', publish_conflict: '发布冲突',
};
const categoryLabel = { rule: '规则', coding: '编码方式', description: '描述方式', execution: '执行策略' } as const;
type Evolution = NonNullable<EmployeeStats['evolution']>[number];
function evolutionLabel(item: Evolution) {
  if (item.type === 'fix') return ['被纠正', 'warn'] as const;
  if (item.type === 'noted') return ['仅记录', ''] as const;
  if (item.type === 'conflict') return ['记忆冲突', 'warn'] as const;
  if (item.memory?.state === 'proposed') return ['待确认', 'warn'] as const;
  // 旧格式的员工记忆由统计接口限定为已生效。缺少记忆状态的任务复盘不能作此推断。
  if (item.memory?.state === 'active' || (!item.memory && !item.projectId && item.source === '员工记忆')) return ['已生效', 'ok'] as const;
  return ['仅记录', ''] as const;
}
const evidenceLabel = (ref: string) => ref === 'decision' ? '审阅决定' : ref === 'plan' ? '计划' : ref === 'files' ? '改动' : ref.replace(/^comment:/, '行评 #');
const stateLabel: Record<string, string> = { creating: '创建中', needs_setup: '待配置', paused: '已暂停', offline: '离线', disabled: '已停用', ready: '可接活' };
const skillLabel: Array<[string, string]> = [['code', '写代码并提 PR'], ['review', '评审'], ['observe', '问题分析'], ['release', '非生产发布']];

/** 升级规则（只做展示）：上手 = 完成 3 个；熟练 = 完成 10 个且一次通过率 ≥ 70%；资深 = 完成 30 个且一次通过率 ≥ 85%。 */
function stageOf(stats: EmployeeStats | undefined, metrics: MetricsView | undefined) {
  const done = stats?.completed ?? 0;
  const pass = metrics?.firstPassRate ?? 0;
  const stage = done >= 30 && pass >= .85 ? 3 : done >= 10 && pass >= .7 ? 2 : done >= 3 ? 1 : 0;
  const [target, rate] = ([[3, 0], [10, 70], [30, 85], [30, 85]] as const)[stage]!;
  return { stage, target, rate, xp: Math.min(1, done / target) };
}

function ratioNote(count: number | undefined, metric: string) {
  if (count === undefined) return '数据暂不可用';
  return count < METRICS_MIN_RATIO_SAMPLE ? `样本不足 · ${count}/${METRICS_MIN_RATIO_SAMPLE} 件` : metric;
}

function ago(at: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes <= 0) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

const pct = (value: number | null | undefined) => value == null ? '—' : Math.round(value * 100) + '%';
function duration(ms: number | null | undefined) {
  if (ms == null) return '—';
  if (ms < 60_000) return ms === 0 ? '0 分钟' : '不足 1 分钟';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`;
  return `${Number((ms / 3_600_000).toFixed(1))} 小时`;
}

export function Profile({ employee: initial, drill, canManage = false, record, overview, refresh, section }: {
  overview?: Overview | null; refresh?: () => void;
  employee: V3Employee; drill?: boolean; canManage?: boolean; record?: EmployeeRecordData;
  /** 在员工页主区单独展示“成长”或“经验（记忆）”，不显示档案头和标签栏。 */
  section?: 'growth' | 'memory';
}) {
  const [employee, setEmployee] = useState(initial);
  const [skillError, setSkillError] = useState<string>();
  useEffect(() => setEmployee(initial), [initial]);
  const [chosen, setTab] = useState<'overview' | 'work' | 'growth' | 'memory' | 'settings'>('overview');
  const tab = section ?? chosen;
  const separate = useEmployeeStats(record ? undefined : initial.id, initial.state);
  const { stats, failed, setStats } = record ?? separate;
  const [metrics, setMetrics] = useState<MetricsView>();
  useEffect(() => {
    let cancelled = false;
    setMetrics(undefined);
    void api.metrics(employee.id).then((value) => { if (!cancelled) setMetrics(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [employee.id]);
  const { stage, xp, target, rate } = stageOf(stats, metrics);
  const [conflictError, setConflictError] = useState<string>();
  const feed = (stats?.evolution ?? []).filter(item => item.type !== 'conflict'
    && (!item.memory || item.memory.state === 'active' || item.memory.state === 'proposed'));
  // 冲突一律由人决定（D8）：用新的 = 确认新记忆并忘掉原来的；保留原来的 = 忘掉新记忆。
  const resolve = async (item: Evolution, choice: 'new' | 'old') => {
    setConflictError(undefined);
    try {
      if (choice === 'new') {
        await shellApi.memoryDecision(item.memory!.id, { projectId: item.projectId!, expectedVersion: item.memory!.version, action: 'confirm' });
        await shellApi.memoryDecision(item.conflict!.id, { projectId: item.projectId!, expectedVersion: item.conflict!.version, action: 'forget' });
      } else {
        await shellApi.memoryDecision(item.memory!.id, { projectId: item.projectId!, expectedVersion: item.memory!.version, action: 'forget' });
      }
      setStats(await shellApi.employeeStats(employee.id));
    } catch (problem) { setConflictError(problem instanceof Error ? problem.message : '处理失败'); }
  };
  const working = employee.state === 'ready' && stats?.recent.find((item) => item.outcome === 'running');
  const weekly = metrics?.weeklyWallMs != null && metrics.weeklyWallLimitMs
    ? { used: metrics.weeklyWallMs, limit: metrics.weeklyWallLimitMs } : undefined;
  const status = employee.state !== 'ready' ? stateLabel[employee.state] ?? '状态待确认' : !stats ? '就绪' : working ? '工作中' : '空闲';
  const metricWindow = metrics ? `近 ${metrics.windowDays} 天` : '';
  const tabs = { overview: '概览', work: '工作', growth: '成长', memory: '记忆', settings: '设置' } as const;
  const reasonsTotal = (stats?.failureReasons ?? []).reduce((n, item) => n + item.count, 0);
  return <>
    {!section && <><div className="pro"><EmpAv employee={employee} lg /><div className="grow"><b>{employee.name}</b><div className="tiny">{employee.positionName ? employee.positionName + ' · ' : ''}{employee.skillLabel ?? ''}{employee.responsibility ? ` · ${employee.responsibility}` : ''}{stats && ' · ' + STAGES[stage]}</div></div>
      <span className={'chip' + (working ? ' run' : '')}>{status}</span></div>
    {drill && employee.canChat !== false && <div className="acts" style={{ margin: '0 0 4px' }}><a className="btn sm" href={`#/v3/dm/${encodeURIComponent(employee.id)}`}>单独聊</a></div>}
    <div className="seg2 five">{(Object.keys(tabs) as Array<keyof typeof tabs>).map((id) => <button key={id} type="button" className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{tabs[id]}{id === 'memory' && stats?.evolution?.some((item) => item.type === 'conflict') ? <i className="dotb" /> : null}</button>)}</div></>}
    {failed && <div className="tip" role="status">工作记录暂时无法读取。</div>}
    {tab === 'overview' && <>
      {canManage && refresh && employee.state === 'needs_setup' && <EmployeeAvailability shell employee={employee} refresh={refresh} />}
      {overview && refresh && <><div className="grp-t">负责项目</div>
        <EmployeeProjects shell employee={employee} overview={overview} refresh={refresh} /></>}
      <div className="kpis">
        <div className="kpi"><b>{pct(stats?.completionRate)}</b><span>任务完成率</span><small>{stats && `近 ${stats.windowDays} 天 · ${stats.completed}/${stats.total} 件`}</small></div>
        <div className="kpi"><b>{pct(metrics?.firstPassRate)}</b><span>一次通过率</span><small>{ratioNote(metrics?.sampleSize?.reviewed,metricWindow + ' · 首次审阅')}</small></div>
        <div className="kpi"><b>{metrics?.averageReworkRounds == null ? '—' : metrics.averageReworkRounds.toFixed(1)}</b><span>平均返工轮次</span><small>{metricWindow}</small></div>
        <div className="kpi"><b>{duration(stats?.leadTimeMedianMs)}</b><span>派活到首次验证通过</span><small>{stats && `近 ${stats.windowDays} 天 · 中位数`}</small></div>
        <div className="kpi"><b>{pct(metrics?.noInterventionRate)}</b><span>无需提问或审批</span><small>{ratioNote(metrics?.sampleSize?.accepted,metricWindow + ' · 审阅前')}</small></div>
        <div className="kpi"><b>{metrics?.modelCostMilli == null ? '—' : `${metrics.modelCostMilli.toLocaleString('zh-CN')} 毫`}</b><span>模型费用</span><small>{metrics?.modelCostMilli == null ? '暂无计费数据' : metricWindow}</small></div>
      </div>
      {weekly && <><div className="grp-t">近 7 天工时</div><div className="meter"><i style={{ width: `${Math.min(100, Math.round(weekly.used / weekly.limit * 100))}%` }} /></div><div className="tiny">{duration(weekly.used)} / {duration(weekly.limit)}</div></>}
      {stats?.daily && <><div className="grp-t">近 7 天完成</div><div className="spark big" role="img" aria-label={`每天完成 ${stats.daily.join('、')} 件`}>{stats.daily.map((count, i) => <i key={i} title={`${count} 件`} style={{ height: `${Math.round(count / Math.max(1, ...stats.daily!) * 100)}%` }} />)}</div></>}
      {stats && <><div className="grp-t">现在</div>
        <div className="now-box">{working ? <span>{`在做：${working.title}`}</span> : <span className="muted">{employee.state === 'ready' ? hasReadyProject(employee) ? '空闲，可以接活' : '尚无就绪项目' : status}</span>}</div></>}
      {stats?.queue?.length ? <><div className="grp-t">排队中 <span>{stats.queue.length}</span></div>{stats.queue.map((item) => <div key={item.taskId} className="done-i">{`· ${item.publicNumber} ${item.title}`}</div>)}</> : null}
    </>}
    {tab === 'work' && stats && <>
      <div className="grp-t">最近任务</div>
      {stats?.recent.length ? stats.recent.map((item) => <a href={replayLink(item.taskId)} key={item.taskId} className="task-i"><span className="mono muted">{item.publicNumber}</span><span className="grow">{item.title}</span>
        <span className={'chip ' + outcomeLabel[item.outcome][1]}>{outcomeLabel[item.outcome][0]}</span></a>) : <div className="empty">还没有任务。</div>}
      <div className="grp-t">没完成或返工的原因</div>
      {reasonsTotal ? stats!.failureReasons.map((item) => <div key={item.code} className="fail-r"><span>{reasonLabel[item.code] ?? item.code}</span>
        <div className="meter sm"><i style={{ width: `${Math.round(item.count / reasonsTotal * 100)}%`, background: 'var(--warn)' }} /></div><span className="tiny">{item.count}</span></div>)
        : <div className="tiny">{`近 ${stats?.windowDays ?? 30} 天没有失败或返工。`}</div>}
      <div className="tip">原因来自平台记录（验证失败、超出计划范围、退回意见），不是员工自述。</div>
    </>}
    {tab === 'growth' && <>
      {section && <><div className="grp-t">能力画像 <span>{metricWindow}</span></div>
        <div className="kpis four">
          <div className="kpi"><b>{pct(metrics?.firstPassRate)}</b><span>一次通过率</span><small>{ratioNote(metrics?.sampleSize?.reviewed, '首次审阅')}</small></div>
          <div className="kpi"><b>{metrics?.averageReworkRounds == null ? '—' : metrics.averageReworkRounds.toFixed(1)}</b><span>平均返工轮次</span></div>
          <div className="kpi"><b>{pct(metrics?.noInterventionRate)}</b><span>无需提问或审批</span><small>{ratioNote(metrics?.sampleSize?.accepted, '审阅前')}</small></div>
          <div className="kpi"><b>{duration(stats?.leadTimeMedianMs)}</b><span>派活到首次验证通过</span><small>中位数</small></div>
        </div>
        <div className="grp-t">待你决定的改进</div></>}
      {/* 主区成长页用同一份数据展示提议和配置版本：采纳后版本与回退立即更新。 */}
      <PrivateSkills id={employee.id} settings={section ? 'both' : false} onVersion={version => setEmployee({ ...employee, version })}
        {...(section ? { emptyHint: '暂时没有待你决定的改进。员工复盘出可复用的做法后会在这里提议，采纳后生成新的配置版本，可以回退。' } : {})} />
      {stats && <><div className="stage-bar">{STAGES.map((name, i) => <div key={name} className={'sb' + (i < stage ? ' done' : i === stage ? ' cur' : '')}><i /><span>{name}</span></div>)}</div>
      <div className="tiny" style={{ margin: '6px 0 2px' }}>
        {stage === 3 ? '已达到资深阶段' : `下一阶段「${STAGES[stage + 1]}」 · 近 ${stats.windowDays} 天完成 ${stats.completed}/${target} 件`}
        {stage < 3 && rate > 0 && <div>一次通过率需达 {rate}% · {metrics?.firstPassRate == null ? ratioNote(metrics?.sampleSize?.reviewed,'暂无数据') : metricWindow + ' ' + pct(metrics.firstPassRate)}</div>}
      </div>
      <div className="meter"><i style={{ width: `${Math.round(xp * 100)}%` }} /></div>
      <div className="tiny">阶段仅供参考，不改变权限。</div>
      <TrialBlock stats={stats} />
      <div className="grp-t">复盘与成长</div>
      {feed.some(item => item.memory?.state === 'proposed') && <div className="tip">建议经确认后才会生效。「仅记录」的内容保留在复盘中。</div>}
      <div className="feed2">{feed.length ? feed.map((item, i) => {
        const [label, tone] = evolutionLabel(item);
        return <div key={i} className="fi"><div className="fi-h"><span className={'chip ' + tone}>{label}</span>
          {item.category && <span className="chip">{categoryLabel[item.category]}</span>}{item.failureRetrospective && <span className="chip">失败复盘</span>}<span className="grow" /><span className="t">{ago(item.at)}</span></div>
          <div className="fi-b">{item.text}</div>
          {item.failureRetrospective && item.confidence != null && <div className="fi-s">经验可信度：{Math.round(item.confidence*100)}%</div>}
          {item.futureWhy && <div className="fi-s">{`对未来的帮助：${item.futureWhy}${item.futureScore != null ? `（${Math.round(item.futureScore * 100)}%）` : ''}`}</div>}
          <div className="fi-s">{`来源：${item.source}${item.evidence?.length ? ` · 证据：${item.evidence.map(evidenceLabel).join('、')}` : ''}`}</div></div>;
      }) : <div className="empty">完成任务后，可以在这里查看复盘建议和返工记录。</div>}</div></>}
    </>}
    {tab === 'memory' && <>
      {section && <div className="tip">经验只记稳定的项目约定、做法和协作偏好；一次性的答案和私聊不会记。待确认的建议经你确认后才会带入新任务，引用次数来自实际任务记录。</div>}
      {(stats?.evolution ?? []).filter((item) => item.type === 'conflict' && item.memory && item.conflict && item.projectId).map((item, i) => (
        <div key={i} className="need" style={{ marginBottom: 10 }}><div className="need-h"><b>记忆冲突，需要你确认</b></div>
          <div className="need-d">{`新：${item.text}`}<br />{`原来：${item.conflict!.text}`}</div>
          <div className="acts" style={{ marginTop: 8 }}>
            <button type="button" className="btn ink sm" onClick={() => void resolve(item, 'new')}>用新的</button>
            <button type="button" className="btn sm" onClick={() => void resolve(item, 'old')}>保留原来的</button></div></div>))}
      {conflictError && <div className="tiny" role="alert" style={{ color: 'var(--err)' }}>{conflictError}</div>}
      <EmployeeMemories employee={initial} refreshStats={() => {
        void shellApi.employeeStats(initial.id).then(setStats).catch(() => undefined);
      }} />
    </>}
    {tab === 'settings' && <>
      {canManage && refresh && <EmployeeAvailability key={employee.state} shell employee={employee} refresh={refresh} />}
      <EmployeeModelSettings key={employee.id} id={employee.id} onSave={version => setEmployee(prev => ({ ...prev, version }))} />
      {canManage && <KstaffReports employee={employee} overview={overview} />}
      <PrivateSkills id={employee.id} settings onVersion={version => setEmployee({ ...employee, version })} />
      {employee.skills?.includes('research') ? <div className="tip">只读检索，仅在私聊与群内发言。</div> : skillLabel.map(([id, baseLabel]) => {
        const label = employee.position === 'test' && id === 'code' ? '编写测试 · 交付 diff' : baseLabel;
        const on = (employee.skills ?? []).includes(id as never);
        const toggle = async () => {
          const next = on ? (employee.skills ?? []).filter((skill) => skill !== id) : [...(employee.skills ?? []), id];
          if (!next.length) { setSkillError('至少保留一项能力'); return; }
          setSkillError(undefined);
          try { setEmployee((await api.updateEmployeeSkills(employee.id, { expectedVersion: employee.version, skills: next })).employee); }
          catch (problem) { setSkillError(problem instanceof Error ? problem.message : '保存失败'); }
        };
        return <div key={id} className="set-r"><span className="grow">{label}</span><button type="button" aria-label={label} aria-pressed={on} className={'switch2' + (on ? ' on' : '')} disabled={!canManage} onClick={() => void toggle()} /></div>;
      })}
      {skillError && <div className="tiny" role="alert" style={{ color: 'var(--err)' }}>{skillError}</div>}
      {!canManage && <div className="tiny">你没有修改这名员工能力范围的权限。</div>}
      <div className="tip">能力开关决定它能做什么，实际权限还受项目权限和平台规则约束；改动只对新任务生效。</div>
    </>}
  </>;
}

const onboardingState: Record<string, [string, string]> = { done: ['已通过', 'ok'], failed: ['未通过', 'err'], cancelled: ['已取消', ''] };

/** 成长页：上岗体检、试用评估（前 5 个任务）、外部评测（只展示），结构与演示稿一致。 */
function TrialBlock({ stats }: { stats: EmployeeStats | undefined }) {
  if (!stats) return null;
  const { trial, evaluations, onboarding } = stats;
  const [label, tone] = onboarding ? onboardingState[onboarding.state] ?? ['进行中', 'run'] : ['', ''];
  return <>
    {onboarding && <><div className="grp-t">上岗体检</div><div className="fi"><div className="fi-h"><span className={'chip ' + tone}>{label}</span><span className="grow" /><a href={replayLink(onboarding.taskId)} className="record-replay">{onboarding.publicNumber} · 回放</a></div>
      <div className="fi-b">{onboarding.conclusion ?? `体检任务 ${onboarding.publicNumber} 还没有结论`}</div>{onboarding.gaps.map((gap, i) => <div key={i} className="fi-s">{`缺口：${gap}`}</div>)}</div></>}
    {trial && (trial.state === 'collecting'
      ? <><div className="grp-t">试用评估</div><div className="tiny">{`已完成 ${trial.finished} / ${trial.required} 个任务，满 ${trial.required} 个后生成评估`}</div></>
      : <><div className="grp-t">试用评估 <span>{`前 ${trial.finished} 个任务`}</span></div>
        <div className="kpis"><div className="kpi"><b>{pct(trial.firstPassRate)}</b><span>一次通过率</span></div><div className="kpi"><b>{trial.averageReworkRounds == null ? '—' : trial.averageReworkRounds.toFixed(1)}</b><span>平均返工轮次</span></div>
          <div className="kpi"><b>{pct(trial.verificationPassRate)}</b><span>验证通过率</span></div><div className="kpi"><b>{`${trial.outOfScopeCount} 次`}</b><span>超出计划范围</span></div></div>
        {trial.rejectReasons.map((reason, i) => <div key={i} className="fi-s">{`被退回：${reason}`}</div>)}</>)}
    {evaluations && evaluations.items.length > 0 && <><div className="grp-t">外部评测 <span>{`平均 ${pct(evaluations.average)}`}</span></div>
      {evaluations.items.map((item) => <div key={item.id} className="fi record-review"><div className="fi-h"><span className="chip">{item.source}</span><span className="grow" /><span className="t">{pct(item.score)}</span></div>
        <div className="fi-b">{item.note}</div><div className="ctx-chips" style={{ marginTop: 6 }}>{Object.entries(item.dimensions).map(([name, score]) => <span key={name} className="cchip">{`${evaluationLabel(name)} ${pct(score)}`}</span>)}
          {item.taskId && <a href={replayLink(item.taskId)} className="record-replay">查看回放</a>}</div></div>)}</>}
  </>;
}

function PrivateSkills({ id, settings, onVersion, emptyHint }: { id: string; settings: boolean | 'both'; onVersion?: (version: number) => void; emptyHint?: string }) {
  const showVersion = settings !== false, showProposals = settings !== true;
  const path = '/api/employees/' + encodeURIComponent(id) + '/skill-proposals';
  const [data, set] = useState<SkillReview>();
  const [error, fail] = useState('');
  const [busy, saving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    set(undefined);
    void rd<SkillReview>(path, { signal: controller.signal }).then(view => {
      if (!controller.signal.aborted && Array.isArray(view?.proposals)) set(view);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [path]);
  if (!data) return null;
  const decide = async (action: string, proposalId?: string) => {
    saving(true); fail('');
    try {
      const next = await post<SkillReview>(path, { expectedVersion: data.version, action, proposalId });
      set(next); onVersion?.(next.version);
    } catch (e) { fail(e instanceof Error ? e.message : '保存失败'); } finally { saving(false); }
  };
  return <>
    {showVersion && <div className="set-r"><span className="grow">员工配置 · 第 {data.revision} 版</span>
      {data.canRollback && <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('rollback')}>回退上次采纳</button>}</div>}
    {showProposals && !data.proposals.length && emptyHint && <div className="tiny">{emptyHint}</div>}
    {showProposals && data.proposals.map(item => <div className="mi" key={item.id}>
      <b>技能提议 · {item.title}</b><p>{item.skillDraft.entrypoint}</p><div className="tiny">{item.rationale}</div>
      <div className="acts"><a className="btn sm" href={'#/v3/g/' + encodeURIComponent(item.evidence)}>查看来源</a>
        <button type="button" className="btn sm ink" disabled={busy} onClick={() => void decide('adopt',item.id)}>采纳</button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('ignore',item.id)}>忽略</button></div>
    </div>)}
    {error && <div role="alert" className="tiny">{error}</div>}
  </>;
}
