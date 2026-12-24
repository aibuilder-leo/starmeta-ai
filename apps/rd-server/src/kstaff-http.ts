import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, KstaffAction, KstaffQuery, KstaffScheduleInfo, KstaffScheduleUpdate, RdError } from '@starmeta-ai/contracts/rd';
import { prepareKstaff } from './kstaff-preview';
import type { KstaffReporting } from './kstaff-schedule';
import type { P1Http } from './p1/http';
import type { Store } from './store';

const path = '/api/settings/kstaff';

export function registerKstaff(app: FastifyInstance, store: Store, p1: P1Http | undefined, reporting: KstaffReporting | undefined) {
  function view(req: FastifyRequest, query: KstaffQuery) {
    const caller = p1?.requirePlatformAdmin(req);
    return prepareKstaff(store, query, caller ? reporting?.options : undefined).preview;
  }
  app.get(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = KstaffQuery.safeParse(req.query);
    if (!query.success) throw new RdError(ErrorCodes.validation, '星伴报告只需选择周期和日期。');
    return view(req, query.data);
  });
  // Emergency stop blocks previews and delivery, but administrators must still be able to switch schedules off.
  app.get(path + '/schedule', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const current = p1?.requirePlatformAdmin(req) && reporting;
    return KstaffScheduleInfo.parse({ stopped: store.getSetting('kill_switch') === true,
      employeeCode: current?.options.product.employeeCode ?? null, schedule: current?.view() ?? null });
  });
  if (!p1 || !reporting) return;
  app.put(path + '/schedule', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = p1.requirePlatformAdmin(req);
    return reporting.save(KstaffScheduleUpdate.parse(req.body), caller);
  });
  app.post(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = p1.requirePlatformAdmin(req);
    const input = KstaffAction.parse(req.body);
    const query = { period: input.period, periodType: input.periodType };
    await reporting.delivery.send(prepareKstaff(store, query, reporting.options), input, caller, () => p1.requirePlatformAdmin(req));
    return view(req, query);
  });
}
