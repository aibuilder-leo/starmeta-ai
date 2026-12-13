import { markIndependentWorkspace } from './independent-workspace';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ErrorCodes, PersonalProjectInput, PersonalProjectResult, PendingRepository, PersonalRepositoryDraft, PersonalRepositoryInput, PersonalRepositoryList,
  RdError, personalRepositoryAddress, requestHash,
} from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { P1Http } from '../p1/http';
import { registerPersonalCheckout } from '../p1/project-admin';
import { personalActorPrefix, type RepositoryConnections } from './connections';

export const personalPath = '/api/me/repositories';
const item = personalPath + '/:id';
const authorize = item + '/github/start';
const projectsPath = '/api/me/projects';
export const personalWrites = ['POST ' + projectsPath, 'POST ' + personalPath, 'DELETE ' + item, 'POST ' + authorize];
const record = PersonalRepositoryDraft.extend({ operation: z.uuid() });
const drafts = z.array(record);
const notFound = () => new RdError(ErrorCodes.not_found, '未找到待授权仓库');
const requestKey = (req: FastifyRequest) => z.uuid().parse(req.headers['idempotency-key']);
const identifier = (req: FastifyRequest) => z.strictObject({ id: z.uuid() }).parse(req.params).id;
const canonical = (url: string) => url.startsWith('https://github.com/') ? url.toLowerCase() : url;

