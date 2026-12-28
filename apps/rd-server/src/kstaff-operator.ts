import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ErrorCodes, KstaffDay, KstaffEmployeeCode, KstaffKind, KstaffPeriod, kstaffBeijingDay, kstaffNextAction, previousKstaffPeriod, RdError } from '@starmeta-ai/contracts/rd';
import { Db } from './db';
import { kstaffFromEnv, type KstaffOptions } from './kstaff-client';
import { prepareKstaff } from './kstaff-preview';
import { reportPeriod, type KstaffProduct } from './kstaff-reports';
import { readKstaffSchedule } from './kstaff-schedule';
import { canRegisterProject, hasSignedInPlatformAdmin, projectAdminsFromEnv } from './p1/project-admin';
import { Store } from './store';

const invalid = (message: string) => new RdError(ErrorCodes.validation, message);

export function operatorOptions(env: NodeJS.ProcessEnv): KstaffOptions {
  if (env.STARMATE_KSTAFF_BINDINGS) throw invalid('请移除旧版员工绑定，改用星伴唯一的 STARMATE_KSTAFF_PRODUCT。');
  const missing = ['KSTAFF_BASE_URL', 'KSTAFF_REPORT_TOKEN', 'STARMATE_KSTAFF_PRODUCT'].filter(key => !env[key]?.trim());
  if (missing.length) throw invalid('尚未配置 ' + missing.join('、') + '。');
  try {
    return kstaffFromEnv(env)!;
  } catch {
    throw invalid('请核对 HTTPS 地址、专用上报凭证、星伴工号、上岗日期和三个不同的指标 ID。');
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
    if (!hasSignedInPlatformAdmin(db, admins))
      throw invalid('请配置星伴平台管理员，并先登录一次工作台。');
    const periods = KstaffPeriod.options.map(periodType => {
      const period = previousKstaffPeriod(periodType, now);
      const { preview } = prepareKstaff(store, { periodType, period }, options, now);
      return { periodType, period: preview.start, blocked: preview.blocked, reports: preview.reports.map(report => ({
        kind: report.kind, receipt: report.receipt?.status ?? null, changed: report.changed, blocked: report.blocked,
        requiresOverwrite: kstaffNextAction(report, preview.blocked) === 'replace',
      })) };
    });
    const { times, next, last, paused } = readKstaffSchedule(store, options, caller => canRegisterProject(db, caller, admins));
    return { subject: '星伴', schedule: { times, next, last, paused }, periods };
  } finally { db.raw.close(); }
}

const page = z.object({ items: z.array(z.unknown()), total: z.int().nonnegative() });
const row = z.record(z.string(), z.unknown());
const platformKinds = new Map([['工作记录', 'work-report'], ['核心指标', 'metric'], ['成长', 'growth']]);
const omission = z.object({ employeeCode: KstaffEmployeeCode, kind: KstaffKind, periodType: KstaffPeriod, period: KstaffDay })
  .refine(item => item.periodType !== 'daily' || item.kind === 'work-report');

// upload-status covers the token's entire scope. Never return raw items, names, IDs or error text.
// Unrecognized shapes or pagination must not turn into a misleading empty result.
export function scopedOmissions(data: unknown, product: KstaffProduct, dates: { startDate: string; endDate: string }, now = new Date()) {
  const parsed = page.safeParse(data);
  if (!parsed.success || parsed.data.total !== parsed.data.items.length)
    throw invalid('漏报明细格式未知或结果不完整，请缩小范围并在 KStaff 核对。');
  const items = [];
  const seen = new Set<string>();
  for (const input of parsed.data.items) {
    const fields = row.safeParse(input);
    if (!fields.success) throw invalid('无法核实漏报明细的格式。');
    const r = fields.data;
    const platform = r.empCode !== undefined;
    const employeeCode = r.empCode ?? r.employee_code ?? r.employeeCode;
    if (!KstaffEmployeeCode.safeParse(employeeCode).success ||
      [r.empCode, r.employee_code, r.employeeCode].some(code => code !== undefined && code !== employeeCode))
      throw invalid('无法核实漏报明细的工号。');
    if (employeeCode !== product.employeeCode) continue;
    if ((platform || r.status !== undefined) && r.status !== 'failed' && r.status !== 'missing')
      throw invalid('该记录的状态无法确认为漏报，请先在 KStaff 核对回执。');
    const kind = r.kind ?? r.data_type ?? r.dataType ?? r.report_type ?? r.reportType;
    const item = omission.safeParse(platform ? {
      employeeCode, kind: typeof r.kind === 'string' ? platformKinds.get(r.kind) : undefined,
      periodType: r.periodType, period: r.startDate,
    } : { employeeCode, kind: kind === 'work_report' ? 'work-report' : kind,
      periodType: r.period_type ?? r.periodType, period: r.period ?? r.period_start ?? r.periodStart });
    if (!item.success) throw invalid('无法核实漏报类型或周期，请到 KStaff 查看明细。');
    const range = reportPeriod(item.data, now);
    if (platform && (r.startDate !== range.start || r.endDate !== range.end))
      throw invalid('漏报明细的起止日期与周期不符，请到 KStaff 核对。');
    if (range.end < dates.startDate || range.start > dates.endDate) throw invalid('返回的周期与查询日期不符，请到 KStaff 核对。');
    // KStaff lists reports due today before the Beijing calendar day has closed.
    if (range.until > now.toISOString()) {
      if (platform && range.end === kstaffBeijingDay(now)) continue;
      throw invalid('返回的周期尚未结束，请到 KStaff 核对。');
    }
    if (product.startDate && range.end < product.startDate) continue;
    const key = [item.data.periodType, range.start, item.data.kind].join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ periodType: item.data.periodType, period: range.start, kind: item.data.kind });
  }
  return { subject: '星伴', items, message: items.length ? '请在设置的「星伴报告」中按周期预览，核对回执后再决定补报。'
    : '当前授权和日期范围未返回匹配明细，仍需核对工号授权、上岗时间与指标配置。' };
}
