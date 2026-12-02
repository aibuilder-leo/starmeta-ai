import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  P1CodeHostBindingInput, P1CodeHostBindingView, P1IntegrationCatalogView, P1IntegrationDeleteInput, P1IntegrationId,
  P1WpsBindingInput, P1WpsBindingView, P1WpsMemberBindingInput, P1WpsMemberBindingView, requestHash,
  type CallerContext, type P1IntegrationBindingView,
} from '@starmeta-ai/contracts/rd';
import { AuthError } from '../auth/service';
import type { Db } from '../db';
import type { P1IntegrationBindingRecord, P1IntegrationProbe, P1IntegrationTarget, P1VerifiedIntegration, ProjectAccess,
  ProjectIntegrationPort } from './ports';
import { ProjectAccessError, recordP1Audit } from './project-access';

const catalogRoute = '/api/projects/:id/integrations/catalog';
const bindingRoutes = [
  { kind: 'code_host', path: '/api/projects/:id/integrations/code-host' },
  { kind: 'wps', path: '/api/projects/:id/integrations/wps' },
  { kind: 'wps_member', path: '/api/projects/:id/integrations/wps/members/:userId' },
] as const;
export const p1IntegrationReadRoutes = [catalogRoute, ...bindingRoutes.map(({ path }) => path)];
export const p1IntegrationWriteRoutes = bindingRoutes.flatMap(({ path }) => ['PUT ' + path, 'DELETE ' + path]);

const idempotencyKey = z.string().min(1).max(180).regex(/^\S+$/);
const unconfigured = { state: 'unconfigured', version: 0 } as const;
const schemas = {
  code_host: P1CodeHostBindingView,
  wps: P1WpsBindingView,
  wps_member: P1WpsMemberBindingView,
};

export interface P1IntegrationsHttpOptions {
  db: Db;
  access: ProjectAccess;
  port: ProjectIntegrationPort;
  now?: () => string;
  timeoutMs?: number;
}

type RequestIdentity = { caller: CallerContext; sessionActive?: () => boolean };
type MemberIdentity = { issuer: string; sub: string };
type PutInput =
  | ({ kind: 'code_host' } & P1CodeHostBindingInput)
  | ({ kind: 'wps' } & P1WpsBindingInput)
  | ({ kind: 'wps_member' } & P1WpsMemberBindingInput);
type Mutation = { method: 'PUT'; input: PutInput } | { method: 'DELETE'; input: P1IntegrationDeleteInput };
type Receipt = { request_hash: string; response_json: string };

