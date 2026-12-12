import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureSeedRepo } from '../src/workspace';
import { repositoryOptionsFromEnv, type RepositoryOptions } from '../src/repositories/connections';
import { removeTestDir } from './helpers';
import { openPair } from './p1-pair';

const path = '/me/repositories', url = 'https://github.com/acme/widget', ezoneOrigin = 'https://code.example.test';
const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const release of close.splice(0)) await release(); });
const origin = 'https://rd.example.test';
type User = Awaited<ReturnType<ReturnType<typeof openPair>['signIn']>>;
const put = (user: User, link: string, key = randomUUID()) => user.write('POST', path, { url: link }, key);
const listing = async (user: User) => (await user.read(path)).json().pending;
const start = async (user: User, id: string) => user.write('POST', path + '/' + id + '/github/start', {}, randomUUID());
const callback = (state: string) => '/repository-connections/github/callback?code=one-use&state=' + state;

async function setup(options: Partial<RepositoryOptions> = {}) {
  const shared = vi.fn<() => Promise<string>>(async () => { throw Error('shared credential'); });
  const install = vi.fn(async () => 1234);
  const checkout = vi.fn<NonNullable<RepositoryOptions['checkout']>>(), fetchImpl = vi.fn<typeof fetch>();
  const { server, dir, signIn } = openPair(undefined, {
    repositories: { origin, local: false, personalEnrollment: true, ezoneOrigin, checkout, fetchImpl,
      authorization: { app: { repo: 'acme/widget', installationId: install, token: shared, intakeToken: shared },
        clientId: 'fixture', clientSecret: 'fixture', slug: 'fixture' }, ...options },
    configure: () => undefined,
  });
  close.push(async () => { await server.release(); removeTestDir(dir); });
  await server.ready;
  const db = server.cp.store.database;
  const bob = await signIn('bob'), alice = await signIn('alice'), mallory = await signIn('mallory');
  const verifyMail = () => db.run('INSERT OR REPLACE INTO auth_directory_emails (user_id,email) VALUES (?,?)', bob.userId, 'bob@example.test');
  return { server, db, dir, shared, install, checkout, fetchImpl, signIn, bob, alice, mallory, verifyMail };
}

it('requires an explicit writable enterprise opt-in and never turns on local registration', async () => {
  const { bob, server, dir } = await setup({ personalEnrollment: false });
  expect((await bob.read('/overview')).json().projectRegistration).not.toHaveProperty('selfService');
  expect((await bob.read(path)).statusCode).toBe(404);
  expect((await put(bob, url)).statusCode).toBe(404);
  expect(repositoryOptionsFromEnv({}, dir, origin, false).personalEnrollment).toBeUndefined();
  expect(repositoryOptionsFromEnv({ STARMATE_P1_SELF_ENROLLMENT: '1' }, dir, origin, false).personalEnrollment).toBe(true);
  expect(repositoryOptionsFromEnv({ STARMATE_P1_SELF_ENROLLMENT: '1' }, dir, 'http://localhost', true).personalEnrollment).toBeUndefined();
  expect(server.cp.store.database.all('SELECT * FROM repository_connections')).toHaveLength(0);
});

it('saves private pending records on HTTP without checkout, project grants, platform rights, or directory access', async () => {
  const { bob, alice, mallory, signIn, db, checkout, fetchImpl, shared, install } = await setup({ origin: 'http://rd.example.test' });
  const before = db.all('SELECT * FROM projects');
  expect((await bob.read('/overview')).json().projectRegistration).toMatchObject({ allowed: false, selfService: { secureOrigin: false, ezoneOrigin } });
  expect((await alice.read('/overview')).json().projectRegistration).toMatchObject({ allowed: true, selfService: { secureOrigin: false } });
  const operation = randomUUID();
  const saved = await put(bob, url + '.git', operation);
  expect(saved.statusCode, saved.body).toBe(201);
  const draft = saved.json().draft;
  expect(draft).toMatchObject({ provider: 'github', url, authorization: 'https_required' });
  expect((await put(bob, url.toLowerCase())).json().draft.id).toBe(draft.id);
  expect((await put(bob, url + '2', operation)).statusCode).toBe(409);
  expect((await put(bob, ezoneOrigin + '/a/b/c.git')).json().draft.provider).toBe('ezone');
  expect((await bob.read(path)).headers['cache-control']).toContain('no-store');
  expect(await listing(await signIn('bob'))).toHaveLength(2);
  for (const other of [alice, mallory]) {
    expect(await listing(other)).toEqual([]);
    expect((await start(other, draft.id)).statusCode).toBe(404);
    expect((await other.write('DELETE', path + '/' + draft.id, {}, randomUUID())).statusCode).toBe(204);
  }
  expect(await listing(bob)).toHaveLength(2);
  expect((await start(bob, draft.id)).statusCode).toBe(403);
  expect((await bob.read('/users?query=a')).statusCode).toBe(403);
  expect((await bob.write('POST', '/settings/kill-switch', { enabled: true }, randomUUID())).statusCode).toBe(403);
  expect((await bob.write('POST', '/projects', { name: 'other', repoPath: '/tmp' }, randomUUID())).statusCode).toBe(403);
  expect((await bob.write('POST', '/repository-connections', {}, randomUUID())).statusCode).toBe(403);
  expect((await bob.read('/overview')).json().dispatchableProjectIds).toEqual([]);
  expect(db.all('SELECT * FROM projects')).toEqual(before);
  expect(db.all('SELECT * FROM p1_project_members')).toHaveLength(0);
  expect(db.all('SELECT * FROM repository_connections')).toHaveLength(0);
  expect(db.all('SELECT * FROM tasks')).toHaveLength(0);
  for (const spy of [checkout, fetchImpl, shared, install]) expect(spy).not.toHaveBeenCalled();
  expect((await bob.write('DELETE', path + '/' + draft.id, {}, randomUUID())).statusCode).toBe(204);
  expect(await listing(bob)).toHaveLength(1);
});

