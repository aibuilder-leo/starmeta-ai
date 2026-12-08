import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { publisherFromEnv } from '../src/boot';
import { codeHostFromEnv } from '../src/codehost';
import { githubAppFromEnv } from '../src/github-app';
import { GithubPublisher } from '../src/publisher';
import { removeTestDir } from './helpers';

const repo = 'acme/project';
const token = 'fixture-installation-token';
const installationPath = `/repos/${repo}/installation`;
const mintPath = '/app/installations/123/access_tokens';
const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) removeTestDir(dir); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-github-app-'));
  dirs.push(dir);
  const keyPath = join(dir, 'app.pem');
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(keyPath, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const env = {
    STARMATE_PUBLISHER: 'github',
    GITHUB_APP_ID: '456',
    GITHUB_APP_PRIVATE_KEY_FILE: keyPath,
    GITHUB_REPO: repo,
    GITHUB_HTTP_REMOTE: `https://github.com/${repo}.git`,
  };
  return { env, key };
}

const issuedToken = (authorizedRepo: string) => Response.json({
  token, expires_at: new Date(Date.now() + 60 * 60_000).toISOString(), repositories: [{ full_name: authorizedRepo }],
});

it('finds the repository installation, verifies the JWT and narrows token issuance to that repository', async () => {
  const { env, key } = fixture();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const [header, claims, signature] = new Headers(init?.headers).get('authorization')!.slice(7).split('.');
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({ iss: env.GITHUB_APP_ID });
    expect(init?.redirect).toBe('error');
    if (path === installationPath) return Response.json({ id: 123, suspended_at: null });
    expect(path).toBe(mintPath);
    expect(JSON.parse(String(init?.body))).toEqual({ repositories: ['project'], permissions: { contents: 'write', pull_requests: 'write' } });
    return issuedToken(repo);
  });
  const app = githubAppFromEnv(env, fetch)!;
  expect(await Promise.all([app.token(), app.token()])).toEqual([token, token]);
  expect(await app.token()).toBe(token);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects a mismatched grant, wrong remote and mixed static/App configuration', async () => {
  const { env } = fixture();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => new URL(String(input)).pathname === installationPath
    ? Response.json({ id: 123 }) : issuedToken('acme/other'));
  await expect(githubAppFromEnv(env, fetch)!.token()).rejects.toThrow('未签发可用的单仓令牌');
  expect(() => publisherFromEnv({ ...env, GITHUB_HTTP_REMOTE: 'https://github.com/acme/other.git' })).toThrow('发布地址与授权仓库不一致');
  expect(() => publisherFromEnv({ ...env, GITHUB_TOKEN: 'fixture-static' })).toThrow('清空 GITHUB_TOKEN');
  const wired = publisherFromEnv(env);
  expect(wired.publisher.mode).toBe('github');
  expect(wired.view.github).toEqual({ baseUrl: 'https://api.github.com', repo, tokenPresent: true, httpRemoteConfigured: true });
});

it('mints a separate read-only token for connector receipts and repository checkout', async () => {
  const { env } = fixture();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    if (new URL(String(input)).pathname === installationPath) return Response.json({ id: 123 });
    expect(JSON.parse(String(init?.body))).toEqual({
      repositories: ['project'], permissions: { contents: 'read', issues: 'read', pull_requests: 'read' },
    });
    return issuedToken(repo);
  });
  const app = githubAppFromEnv(env, fetch)!;
  const grant = { installationId: 123, token };
  expect(await Promise.all([app.readAccess(), app.readAccess()])).toEqual([grant, grant]);
  expect(await app.readAccess()).toEqual(grant);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('uses an App grant for repository reads and refuses a foreign repository before fetching', async () => {
  const { env } = fixture();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === installationPath) return Response.json({ id: 123 });
    if (path === mintPath) return issuedToken(repo);
    expect(path).toBe(`/repos/${repo}/pulls/1`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
    return Response.json({ number: 1, title: 'PR fixture', head: { sha: 'a'.repeat(40), ref: 'feature' }, base: { ref: 'main' } });
  });
  const codeHost = codeHostFromEnv(env, fetch)!;
  await expect(codeHost.mergeRequest('acme/other', 1)).rejects.toThrow('授权仓库不匹配');
  expect(fetch).not.toHaveBeenCalled();
  await expect(codeHost.mergeRequest(repo, 1)).resolves.toMatchObject({ iid: 1, title: 'PR fixture' });
});

it('uses the App token for a PR only after checking the pushed task branch SHA', async () => {
  const { env } = fixture();
  const sha = 'c'.repeat(40);
  const branch = 'starmate/T-1010';
  const description = '已验证的交付';
  let pushed = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === installationPath) return Response.json({ id: 123 });
    if (path === mintPath) return issuedToken(repo);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
    if (path === `/repos/${repo}/git/ref/heads/${branch}`) {
      return pushed ? Response.json({ object: { sha } }) : new Response(null, { status: 404 });
    }
    expect(path).toBe(`/repos/${repo}/pulls`);
    if (init?.method === 'GET') return Response.json([]);
    expect(init?.method).toBe('POST');
    expect(pushed).toBe(true);
    expect(JSON.parse(String(init?.body))).toMatchObject({ head: branch, base: 'main', body: description });
    return Response.json({ number: 8, html_url: `https://github.com/${repo}/pull/8`, state: 'open', head: { sha } });
  });
  const app = githubAppFromEnv(env, fetch)!;
  const publisher = new GithubPublisher({
    repo, httpRemote: env.GITHUB_HTTP_REMOTE, token: app.token, fetchImpl: fetch,
    pushImpl: async (request) => { expect(request).toMatchObject({ sha, branch }); pushed = true; },
  });
  await expect(publisher.publish({
    taskId: 'tsk_fixture', publicNumber: 'T-1010', sha, branch, description, targetBranch: 'main',
    title: '真实交付夹具', delivery: 'merge_request', cwd: '/fixture', repoPath: '/fixture',
  })).resolves.toMatchObject({ simulated: false, pushed: true, iid: 8, sha });
});
