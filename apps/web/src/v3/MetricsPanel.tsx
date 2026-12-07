import { useEffect, useState } from 'react';
import { RdApiError } from '../studio/api';
import { v3Link } from './copy';
import { api } from './api';
import { Button, ListShell, Metric } from './ui';

const ratio = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

export function formatHours(ms: number): string {
  return `${number.format(ms / 3_600_000)} 小时`;
}

type MetricsResult = Awaited<ReturnType<typeof api.metrics>>;

export function useMetrics(employeeId: string | undefined | null, refreshKey: number) {
  const [result, setResult] = useState<MetricsResult | 'failed' | 'unavailable' | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (employeeId === null) return;
    let cancelled = false;
    api.metrics(employeeId).then((value) => { if (!cancelled) setResult(value); })
      .catch((error: unknown) => {
        if (!cancelled) setResult(error instanceof RdApiError && error.status === 404 ? 'unavailable' : 'failed');
      });
    return () => { cancelled = true; };
  }, [employeeId, refreshKey, retry]);

  return { result, retry: () => { setResult(null); setRetry((value) => value + 1); } };
}

type MetricsRead = ReturnType<typeof useMetrics>;

export function MetricsSummary({ metrics }: { metrics: MetricsRead }) {
  const { result, retry } = metrics;
  if (result === null) return <p className="v3-subline" role="status">正在读取近 7 天指标…</p>;
  if (typeof result === 'string') return <p className="v3-subline" role="status">近 7 天指标暂不可用。 <Button kind="ghost" onClick={retry}>重试</Button></p>;
  return <p className="v3-metrics-summary" data-testid="employee-metrics-summary">
    <span>近 {result.windowDays} 天</span>
    <span>采纳 {result.acceptedCount}</span>
    <span>首次通过率 {result.firstPassRate === null ? '样本不足' : ratio.format(result.firstPassRate)}</span>
    <span>周用量 {result.weeklyWallMs === null || result.weeklyWallLimitMs === null ? '数据未提供' : formatHours(result.weeklyWallMs) + ' / ' + formatHours(result.weeklyWallLimitMs)}</span>
  </p>;
}

/** 工作台底部的一行指标；样本不足时只写一句说明，不放大“样本不足”。 */
export function MetricsLine({ refreshKey }: { refreshKey: number }) {
  const { result, retry } = useMetrics(undefined, refreshKey);
  if (result === null) return null;
  if (typeof result === 'string') return <p className="v3-metrics-line v3-muted" data-testid="desk-metrics" role="status">近 7 天指标暂不可用。 <Button kind="ghost" onClick={retry}>重试</Button></p>;
  const { windowDays, sampleSize, firstPassRate, noInterventionRate } = result;
  const parts = [`近 ${windowDays} 天被采纳的成果 ${result.acceptedCount} 件`];
  if (result.mergedCount !== undefined) parts.push(`已合并 ${result.mergedCount} · 待合并 ${result.acceptedAwaitingMerge ?? 0}`);
  if (firstPassRate !== null) parts.push(`首次通过率 ${ratio.format(firstPassRate)}（${sampleSize.reviewed} 件已评审）`);
  if (noInterventionRate !== null) parts.push(`无人干预完成率 ${ratio.format(noInterventionRate)}`);
  if (result.falsePass) parts.push(`假通过 ${result.falsePass.deliveryVersionCount}`);
  if (firstPassRate === null && noInterventionRate === null) parts.push('评审样本不足，暂不计算通过率');
  return <p className="v3-metrics-line" data-testid="desk-metrics">{parts.map((part, index) => <span key={index}>{part}</span>)}</p>;
}

export function MetricsPanel({ employeeId, refreshKey, preview = false }: { employeeId?: string; refreshKey: number; preview?: boolean }) {
  const metrics = useMetrics(employeeId, refreshKey);
  return <MetricsDetails employeeId={employeeId} metrics={metrics} preview={preview} />;
}

export function MetricsDetails({ employeeId, metrics, preview = false }: { employeeId?: string; metrics: MetricsRead; preview?: boolean }) {
  const { result, retry } = metrics;
  if (result === 'unavailable' && preview) return <p className="v3-empty" role="status">该预发快照未提供指标。</p>;
  if (result === null || typeof result === 'string') {
    return <ListShell state={result === null ? 'loading' : 'failed'} testId="metrics" onRetry={retry}>{null}</ListShell>;
  }
  const { windowDays, sampleSize, firstPassRate, noInterventionRate, averageReworkRounds, weeklyWallMs, weeklyWallLimitMs, modelCostMilli } = result;
  return (
    <div className="v3-metric-grid" data-testid={employeeId ? 'employee-metrics' : 'desk-metrics'}>
      <Metric label={`近 ${windowDays} 天被采纳的成果`} value={String(result.acceptedCount)} />
      <Metric label="首次通过率" value={firstPassRate === null ? '样本不足' : ratio.format(firstPassRate)} hint={`${sampleSize.reviewed} 件已评审`} />
      {result.falsePass ? <div>
        <Metric label="假通过" value={String(result.falsePass.deliveryVersionCount)} hint={result.falsePass.workItemCount + ' 件工作项'} />
        {result.falsePass.deliveries.length > 0 && <details>
          <summary>查看标记版本</summary>
          <ul className="v3-rows">{result.falsePass.deliveries.map((item) => <li key={item.taskId + ':' + item.deliveryVersion}>
            <a href={v3Link('/w/' + encodeURIComponent(item.taskId) + '?delivery=' + item.deliveryVersion)}>{item.taskId} · v{item.deliveryVersion}</a>
          </li>)}</ul>
          {result.falsePass.truncated && <p>列表仅展示最近 100 个版本。</p>}
        </details>}
      </div> : preview ? <Metric label="假通过" value="数据未提供" /> : null}
      <Metric label="无人干预完成率" value={noInterventionRate === null ? '样本不足' : ratio.format(noInterventionRate)} hint={`${sampleSize.accepted} 件已采纳`} />
      {(employeeId || preview) && <Metric label="平均返工轮次" value={averageReworkRounds === null ? '暂无采纳成果' : number.format(averageReworkRounds)} />}
      {employeeId && weeklyWallMs !== null && weeklyWallLimitMs !== null &&
        <Metric label="周预算用量" value={`${formatHours(weeklyWallMs)} / ${formatHours(weeklyWallLimitMs)}`} hint="按近 7 天更新的工作项累计" />}
      {(employeeId || preview) && <Metric label="模型费用" value={modelCostMilli === null ? '费用未知' : `${number.format(modelCostMilli)} 毫`} hint={`按近 ${windowDays} 天更新的工作项累计`} />}
    </div>
  );
}
