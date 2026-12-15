import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir } from './helpers';

it('lets only platform admins stop the platform and only owners or admins pause employees in writable mode', async () => {
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const at = '2027-01-01T12:00:00Z';
  const dir = mkdtempSync(join(tmpdir(), 'rd-ops-'));
  const server = openServer(dir, { p1: createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    platformAdmins: [{ issuer, sub: 'admin' }],
    existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
      challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 9) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 10) } },
      oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
    }),
  }) });
  try {
    await server.ready;
    const db = server.cp.store.database;
    const sign = async (sub: string, fill: number) => {
      const token = Buffer.alloc(32, fill).toString('base64url');
      new SqliteAuthRepository(db).issueSession({ issuer, sub, displayName: sub }, sub + '-fallback', {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00Z',
      }, undefined, at);
      const cookie = AUTH_SESSION_COOKIE + '=' + token;
      const me = (await server.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } })).json();
      return { cookie, me };
    };
    const admin = await sign('admin', 41);
    const owner = await sign('owner', 42);
    const outsider = await sign('outsider', 43);
    expect(admin.me).toMatchObject({ platformAdmin: true, features: { killSwitch: true, employeeState: true } });
    expect(owner.me.platformAdmin).toBe(false);
    const post = (who: { cookie: string; me: { csrfToken: string } }, url: string, payload: Record<string, unknown>, key: string) => server.app.inject({
      method: 'POST', url: '/rd-api' + url, payload,
      headers: { cookie: who.cookie, origin, 'idempotency-key': key, 'x-csrf-token': who.me.csrfToken },
    });

    expect((await post(owner, '/api/settings/kill-switch', { enabled: true }, 'owner-stop')).statusCode).toBe(403);
    expect((await post(outsider, '/api/settings/kill-switch', { enabled: true }, 'outsider-stop')).statusCode).toBe(403);
    expect(db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key='kill_switch'")?.value_json ?? 'false').toBe('false');
    const stop = await post(admin, '/api/settings/kill-switch', { enabled: true }, 'admin-stop');
    expect(stop.statusCode, stop.body).toBe(200);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action='p1.kill_switch' AND actor_subject_id=?", admin.me.userId)).toEqual({ n: 1 });
    expect((await post(admin, '/api/settings/kill-switch', { enabled: false }, 'admin-resume')).statusCode).toBe(200);

    const hired = await server.cp.createEmployee(CreateEmployeeV3Body.parse({ requestId: 'ops-hire', name: '全栈员工',
      responsibility: '研发', skills: ['code'], projectIds: ['prj_demo'] }), 'ops-hire', owner.me.userId);
    const employee = server.cp.store.mustEmployee(hired.body.employee.id);
    const pause = (who: typeof owner, key: string, version: number) => post(who, `/api/employees/${employee.id}/state`, { expectedVersion: version, state: 'paused' }, key);
    expect((await pause(outsider, 'outsider-pause', employee.version)).statusCode).toBe(404);
    expect((await pause(admin, 'invisible-admin-pause', employee.version)).statusCode).toBe(404);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo',?,'viewer')", admin.me.userId);
    const paused = await pause(owner, 'owner-pause', employee.version);
    expect(paused.statusCode, paused.body).toBe(200);
    const scoped = (await server.app.inject({ url: '/rd-api/api/employees/' + employee.id, headers: { cookie: owner.cookie } })).json();
    expect(paused.json()).toEqual({ ...scoped, employee: { ...scoped.employee, version: paused.json().employee.version } });
    expect(server.cp.store.mustEmployee(employee.id).state).toBe('paused');
    const resumed = await post(admin, `/api/employees/${employee.id}/state`, { expectedVersion: server.cp.store.mustEmployee(employee.id).version, state: 'ready' }, 'admin-resume-employee');
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action='p1.employee_state' AND project_id='prj_demo'")).toEqual({ n: 2 });
    expect((await post(owner, '/api/employees/emp_missing/state', { expectedVersion: 1, state: 'paused' }, 'missing')).statusCode).toBe(404);
    const prefs = { enabled: true, gate: false, review: true, failed: true, question: true };
    const put = await server.app.inject({ method: 'PUT', url: '/rd-api/api/me/notification-prefs', payload: prefs,
      headers: { cookie: owner.cookie, origin, 'idempotency-key': 'prefs', 'x-csrf-token': owner.me.csrfToken } });
    expect(put.statusCode, put.body).toBe(200);
    const read = (who: typeof owner) => server.app.inject({ url: '/rd-api/api/me/notification-prefs', headers: { cookie: who.cookie } });
    expect((await read(owner)).json().prefs).toEqual(prefs);
    expect((await read(admin)).json().prefs).toMatchObject({ enabled: false, gate: true });
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('stores notification preferences per account in writable mode and as one local account otherwise (T20)', async () => {
  const local = (await import('./helpers')).tempServer({ authToken: 'token' });
  try {
    await local.ready;
    const headers = { authorization: 'Bearer token' };
    expect((await local.app.inject({ url: '/api/me/notification-prefs', headers })).json().prefs).toMatchObject({ enabled: false });
    const saved = await local.app.inject({ method: 'PUT', url: '/api/me/notification-prefs', headers,
      payload: { enabled: true, gate: true, review: false, failed: true, question: true } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await local.app.inject({ url: '/api/me/notification-prefs', headers })).json().prefs).toMatchObject({ enabled: true, review: false });
    expect((await local.app.inject({ method: 'PUT', url: '/api/me/notification-prefs', headers, payload: { enabled: 'yes' } })).statusCode).toBe(400);
  } finally {
    await local.release();
    removeTestDir(local.dir);
  }
});
