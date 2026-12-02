import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { AuthError } from '../src/auth/service';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { sendP1Error } from '../src/p1/http';
import { migrateP1IntegrationRequests, registerP1IntegrationRoutes } from '../src/p1/integrations-http';
import type { P1IntegrationBindingRecord, P1IntegrationProbe, P1IntegrationTarget, P1VerifiedIntegration, ProjectIntegrationPort } from '../src/p1/ports';
import { migrateProjectAccess, ProjectMemberships, SqliteProjectAccess } from '../src/p1/project-access';

const issuer = 'https://identity.invalid';
const at = '2026-12-02T12:00:00.000Z';
const base = (project = 'project-a') => '/api/projects/' + project + '/integrations/';
const caller = (userId: string): CallerContext => ({ kind: 'user', issuer, subjectId: userId, traceId: 'trace-' + userId });
const observers: Array<{ app: ReturnType<typeof Fastify>; db: Db }> = [];

afterEach(async () => {
  for (const { app, db } of observers.splice(0)) {
    await app.close();
    db.raw.close();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function verified(probe: P1IntegrationProbe): P1VerifiedIntegration {
  return probe.kind === 'wps' ? { ...probe, tenantId: probe.projectId === 'project-a' ? 'tenant-a' : 'tenant-b' } : probe;
}

function fakeBindings() {
  const targetId = (target: P1IntegrationTarget) => target.kind === 'wps_member' ? target.userId : '';
  const readBinding = vi.fn<ProjectIntegrationPort['readBinding']>((db, target) => {
    const item = db.get<{ record: string }>('SELECT record FROM fixture_bindings WHERE project_id=? AND kind=? AND target_id=?',
      target.projectId, target.kind, targetId(target));
    return item ? JSON.parse(item.record) as P1IntegrationBindingRecord : null;
  });
  const writeBinding = vi.fn<ProjectIntegrationPort['writeBinding']>((db, binding, expected) => {
    const { target, view } = binding;
    const old = readBinding(db, target);
    if ((old?.view.version ?? 0) !== expected) return 'version_conflict';
    if (target.kind === 'wps_member' && view.state === 'verified' && db.get(`
      SELECT 1 FROM fixture_bindings WHERE project_id=? AND kind='wps_member' AND target_id!=?
      AND json_extract(record,'$.view.state')='verified' AND json_extract(record,'$.view.tenantId')=?
      AND json_extract(record,'$.view.wpsUserId')=? AND json_extract(record,'$.wpsBindingVersion')=?
    `, target.projectId, target.userId, view.tenantId, view.wpsUserId, binding.wpsBindingVersion ?? null)) return 'identity_conflict';
    db.run(`INSERT INTO fixture_bindings(project_id,kind,target_id,record) VALUES (?,?,?,?)
      ON CONFLICT(project_id,kind,target_id) DO UPDATE SET record=excluded.record`,
    target.projectId, target.kind, targetId(target), JSON.stringify(binding));
    return 'applied';
  });
  return { readBinding, writeBinding };
}

function fixture(timeoutMs = 3000) {
  const db = openDatabase(':memory:');
  const app = Fastify();
  observers.push({ app, db });
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1IntegrationRequests(db);
    db.exec('CREATE TABLE fixture_bindings(project_id TEXT, kind TEXT, target_id TEXT, record TEXT, PRIMARY KEY(project_id,kind,target_id))');
    for (const id of ['project-a', 'project-b']) {
      db.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,membership_version) VALUES (?,?,?,?,?,?,?,?)',
        id, id, 'local://fixture', 'main', '/fixture', '[]', '[]', 1);
    }
    for (const [id, role, project] of [
      ['owner', 'owner', 'project-a'], ['other-owner', 'owner', 'project-a'],
      ['viewer', 'viewer', 'project-a'], ['member', 'member', 'project-a'], ['colleague', 'member', 'project-a'],
      ['outside', 'owner', 'project-b'], ['outside-member', 'member', 'project-b'],
    ] as const) {
      db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', id, issuer, 'oidc-' + id, id);
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project, id, role);
    }
  });
  const access = new SqliteProjectAccess(db);
  const memberships = new ProjectMemberships(db, access, () => at);
  const catalog = vi.fn<ProjectIntegrationPort['catalog']>(async (projectId) => [
    { projectId, connectionRef: 'code-test-a', type: 'github', label: '试点仓库', privateMetadata: 'fixture-only' },
    { projectId, connectionRef: 'wps-test', type: 'wps', label: '试点消息' },
  ]);
  const verify = vi.fn<ProjectIntegrationPort['verify']>(async (probe) => verified(probe));
  const port = { catalog, verify, ...fakeBindings() };
  const inactive = new Set<string>();
  app.setErrorHandler((error, _req, reply) => {
    if (sendP1Error(error, reply)) return;
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'validation' } });
    return reply.code(500).send({ error: { code: 'unexpected' } });
  });
  registerP1IntegrationRoutes(app, { db, access, port, timeoutMs, now: () => at }, (req) => {
    const userId = req.headers['x-test-user'];
    if (typeof userId !== 'string') throw new AuthError('auth_required');
    return { caller: caller(userId), sessionActive: () => !inactive.has(userId) };
  });
  const get = (url: string, userId = 'owner') => app.inject({ method: 'GET', url, headers: { 'x-test-user': userId } });
  const change = (method: 'PUT' | 'DELETE', url: string, payload: Record<string, unknown>, key: string, userId = 'owner') =>
    app.inject({ method, url, payload, headers: { 'x-test-user': userId, 'idempotency-key': key } });
  const put = (url: string, payload: Record<string, unknown>, key: string, userId = 'owner') => change('PUT', url, payload, key, userId);
  const del = (url: string, expectedVersion: number, key: string, userId = 'owner') => change('DELETE', url, { expectedVersion }, key, userId);
  return { app, db, port, get, put, del, memberships, inactive };
}

