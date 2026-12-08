import { expect, it, vi } from 'vitest';
import { buildGithubConnectorWorker } from '../src/repositories/github-connector-worker';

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
