import { ErrorCodes, GoalCommand, GoalHistoryQuery, RdError } from '@starmeta-ai/contracts/rd';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { discoveryActor } from '../discovery/http';
import type { P1Http } from '../p1/http';
import type { GoalService } from './service';

export function registerGoals(app:FastifyInstance, service:GoalService, p1?:P1Http) {
  const actor = (req:FastifyRequest) => discoveryActor(req,p1);
  app.register(async routes => {
    routes.addHook('onRequest',async (_req,reply)=>{reply.header('Cache-Control','private, no-store');});
    routes.get('/api/goals',async req=>service.center(actor(req)));
    routes.get('/api/goals/unread',async req=>({unread:service.unread(actor(req))}));
    routes.get('/api/goals/history',async req=>{
      const owner=actor(req);
      const query=GoalHistoryQuery.safeParse(req.query);
      if (!query.success) throw new RdError(ErrorCodes.validation,'请核对目标和记录版本。');
      return service.history(owner,query.data.id,query.data.version);
    });
    routes.post('/api/goals',async req => {
      const owner = actor(req);
      const command = GoalCommand.safeParse(req.body);
      if (!command.success) throw new RdError(ErrorCodes.validation,'请核对目标、计划及授权范围。');
      return service.command(owner,command.data,p1 ? p1.collaborationIdentity(req).active : ()=>true);
    });
  });
}
