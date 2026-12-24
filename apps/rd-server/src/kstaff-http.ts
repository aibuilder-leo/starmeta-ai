import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, KstaffAction, KstaffQuery, RdError, requestHash, type EmployeeAccess } from '@starmeta-ai/contracts/rd';
import { prepareKstaff, type Journal } from './kstaff-preview';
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
    if (!access?.canManage || !access.projectReadiness.some(p => p.projectId === projectId && p.status === 'ready'))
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
    const { employeeCode } = binding;
    if (busy.has(employeeCode)) throw new RdError(ErrorCodes.conflict, '该员工正在报送，请稍后重新预览。');
    const lastKey = 'kstaff.last.' + requestHash(employeeCode);
    const save = (entry: Journal, sending = false) => store.atomic(() => {
      if (sending) store.setSetting(lastKey, Date.parse(entry.receipt.at));
      const status = sending ? action : entry.receipt.status;
      store.setSetting(key, entry);
      recordP1Audit(store.database, caller, { projectId: query.projectId, employeeId: id, targetType: 'employee',
        targetId: id, action: 'kstaff.' + status,
        summary: `KStaff ${query.periodType} ${preview.start} ${kind} ${status} ${entry.receipt.recordId ?? ''}` }, new Date().toISOString());
    });
    busy.add(employeeCode);
    try {
      let current = journal;
      if (action !== 'receipt') {
        if (view.requiresOverwrite !== (action === 'replace'))
          throw new RdError(ErrorCodes.conflict, '请先核对平台记录，再明确确认是否覆盖。');
        if (!payload || view.blocked || current?.receipt.status === 'pending' || (current?.receipt.status === 'success' && !view.changed))
          throw new RdError(ErrorCodes.conflict, '未满足报送条件或已报送，请核对本期回执。');
        const now = Date.now();
        const last = Number(store.getSetting(lastKey));
        const remaining = Math.max(last + 1800, current ? Date.parse(current.receipt.at) + 31_000 : 0) - now;
        if (remaining > 0) throw new RateLimited(Math.ceil(remaining / 1000));
        const at = new Date(now).toISOString();
        // A crash or a timeout after POST does not prove rejection. Keep an explicit uncertain outcome.
        current = { scope, digest, protected: view.requiresOverwrite, includesRate: item.includesRate,
          receipt: { at, status: 'unknown', recordId: null } };
        save(current, true);
        try {
          const recordId = await options.client.upload(payload);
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
        const status = await options.client.receipt(employeeCode, recordId, () => {
          authorize(req, query.projectId);
          if (store.mustEmployee(id).state !== 'ready' || store.getSetting('kill_switch') === true)
            throw new RdError(ErrorCodes.not_ready, '员工或平台已停用。');
        });
        if (status === 'pending') continue;
        current.receipt.status = status;
        save(current);
        break;
      }
      return prepare(req, query).preview;
    } finally { busy.delete(employeeCode); }
  });
}
