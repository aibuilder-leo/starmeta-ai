import nacl from 'tweetnacl';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { requestHash, type MyConnector } from '@starmeta-ai/contracts/rd';
import { ensureSeedRepo } from '../src/workspace';
import { openPair, issuer } from './p1-pair';
import { removeTestDir } from './helpers';

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of clean.splice(0)) await fn();
});
const mine = '/me/connectors';
const scope = { spaceId: 1, project: '2', requirement: '3', assignee: 'bob', processorId: 4 };
const token = randomBytes(24).toString('hex');
const ezone = { provider: 'ezone', company: 'team', username: 'bob', token };
const github = { provider: 'github', token };
const galaxy = { provider: 'galaxy', scope, token: 'glx_' + token };
const origin = 'https://code.example.test';
const remote = origin + '/team/acme/test.git';
async function setup(secure = true, sealedBinding = false) {
  const dir = mkdtempSync(join(tmpdir(), 'connections-'));
  const seed = ensureSeedRepo(join(dir, 'fixture'));
  const { server, signIn } = openPair(undefined, {
    dir,
    backgroundTasks: false,
    repositories: {
      key: randomBytes(32),
      personalEnrollment: true,
      local: false,
      credentialInbox: dir,
      sealedBinding,
      origin: (secure ? 'https' : 'http') + '://rd.example.test',
      ezoneOrigin: origin,
      galaxyOrigin: 'https://issues.example.test',
      fetchImpl: async (input, init) => {
        expect(init?.redirect).toBe('error');
        const url = new URL(String(input));
        if (url.pathname === '/user') return Response.json({ login: 'bob' });
        if (url.hostname === 'api.github.com')
          return Response.json({
            id: 35,
            full_name: 'acme/test',
            default_branch: 'main',
            permissions: { pull: true, push: true },
          });
        const headers = new Headers(init?.headers);
        if (url.pathname === '/v1/base/bpm/user' && headers.get('access_token') === token)
          return Response.json({ code: 0, data: { username: 'discovered-user', companyName: 'team' } });
        if (url.pathname === '/galaxy-api/project/getProjectList')
          return Response.json(
            headers.get('Authorization') === 'Bearer ' + galaxy.token
              ? { code: 200, data: { list: [] } }
              : { code: 401 }
          );
        if (url.hostname === 'issues.example.test')
          return Response.json({
            code: 200,
            data: { count: 0, page_size: 10, page_total: 0, next: null, results: [] },
          });
        return Response.json({
          code: 0,
          data: url.pathname.endsWith('/repos') ? [] : { id: 34, cloneUrl: { http: remote } },
        });
      },
      checkout: async (input) => {
        execFileSync('git', ['clone', '--bare', '--quiet', seed.path, input.destination]);
        execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
      },
    },
  });
  clean.push(async () => {
    await server.release();
    removeTestDir(dir);
  });
  await server.ready;
  const bob = await signIn('bob'),
    alice = await signIn('alice');
  const post = (path: string, body: object) => bob.write('POST', path, body, randomUUID());
  const version = async (provider: string) =>
    (await bob.read(mine)).json().connectors.find((v: MyConnector) => v.provider === provider).bound.version;
  const bind = async (secret: typeof github) => {
    const res = await post(mine, { action: 'bind', secret, version: null });
    expect(res.statusCode, res.body).toBe(200);
    return (await version(secret.provider)) as string;
  };
  return { bob, alice, post, bind, dir, db: server.cp.store.database, version };
}
it.each([github, ezone])(
  'keeps $provider private and separates project visibility, delegated reads, writes and revocation',
  async (secret) => {
    const { bob, alice, bind, post, db } = await setup();
    const provider = secret.provider;
    const version = await bind(secret);
    expect((await bob.read(mine)).body).not.toContain(token);
    expect((await alice.read(mine)).body).not.toContain(version);
    expect(JSON.stringify(db.all('SELECT * FROM personal_connectors'))).not.toContain(token);
    const created = await post(mine, {
      action: 'create',
      provider,
      version,
      repository: provider === 'github' ? 'acme/test' : remote,
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().project.id,
      path = '/projects/' + id + '/delegations',
      members = '/projects/' + id + '/members';
    expect(db.get('SELECT sealed_token FROM repository_connections WHERE project_id=?', id)).toEqual({
      sealed_token: null,
    });
    expect((await alice.read(path)).statusCode).toBe(404);
    const grant = { action: 'repository', version: null, credential: version, days: 1, publish: false };
    const given = await post(path, grant);
    expect(given.statusCode, given.body).toBe(200);
    const add = await bob.write(
      'PUT',
      members + '/' + alice.userId,
      { role: 'viewer', expectedVersion: 1 },
      randomUUID()
    );
    expect(add.statusCode, add.body).toBe(200);
    expect((await alice.read(path)).json().grants[0].publish).toBe(false);
    expect((await alice.read(path)).body).not.toContain(version);
    expect((await alice.write('POST', path, grant, randomUUID())).statusCode).toBe(403);
    expect((await alice.write('POST', path, { action: 'verify' }, randomUUID())).statusCode).toBe(403);
    expect((await post(path, { action: 'verify' })).statusCode).toBe(200);
    const credential = await bind(galaxy);
    const delegated = await post(path, { action: 'galaxy', version: null, scope, credential, days: 1, review: false });
    expect(delegated.statusCode, delegated.body).toBe(200);
    expect((await bob.read('/projects/' + id + '/intake')).statusCode).toBe(200);
    expect((await alice.read('/projects/' + id + '/intake')).statusCode).toBe(403);
    expect((await post(path, grant)).statusCode).toBe(409);
    expect((await post(mine, { action: 'bind', secret, version })).statusCode).toBe(200);
    expect((await bob.read(path)).json().grants).toEqual([]);
    expect((await bob.read('/projects/' + id + '/intake')).statusCode).toBe(404);
    expect((await post(mine, { action: 'remove', provider, version })).statusCode).toBe(409);
    expect(JSON.stringify(db.all('SELECT * FROM audit_log'))).not.toContain(token);
  }
);
it('rejects a direct HTTP credential and consumes only a private import for this OIDC subject', async () => {
  const { post, bob, alice, dir } = await setup(false);
  expect((await post(mine, { action: 'bind', secret: github, version: null })).statusCode).toBe(403);
  const file = join(dir, requestHash([issuer, bob.userId, 'github']) + '.json');
  writeFileSync(
    file,
    JSON.stringify({ issuer, sub: 'bob', expiresAt: new Date(Date.now() + 60000).toISOString(), secret: github }),
    { mode: 0o600 }
  );
  const input = { action: 'import', provider: 'github', version: null };
  expect((await alice.write('POST', mine, input, randomUUID())).statusCode).toBe(403);
  expect((await post(mine, input)).statusCode).toBe(200);
  expect((await post(mine, input)).statusCode).toBe(403);
});

it('expires repository access, pins rotation and removes delegated rights on transfer without silently restoring them', async () => {
  const { db, post, bob, alice, bind } = await setup();
  const credential = await bind(github);
  const created = await post(mine, {
    action: 'create',
    provider: 'github',
    repository: 'acme/test',
    version: credential,
  });
  const id = created.json().project.id;
  const path = '/projects/' + id + '/delegations',
    members = '/projects/' + id + '/members/';
  const command = { action: 'repository', credential, days: 2, publish: true, version: null };
  expect((await post(path, command)).statusCode).toBe(200);
  const grant = (await bob.read(path)).json().grants[0];
  expect(grant.publish).toBe(true);
  db.run("UPDATE project_connector_grants SET expires_at='2020-01-01T00:00:00.000Z' WHERE project_id=?", id);
  expect((await bob.read(path)).json().grants).toEqual([]);
  expect((await post(path, command)).statusCode).toBe(200);
  expect((await post(path, { action: 'revoke', provider: 'github', version: grant.version })).statusCode).toBe(409);
  expect(
    (await bob.write('PUT', members + alice.userId, { role: 'owner', expectedVersion: 1 }, randomUUID())).statusCode
  ).toBe(200);
  expect(
    (await alice.write('PUT', members + bob.userId, { role: 'member', expectedVersion: 2 }, randomUUID())).statusCode
  ).toBe(200);
  expect((await alice.read(path)).json().grants).toEqual([]);
  expect(
    (await alice.write('PUT', members + bob.userId, { role: 'owner', expectedVersion: 3 }, randomUUID())).statusCode
  ).toBe(200);
  expect((await bob.read(path)).json().grants).toEqual([]);
  expect((await post(path, command)).statusCode).toBe(200);
  const current = (await bob.read(path)).json().grants[0];
  expect((await post(path, { action: 'revoke', provider: 'github', version: current.version })).statusCode).toBe(200);
  expect((await bob.read(path)).json().grants).toEqual([]);
  expect((await post(mine, { action: 'remove', provider: 'github', version: credential })).statusCode).toBe(200);
  expect((await bob.read(mine)).json().connectors[0].bound).toBeNull();
});

it('binds through single-use encryption on HTTP without exposing or replaying a credential', async () => {
  const { post, bob, alice, db } = await setup(false, true);
  expect((await bob.read(mine)).json().sealedBinding).toBe(true);
  expect((await post(mine, { action: 'bind', secret: github, version: null })).statusCode).toBe(403);
  const prepare = async () => {
    const info = (await post(mine, { action: 'prepare' })).json();
    const pair = nacl.box.keyPair();
    const nonce = nacl.randomBytes(24);
    const bytes = Buffer.from(JSON.stringify({ action: 'bind', secret: github, version: null }));
    const box = nacl.box(bytes, nonce, Buffer.from(info.publicKey, 'base64'), pair.secretKey);
    return {
      action: 'sealed',
      challenge: info.challenge,
      nonce: Buffer.from(nonce).toString('base64'),
      publicKey: Buffer.from(pair.publicKey).toString('base64'),
      box: Buffer.from(box).toString('base64'),
    };
  };
  const cmd = await prepare();
  expect((await alice.write('POST', mine, cmd, randomUUID())).statusCode).toBe(403);
  const changed = await prepare();
  expect((await post(mine, { ...changed, box: cmd.box })).statusCode).not.toBe(200);
  expect((await post(mine, changed)).statusCode).toBe(403);
  const result = await post(mine, cmd);
  expect(result.statusCode, result.body).toBe(200);
  expect((await post(mine, cmd)).statusCode).toBe(403);
  expect(JSON.stringify([result.body, (await bob.read(mine)).body, db.all('SELECT * FROM audit_log')])).not.toContain(
    token
  );
});

it('checks out once in the background and only returns the result to the original session', async () => {
  const { bob, alice, bind, db } = await setup();
  const version = await bind(github);
  const cmd = { action: 'create', provider: 'github', version, repository: 'acme/test', background: true };
  const key = randomUUID();
  const started = await bob.write('POST', mine, cmd, key);
  expect(started.json()).toMatchObject({ checkout: { key } });
  const path = mine + '?checkout=' + key;
  expect((await alice.read(path)).statusCode).toBe(404);
  const result = await bob.read(path);
  await expect.poll(async () => (await bob.read(path)).json().project?.id).toBeTruthy();
  expect((await bob.write('POST', mine, cmd, key)).json().project.id).toBe((await bob.read(path)).json().project.id);
  expect(result.body).not.toContain(token);
  expect(db.all('SELECT * FROM repository_connections WHERE operation_key=?', key)).toHaveLength(1);
});

it('resolves EzOne identity before checkout and checks a Galaxy key without any project scope', async () => {
  const { bind, post, bob, db } = await setup();
  const version = await bind({ provider: 'ezone', token });
  const credential = await bind({ provider: 'galaxy', token: galaxy.token });
  const view = (await bob.read(mine)).json().connectors;
  expect(view[1].bound.account).toBe('discovered-user');
  expect(view[2].bound.scope).toBeUndefined();
  expect((await post(mine, { action: 'test', provider: 'galaxy', version: credential })).statusCode).toBe(200);
  expect(db.all('SELECT * FROM project_connector_grants')).toHaveLength(0);
  const repo = await post(mine, { action: 'create', provider: 'ezone', version, repository: remote });
  expect(repo.statusCode, repo.body).toBe(200);
  const path = '/projects/' + repo.json().project.id + '/delegations';
  expect(
    (await post(path, { action: 'repository', credential: version, version: null, days: 3, publish: false })).statusCode
  ).toBe(200);
  const delegated = await post(path, { action: 'galaxy', credential, version: null, days: 3, review: false, scope });
  expect(delegated.statusCode, delegated.body).toBe(200);
  expect((await bob.read(path)).json().grants).toContainEqual(expect.objectContaining({ provider: 'galaxy', scope }));
  const invalid = await post(mine, {
    action: 'bind',
    secret: { provider: 'galaxy', token: galaxy.token + 'invalid' },
    version: credential,
  });
  expect(invalid.statusCode).not.toBe(200);
  expect((await bob.read(path)).json().grants).toHaveLength(2);
});

it('binds GitHub only to the initiating session and shares a renewed user grant across two projects after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connections-oauth-'));
  const seed = ensureSeedRepo(join(dir, 'fixture'));
  const clientSecret = randomBytes(18).toString('hex');
  const refresh = randomBytes(18).toString('hex');
  const renewed = randomBytes(18).toString('hex');
  let challenge = '',
    exchanges = 0,
    renewals = 0;
  const options = {
    dir,
    backgroundTasks: false,
    repositories: {
      origin: 'https://rd.example.test',
      key: randomBytes(32),
      local: false,
      personalEnrollment: true,
      githubUser: { clientId: 'github-test-app', clientSecret },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/login/oauth/access_token') {
          const body = new URLSearchParams(String(init?.body));
          expect(init?.redirect).toBe('error');
          expect(body.get('client_secret')).toBe(clientSecret);
          if (body.get('grant_type') === 'refresh_token') {
            expect(body.get('refresh_token')).toBe(refresh);
            renewals++;
            await new Promise((resolve) => setTimeout(resolve, 30));
            return Response.json({ access_token: renewed, expires_in: 3600, refresh_token: refresh + 'next' });
          }
          expect(body.get('code')).toBe('one-time');
          expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(challenge);
          exchanges++;
          return Response.json({
            access_token: token,
            expires_in: 45,
            refresh_token: refresh,
            refresh_token_expires_in: 7200,
          });
        }
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + (renewals ? renewed : token));
        if (url.pathname === '/user') return Response.json({ login: 'test-user' });
        return Response.json({
          id: url.pathname.endsWith('/one') ? 1 : 2,
          full_name: url.pathname.slice(7),
          default_branch: 'main',
          permissions: { pull: true, push: false },
        });
      },
      checkout: async (input) => {
        expect(input.token).toBe(renewed);
        execFileSync('git', ['clone', '--bare', '--quiet', seed.path, input.destination]);
        execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
      },
    },
  } satisfies NonNullable<Parameters<typeof openPair>[1]>;
  let pair = openPair(undefined, options);
  clean.push(async () => {
    await pair.server.release();
    removeTestDir(dir);
  });
  await pair.server.ready;
  const owner = await pair.signIn('bob');
  const other = await pair.signIn('alice');
  const start = await owner.write('POST', mine, { action: 'github-login', version: null }, randomUUID());
  const url = new URL(start.json().url);
  expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(url.searchParams.get('redirect_uri')).toBe('https://rd.example.test/rd-api/api/me/connectors/github/callback');
  challenge = url.searchParams.get('code_challenge')!;
  const callback = mine + '/github/callback?code=one-time&state=' + url.searchParams.get('state');
  expect((await other.read(callback)).headers.location).toContain('github-connection=failed');
  expect((await owner.read(callback)).headers.location).toContain('github-connection=connected');
  expect((await owner.read(callback)).headers.location).toContain('github-connection=failed');
  expect(exchanges).toBe(1);
  const { version, oauth } = (await owner.read(mine)).json().connectors[0].bound;
  expect(oauth).toBe(true);
  expect((await other.read(mine)).json().connectors[0].bound).toBeNull();
  await pair.server.release();
  pair = openPair(undefined, options);
  await pair.server.ready;
  const again = await pair.signIn('bob');
  const post = (path: string, body: object) => again.write('POST', path, body, randomUUID());
  const tested = await Promise.all([1, 2].map(() => post(mine, { action: 'test', provider: 'github', version })));
  expect(tested.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(renewals).toBe(1);
  for (const name of ['one', 'two']) {
    const created = await post(mine, { action: 'create', provider: 'github', version, repository: 'org/' + name });
    expect(created.statusCode, created.body).toBe(200);
    const path = '/projects/' + created.json().project.id + '/delegations';
    expect(
      (await post(path, { action: 'repository', credential: version, version: null, days: 3, publish: false }))
        .statusCode
    ).toBe(200);
  }
  const db = pair.server.cp.store.database;
  const list = await again.read(mine);
  expect(list.json().connectors[0].bound.projects).toHaveLength(2);
  const saved = JSON.stringify([
    list.body,
    db.all('SELECT * FROM personal_connectors'),
    db.all('SELECT * FROM audit_log'),
  ]);
  for (const v of [token, refresh, renewed, clientSecret]) expect(saved).not.toContain(v);
  expect((await post(mine, { action: 'remove', provider: 'github', version })).statusCode).toBe(200);
  expect(db.all('SELECT * FROM project_connector_grants')).toHaveLength(0);
});

