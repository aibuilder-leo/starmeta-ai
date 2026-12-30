import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ConnectorCommand, DelegationCommand, requestHash, type ProjectDelegations } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { P1Http } from '../p1/http';
import { registerPersonalCheckout } from '../p1/project-admin';
import type { RepositoryConnections } from '../repositories/connections';
import type { ConnectorIntake } from './intake';
import { githubCallback } from './github';
import { Checkouts } from './checkouts';
import { CredentialBoxes } from './credential-box';
import { changed, denied, invalid } from './vault';

export const myPath = '/api/me/connectors';
export const grantPath = '/api/projects/:id/delegations';

export function registerConnectors(
  app: FastifyInstance,
  cp: ControlPlane,
  p1: P1Http,
  repos: RepositoryConnections,
  intake: ConnectorIntake
) {
  const vault = repos.vault!;
  const db = vault.db;
  const jobs = new Checkouts();
  const boxes = repos.sealedBinding ? new CredentialBoxes() : undefined;
  const session = (req: FastifyRequest) => {
    const who = p1.personalRepositorySession(req, true);
    const guard = () => {
      who.guard();
      if (cp.store.getSetting('kill_switch') === true) return denied();
    };
    return { ...who, guard };
  };
  const project = (req: FastifyRequest) => {
    const { id } = req.params as { id: string };
    p1.requireProjectRead(req, id);
    const row = repos.connected(id);
    const repository = row
      ? {
          provider: row.source === 'ezone-token' ? ('ezone' as const) : ('github' as const),
          name: row.repository,
          base: cp.store.mustProject(id).base_branch,
        }
      : undefined;
    return { id, row, repository };
  };
  app.register(async (routes) => {
    routes.addHook('onRequest', async (_, reply) => {
      reply.header('Cache-Control', 'private, no-store');
    });
    routes.get(githubCallback, async (req, reply) => {
      reply.header('Referrer-Policy', 'no-referrer');
      const back = (status: string) =>
        reply.redirect(
          repos.basePath + '/?github-connection=' + status + '#/v3/admin/settings/connectors?shell=3',
          303
        );
      try {
        const { caller, guard, sessionHash } = session(req);
        guard();
        const { state, code } = z
          .object({
            state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
            code: z.string().max(256).optional(),
          })
          .parse(req.query);
        const login = await (vault.github ?? denied()).finish(sessionHash, state, code ?? '');
        guard();
        await vault.bind(caller, login.secret, login.version, guard);
        intake.sync();
        return back('connected');
      } catch {
        return back('failed');
      }
    });
    routes.get(myPath, async (req) => {
      const { caller, sessionHash } = session(req);
      const { checkout } = req.query as { checkout?: string };
      if (checkout !== undefined) {
        const result = jobs.read(sessionHash, z.uuid().parse(checkout));
        if ('project' in result && result.project) p1.requireProjectRead(req, result.project.id);
        return result;
      }
      return { ...vault.list(caller), sealedBinding: !!boxes, checkout: jobs.active(sessionHash) };
    });
    routes.post(myPath, async (req) => {
      const { caller: c, guard, sessionHash } = session(req);
      const parsed = ConnectorCommand.safeParse(req.body);
      if (!parsed.success) return invalid('请核对凭据格式、账号及项目范围');
      const cmd = parsed.data;
      const user = c.subjectId;
      if (cmd.action === 'remove') {
        db.tx(() => {
          vault.check(user, cmd.provider, cmd.version);
          vault.drop(user, cmd.provider);
          vault.audit(c, cmd.provider, 'remove');
        });
      } else {
        guard();
        if (cmd.action === 'prepare') return boxes?.prepare(sessionHash) ?? denied();
        if (cmd.action === 'github-login') {
          vault.check(user, 'github', cmd.version);
          const login = await (vault.github ?? denied()).start(sessionHash, cmd.version);
          guard();
          return login;
        }
        if (cmd.action === 'github-cancel') {
          vault.github?.cancel(sessionHash, cmd.challenge);
          return { ok: true };
        }
        if (cmd.action === 'github-poll') {
          const waiting = await (vault.github ?? denied()).poll(
            sessionHash,
            cmd.challenge,
            (secret, version, check) => {
              guard();
              return vault.bind(c, secret, version, () => {
                guard();
                check();
              });
            }
          );
          if (waiting) return waiting;
        } else if (cmd.action === 'sealed') {
          const binding = boxes?.open(sessionHash, cmd) ?? denied();
          await vault.bind(c, binding.secret, binding.version, guard);
        } else if (cmd.action === 'bind' || cmd.action === 'import') {
          if (cmd.action === 'bind' && !vault.secure) return denied();
          const secret = cmd.action === 'bind' ? cmd.secret : (vault.staged(c, cmd.provider, true) ?? denied());
          await vault.bind(c, secret, cmd.version, guard);
        } else if (cmd.action === 'test') {
          const secret = await vault.usable(user, cmd.provider, cmd.version);
          guard();
          const result = await vault.probe(secret);
          guard();
          if (vault.check(user, cmd.provider, cmd.version)?.account !== result.account) return changed();
          db.run('UPDATE personal_connectors SET verified_at=? WHERE version=?', new Date().toISOString(), cmd.version);
          vault.audit(c, cmd.provider, 'test');
          return { ok: true, count: result.count };
        } else {
          const key = z.uuid().parse(req.headers['idempotency-key']);
          const register = registerPersonalCheckout(cp, c, guard, () => undefined);
          if (cmd.background && cmd.provider === 'github') {
            const result = jobs.start(sessionHash, key, cmd, (update) =>
              repos.createConnected(c, cmd, key, guard, register, update)
            );
            if ('project' in result && result.project) p1.requireProjectRead(req, result.project.id);
            return result;
          }
          return { project: await repos.createConnected(c, cmd, key, guard, register) };
        }
      }
      intake.sync();
      return { ok: true };
    });
    routes.get(grantPath, async (req) => {
      const { id, repository } = project(req);
      return { repository, grants: vault.view(id), intakeManaged: intake.managed(id) } satisfies ProjectDelegations;
    });
    routes.post(grantPath, async (req) => {
      const { caller: c, guard } = session(req);
      const { id, row, repository } = project(req);
      const cmd = DelegationCommand.parse(req.body);
      const user = c.subjectId;
      const owner = () => p1.projectOwner(req, id);
      if (cmd.action !== 'verify') owner();
      if (cmd.action === 'revoke') {
        db.tx(() => {
          if (
            !db.run(
              'DELETE FROM project_connector_grants WHERE project_id=? AND provider=? AND version=?',
              id,
              cmd.provider,
              cmd.version
            ).changes
          )
            return changed();
          vault.audit(c, cmd.provider, 'revoke', id);
        });
      } else if (cmd.action === 'galaxy') {
        guard();
        const secret = vault.secret(user, 'galaxy', cmd.credential);
        if (secret.provider !== 'galaxy') return denied();
        const result = await vault.probe({ ...secret, scope: cmd.scope });
        guard();
        owner();
        db.tx(() => {
          vault.write(c, id, 'galaxy', cmd.version, cmd.credential, cmd.days, requestHash(cmd.scope), cmd.review, {
            scope: cmd.scope,
            repairPaths: cmd.repairPaths,
          });
          intake.validate(vault.grant(id, 'galaxy') ?? denied());
        });
        intake.sync();
        return { ok: true, count: result.count };
      } else {
        guard();
        if (!row || !repository) return invalid('该仓库由原接入方式管理，请从我的连接器接入新项目');
        const { provider } = repository;
        const version = cmd.action === 'verify' ? (vault.entry(user, provider)?.version ?? denied()) : cmd.credential;
        const secret = await vault.usable(user, provider, version);
        guard();
        const result = await vault.probe(secret, row.repository, cmd.action === 'repository' && cmd.publish);
        guard();
        p1.requireProjectRead(req, id);
        if (!result.repoId || result.repoId !== row.provider_repo_id || repos.connected(id)?.remote !== row.remote)
          return changed();
        vault.check(user, provider, version);
        if (cmd.action === 'verify') {
          vault.audit(c, provider, 'verify_access', id);
          return { ok: true, account: result.account };
        }
        owner();
        db.tx(() => vault.write(c, id, provider, cmd.version, cmd.credential, cmd.days, row.remote, cmd.publish));
      }
      intake.sync();
      return { ok: true };
    });
  });
}
