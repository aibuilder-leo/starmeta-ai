import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ErrorCodes, GithubAppConnection, RdError, RepositoryTokenConnection } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { P1Http } from '../p1/http';
import { personalPath, personalWrites, registerPersonalRepositories } from './personal';
import { personalCheckout, repositoryWebUrl, type RegisterRepository, type RepositoryConnections } from './connections';
import { githubSource, setGithubSource } from './github-source';

const optionsPath = '/api/repository-connections/options';
const connectPath = '/api/repository-connections';
const startPath = connectPath + '/github/start';
export const repositoryCallback = connectPath + '/github/callback';
const projectConnection = '/api/projects/:id/repository-connection';
const projectSource = projectConnection + '/github-source';
export const repositoryReadRoutes = [optionsPath, repositoryCallback, projectConnection, personalPath];
export const repositoryWriteRoutes = [...personalWrites, 'POST ' + connectPath, 'POST ' + startPath, 'PUT ' + projectSource];

const operationKey = (req: FastifyRequest) => z.uuid().parse(req.headers['idempotency-key']);
const projectId = (req: FastifyRequest) => (req.params as { id: string }).id;
const callbackQuery = z.object({ state: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().max(256).optional() });
const sourceUpdate = z.object({ enabled: z.boolean() }).strict();

export function registerRepositoryRoutes(app: FastifyInstance, cp: ControlPlane, connections: RepositoryConnections, p1?: P1Http) {
  const db = cp.store.database;
  const finishPersonal = p1 && connections.personalPolicy ? registerPersonalRepositories(app, cp, connections, p1) : undefined;
  const origin = (req: FastifyRequest) => p1 ? connections.origin : req.headers.origin ?? connections.origin;
  const actor = (req: FastifyRequest) => {
    if (p1) return p1.repositoryActor(req, cp);
    if (!connections.local) throw new RdError(ErrorCodes.forbidden, '远端接入需要管理员登录');
    const register: RegisterRepository = (body, save) => cp.registerLocalRepository('prj_' + randomUUID(), body, save);
    return { actor: 'local', register, guard: () => undefined };
  };
  app.get(optionsPath, (req) => {
    actor(req);
    return connections.capabilities(origin(req));
  });
  app.post(connectPath, async (req, reply) => {
    const who = actor(req);
    const input = RepositoryTokenConnection.safeParse(req.body);
    if (!input.success) throw new RdError(ErrorCodes.validation, '仓库或 Token 格式无效');
    if (p1 && !input.data.firstOwner) throw new RdError(ErrorCodes.validation, '请选择项目负责人');
    const project = await connections.connect(who.actor, operationKey(req), input.data, origin(req), who.register, who.guard);
    return reply.code(201).send({ project });
  });
  app.post(startPath, async (req) => {
    const who = actor(req);
    const input = GithubAppConnection.parse(req.body);
    if (p1 && !input.firstOwner) throw new RdError(ErrorCodes.validation, '请选择项目负责人');
    return connections.startGithub(who.actor, operationKey(req), input, origin(req));
  });
  app.get(repositoryCallback, async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    try {
      const { state, code } = callbackQuery.parse(req.query);
      const pending = connections.personalCallback(state);
      if (pending && finishPersonal) {
        const project = await finishPersonal(req, pending, state, code ?? '');
        return reply.redirect(connections.basePath + '/#/v3/p/' + encodeURIComponent(project.id) + '/run', 303);
      }
      const who = actor(req);
      const project = await connections.finishGithub(who.actor, state, code ?? '', who.register, who.guard);
      return reply.redirect(connections.basePath + '/#/v3/p/' + encodeURIComponent(project.id) + '/run', 303);
    } catch (error) {
      const result = error instanceof RdError && error.code === ErrorCodes.unauthorized_action ? 'denied' : 'failed';
      return reply.redirect(connections.basePath + '/?repository-connection=' + result + '#/v3', 303);
    }
  });
  app.get(projectConnection, async (req) => {
    const id = projectId(req);
    p1?.requireProjectRead(req, id);
    const row = connections.connection(id);
    if (!row) return { connection: null };
    return {
      connection: {
        source: row.source, repository: row.repository, url: repositoryWebUrl(row.source, row.remote),
        ...(personalCheckout(row) ? { checkoutOnly: true } : {}),
        github: row.source === 'ezone-token' || personalCheckout(row) ? null : {
          ...githubSource(db, id, row.remote),
          webhookConfigured: Boolean(process.env.STARMATE_GITHUB_WEBHOOK_SECRET),
        },
      },
    };
  });
  app.put(projectSource, async (req) => {
    const id = projectId(req);
    p1?.projectOwner(req, id);
    const row = connections.connection(id);
    if (!row || personalCheckout(row) || row.source === 'ezone-token') throw new RdError(ErrorCodes.not_found, '项目未连接 GitHub');
    const { enabled } = sourceUpdate.parse(req.body);
    if(enabled) connections.requireRead(id);
    setGithubSource(db, id, enabled);
    return githubSource(db, id, row.remote);
  });
}
