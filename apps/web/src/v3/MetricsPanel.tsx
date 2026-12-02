import { useEffect, useState } from 'react';
import { RdApiError } from '../studio/api';
import { v3Link } from './copy';
import { api } from './api';
import { ListShell, Metric } from './ui';

const ratio = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

export function formatHours(ms: number): string {
  return `${number.format(ms / 3_600_000)} 小时`;
}

export function MetricsPanel({ employeeId, refreshKey, preview = false }: { employeeId?: string; refreshKey: number; preview?: boolean }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.metrics>> | 'failed' | 'unavailable' | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    api.metrics(employeeId).then((value) => { if (!cancelled) setResult(value); })
      .catch((error: unknown) => {
        if (!cancelled) setResult(error instanceof RdApiError && error.status === 404 ? 'unavailable' : 'failed');
      });
    return () => { cancelled = true; };
  }, [employeeId, refreshKey, retry]);

  if (result === 'unavailable' && preview) return <p className="v3-empty" role="status">该预发快照未提供指标。</p>;
  if (result === null || typeof result === 'string') {
    return <ListShell state={result === null ? 'loading' : 'failed'} testId="metrics" onRetry={() => {
      setResult(null); setRetry((value) => value + 1);
    }}>{null}</ListShell>;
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
