import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, KstaffAction, KstaffQuery, RdError, kstaffNextAction, requestHash, type EmployeeAccess } from '@starmeta-ai/contracts/rd';
import { canReportKstaff, prepareKstaff, type Journal } from './kstaff-preview';
import type { KstaffOptions } from './kstaff-client';
import { RateLimited } from './limits';
import type { P1Http } from './p1/http';
import { recordP1Audit } from './p1/project-access';
import type { Store } from './store';

const path = '/api/employees/:id/kstaff';

export function registerKstaff(app: FastifyInstance, store: Store, p1: P1Http | undefined, options: KstaffOptions | undefined,
  employeeAccess: (req: FastifyRequest, id: string) => EmployeeAccess | undefined) {
  const busy = new Set<string>();
  function authorize(req: FastifyRequest, projectId: string) {
    const { id } = req.params as { id: string };
    const access = employeeAccess(req, id);
    if (!canReportKstaff(access, projectId))
      throw new RdError(ErrorCodes.not_found, '请核对员工管理权限和项目就绪状态。');
    return { id, caller: p1?.projectOwner(req, projectId) };
  }
  function prepare(req: FastifyRequest, query: KstaffQuery) {
    const { id, caller } = authorize(req, query.projectId);
    return { ...prepareKstaff(store, id, query, caller ? options : undefined), id, caller };
  }
  app.get(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = KstaffQuery.safeParse(req.query);
    if (!query.success) throw new RdError(ErrorCodes.validation, '请核对项目、周期和日期。');
    return prepare(req, query.data).preview;
  });
  if (!p1 || !options) return;
  app.post(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { action, confirmation, kind, ...query } = KstaffAction.parse(req.body);
    const { preview, items, binding, id, caller, scope } = prepare(req, query);
    const item = items.find(i => i.view.kind === kind);
    if (!binding || !caller || (preview.blocked && action !== 'receipt') || !item) throw new RdError(ErrorCodes.not_ready, '请核对项目绑定和报送周期。');
    const { key, view, payload, digest, journal } = item;
    if (view.confirmation !== confirmation) throw new RdError(ErrorCodes.version_conflict, '报送内容或状态已变化，请重新预览。');
    if (action !== kstaffNextAction(view, preview.blocked))
      throw new RdError(ErrorCodes.conflict, '请重新核对本期回执及可用操作，避免重复上报。');
    const { employeeCode } = binding;
    if (busy.has(employeeCode)) throw new RdError(ErrorCodes.conflict, '该员工正在报送，请稍后重新预览。');
    const lastKey = 'kstaff.last.' + requestHash(employeeCode);
    const save = (entry: Journal, sending = false) => store.atomic(() => {
      if (sending) store.setSetting(lastKey, Date.parse(entry.receipt.at));
      const status = sending ? action : entry.receipt.status;
      store.setSetting(key, { ...entry, scope });
      recordP1Audit(store.database, caller, { projectId: query.projectId, employeeId: id, targetType: 'employee',
        targetId: id, action: 'kstaff.' + status,
        summary: `KStaff ${query.periodType} ${preview.start} ${kind} ${status} ${entry.receipt.recordId ?? ''}` }, new Date().toISOString());
    });
    busy.add(employeeCode);
    try {
      let current = journal;
      if (action !== 'receipt') {
        if (!payload) throw new RdError(ErrorCodes.conflict, '本期没有可报送的内容。');
        const now = Date.now();
        const last = Number(store.getSetting(lastKey));
        const remaining = Math.max(last + 1800, current ? Date.parse(current.receipt.at) + 31_000 : 0) - now;
        if (remaining > 0) throw new RateLimited(Math.ceil(remaining / 1000));
        const at = new Date(now).toISOString();
        // A crash or a timeout after POST does not prove rejection. Keep an explicit uncertain outcome.
        current = { digest, protected: view.requiresOverwrite, includesRate: item.includesRate, previous: item.previous,
          receipt: { at, status: 'unknown', recordId: null } };
        save(current, true);
        try {
          const recordId = await options.client.upload(payload, { store });
          current.receipt = { at, status: 'pending', recordId };
          save(current);
        } catch (error) {
          if (error instanceof RateLimited || (error instanceof RdError && error.code !== ErrorCodes.not_ready)) {
            current.receipt.status = 'failed';
          }
          save(current);
          throw error;
        }
      }
      if (!current?.receipt.recordId || current.receipt.status !== 'pending')
        throw new RdError(ErrorCodes.conflict, '本期没有待核验的回执。');
      const recordId = current.receipt.recordId;
      for (let attempt = 0; attempt < (action !== 'receipt' ? 4 : 1); attempt++) {
        if (action !== 'receipt') await options.wait();
        const status = await options.client.receipt(employeeCode, recordId, { store, guard: () => {
          authorize(req, query.projectId);
          if (store.mustEmployee(id).state !== 'ready' || store.getSetting('kill_switch') === true)
            throw new RdError(ErrorCodes.not_ready, '员工或平台已停用。');
        } });
        if (status === 'pending') continue;
        current.receipt.status = status;
        if (status === 'success') delete current.previous;
        save(current);
        break;
      }
      return prepare(req, query).preview;
    } finally { busy.delete(employeeCode); }
  });
}
