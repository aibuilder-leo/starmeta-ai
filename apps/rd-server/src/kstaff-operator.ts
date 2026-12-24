import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ErrorCodes, KstaffDay, KstaffEmployeeCode, KstaffKind, KstaffPeriod, kstaffNextAction, previousKstaffPeriod, RdError } from '@starmeta-ai/contracts/rd';
import { Db } from './db';
import { readEmployeeAccess } from './employee-access';
import { kstaffFromEnv, type KstaffOptions } from './kstaff-client';
import { canReportKstaff, prepareKstaff } from './kstaff-preview';
import { reportPeriod, type KstaffBinding } from './kstaff-reports';
import { SqliteProjectAccess } from './p1/project-access';
import { canRegisterProject, projectAdminsFromEnv } from './p1/project-admin';
import { Store } from './store';

const invalid = (message: string) => new RdError(ErrorCodes.validation, message);

export function operatorOptions(env: NodeJS.ProcessEnv): KstaffOptions {
  const missing = ['KSTAFF_BASE_URL', 'KSTAFF_REPORT_TOKEN', 'STARMATE_KSTAFF_BINDINGS'].filter(key => !env[key]?.trim());
  if (missing.length) throw invalid('尚未配置 ' + missing.join('、') + '。');
  try {
    return kstaffFromEnv(env)!;
  } catch {
    throw invalid('请核对 HTTPS 地址、专用上报凭证、员工与项目绑定、工号、上岗日期和三个不同的指标 ID。');
  }
}

// No migrations, data creation, network requests or persisted confirmations during the preflight.
export function checkKstaff(env: NodeJS.ProcessEnv, now = new Date()) {
  const options = operatorOptions(env);
  if ((env.STARMATE_P1_MODE !== 'writable' && env.STARMATE_P1_WRITABLE_IMAGE !== '1') ||
    env.STARMATE_P1_PREVIEW_IMAGE === '1' || env.STARMATE_RUNTIME !== 'dsh')
    throw invalid('实际报送需在企业可写工作台的 DSH 控制面运行。');
  const db = new Db(new DatabaseSync(join(env.STARMATE_DATA_DIR || '.local/rd-data', 'starmate.sqlite'), { readOnly: true }));
  try {
    db.exec('BEGIN');
    const store = new Store(db);
    const admins = projectAdminsFromEnv(env);
    const access = new SqliteProjectAccess(db);
    return options.bindings.map(({ employeeId, projectId }, index) => {
      const owners = db.all<{ subjectId: string; issuer: string }>(`
        SELECT u.id AS subjectId, u.issuer FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id
        WHERE m.project_id=? AND m.role='owner'`, projectId);
      if (!owners.some(owner => {
        const caller = { ...owner, kind: 'user' as const, traceId: 'kstaff-check' };
        const employee = readEmployeeAccess(store, employeeId, owner.subjectId,
          access.visibleProjectIds(caller), canRegisterProject(db, caller, admins));
        return canReportKstaff(employee, projectId);
      })) throw invalid(`第 ${index + 1} 项绑定未就绪，请核对员工、项目和负责人管理权限。`);
      const periods = KstaffPeriod.options.map(periodType => {
        const period = previousKstaffPeriod(periodType, now);
        const { preview } = prepareKstaff(store, employeeId, { projectId, periodType, period }, options, now);
        return { periodType, period: preview.start, blocked: preview.blocked, reports: preview.reports.map(report => ({
          kind: report.kind, receipt: report.receipt?.status ?? null, changed: report.changed, blocked: report.blocked,
          requiresOverwrite: kstaffNextAction(report, preview.blocked) === 'replace',
        })) };
      });
      return { binding: index + 1, periods };
    });
  } finally { db.raw.close(); }
}

const page = z.object({ items: z.array(z.unknown()), total: z.int().nonnegative() });
const row = z.record(z.string(), z.unknown());
const omission = z.object({ employeeCode: KstaffEmployeeCode, kind: KstaffKind, periodType: KstaffPeriod, period: KstaffDay })
  .refine(item => item.periodType !== 'daily' || item.kind === 'work-report');

// upload-status covers the token's entire scope. Never return raw items, names, IDs or error text.
// Unrecognized shapes or pagination must not turn into a misleading empty result.
export function scopedOmissions(data: unknown, bindings: KstaffBinding[], dates: { startDate: string; endDate: string }, now = new Date()) {
  const parsed = page.safeParse(data);
  if (!parsed.success || parsed.data.total !== parsed.data.items.length)
    throw invalid('漏报明细格式未知或结果不完整，请缩小范围并在 KStaff 核对。');
  const items = [];
  for (const input of parsed.data.items) {
    const fields = row.safeParse(input);
    if (!fields.success) throw invalid('无法核实漏报明细的格式。');
    const r = fields.data;
    const employeeCode = r.employee_code ?? r.employeeCode;
    if (!KstaffEmployeeCode.safeParse(employeeCode).success) throw invalid('无法核实漏报明细的工号。');
    const index = bindings.findIndex(b => b.employeeCode === employeeCode);
    if (index < 0) continue;
    if (r.status !== undefined && r.status !== 'failed' && r.status !== 'missing')
      throw invalid('该记录的状态无法确认为漏报，请先在 KStaff 核对回执。');
    const kind = r.kind ?? r.data_type ?? r.dataType ?? r.report_type ?? r.reportType;
    const item = omission.safeParse({ employeeCode, kind: kind === 'work_report' ? 'work-report' : kind,
      periodType: r.period_type ?? r.periodType, period: r.period ?? r.period_start ?? r.periodStart });
    if (!item.success) throw invalid('无法核实漏报类型或周期，请到 KStaff 查看明细。');
    const binding = bindings[index]!;
    const range = reportPeriod({ ...item.data, projectId: binding.projectId }, now);
    if (range.until > now.toISOString()) throw invalid('返回的周期尚未结束，请到 KStaff 核对。');
    if (range.end < dates.startDate || range.start > dates.endDate) throw invalid('返回的周期与查询日期不符，请到 KStaff 核对。');
    if (binding.startDate && range.end < binding.startDate) continue;
    items.push({ binding: index + 1, periodType: item.data.periodType, period: range.start, kind: item.data.kind });
  }
  return { items, message: items.length ? '请在对应绑定的员工档案逐项预览，核对回执后再决定补报。'
    : '当前授权和日期范围未返回匹配明细，仍需核对工号授权、上岗时间与指标配置。' };
}
