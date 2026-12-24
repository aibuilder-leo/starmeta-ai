import { z } from 'zod';
import { ErrorCodes, KstaffPreview, KstaffReceipt, KstaffUpload, RdError, requestHash,
  type EmployeeAccess, type KstaffQuery } from '@starmeta-ai/contracts/rd';
import type { KstaffOptions } from './kstaff-client';
import { reportDrafts, reportPeriod } from './kstaff-reports';
import type { Store } from './store';

const attempt = z.strictObject({ digest: z.string(), receipt: KstaffReceipt, includesRate: z.boolean().optional() });
const journalSchema = attempt.extend({
  scope: z.string().optional(), protected: z.boolean().optional(),
  // A rejected correction does not invalidate the preceding receipt. Keep at most one fallback.
  previous: attempt.optional(),
});
export type Journal = z.infer<typeof journalSchema>;

export function canReportKstaff(access: EmployeeAccess | undefined, projectId: string) {
  return access?.canManage && access.projectReadiness.some(p => p.projectId === projectId && p.status === 'ready');
}

// Shared with the read-only operator check. Callers must authorize the employee and project first.
export function prepareKstaff(store: Store, id: string, query: KstaffQuery, options?: KstaffOptions, now = new Date()) {
  const employee = store.mustEmployee(id);
  if (employee.state !== 'ready' || store.getSetting('kill_switch') === true)
    throw new RdError(ErrorCodes.not_ready, '员工或平台已停用。');
  const binding = options?.bindings.find(b => b.employeeId === id && b.projectId === query.projectId);
  const range = reportPeriod(query, now);
  const dataStart = binding?.startDate && binding.startDate > range.start ? binding.startDate : range.start;
  const blocked = !binding ? '仅预览。请在 KStaff 完成上岗，由管理员绑定工号和项目指标。'
    : dataStart > range.end ? '该周期早于上岗日期，不能报送。'
    : range.until > now.toISOString() ? '当前周期尚未结束，仅可预览。' : null;
  const scope = requestHash([id, query.projectId]);
  // Legacy keys included the local assignment. Each write recorded it in the same audit transaction.
  const legacyScopes = binding && store.database.get(`SELECT 1 FROM settings
    WHERE key GLOB 'kstaff.sha256:*' AND json_type(value_json, '$.scope') IS NULL LIMIT 1`)
    ? store.database.all<{ employee_id: string; project_id: string }>(`SELECT DISTINCT employee_id,project_id FROM audit_log
      WHERE action GLOB 'kstaff.*' AND summary GLOB ?`, `KStaff ${query.periodType} ${range.start} *`) : [];
  const items = reportDrafts(store.database, id, query, range, binding).map(draft => {
    // KStaff replaces by external identity, even after a local reassignment.
    const period = [binding?.employeeCode, query.periodType, range.start, draft.kind];
    const key = 'kstaff.' + requestHash([options?.client.origin, ...period]);
    const legacyKey = (employee: string, project: string) =>
      'kstaff.' + requestHash([options?.client.origin, employee, project, ...period]);
    const stored = binding ? store.getSetting(key) ?? store.getSetting(legacyKey(id, query.projectId)) : null;
    const journal = stored === null ? null : journalSchema.parse(stored);
    const reassigned = legacyScopes.some(row => (row.employee_id !== id || row.project_id !== query.projectId) &&
      store.getSetting(legacyKey(row.employee_id, row.project_id)) !== null);
    if (reassigned || (journal?.scope && journal.scope !== scope))
      throw new RdError(ErrorCodes.conflict, '该工号在本周期已有其他绑定的记录，请先核对平台和绑定历史。');
    const payload = binding && !draft.blocked ? KstaffUpload.parse({
      kind: draft.kind, period_type: query.periodType, period: range.start, employee_code: binding.employeeCode,
      ...(draft.kind === 'metric' ? { metrics: draft.metrics } : { sections: draft.sections }),
    }) : undefined;
    const digest = requestHash(payload ?? draft);
    const confirmation = requestHash([key, scope, dataStart, employee.version, digest, journal]);
    const fallback = journal?.receipt.status === 'failed' ? journal.previous : undefined;
    const effective = fallback ?? journal;
    const receipt = effective?.receipt ?? null;
    const changed = Boolean(effective && effective.digest !== digest);
    const requiresOverwrite = Boolean(journal?.protected || receipt?.status === 'unknown' || receipt?.status === 'success');
    const includesRate = payload?.kind === 'metric' && payload.metrics.length === 3;
    const droppingRate = requiresOverwrite && draft.kind === 'metric' && effective?.includesRate !== false && !includesRate;
    const notice = fallback ? '上次更正失败，仍显示更正前的结果。' + (draft.notice ?? '') : draft.notice ?? null;
    const view = { kind: draft.kind, sections: draft.sections, notice,
      blocked: droppingRate ? '原报文可能包含一次通过率，已暂停覆盖。请先核对审阅样本。' : draft.blocked ?? null,
      receipt, confirmation, changed, requiresOverwrite };
    const previous = requiresOverwrite && effective ? { digest: effective.digest, receipt: effective.receipt,
      includesRate: effective.includesRate } : undefined;
    return { key, payload, digest, view, journal, includesRate, previous };
  });
  const preview = KstaffPreview.parse({ start: range.start, end: range.end, dataStart,
    employeeCode: binding?.employeeCode ?? null, blocked, reports: items.map(i => i.view) });
  return { preview, items, binding, scope };
}
