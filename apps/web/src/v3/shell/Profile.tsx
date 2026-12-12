import { useEffect, useState } from 'react';
import { evaluationLabel } from '@starmeta-ai/contracts/rd/browser';
import { rd, post } from '../http';
import type { SkillReview, MemoryRecord, MetricsView } from '@starmeta-ai/contracts/rd';
import { api } from '../api';
import type { V3Employee } from '../types';
import { shellApi, type EmployeeStats } from './api';
import { EmpAv } from './parts';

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
const categoryLabel = { rule: '规则', coding: '编码方式', description: '描述方式' } as const;
const evolutionLabel = { learn: ['学到', 'ok'], fix: ['被纠正', 'warn'], noted: ['仅记录', ''], conflict: ['记忆冲突', 'warn'] } as const;
const evidenceLabel = (ref: string) => ref === 'decision' ? '审阅决定' : ref === 'plan' ? '计划' : ref === 'files' ? '改动' : ref.replace(/^comment:/, '行评 #');
const outcomeLabel = { accepted: ['已合并', 'ok'], reworked: ['返工后通过', 'warn'], failed: ['未完成', 'err'], cancelled: ['已取消', ''], running: ['进行中', 'run'] } as const;
const skillLabel: Array<[string, string]> = [['code', '写代码并提 PR'], ['review', '评审'], ['observe', '问题分析'], ['release', '非生产发布']];

/** 升级规则（只做展示）：上手 = 完成 3 个；熟练 = 完成 10 个且一次通过率 ≥ 70%；资深 = 完成 30 个且一次通过率 ≥ 85%。 */
const NEXT_RULE = ['完成 3 个任务', '完成 10 个任务且一次通过率 ≥ 70%', '完成 30 个任务且一次通过率 ≥ 85%', '已是最高阶段'];
function stageOf(stats: EmployeeStats | undefined, metrics: MetricsView | undefined): { stage: number; xp: number } {
  const done = stats?.completed ?? 0;
  const pass = metrics?.firstPassRate ?? 0;
  const stage = done >= 30 && pass >= .85 ? 3 : done >= 10 && pass >= .7 ? 2 : done >= 3 ? 1 : 0;
  const next = [[3, 0], [10, .7], [30, .85], [30, .85]][stage]!;
  return { stage, xp: Math.min(1, done / next[0]!, next[1] ? pass / next[1] : 1) };
}

function ago(at: string): string {
  const days = Math.floor((Date.now() - Date.parse(at)) / 86_400_000);
  return days <= 0 ? '刚刚' : `${days} 天前`;
}

