import { useState } from 'react';
import { KstaffPeriod, type KstaffSchedule, type KstaffScheduleInfo, type KstaffTimes } from '@starmeta-ai/contracts/rd/browser';
import { writeRequest } from '../http';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';

const periods = KstaffPeriod.options;
const labels = { daily: '日报', weekly: '周报', monthly: '月报' };
const frequency = { daily: '每天汇总前一天', weekly: '每周一汇总上周', monthly: '每月 1 日汇总上月' };
const suggestions = { daily: '00:10', weekly: '09:00', monthly: '09:30' };
const beijing = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function KstaffTiming({ schedule, employeeCode: code, stopped, onSaved, onClose }: KstaffScheduleInfo & {
  onSaved: (value: KstaffSchedule) => void; onClose: () => void;
}) {
  const [times, setTimes] = useState<KstaffTimes>(() => schedule?.times ?? { daily: null, weekly: null, monthly: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState(false);
  const enabled = periods.filter(k => times[k] !== null);
  const changed = schedule && (schedule.paused || periods.some(k => times[k] !== schedule.times[k]));
  const change = (type: KstaffPeriod, value: string | null) => {
    setTimes({ ...times, [type]: value }); setConfirm(false); setSaved(false); setError('');
  };
  const save = async () => {
    if (!schedule || !changed || busy) return;
    if (enabled.length && !confirm) { setConfirm(true); return; }
    setBusy(true); setError('');
    try {
      const next = await writeRequest<KstaffSchedule>('/api/settings/kstaff/schedule', 'PUT', { times, expectedVersion: schedule.version });
      onSaved(next); setConfirm(false); setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '排期保存失败，请刷新后重试。');
      setConfirm(false);
    } finally { setBusy(false); }
  };
  return <div className="kr-schedule">
    <div><strong>自动上报</strong><p>按北京时间发送已结束周期的报告。日报只发工作记录，周报和月报还会发送核心指标及已确认的成长记录。</p></div>
    {!schedule && <p className="kr-info">SkyCoder 正式上岗后，配置工号、指标和专用凭证即可开启。下方为建议时间。</p>}
    {schedule?.paused && <p role="alert">{schedule.paused}</p>}
    {stopped && <p role="status">平台已紧急停用。可关闭所有排期，恢复后再开启。</p>}
    {periods.map(type => {
      const time = times[type], next = schedule?.next[type], last = schedule?.last[type];
      return <div className="kr-job" key={type}>
        <div><b>{labels[type]}</b><small>{frequency[type]}</small></div>
        <input type="time" aria-label={labels[type] + '时间'} value={time ?? suggestions[type]} disabled={busy || time === null || !schedule || stopped}
          onChange={e => change(type, e.target.value)} />
        <button className="kr-toggle" role="switch" type="button" aria-label={'自动上报' + labels[type]}
          aria-checked={time !== null} disabled={!schedule || busy || (stopped && time === null)}
          onClick={() => change(type, time === null ? suggestions[type] : null)} />
        {next && !schedule?.paused && !stopped && time === schedule?.times[type] &&
          <small className="kr-next"><WorkspaceIcon name="history" size={14} />下次 {beijing.format(new Date(next))}</small>}
        {last && <small className="kr-job-result" data-status={last.status}>上次 · {last.period} {labels[type]} · {last.message}</small>}
      </div>;
    })}
    <small>只自动发送新报告。已报过、需要更正或结果不明的记录，留给管理员核对。关闭排期不会撤回已发出的请求。</small>
    {confirm && <div className="kr-info">确认用 SkyCoder 工号 {code} 自动上报{enabled.map(k => labels[k]).join('、')}？保存后无需逐项确认。请确保只有这套 SkyCoder 在使用该工号，避免覆盖其他来源的记录。</div>}
    {error && <small role="alert">{error}</small>}
    {saved && <div className="kr-info" role="status">{enabled.length ? '已保存排期，可在上方查看下次上报时间。' : '已关闭自动上报。'}</div>}
    <div className="kstaff-actions">
      <button type="button" disabled={busy} onClick={() => confirm ? setConfirm(false) : onClose()}>{confirm ? '取消' : '返回报告'}</button>
      {schedule && <button type="button" className="kstaff-primary" disabled={busy || !changed || enabled.some(k => !times[k]) || (stopped && enabled.length > 0)}
        onClick={() => void save()}>{busy ? '保存中…' : confirm ? '确认开启' : changed && !enabled.length ? '关闭自动上报' : '保存排期'}</button>}
    </div>
  </div>;
}
