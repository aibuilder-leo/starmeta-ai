import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAuthService } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { GithubConnector } from '../src/repositories/github-connector';
import { buildGithubConnectorWorker } from '../src/repositories/github-connector-worker';
import { removeTestDir } from './helpers';

it('authenticates callers and forwards only read requests for the configured repository', async () => {
  const repository = 'acme/project';
  const token = 'fixture-installation-token';
  const headers = { authorization: 'Bearer ' + 'a'.repeat(64) };
  const since = '2026-01-01T00:00:00Z';
  const issue = { number: 1, title: 'Fixture issue', created_at: since, updated_at: since, user: { type: 'User', login: 'contributor' } };
  const readAccess = vi.fn(async () => ({ token, installationId: 123 }));
  const upstream = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    expect(init?.redirect).toBe('error');
    const url = new URL(String(input));
    if (url.origin === 'https://api.github.com') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
      if (url.pathname === '/repos/' + repository) {
        return Response.json({ id: 72, full_name: repository, default_branch: 'main', authorization: token });
      }
      expect(url.pathname).toBe('/repos/' + repository + '/issues');
      expect(url.searchParams.get('since')).toBe(since);
      return Response.json([issue, { ...issue, number: 2, pull_request: { diff_url: 'unused' } }]);
    }
    expect(url.origin + url.pathname).toBe('https://github.com/' + repository + '.git/info/refs');
    expect(url.searchParams.get('service')).toBe('git-upload-pack');
    expect(new Headers(init?.headers).get('authorization')).toBe('Basic ' + Buffer.from('x-access-token:' + token).toString('base64'));
    return new Response('fixture pack advertisement', { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
  });
  const app = buildGithubConnectorWorker({ repo: repository, readAccess }, headers.authorization.slice(7), upstream);
  const issues = '/github/issues?since=' + since + '&page=1&installation=';
  try {
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/github/repository')).statusCode).toBe(401);
    expect((await app.inject({ url: '/github/git/info/refs?service=git-receive-pack', headers })).statusCode).toBe(404);
    expect((await app.inject({ url: '/github/git/git-receive-pack', method: 'POST', headers })).statusCode).toBe(404);
    expect((await app.inject({ url: issues + '999', headers })).statusCode).toBe(409);
    expect(upstream).not.toHaveBeenCalled();

    const metadata = await app.inject({ url: '/github/repository', headers });
    expect(metadata.json()).toEqual({ id: 72, full_name: repository, default_branch: 'main', installation_id: 123 });
    const result = await app.inject({ url: issues + '123', headers });
    expect(result.json()).toEqual([issue, { ...issue, number: 2, pull_request: {} }]);
    const pack = await app.inject({ url: '/github/git/info/refs?service=git-upload-pack', headers });
    expect(pack.body).toBe('fixture pack advertisement');
    expect(pack.headers['content-type']).toBe('application/x-git-upload-pack-advertisement');
    expect(upstream).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
  }
});

it('serves a ready workbench during connector enrollment and cancels enrollment on shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-github-connector-'));
  const owner = { issuer: 'https://identity.example.test', sub: 'connector-owner', projectId: 'prj_demo' };
  const origin = 'https://workbench.example.test';
  const connector = new GithubConnector('acme/project', 'http://127.0.0.1:4011', 'a'.repeat(64));
  let paused: AbortSignal | undefined;
  const metadata = vi.spyOn(connector, 'repositoryInfo').mockImplementation(signal => new Promise((_resolve, reject) => {
    paused = signal;
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const opened = openServer(dir, {
    p1: createWritableP1(dir, {
      existingProjectOwners: [owner], redirectUri: new URL('/rd-api/api/auth/callback', origin),
      auth: repository => createAuthService({
        repository, publicOrigin: origin,
        challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 4) } },
        csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 7) } },
        oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
      }),
    }),
    repositories: { connector, origin, local: false },
    githubConnectorOwner: owner,
  });
  try {
    await opened.ready;
    const health = await opened.app.inject('/readyz');
    expect(health.statusCode).toBe(200);
    expect(metadata).toHaveBeenCalledOnce();
    expect(paused?.aborted).toBe(false);
  } finally {
    await opened.release();
    removeTestDir(dir);
  }
  expect(paused?.aborted).toBe(true);
});

it('keeps public GitHub reads anonymous and isolated from the installed repository', async () => {
  const readAccess = vi.fn(async () => { throw new Error('no shared credentials'); });
  const auth = { authorization: 'Bearer ' + 'a'.repeat(64) };
  const path = '/github/public/owner/example';
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(init?.redirect).toBe('error');
    const url = new URL(String(input));
    if (url.href === 'https://api.github.com/repos/owner/example') return Response.json({
      full_name: 'owner/example', id: 71, private: false, visibility: 'public', default_branch: 'main', size: 10,
    });
    if (url.href === 'https://api.github.com/repos/owner/example/branches/main') return Response.json({ commit: { sha: '1'.repeat(40) } });
    expect(url.origin).toBe('https://github.com');
    expect(url.pathname).toBe('/owner/example.git/' + (init?.method === 'POST' ? 'git-upload-pack' : 'info/refs'));
    return new Response('git data', { headers: { 'content-type': 'application/x-git-upload-pack-' +
      (init?.method === 'POST' ? 'result' : 'advertisement') } });
  });
  const worker = buildGithubConnectorWorker({ repo: 'private/other', readAccess }, 'a'.repeat(64), upstream);
  try {
    expect((await worker.inject(path + '/head')).statusCode).toBe(401);
    expect((await worker.inject({ url: path + '/git/info/refs?service=git-receive-pack', headers: auth })).statusCode).toBe(404);
    expect((await worker.inject({ method: 'POST', url: path + '/git/git-receive-pack', headers: auth })).statusCode).toBe(404);
    expect((await worker.inject({ url: '/github/public/name%2Fx/example/head', headers: auth })).statusCode).toBeGreaterThanOrEqual(400);
    expect(upstream).not.toHaveBeenCalled();
    const header = await worker.inject({ url: path + '/head', headers: auth });
    expect(header.json()).toEqual({ repository: 'owner/example', branch: 'main', providerId: 71, sha: '1'.repeat(40) });
    expect((await worker.inject({ url: path + '/git/info/refs?service=git-upload-pack', headers: auth })).body).toBe('git data');
    expect((await worker.inject({ method: 'POST', url: path + '/git/git-upload-pack',
      headers: { ...auth, 'content-type': 'application/x-git-upload-pack-request' }, payload: Buffer.from('pack') })).body).toBe('git data');
    expect(readAccess).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledTimes(4);
  } finally { await worker.close(); }
});
