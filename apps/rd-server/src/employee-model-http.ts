import type { FastifyInstance, FastifyRequest } from 'fastify';
import { EmployeeModelUpdate, ErrorCodes, RdError, requestHash } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from './control-plane';
import { readEmployeeAccess } from './employee-access';
import type { P1Http } from './p1/http';
import type { DshChatRuntime } from './chat/runtime';

const path = '/api/employees/:id/model';

export function registerEmployeeModels(app: FastifyInstance, cp: ControlPlane, p1?: P1Http, probe?: Pick<DshChatRuntime, 'probeModel'>) {
  const busy = new Map<string, number>();
  function visible(req: FastifyRequest) {
    const { id } = req.params as { id: string };
    const viewer = p1?.employeeViewer(req);
    if (!cp.store.getEmployee(id) || (p1 && (!viewer || !readEmployeeAccess(cp.store, id, viewer.userId, p1.projectScope(req), viewer.isAdmin))))
      throw new RdError(ErrorCodes.not_found, '员工不存在');
    return id;
  }
  function access(req: FastifyRequest) {
    const id = visible(req);
    const auth = p1?.employeeModelAccess(req, id) ?? { editable: true, actor: 'local' };
    const models = cp.store.employeeModels;
    if (!models || !probe) throw new RdError(ErrorCodes.not_ready, '当前环境未接入真实模型');
    return { ...auth, models, id, probe };
  }
  function input(req: FastifyRequest) {
    const key = req.headers['idempotency-key'];
    const body = EmployeeModelUpdate.safeParse(req.body);
    if (!body.success || typeof key !== 'string' || !/^\S{1,180}$/.test(key))
      throw new RdError(ErrorCodes.validation, '请核对员工模型设置');
    return { key, body: body.data };
  }
  app.get(path, async req => {
    if (!cp.store.employeeModels || !probe) { visible(req); return null; }
    const { models, id, editable } = access(req);
    return models.view(id, editable);
  });
  app.post(path, async req => {
    const { models, id, actor } = access(req);
    const { key, body } = input(req);
    return models.save(id, body, 'employee.model.' + requestHash([actor, id, key]));
  });
  app.post(path + '/test', async (req, reply) => {
    const { models, id, probe: runtime } = access(req);
    const { body } = input(req);
    const route = models.check(id, body);
    const now = Date.now();
    for (const [key, until] of busy) if (until < now) busy.delete(key);
    if (busy.has(id) || busy.size >= 6) return reply.code(429).send({ error: { message: '测试过于频繁，请稍后再试' } });
    busy.set(id, Infinity);
    const stop = new AbortController();
    const watch = setInterval(() => {
      try { access(req).models.check(id, body); } catch { stop.abort(); }
    }, 1000);
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45000)]);
      const answered = await runtime.probeModel(route, signal).catch(() => false);
      access(req).models.check(id, body);
      if (!answered || signal.aborted) throw new RdError(ErrorCodes.not_ready, '未收到模型的有效回复，请核对配置或稍后重试');
      return { ok: true, model: route.model };
    } finally {
      clearInterval(watch);
      busy.set(id, Date.now() + 10000);
    }
  });
}
