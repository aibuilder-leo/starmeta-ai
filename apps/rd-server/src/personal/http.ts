import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErrorCodes, PersonalCommand, PersonalCreate, RdError } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { P1Http } from '../p1/http';
import type { PersonalAgent, PersonalViewer } from './agent';

export function registerPersonalAgent(app: FastifyInstance, agent: PersonalAgent, p1?: P1Http) {
  const root = '/api/personal-agent';
  const id = (req: FastifyRequest) => z.object({ id: z.uuid() }).parse(req.params).id;
  function viewer(req: FastifyRequest): PersonalViewer {
    if (!p1) return { issuer: '', user: 'local', active: () => true };
    const { caller } = p1.decision(req);
    const { active } = p1.collaborationIdentity(req);
    if (caller.kind !== 'user' || !active()) throw new RdError(ErrorCodes.auth_required, '请重新登录');
    return { issuer: caller.issuer, user: caller.subjectId, active };
  }
  app.register(async routes => {
    routes.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
    routes.get(root, async req => ({ items: agent.list(viewer(req)) }));
    routes.get(root + '/unread', async req => ({ unread: agent.unread(viewer(req)) }));
    routes.get(root+'/watch',async req=>{
      const key=z.string().min(1).max(200);
      const {projectId,taskId}=z.strictObject({projectId:key,taskId:key}).parse(req.query);
      return {watch:agent.watch(viewer(req),projectId,taskId)};
    });
    routes.get(root + '/tasks', async req => {
      const key = z.string().min(1).max(200);
      const { projectId, taskId } = z.strictObject({ projectId: key, taskId: key.optional() }).parse(req.query);
      return { tasks: agent.tasks(viewer(req), projectId, taskId) };
    });
    routes.post(root, async req => {
      const owner=viewer(req);
      const input=PersonalCreate.safeParse(req.body);
      if (!input.success) throw new RdError(ErrorCodes.validation,'请核对材料、工作项和跟进时间。');
      return agent.create(owner,input.data);
    });
    routes.post(root + '/:id', async req => {
      const result=await agent.command(viewer(req), id(req), PersonalCommand.parse(req.body));
      return (req.query as {ack?:string}).ack==='1' ? {state:result.state} : result;
    });
    routes.delete(root + '/:id', async req => {
      const { expectedVersion } = z.strictObject({ expectedVersion: z.coerce.number().int().positive() }).parse(req.query);
      agent.delete(viewer(req), id(req), expectedVersion);
      return { deleted: true };
    });
  });
}
