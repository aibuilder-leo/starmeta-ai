import { TRIAL_LIMITS, type GrowthTrialPage, type TrialFailure, type TrialPolicy, type TrialReport, type TrialRun } from '@starmeta-ai/contracts/rd/browser';

const policies: Record<TrialPolicy, string> = { veto: '排除相近反例', contrast: '排除反例并补选相似正例' };
const failures: Record<TrialFailure, string> = {
  unavailable: '独立验证沙箱不可用', capacity: '验证名额不足', timeout: '超出时间预算', cancelled: '已取消',
  changed: '授权、题目或版本已变化', interrupted: '服务中断', acquire: '创建沙箱失败', execute: '执行失败',
  invalid_receipt: '回执校验失败', unstable: '重复结果不一致', release: '未确认沙箱已释放', baseline_mismatch: '基线与本地检索不一致',
};
const outcomes = { retain: '保留候选', reject: '淘汰候选', inconclusive: '证据不足' };
const reasons: Record<TrialReport['reason'], string> = {
  gain: '达到只读观察条件', insufficient: '独立题数量或覆盖不足', regression: '回归题未通过',
  boundary: '越过选入边界', harm: '正确率下降', no_gain: '正确率提升不足', uncertain: '差异尚不确定',
};
const points = (n: number) => (n > 0 ? '+' : '') + (n * 100).toFixed(1);
const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export function TrialDesign({ view }: { view: GrowthTrialPage }) {
  return <>
    <p className="gl-muted">仅比较任务目标能否触发这条方法。三组独立沙箱分别运行关闭、原版和候选，每组重复 {TRIAL_LIMITS.repetitions} 次。不改派工，不评估交付质量。</p>
    <div className="gl-design">
      <div className="gl-line"><strong>公开练习</strong><span>正确 / 总数</span></div>
      <div className="gl-line"><span>原版 · {view.baseline === 'memory' ? '本地经验检索' : '草稿触发条件'}</span>
        <span>{view.currentCorrect} / {view.publicTotal}</span></div>
      {view.options.map(opt => <div key={opt.policy} className="gl-line">
        <span>{policies[opt.policy]} {view.chosen === opt.policy && <span className="gl-state">入选</span>}</span>
        <span>{opt.publicCorrect} / {view.publicTotal}</span>
      </div>)}
    </div>
    <p className="gl-muted">只用公开正反例挑选候选，平分时优先保留原版选入范围。封存题只用于最终对照。</p>
  </>;
}

export function TrialCoverage({ groups }: Pick<GrowthTrialPage, 'groups'>) {
  const entries = [
    ['适用', groups.positive, TRIAL_LIMITS.minPositive],
    ['反例', groups.negative, TRIAL_LIMITS.minNegative],
    ['回归', groups.regression, TRIAL_LIMITS.minRegression],
    ['边界', groups.boundary, TRIAL_LIMITS.minBoundary],
  ] as const;
  const short = entries.some(([, n, min]) => n < min);
  return <>
    <div className="gl-coverage" aria-label="封存题覆盖">{entries.map(([label, n, min]) =>
      <div key={label}><span className="gl-muted">{label}</span><strong className={n < min ? 'gl-attention' : ''}>{n} / {min}</strong></div>)}</div>
    <p className="gl-muted">{short ? '未满最低题量。现在运行会消耗本批封存题，结果不能用于观察。' : '已达到最低题量。'}每个来源只计一次。</p>
  </>;
}

function Result({ report }: { report: TrialReport }) {
  const { wins, losses, ties, signProbability: p } = report;
  const fields = [
    ['正确', 'correct'], ['漏选', 'missed'], ['误选', 'unwanted'], ['回归错误', 'regressions'],
    ['越界', 'violations'], ['执行耗时 (ms)', 'elapsedMs'],
  ] as const;
  return <>
    <div className="gl-line"><strong className={report.result === 'retain' ? 'gl-recall-ok' : 'gl-attention'}>{outcomes[report.result]}</strong>
      <span>{reasons[report.reason]}</span></div>
    <p>候选比原版正确率变化 <strong>{points(report.gain)} 个百分点</strong></p>
    <p className="gl-muted">{wins} 胜 · {losses} 负 · {ties} 平，配对 95% 区间 [{points(report.lower)}, {points(report.upper)}] 个百分点，双侧符号检验 p {p < .001 ? '< 0.001' : '= ' + p.toFixed(3)}</p>
    <table aria-label="三组封存题对照">
      <thead><tr><th scope="col">{wins + losses + ties} 道独立题</th>{['关闭', '原版', '候选'].map(a => <th scope="col" key={a}>{a}</th>)}</tr></thead>
      <tbody>{fields.map(([title, field]) => <tr key={field}>
        <th scope="row">{title}</th>{report.arms.map(a => <td key={a.arm}>{a[field]}</td>)}
      </tr>)}</tbody>
    </table>
    <p className="gl-muted">保留需满足最低题量，回归与越界零错误，提升至少 {TRIAL_LIMITS.gain * 100} 个百分点，区间下界大于零且 p ≤ 0.05。</p>
  </>;
}

function Run({ run }: { run: TrialRun }) {
  return <div className="gl-run">
    <div className="gl-line"><strong>{policies[run.candidate]}</strong><span className="gl-muted">第 {run.attempt} 次 · {run.fingerprint.slice(0, 10)}</span></div>
    <p className="gl-muted"><time dateTime={run.startedAt}>{date.format(new Date(run.startedAt))}</time> · 用时 {(run.elapsedMs / 1000).toFixed(1)} / {run.budgetSeconds} 秒</p>
    {run.state === 'completed' ? <Result report={run.report} /> : <>
      <progress aria-label="已完成轮次" value={run.steps} max={9} />
      <p role="status">{run.state === 'running' ? '正在核对' : failures[run.failure] + '，不计成绩'} · {run.steps} / 9 轮</p>
    </>}
  </div>;
}

export function TrialHistory({ runs }: Pick<GrowthTrialPage, 'runs'>) {
  const [latest, ...previous] = runs;
  return latest ? <>
    <h4>最近一次试验</h4>
    <Run run={latest} />
    {!!previous.length && <details><summary>更早的试验（{previous.length}）</summary>
      {previous.map(run => <Run run={run} key={run.id} />)}
    </details>}
  </> : null;
}

export function TrialObservation({ value }: { value: NonNullable<GrowthTrialPage['observation']> }) {
  const states = { watching: '观察中', stopped: '已停止', expired: '已到期', changed: '条件变化，观察失效' };
  return <div className="gl-design">
    <div className="gl-line"><strong>{states[value.state]} · {value.percent}%</strong>
      <span className="gl-muted">{date.format(new Date(value.startedAt))} 至 {date.format(new Date(value.until))}</span></div>
    {value.state !== 'changed' && <p>已抽取 {value.sampled} 项 · 多选入 {value.added} 项 · 少选入 {value.removed} 项</p>}
  </div>;
}
