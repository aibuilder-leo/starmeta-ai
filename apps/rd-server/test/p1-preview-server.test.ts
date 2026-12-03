import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetricsView } from '@starmeta-ai/contracts/rd';
import { afterEach, expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService } from '../src/auth';
import { openDatabase } from '../src/db';
import { openP1PreviewServer } from '../src/p1/preview-server';
import { openP1PreviewSnapshot, prepareP1PreviewSnapshot } from '../src/p1/preview-snapshot';
import { removeTestDir } from './helpers';

const issuer = 'https://identity.test.example';
const origin = 'https://rd.test.example';
const at = '2026-12-01T12:00:00.000Z';
const expiresAt = '2027-01-01T00:00:00.000Z';
const redirectUri = new URL('/rd-api/api/auth/callback', origin);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it('shows real SQLite snapshot rows only to the authorized company identity and refuses business writes', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'p1-preview-http-'));
  cleanups.push(() => removeTestDir(dir));
  const source = join(dir, 'backup.sqlite');
  const raw = openDatabase(source);
  const metricAt = new Date(Date.now() - 60_000).toISOString();
  const oldMetricAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
  for (const [id, cost] of [['visible', 25], ['hidden', 700]] as const) {
    raw.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES (?,?,?,?,?,?,?)',
      id, id, 'local://fixture', 'main', '/fixture', '[]', '[]');
    raw.run('INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
      'employee-' + id, id, 'fullstack-engineer', 'ready', '[]', at, at);
    raw.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', 'employee-' + id, id, at);
    raw.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,wait_reason,branch,trace_id,budget_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      'task-' + id, 'W-' + id, id, id, 'employee-' + id, id, 'waiting', 'gate', 'branch-' + id, id,
      JSON.stringify({ costUnknown: false, spentModelCostMilli: cost }), at, metricAt);
    raw.run(`INSERT INTO reviews(id,task_id,delivery_version,decision,scope_change,decided_by,decided_at)
      VALUES (?, ?, 1, 'accept', 'none', 'fixture-reviewer', ?)`, 'review-' + id, 'task-' + id, metricAt);
  }
  raw.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at)
    VALUES ('task-legacy', 'W-legacy', '历史任务', '历史任务', 'employee-visible', 'visible', 'done',
      'branch-legacy', 'legacy', ?, ?, ?)`, JSON.stringify({ spentModelCostMilli: 999 }), oldMetricAt, oldMetricAt);
  raw.raw.exec('PRAGMA journal_mode=DELETE');
  raw.raw.close();
  const shadowDir = join(dir, 'snapshot');
  mkdirSync(shadowDir);
  await prepareP1PreviewSnapshot({ sourcePath: source, shadowDir, viewers: [{ projectId: 'visible', issuer, sub: 'allowed' }] });
  const shadow = openP1PreviewSnapshot(shadowDir);
  try {
    shadow.run(`INSERT INTO p1_false_pass_marks(project_id, task_id, delivery_version, acceptance_review_id, active, version)
      VALUES ('visible', 'task-visible', 1, 'review-visible', 1, 1)`);
  } finally { shadow.raw.close(); }
  const staticDir = join(dir, 'static');
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>RD preview fixture</title>');

  const server = openP1PreviewServer({ shadowDir, staticDir, redirectUri, auth(repository) {
    for (const [position, subject] of ['allowed', 'outsider'].entries()) {
      const token = Buffer.alloc(32, position + 1).toString('base64url');
      repository.issueSession({ issuer, sub: subject, displayName: subject }, 'user-' + subject, {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt,
      }, undefined, at);
    }
    return createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
      challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 21) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 22) } },
      oidc: {
        async authorize() { return issuer + '/authorize'; },
        async exchange() { throw new Error('test uses preissued scoped sessions'); },
      },
    });
  } });
  cleanups.push(() => server.release());
  const app = server.app;
  const cookie = AUTH_SESSION_COOKIE + '=' + Buffer.alloc(32, 1).toString('base64url');
  const foreign = AUTH_SESSION_COOKIE + '=' + Buffer.alloc(32, 2).toString('base64url');
  expect((await app.inject('/')).body).toContain('RD preview fixture');
  expect((await app.inject({ url: '/rd-api/api/overview', headers: { authorization: 'Bearer dev-session', 'x-forwarded-user': 'allowed' } })).statusCode).toBe(401);
  const view = await app.inject({ url: '/rd-api/api/overview', headers: { cookie } });
  expect(view.statusCode).toBe(200);
  expect(view.headers['cache-control']).toBe('private, no-store');
  expect(view.json()).toMatchObject({
    projects: [{ id: 'visible' }], employees: [{ id: 'employee-visible' }],
    sessions: { inbox: [{ id: 'task-visible' }] }, preview: { preparedAt: expect.any(String) },
  });
  expect(view.body).not.toContain('hidden');
  const outside = await app.inject({ url: '/rd-api/api/overview', headers: { cookie: foreign } });
  expect(outside.json()).toMatchObject({ projects: [], employees: [], sessions: { inbox: [] } });
  expect((await app.inject({ url: '/rd-api/api/sessions/W-hidden', headers: { cookie } })).statusCode).toBe(404);
  const detail = await app.inject({ url: '/rd-api/api/sessions/W-visible', headers: { cookie } });
  expect(detail.json()).toMatchObject({ task: { id: 'task-visible' }, p1Features: { readOnlyPreview: true } });
  const metrics = await app.inject({ url: '/rd-api/api/metrics?projectId=visible&employeeId=employee-visible', headers: { cookie } });
  expect(metrics.statusCode).toBe(200);
  expect(metrics.headers['cache-control']).toBe('private, no-store');
  expect(MetricsView.parse(metrics.json())).toMatchObject({
    windowDays: 7, sampleSize: { reviewed: 1, accepted: 1 }, acceptedCount: 1,
    firstPassRate: null, noInterventionRate: null, weeklyWallMs: null, weeklyWallLimitMs: null, modelCostMilli: 25,
  });
  const historical = await app.inject({ url: '/rd-api/api/metrics?days=30', headers: { cookie } });
  expect(MetricsView.parse(historical.json())).toMatchObject({ sampleSize: { reviewed: 1, accepted: 1 }, modelCostMilli: null });
  expect((await app.inject({ url: '/rd-api/api/metrics?projectId=hidden', headers: { cookie } })).statusCode).toBe(404);
  expect((await app.inject({ url: '/rd-api/api/metrics?projectId=visible', headers: { cookie: foreign } })).statusCode).toBe(404);
  const empty = await app.inject({ url: '/rd-api/api/metrics', headers: { cookie: foreign } });
  expect(MetricsView.parse(empty.json())).toMatchObject({ sampleSize: { reviewed: 0, accepted: 0 }, modelCostMilli: 0 });
  expect((await app.inject('/rd-api/api/metrics')).statusCode).toBe(401);

  const me = await app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } });
  const mutation = { cookie, origin, 'x-csrf-token': me.json().csrfToken as string, 'idempotency-key': 'fixture' };
  for (const url of ['/rd-api/api/sessions', '/rd-api/api/sessions/W-visible/deliveries/1/decision', '/rd-api/api/employees', '/rd-api/api/projects']) {
    expect((await app.inject({ method: 'POST', url, headers: mutation, payload: {} })).statusCode).toBe(403);
  }
  expect((await app.inject({ method: 'POST', url: '/rd-api/api/auth/logout', headers: mutation })).statusCode).toBe(204);
  expect((await app.inject({ url: '/rd-api/api/overview', headers: { cookie } })).statusCode).toBe(401);
});

it('handles HTTP preview login, callback errors and read-only session requests with its own cookies', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'p1-preview-http-auth-'));
  cleanups.push(() => removeTestDir(dir));
  const sourcePath = join(dir, 'backup.sqlite');
  const source = openDatabase(sourcePath);
  source.raw.exec('PRAGMA journal_mode=DELETE');
  source.raw.close();
  const shadowDir = join(dir, 'snapshot');
  mkdirSync(shadowDir);
  await prepareP1PreviewSnapshot({ sourcePath, shadowDir, viewers: [] });
  const publicOrigin = origin.replace('https:', 'http:');
  const httpRedirect = new URL(redirectUri.pathname, publicOrigin);
  const server = openP1PreviewServer({ shadowDir, redirectUri: httpRedirect, auth: (repository) =>
    createAuthService({ repository, publicOrigin, allowHttpPreview: true, now: () => Date.parse(at),
      challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 21) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 22) } },
      oidc: {
        async authorize({ state }) { return issuer + '/authorize?' + new URLSearchParams({ state }); },
        async exchange({ url }) {
          if (url.origin !== publicOrigin || url.searchParams.get('code') !== 'fixture-code') throw new Error('invalid fixture callback');
          return { issuer, sub: 'allowed', displayName: '只读预览用户', expiresAt: Date.parse(expiresAt) };
        },
      },
    }) });
  cleanups.push(() => server.release());
  const { app } = server;
  const callback = async (code: string) => {
    const login = await app.inject('/rd-api/api/auth/login');
    expect(login.statusCode).toBe(303);
    expect(login.cookies).toEqual([expect.objectContaining({ name: 'rd-preview-login-tx', httpOnly: true })]);
    const state = new URL(login.headers.location!).searchParams.get('state')!;
    return app.inject({ url: httpRedirect.pathname + '?' + new URLSearchParams({ state, code }),
      cookies: { 'rd-preview-login-tx': login.cookies[0]!.value } });
  };
  const failed = await callback('invalid-code');
  expect(failed.statusCode).toBe(401);
  expect(failed.cookies).toEqual([expect.objectContaining({ name: 'rd-preview-login-tx', maxAge: 0 })]);
  const signedIn = await callback('fixture-code');
  expect(signedIn.statusCode).toBe(303);
  const session = signedIn.cookies.find((cookie) => cookie.name === 'rd-preview-session')!;
  expect(session.httpOnly).toBe(true);
  expect(session.secure).not.toBe(true);
  const cookies = { [session.name]: session.value };
  const me = await app.inject({ url: '/rd-api/api/auth/me', cookies });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ displayName: '只读预览用户', features: { readOnlyPreview: true } });
  const write = await app.inject({ method: 'POST', url: '/rd-api/api/projects', cookies,
    headers: { origin: publicOrigin, 'x-csrf-token': me.json().csrfToken }, payload: {} });
  expect(write.statusCode).toBe(403);
});
