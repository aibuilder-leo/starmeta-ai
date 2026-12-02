import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHttp } from '../src/http';
import { createAuthService, migrateAuth, SqliteAuthRepository, AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE } from '../src/auth';
import { P1DeliveryDecisions, migrateP1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { migrateProjectAccess, ProjectMemberships, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';
import { removeTestDir, tempServer } from './helpers';

const origin = 'https://starmeta.example.test';
const issuer = 'https://identity.example.test';
const redirectUri = new URL('/rd-api/api/auth/callback', origin);
const token = Buffer.alloc(32, 11).toString('base64url');
const cookie = AUTH_SESSION_COOKIE + '=' + token;
const expiresAt = '2027-01-01T00:00:00.000Z';
const now = new Date('2026-12-01T00:00:00.000Z');
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const opened = tempServer();
  cleanup.push(async () => { await opened.release(); removeTestDir(opened.dir); });
  const db = opened.cp.store.database;
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); migrateP1DeliveryDecisions(db); });
  const repository = new SqliteAuthRepository(db);
  repository.issueSession({ issuer, sub: 'owner-sub', displayName: '项目负责人' }, 'owner-id', {
    tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt,
  }, undefined, now.toISOString());
  const access = new SqliteProjectAccess(db);
  const memberships = new ProjectMemberships(db, access);
  memberships.claimExistingProjects([{ projectId: 'prj_demo', issuer, sub: 'owner-sub' }]);
  db.run('INSERT INTO auth_users VALUES (?,?,?,?)', 'member-id', issuer, 'member-sub', '同事');
  const auth = createAuthService({ repository,
    oidc: {
      async authorize({ state, nonce, codeChallenge }) {
        const params = new URLSearchParams({ state, nonce, code_challenge: codeChallenge });
        return issuer + '/authorize?' + params;
      },
      async exchange({ url }) {
        expect(url.origin).toBe(origin);
        expect(url.pathname).toBe(redirectUri.pathname);
        expect(url.searchParams.get('code')).toBe('fixture-code');
        return { issuer, sub: 'member-sub', displayName: '同事', expiresAt: Date.parse(expiresAt) };
      },
    },
    publicOrigin: origin,
    challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 22) } },
    csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 21) } },
    now: () => now.getTime(),
  });
  const decisions = new P1DeliveryDecisions(db, access, { audit: recordP1Audit });
  const chosen: string[] = [];
  const employeeRoles = {
    async list() { return [{ id: 'test-engineer-fixture', name: '测试岗夹具', revision: 'fixture-r1', skills: ['review'] }]; },
    async hire(_caller: unknown, body: { templateId?: string | undefined }) {
      chosen.push(body.templateId ?? '');
      return { status: 201, body: { employee: { id: 'employee-fixture' } } };
    },
  };
  const app = buildHttp(opened.cp, 'legacy-test-session', { p1: { auth, redirectUri, access, memberships, decisions, employeeRoles } });
  cleanup.push(() => app.close());
  return { app, chosen, db };
}

const cookiePair = (headers: string[] | string | undefined, name: string) => [headers].flat()
  .find((value) => value?.startsWith(name + '='))?.split(';')[0];

