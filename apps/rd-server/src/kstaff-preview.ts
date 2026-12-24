import { z } from 'zod';
import { ErrorCodes, KstaffPreview, KstaffReceipt, KstaffUpload, RdError, requestHash,
  type KstaffQuery } from '@starmeta-ai/contracts/rd';
import type { KstaffOptions } from './kstaff-client';
import { reportDrafts, reportPeriod } from './kstaff-reports';
import type { Store } from './store';

const journalSchema = z.strictObject({
  digest: z.string(), receipt: KstaffReceipt, scope: z.string().optional(),
  // Preserve the overwrite guard if a correction fails after an earlier success or an ambiguous POST.
  protected: z.boolean().optional(), includesRate: z.boolean().optional(),
});
export type Journal = z.infer<typeof journalSchema>;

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
  const items = reportDrafts(store.database, id, query, range, binding).map(draft => {
    // KStaff replaces by external identity, even after a local reassignment.
    const period = [binding?.employeeCode, query.periodType, range.start, draft.kind];
    const key = 'kstaff.' + requestHash([options?.client.origin, ...period]);
    const legacyKey = 'kstaff.' + requestHash([options?.client.origin, id, query.projectId, ...period]);
    const stored = binding ? store.getSetting(key) ?? store.getSetting(legacyKey) : null;
    const journal = stored === null ? null : journalSchema.parse(stored);
    if (journal?.scope && journal.scope !== scope)
      throw new RdError(ErrorCodes.conflict, '该工号在本周期已有其他绑定的记录，请先核对平台和绑定历史。');
    const payload = binding && !draft.blocked ? KstaffUpload.parse({
      kind: draft.kind, period_type: query.periodType, period: range.start, employee_code: binding.employeeCode,
      ...(draft.kind === 'metric' ? { metrics: draft.metrics } : { sections: draft.sections }),
    }) : undefined;
    const digest = requestHash(payload ?? draft);
    const confirmation = requestHash([key, scope, dataStart, employee.version, digest, journal]);
    const receipt = journal?.receipt ?? null;
    const changed = Boolean(journal && journal.digest !== digest);
    const requiresOverwrite = Boolean(journal?.protected || receipt?.status === 'unknown' || receipt?.status === 'success');
    const includesRate = payload?.kind === 'metric' && payload.metrics.length === 3;
    const droppingRate = requiresOverwrite && draft.kind === 'metric' && journal?.includesRate !== false && !includesRate;
    const view = { kind: draft.kind, sections: draft.sections, notice: draft.notice ?? null,
      blocked: droppingRate ? '原报文可能包含一次通过率，已暂停覆盖。请先核对审阅样本。' : draft.blocked ?? null,
      receipt, confirmation, changed, requiresOverwrite };
    return { key, payload, digest, view, journal, includesRate };
  });
  const preview = KstaffPreview.parse({ start: range.start, end: range.end, dataStart,
    employeeCode: binding?.employeeCode ?? null, blocked, reports: items.map(i => i.view) });
  return { preview, items, binding, scope };
}