export function migrateP1IntegrationRequests(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS p1_integration_requests (
    issuer TEXT NOT NULL, actor_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
    kind TEXT NOT NULL, target_id TEXT NOT NULL, method TEXT NOT NULL, request_key TEXT NOT NULL,
    request_hash TEXT NOT NULL, response_json TEXT NOT NULL,
    PRIMARY KEY(issuer, actor_id, project_id, kind, target_id, method, request_key)
  )`);
}

class IntegrationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const unavailable = () => new IntegrationError(503, 'integration_unavailable', '暂时无法核验项目连接，请稍后重试');
const invalidProof = () => new IntegrationError(422, 'validation', '未能核验此项目的连接或账号关联');

function sameTarget(left: P1IntegrationTarget, right: P1IntegrationTarget): boolean {
  return left.kind === right.kind && left.projectId === right.projectId &&
    (left.kind !== 'wps_member' || (right.kind === 'wps_member' && left.userId === right.userId));
}

function routeTarget(req: FastifyRequest, kind: P1IntegrationTarget['kind']): P1IntegrationTarget {
  const { id, userId } = req.params as { id: string; userId?: string };
  const projectId = P1IntegrationId.parse(id);
  return kind === 'wps_member' ? { kind, projectId, userId: P1IntegrationId.parse(userId) } : { kind, projectId };
}

function putInput(kind: P1IntegrationTarget['kind'], body: unknown): PutInput {
  switch (kind) {
    case 'code_host': return { kind, ...P1CodeHostBindingInput.parse(body) };
    case 'wps': return { kind, ...P1WpsBindingInput.parse(body) };
    case 'wps_member': return { kind, ...P1WpsMemberBindingInput.parse(body) };
  }
}

class IntegrationBindings {
  private readonly now: () => string;
  private readonly timeoutMs: number;

  constructor(private readonly options: P1IntegrationsHttpOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30000) throw new Error('integration_timeout_invalid');
  }

  async catalog(identity: RequestIdentity, projectId: string) {
    const check = () => this.requireOwner(identity, projectId);
    const records = await this.readOnly(check, (signal) => this.options.port.catalog(projectId, signal));
    if (!Array.isArray(records) || records.length > 100 || records.some((record) => !record || record.projectId !== projectId)) {
      throw unavailable();
    }
    const output = P1IntegrationCatalogView.safeParse({ connections: records });
    if (!output.success) throw unavailable();
    const ids = new Set(output.data.connections.map(({ connectionRef }) => connectionRef));
    if (ids.size !== output.data.connections.length) throw unavailable();
    return output.data;
  }

  get(identity: RequestIdentity, target: P1IntegrationTarget): P1IntegrationBindingView {
    this.authorize(identity, target);
    const binding = this.readBinding(target);
    if (target.kind === 'wps_member' && binding.view.state === 'verified') {
      const parent = this.readBinding({ kind: 'wps', projectId: target.projectId }).view;
      if (parent.state !== 'ready' || !('tenantId' in parent) ||
        parent.version !== binding.wpsBindingVersion || parent.tenantId !== binding.view.tenantId) {
        return { state: 'disabled', version: binding.view.version };
      }
    }
    return binding.view;
  }

  async mutate(identity: RequestIdentity, target: P1IntegrationTarget, mutation: Mutation, key: string): Promise<P1IntegrationBindingView> {
    const member = this.authorize(identity, target);
    const { db, port } = this.options;
    const { caller } = identity;
    const expectedVersion = mutation.input.expectedVersion;
    const receiptKey = [caller.issuer, caller.subjectId, target.projectId, target.kind,
      target.kind === 'wps_member' ? target.userId : '', mutation.method, key] as const;
    const fingerprint = requestHash(mutation.input);
    const replay = () => {
      const row = db.get<Receipt>(`SELECT request_hash, response_json FROM p1_integration_requests
        WHERE issuer=? AND actor_id=? AND project_id=? AND kind=? AND target_id=? AND method=? AND request_key=?`, ...receiptKey);
      if (!row) return;
      if (row.request_hash !== fingerprint) throw new ProjectAccessError('idempotency_conflict');
      return this.publicView(target, JSON.parse(row.response_json) as unknown);
    };
    const previous = replay();
    if (previous) return previous;
    this.expectVersion(target, expectedVersion);

    const probe = mutation.method === 'PUT' ? this.probe(target, mutation.input, member) : null;
    const proof = probe ? await this.readOnly(() => this.authorize(identity, target), (signal) => port.verify(probe, signal)) : null;

    return db.tx(() => {
      const currentMember = this.authorize(identity, target);
      const repeated = replay();
      if (repeated) return repeated;
      this.expectVersion(target, expectedVersion);
      const at = this.now();
      const version = expectedVersion + 1;
      let view: P1IntegrationBindingView = { state: 'disabled', version };
      let wpsBindingVersion: number | undefined;
      if (probe && mutation.method === 'PUT') {
        const currentProbe = this.probe(target, mutation.input, currentMember, true);
        if (requestHash(currentProbe) !== requestHash(probe)) throw new ProjectAccessError('version_conflict');
        view = this.verifiedView(probe, proof, version, at);
        if (probe.kind === 'wps_member') wpsBindingVersion = probe.wpsBindingVersion;
      }
      view = this.publicView(target, view);
      const record = { target, view, ...(wpsBindingVersion === undefined ? {} : { wpsBindingVersion }) };
      let status;
      try { status = port.writeBinding(db, record, expectedVersion); }
      catch { throw unavailable(); }
      if (status === 'version_conflict') throw new ProjectAccessError('version_conflict');
      if (status === 'identity_conflict') throw new IntegrationError(409, 'conflict', '此账号已关联到项目中的其他成员');
      if (status !== 'applied') throw unavailable();

      db.run(`INSERT INTO p1_integration_requests(issuer,actor_id,project_id,kind,target_id,method,request_key,request_hash,response_json)
        VALUES (?,?,?,?,?,?,?,?,?)`, ...receiptKey, fingerprint, JSON.stringify(view));
      recordP1Audit(db, caller, {
        projectId: target.projectId, action: mutation.method === 'PUT' ? 'integration.bind' : 'integration.disable',
        targetType: 'integration.' + target.kind, targetId: target.kind === 'wps_member' ? target.userId : target.kind,
        version, summary: mutation.method === 'PUT' ? '已绑定项目连接' : '已停用项目连接',
      }, at);
      return view;
    });
  }

  private requireOwner({ caller, sessionActive }: RequestIdentity, projectId: string): void {
    if (sessionActive && !sessionActive()) throw new AuthError('auth_required');
    if (caller.kind !== 'user') throw new ProjectAccessError('forbidden');
    this.options.access.require(caller, 'manage_project', { projectId, kind: 'project' });
  }

  private authorize(identity: RequestIdentity, target: P1IntegrationTarget): MemberIdentity | undefined {
    this.requireOwner(identity, target.projectId);
    if (target.kind !== 'wps_member') return;
    const member = this.options.db.get<MemberIdentity>(`SELECT u.issuer,u.sub FROM p1_project_members m
      JOIN auth_users u ON u.id=m.user_id WHERE m.project_id=? AND m.user_id=?`, target.projectId, target.userId);
    if (!member) throw new ProjectAccessError('not_found');
    return member;
  }

  private publicView(target: P1IntegrationTarget, value: unknown): P1IntegrationBindingView {
    const result = schemas[target.kind].safeParse(value);
    if (!result.success || (result.data.state === 'verified' && (target.kind !== 'wps_member' || result.data.userId !== target.userId))) {
      throw unavailable();
    }
    return result.data;
  }

  private readBinding(target: P1IntegrationTarget): P1IntegrationBindingRecord {
    let binding;
    try { binding = this.options.port.readBinding(this.options.db, target); }
    catch { throw unavailable(); }
    if (binding === null) return { target, view: unconfigured };
    if (!binding?.target || !sameTarget(target, binding.target)) throw unavailable();
    const view = this.publicView(target, binding.view);
    if (view.state !== 'verified') return { target, view };
    const version = z.number().int().positive().safeParse(binding.wpsBindingVersion);
    if (!version.success) throw unavailable();
    return { target, view, wpsBindingVersion: version.data };
  }

  private expectVersion(target: P1IntegrationTarget, expectedVersion: number): void {
    const actualVersion = this.readBinding(target).view.version;
    if (actualVersion !== expectedVersion) throw new ProjectAccessError('version_conflict', actualVersion);
  }

  private probe(target: P1IntegrationTarget, input: PutInput, member: MemberIdentity | undefined, changed = false): P1IntegrationProbe {
    const { projectId } = target;
    if (input.kind === 'code_host') {
      return { kind: input.kind, projectId, provider: input.provider, connectionRef: input.connectionRef, externalRepositoryId: input.externalRepositoryId };
    }
    if (input.kind === 'wps') return { kind: input.kind, projectId, connectionRef: input.connectionRef };
    if (target.kind !== 'wps_member' || !member) throw new ProjectAccessError('not_found');
    const wps = this.readBinding({ kind: 'wps', projectId }).view;
    if (wps.state !== 'ready' || !('tenantId' in wps)) {
      if (changed) throw new ProjectAccessError('version_conflict');
      throw invalidProof();
    }
    return { kind: 'wps_member', projectId, userId: target.userId, ...member, tenantId: wps.tenantId, connectionRef: wps.connectionRef,
      wpsUserId: input.wpsUserId, wpsBindingVersion: wps.version };
  }

  private verifiedView(probe: P1IntegrationProbe, proof: P1VerifiedIntegration | null, version: number, checkedAt: string): P1IntegrationBindingView {
    if (!proof || proof.kind !== probe.kind || proof.projectId !== probe.projectId || proof.connectionRef !== probe.connectionRef) throw invalidProof();
    if (probe.kind === 'code_host' && proof.kind === 'code_host' && proof.provider === probe.provider &&
      proof.externalRepositoryId === probe.externalRepositoryId) {
      return { state: 'ready', version, checkedAt, provider: probe.provider, connectionRef: probe.connectionRef, externalRepositoryId: probe.externalRepositoryId };
    }
    if (probe.kind === 'wps' && proof.kind === 'wps' && P1IntegrationId.safeParse(proof.tenantId).success) {
      return { state: 'ready', version, checkedAt, connectionRef: probe.connectionRef, tenantId: proof.tenantId };
    }
    if (probe.kind === 'wps_member' && proof.kind === 'wps_member' && proof.issuer === probe.issuer && proof.sub === probe.sub &&
      proof.userId === probe.userId && proof.tenantId === probe.tenantId && proof.wpsUserId === probe.wpsUserId &&
      proof.wpsBindingVersion === probe.wpsBindingVersion) {
      return { state: 'verified', version, checkedAt, userId: probe.userId, tenantId: probe.tenantId, wpsUserId: probe.wpsUserId };
    }
    throw invalidProof();
  }

  private async readOnly<T>(check: () => unknown, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    check();
    const controller = new AbortController();
    const failure = { ok: false } as const;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof failure>((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(failure); }, this.timeoutMs);
    });
    const result = await Promise.race([
      timeout,
      Promise.resolve().then(() => operation(controller.signal)).then((value) => ({ ok: true as const, value }), () => failure),
    ]).finally(() => clearTimeout(timer));
    check();
    if (!result.ok) throw unavailable();
    return result.value;
  }
}

export function registerP1IntegrationRoutes(app: FastifyInstance, options: P1IntegrationsHttpOptions,
  identity: (req: FastifyRequest) => RequestIdentity): void {
  const bindings = new IntegrationBindings(options);
  const respond = async (reply: FastifyReply, action: () => unknown) => {
    reply.header('Cache-Control', 'private, no-store');
    try { return await action(); }
    catch (error) {
      if (!(error instanceof IntegrationError)) throw error;
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    }
  };

  app.get(catalogRoute, (req, reply) => respond(reply, () =>
    bindings.catalog(identity(req), P1IntegrationId.parse((req.params as { id: string }).id))));
  for (const { kind, path } of bindingRoutes) {
    app.get(path, (req, reply) => respond(reply, () => bindings.get(identity(req), routeTarget(req, kind))));
    app.put(path, (req, reply) => respond(reply, () => bindings.mutate(identity(req), routeTarget(req, kind),
      { method: 'PUT', input: putInput(kind, req.body) }, idempotencyKey.parse(req.headers['idempotency-key']))));
    app.delete(path, (req, reply) => respond(reply, () => bindings.mutate(identity(req), routeTarget(req, kind),
      { method: 'DELETE', input: P1IntegrationDeleteInput.parse(req.body) }, idempotencyKey.parse(req.headers['idempotency-key']))));
  }
}
