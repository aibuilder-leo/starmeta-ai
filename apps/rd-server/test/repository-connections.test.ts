import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openServer } from '../src/boot';
import { RepositoryConnections, type RepositoryOptions } from '../src/repositories/connections';
import { setGithubSource } from '../src/repositories/github-source';
import { ensureSeedRepo } from '../src/workspace';
import { removeTestDir } from './helpers';

const release: Array<() => Promise<void>> = [];
const token = 'fixture-only-repository-credential';
const origin = 'http://127.0.0.1:4100';
const header = { authorization: 'Bearer dev-session', origin };
const optionsPath = '/api/repository-connections';
const repoPath = '/repos/acme/widget';

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of release.splice(0).reverse()) await close();
});

function fixture(fetchImpl: typeof fetch, options?: Partial<RepositoryOptions>) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-repository-connections-'));
  const fixture = ensureSeedRepo(join(dir, 'fixture'));
  const checkout = vi.fn<NonNullable<RepositoryOptions['checkout']>>(async input => {
    expect(input.token).toBe(token);
    execFileSync('git', ['clone', '--quiet', '--bare', fixture.path, input.destination]);
    execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
  });
  const config = { origin, local: true, key: Buffer.alloc(32, 11), fetchImpl, checkout, ...options };
  const opened = openServer(join(dir, 'data'), { repositories: config });
  const db = opened.cp.store.database;
  release.push(async () => { await opened.release(); removeTestDir(dir); });
  const post = (url: string, payload: Record<string, unknown>, key = randomUUID()) => opened.app.inject({
    method: 'POST', url, headers: { ...header, 'idempotency-key': key }, payload,
  });
  return { ...opened, db, checkout, config, post };
}

