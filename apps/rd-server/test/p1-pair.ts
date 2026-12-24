import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE, createAuthService } from '../src/auth';
import type { RepositoryOptions } from '../src/repositories/connections';
import type { KnowledgeSearchClient } from '../src/knowledge/agentkit';
import type { P1HttpOptions } from '../src/p1/http';
import { openServer, type OpenOptions } from '../src/boot';
import type { ProjectIntegrationPort } from '../src/p1/ports';
import { createWritableP1 } from '../src/p1/writable';
import { FakePublisher } from '../src/publisher';

export const issuer = 'https://id.example.test';

export function openPair(integrations?: ProjectIntegrationPort, extra?: { dir?: string; backgroundTasks?: boolean; kstaff?: OpenOptions['kstaff']; intake?: OpenOptions['intake']; repositories?: RepositoryOptions; knowledgeClient?: KnowledgeSearchClient; configure?: (options: P1HttpOptions) => void }) {
  const dir = extra?.dir ?? mkdtempSync(join(tmpdir(), 'rd-pair-'));
  const origin = 'https://rd.example.test';
  const publisher = new FakePublisher();
  const writable = createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    platformAdmins: [{ issuer, sub: 'alice' }],
    auth: (repository) => createAuthService({ repository, publicOrigin: origin,
      challengeKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
      csrfKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
      oidc: {
        async authorize({ state }) { return issuer + '/authorize?' + new URLSearchParams({ state }); },
        async exchange({ url }) {
          const sub = url.searchParams.get('code');
          if (sub !== 'alice' && sub !== 'bob' && sub !== 'mallory') throw new Error('unknown test account');
          return { issuer, sub, displayName: sub, expiresAt: Date.now() + 3600_000 };
        },
      },
    }),
  });
  const server = openServer(dir, { publisher, kstaff: extra?.kstaff, ...(extra?.repositories ? { repositories:extra.repositories } : {}),
    ...(extra?.knowledgeClient ? { knowledgeClient: extra.knowledgeClient } : {}), backgroundTasks: extra?.backgroundTasks ?? true, intake: extra?.intake, p1: {
    ...writable,
    http(db, cp) {
      const options = writable.http(db, cp);
      extra?.configure?.(options);
      return integrations ? { ...options, integrations: { db, access: options.access, port: integrations } } : options;
    },
  } });
  const prefix = '/rd-api/api';
  async function signIn(sub: string) {
    const login = await server.app.inject({ url: prefix + '/auth/login?' + new URLSearchParams({ returnTo: '/#/v3' }) });
    expect(login.statusCode).toBe(303);
    const state = new URL(login.headers.location!).searchParams.get('state')!;
    const transaction = login.cookies.find(c => c.name === AUTH_LOGIN_COOKIE)!;
    const callback = await server.app.inject({ url: prefix + '/auth/callback?' + new URLSearchParams({ code: sub, state }),
      headers: { cookie: AUTH_LOGIN_COOKIE + '=' + transaction.value } });
    expect(callback.statusCode).toBe(303);
    expect(callback.headers.location).toBe('/#/v3');
    const cookie = AUTH_SESSION_COOKIE + '=' + callback.cookies.find(c => c.name === AUTH_SESSION_COOKIE)!.value;
    const me = await server.app.inject({ url: prefix + '/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const { userId, csrfToken } = me.json<{ userId: string; csrfToken: string }>();
    const read = (path: string) => server.app.inject({ url: prefix + path, headers: { cookie } });
    const write = (method: 'PUT' | 'POST' | 'PATCH' | 'DELETE', path: string, payload: object, key: string) =>
      server.app.inject({ method, url: prefix + path, payload,
        headers: { cookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': key } });
    return { userId, read, write };
  }
  return { dir, publisher, server, signIn };
}

export async function openGate({ server, signIn }: ReturnType<typeof openPair>, label: string) {
  await server.ready;
  const alice = await signIn('alice');
  const bob = await signIn('bob');
  const registered = await alice.write('POST', '/projects', { requestId: label + '-repo', name: '测试项目',
    repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: 'alice' } }, label + '-register');
  const projectId = registered.json().project.id as string;
  const project = '/projects/' + projectId;
  expect((await alice.write('POST', '/employees', { name: '开发同事', requestId: label + '-employee', responsibility: '修复',
    skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' }, label + '-hire')).statusCode).toBe(201);
  const roster = (await alice.read(project + '/members')).json();
  expect((await alice.write('PUT', project + '/members/' + bob.userId, { role: 'approver', expectedVersion: roster.version }, label + '-approver')).statusCode).toBe(200);
  const config = { expectedVersion: (await alice.read('/projects')).json().projects[0].version,
    commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] };
  expect((await alice.write('POST', project + '/config', config, label + '-config')).statusCode).toBe(200);
  const consent = { expectedVersion: (await alice.read('/projects')).json().projects[0].version, allowed: true, acknowledgeUpload: true };
  expect((await alice.write('POST', project + '/cloud', consent, label + '-cloud')).statusCode).toBe(200);
  const created = await alice.write('POST', '/sessions', { requestId: label + '-fix', goal: '修复健康检查【依赖】', projectId, workKind: 'code', runnerPref: 'auto' }, label + '-task');
  expect(created.statusCode, created.body).toBe(202);
  const path = '/sessions/' + (created.json().task.id as string);
  await expect.poll(async () => (await alice.read(path)).json().handling?.kind, { timeout: 45_000, interval: 150 }).toBe('gate');
  return { alice, bob, path, project, projectId };
}