const pct = (value: number | null | undefined) => value == null ? '—' : Math.round(value * 100) + '%';
const hours = (ms: number | null | undefined) => ms == null ? '—' : ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} 分钟` : `${(ms / 3_600_000).toFixed(1)} 小时`;

export function Profile({ employee: initial, drill, canManage = false }: { employee: V3Employee; drill?: boolean; canManage?: boolean }) {
  const [employee, setEmployee] = useState(initial);
  const [skillError, setSkillError] = useState<string>();
  useEffect(() => setEmployee(initial), [initial]);
  const [tab, setTab] = useState<'overview' | 'work' | 'growth' | 'memory' | 'settings'>('overview');
  const [stats, setStats] = useState<EmployeeStats>();
  const [metrics, setMetrics] = useState<MetricsView>();
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  useEffect(() => {
    let cancelled = false;
    void shellApi.employeeStats(employee.id).then((value) => { if (!cancelled) setStats(value); }).catch(() => undefined);
    void api.metrics(employee.id).then((value) => { if (!cancelled) setMetrics(value); }).catch(() => undefined);
    void api.employeeMemories(employee.id).then((value) => { if (!cancelled) setMemories(value.memories.filter((item) => item.state !== 'purged')); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [employee.id]);
  const { stage, xp } = stageOf(stats, metrics);
  const [conflictError, setConflictError] = useState<string>();
  type Evolution = NonNullable<EmployeeStats['evolution']>[number];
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
  const working = employee.state === 'ready' && (stats?.recent.some((item) => item.outcome === 'running') ?? false);
  const weekly = metrics?.weeklyWallMs != null && metrics.weeklyWallLimitMs ? [metrics.weeklyWallMs / 3_600_000, metrics.weeklyWallLimitMs / 3_600_000] : null;
  const tabs = { overview: '概览', work: '工作', growth: '成长', memory: '记忆', settings: '设置' } as const;
  const reasonsTotal = (stats?.failureReasons ?? []).reduce((n, item) => n + item.count, 0);
  return <>
    <div className="pro"><EmpAv employee={employee} lg /><div className="grow"><b>{employee.name}</b><div className="tiny">{employee.positionName ? employee.positionName + ' · ' : ''}{employee.skillLabel ?? ''}{employee.responsibility ? ` · ${employee.responsibility}` : ''} · {STAGES[stage]}</div></div>
      <span className={'chip' + (working ? ' run' : '')}>{employee.state === 'paused' ? '已暂停' : working ? '工作中' : '空闲'}</span></div>
    {drill && <div className="acts" style={{ margin: '0 0 4px' }}><a className="btn sm" href={`#/v3/dm/${encodeURIComponent(employee.id)}`}>单独聊</a></div>}
    <div className="seg2 five">{(Object.keys(tabs) as Array<keyof typeof tabs>).map((id) => <button key={id} type="button" className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{tabs[id]}{id === 'memory' && stats?.evolution?.some((item) => item.type === 'conflict') ? <i className="dotb" /> : null}</button>)}</div>
    {tab === 'overview' && <>
      <div className="kpis">
        <div className="kpi"><b>{pct(stats?.completionRate)}</b><span>任务完成率</span><small>{stats ? `${stats.completed}/${stats.total} 件` : ''}</small></div>
        <div className="kpi"><b>{pct(metrics?.firstPassRate)}</b><span>一次通过率</span><small>无需返工</small></div>
        <div className="kpi"><b>{metrics?.averageReworkRounds == null ? '—' : metrics.averageReworkRounds.toFixed(1)}</b><span>平均返工轮次</span></div>
        <div className="kpi"><b>{hours(stats?.leadTimeMedianMs)}</b><span>派活到 PR</span><small>中位数</small></div>
        <div className="kpi"><b>{pct(metrics?.noInterventionRate)}</b><span>无人工干预</span><small>没被问、没触发确认</small></div>
        <div className="kpi"><b>{metrics?.modelCostMilli == null ? '—' : `¥${Math.round(metrics.modelCostMilli / 1000)}`}</b><span>近 7 天费用</span></div>
      </div>
      {weekly && <><div className="grp-t">本周用量</div><div className="meter"><i style={{ width: `${Math.min(100, Math.round(weekly[0]! / weekly[1]! * 100))}%` }} /></div><div className="tiny">{Math.round(weekly[0]!)} / {Math.round(weekly[1]!)} 小时</div></>}
      {stats?.daily && <><div className="grp-t">近 7 天完成</div><div className="spark big">{stats.daily.map((count, i) => <i key={i} style={{ height: `${Math.round(count / Math.max(1, ...stats.daily!) * 100)}%` }} />)}</div></>}
      <div className="grp-t">现在</div>
      <div className="now-box">{working ? <span>{`在做：${stats?.recent.find((item) => item.outcome === 'running')?.title ?? ''}`}</span> : <span className="muted">空闲，可以接活</span>}</div>
      {stats?.queue?.length ? <><div className="grp-t">排队中 <span>{stats.queue.length}</span></div>{stats.queue.map((item) => <div key={item.taskId} className="done-i">{`· ${item.publicNumber} ${item.title}`}</div>)}</> : null}
    </>}
    {tab === 'work' && <>
      <div className="grp-t">最近任务</div>
      {stats?.recent.length ? stats.recent.map((item) => <div key={item.taskId} className="task-i"><span className="mono muted">{item.publicNumber}</span><span className="grow">{item.title}</span>
        <span className={'chip ' + outcomeLabel[item.outcome][1]}>{outcomeLabel[item.outcome][0]}</span></div>) : <div className="empty">还没有任务。</div>}
      <div className="grp-t">没完成或返工的原因</div>
      {reasonsTotal ? stats!.failureReasons.map((item) => <div key={item.code} className="fail-r"><span>{reasonLabel[item.code] ?? item.code}</span>
        <div className="meter sm"><i style={{ width: `${Math.round(item.count / reasonsTotal * 100)}%`, background: 'var(--warn)' }} /></div><span className="tiny">{item.count}</span></div>)
        : <div className="tiny">{`近 ${stats?.windowDays ?? 30} 天没有失败或返工。`}</div>}
      <div className="tip">原因来自平台记录（验证失败、超出计划范围、退回意见），不是员工自述。</div>
    </>}
    {tab === 'growth' && <>
      <PrivateSkills id={employee.id} settings={false} onVersion={version => setEmployee({ ...employee, version })} />
      <div className="stage-bar">{STAGES.map((name, i) => <div key={name} className={'sb' + (i < stage ? ' done' : i === stage ? ' cur' : '')}><i /><span>{name}</span></div>)}</div>
      <div className="tiny" style={{ margin: '6px 0 2px' }}>{`距离「${STAGES[Math.min(stage + 1, 3)]}」还差：${NEXT_RULE[stage]} · 阶段只做展示，不改变权限`}</div>
      <div className="meter"><i style={{ width: `${Math.round(xp * 100)}%` }} /></div>
      <TrialBlock stats={stats} />
      <div className="grp-t">自进化动态</div>
      <div className="feed2">{stats?.evolution?.some((item) => item.type !== 'conflict') ? stats.evolution.filter((item) => item.type !== 'conflict').map((item, i) => (
        <div key={i} className="fi"><div className="fi-h"><span className={'chip ' + evolutionLabel[item.type][1]}>{evolutionLabel[item.type][0]}</span>
          {item.category && <span className="chip">{categoryLabel[item.category]}</span>}<span className="grow" /><span className="t">{ago(item.at)}</span></div>
          <div className="fi-b">{item.text}</div>
          {item.futureWhy && <div className="fi-s">{`对未来的帮助：${item.futureWhy}${item.futureScore != null ? `（${Math.round(item.futureScore * 100)}%）` : ''}`}</div>}
          <div className="fi-s">{`来源：${item.source}${item.evidence?.length ? ` · 证据：${item.evidence.map(evidenceLabel).join('、')}` : ''}`}</div></div>))
        : <div className="empty">完成任务后这里会记录它学到了什么。</div>}</div>
    </>}
    {tab === 'memory' && <>
      {(stats?.evolution ?? []).filter((item) => item.type === 'conflict' && item.memory && item.conflict && item.projectId).map((item, i) => (
        <div key={i} className="need" style={{ marginBottom: 10 }}><div className="need-h"><b>记忆冲突，需要你确认</b></div>
          <div className="need-d">{`新：${item.text}`}<br />{`原来：${item.conflict!.text}`}</div>
          <div className="acts" style={{ marginTop: 8 }}>
            <button type="button" className="btn ink sm" onClick={() => void resolve(item, 'new')}>用新的</button>
            <button type="button" className="btn sm" onClick={() => void resolve(item, 'old')}>保留原来的</button></div></div>))}
      {conflictError && <div className="tiny" role="alert" style={{ color: 'var(--err)' }}>{conflictError}</div>}
      <div className="mem-list">{memories.length ? memories.map((memory) => <div key={memory.id} className="mi">{memory.text}</div>) : <div className="empty">还没有记忆。</div>}</div>
      <div className="tip">{`记忆只属于${employee.name}；和已有记忆矛盾时一律先问你，不会自动覆盖。`}</div>
    </>}
    {tab === 'settings' && <>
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
      {!canManage && <div className="tiny">只有项目负责人可以修改能力范围。</div>}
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
    {onboarding && <><div className="grp-t">上岗体检</div><div className="fi"><div className="fi-h"><span className={'chip ' + tone}>{label}</span><span className="grow" /></div>
      <div className="fi-b">{onboarding.conclusion ?? `体检任务 ${onboarding.publicNumber} 还没有结论`}</div>{onboarding.gaps.map((gap, i) => <div key={i} className="fi-s">{`缺口：${gap}`}</div>)}</div></>}
    {trial && (trial.state === 'collecting'
      ? <><div className="grp-t">试用评估</div><div className="tiny">{`已完成 ${trial.finished} / ${trial.required} 个任务，满 ${trial.required} 个后生成评估`}</div></>
      : <><div className="grp-t">试用评估 <span>{`前 ${trial.finished} 个任务`}</span></div>
        <div className="kpis"><div className="kpi"><b>{pct(trial.firstPassRate)}</b><span>一次通过率</span></div><div className="kpi"><b>{trial.averageReworkRounds == null ? '—' : trial.averageReworkRounds.toFixed(1)}</b><span>平均返工轮次</span></div>
          <div className="kpi"><b>{pct(trial.verificationPassRate)}</b><span>验证通过率</span></div><div className="kpi"><b>{`${trial.outOfScopeCount} 次`}</b><span>超出计划范围</span></div></div>
        {trial.rejectReasons.map((reason, i) => <div key={i} className="fi-s">{`被退回：${reason}`}</div>)}</>)}
    {evaluations && evaluations.items.length > 0 && <><div className="grp-t">外部评测 <span>{`平均 ${pct(evaluations.average)}`}</span></div>
      {evaluations.items.map((item) => <div key={item.id} className="fi"><div className="fi-h"><span className="chip">{item.source}</span><span className="grow" /><span className="t">{pct(item.score)}</span></div>
        <div className="fi-b">{item.note}</div><div className="ctx-chips" style={{ marginTop: 6 }}>{Object.entries(item.dimensions).map(([name, score]) => <span key={name} className="cchip">{`${evaluationLabel(name)} ${pct(score)}`}</span>)}</div></div>)}</>}
  </>;
}

function PrivateSkills({ id, settings, onVersion }: { id: string; settings: boolean; onVersion?: (version: number) => void }) {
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
    {settings && <div className="set-r"><span className="grow">员工配置 · 第 {data.revision} 版</span>
      {data.canRollback && <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('rollback')}>回退上次采纳</button>}</div>}
    {!settings && data.proposals.map(item => <div className="mi" key={item.id}>
      <b>技能提议 · {item.title}</b><p>{item.skillDraft.entrypoint}</p><div className="tiny">{item.rationale}</div>
      <div className="acts"><a className="btn sm" href={'#/v3/g/' + encodeURIComponent(item.evidence)}>查看来源</a>
        <button type="button" className="btn sm ink" disabled={busy} onClick={() => void decide('adopt',item.id)}>采纳</button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('ignore',item.id)}>忽略</button></div>
    </div>)}
    {error && <div role="alert" className="tiny">{error}</div>}
  </>;
}