describe('repository onboarding', () => {
  it('validates a GitHub Token, registers an actual managed checkout and keeps the secret out of responses and git config', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
      if (new URL(String(input)).pathname === '/user') return Response.json({ login: 'fixture-account' });
      expect(new URL(String(input)).pathname).toBe(repoPath);
      return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    });
    const { app, cp, db, post, checkout } = fixture(fetch);
    const input = { source: 'github-token', repository: 'https://github.com/acme/widget' };
    const key = randomUUID();
    const linked = await post(optionsPath, { ...input, token }, key);
    expect(linked.statusCode, linked.body).toBe(201);
    const { id } = linked.json().project;
    expect(checkout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ remote: 'https://github.com/acme/widget.git', branch: 'main', username: 'x-access-token' }));
    expect(readFileSync(join(cp.store.mustProject(id).repo_path, 'config'), 'utf8')).not.toContain(token);
    expect(db.get<{ sealed_token: string }>('SELECT sealed_token FROM repository_connections WHERE project_id=?', id)?.sealed_token)
      .toEqual(expect.not.stringContaining(token));
    const status = await app.inject({ url: '/api/projects/' + id + '/repository-connection', headers: header });
    expect(status.json().connection).toMatchObject({
      source: 'github-token', repository: 'acme/widget', url: 'https://github.com/acme/widget', github: { enabled: false },
    });
    expect(status.body).not.toContain(token);
    expect((await post(optionsPath, { ...input, token }, key)).json()).toEqual(linked.json());
    expect(fetch).toHaveBeenCalledTimes(2);
    const foreign = await post(optionsPath, { ...input, repository: 'https://example.test/acme/widget', token });
    expect(foreign.statusCode).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('accepts an Ezone Git token and discovers the branch from the authenticated checkout', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ code: 403 }));
    const { app, db, post, checkout, cp } = fixture(fetch, { ezoneOrigin: 'https://ezone.example.test' });
    const linked = await post(optionsPath, { source: 'ezone-token', repository: 'https://ezone.example.test/team/platform/widget.git', username: 'fixture', token });
    expect(linked.statusCode, linked.body).toBe(201);
    const { id } = linked.json().project;
    const treeUrl = 'https://ezone.example.test/code/platform/widget/-/tree';
    expect(cp.store.mustProject(id).base_branch).toBe('main');
    expect(cp.store.mustProject(id).display_http_url).toBe(treeUrl);
    expect(fetch).not.toHaveBeenCalled();
    expect(checkout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      username: 'fixture', token, remote: 'https://ezone.example.test/team/platform/widget.git',
    }));
    expect(db.get('SELECT sealed_token FROM repository_connections WHERE project_id=?', id)).toEqual({ sealed_token: null });
    db.run('UPDATE projects SET display_http_url=? WHERE id=?', 'https://ezone.example.test/team/platform/widget', id);
    const status = await app.inject({ url: '/api/projects/' + id + '/repository-connection', headers: header });
    expect(status.json().connection.url).toBe(treeUrl);
    expect(cp.listProjects([id]).projects[0]?.displayHttpUrl).toBe(treeUrl);
  });

  it('binds the GitHub authorization to its original request and checks the user installation grant', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/login/oauth/access_token') return Response.json({ access_token: 'fixture-github-user-access' });
      if (path === '/user/installations/27/repositories') return Response.json({ repositories: [{ full_name: 'acme/widget', permissions: { push: true } }] });
      expect(path).toBe(repoPath);
      return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    });
    const { app, post, db } = fixture(fetch, { authorization: {
      slug: 'star-fixture', clientId: 'fixture-app-client', clientSecret: 'fixture-client-secret',
      app: { repo: 'acme/widget', installationId: async () => 27, token: async () => token, intakeToken: async () => token },
    } });
    const started = await post(optionsPath + '/github/start', { source: 'github-app', repository: 'acme/widget' });
    expect(started.statusCode, started.body).toBe(200);
    const target = new URL(started.json().url);
    expect(target.origin + target.pathname).toBe('https://github.com/login/oauth/authorize');
    const path = optionsPath + '/github/callback?state=' + target.searchParams.get('state') + '&code=fixture&installation_id=999';
    const finished = await app.inject({ url: path });
    expect(finished.statusCode, finished.body).toBe(303);
    expect(finished.headers.location).toMatch(/^\/#\/v3\/p\/prj_[^/]+\/run$/);
    expect(db.get('SELECT installation_id, sealed_token FROM repository_connections')).toEqual({ installation_id: 27, sealed_token: null });
    expect((await app.inject({ url: path })).headers.location).toContain('repository-connection=denied');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

it('receives and deduplicates real webhook wire shapes and polled issues and PRs without starting a task', async () => {
  vi.stubEnv('STARMATE_GITHUB_WEBHOOK_SECRET', 'fixture-secret');
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/user') return Response.json({ login: 'fixture-account' });
    if (url.pathname === repoPath) return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    expect(url.pathname).toBe(repoPath + '/issues');
    return Response.json([
      { number: 1, title: '新问题', created_at: '2026-12-08T08:01:00Z', updated_at: '2026-12-08T08:01:00Z', user: { type: 'User', login: 'author' } },
      { number: 2, title: '新评审', created_at: '2026-12-08T08:02:00Z', updated_at: '2026-12-08T08:02:00Z', user: { type: 'User', login: 'author' }, pull_request: {} },
      { number: 3, title: '旧问题', created_at: '2026-12-08T07:59:00Z', updated_at: '2026-12-08T08:03:00Z', user: { type: 'User', login: 'author' } },
    ]);
  });
  const { db, app, post, config, dataDir } = fixture(fetch);
  const connected = await post(optionsPath, { source: 'github-token', repository: 'acme/widget', token });
  const projectId = connected.json().project.id;
  setGithubSource(db, projectId, true, '2026-12-08T08:00:00.000Z');
  const notify = async (id: number, signature?: string) => {
    const payload = JSON.stringify({ action: 'opened', repository: { id, full_name: 'acme/widget' },
      sender: { type: 'User', login: 'author' }, issue: { number: 1, title: '新问题', created_at: '2026-12-08T08:01:00Z' } }, null, 2);
    return app.inject({ method: 'POST', url: '/rd-api/hooks/github', payload, headers: { 'content-type': 'application/json',
      'x-github-event': 'issues', 'x-github-delivery': randomUUID(),
      'x-hub-signature-256': signature ?? 'sha256=' + createHmac('sha256', 'fixture-secret').update(payload).digest('hex') } });
  };
  expect((await notify(71)).json()).toEqual({ received: 0 });
  expect((await notify(72, 'sha256=bad')).statusCode).toBe(401);
  expect((await notify(72)).json()).toEqual({ received: 1 });
  expect((await notify(72)).json()).toEqual({ received: 0 });
  await new RepositoryConnections(db, dataDir, config).pollGithubSources(new AbortController().signal);
  expect(db.all('SELECT number,kind FROM github_source_events ORDER BY number')).toEqual([
    { number: 1, kind: 'issue' }, { number: 2, kind: 'pull_request' },
  ]);
  expect(db.all('SELECT id FROM tasks')).toEqual([]);
});