/** Drafts are private settings. They have no project id, checkout, membership, duty or dispatch capability. */
export function registerPersonalRepositories(app: FastifyInstance, cp: ControlPlane, connections: RepositoryConnections, p1: P1Http) {
  const db = cp.store.database;
  function personal(req: FastifyRequest) {
    const policy = connections.personalPolicy;
    if (!policy) throw notFound();
    const { ezoneOrigin } = policy;
    const { caller, sessionHash, guard } = p1.personalRepositorySession(req);
    const actor = personalActorPrefix + requestHash([caller.issuer, caller.subjectId]);
    const sessionBinding = requestHash([actor, sessionHash]);
    const key = 'p1.repository-drafts.v1.' + actor;
    const list = () => drafts.parse(cp.store.getSetting(key) ?? []);
    const email = () => db.get<{ email: string }>('SELECT email FROM auth_directory_emails WHERE user_id=?', caller.subjectId)?.email;
    const view = ({ id, url, provider, createdAt }: PersonalRepositoryDraft) => PendingRepository.parse({
      id, url, provider, createdAt,
      authorization: !policy.secureOrigin ? 'https_required' :
        provider !== 'github' || !connections.canAuthorizePersonal(url) ? 'unavailable' :
        !email() ? 'verified_email_required' : 'github',
    });
    function save(input: unknown, operation: string) {
      const result = PersonalRepositoryInput.safeParse(input);
      const address = result.success && personalRepositoryAddress(result.data.url, ezoneOrigin);
      if (!address) throw new RdError(ErrorCodes.validation, '请填写已支持的 HTTPS 克隆地址，地址中不能包含凭证或参数');
      return db.tx(() => {
        guard();
        const rows = list(), sameKey = rows.find(row => row.operation === operation);
        if (sameKey && canonical(sameKey.url) !== canonical(address.url)) {
          throw new RdError(ErrorCodes.idempotency_conflict, '该请求已用于其他地址');
        }
        const existing = rows.find(row => canonical(row.url) === canonical(address.url));
        if (existing) return view(existing);
        if (rows.length >= 50) throw new RdError(ErrorCodes.conflict, '待授权仓库已达 50 个，请先处理已有记录');
        const draft = record.parse({ id: randomUUID(), url: address.url, provider: address.provider, createdAt: new Date().toISOString(), operation });
        cp.store.setSetting(key, [draft, ...rows]);
        return view(draft);
      });
    }
    function remove(id: string) {
      const rows = list().filter(row => row.id !== id);
      if (rows.length) cp.store.setSetting(key, rows);
      else db.run('DELETE FROM settings WHERE key=?', key);
    }
    function checked(id: string) {
      guard();
      const draft = list().find(row => row.id === id);
      if (!draft) throw notFound();
      const verifiedEmail = email();
      if (view(draft).authorization !== 'github' || !verifiedEmail || cp.store.getSetting('kill_switch') === true) {
        throw new RdError(ErrorCodes.forbidden, '当前入口不具备本人仓库权限核验条件，已保留待授权记录');
      }
      return { url: draft.url, email: verifiedEmail, sessionBinding };
    }
    const finish = (id: string, state: string, code: string) => {
      const proof = checked(id);
      const check = () => {
        const live = checked(id);
        if (live.email !== proof.email || live.url !== proof.url) throw new RdError(ErrorCodes.conflict, '授权信息已变更');
      };
      const register = registerPersonalCheckout(cp, caller, check, () => remove(id));
      return connections.finishGithub(actor, state, code, register, check, proof);
    };
    async function create(raw: unknown, requestId: string) {
      const parsed = PersonalProjectInput.safeParse(raw);
      if (!parsed.success) throw new RdError(ErrorCodes.validation, '请填写项目名或不含凭证的公开 GitHub 仓库地址');
      const input = parsed.data;
      const operation = 'personal.project.' + requestHash([actor, requestId]);
      const digest = requestHash(input);
      const address = input.source === 'public-github' ? personalRepositoryAddress(input.url, null) : undefined;
      const check = () => {
        guard();
        if (cp.store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.forbidden, '平台已暂停接入');
      };
      check();
      const existing = cp.store.getIdem(operation);
      if (existing) {
        if (existing.request_hash !== digest || !existing.response_json)
          throw new RdError(ErrorCodes.idempotency_conflict, '该请求已用于其他项目');
        const result = PersonalProjectResult.parse(JSON.parse(existing.response_json));
        if (!db.get('SELECT 1 FROM p1_project_members WHERE project_id=? AND user_id=?', result.project.id, caller.subjectId))
          throw new RdError(ErrorCodes.not_found, '项目不存在');
        return result;
      }
      const register = registerPersonalCheckout(cp, caller, check, () => {
        const row = address && list().find(d => canonical(d.url) === canonical(address.url));
        if (row) remove(row.id);
      });
      const project = await connections.createPersonal(input, actor, requestId, check, (body, saveConnection) =>
        register(body, projectId => {
          // registerPersonalCheckout owns the transaction, including the operation and the member grant.
          markIndependentWorkspace(cp.store, cp.store.mustProject(projectId));
          cp.store.insertIdem(operation, digest);
          saveConnection(projectId);
          cp.store.completeIdem(operation, 201, PersonalProjectResult.parse({ project: { id: projectId, name: body.name } }));
        }));
      return PersonalProjectResult.parse({ project });
    }
    return { actor, sessionBinding, save, create, remove, checked, finish, pending: () => list().map(view) };
  }
  app.post(projectsPath, async (req, reply) => reply.code(201).send(await personal(req).create(req.body, requestKey(req))));
  app.get(personalPath, async req => PersonalRepositoryList.parse({ pending: personal(req).pending() }));
  app.post(personalPath, async (req, reply) => {
    const draft = personal(req).save(req.body, requestKey(req));
    return reply.code(201).send({ draft });
  });
  app.delete(item, async (req, reply) => {
    const owner = personal(req);
    requestKey(req);
    z.strictObject({}).parse(req.body ?? {});
    db.tx(() => owner.remove(identifier(req)));
    return reply.code(204).send();
  });
  app.post(authorize, async req => {
    const owner = personal(req), id = identifier(req);
    requestKey(req);
    z.strictObject({}).parse(req.body ?? {});
    const { url } = owner.checked(id);
    return connections.startGithub(owner.actor, id, { source: 'github-app', repository: url }, connections.origin, owner.sessionBinding);
  });
  return (req: FastifyRequest, id: string, state: string, code: string) => personal(req).finish(id, state, code);
}
