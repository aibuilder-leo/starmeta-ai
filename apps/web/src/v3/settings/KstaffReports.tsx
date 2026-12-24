import { useState } from 'react';
import { kstaffNextAction, previousKstaffPeriod, type KstaffKind, type KstaffPeriod, type KstaffPreview } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import './kstaff.css';

const names = { 'work-report': '工作记录', metric: '核心指标', growth: '成长记录' };
const statuses = { pending: '等待回执', failed: '上报失败', success: '已入库', unknown: '上次结果未知' };
type Report = KstaffPreview['reports'][number];

export function KstaffReports() {
  const [periodType, setType] = useState<KstaffPeriod>('weekly');
  const [period, setDate] = useState(() => previousKstaffPeriod('weekly'));
  const [preview, setPreview] = useState<KstaffPreview>();
  const [busy, setBusy] = useState<'preview' | 'submit' | 'replace' | 'receipt'>();
  const [confirm, setConfirm] = useState<KstaffKind>();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState('');
  const reset = () => { setPreview(undefined); setConfirm(undefined); setError(''); };
  const load = async (report?: Report) => {
    const path = '/api/settings/kstaff';
    const query = { periodType, period };
    const action = report && preview ? kstaffNextAction(report, preview.blocked) : null;
    if (report && (!action || (action === 'replace' && !checked))) return;
    setBusy(action ?? 'preview'); setError(''); setConfirm(undefined);
    try {
      setPreview(report
        ? await post<KstaffPreview>(path, { ...query, action, kind: report.kind, confirmation: report.confirmation })
        : await rd<KstaffPreview>(path + '?' + new URLSearchParams(query)));
    } catch (problem) {
      setPreview(undefined);
      setError((problem instanceof Error ? problem.message : '读取失败。') + (report ? ' 请重新预览，核对回执后再操作。' : ''));
    } finally { setBusy(undefined); }
  };
  return <section className="admin-card kstaff" aria-label="星伴工作报告">
    <div className="kstaff-head">
      <div><h2>星伴工作报告</h2><p>汇总全部项目的工作，由星伴统一上报 KStaff。</p></div>
      {preview && <span className="kstaff-badge">{preview.employeeCode ? '星伴工号 ' + preview.employeeCode : '仅预览'}</span>}
    </div>
    <div className="kstaff-period">
      <label>周期<select value={periodType} disabled={!!busy} onChange={e => {
        const next = e.target.value as KstaffPeriod;
        reset(); setType(next); setDate(previousKstaffPeriod(next));
      }}>
        <option value="daily">日报</option><option value="weekly">周报</option><option value="monthly">月报</option>
      </select></label>
      <label>周期内任一天<input type="date" value={period} disabled={!!busy} onChange={e => { reset(); setDate(e.target.value); }} /></label>
      <button className="kstaff-primary" type="button" disabled={!period || !!busy} onClick={() => void load()}>{preview ? '重新预览' : '预览报告'}</button>
    </div>
    <small>按北京时间统计，周一为每周第一天。预览不会向 KStaff 发送数据。</small>
    {busy && <small role="status">{busy === 'preview' ? '正在汇总记录…' : busy === 'receipt' ? '正在核验回执…' : '正在上报并核验回执…'}</small>}
    {error && <small role="alert">{error}</small>}
    {preview && <div className="kstaff-preview" aria-live="polite">
      <strong>{preview.start}{preview.start !== preview.end && ' 至 ' + preview.end}</strong>
      {preview.dataStart > preview.start && preview.dataStart <= preview.end &&
        <small className="kstaff-info">从上岗日 {preview.dataStart} 开始统计。</small>}
      <small className="kstaff-info">{preview.blocked ?? '请核对报告内容和星伴工号，再逐项确认上报。'}</small>
      {preview.reports.map(report => {
        const { kind, receipt } = report;
        const action = kstaffNextAction(report, preview.blocked);
        return <div key={kind} className="kstaff-item">
          <div className="kstaff-head"><b>{names[kind]}</b>
            {receipt && <span className="kstaff-badge">{report.changed && '上版'}{statuses[receipt.status]}</span>}
          </div>
          {report.sections.length > 0 && <div className={kind === 'metric' ? 'kstaff-metrics' : 'kstaff-sections'}>
            {report.sections.map(section => <div key={section.title}>
              <small>{section.title}</small><p>{section.content}</p>
            </div>)}
          </div>}
          {report.notice && <small className="kstaff-info">{report.notice}</small>}
          {receipt?.recordId && <small>回执 {receipt.recordId}</small>}
          {receipt?.status === 'failed' && <small role="alert">请核对工号、指标和报文，距离上次提交超过 30 秒后再试。</small>}
          {report.blocked && <small className="kstaff-info">{report.blocked}</small>}
          {receipt?.status === 'unknown' && <small role="alert">请先到 KStaff 核对是否已入库，再决定是否重报。</small>}
          {action && (confirm === kind
            ? <><p>确认用{preview.subject}工号 {preview.employeeCode} 上报{names[kind]}？平台会覆盖同周期已有记录。</p>
              {report.requiresOverwrite && <label className="kstaff-check">
                <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
                我已核对 KStaff 记录，确认需要覆盖
              </label>}
              <div className="kstaff-actions">
                <button type="button" onClick={() => setConfirm(undefined)}>取消</button>
                <button className="kstaff-primary" type="button" disabled={!!busy || (report.requiresOverwrite && !checked)} onClick={() => void load(report)}>
                  {report.requiresOverwrite ? '确认覆盖' : '确认上报'}
                </button>
              </div></>
            : <div className="kstaff-actions"><button disabled={!!busy} type="button"
              onClick={() => { setChecked(false); if (action === 'receipt') void load(report); else setConfirm(kind); }}>
              {action === 'receipt' ? '核验回执' : (report.requiresOverwrite ? '重新上报' : '上报') + names[kind]}
            </button></div>)}
        </div>;
      })}
    </div>}
  </section>;
}
