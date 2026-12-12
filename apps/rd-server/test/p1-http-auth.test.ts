import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditPage } from '@starmeta-ai/contracts/rd';
import { ChatService, FakeChatRuntime, openChatDatabase } from '../src/chat/service';
import { DshCodingRuntime } from '../src/dsh-coding';
import { buildHttp } from '../src/http';
import { createAuthService, migrateAuth, SqliteAuthRepository, AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE } from '../src/auth';
import { P1DeliveryDecisions, migrateP1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { migrateProjectAccess, ProjectMemberships, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';
import { projectAdminsFromEnv, type PlatformAdmin } from '../src/p1/project-admin';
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

async function fixture(platformAdmins: PlatformAdmin[] = [], options?: Parameters<typeof tempServer>[0]) {
  const opened = tempServer(options);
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
  const chatDb = openChatDatabase(':memory:');
  const chat = new ChatService(chatDb, new FakeChatRuntime(), () => false);
  const app = buildHttp(opened.cp, 'legacy-test-session', { chat, p1: { auth, redirectUri, access, memberships, decisions, employeeRoles, platformAdmins } });
  cleanup.push(async () => { await chat.close(); await app.close(); chatDb.raw.close(); });
  return { app, chosen, db };
}

const cookiePair = (headers: string[] | string | undefined, name: string) => [headers].flat()
  .find((value) => value?.startsWith(name + '='))?.split(';')[0];

describe('HTTP P1 company login and project access', () => {
  it('keeps chat history, sending, cancellation and deletion private to the signed-in account', async () => {
    const { app, db } = await fixture();
    const other = Buffer.alloc(32, 12).toString('base64url');
    new SqliteAuthRepository(db).issueSession({ issuer, sub: 'member-sub', displayName: '同事' }, 'member-id', {
      tokenHash: createHash('sha256').update(other).digest('hex'), csrfKeyId: 'csrf', expiresAt,
    }, undefined, now.toISOString());
    const headersFor = async (session: string) => {
      const cookies = { cookie: AUTH_SESSION_COOKIE + '=' + session };
      const me = (await app.inject({ url: '/api/auth/me', headers: cookies })).json();
      return { ...cookies, origin, 'x-csrf-token': me.csrfToken };
    };
    const owner = await headersFor(token);
    const stranger = await headersFor(other);
    expect((await app.inject({ method: 'POST', url: '/api/chats', headers: { cookie } })).statusCode).toBe(403);
    const created = await app.inject({ method: 'POST', url: '/api/chats', headers: owner });
    expect(created.statusCode).toBe(201);
    const path = '/api/chats/' + created.json().id;
    const payload = { text: '这是一段独立对话', requestId: randomUUID() };
    const first = await app.inject({ method: 'POST', url: path + '/messages', headers: owner, payload });
    expect(first.statusCode).toBe(202);
    expect((await app.inject({ method: 'DELETE', url: path, headers: owner })).statusCode).toBe(409);
    const turnId = first.json().id;
    const duplicate = await app.inject({ method: 'POST', url: path + '/messages', headers: owner, payload });
    expect(duplicate.json().id).toBe(turnId);
    expect((await app.inject({ url: path + '/stream', headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ url: path, headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: path, headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: path, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: path + '/cancel', headers: stranger, payload: { turnId } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/chats', headers: stranger })).json().chats).toEqual([]);
    const stopped = await app.inject({ method: 'POST', url: path + '/cancel', headers: owner, payload: { turnId } });
    expect(stopped.statusCode).toBe(204);
    await expect.poll(async () => (await app.inject({ url: path, headers: owner })).json().turns)
      .toMatchObject([{ id: turnId, state: 'cancelled' }]);
    expect((await app.inject({ method: 'DELETE', url: path, headers: owner })).statusCode).toBe(204);
    expect((await app.inject({ url: path, headers: owner })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/chats', headers: owner })).json().chats).toEqual([]);
  });

  it('reports deployed model metadata to signed-in workbench users', async () => {
    const config = { baseUrl: 'https://route.example.test/v1', model: 'web-fixture', apiKey: 'fixture-key-not-for-web' };
    const { app } = await fixture([], {
      runtime: new DshCodingRuntime(config),
      view: { model: { name: config.model, baseConfigured: true, apiKeyPresent: true } },
    });
    const response = await app.inject({ url: '/api/overview', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().model).toEqual({ name: config.model, baseConfigured: true });
    expect(response.body).not.toContain(config.baseUrl);
    expect(response.body).not.toContain(config.apiKey);
    expect((await app.inject({ url: '/api/overview' })).statusCode).toBe(401);
  });

  it('matches only explicitly registered issuer/sub pairs for platform registration', async () => {
    expect(projectAdminsFromEnv({})).toEqual([]);
    expect(() => projectAdminsFromEnv({ STARMATE_P1_PLATFORM_ADMINS: 'invalid' })).toThrow('p1_platform_admin_config_invalid');
    const { app, db } = await fixture([{ issuer: 'https://other.example.test', sub: 'owner-sub' }]);
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    const denied = await app.inject({ method: 'POST', url: '/api/projects',
      headers: { cookie, origin, 'x-csrf-token': me.json().csrfToken, 'idempotency-key': 'register', 'x-forwarded-user': 'admin' },
      payload: { platformAdmin: true } });
    expect(denied.statusCode).toBe(403);
    expect(db.get('SELECT COUNT(*) AS n FROM projects')).toEqual({ n: 1 });
    const overview = await app.inject({ url: '/api/overview', headers: { cookie } });
    expect(overview.json().projectRegistration).toEqual({ allowed: false, issuer });
    expect((await app.inject({ url: '/api/users?query=owner', headers: { cookie } })).statusCode).toBe(403);
  });

  it('searches only logged-in accounts in the current issuer and resolves selected user IDs for registration', async () => {
    const { app, db } = await fixture([{ issuer, sub: 'owner-sub' }]);
    const repository = new SqliteAuthRepository(db, { indexVerifiedEmail: true });
    function login(id: string, displayName: string, realm = issuer) {
      repository.issueSession({ issuer: realm, sub: 'subject-' + id, displayName, verifiedEmail: 'directory-' + id + '@example.test' }, id,
        { tokenHash: 'hash-' + id, csrfKeyId: 'csrf', expiresAt }, undefined, now.toISOString());
    }
    for (let i = 0; i < 23; i++) login('person-' + i, 'Alpha ' + String(i).padStart(2, '0'));
    login('foreign', 'Alpha 00', 'https://other.example.test');
    login('percent', '%literal');
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', 'placeholder', issuer, 'pending', 'Alpha 00');
    repository.revokeSession('hash-person-0', now.toISOString());
    const search = (q: string) => app.inject({ url: '/api/users?' + new URLSearchParams({ query: q }), headers: { cookie } });
    repository.issueSession({ issuer, sub: 'email-alias', displayName: 'alias@example.test' }, 'mail-alias',
      { tokenHash: 'hash-email-alias', csrfKeyId: 'csrf', expiresAt }, undefined, now.toISOString());
    expect((await search('alias@')).json().users).toEqual([]);
    expect((await search('alias')).json().users).toEqual([{ userId: 'mail-alias', displayName: 'alias@example.test', issuer }]);
    login('at-team', '@研发一组');
    login('staff-name', '陈敏@产品部');
    expect((await search('@研')).json().users).toEqual([{ userId: 'at-team', displayName: '@研发一组', issuer }]);
    expect((await search('陈敏@')).json().users).toEqual([{ userId: 'staff-name', displayName: '陈敏@产品部', issuer }]);
    for (let i = 0; i < 21; i++) login('alias-' + i, `staff@alias${i}.example.test`);
    login('staff-team', 'staff@业务组');
    expect((await search('staff@')).json().users).toEqual([{ userId: 'staff-team', displayName: 'staff@业务组', issuer }]);
    const matches = await search('aLpHa');
    expect(matches.statusCode).toBe(200);
    const users = matches.json().users as Array<{ userId: string; displayName: string; issuer: string }>;
    expect(users).toHaveLength(20);
    expect(users[0]).toEqual({ userId: 'person-0', displayName: 'Alpha 00', issuer });
    expect(users.at(-1)?.userId).toBe('person-19');
    expect((await search('DIRECTORY-person-0@')).json().users).toEqual([users[0]]);
    repository.issueSession({ issuer, sub: 'subject-person-0', displayName: 'Alpha 00' }, 'unused-existing-user-id',
      { tokenHash: 'hash-person-0-next-login', csrfKeyId: 'csrf', expiresAt }, undefined, now.toISOString());
    expect((await search('DIRECTORY-person-0@')).json().users).toEqual([]);
    expect((await search('Alpha 00')).json().users).toEqual([users[0]]);
    expect((await search('directory-foreign')).json().users).toEqual([]);
    expect((await search('%')).json().users).toEqual([{ userId: 'percent', displayName: '%literal', issuer }]);
    expect((await search('lpha')).json().users).toEqual([]);
    const me = (await app.inject({ url: '/api/auth/me', headers: { cookie } })).json();
    const headers = { cookie, origin, 'x-csrf-token': me.csrfToken, 'idempotency-key': 'select-owner' };
    const repoPath = db.get<{ repo_path: string }>('SELECT repo_path FROM projects WHERE id=?', 'prj_demo')!.repo_path;
    const post = (userId: string) => app.inject({ method: 'POST', url: '/api/projects', headers,
      payload: { requestId: 'select-owner', name: 'Directory fixture', repoPath, firstOwner: { userId } } });
    for (const id of ['foreign', 'placeholder']) expect((await post(id)).statusCode).toBe(422);
    const selected = await post('person-0');
    expect(selected.statusCode).toBe(201);
    expect(selected.json().ownerUserId).toBe('person-0');
    expect((await post('person-0')).json()).toEqual(selected.json());
    expect(db.all('SELECT user_id FROM p1_project_members WHERE project_id=?', selected.json().project.id)).toEqual([{ user_id: 'person-0' }]);
  });

  it('registers one project, designated owner, membership version, audit and replay record atomically', async () => {
    const { app, db } = await fixture(projectAdminsFromEnv({ STARMATE_P1_PLATFORM_ADMINS: JSON.stringify([{ issuer, sub: 'owner-sub' }]) }));
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    const headers = { cookie, origin, 'x-csrf-token': me.json().csrfToken, 'idempotency-key': 'register' };
    const payload = { requestId: 'register', name: 'Isolated project',
      repoPath: db.get<{ repo_path: string }>('SELECT repo_path FROM projects WHERE id=?', 'prj_demo')!.repo_path,
      firstOwner: { issuer, sub: 'first-owner-sub' } };
    const post = () => app.inject({ method: 'POST', url: '/rd-api/api/projects', headers, payload });
    db.exec("CREATE TRIGGER fail_registration BEFORE INSERT ON p1_membership_requests WHEN NEW.operation='create_project' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    expect((await post()).statusCode).toBe(500);
    expect(db.get('SELECT COUNT(*) AS n FROM projects')).toEqual({ n: 1 });
    expect(db.get('SELECT id FROM auth_users WHERE sub=?', payload.firstOwner.sub)).toBeUndefined();
    expect(db.all("SELECT id FROM audit_log WHERE action='project.created' AND actor_subject_id='owner-id'")).toHaveLength(0);
    db.exec('DROP TRIGGER fail_registration');
    const [one, two] = await Promise.all([post(), post()]);
    expect(one.statusCode).toBe(201);
    expect(two.statusCode).toBe(201);
    expect(one.json()).toEqual(two.json());
    const { project, ownerUserId } = one.json();
    expect(one.json()).toEqual({ project: { id: expect.any(String), name: payload.name }, ownerUserId: expect.any(String), membershipVersion: 1 });
    expect(db.get('SELECT membership_version FROM projects WHERE id=?', project.id)).toEqual({ membership_version: 1 });
    expect(db.all('SELECT user_id,role FROM p1_project_members WHERE project_id=?', project.id)).toEqual([{ user_id: ownerUserId, role: 'owner' }]);
    expect(db.get('SELECT issuer,sub FROM auth_users WHERE id=?', ownerUserId)).toEqual(payload.firstOwner);
    expect(db.all('SELECT action FROM audit_log WHERE project_id=? AND actor_subject_id=? ORDER BY id', project.id, 'owner-id'))
      .toEqual([{ action: 'project.created' }, { action: 'member.claim' }]);
    expect(db.get("SELECT COUNT(*) AS n FROM p1_membership_requests WHERE operation='create_project'")).toEqual({ n: 1 });
    expect((await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { ...payload, name: 'Changed' } })).statusCode).toBe(409);
    const invalid = await app.inject({ method: 'POST', url: '/api/projects', headers: { ...headers, 'idempotency-key': 'foreign-owner' },
      payload: { ...payload, firstOwner: { issuer: 'https://other.example.test', sub: 'stranger' } } });
    expect(invalid.statusCode).toBe(422);
    const listed = await app.inject({ url: '/api/projects', headers: { cookie } });
    expect(listed.json().projects.map((p: { id: string }) => p.id)).toEqual(['prj_demo']);
  });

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

  it('round-trips the workspace replay link through company login and still checks task access', async () => {
    const { app } = await fixture();
    const target = '/#/v3/brief/tsk_private?shell=3';
    const login = await app.inject({ url: '/rd-api/api/auth/login?' + new URLSearchParams({ returnTo: target }) });
    expect(login.statusCode).toBe(303);
    const state = new URL(login.headers.location!).searchParams.get('state')!;
    const transaction = cookiePair(login.headers['set-cookie'], AUTH_LOGIN_COOKIE)!;
    const response = await app.inject({
      url: '/rd-api/api/auth/callback?' + new URLSearchParams({ state, code: 'fixture-code' }),
      headers: { cookie: transaction },
    });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(target);
    const session = cookiePair(response.headers['set-cookie'], AUTH_SESSION_COOKIE)!;
    expect((await app.inject({ url: '/rd-api/api/sessions/tsk_private', headers: { cookie: session } })).statusCode).toBe(404);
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

  it('lets only the project owner flip the retrospective switch and keeps the version guard', async () => {
    const { app, db } = await fixture();
    const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
    const owner = { cookie, origin, 'x-csrf-token': me.json().csrfToken as string };
    const project = (await app.inject({ url: '/api/projects', headers: { cookie } }).then((response) => response.json()))
      .projects.find((item: { id: string }) => item.id === 'prj_demo');
    expect(project.retrospective).toEqual({ enabled: false });
    const on = await app.inject({ method: 'POST', url: '/api/projects/prj_demo/retrospective',
      headers: { ...owner, 'idempotency-key': 'retro-on' }, payload: { expectedVersion: project.version, enabled: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json().project.retrospective).toEqual({ enabled: true });
    const stale = await app.inject({ method: 'POST', url: '/api/projects/prj_demo/retrospective',
      headers: { ...owner, 'idempotency-key': 'retro-stale' }, payload: { expectedVersion: project.version, enabled: false } });
    expect(stale.statusCode).toBe(409);
    expect(db.get<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id=?', 'prj_demo')?.settings_json)
      .toContain('"retrospective"');
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action='project.retrospective' AND actor_subject_id='owner-id'")?.n).toBe(1);
    const other = Buffer.alloc(32, 13).toString('base64url');
    new SqliteAuthRepository(db).issueSession({ issuer, sub: 'member-sub', displayName: '同事' }, 'member-id', {
      tokenHash: createHash('sha256').update(other).digest('hex'), csrfKeyId: 'csrf', expiresAt,
    }, undefined, now.toISOString());
    const otherCookie = AUTH_SESSION_COOKIE + '=' + other;
    const otherMe = await app.inject({ url: '/api/auth/me', headers: { cookie: otherCookie } });
    const denied = await app.inject({ method: 'POST', url: '/api/projects/prj_demo/retrospective',
      headers: { cookie: otherCookie, origin, 'x-csrf-token': otherMe.json().csrfToken as string, 'idempotency-key': 'retro-member' },
      payload: { expectedVersion: on.json().project.version, enabled: false } });
    // 非项目成员看不到这条企业写路由（返回 404），与其它 P1 写路由的隐藏策略一致。
    expect(denied.statusCode).toBe(404);
  });

  it('rechecks project membership on every filtered audit page', async () => {
    const { app, db } = await fixture();
    const at = '2026-12-01T11:00:00.000Z';
    for (const [project, action, summary] of [
      ['prj_demo', 'review.accept', 'older'], ['other', 'review.accept', 'foreign'],
      ['prj_demo', 'review.accept', 'newer'], ['prj_demo', 'review.reject', 'different action'],
    ] as const) db.run('INSERT INTO audit_log(at,action,summary,project_id) VALUES (?,?,?,?)', at, action, summary, project);
    const url = '/api/audit?action=review.accept&limit=1';
    expect((await app.inject({ url })).statusCode).toBe(401);
    const invalid = await app.inject({ url: url + '&unknown-filter=raw-query', headers: { cookie } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: { code: 'validation', message: '审计筛选条件无效' } });
    const one = await app.inject({ url, headers: { cookie } });
    expect(one.statusCode).toBe(200);
    const first = one.json<AuditPage>();
    expect(first.items).toMatchObject([{ summary: 'newer', projectId: 'prj_demo', actorKind: 'legacy_unknown' }]);
    expect(first.nextBefore).toEqual(expect.any(String));
    const next = url + '&before=' + encodeURIComponent(first.nextBefore!);
    const two = await app.inject({ url: next, headers: { cookie } });
    expect(two.json<AuditPage>()).toMatchObject({ items: [{ summary: 'older' }], nextBefore: null });
    expect(two.body).not.toContain('foreign');
    db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', 'prj_demo', 'owner-id');
    expect((await app.inject({ url: next, headers: { cookie } })).json()).toEqual({ items: [], nextBefore: null });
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
