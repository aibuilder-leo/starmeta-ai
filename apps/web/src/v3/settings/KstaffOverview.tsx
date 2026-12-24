import { useState } from 'react';
import { METRICS_MIN_RATIO_SAMPLE, type KstaffSummary } from '@starmeta-ai/contracts/rd/browser';
import { Ring } from '../shell/parts';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const shortDate = (date: string) => date.slice(5).replace('-', '/');

function Activity({ days }: { days: KstaffSummary['activity'] }) {
  const [index, select] = useState<number>();
  const point = index === undefined ? undefined : days[index];
  const max = Math.max(...days.flatMap(d => [d.received, d.accepted]));
  const compact = days.length > 7;
  return <div className="kr-chart" role="group" aria-label="每日接单和验收">
    <div className="kstaff-head">
      <b>工作趋势</b>
      <div className="kr-legend">
        {point && <span>{shortDate(point.date)}</span>}
        <span><i />接单 {point?.received}</span>
        <span><i />验收通过 {point?.accepted}</span>
      </div>
    </div>
    {max ? <div className="kr-plot">
      <div className="kr-axis" aria-hidden="true"><span>{max}</span><span>0</span></div>
      <div className={'kr-bars' + (compact ? ' kr-month' : '')} onMouseLeave={() => select(undefined)}>
        {days.map(({ date, received, accepted }, i) => {
          const label = compact ? (i === 0 || i === days.length - 1 || (i % 5 === 0 && i < days.length - 3) ? date.slice(8) : '')
            : weekdays[new Date(date).getUTCDay()];
          return <button type="button" key={date} className={point?.date === date ? 'kr-active' : ''}
            onFocus={() => select(i)} onBlur={() => select(undefined)} onMouseEnter={() => select(i)} onClick={() => select(i)}
            aria-label={`${date} 接单 ${received} 项，验收通过 ${accepted} 项`}>
            <span style={{ height: received * 100 / max + '%' }} /><span style={{ height: accepted * 100 / max + '%' }} />
            <small aria-hidden="true">{label}</small>
          </button>;
        })}
      </div>
    </div> : <p className="kr-empty"><WorkspaceIcon name="activity" />本期暂无接单或验收通过的记录</p>}
    {max > 0 && <small>按接单日和本期首次验收通过日分别统计，可能包含之前接到的任务。</small>}
  </div>;
}

export function KstaffOverview({ data, daily }: { data: KstaffSummary; daily: boolean }) {
  const rate = data.firstPassRate;
  return <div className="kr-overview">
    <div className="kr-numbers">
      <div><div><WorkspaceIcon name="inbox" />新接工作项</div><strong>{data.received}</strong>
        <small>{data.projects} 个项目 · {data.children} 个协作子任务</small></div>
      <div><div><WorkspaceIcon name="task" />人工验收通过</div><strong>{data.accepted}</strong>
        <small>本期共审阅 {data.reviewed} 项</small></div>
      {daily ? <div><div><WorkspaceIcon name="review" />验证通过</div><strong>{data.verified}</strong>
        <small>按主工作项去重</small></div> :
        <div><div><WorkspaceIcon name="activity" />一次通过率</div>
          <strong>{rate === null ? '—' : rate.toFixed(1) + '%'}</strong>
          {rate !== null && <span aria-hidden="true"><Ring pct={rate / 100} size={40} /></span>}
          <small>{rate === null ? `审阅不足 ${METRICS_MIN_RATIO_SAMPLE} 项，暂不计算` : '以首次审阅结果为准'}</small>
        </div>}
    </div>
    {!daily && data.activity.length > 0 && <Activity days={data.activity} />}
  </div>;
}
