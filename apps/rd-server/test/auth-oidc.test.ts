import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE, createAuthService, createOidcClient, migrateAuth, readAuthCookie, SqliteAuthRepository,
  type AuthRedirect, type AuthServiceOptions,
} from '../src/auth';
import { loginReturnTo } from '../src/auth/return-to';
import { Db } from '../src/db';

const appOrigin = 'https://workbench.example.test';
const redirectUri = `${appOrigin}/rd-api/api/auth/callback`;
const clientId = 'synthetic-rd';
const clientSecret = 'synthetic-rd-secret';

async function startIssuer() {
  const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const foreignKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const keys = [{ ...signing.publicKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'issuer-key' }];
  const pending = new Map<string, { nonce: string; challenge: string; redirectUri: string; claims: Record<string, unknown>; foreign: boolean }>();
  let seq = 0;
  let issuer = '';
  let exchanges = 0;

  const server = createServer(async (request, response) => {
    const json = (status: number, body: Record<string, unknown>) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/.well-known/openid-configuration') {
      json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'], subject_types_supported: ['public'] });
      return;
    }
    if (request.url === '/jwks') { json(200, { keys }); return; }
    if (request.url !== '/token' || request.method !== 'POST') { json(404, { error: 'not_found' }); return; }
    exchanges += 1;
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const code = form.get('code') ?? '';
    const attempt = pending.get(code);
    pending.delete(code);
    const basic = /^Basic (\S+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
    const credentials = Buffer.from(basic, 'base64').toString('utf8').split(':').map((part) => decodeURIComponent(part.replaceAll('+', ' ')));
    if (!attempt || credentials.length !== 2 || credentials[0] !== clientId || credentials[1] !== clientSecret || form.get('redirect_uri') !== attempt.redirectUri ||
      form.get('grant_type') !== 'authorization_code' || form.get('code_verifier') === null ||
      createHash('sha256').update(form.get('code_verifier')!).digest('base64url') !== attempt.challenge) {
      json(400, { error: 'invalid_grant' });
      return;
    }
    const issued = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: clientId, sub: 'test-subject', name: '测试用户', iat: issued, exp: issued + 3600,
      nonce: attempt.nonce, ...attempt.claims };
    const compact = [JSON.stringify({ alg: 'RS256', kid: 'issuer-key' }), JSON.stringify(claims)]
      .map((part) => Buffer.from(part).toString('base64url')).join('.');
    const signature = sign('RSA-SHA256', Buffer.from(compact), attempt.foreign ? foreignKey : signing.privateKey).toString('base64url');
    json(200, { token_type: 'Bearer', access_token: 'synthetic-access', id_token: `${compact}.${signature}` });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('synthetic issuer not listening');
  issuer = `http://127.0.0.1:${address.port}`;
  const config = { issuer, clientId, clientSecret, redirectUri, allowHttpLoopback: true };
  return {
    config,
    oidc: createOidcClient(config),
    exchanges: () => exchanges,
    callback(location: string, claims: Record<string, unknown> = {}, foreign = false, expectedRedirectUri = redirectUri) {
      const parameters = new URL(location).searchParams;
      expect(parameters.get('code_challenge_method')).toBe('S256');
      expect(parameters.get('redirect_uri')).toBe(expectedRedirectUri);
      expect(parameters.get('response_type')).toBe('code');
      const state = parameters.get('state')!;
      const nonce = parameters.get('nonce')!;
      const challenge = parameters.get('code_challenge')!;
      const code = 'synthetic-code-' + (++seq);
      pending.set(code, { nonce, challenge, redirectUri: expectedRedirectUri, claims, foreign });
      const url = new URL(expectedRedirectUri);
      url.search = new URLSearchParams({ state, code }).toString();
      return url;
    },
    async close() { await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })); },
  };
}

let issuer: Awaited<ReturnType<typeof startIssuer>>;
beforeAll(async () => { issuer = await startIssuer(); });
afterAll(async () => { await issuer?.close(); });

function database() {
  const db = new Db(new DatabaseSync(':memory:'));
  db.exec('PRAGMA foreign_keys = ON');
  db.tx(() => migrateAuth(db));
  return db;
}

