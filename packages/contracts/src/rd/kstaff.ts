import { z } from 'zod';

export const KstaffPeriod = z.enum(['daily', 'weekly', 'monthly']);
export type KstaffPeriod = z.infer<typeof KstaffPeriod>;
export function kstaffBeijingDay(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}
/** A date in the last completed Beijing calendar period. */
export function previousKstaffPeriod(type: KstaffPeriod, now = new Date()): string {
  const date = new Date(now.getTime() + 8 * 3600_000);
  date.setUTCDate(type === 'monthly' ? 0 : date.getUTCDate() - (type === 'weekly' ? 7 : 1));
  return date.toISOString().slice(0, 10);
}
export const KstaffKind = z.enum(['work-report', 'metric', 'growth']);
export type KstaffKind = z.infer<typeof KstaffKind>;
export const KstaffDay = z.iso.date().length(10).refine(day => day >= '0001-01-01' && day < '9999-01-01');
// The reporting subject is the entire StarMate deployment, never a client-selected agent or project.
export const KstaffQuery = z.strictObject({ periodType: KstaffPeriod, period: KstaffDay });
export type KstaffQuery = z.infer<typeof KstaffQuery>;
const confirmation = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const KstaffAction = KstaffQuery.extend({
  kind: KstaffKind, action: z.enum(['submit', 'replace', 'receipt']), confirmation,
}).refine(q => q.periodType !== 'daily' || q.kind === 'work-report');
export type KstaffAction = z.infer<typeof KstaffAction>;

// Only the time of day is configurable. All three cycles use completed Beijing calendar periods.
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const KstaffTimes = z.record(KstaffPeriod, clockTime.nullable());
export type KstaffTimes = z.infer<typeof KstaffTimes>;
export const KstaffScheduleUpdate = z.strictObject({ expectedVersion: confirmation, times: KstaffTimes });
export type KstaffScheduleUpdate = z.infer<typeof KstaffScheduleUpdate>;
const lastRun = z.strictObject({
  at: z.iso.datetime(), period: KstaffDay, status: z.enum(['success', 'attention', 'skipped']), message: z.string(),
});
export const KstaffSchedule = z.strictObject({
  version: confirmation, paused: z.string().nullable(), times: KstaffTimes,
  next: z.record(KstaffPeriod, z.iso.datetime().nullable()),
  last: z.record(KstaffPeriod, lastRun.nullable()),
});
export type KstaffSchedule = z.infer<typeof KstaffSchedule>;
export const KstaffEmployeeCode = z.string().regex(/^[\w.-]{1,100}$/);
export const KstaffScheduleInfo = z.strictObject({
  employeeCode: KstaffEmployeeCode.nullable(), stopped: z.boolean(), schedule: KstaffSchedule.nullable(),
});
export type KstaffScheduleInfo = z.infer<typeof KstaffScheduleInfo>;

const count = z.int().nonnegative();
export const KstaffSummary = z.strictObject({
  projects: count, received: count, children: count, verified: count, reviewed: count, accepted: count,
  firstPassRate: z.number().min(0).max(100).nullable(),
  // A root contributes once at intake and once at its first acceptance in this period.
  activity: z.array(z.strictObject({ date: KstaffDay, received: count, accepted: count })).max(31),
});
export type KstaffSummary = z.infer<typeof KstaffSummary>;

const section = z.strictObject({ title: z.string().trim().min(1).max(50), content: z.string().trim().min(1).max(500) });
const sections = z.array(section).min(1).max(20);
const metric = z.strictObject({ metric_id: z.int().positive(), data: z.string().trim().min(1).max(64) });
const common = { employee_code: KstaffEmployeeCode, period: KstaffDay };
const longPeriod = KstaffPeriod.exclude(['daily']);
export const KstaffUpload = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('work-report'), ...common, period_type: KstaffPeriod, sections }),
  z.strictObject({ kind: z.literal('growth'), ...common, period_type: longPeriod, sections: z.array(section.extend({
    title: section.shape.title.regex(/^(职责范围扩大|知识拓宽|技能升级|行为转变)｜.+$/),
    content: section.shape.content.regex(/^以前：[^\n]+\n现在：[^\n]+\n预期：[^\n]+$/),
  })).min(1).max(20) }),
  z.strictObject({ kind: z.literal('metric'), ...common, period_type: longPeriod, metrics: z.array(metric).min(1).max(50)
    .refine(items => new Set(items.map(m => m.metric_id)).size === items.length) }),
]);
export type KstaffUpload = z.infer<typeof KstaffUpload>;

export const KstaffRecordId = z.string().regex(/^[1-9]\d{0,29}$/);
export const KstaffReceipt = z.strictObject({
  status: z.enum(['pending', 'success', 'failed', 'unknown']), recordId: KstaffRecordId.nullable(), at: z.iso.datetime(),
}).refine(r => r.status === 'failed' || (r.status === 'unknown' ? r.recordId === null : r.recordId !== null));
export type KstaffReceipt = z.infer<typeof KstaffReceipt>;
export const KstaffPreview = z.strictObject({
  subject: z.literal('星伴'), summary: KstaffSummary,
  start: KstaffDay, end: KstaffDay, dataStart: KstaffDay, employeeCode: KstaffEmployeeCode.nullable(), blocked: z.string().nullable(),
  reports: z.array(z.strictObject({
    kind: KstaffKind, sections: z.array(section), blocked: z.string().nullable(), receipt: KstaffReceipt.nullable(),
    confirmation, changed: z.boolean(), requiresOverwrite: z.boolean(), notice: z.string().nullable(),
  })),
});
export type KstaffPreview = z.infer<typeof KstaffPreview>;

/** The operator, browser and control plane must agree on which action is available. */
export function kstaffNextAction(report: Pick<KstaffPreview['reports'][number], 'receipt' | 'changed' | 'requiresOverwrite' | 'blocked'>,
  blocked: string | null) {
  if (report.receipt?.status === 'pending') return 'receipt';
  if (blocked || report.blocked || (report.receipt?.status === 'success' && !report.changed)) return null;
  return report.requiresOverwrite ? 'replace' : 'submit';
}
