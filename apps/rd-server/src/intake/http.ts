import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, IntakeCommand, RdError } from '@starmeta-ai/contracts/rd';
import type { P1Http } from '../p1/http';
import type { ProjectIntake, Viewer } from './service';

type Registry = ReadonlyMap<string,ProjectIntake>;
function identity(req: FastifyRequest, projectId: string, p1?: P1Http): Viewer {
  if (!p1) return { actor:{ kind:'local' },active:() => true };
  const caller = p1.projectOwner(req,projectId);
  if (caller.kind !== 'user') throw new RdError(ErrorCodes.forbidden,'仅限已绑定的项目负责人');
  return { actor:{ kind:'user',issuer:caller.issuer,subjectId:caller.subjectId },caller,
    active:p1.collaborationIdentity(req).active };
}

export function intakeAvailability(req: FastifyRequest, projects: {id:string}[], agents: Registry, p1?: P1Http) {
  return projects.filter(({ id }) => {
    try { return agents.get(id)?.available(identity(req,id,p1)); } catch { return false; }
  }).map(p => p.id);
}

export function registerIntake(app: FastifyInstance, agents: Registry, p1?: P1Http) {
  const path = '/api/projects/:id/intake';
  const resolve = (req: FastifyRequest) => {
    const { id } = req.params as { id:string };
    const actor = identity(req,id,p1);
    const agent = agents.get(id);
    if (!agent || !agent.available(actor)) throw new RdError(ErrorCodes.not_found,'未配置接单来源');
    return { agent,actor };
  };
  app.register(async routes => {
    routes.addHook('onRequest',async (_,reply) => { reply.header('Cache-Control','private, no-store'); });
    routes.get(path,async req => {
      const { agent,actor } = resolve(req);
      return agent.inspect(actor);
    });
    routes.post(path,async req => {
      const { agent,actor } = resolve(req);
      return agent.command(actor,IntakeCommand.parse(req.body));
    });
  });
}
