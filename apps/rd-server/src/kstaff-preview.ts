import { z } from 'zod';
import { ErrorCodes, KstaffPreview, KstaffReceipt, KstaffUpload, RdError, kstaffBeijingDay, requestHash, type KstaffQuery } from '@starmeta-ai/contracts/rd';
import type { KstaffOptions } from './kstaff-client';
import { collectKstaff, reportPeriod } from './kstaff-reports';
import type { Store } from './store';

const attempt = z.strictObject({ digest: z.string(), receipt: KstaffReceipt, includesRate: z.boolean().optional() });
const journalSchema = attempt.extend({
  scope: z.string().optional(), protected: z.boolean().optional(), retryAfterLimit: z.boolean().optional(),
  scheduledPolls: z.int().min(0).max(4).optional(),
  // A rejected correction does not invalidate the preceding receipt. Keep at most one fallback.
  previous: attempt.optional(),
});
export type Journal = z.infer<typeof journalSchema>;

// Only the platform administrator and the read-only operator check may see this deployment-wide summary.
export function prepareKstaff(store: Store, query: KstaffQuery, options?: KstaffOptions, now = new Date()) {
  if (store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.not_ready, '平台已停用。');
  const product = options?.product;
  const range = reportPeriod(query, now);
  const { dataStart, reports, summary } = collectKstaff(store.database, query, range, product);
  const blocked = !product ? '仅预览。星伴正式上岗后，由管理员在服务端配置星伴工号和三个指标 ID。'
    : dataStart > range.end ? `该周期早于上岗日期 ${dataStart}，不能报送。`
    : range.until > now.toISOString() ? `当前周期尚未结束，仅可预览。${kstaffBeijingDay(new Date(range.until))} 起可上报。` : null;
  const scope = 'starmate';
  // Legacy keys included the local assignment. Each write recorded it in the same audit transaction.
  const legacyScopes = product && store.database.get(`SELECT 1 FROM settings
    WHERE key GLOB 'kstaff.sha256:*' AND json_type(value_json, '$.scope') IS NULL LIMIT 1`)
    ? store.database.all<{ employee_id: string; project_id: string }>(`SELECT DISTINCT employee_id,project_id FROM audit_log
      WHERE employee_id IS NOT NULL AND project_id IS NOT NULL AND action GLOB 'kstaff.*' AND summary GLOB ?`,
    `KStaff ${query.periodType} ${range.start} *`) : [];
  const items = reports.map(draft => {
    // The provider replaces an existing report by external identity, period and kind.
    const period = [product?.employeeCode, query.periodType, range.start, draft.kind];
    const key = 'kstaff.' + requestHash([options?.client.origin, ...period]);
    const legacyKey = (employee: string, project: string) =>
      'kstaff.' + requestHash([options?.client.origin, employee, project, ...period]);
    const stored = product ? journalSchema.nullable().parse(store.getSetting(key)) : null;
    const legacy = (stored && stored.scope !== scope) ||
      legacyScopes.some(row => store.getSetting(legacyKey(row.employee_id, row.project_id)) !== null);
    const journal = legacy ? null : stored;
    const payload = product && !legacy && !draft.blocked ? KstaffUpload.parse({
      kind: draft.kind, period_type: query.periodType, period: range.start, employee_code: product.employeeCode,
      ...(draft.kind === 'metric' ? { metrics: draft.metrics } : { sections: draft.sections }),
    }) : undefined;
    const digest = requestHash(payload ?? draft);
    const confirmation = requestHash([key, scope, dataStart, digest, journal, legacy]);
    const fallback = journal?.receipt.status === 'failed' ? journal.previous : undefined;
    const effective = fallback ?? journal;
    const receipt = effective?.receipt ?? null;
    const changed = Boolean(effective && effective.digest !== digest);
    const requiresOverwrite = Boolean(journal?.protected || receipt?.status === 'unknown' || receipt?.status === 'success');
    const includesRate = payload?.kind === 'metric' && payload.metrics.length === 3;
    const droppingRate = requiresOverwrite && draft.kind === 'metric' && effective?.includesRate !== false && !includesRate;
    const notice = fallback ? '上次更正失败，仍显示更正前的结果。' + (draft.notice ?? '') : draft.notice ?? null;
    const view = { kind: draft.kind, sections: draft.sections, notice,
      blocked: legacy ? '本期存在旧版员工报送记录，请先在 KStaff 核实，不能直接用星伴报告覆盖。'
        : droppingRate ? '原报文可能包含一次通过率，已暂停覆盖。请先核对审阅样本。' : draft.blocked ?? null,
      receipt, confirmation, changed, requiresOverwrite };
    const previous = requiresOverwrite && effective ? { digest: effective.digest, receipt: effective.receipt,
      includesRate: effective.includesRate } : undefined;
    return { key, payload, digest, view, journal, includesRate, previous, legacy };
  });
  const preview = KstaffPreview.parse({ subject: '星伴', summary, start: range.start, end: range.end, dataStart,
    employeeCode: product?.employeeCode ?? null, blocked, reports: items.map(i => i.view) });
  return { preview, items, product, scope };
}
