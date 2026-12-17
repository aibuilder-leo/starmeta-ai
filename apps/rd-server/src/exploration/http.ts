import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ExplorationCommand, ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { P1Http } from '../p1/http';
import type { Explorer, ProjectExplorations } from './agent';

function owner(req: FastifyRequest, projectId: string, p1?: P1Http): Explorer {
  if (!p1) return { user:'local', issuer:'', projectId, active: () => true };
  const {caller} = p1.decision(req);
  if (caller.kind !== 'user') throw new RdError(ErrorCodes.auth_required,'请重新登录');
  return { user:caller.subjectId, issuer:caller.issuer, projectId, active: p1.collaborationIdentity(req).active };
}

export function explorationAvailability(req: FastifyRequest, projects: {id:string}[], agent: ProjectExplorations, p1?: P1Http) {
  return projects.filter(p => agent.available(owner(req,p.id,p1))).map(p => p.id);
}
export function registerExplorations(app: FastifyInstance, agent: ProjectExplorations, p1?: P1Http) {
  const path = '/api/projects/:id/exploration';
  const viewer = (req: FastifyRequest) => owner(req,z.object({id:z.string().min(1).max(128)}).parse(req.params).id,p1);
  app.register(async routes => {
    routes.addHook('onRequest',async (_, reply) => {reply.header('Cache-Control','private, no-store');});
    routes.get(path,async req => agent.view(viewer(req)));
    routes.post(path,async req => agent.command(viewer(req), ExplorationCommand.parse(req.body)));
  });
}