it('keeps a GitHub refresh token on transient errors and asks for a new grant after explicit rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connections-renew-'));
  let attempts = 0;
  const { server, signIn } = openPair(undefined, {
    dir,
    backgroundTasks: false,
    repositories: {
      origin: 'https://rd.example.test',
      key: randomBytes(32),
      local: false,
      personalEnrollment: true,
      githubUser: { clientId: 'example', clientSecret: randomBytes(18).toString('hex') },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/user')) return Response.json({ login: 'test-user' });
        if (!new URLSearchParams(String(init?.body)).has('refresh_token'))
          return Response.json({
            access_token: token,
            expires_in: 30,
            refresh_token: randomBytes(18).toString('hex'),
          });
        return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ error: 'bad_refresh_token' });
      },
    },
  });
  clean.push(async () => {
    await server.release();
    removeTestDir(dir);
  });
  await server.ready;
  const owner = await signIn('bob');
  const post = (body: object) => owner.write('POST', mine, body, randomUUID());
  const url = new URL((await post({ action: 'github-login', version: null })).json().url);
  await owner.read(mine + '/github/callback?code=example&state=' + url.searchParams.get('state'));
  const bound = async () => (await owner.read(mine)).json().connectors[0].bound;
  const { version } = await bound();
  const test = () => post({ action: 'test', provider: 'github', version });
  await test();
  expect((await bound()).reauthorize).toBeUndefined();
  await test();
  expect((await bound()).reauthorize).toBe(true);
  await test();
  expect(attempts).toBe(2);
});
