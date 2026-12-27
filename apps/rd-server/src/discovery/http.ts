import { DiscoveryCommand, ErrorCodes, RdError, type DiscoveryView } from '@starmeta-ai/contracts/rd';
import type { TaskCards } from '../chat/task-cards';
import type { GoalService } from '../goals/service';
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

export function registerDiscovery(app: FastifyInstance, agent: GlobalDiscovery, p1?: P1Http, cards?:TaskCards, goals?:GoalService) {
  function viewer(req: FastifyRequest) {
    const actor = discoveryActor(req,p1);
    if (!agent.available(actor)) throw new RdError(ErrorCodes.not_found,'当前账号没有可探索的项目');
    return actor;
  }
  function withLinks(req:FastifyRequest,actor:CardActor,view:DiscoveryView):DiscoveryView {
    if (!view.reports.length) return view;
    const ids=view.reports.map(r=>r.id);
    const owner=p1?.chatIdentity(req).owner??'local';
    const links=[
      ...goals?.discoveryLinks(actor,ids)??[],
      ...cards?.discoveryLinks(owner,ids,id=>{
        try {return !p1 || p1.requireTaskRead(req,id)===id;}
        catch {return false;}
      })??[],
    ].filter(link=>{
      const report=view.reports.find(r=>r.id===link.reportId);
      const idea=report?.ideas.find(i=>i.id===link.ideaId);
      return report && idea && report.signals.some(s=>s.projectId===link.projectId && idea.evidence.includes(s.id));
    });
    return links.length?{...view,links}:view;
  }
  app.register(async routes => {
    routes.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
    routes.get('/api/discovery', async req => {
      const actor=viewer(req);
      return withLinks(req,actor,agent.view(actor));
    });
    routes.post('/api/discovery', async req => {
      const actor=viewer(req);
      return withLinks(req,actor,agent.command(actor,DiscoveryCommand.parse(req.body)));
    });
  });
}
