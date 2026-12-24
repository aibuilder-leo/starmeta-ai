import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, KstaffAction, KstaffQuery, RdError, kstaffNextAction, requestHash } from '@starmeta-ai/contracts/rd';
import { prepareKstaff, type Journal } from './kstaff-preview';
import type { KstaffOptions } from './kstaff-client';
import { RateLimited } from './limits';
import type { P1Http } from './p1/http';
import { recordP1Audit } from './p1/project-access';
import type { Store } from './store';

const path = '/api/settings/kstaff';

export function registerKstaff(app: FastifyInstance, store: Store, p1: P1Http | undefined, options: KstaffOptions | undefined) {
  let busy = false;
  function prepare(req: FastifyRequest, query: KstaffQuery) {
    const caller = p1?.requirePlatformAdmin(req);
    return { ...prepareKstaff(store, query, caller ? options : undefined), caller };
  }
  app.get(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = KstaffQuery.safeParse(req.query);
    if (!query.success) throw new RdError(ErrorCodes.validation, '星伴报告只需选择周期和日期。');
    return prepare(req, query.data).preview;
  });
  if (!p1 || !options) return;
  app.post(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { action, confirmation, kind, ...query } = KstaffAction.parse(req.body);
    const { preview, items, product, caller, scope } = prepare(req, query);
    const item = items.find(i => i.view.kind === kind);
    if (!product || !caller || (preview.blocked && action !== 'receipt') || !item) throw new RdError(ErrorCodes.not_ready, '请核对星伴工号和报送周期。');
    const { key, view, payload, digest, journal } = item;
    if (view.confirmation !== confirmation) throw new RdError(ErrorCodes.version_conflict, '报送内容或状态已变化，请重新预览。');
    if (action !== kstaffNextAction(view, preview.blocked))
      throw new RdError(ErrorCodes.conflict, '请重新核对本期回执及可用操作，避免重复上报。');
    const { employeeCode } = product;
    if (busy) throw new RdError(ErrorCodes.conflict, '星伴正在报送，请稍后重新预览。');
    const lastKey = 'kstaff.last.' + requestHash(employeeCode);
    const save = (entry: Journal, sending = false) => store.atomic(() => {
      if (sending) store.setSetting(lastKey, Date.parse(entry.receipt.at));
      const status = sending ? action : entry.receipt.status;
      store.setSetting(key, { ...entry, scope });
      recordP1Audit(store.database, caller, { projectId: null, targetType: 'platform',
        targetId: 'kstaff', action: 'kstaff.' + status,
        summary: `KStaff ${query.periodType} ${preview.start} ${kind} ${status} ${entry.receipt.recordId ?? ''}` }, new Date().toISOString());
    });
    busy = true;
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
          p1.requirePlatformAdmin(req);
          if (store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.not_ready, '平台已停用。');
        } });
        if (status === 'pending') continue;
        current.receipt.status = status;
        if (status === 'success') delete current.previous;
        save(current);
        break;
      }
      return prepare(req, query).preview;
    } finally { busy = false; }
  });
}
