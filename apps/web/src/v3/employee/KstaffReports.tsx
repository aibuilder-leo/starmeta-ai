import { useState } from 'react';
import { previousKstaffPeriod, type KstaffKind, type KstaffPeriod, type KstaffPreview } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../../rd-transport';
import { post, rd } from '../http';
import type { Overview, Project, V3Employee } from '../types';
import { readyForProject } from './assignments';
import './kstaff.css';

const names = { 'work-report': '工作记录', metric: '核心指标', growth: '成长记录' };
const statuses = { pending: '等待回执', failed: '上报失败', success: '已入库', unknown: '上次结果未知' };
type Report = KstaffPreview['reports'][number];

export function KstaffReports({ employee, overview }: { employee: V3Employee; overview?: Overview | null }) {
  if (!overview || overview.preview || !(employee.canManage ?? !oidcMode)) return null;
  const projects = (overview.projects ?? []).filter(p => readyForProject(employee, p.id) &&
    (overview.manageableProjectIds?.includes(p.id) ?? !oidcMode));
  if (!projects.length) return null;
  return <ReportPanel key={JSON.stringify([employee.id, employee.version, projects.map(p => p.id)])}
    employee={employee} projects={projects} />;
}

function ReportPanel({ employee, projects }: { employee: V3Employee; projects: Project[] }) {
  const [projectId, setProject] = useState(projects[0]!.id);
  const [periodType, setType] = useState<KstaffPeriod>('weekly');
  const [period, setDate] = useState(() => previousKstaffPeriod('weekly'));
  const [preview, setPreview] = useState<KstaffPreview>();
  const [busy, setBusy] = useState<'preview' | 'submit' | 'replace' | 'receipt'>();
  const [confirm, setConfirm] = useState<KstaffKind>();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState('');
  const reset = () => { setPreview(undefined); setConfirm(undefined); setError(''); };
  const load = async (report?: Report) => {
    const path = '/api/employees/' + encodeURIComponent(employee.id) + '/kstaff';
    const query = { projectId, periodType, period };
    const action = report?.receipt?.status === 'pending' ? 'receipt' : report?.requiresOverwrite ? 'replace' : 'submit';
    if (action === 'replace' && !checked) return;
    setBusy(report ? action : 'preview'); setError(''); setConfirm(undefined);
    try {
      setPreview(report
        ? await post<KstaffPreview>(path, { ...query, action, kind: report.kind, confirmation: report.confirmation })
        : await rd<KstaffPreview>(path + '?' + new URLSearchParams(query)));
    } catch (problem) {
      setPreview(undefined);
      setError((problem instanceof Error ? problem.message : '读取失败。') + (report ? ' 请重新预览，核对回执后再操作。' : ''));
    } finally { setBusy(undefined); }
  };
  return <section className="emp-model kstaff" aria-label="KStaff 周期报告">
    <div className="emp-model-head"><strong>KStaff 周期报告</strong>
      {preview && <span>{preview.employeeCode ? '工号 ' + preview.employeeCode : '未绑定'}</span>}
    </div>
    <label>报送项目<select value={projectId} disabled={!!busy} onChange={e => { reset(); setProject(e.target.value); }}>
      {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select></label>
    <div className="kstaff-period">
      <label>周期<select value={periodType} disabled={!!busy} onChange={e => {
        const next = e.target.value as KstaffPeriod;
        reset(); setType(next); setDate(previousKstaffPeriod(next));
      }}>
        <option value="daily">日报</option><option value="weekly">周报</option><option value="monthly">月报</option>
      </select></label>
      <label>周期内任一天<input type="date" value={period} disabled={!!busy} onChange={e => { reset(); setDate(e.target.value); }} /></label>
    </div>
    <div className="emp-model-actions"><small>按北京时间统计</small>
      <button type="button" disabled={!period || !!busy} onClick={() => void load()}>{preview ? '重新预览' : '预览报告'}</button>
    </div>
    {busy && <small role="status">{busy === 'preview' ? '正在汇总记录…' : busy === 'receipt' ? '正在核验回执…' : '正在上报并核验回执…'}</small>}
    {error && <small role="alert">{error}</small>}
    {preview && <div aria-live="polite">
      <strong>{preview.start}{preview.start !== preview.end && ' 至 ' + preview.end}</strong>
      {preview.dataStart > preview.start && preview.dataStart <= preview.end &&
        <small className="kstaff-info">从上岗日 {preview.dataStart} 开始统计。</small>}
      <small className="kstaff-info">{preview.blocked ?? '仅报送下方选中的一项。请先核对内容与工号。'}</small>
      {!preview.employeeCode && oidcMode && <details className="kstaff-setup">
        <summary>查看绑定信息</summary>
        <small>员工 ID</small><code>{employee.id}</code>
        <small>项目 ID</small><code>{projectId}</code>
        <small>请管理员在服务端绑定这两个 ID、正式工号和三个指标 ID。</small>
      </details>}
      {preview.reports.map(report => {
        const { kind, receipt } = report;
        const pending = receipt?.status === 'pending';
        const sent = receipt?.status === 'success' && !report.changed;
        return <div key={kind} className="kstaff-item">
          <div className="emp-model-head"><b>{names[kind]}</b>
            {receipt && <span>{report.changed && '上版'}{statuses[receipt.status]}</span>}
          </div>
          {report.sections.map(section => <div key={section.title} className={kind === 'metric' ? 'kstaff-metric' : ''}>
            <small>{section.title}</small><p>{section.content}</p>
          </div>)}
          {report.notice && <small className="kstaff-info">{report.notice}</small>}
          {receipt?.recordId && <small>回执 {receipt.recordId}</small>}
          {receipt?.status === 'failed' && <small role="alert">请核对工号、指标和报文，距离上次提交超过 30 秒后再试。</small>}
          {report.blocked && <small className="kstaff-info">{report.blocked}</small>}
          {receipt?.status === 'unknown' && <small role="alert">请先到 KStaff 核对是否已入库，再决定是否重报。</small>}
          {(pending || (!preview.blocked && !report.blocked && !sent)) && (confirm === kind
            ? <><p>将「{employee.name}」的{names[kind]}报送给工号 {preview.employeeCode}。平台会覆盖同周期已有记录。</p>
              {report.requiresOverwrite && <label className="kstaff-check">
                <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
                我已核对 KStaff 记录，确认需要覆盖
              </label>}
              <div className="emp-model-actions">
                <button type="button" onClick={() => setConfirm(undefined)}>取消</button>
                <button type="button" disabled={!!busy || (report.requiresOverwrite && !checked)} onClick={() => void load(report)}>
                  {report.requiresOverwrite ? '确认覆盖' : '确认上报'}
                </button>
              </div></>
            : <div className="emp-model-actions"><button disabled={!!busy} type="button"
              onClick={() => { setChecked(false); if (pending) void load(report); else setConfirm(kind); }}>
              {pending ? '核验回执' : (report.requiresOverwrite ? '重新上报' : '上报') + names[kind]}
            </button></div>)}
        </div>;
      })}
    </div>}
  </section>;
}