const codeHost = { provider: 'github', connectionRef: 'code-test-a', externalRepositoryId: 'repo-101', expectedVersion: 0 };
const wps = { connectionRef: 'wps-test', expectedVersion: 0 };

describe('P1 A5 project integration routes', () => {
  it('only shows a bounded logical catalog and binding state to the owner', async () => {
    const { app, get, port } = fixture();
    expect((await app.inject(base() + 'catalog')).statusCode).toBe(401);
    expect((await get(base() + 'catalog', 'viewer')).statusCode).toBe(403);
    expect((await get(base() + 'catalog', 'outside')).statusCode).toBe(404);
    expect(port.catalog).not.toHaveBeenCalled();

    const catalog = await get(base() + 'catalog');
    expect(catalog.statusCode).toBe(200);
    expect(catalog.headers['cache-control']).toBe('private, no-store');
    expect(catalog.json()).toEqual({ connections: [
      { connectionRef: 'code-test-a', type: 'github', label: '试点仓库' },
      { connectionRef: 'wps-test', type: 'wps', label: '试点消息' },
    ] });
    expect((await get(base() + 'code-host')).json()).toEqual({ state: 'unconfigured', version: 0 });
    expect((await get(base() + 'wps/members/outside-member')).statusCode).toBe(404);
    port.catalog.mockResolvedValueOnce([{ projectId: 'project-b', connectionRef: 'foreign', type: 'wps', label: 'Foreign' }]);
    const incorrect = await get(base() + 'catalog');
    expect(incorrect.statusCode).toBe(503);
    expect(incorrect.body).not.toContain('Foreign');
  });

  it('verifies the exact registered repository before committing and keeps the replay scoped to the actor', async () => {
    const { app, db, get, put, del, port } = fixture();
    const url = base() + 'code-host';
    expect((await app.inject({ method: 'PUT', url, payload: codeHost, headers: { 'x-test-user': 'owner' } })).statusCode).toBe(400);
    expect((await put(url, { ...codeHost, rawCredential: 'fixture' }, 'strict')).statusCode).toBe(400);
    expect(port.verify).not.toHaveBeenCalled();
    port.verify.mockResolvedValueOnce({ ...codeHost, kind: 'code_host', projectId: 'project-a', provider: 'github', externalRepositoryId: 'same-name-102' });
    expect((await put(url, codeHost, 'save')).statusCode).toBe(422);
    expect(port.writeBinding).not.toHaveBeenCalled();

    const confirmed = await put(url, codeHost, 'save');
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toEqual({ state: 'ready', version: 1, checkedAt: at,
      provider: 'github', connectionRef: codeHost.connectionRef, externalRepositoryId: 'repo-101' });
    expect((await put(url, codeHost, 'save')).body).toBe(confirmed.body);
    expect((await put(url, { ...codeHost, externalRepositoryId: 'repo-102' }, 'save')).json()).toMatchObject({ error: { code: 'idempotency_conflict' } });
    const another = await put(url, codeHost, 'save', 'other-owner');
    expect(another.statusCode).toBe(409);
    expect(another.json()).toMatchObject({ error: { code: 'version_conflict', details: { currentVersion: 1 } } });
    expect(port.verify).toHaveBeenCalledTimes(2);
    expect(db.all("SELECT project_id,actor_subject_id,target_type FROM audit_log WHERE action='integration.bind'"))
      .toEqual([{ project_id: 'project-a', actor_subject_id: 'owner', target_type: 'integration.code_host' }]);
    expect((await del(url, 1, 'disable')).json()).toEqual({ state: 'disabled', version: 2 });
    expect((await get(url)).json()).toEqual({ state: 'disabled', version: 2 });
  });

  it('rolls back the binding and idempotency record if audit fails, then commits only one concurrent replay', async () => {
    const { db, get, put, port } = fixture();
    const url = base() + 'code-host';
    db.exec(`CREATE TRIGGER fixture_audit_error BEFORE INSERT ON audit_log
      WHEN NEW.action='integration.bind' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;`);
    expect((await put(url, codeHost, 'retry')).statusCode).toBe(500);
    expect(port.writeBinding).toHaveBeenCalledOnce();
    expect((await get(url)).json()).toEqual({ state: 'unconfigured', version: 0 });
    expect(db.all('SELECT * FROM p1_integration_requests')).toEqual([]);

    db.exec('DROP TRIGGER fixture_audit_error');
    port.writeBinding.mockClear();
    const [first, second] = await Promise.all([put(url, codeHost, 'retry'), put(url, codeHost, 'retry')]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.body).toBe(first.body);
    expect(port.writeBinding).toHaveBeenCalledOnce();
    expect(db.all('SELECT * FROM p1_integration_requests')).toHaveLength(1);
    expect(db.all("SELECT id FROM audit_log WHERE action='integration.bind'")).toHaveLength(1);
  });

  it('checks a current member against the project tenant and keeps duplicate WPS identities scoped', async () => {
    const { db, get, put, del, port } = fixture();
    const wpsUrl = base() + 'wps';
    const memberUrl = wpsUrl + '/members/member';
    expect((await put(wpsUrl, wps, 'install')).json()).toMatchObject({ tenantId: 'tenant-a', version: 1 });
    expect((await put(base('project-b') + 'wps', wps, 'install', 'outside')).json()).toMatchObject({ tenantId: 'tenant-b', version: 1 });
    const body = { wpsUserId: 'same-name', expectedVersion: 0 };
    const probe = { kind: 'wps_member' as const, projectId: 'project-a', userId: 'member', issuer, sub: 'oidc-member',
      tenantId: 'tenant-a', wpsUserId: 'same-name', wpsBindingVersion: 1, connectionRef: 'wps-test' };
    port.verify.mockResolvedValueOnce({ ...probe, tenantId: 'tenant-b' }).mockResolvedValueOnce({ ...probe, sub: 'oidc-colleague' });
    expect((await put(memberUrl, body, 'member-wps')).statusCode).toBe(422);
    expect((await put(memberUrl, body, 'member-wps')).statusCode).toBe(422);
    expect((await put(memberUrl, body, 'member-wps')).json()).toEqual({
      state: 'verified', version: 1, checkedAt: at, userId: 'member', tenantId: 'tenant-a', wpsUserId: 'same-name',
    });
    expect(port.verify).toHaveBeenLastCalledWith(probe, expect.any(AbortSignal));
    expect((await put(wpsUrl + '/members/colleague', body, 'duplicate')).statusCode).toBe(409);
    expect((await put(base('project-b') + 'wps/members/outside-member', body, 'member-wps', 'outside')).json())
      .toMatchObject({ state: 'verified', tenantId: 'tenant-b' });
    expect((await del(wpsUrl, 1, 'wps-off')).statusCode).toBe(200);
    expect((await get(memberUrl)).json()).toEqual({ state: 'disabled', version: 1 });
    expect((await get(base('project-b') + 'wps/members/outside-member', 'outside')).json()).toMatchObject({ state: 'verified' });
    expect((await del(memberUrl, 1, 'member-off')).json()).toEqual({ state: 'disabled', version: 2 });
    expect(db.get<{ number: number }>('SELECT COUNT(*) AS number FROM fixture_bindings')?.number).toBe(4);
  });

  it('rejects completed probes after owner or member revocation and does not persist a binding', async () => {
    const { get, put, memberships, port } = fixture();
    const codeUrl = base() + 'code-host';
    let pending = deferred<P1VerifiedIntegration>();
    let arrived = deferred<P1IntegrationProbe>();
    port.verify.mockImplementationOnce((probe) => { arrived.resolve(probe); return pending.promise; });
    const codeRequest = put(codeUrl, codeHost, 'revoked-owner');
    const codeProbe = await arrived.promise;
    memberships.put(caller('other-owner'), 'project-a', 'owner', { role: 'viewer', expectedVersion: 1 });
    pending.resolve(verified(codeProbe));
    expect((await codeRequest).statusCode).toBe(403);
    expect(port.writeBinding).not.toHaveBeenCalled();
    expect((await get(codeUrl, 'other-owner')).json()).toEqual({ state: 'unconfigured', version: 0 });

    expect((await put(base() + 'wps', wps, 'wps', 'other-owner')).statusCode).toBe(200);
    port.writeBinding.mockClear();
    pending = deferred<P1VerifiedIntegration>();
    arrived = deferred<P1IntegrationProbe>();
    port.verify.mockImplementationOnce((probe) => { arrived.resolve(probe); return pending.promise; });
    const memberRequest = put(base() + 'wps/members/member', { wpsUserId: 'wps-member', expectedVersion: 0 }, 'revoked-member', 'other-owner');
    const memberProbe = await arrived.promise;
    memberships.delete(caller('other-owner'), 'project-a', 'member', { expectedVersion: 2 });
    pending.resolve(verified(memberProbe));
    expect((await memberRequest).statusCode).toBe(404);
    expect(port.writeBinding).not.toHaveBeenCalled();
  });

  it('times out read-only probes without disturbing an existing binding and allows the same key to retry', async () => {
    const { get, put, port } = fixture(25);
    const url = base() + 'code-host';
    expect((await put(url, codeHost, 'initial')).statusCode).toBe(200);
    let signal: AbortSignal | undefined;
    port.verify.mockImplementationOnce((_probe, currentSignal) => {
      signal = currentSignal;
      return new Promise(() => undefined);
    });
    const update = { ...codeHost, externalRepositoryId: 'repo-102', expectedVersion: 1 };
    const timedOut = await put(url, update, 'retry');
    expect(timedOut.statusCode).toBe(503);
    expect(timedOut.json()).toMatchObject({ error: { code: 'integration_unavailable' } });
    expect(signal?.aborted).toBe(true);
    expect((await get(url)).json()).toMatchObject({ externalRepositoryId: codeHost.externalRepositoryId, version: 1 });
    expect((await put(url, update, 'retry')).json()).toMatchObject({ externalRepositoryId: 'repo-102', version: 2 });
  });

  it('rechecks the RD session and the project WPS binding after asynchronous reads', async () => {
    const { get, put, del, inactive, port } = fixture();
    const catalogProbe = deferred<Awaited<ReturnType<ProjectIntegrationPort['catalog']>>>();
    const catalogStarted = deferred<void>();
    port.catalog.mockImplementationOnce(() => { catalogStarted.resolve(); return catalogProbe.promise; });
    const catalog = get(base() + 'catalog');
    await catalogStarted.promise;
    inactive.add('owner');
    catalogProbe.resolve([]);
    expect((await catalog).statusCode).toBe(401);
    inactive.delete('owner');

    const url = base() + 'wps';
    expect((await put(url, wps, 'parent')).statusCode).toBe(200);
    const pending = deferred<P1VerifiedIntegration>();
    const arrived = deferred<P1IntegrationProbe>();
    port.verify.mockImplementationOnce((probe) => { arrived.resolve(probe); return pending.promise; });
    const member = put(url + '/members/member', { wpsUserId: 'wps-member', expectedVersion: 0 }, 'member-pending');
    const probe = await arrived.promise;
    expect((await del(url, 1, 'parent-off')).statusCode).toBe(200);
    pending.resolve(verified(probe));
    expect((await member).json()).toMatchObject({ error: { code: 'version_conflict' } });
    expect((await get(url + '/members/member')).json()).toEqual({ state: 'unconfigured', version: 0 });
  });
});