function setup(db: Db, overrides: Partial<AuthServiceOptions> = {}) {
  return createAuthService({ repository: new SqliteAuthRepository(db), oidc: issuer.oidc, publicOrigin: appOrigin,
    challengeKeys: { activeId: 'login1', keys: { login1: Buffer.alloc(32, 1) } },
    csrfKeys: { activeId: 'csrf1', keys: { csrf1: Buffer.alloc(32, 2) } }, ...overrides });
}

function cookieName(result: AuthRedirect, name: string): string {
  const header = result.cookies.find((cookie) => cookie.startsWith(name + '='));
  const token = readAuthCookie(header?.split(';', 1)[0], name);
  if (!token) throw new Error('missing synthetic cookie');
  return token;
}

describe('A1 OIDC BFF core with SQLite and a signed loopback issuer', () => {
  it.each(['http:', 'https:'])('confines shared-host %s login, deep links and logout to the configured mount', async protocol => {
    const db = database();
    try {
      const basePath = '/starmeta';
      const callback = new URL(basePath + '/rd-api/api/auth/callback', appOrigin);
      callback.protocol = protocol;
      const http = protocol === 'http:';
      const settings = { publicOrigin: callback.origin, allowHttpStaging: http,
        oidc: createOidcClient({ ...issuer.config, redirectUri: callback.href, allowHttpRedirect: http }) };
      const auth = setup(db, { ...settings, basePath });
      const root = setup(db, settings);
      const sibling = setup(db, { ...settings, basePath: '/other' });
      for (const returnTo of ['/#/v3', '/other/#/v3', '//other.test/', '/starmeta-2/#/v3', '/starmeta//elsewhere',
        '/starmeta/../#/v3', '/starmeta/#/v3/w/%2e%2e', '/starmeta/#/v3/chat/a%5cb']) {
        await expect(auth.login({ returnTo })).rejects.toMatchObject({ code: 'validation' });
      }
      const entry = '/starmeta/#/v3/check/prj_demo';
      const deepLink = await auth.login({ returnTo: entry });
      const check = await auth.callback({ url: issuer.callback(deepLink.location, {}, false, callback.href),
        transactionToken: cookieName(deepLink, auth.cookies.login) });
      expect(check.location).toBe(entry);
      const returnTo = '/starmeta/#/v3/assistant/new?project=p1&task=w2';
      const login = await auth.login({ returnTo });
      expect(login.cookies[0]).toContain('; Path=/starmeta; ');
      const transactionToken = cookieName(login, auth.cookies.login);
      const url = issuer.callback(login.location, {}, false, callback.href);
      await expect(root.callback({ url, transactionToken })).rejects.toMatchObject({ code: 'auth_required' });
      const granted = await auth.callback({ url, transactionToken });
      expect(granted.location).toBe(returnTo);
      const token = cookieName(granted, auth.cookies.session);
      const session = auth.authenticate(token)!;
      expect(root.authenticate(token)).toBeUndefined();
      expect(sibling.authenticate(token)).toBeUndefined();
      expect(() => auth.requireCsrf(session, session.csrfToken, callback.origin)).not.toThrow();
      expect(() => auth.requireCsrf(session, session.csrfToken, callback.origin + basePath)).toThrow();
      const cleared = auth.logout(session);
      for (const header of [...granted.cookies, cleared]) {
        expect(header).toContain('; Path=/starmeta; ');
        expect(header).toContain('HttpOnly; SameSite=Lax');
        expect(header.includes('; Secure;')).toBe(!http);
        expect(header.startsWith('__Host-')).toBe(false);
      }
      expect(cleared).toContain('Max-Age=0');
      expect(auth.authenticate(token)).toBeUndefined();
    } finally { db.raw.close(); }
  });

  it('only indexes a verified email from a signed identity and removes it when verification is absent', async () => {
    const db = database();
    try {
      const auth = setup(db, { repository: new SqliteAuthRepository(db, { indexVerifiedEmail: true }) });
      for (const [claims, expected] of [
        [{ email: 'verified@example.test', email_verified: true }, 'verified@example.test'],
        [{ email: 'changed@example.test', email_verified: false }, null],
        [{ email: 'missing-verification@example.test' }, null],
        [{}, null],
        [{ email: 'invalid', email_verified: true }, null],
        [{ email: 'unverified@example.test' }, null],
      ] as const) {
        const login = await auth.login({});
        expect(new URL(login.location).searchParams.getAll('scope')).toEqual(['openid profile email groups departments']);
        const callback = await auth.callback({ url: issuer.callback(login.location, claims), transactionToken: cookieName(login, AUTH_LOGIN_COOKIE) });
        expect(auth.authenticate(cookieName(callback, AUTH_SESSION_COOKIE))).not.toHaveProperty('verifiedEmail');
        expect(db.get<{ email: string }>('SELECT email FROM auth_directory_emails')?.email ?? null).toBe(expected);
      }
    } finally { db.raw.close(); }
  });

  it('uses signed code/PKCE, restores the deep link, and keeps user identity stable through a rename', async () => {
    const db = database();
    try {
      const auth = setup(db);
      const returnTo = '/#/v3/w/W-1?delivery=3';
      const login = await auth.login({ returnTo });
      expect(login.cookies[0]).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
      const transactionToken = cookieName(login, AUTH_LOGIN_COOKIE);
      const url = issuer.callback(login.location);
      const persisted = db.get('SELECT * FROM auth_challenges');
      expect(JSON.stringify(persisted)).not.toContain(transactionToken);
      expect(JSON.stringify(persisted)).not.toContain(url.searchParams.get('state'));
      expect(JSON.stringify(persisted)).not.toContain(new URL(login.location).searchParams.get('nonce'));
      const callback = await auth.callback({ url, transactionToken });
      expect(callback.location).toBe(returnTo);
      expect(callback.cookies[0]).toContain('Max-Age=0');
      const sessionToken = cookieName(callback, AUTH_SESSION_COOKIE);
      const session = auth.authenticate(sessionToken)!;
      expect(session).toMatchObject({ userId: expect.stringMatching(/^usr_/), displayName: '测试用户', issuer: issuer.config.issuer });
      expect(session.csrfToken).toBe(auth.authenticate(sessionToken)?.csrfToken);
      expect(JSON.stringify(db.get('SELECT * FROM auth_sessions'))).not.toContain(sessionToken);
      expect(db.get('SELECT verifier_ciphertext FROM auth_challenges')).toEqual({ verifier_ciphertext: null });

      const next = await auth.login({});
      const renamed = await auth.callback({ url: issuer.callback(next.location, { name: '更新名字' }),
        transactionToken: cookieName(next, AUTH_LOGIN_COOKIE), sessionToken });
      const current = auth.authenticate(cookieName(renamed, AUTH_SESSION_COOKIE))!;
      expect(renamed.location).toBe('/#/');
      expect(current).toMatchObject({ userId: session.userId, displayName: '更新名字' });
      expect(auth.authenticate(sessionToken)).toBeUndefined();
      expect(auth.sessionActive(session)).toBe(false);
      expect(db.get('SELECT COUNT(*) AS count FROM auth_users')).toEqual({ count: 1 });
    } finally { db.raw.close(); }
  });

  it('passes the persisted user id to post-login hooks when the identity logs in again', async () => {
    const db = database();
    try {
      const seen: string[] = [];
      const auth = setup(db, { onIdentity: (_identity, userId) => seen.push(userId) });
      const first = await auth.login({});
      const firstCallback = await auth.callback({ url: issuer.callback(first.location), transactionToken: cookieName(first, AUTH_LOGIN_COOKIE) });
      const firstSession = auth.authenticate(cookieName(firstCallback, AUTH_SESSION_COOKIE))!;
      const second = await auth.login({});
      const secondCallback = await auth.callback({ url: issuer.callback(second.location, { name: '再次登录' }),
        transactionToken: cookieName(second, AUTH_LOGIN_COOKIE), sessionToken: cookieName(firstCallback, AUTH_SESSION_COOKIE) });
      const secondSession = auth.authenticate(cookieName(secondCallback, AUTH_SESSION_COOKIE))!;
      expect(seen).toEqual([firstSession.userId, secondSession.userId]);
      expect(secondSession.userId).toBe(firstSession.userId);
      expect(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM auth_users')).toEqual({ count: 1 });
    } finally { db.raw.close(); }
  });

  it.each([
    { mode: 'preview', options: { allowHttpPreview: true }, differentMode: { allowHttpStaging: true } },
    { mode: 'staging', options: { allowHttpStaging: true }, differentMode: { allowHttpPreview: true } },
  ])('completes a signed HTTP $mode callback and isolates its credentials', async ({ mode, options, differentMode }) => {
    const db = database();
    try {
      const httpRedirect = new URL(redirectUri);
      httpRedirect.protocol = 'http:';
      const httpOidcConfig = { ...issuer.config, redirectUri: httpRedirect.href };
      expect(() => createOidcClient(httpOidcConfig)).toThrow('auth_oidc_url_invalid');
      const http = { publicOrigin: httpRedirect.origin, oidc: createOidcClient({ ...httpOidcConfig, allowHttpRedirect: true }) };
      const auth = setup(db, { ...http, ...options });
      const otherHttp = setup(db, { ...http, ...differentMode });
      const secure = setup(db);
      const login = await auth.login({});
      expect(login.cookies[0]).toMatch(new RegExp(`^rd-${mode}-login-tx=[^;]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=600$`));
      const transactionToken = cookieName(login, auth.cookies.login);
      const url = issuer.callback(login.location, {}, false, httpRedirect.href);
      const secureUrl = new URL(url);
      secureUrl.protocol = 'https:';
      await expect(secure.callback({ url: secureUrl, transactionToken })).rejects.toMatchObject({ code: 'auth_required' });
      await expect(otherHttp.callback({ url, transactionToken })).rejects.toMatchObject({ code: 'auth_required' });
      const result = await auth.callback({ url, transactionToken });
      const token = cookieName(result, auth.cookies.session);
      const session = auth.authenticate(token)!;
      expect(session.displayName).toBe('测试用户');
      expect(secure.authenticate(token)).toBeUndefined();
      expect(otherHttp.authenticate(token)).toBeUndefined();
      expect(() => auth.requireCsrf(session, session.csrfToken, httpRedirect.origin)).not.toThrow();
      expect(() => auth.requireCsrf(session, session.csrfToken, secureUrl.origin)).toThrow('当前请求未通过安全校验');
      expect(result.cookies).toEqual([
        `rd-${mode}-login-tx=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        expect.stringMatching(new RegExp(`^rd-${mode}-session=[^;]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=[0-9]+$`)),
      ]);
      expect(auth.logout(session)).toBe(`rd-${mode}-session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      expect(auth.authenticate(token)).toBeUndefined();
    } finally { db.raw.close(); }
  });

  it('requires the matching browser, claims a state once across concurrent callbacks, and rejects an expired challenge', async () => {
    const db = database();
    let clock = Date.now();
    try {
      const auth = setup(db, { now: () => clock });
      const first = await auth.login({});
      const other = await auth.login({});
      const url = issuer.callback(first.location);
      const transactionToken = cookieName(first, AUTH_LOGIN_COOKIE);
      const before = issuer.exchanges();
      await expect(auth.callback({ url, transactionToken: cookieName(other, AUTH_LOGIN_COOKIE) })).rejects.toMatchObject({ code: 'auth_required', clearTransactionCookie: false });
      expect(issuer.exchanges()).toBe(before);
      const results = await Promise.allSettled([auth.callback({ url, transactionToken }), auth.callback({ url, transactionToken })]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(issuer.exchanges()).toBe(before + 1);
      await expect(auth.callback({ url, transactionToken })).rejects.toMatchObject({ code: 'auth_required' });

      clock += 600_000;
      await expect(auth.callback({ url: issuer.callback(other.location), transactionToken: cookieName(other, AUTH_LOGIN_COOKIE) }))
        .rejects.toMatchObject({ code: 'auth_required' });
      expect(issuer.exchanges()).toBe(before + 1);
    } finally { db.raw.close(); }
  });

  it('discards the previous challenge on a repeat login and rejects moved ciphertext before exchange', async () => {
    const db = database();
    try {
      const auth = setup(db);
      const first = await auth.login({});
      const prior = cookieName(first, AUTH_LOGIN_COOKIE);
      const next = await auth.login({ transactionToken: prior });
      const other = await auth.login({});
      const before = issuer.exchanges();
      await expect(auth.callback({ url: issuer.callback(first.location), transactionToken: prior })).rejects.toMatchObject({ code: 'auth_required' });
      const nonceHash = (value: AuthRedirect) => createHash('sha256').update(new URL(value.location).searchParams.get('nonce')!).digest('hex');
      const original = db.get<{ verifier_ciphertext: string }>('SELECT verifier_ciphertext FROM auth_challenges WHERE nonce_hash = ?', nonceHash(other));
      db.run('UPDATE auth_challenges SET verifier_ciphertext = ? WHERE nonce_hash = ?', original!.verifier_ciphertext, nonceHash(next));
      await expect(auth.callback({ url: issuer.callback(next.location), transactionToken: cookieName(next, AUTH_LOGIN_COOKIE) }))
        .rejects.toMatchObject({ code: 'auth_required', clearTransactionCookie: true });
      expect(issuer.exchanges()).toBe(before);
      expect(db.get('SELECT verifier_ciphertext FROM auth_challenges WHERE nonce_hash = ?', nonceHash(next))).toEqual({ verifier_ciphertext: null });
    } finally { db.raw.close(); }
  });

  it('rejects bad issuer, audience, nonce, expiry and signature without exposing upstream errors', async () => {
    const db = database();
    try {
      const auth = setup(db);
      for (const [claims, foreign] of [[{ iss: `${issuer.config.issuer}/bad` }, false], [{ aud: 'other-client' }, false],
        [{ nonce: 'other-nonce' }, false], [{ exp: Math.floor(Date.now() / 1000) - 120 }, false], [{}, true]] as const) {
        const login = await auth.login({});
        const url = issuer.callback(login.location, claims, foreign);
        const transactionToken = cookieName(login, AUTH_LOGIN_COOKIE);
        await expect(auth.callback({ url, transactionToken })).rejects.toMatchObject({ code: 'auth_required', clearTransactionCookie: true });
        await expect(auth.callback({ url, transactionToken })).rejects.toMatchObject({ code: 'auth_required', clearTransactionCookie: false });
      }
      expect(db.get('SELECT COUNT(*) AS count FROM auth_sessions')).toEqual({ count: 0 });
      expect(db.get('SELECT COUNT(*) AS count FROM auth_challenges WHERE verifier_ciphertext IS NOT NULL')).toEqual({ count: 0 });
    } finally { db.raw.close(); }
  });

  it('binds CSRF to its session and origin, retains old keys through rotation, and revokes or expires sessions', async () => {
    const db = database();
    // Exercise the last milliseconds of a second without racing the loopback token exchange.
    const issuedAt = Math.floor(Date.now() / 1000) - 1;
    let clock = issuedAt * 1000 + 997;
    try {
      const auth = setup(db, { now: () => clock });
      const first = await auth.login({});
      const expires = issuedAt + 3600;
      const issued = await auth.callback({ url: issuer.callback(first.location, { iat: issuedAt, exp: expires }),
        transactionToken: cookieName(first, AUTH_LOGIN_COOKIE) });
      const token = cookieName(issued, AUTH_SESSION_COOKIE);
      const old = auth.authenticate(token)!;
      const rotated = setup(db, { now: () => clock, csrfKeys: { activeId: 'csrf2',
        keys: { csrf1: Buffer.alloc(32, 2), csrf2: Buffer.alloc(32, 3) } } });
      expect(rotated.authenticate(token)?.csrfToken).toBe(old.csrfToken);
      expect(() => rotated.requireCsrf(old, old.csrfToken, appOrigin)).not.toThrow();
      expect(() => rotated.requireCsrf(old, old.csrfToken, 'https://different.example.test')).toThrow();

      const second = await rotated.login({});
      const tomorrow = issuedAt + 24 * 60 * 60;
      const result = await rotated.callback({ url: issuer.callback(second.location, { iat: issuedAt, exp: tomorrow }),
        transactionToken: cookieName(second, AUTH_LOGIN_COOKIE) });
      const secondToken = cookieName(result, AUTH_SESSION_COOKIE);
      const current = rotated.authenticate(secondToken)!;
      expect(Date.parse(current.expiresAt) - clock).toBe(8 * 60 * 60 * 1000);
      expect(result.cookies[1]).toContain('Max-Age=28800');
      expect(current.csrfToken).not.toBe(old.csrfToken);
      expect(() => rotated.requireCsrf(current, old.csrfToken, appOrigin)).toThrow();
      expect(() => rotated.requireCsrf(current, current.csrfToken, undefined)).toThrow();
      expect(rotated.logout(current)).toContain('Max-Age=0');
      expect(rotated.sessionActive(current)).toBe(false);
      expect(rotated.authenticate(secondToken)).toBeUndefined();
      expect(rotated.sessionActive(old)).toBe(true);
      expect(Date.parse(old.expiresAt) - clock).toBeLessThanOrEqual(3_600_000);
      expect(Date.parse(old.expiresAt)).toBe(expires * 1000);
      clock = expires * 1000 - 1;
      expect(rotated.sessionActive(old)).toBe(true);
      clock += 1;
      expect(rotated.authenticate(token)).toBeUndefined();
      expect(rotated.sessionActive(old)).toBe(false);
    } finally { db.raw.close(); }
  });

  it('preserves registered three-pane routes with their original query', () => {
    for (const route of [
      'brief', 'brief/tsk_7?shell=3', 'g/tsk_7', 'groups/group-1', 'chat', 'chat/c_2', 'meetings/p-2',
      'check', 'check?shell=3', 'check/prj_demo', 'check/prj_5-abc?shell=3',
      'explore', 'explore?shell=3', 'explore/p-1', 'admin/project/p-1/intake?shell=3', 'p/p-1/intake',
      'admin/settings/integrations', 'admin/settings/kstaff', 'settings/kstaff', 'settings/runtime',
      'dm/emp_3', 'admin/project/p-1', 'admin/project/p-1/releases', 'p/p-1/links',
      'admin/settings', 'admin/settings/notify', 'team?root=tsk_7', 'releases?project=p-1',
    ]) {
      const target = '/#/v3/' + route;
      expect(loginReturnTo(target), route).toBe(target);
    }
    for (const route of [
      'check/', 'check/%2e%2e', 'check/p%2f1', 'check/p1/other', 'check//p1',
      'brief/tsk_1/extra', 'chat//c', 'groups/', 'dm/%2f', 'g/.', 'meetings/%2e%2e',
      'admin/project//overview', 'admin/project/%2e%2e/members', 'admin/project/p1/admin',
      'p/p1//run', 'admin/settings/run', 'admin/settings/account/edit', 'admin/unlisted',
      'admin/project/p1/kstaff', 'admin/settings/intake', 'settings/unknown', 'explore/', 'explore/p%2f1', 'explore/p1/other',
    ]) expect(loginReturnTo('/#/v3/' + route), route).toBeUndefined();
  });

  it('rejects unregistered/external return targets and reserves insecure issuer mode for tests on loopback', () => {
    for (const target of ['/s/T-1', '/#/sx', '//other.example/', '/#/v3/unknown', '/#/v3/w/%2e%2e', '/#/v3/w/W%2f1', '/#/v3/w/W-1?x=%0d', '/#/v3//w/W-1']) {
      expect(loginReturnTo(target)).toBeUndefined();
    }
    for (const target of ['/#/', '/#/s/T-1', '/#/v2/s/T-1?x=1', '/#/studio/tasks/tsk_1', '/#/v3/w/W-1?delivery=2&tab=diff']) {
      expect(loginReturnTo(target)).toBe(target);
    }
    expect(() => createOidcClient({ ...issuer.config, allowHttpLoopback: false })).toThrow();
    expect(() => createOidcClient({ ...issuer.config, issuer: 'http://external.example.test' })).toThrow();
  });
});
