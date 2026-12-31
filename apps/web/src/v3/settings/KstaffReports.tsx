import { useEffect, useState } from 'react';
import { kstaffBeijingDay, kstaffNextAction, previousKstaffPeriod, type KstaffKind, type KstaffPeriod, type KstaffPreview,
  type KstaffScheduleInfo } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import { StarMark } from '../shell/Brand';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { KstaffOverview } from './KstaffOverview';
import { KstaffTiming } from './KstaffTiming';
import './kstaff.css';

const path = '/api/settings/kstaff';
const names = { 'work-report': '工作记录', metric: '核心指标', growth: '成长记录' };
const icons = { 'work-report': 'note', metric: 'activity', growth: 'tools' } as const;
const statuses = { pending: '等待回执', failed: '上报失败', success: '已入库', unknown: '上次结果未知' };
type Report = KstaffPreview['reports'][number];

function defaultPeriod(periodType: KstaffPeriod) {
  return { periodType, period: previousKstaffPeriod(periodType), initial: true };
}

export function KstaffReports() {
  const [{ periodType, period, initial }, select] = useState(() => defaultPeriod('weekly'));
  const setDate = (date: string) => select({ periodType, period: date, initial: false });
  const [preview, setPreview] = useState<KstaffPreview>();
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState<'preview' | 'submit' | 'replace' | 'receipt'>();
  const [confirm, setConfirm] = useState<KstaffKind>();
  const [checked, setChecked] = useState(false);
  const [timing, setTiming] = useState(false);
  const [error, setError] = useState('');
  const [controls, setControls] = useState<KstaffScheduleInfo>();
  const [scheduleError, setScheduleError] = useState(false);
  const schedule = controls?.schedule;
  const last = schedule?.last[periodType];
  const enabled = schedule ? Object.values(schedule.times).filter(Boolean).length : 0;
  const sending = busy !== undefined && busy !== 'preview';
  useEffect(() => {
    if (sending) return;
    const controller = new AbortController();
    const { signal } = controller;
    setControls(undefined); setScheduleError(false);
    void rd<KstaffScheduleInfo>(path + '/schedule', { signal })
      .then(result => { if (!signal.aborted) setControls(result); })
      .catch(() => { if (!signal.aborted) setScheduleError(true); });
    return () => controller.abort();
  }, [revision, sending]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setPreview(undefined); setConfirm(undefined); setError('');
    if (!period) { setBusy(undefined); return; }
    setBusy('preview');
    void rd<KstaffPreview>(path + '?' + new URLSearchParams({ periodType, period }), { signal })
      .then(result => {
        if (signal.aborted) return;
        // Don't strand new employees on a pre-employment period or override a manual choice.
        if (initial && result.dataStart > result.end && result.dataStart <= kstaffBeijingDay()) {
          select({ periodType, period: result.dataStart, initial: false });
        } else setPreview(result);
      })
      .catch(e => { if (!signal.aborted) setError(e instanceof Error ? e.message : '读取失败。'); })
      .finally(() => { if (!signal.aborted) setBusy(undefined); });
    return () => controller.abort();
  }, [periodType, period, initial, revision]);

  const send = async (report: Report) => {
    const action = preview && kstaffNextAction(report, preview.blocked);
    if (!action || busy || (action === 'replace' && !checked)) return;
    setBusy(action); setError(''); setConfirm(undefined);
    try {
      setPreview(await post<KstaffPreview>(path, { periodType, period, action, kind: report.kind, confirmation: report.confirmation }));
    } catch (problem) {
      setPreview(undefined);
      setError((problem instanceof Error ? problem.message : '请求失败。') + ' 请刷新预览，核对回执后再操作。');
    } finally { setBusy(undefined); }
  };
  return <section className="admin-card kstaff" aria-label="SkyCoder 工作报告">
    <div className="kstaff-head">
      <div className="kr-title"><StarMark /><div><h2>SkyCoder 工作报告</h2>
        <small>全部项目 · {controls?.employeeCode ? 'SkyCoder 工号 ' + controls.employeeCode : controls ? '仅预览' : 'KStaff'}</small></div>
      </div>
      {!timing && <button type="button" className="kr-config" disabled={!controls || !!busy}
        data-active={!!enabled && !schedule?.paused && !controls?.stopped} onClick={() => { setConfirm(undefined); setTiming(true); }}>
        <WorkspaceIcon name="history" />自动上报{controls && (schedule?.paused || (enabled && controls.stopped) ? ' · 已暂停' : enabled ? ' · 已开启' : ' · 关闭')}
      </button>}
    </div>
    {timing && controls ? <KstaffTiming {...controls}
      onSaved={next => setControls({ ...controls, schedule: next })} onClose={() => { setTiming(false); refresh(n => n + 1); }} /> :
    <>
      <div className="kstaff-period">
        <label>周期<select value={periodType} disabled={sending} onChange={e => select(defaultPeriod(e.target.value as KstaffPeriod))}>
          <option value="daily">日报</option><option value="weekly">周报</option><option value="monthly">月报</option>
        </select></label>
        <label>周期内任一天<input type="date" value={period} disabled={sending} onChange={e => setDate(e.target.value)} /></label>
        <button className="kstaff-primary" type="button" disabled={!period || !!busy} onClick={() => refresh(n => n + 1)}>刷新预览</button>
      </div>
      {busy && <small role="status">{busy === 'preview' ? '正在汇总记录…' : busy === 'receipt' ? '正在核验回执…' : '正在上报并核验回执…'}</small>}
      {error && <small role="alert">{error}</small>}
      {scheduleError && <small role="alert">排期读取失败，请刷新预览后重试。</small>}
      {schedule?.paused && <small role="alert">{schedule.paused}</small>}
      {!schedule?.paused && last?.status === 'attention' &&
        <div className="kstaff-head"><small role="alert">上次自动上报 · {last.period} · {last.message}</small>
          {last.period !== preview?.start && <button type="button" disabled={!!busy} onClick={() => setDate(last.period)}>查看该期</button>}</div>}
      {preview && <div className="kstaff-preview">
        <div className="kstaff-head">
          <strong>{preview.start}{preview.start !== preview.end && ' 至 ' + preview.end}</strong>
          <small>北京时间 · 预览不发送数据</small>
        </div>
        {preview.dataStart > preview.start && preview.dataStart <= preview.end &&
          <small>从上岗日 {preview.dataStart} 开始统计。</small>}
        <KstaffOverview data={preview.summary} daily={periodType === 'daily'} />
        <small className="kr-info">{preview.blocked ?? (schedule?.times[periodType] && !schedule.paused
          ? '已开启本类报告的自动上报。手动上报后，SkyCoder 会跳过同一笔记录。' : '请核对报告内容和 SkyCoder 工号，再逐项确认上报。')}</small>
        {preview.reports.map(report => {
          const { kind, receipt } = report;
          const action = kstaffNextAction(report, preview.blocked);
          const narrative = kind === 'work-report' && periodType !== 'monthly';
          return <div key={kind} className="kstaff-item">
            <div className="kstaff-head"><b><WorkspaceIcon name={icons[kind]} />{names[kind]}</b>
              {receipt && <span className="kstaff-badge" data-status={receipt.status} role="status">{report.changed && '上版'}{statuses[receipt.status]}</span>}
            </div>
            {report.sections.length > 0 && <div className={kind === 'metric' ? 'kstaff-metrics' : narrative ? 'kr-story' : 'kstaff-sections'}>
              {report.sections.map(section => <div key={section.title}>
                {narrative ? <h3>{section.title}</h3> : <small>{section.title}</small>}
                <p>{section.content}</p>
              </div>)}
            </div>}
            {report.notice && <small>{report.notice}</small>}
            {receipt?.recordId && <small>回执 {receipt.recordId}</small>}
            {receipt?.status === 'failed' && <small role="alert">请核对工号、指标和报文，距离上次提交超过 30 秒后再试。</small>}
            {report.blocked && <small>{report.blocked}</small>}
            {receipt?.status === 'unknown' && <small role="alert">请先到 KStaff 核对是否已入库，再决定是否重报。</small>}
            {action && (confirm === kind
              ? <><p>确认使用{preview.subject}工号 {preview.employeeCode} 上报{names[kind]}？平台会覆盖同周期已有记录。</p>
                {report.requiresOverwrite && <label className="kstaff-check">
                  <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
                  我已核对 KStaff 记录，确认需要覆盖
                </label>}
                <div className="kstaff-actions">
                  <button type="button" onClick={() => setConfirm(undefined)}>取消</button>
                  <button className="kstaff-primary" type="button" disabled={!!busy || (report.requiresOverwrite && !checked)} onClick={() => void send(report)}>
                    {report.requiresOverwrite ? '确认覆盖' : '确认上报'}
                  </button>
                </div></>
              : <div className="kstaff-actions"><button disabled={!!busy} type="button"
                onClick={() => { setChecked(false); if (action === 'receipt') void send(report); else setConfirm(kind); }}>
                {action === 'receipt' ? '核验回执' : (report.requiresOverwrite ? '重新上报' : '上报') + names[kind]}
              </button></div>)}
          </div>;
        })}
      </div>}
    </>}
  </section>;
}
