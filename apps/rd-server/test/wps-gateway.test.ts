import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { requestHash, type WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { launchWpsGateway } from '../src/wps-gateway';
import { wpsGatewayFromEnv } from '../src/wps-gateway-client';
import type { WpsStreamOptions } from '../src/wps-stream';

// Ephemeral test CA and distinct peers. No pre-generated credentials or real trust stores.
const root = mkdtempSync(join(tmpdir(), 'wps-mtls-'));
const tlsDir = join(root, 'gateway');
const clientDir = join(root, 'client');
beforeAll(() => {
  mkdirSync(tlsDir);
  mkdirSync(clientDir);
  if (process.platform === 'win32') {
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
      using namespace System.Security.Cryptography
      using namespace System.Security.Cryptography.X509Certificates
      $ErrorActionPreference = 'Stop'
      $now = [DateTimeOffset]::UtcNow.AddMinutes(-5)
      function New-TestRequest($name, $key) {
        return [CertificateRequest]::new("CN=$name", $key, [HashAlgorithmName]::SHA256, [RSASignaturePadding]::Pkcs1)
      }
      $issuer = New-TestRequest issuer ([RSA]::Create(2048))
      $issuer.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($true, $false, 0, $true))
      $ca = $issuer.CreateSelfSigned($now, $now.AddDays(1))
      foreach ($name in 'gateway','client') {
        $key = [RSA]::Create(2048)
        $leaf = New-TestRequest $name $key
        $san = [SubjectAlternativeNameBuilder]::new()
        $san.AddIpAddress([System.Net.IPAddress]::Loopback)
        $leaf.CertificateExtensions.Add($san.Build())
        $cert = $leaf.Create($ca, $now, $now.AddHours(2), [RandomNumberGenerator]::GetBytes(16))
        [IO.File]::WriteAllText("$name/ca.crt", $ca.ExportCertificatePem())
        [IO.File]::WriteAllText("$name/tls.crt", $cert.ExportCertificatePem())
        [IO.File]::WriteAllText("$name/tls.key", $key.ExportPkcs8PrivateKeyPem())
      }`], { cwd: root });
  } else {
    const run = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
    const key = ['-newkey', 'rsa:2048', '-nodes', '-sha256'];
    run('req', '-x509', ...key, '-days', '1', '-subj', '/CN=issuer', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', 'issuer.key', '-out', 'ca.crt');
    writeFileSync(join(root, 'ext'), 'subjectAltName=IP:127.0.0.1\n');
    for (const dir of [tlsDir, clientDir]) {
      copyFileSync(join(root, 'ca.crt'), join(dir, 'ca.crt'));
      run('req', '-new', ...key, '-subj', dir === tlsDir ? '/CN=gateway' : '/CN=client',
        '-keyout', join(dir, 'tls.key'), '-out', 'request.csr');
      run('x509', '-req', '-days', '1', '-in', 'request.csr', '-CA', 'ca.crt', '-CAkey', 'issuer.key',
        '-CAcreateserial', '-extfile', 'ext', '-out', join(dir, 'tls.crt'));
    }
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let receive: WpsStreamOptions['onMessage'];
const stop = vi.fn();
vi.mock('../src/wps-stream', () => ({
  startWpsStream(options: WpsStreamOptions) {
    receive = options.onMessage;
    return { stop, isConnected: () => true };
  },
}));

const pilot = { projectId: 'project', users: [{ userId: 'alice', wpsUserId: 'u1' }, { userId: 'bob', wpsUserId: 'u2' }],
  groups: ['g1'] };
const message: WpsRobotMessage = { companyId: 'tenant', senderId: 'u1', chatId: 'chat', chatType: 'p2p',
  sendTime: Math.floor(Date.now() / 1000), text: '任务草稿', messageId: 'message-1' };
const app = { appId: 'app-1', appSecret: 'secret-1', companyId: 'tenant', tlsDir, host: '127.0.0.1', port: 0 };
const webOrigin = 'https://wps.example.test';
const loginScope = requestHash([app.companyId, pilot, webOrigin, app.appId]);
const grants: string[] = [];
const sent: unknown[] = [];
const lookup: string[] = [];
const groupChecks: string[] = [];
let nextUser = 'u2', nextApp = app.appId;
let service: Awaited<ReturnType<typeof launchWpsGateway>> | undefined;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(root, 'db-'));
  grants.length = 0;
  sent.length = 0;
  lookup.length = 0;
  groupChecks.length = 0;
  nextUser = 'u2';
  nextApp = app.appId;
  stop.mockClear();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname === '/oauth2/token') {
      const form = new URLSearchParams(String(init.body));
      if (form.get('grant_type') === 'authorization_code') {
        const code = form.get('code')!;
        grants.push(code);
        if (code === 'denied') return Response.json({ code: 401, msg: 'private-error' });
        return Response.json({ access_token: 'user-token', token_type: 'bearer', expires_in: 3600 });
      }
      return Response.json({ access_token: 'test-token', expires_in: 3600 });
    }
    if (pathname === '/v7/developer/applications/current') return Response.json({ data: { company_id: 'tenant' } });
    if (pathname === '/v7/users/current') return Response.json({ code: 0, data: { company_id: 'tenant', id: nextUser } });
    if (pathname === '/v7/chats/g1/members') {
      const query = new URL(url).searchParams;
      const page = query.get('page_token');
      const type = query.get('type');
      groupChecks.push(type + ':' + (page ?? ''));
      if (type === 'app') {
        const identity = { type: 'sp', id: 'bot-service', app_id: nextApp };
        return Response.json({ data: { items: [{ identity }] } });
      }
      const identity = { type: 'user', id: page === 'page+2' ? nextUser : 'u1', company_id: 'tenant' };
      return Response.json({ data: { items: [{ identity }], next_page_token: page ? '' : 'page+2' } });
    }
    if (pathname.startsWith('/v7/users/')) {
      const id = pathname.split('/').at(-1)!;
      lookup.push(id);
      return Response.json({ data: { id, status: id === 'u1' ? 'active' : 'disabled', ex_user_id: ' UserName ',
        ...(id === 'u2' ? { email: 'private@example.test' } : {}) } });
    }
    if (pathname === '/v7/messages/create') {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ data: { message_id: 'sent-1' } });
    }
    throw new Error('unexpected call');
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await service?.close();
  service = undefined;
  vi.unstubAllGlobals();
});

async function start(groups = pilot.groups, origin?: string) {
  service = await launchWpsGateway({ ...app, dataDir, pilot: { ...pilot, groups }, webOrigin: origin });
  return wpsGatewayFromEnv({
    STARMATE_P1_MODE: 'writable', STARMATE_WPS_COMPANY_ID: app.companyId, STARMATE_WPS_PILOT: JSON.stringify({ ...pilot, groups }),
    STARMATE_WPS_TLS_DIR: clientDir, STARMATE_WPS_GATEWAY_URL: 'https://127.0.0.1:' + service.port,
    STARMATE_WPS_WEB_ORIGIN: origin, STARMATE_WPS_WEB_APP_ID: origin && app.appId,
  })!.gateway;
}

function rawPost(path: string, text: string, withCertificate = true, scope = requestHash([app.companyId, pilot])) {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = request({
      host: app.host, port: service!.port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'x-starmeta-wps-scope': scope },
      ca: readFileSync(join(clientDir, 'ca.crt')), agent: false,
      ...(withCertificate ? { cert: readFileSync(join(clientDir, 'tls.crt')), key: readFileSync(join(clientDir, 'tls.key')) } : {}),
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

it('requires the client certificate and exposes only the private JSON protocol', async () => {
  const client = await start();
  expect((await rawPost('/login', '{"code":"x"}', true, loginScope)).status).toBe(404);
  await expect(client.login({ code: 'x' })).rejects.toThrow('wps_gateway_unavailable');
  await expect(rawPost('/pull', '{}', false)).rejects.toThrow();
  expect((await rawPost('/pull', '{}', true, 'other-project')).status).toBe(403);
  expect(await client.pull({})).toEqual({ companyId: app.companyId, connected: true, message: null });
  expect((await rawPost('/v7/users/u1', '{}')).status).toBe(404);
  expect((await rawPost('/pull', 'not JSON')).status).toBe(400);
  expect((await rawPost('/pull', 'x'.repeat(33_000))).status).toBe(400);
  const bad = await rawPost('/send', JSON.stringify({ id: 'u1', target: 'user', text: 'private', path: '/admin' }));
  expect(bad).toEqual({ status: 400, body: JSON.stringify({ ok: false }) });
  expect(sent).toHaveLength(0);
});

it('disables login without interrupting the IM protocol when the web origin is invalid', async () => {
  const client = await start(pilot.groups, 'http://wps.example.test');
  expect((await rawPost('/login', '{"code":"x"}', true, loginScope)).status).toBe(404);
  expect((await client.pull({})).connected).toBe(true);
  expect(grants).toHaveLength(0);
});

it('binds only login to the configured app and web origin, accepts only a code over mTLS and returns a pilot identity', async () => {
  const client = await start(pilot.groups, webOrigin);
  nextUser = 'u1';
  expect((await client.pull({})).connected).toBe(true);
  const body = JSON.stringify({ code: 'temporary' });
  await expect(rawPost('/login', body, false, loginScope)).rejects.toThrow();
  for (const scope of [requestHash([app.companyId, pilot]), requestHash([app.companyId, pilot, webOrigin, 'other']),
    requestHash([app.companyId, pilot, 'https://other.example.test', app.appId])]) {
    expect((await rawPost('/login', body, true, scope)).status).toBe(403);
  }
  expect((await rawPost('/pull', '{}', true, loginScope)).status).toBe(403);
  for (const extra of [{ wpsUserId: 'u2' }, { companyId: 'tenant' }, { redirect_uri: webOrigin }, { code: 'bad code' }]) {
    expect((await rawPost('/login', JSON.stringify({ code: 'x', ...extra }), true, loginScope)).status).toBe(400);
  }
  expect(grants).toHaveLength(0);
  const account = await client.login({ code: 'temporary' });
  expect(account).toEqual({ companyId: 'tenant', wpsUserId: 'u1', expiresIn: expect.any(Number) });
  expect(account.expiresIn).toBeGreaterThan(0);
  expect(account.expiresIn).toBeLessThanOrEqual(3600);
  expect(grants).toEqual(['temporary']);
  nextUser = 'outside';
  expect(await rawPost('/login', '{"code":"private-code"}', true, loginScope)).toEqual({ status: 403, body: '{"ok":false}' });
  expect(await rawPost('/login', '{"code":"denied"}', true, loginScope)).toEqual({ status: 503, body: '{"ok":false}' });
  expect(readFileSync(join(dataDir, 'wps-gateway.sqlite')).includes(Buffer.from('private-code'))).toBe(false);
});

it('keeps only listed inbound messages, redelivers after restart and clears on matching acknowledgement', async () => {
  let client = await start();
  await receive({ ...message, companyId: 'other' });
  await receive({ ...message, senderId: 'u3' });
  await receive({ ...message, chatType: 'group', chatId: 'other' });
  await receive({ ...message, chatType: 'group', chatId: 'g1', senderId: 'u3' });
  expect((await client.pull({})).message).toBeNull();
  await receive(message);
  await receive(message);
  await client.ack({ chatId: 'other', messageId: message.messageId });
  expect((await client.pull({})).message).toEqual(message);
  await service!.close();
  expect(stop).toHaveBeenCalledTimes(1);
  client = await start();
  expect((await client.pull({})).message).toEqual(message);
  await client.ack({ chatId: message.chatId, messageId: message.messageId });
  await receive(message);
  expect((await client.pull({})).message).toBeNull();
  const group = { ...message, chatId: 'g1', chatType: 'group' as const };
  nextUser = 'outsider';
  await receive(group);
  expect((await client.pull({})).message).toBeNull();
  nextUser = 'u2';
  await receive(group);
  expect((await client.pull({})).message).toEqual(group);
  await service!.close();
  client = await start([]);
  expect((await client.pull({})).message).toBeNull();
});

it('limits user queries and sends to pilot targets and hides disabled or ungranted identity data', async () => {
  const client = await start();
  await expect(client.user({ userId: 'u3' })).rejects.toThrow();
  await expect(client.send({ target: 'user', id: 'g1', text: 'no' })).rejects.toThrow();
  await expect(client.send({ target: 'chat', id: 'u1', text: 'no' })).rejects.toThrow();
  expect(lookup).toEqual([]);
  expect(groupChecks).toEqual([]);
  expect(await client.user({ userId: 'u1' })).toEqual({ active: true, email: null,
    externalIdHash: createHash('sha256').update('username').digest('hex') });
  expect(await client.user({ userId: 'u2' })).toEqual({ active: false, email: null });
  await expect(client.send({ target: 'user', id: 'u2', text: 'no' })).rejects.toThrow();
  expect(sent).toHaveLength(0);
  expect(await client.send({ target: 'user', id: 'u1', text: '一条通知' })).toEqual({ messageId: 'sent-1' });
  expect(await client.send({ target: 'chat', id: 'g1', text: '一条提示' })).toEqual({ messageId: 'sent-1' });
  expect(groupChecks).toEqual(['user:', 'user:page+2', 'app:']);
  expect(sent).toEqual([
    { type: 'text', receiver: { type: 'user', receiver_id: 'u1' }, content: { text: { content: '一条通知' } } },
    { type: 'text', receiver: { type: 'chat', receiver_id: 'g1' }, content: { text: { content: '一条提示' } } },
  ]);
});

it('rechecks all member pages and rejects an outsider or another application before sending to a listed group', async () => {
  const client = await start();
  const post = { target: 'chat' as const, id: 'g1', text: '一条提示' };
  nextUser = 'outside';
  await expect(client.send(post)).rejects.toThrow();
  nextUser = 'u2';
  nextApp = 'other';
  await expect(client.send(post)).rejects.toThrow();
  expect(groupChecks).toEqual(['user:', 'user:page+2', 'user:', 'user:page+2', 'app:']);
  expect(sent).toHaveLength(0);
});

it('checks the tenant before starting the stream and takes a single-instance data lock', async () => {
  await expect(launchWpsGateway({ ...app, dataDir, pilot, companyId: 'other' })).rejects.toThrow('wps_tenant_mismatch');
  await start();
  await expect(launchWpsGateway({ ...app, dataDir, pilot })).rejects.toThrow();
});

it('expires undelivered content and drops acknowledged text from the SQLite file', async () => {
  const client = await start();
  const stored = () => readFileSync(join(dataDir, 'wps-gateway.sqlite')).includes(Buffer.from(message.text));
  await receive(message);
  expect(stored()).toBe(true);
  await client.ack({ chatId: message.chatId, messageId: message.messageId });
  expect(stored()).toBe(false);
  await receive({ ...message, messageId: 'pending' });
  expect(stored()).toBe(true);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
  expect((await client.pull({})).message).toBeNull();
  expect(stored()).toBe(false);
});