it('rejects credentials, forged owners, server paths and unsupported origins without echoing them', async () => {
  const { bob, db, server, checkout, fetchImpl } = await setup({ origin: 'http://rd.example.test' });
  const secret = 'do-not-echo';
  for (const body of [{ url, token: secret }, { url, repoPath: secret }, { url, firstOwner: { userId: secret } }, { url, access: secret },
    { url: 'https://u:' + secret + '@github.com/a/b' }, { url: url + '?access_token=' + secret }, { url: 'https://' + secret + '/a/b' }]) {
    const result = await bob.write('POST', path, body, randomUUID());
    expect(result.statusCode).toBe(400);
    expect(result.body).not.toContain(secret);
  }
  expect((await server.app.inject({ url: '/rd-api/api' + path })).statusCode).toBe(401);
  expect(await listing(bob)).toEqual([]);
  expect(JSON.stringify(db.all('SELECT * FROM settings'))).not.toContain(secret);
  expect(checkout).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

async function secure() {
  const data = await setup();
  const { bob, fetchImpl, checkout, dir } = data;
  const fixture = ensureSeedRepo(join(dir, 'seed'));
  const draft = (await put(bob, url)).json().draft;
  expect(draft.authorization).toBe('verified_email_required');
  expect((await start(bob, draft.id)).statusCode).toBe(403);
  data.verifyMail();
  expect((await listing(bob))[0].authorization).toBe('github');
  const token = randomUUID();
  const proof = { email: 'bob@example.test', verified: true, pull: true, sha: fixture.sha, name: 'acme/widget' };
  fetchImpl.mockImplementation(async (input, init) => {
    const target = new URL(String(input));
    expect(init?.redirect).toBe('error');
    if (target.origin === 'https://github.com' && target.pathname === '/login/oauth/access_token') {
      expect((init?.body as URLSearchParams).get('code_verifier')).toHaveLength(43);
      return Response.json({ access_token: token });
    }
    expect(target.origin).toBe('https://api.github.com');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
    if (target.pathname === '/user') return Response.json({ login: 'bob' });
    if (target.pathname === '/user/emails') return Response.json([{ email: proof.email, verified: proof.verified }]);
    if (target.pathname === '/repos/acme/widget') return Response.json({ id: 92, full_name: proof.name, default_branch: 'main', permissions: { pull: proof.pull } });
    if (target.pathname === '/repos/acme/widget/branches/main') return Response.json({ commit: { sha: proof.sha } });
    throw Error('unexpected provider request');
  });
  const clone = (input: Parameters<NonNullable<RepositoryOptions['checkout']>>[0]) => {
    expect(input.token).toBe(token);
    expect(input.remote).toBe(url + '.git');
    execFileSync('git', ['clone', '--quiet', '--bare', fixture.path, input.destination]);
    execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
  };
  checkout.mockImplementation(async input => clone(input));
  const begin = async () => {
    const response = await start(bob, draft.id);
    expect(response.statusCode, response.body).toBe(200);
    const auth = new URL(response.json().url);
    expect(auth.origin).toBe('https://github.com');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    return callback(auth.searchParams.get('state')!);
  };
  return { ...data, begin, proof, clone, draft, token };
}

it('binds user OAuth to this session and private draft, checks email, read permission and branch, then registers exactly one owner', async () => {
  const { bob, alice, mallory, begin, signIn, verifyMail, db, checkout, server, shared, install, fetchImpl, token } = await secure();
  const address = await begin();
  await mallory.read(address);
  const secondSession = await signIn('bob');
  verifyMail();
  await secondSession.read(address);
  expect(fetchImpl).not.toHaveBeenCalled();
  const result = await bob.read(address);
  expect(result.statusCode, result.body).toBe(303);
  expect(result.headers.location).toMatch(/^\/#\/v3\/p\/prj_.+\/run$/);
  const projectId = result.headers.location!.split('/')[4]!;
  expect(db.all('SELECT user_id,role FROM p1_project_members WHERE project_id=?', projectId)).toEqual([{ user_id: bob.userId, role: 'owner' }]);
  expect((await bob.read('/overview')).json().projects.map((p: { id: string }) => p.id)).toContain(projectId);
  for (const other of [alice, mallory]) expect((await other.read('/projects/' + projectId + '/members')).statusCode).toBe(404);
  expect((await bob.read('/projects/' + projectId + '/repository-connection')).json().connection).toMatchObject({ checkoutOnly: true, github: null });
  expect((await bob.write('PUT', '/projects/' + projectId + '/repository-connection/github-source', { enabled: true }, randomUUID())).statusCode).toBe(404);
  expect(db.get('SELECT sealed_token FROM repository_connections WHERE project_id=?', projectId)).toEqual({ sealed_token: null });
  expect(readFileSync(join(server.cp.store.mustProject(projectId).repo_path, 'config'), 'utf8')).not.toContain(token);
  expect(await listing(bob)).toEqual([]);
  await bob.read(address);
  expect(checkout).toHaveBeenCalledTimes(1);
  expect(shared).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

it('rejects mismatched, unverified or unreadable repositories before clone and discards a changed baseline', async () => {
  const { bob, begin, proof, db, dir, checkout, shared } = await secure();
  const original = { ...proof };
  for (const failure of [{ email: 'other@example.test' }, { verified: false }, { pull: false }, { name: 'acme/other' }, { sha: '' }]) {
    Object.assign(proof, original, failure);
    expect((await bob.read(await begin())).headers.location).toContain('repository-connection=');
    expect(checkout).not.toHaveBeenCalled();
  }
  Object.assign(proof, original, { sha: 'a'.repeat(40) });
  await bob.read(await begin());
  expect(checkout).toHaveBeenCalledTimes(1);
  expect(db.all('SELECT * FROM p1_project_members')).toHaveLength(0);
  expect(await listing(bob)).toHaveLength(1);
  expect(shared).not.toHaveBeenCalled();
  expect(readdirSync(join(dir, 'repositories'))).toEqual([]);
});

it('rechecks the draft after checkout, keeps cancelled requests cancelled and never activates Ezone through a shared identity', async () => {
  const { bob, checkout, clone, draft, db, begin, dir } = await secure();
  const other = (await put(bob, ezoneOrigin + '/a/b/c')).json().draft;
  expect(other.authorization).toBe('unavailable');
  expect((await start(bob, other.id)).statusCode).toBe(403);
  checkout.mockImplementation(async input => {
    clone(input);
    await bob.write('DELETE', path + '/' + draft.id, {}, randomUUID());
  });
  await bob.read(await begin());
  expect(checkout).toHaveBeenCalledTimes(1);
  expect(db.all('SELECT * FROM p1_project_members')).toHaveLength(0);
  expect(await listing(bob)).toEqual([other]);
  expect(existsSync(checkout.mock.calls[0]![0].destination)).toBe(false);
  expect(readdirSync(join(dir, 'repositories'))).toEqual([]);
});

it('requires the original session through checkout, including a logout while the provider is busy', async () => {
  const { bob, checkout, clone, db, begin, dir, signIn } = await secure();
  checkout.mockImplementation(async input => {
    clone(input);
    expect((await bob.write('POST', '/auth/logout', {}, randomUUID())).statusCode).toBe(204);
  });
  const response = await bob.read(await begin());
  expect(response.headers.location).toContain('repository-connection=');
  expect(checkout).toHaveBeenCalledTimes(1);
  expect((await bob.read(path)).statusCode).toBe(401);
  expect(db.all('SELECT * FROM repository_connections')).toEqual([]);
  expect(db.all('SELECT * FROM p1_project_members')).toEqual([]);
  expect(readdirSync(join(dir, 'repositories'))).toEqual([]);
  expect(await listing(await signIn('bob'))).toHaveLength(1);
});

it('revalidates current access on an OAuth return and does not send a code for a changed identity or a stopped platform', async () => {
  const { bob, verifyMail, db, begin, checkout, fetchImpl } = await secure();
  const url = await begin();
  db.run('DELETE FROM auth_directory_emails WHERE user_id=?', bob.userId);
  expect((await bob.read(url)).headers.location).toContain('repository-connection=');
  verifyMail();
  const stopped = await begin();
  db.run("INSERT OR REPLACE INTO settings(key,value_json) VALUES ('kill_switch','true')");
  expect((await bob.read(stopped)).headers.location).toContain('repository-connection=');
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(checkout).not.toHaveBeenCalled();
});
