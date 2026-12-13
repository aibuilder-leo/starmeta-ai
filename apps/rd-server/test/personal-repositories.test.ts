import { assertIndependentWorkspace, isIndependentWorkspace } from '../src/repositories/independent-workspace';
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

const create = (user: User, body: Record<string, unknown>, key = randomUUID()) => user.write('POST', '/me/projects', body, key);

it('creates an independent project over HTTP with only the caller as owner and no remote credentials or dispatch', async () => {
  const { bob, mallory, db, server, dir, shared, install, checkout, fetchImpl } = await setup({ origin: 'http://rd.example.test' });
  const body = { source: 'new', name: '我的任务清单' };
  const key = randomUUID();
  for (const change of [{ name: '/tmp' }, { firstOwner: 'other' }, { name: 'ghp_private' }, { token: 'example' },
    { commands: [] }, { repoPath: dir }, { remoteProjectRef: 'a/b' }]) {
    expect((await create(bob, { ...body, ...change })).statusCode).toBe(400);
  }
  const saved = await create(bob, body, key);
  expect(saved.statusCode, saved.body).toBe(201);
  const { project } = saved.json();
  expect(project.name).toBe(body.name);
  expect(saved.body).not.toContain(dir);
  expect((await create(bob, body, key)).json()).toEqual({ project });
  expect((await create(bob, { ...body, name: '另一个' }, key)).statusCode).toBe(409);
  expect(db.all('SELECT user_id,role FROM p1_project_members WHERE project_id=?', project.id))
    .toEqual([{ user_id: bob.userId, role: 'owner' }]);
  const source = server.cp.store.mustProject(project.id);
  expect(source.display_http_url).toBe('local://personal');
  expect(JSON.parse(source.commands_json)).toMatchObject([{ required: true, command: 'node --test' }]);
  expect(execFileSync('git', ['-C', source.repo_path, 'remote'], { encoding: 'utf8' })).toBe('');
  expect(execFileSync('git', ['-C', source.repo_path, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' })).toContain('test/project.test.mjs');
  expect((await bob.read('/overview')).json().manageableProjectIds).toContain(project.id);
  expect((await mallory.read('/overview')).body).not.toContain(project.id);
  expect((await bob.read('/users?query=a')).statusCode).toBe(403);
  expect(db.all('SELECT * FROM repository_connections')).toHaveLength(0);
  expect(db.all('SELECT * FROM tasks')).toHaveLength(0);
  for (const spy of [shared, install, checkout, fetchImpl]) expect(spy).not.toHaveBeenCalled();
});

it('independent workspaces distrust a changed local binding or remote even when the display URL stays the same', async () => {
  const { server, bob, dir } = await setup({ origin: 'http://rd.example.test' });
  const saved = await create(bob, { source: 'new', name: '订单管理' });
  expect(saved.statusCode).toBe(201);
  const store = server.cp.store;
  const project = store.mustProject(saved.json().project.id);
  expect(isIndependentWorkspace(store, project.id)).toBe(true);
  expect(isIndependentWorkspace(store, 'prj_demo')).toBe(false);
  assertIndependentWorkspace(store, project, dir);
  expect(() => assertIndependentWorkspace(store, { ...project, repo_path: dir }, dir)).toThrow(/绑定/);
  execFileSync('git', ['-C', project.repo_path, 'remote', 'add', 'another', 'https://github.com/example/repo.git']);
  expect(() => assertIndependentWorkspace(store, project, dir)).toThrow(/绑定/);
});

it('pins anonymous GitHub snapshots to the same public repository, branch and commit and cleans up revoked attempts', async () => {
  const clone = vi.fn<NonNullable<RepositoryOptions['anonymousCheckout']>>();
  const { bob, mallory, server, dir, db, shared, install, checkout, fetchImpl } = await setup({
    origin: 'http://rd.example.test', anonymousCheckout: clone,
  });
  const fixture = ensureSeedRepo(join(dir, 'fixture'));
  const item = { source: 'public-github', url };
  for (const input of [url + '?token=hidden', 'https://u@github.com/a/b', ezoneOrigin + '/a/b/c', 'https://example.test/a/b']) {
    expect((await create(bob, { ...item, url: input })).statusCode).toBe(400);
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  let visibility = 'private', head = fixture.sha, repoId = 123, changed = false;
  fetchImpl.mockImplementation(async (target, init) => {
    expect(init?.redirect).toBe('error');
    expect(init?.credentials).toBe('omit');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    if (target === 'https://api.github.com/repos/acme/widget') return Response.json({
      id: repoId, private: visibility !== 'public', visibility, full_name: 'acme/widget', size: 10, default_branch: 'main',
    });
    expect(target).toBe('https://api.github.com/repos/acme/widget/branches/main');
    return Response.json({ commit: { sha: head } });
  });
  clone.mockImplementation(async (_home, destination) => {
    execFileSync('git', ['clone', '--quiet', '--bare', fixture.path, destination]);
    if (changed) repoId++;
  });
  await put(bob, url); await put(mallory, url);
  expect((await create(bob, item)).statusCode).toBe(403);
  expect(clone).not.toHaveBeenCalled();
  visibility = 'public'; head = '0'.repeat(40);
  expect((await create(bob, item)).statusCode).toBe(409);
  head = fixture.sha; changed = true;
  expect((await create(bob, item)).statusCode).toBe(409);
  expect(readdirSync(join(dir, 'personal-projects'))).toEqual([]);
  expect(await listing(bob)).toHaveLength(1);
  changed = false;
  const result = await create(bob, item);
  expect(result.statusCode, result.body).toBe(201);
  const project = server.cp.store.mustProject(result.json().project.id);
  expect(project.gitlab_id).toBeNull();
  assertIndependentWorkspace(server.cp.store, project, dir);
  expect(project.display_http_url).toBe(url);
  expect(execFileSync('git', ['-C', project.repo_path, 'remote'], { encoding: 'utf8' })).toBe('');
  expect(await listing(bob)).toHaveLength(0);
  expect(await listing(mallory)).toHaveLength(1);
  expect(db.all('SELECT * FROM repository_connections')).toHaveLength(0);
  for (const spy of [shared, install, checkout]) expect(spy).not.toHaveBeenCalled();
});

it('does not allow personal creation when the enterprise option is disabled or the platform is stopped', async () => {
  const off = await setup({ personalEnrollment: false });
  const input = { source: 'new', name: '演示' };
  expect((await create(off.bob, input)).statusCode).toBe(404);
  const enabled = await setup();
  enabled.server.cp.store.setSetting('kill_switch', true);
  expect((await create(enabled.bob, input)).statusCode).toBe(403);
  expect(enabled.db.all('SELECT * FROM p1_project_members')).toEqual([]);
});
