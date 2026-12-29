import nacl from 'tweetnacl';
import { randomBytes, randomUUID } from 'node:crypto';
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