describe('HTTP P1 company login and project access', () => {
  it('returns to a full V3 hash, protects foreign browser callbacks and ignores legacy auth headers', async () => {
    const { app } = await fixture();
    const oldToken = await app.inject({ method: 'GET', url: '/rd-api/api/auth/me', headers: { authorization: 'Bearer legacy-test-session', 'x-forwarded-user': 'owner-id' } });
    expect(oldToken.statusCode).toBe(401);
    expect(oldToken.json().error.code).toBe('auth_required');
    expect((await app.inject({ method: 'POST', url: '/api/inbound/github', payload: { fixture: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/hooks/wps/action', payload: { fixture: true } })).statusCode).toBe(404);

    const target = '/#/v3/w/W-1?delivery=2';
    const login = await app.inject({ url: '/rd-api/api/auth/login?' + new URLSearchParams({ returnTo: target }) });
    expect(login.statusCode).toBe(303);
    const state = new URL(login.headers.location!).searchParams.get('state')!;
    const transaction = cookiePair(login.headers['set-cookie'], AUTH_LOGIN_COOKIE)!;
    expect(transaction).toBeTruthy();
    const callback = '/rd-api/api/auth/callback?' + new URLSearchParams({ state, code: 'fixture-code' });
    const foreign = await app.inject({ url: callback });
    expect(foreign.statusCode).toBe(401);
    expect(foreign.headers['set-cookie']).toBeUndefined();
    const authorized = await app.inject({ url: callback, headers: { cookie: transaction, host: 'untrusted.example.test' } });
    expect(authorized.statusCode).toBe(303);
    expect(authorized.headers.location).toBe(target);
    const session = cookiePair(authorized.headers['set-cookie'], AUTH_SESSION_COOKIE)!;
    const me = await app.inject({ url: '/rd-api/api/auth/me', headers: { cookie: session } });
    expect(me.headers['cache-control']).toBe('no-store');
    expect(me.json()).toMatchObject({ userId: 'member-id', displayName: '同事' });
    expect((await app.inject({ url: '/api/projects/prj_demo/members', headers: { cookie: session } })).statusCode).toBe(404);
  });

  it('returns scoped project data and pins a registered role before the hiring port', async () => {
    const { app, chosen } = await fixture();
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    const headers = { cookie, origin, 'x-csrf-token': me.json().csrfToken as string, 'idempotency-key': 'hire-one' };
    expect((await app.inject({ url: '/api/projects', headers })).headers['cache-control']).toBe('private, no-store');
    const available = await app.inject({ url: '/api/employee-templates', headers });
    expect(available.json().templates).toMatchObject([{ id: 'test-engineer-fixture', revision: 'fixture-r1' }]);
    const body = { requestId: 'hire-one', name: '测试员工', responsibility: '', templateId: 'test-engineer-fixture', projectIds: ['prj_demo'] };
    const unlisted = await app.inject({ method: 'POST', url: '/api/employees', headers, payload: { ...body, skills: ['code'] } });
    expect(unlisted.statusCode).toBe(403);
    expect(chosen).toEqual([]);
    const availableRole = await app.inject({ method: 'POST', url: '/api/employees', headers, payload: { ...body, skills: ['review'] } });
    expect(availableRole.statusCode).toBe(201);
    expect(chosen).toEqual(['test-engineer-fixture']);
  });

  it('serves the workbench overview with only the signed-in project and no foreign pending count', async () => {
    const { app, db } = await fixture();
    db.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES (?,?,?,?,?,?,?)',
      'foreign-project', 'Unrelated project', 'local://fixture', 'main', '/fixture', '[]', '[]');
    db.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      'foreign-task', 'W-foreign', 'Unrelated task', 'Unrelated goal', 'foreign-employee', 'foreign-project',
      'waiting', 'fixture', 'unrelated-trace', '{}', now.toISOString(), now.toISOString());
    db.run('INSERT INTO human_requests(id,task_id,type,status,payload_json,created_at) VALUES (?,?,?,?,?,?)',
      'foreign-pending', 'foreign-task', 'gate', 'open', '{}', now.toISOString());
    db.run('INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
      'demo-employee', '本项目员工', 'fullstack-engineer', 'ready', '[]', now.toISOString(), now.toISOString());
    db.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', 'demo-employee', 'prj_demo', now.toISOString());
    db.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,wait_reason,branch,trace_id,budget_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      'demo-task', 'W-demo', '本项目工作项', '本项目目标', 'demo-employee', 'prj_demo',
      'waiting', 'gate', 'fixture', 'demo-trace', '{}', now.toISOString(), now.toISOString());
    db.run('INSERT INTO human_requests(id,task_id,type,status,payload_json,created_at) VALUES (?,?,?,?,?,?)',
      'demo-pending', 'demo-task', 'gate', 'open', '{}', now.toISOString());
    const response = await app.inject({ url: '/rd-api/api/overview', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toMatchObject({
      projects: [{ id: 'prj_demo' }], employees: [{ id: 'demo-employee' }],
      pending: { count: 1, items: [{ taskId: 'demo-task' }] }, sessions: { inbox: [{ id: 'demo-task' }], active: [], recent: [] },
    });
    expect(response.body).not.toContain('foreign-');
    expect((await app.inject({ url: '/rd-api/api/overview' })).statusCode).toBe(401);
  });

  it('checks Origin, CSRF, actor-scoped replay and logs out the captured session', async () => {
    const { app } = await fixture();
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    const csrfToken = me.json().csrfToken as string;
    const headers = { cookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': 'test-one' };
    const url = '/api/projects/prj_demo/members/member-id';
    const payload = { role: 'member', expectedVersion: 1 };
    const foreign = await app.inject({ method: 'PUT', url, headers: { ...headers, origin: 'https://untrusted.example.test' }, payload });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    const first = await app.inject({ method: 'PUT', url, headers, payload });
    expect(first.statusCode).toBe(200);
    const repeated = await app.inject({ method: 'PUT', url, headers, payload });
    expect(repeated.json()).toEqual(first.json());
    const changed = await app.inject({ method: 'PUT', url, headers, payload: { ...payload, role: 'viewer' } });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.code).toBe('idempotency_conflict');
    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers });
    expect(logout.statusCode).toBe(204);
    expect((await app.inject({ url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });
});
