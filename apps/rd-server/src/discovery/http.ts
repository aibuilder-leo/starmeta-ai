import { DiscoveryCommand, ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthError } from '../auth';
import type { CardActor } from '../chat/task-start';
import type { P1Http } from '../p1/http';
import type { GlobalDiscovery } from './agent';

export function discoveryActor(req: FastifyRequest, p1?: P1Http): CardActor {
  if (!p1) return { kind: 'local' };
  const { caller } = p1.decision(req);
  if (caller.kind !== 'user' || !p1.collaborationIdentity(req).active()) throw new AuthError('auth_required');
  return { kind: 'user', issuer: caller.issuer, subjectId: caller.subjectId };
}

export function registerDiscovery(app: FastifyInstance, agent: GlobalDiscovery, p1?: P1Http) {
  function viewer(req: FastifyRequest) {
    const actor = discoveryActor(req,p1);
    if (!agent.available(actor)) throw new RdError(ErrorCodes.not_found,'当前账号没有可探索的项目');
    return actor;
  }
  app.register(async routes => {
    routes.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
    routes.get('/api/discovery', async req => agent.view(viewer(req)));
    routes.post('/api/discovery', async req => agent.command(viewer(req), DiscoveryCommand.parse(req.body)));
  });
}
