import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { requestHash, type WpsPilot, type WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { launchWpsGateway } from '../src/wps-gateway';
import { WpsHistorySync } from '../src/wps-history';
import { approvalCard } from '../src/p1/wps-native-card';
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
let nextUser = 'u2';
let upstream: ((url: URL, init: RequestInit) => object | undefined) | undefined;
let service: Awaited<ReturnType<typeof launchWpsGateway>> | undefined;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(root, 'db-'));
  grants.length = 0;
  sent.length = 0;
  lookup.length = 0;
  groupChecks.length = 0;
  nextUser = 'u2';
  upstream = undefined;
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
      const status = query.get('status');
      groupChecks.push(status + ':' + (page ?? ''));
      expect(query.get('page_size')).toBe('100');
      expect(status).toBe('normal');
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
    const extra = upstream?.(new URL(url), init);
    if (extra instanceof Response) return extra;
    if (extra) return Response.json({ code: 0, data: extra });
    throw new Error('unexpected call');
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await service?.close();
  service = undefined;
  vi.unstubAllGlobals();
});

async function start(installation: WpsPilot = pilot, origin?: string, meetings = false, syncGroups?: { groups: string[]; botId: string }) {
  service = await launchWpsGateway({ ...app, dataDir, pilot: installation, webOrigin: origin, meetings, syncGroups });
  return wpsGatewayFromEnv({
    STARMATE_P1_MODE: 'writable', STARMATE_WPS_COMPANY_ID: app.companyId, STARMATE_WPS_PILOT: JSON.stringify(installation),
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
  const client = await start(pilot, 'http://wps.example.test');
  expect((await rawPost('/login', '{"code":"x"}', true, loginScope)).status).toBe(404);
  expect((await client.pull({})).connected).toBe(true);
  expect(grants).toHaveLength(0);
});

it('binds login to the configured app and web origin, accepts only a code over mTLS and returns a pilot identity', async () => {
  const client = await start(pilot, webOrigin);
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
  client = await start({ ...pilot, groups: [] });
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
  expect(groupChecks).toEqual(['normal:', 'normal:page+2']);
  expect(sent).toEqual([
    { type: 'text', receiver: { type: 'user', receiver_id: 'u1' }, content: { text: { content: '一条通知' } } },
    { type: 'text', receiver: { type: 'chat', receiver_id: 'g1' }, content: { text: { content: '一条提示' } } },
  ]);
});

it('sends legible buttons to the verified private chat only, preserving all criteria and one fallback', async () => {
  const client = await start();
  const text = ['群协作任务草稿（未启动）', '需求 · 显示验收', '验收条件',
    ...Array.from({ length: 25 }, (_, i) => `${i + 1}. 完整保留`),
    '请本人在 30 分钟内回复「确认 12AB34CD」启动，或回复「取消 12AB34CD」放弃。'].join('\n');
  const card = approvalCard(text, '12AB34CD');
  await expect(client.send({ target: 'chat', id: 'g1', text, card })).rejects.toThrow();
  await expect(client.send({ target: 'user', id: 'u1', targetId: 'u2', text, card })).rejects.toThrow();
  upstream = url => url.pathname === '/v7/chats/get_p2p_chat' && url.searchParams.get('user_id') === 'u1'
    ? { id: 'verified-private', type: 'p2p' } : undefined;
  expect(await client.send({ target: 'user', id: 'u1', text, card })).toEqual({ messageId: 'sent-1' });
  expect(sent).toMatchObject([{ type: 'card', receiver: { type: 'user', receiver_id: 'u1' } }]);
  const { elements } = (sent[0] as { content: { card: { i18n_items: { value: {
    elements: { action?: { actions: { button: { link: { url: string } } }[] } }[] } }[] } } }).content.card.i18n_items[0]!.value;
  const actions = elements.find(row => row.action)?.action?.actions;
  expect(actions).toMatchObject([
    { button: { text: { type: 'plain', content: '确认启动' }, style: 'primary_filled' } },
    { button: { text: { type: 'plain', content: '取消任务' }, style: 'secondary' } },
  ]);
  for (const [i, { button }] of actions!.entries()) {
    expect(button).not.toHaveProperty('key');
    const link = new URL(button.link.url);
    expect([link.protocol, link.host, link.pathname]).toEqual(['ksoxz:', 'xz.wps.cn', '/sendMsg']);
    expect(Object.fromEntries(link.searchParams)).toEqual({ chat_id: 'verified-private', msg_type: '0',
      content: JSON.stringify({ text: (i ? '取消' : '确认') + ' 12AB34CD' }) });
  }
  expect(elements.length).toBeLessThanOrEqual(20);
  expect(JSON.stringify(elements)).toContain('25. 完整保留');
  expect(JSON.stringify(elements).match(/「确认 12AB34CD」/gu)).toHaveLength(1);
  upstream = () => ({ id: 'g1', type: 'group' });
  expect(await client.send({ target: 'user', id: 'u1', text, card })).toEqual({ messageId: 'sent-1', textFallback: true });
  expect(sent[1]).toMatchObject({ type: 'text', receiver: { type: 'user', receiver_id: 'u1' } });
});

it('rechecks all member pages and rejects an outsider before sending to a listed group', async () => {
  const client = await start();
  const post = { target: 'chat' as const, id: 'g1', text: '一条提示' };
  nextUser = 'outside';
  await expect(client.send(post)).rejects.toThrow();
  nextUser = 'u2';
  await expect(client.send(post)).resolves.toEqual({ messageId: 'sent-1' });
  expect(groupChecks).toEqual(['normal:', 'normal:page+2', 'normal:', 'normal:page+2']);
  expect(sent).toHaveLength(1);
});

it('keeps a two-person group isolated alongside a six-person group in the same pilot', async () => {
  const users = [...pilot.users, ...[3, 4, 5, 6].map(n => ({ userId: 'user' + n, wpsUserId: 'u' + n }))];
  const groups = ['g1', 'g6'];
  const client = await start({ ...pilot, groups, users, groupMembers: { g1: ['alice', 'bob'] } });
  const range = { since: 100, until: 200 };
  upstream = url => {
    if (url.pathname === '/v7/chats/g6/members') return {
      items: users.map(user => ({ identity: { type: 'user', id: user.wpsUserId, company_id: 'tenant' } })),
    };
    const chatId = url.pathname.split('/')[3];
    if (url.pathname.endsWith('/messages')) return {
      items: ['u1', 'u6'].map((id, index) => ({ id, chat_id: chatId, ctime: 150 + index, type: 'text',
        sender: { type: 'user', id, company_id: 'tenant' }, content: { text: id } })),
    };
  };
  const fromSix = { ...message, senderId: 'u6', chatId: 'g6', chatType: 'group' as const };
  await receive({ ...fromSix, chatId: 'g1' });
  expect((await client.pull({})).message).toBeNull();
  await receive(fromSix);
  expect((await client.pull({})).message).toEqual(fromSix);
  for (const chatId of groups) {
    await expect(client.send({ target: 'chat', id: chatId, text: '提示' })).resolves.toEqual({ messageId: 'sent-1' });
    const { messages } = await client.history({ chatId, ...range });
    expect(messages.map(m => m.senderId)).toEqual(chatId === 'g1' ? ['u1'] : ['u1', 'u6']);
  }
  // 替换成另一名已授权试点用户也必须拒绝。
  nextUser = 'u6';
  await expect(client.send({ target: 'chat', id: 'g1', text: '拒绝' })).rejects.toThrow();
  await expect(client.history({ chatId: 'g1', ...range })).rejects.toThrow();
  expect(sent).toHaveLength(2);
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

it('deduplicates a recovered mention against the stream and keeps the command out of group minutes', async () => {
  const at = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(at);
  const entry = { id: 'missed', chat_id: 'g1', ctime: at, type: 'text', sender: { id: 'u1', type: 'user', company_id: 'tenant' },
    content: { text: { content: '<at id="1">星伴</at> 派活 示例' } },
    mentions: [{ type: 'user', id: '1', identity: { type: 'sp', id: 'sp-1', company_id: 'tenant' } }] };
  upstream = url => url.pathname === '/v7/chats/g1/messages' ? { items: [entry] } : undefined;
  const client = await start(pilot, undefined, false, { groups: ['g1'], botId: 'sp-1' });
  const expected = { ...message, chatId: 'g1', messageId: 'missed', chatType: 'group' as const,
    sendTime: Math.floor(at / 1000), text: '派活 示例' };
  await vi.waitFor(async () => expect((await client.pull({})).message).toEqual(expected));
  await client.ack({ chatId: 'g1', messageId: 'missed' });
  await receive(expected);
  expect((await client.pull({})).message).toBeNull();
  expect(await client.history({ chatId: 'g1', since: expected.sendTime - 60, until: expected.sendTime })).toEqual({ messages: [] });
});

it('fills in the missing reference from the same verified progress mention without blocking other messages', async () => {
  const at = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  let poll!: (now: number) => Promise<void>;
  vi.spyOn(WpsHistorySync.prototype, 'start').mockImplementation(function (this: WpsHistorySync) {
    poll = this.poll.bind(this);
  });
  const client = await start(pilot, undefined, false, { groups: ['g1'], botId: 'sp-1' });
  const progress = { ...message, chatType: 'group' as const, chatId: 'g1', messageId: 'progress',
    text: '派活 查看进度', sendTime: Math.floor(at / 1000) };
  await receive(progress);
  await receive(message);
  expect((await client.pull({})).message).toEqual(message);
  await client.ack({ chatId: message.chatId, messageId: message.messageId });
  const entry = (sender: string, text: string) => ({ id: 'progress', chat_id: 'g1', ctime: at, type: 'text',
    sender: { id: sender, type: 'user', company_id: 'tenant' }, quote_msg_id: 'original',
    content: { text: { content: '<at id="1">星伴</at> ' + text } },
    mentions: [{ type: 'user', id: '1', identity: { type: 'sp', id: 'sp-1', company_id: 'tenant' } }] });
  let items = [entry('u2', progress.text), entry('u1', '派活 修复订单')];
  upstream = url => url.pathname === '/v7/chats/g1/messages' ? { items } : undefined;
  await poll(at);
  expect((await client.pull({})).message).toBeNull();
  items = [entry('u1', progress.text)];
  await poll(at);
  expect((await client.pull({})).message).toEqual({ ...progress, quoteMsgId: 'original' });
  await client.ack({ chatId: 'g1', messageId: 'progress' });
  await poll(at);
  await receive({ ...progress, messageId: 'unquoted' });
  clock.mockReturnValue(at + 20_000);
  expect((await client.pull({})).message).toEqual({ ...progress, messageId: 'unquoted' });
});

it('reads an active group title only for the pinned chat and current complete roster', async () => {
  const client = await start();
  let data = { id: 'g1', name: '研发 & 验收', type: 'group', status: 'active', unrelated: 'not projected' };
  let reads = 0;
  upstream = (url, init) => {
    if (url.pathname !== '/v7/chats/g1') return;
    expect(init.method).toBe('GET');
    reads++;
    return data;
  };
  const read = () => client.groupName!({ chatId: 'g1' });
  await expect(read()).resolves.toEqual({ name: data.name });
  const original = data;
  for (const change of [{ id: 'g2' }, { type: 'p2p' }, { status: 'deleted' }, { name: ' ' }]) {
    data = { ...original, ...change };
    await expect(read()).rejects.toThrow();
  }
  nextUser = 'other';
  await expect(read()).rejects.toThrow();
  await expect(client.groupName!({ chatId: 'g2' })).rejects.toThrow();
  expect(reads).toBe(5);
  expect(sent).toEqual([]);
});

it('returns recent human text only from a pilot group that still has exactly the pilot members', async () => {
  const client = await start();
  const now = Math.floor(Date.now() / 1000), range = { since: now - 3600, until: now };
  const item = (id: string, sender: object, content: object, extra = {}) => ({ id, chat_id: 'g1', ctime: (now - 60 + Number(id)) * 1000, type: 'text',
    sender: { type: 'user', company_id: 'tenant', ...sender }, content, ...extra });
  const paths: string[] = [];
  upstream = url => {
    paths.push(url.pathname);
    if (url.pathname === '/v7/chats/g1/messages') return { items: [
      item('3', { id: 'u2' }, { text: { content: '需要补测试' } }), item('1', { id: 'u1' }, { text: '先做<at id="0">王磊</at>说的异步导出' }),
      item('4', { id: 'app-1', type: 'sp', app_id: 'app-1' }, { text: '机器人回复' }), item('5', { id: 'outsider' }, { text: '外部消息' }),
      item('6', { id: 'u1' }, { text: '<at id="1">星伴</at> 整理纪要' }, { mentions: [{ id: '1', type: 'user', identity: { type: 'sp', id: 'app-1', app_id: 'app-1', company_id: 'tenant' } }] }),
    ] };
    return undefined;
  };
  expect(await client.history({ chatId: 'g1', ...range })).toEqual({ messages: [
    { senderId: 'u1', at: now - 59, text: '先做@王磊说的异步导出' }, { senderId: 'u2', at: now - 57, text: '需要补测试' }] });
  nextUser = 'outsider';
  await expect(client.history({ chatId: 'g1', ...range })).rejects.toThrow();
  await expect(client.history({ chatId: 'g2', ...range })).rejects.toThrow();
  expect(paths).toEqual(['/v7/chats/g1/messages']);
});

it('keeps meetings off by default and exposes only finished meetings hosted by a pilot member', async () => {
  let client = await start();
  await expect(client.meetings({ known: [] })).rejects.toThrow();
  await expect(client.transcript({ meetingId: 'hosted', hostId: 'u1', resource: { kind: 'minutes', id: 'x' } })).rejects.toThrow();
  await service!.close();
  client = await start(pilot, undefined, true);
  const calls: string[] = [];
  upstream = url => {
    calls.push(url.pathname);
    const ended = (id: string, host: string, status = 'ended') => ({ id, subject: '导出评审', status, end_time: '1793840400', host_user: { type: 'user', user_id: host } });
    switch (url.pathname) {
      case '/v7/meetings': return { items: url.searchParams.get('user_id') === 'u1' ? ['hosted', 'guest', 'live', 'known'].map(id => ({ id })) : [{ id: 'hosted' }] };
      case '/v7/meetings/hosted': return ended('hosted', 'u1');
      case '/v7/meetings/guest': return ended('guest', 'someone');
      case '/v7/meetings/live': return ended('live', 'u1', 'ongoing');
      case '/v7/meetings/hosted/minutes': return { items: [] };
      case '/v7/meetings/hosted/recordings': return { items: [{ id: 'second', start_time: '12' }, { id: 'rec', start_time: '1' }, { id: 'rec', start_time: '1' }] };
      case '/v7/meetings/hosted/recordings/second/transcript': return { paragraphs: [{ sentenses: [{ text: '再补测试' }] }] };
      case '/v7/meetings/hosted/recordings/rec/transcript': return { paragraphs: [{ speaker: { name: '林岚' }, sentenses: [{ text: '先做' }, { text: '异步导出' }] }, { sentenses: [] }] };
      default: return undefined;
    }
  };
  expect(await client.meetings({ known: ['known'] })).toEqual({ meetings: [
    { meetingId: 'hosted', subject: '导出评审', hostId: 'u1', endedAt: 1793840400, resource: { kind: 'recordings', id: 'rec' } }] });
  expect(calls.some(path => path.endsWith('/transcript') || path.includes('known') || path.startsWith('/v7/meetings/guest/'))).toBe(false);
  await expect(client.transcript({ meetingId: 'hosted', hostId: 'u2', resource: { kind: 'recordings', id: 'rec' } })).rejects.toThrow();
  expect(calls.some(path => path.endsWith('/transcript'))).toBe(false);
  await expect(client.transcript({ meetingId: 'hosted', hostId: 'u1', resource: { kind: 'recordings', id: 'unrelated' } })).rejects.toThrow();
  expect(calls.some(path => path.endsWith('/transcript'))).toBe(false);
  expect(await client.transcript({ meetingId: 'hosted', hostId: 'u1', resource: { kind: 'recordings', id: 'rec' } })).toEqual({ text: '林岚：先做异步导出\n再补测试', truncated: false });
  await expect(client.transcript({ meetingId: 'guest', hostId: 'u1', resource: { kind: 'recordings', id: 'rec' } })).rejects.toThrow();
  expect(calls).not.toContain('/v7/meetings/guest/recordings/rec/transcript');
});

const hostGrant = { meetingId: 'review', hostId: 'u1', endedAt: 1793840400, kind: 'minutes' as const, code: 'private-code' };
const review = { id: 'review', subject: '评审', status: 'ended', end_time: hostGrant.endedAt, host_user: { type: 'user', user_id: 'u1' } };
const sinceMs = hostGrant.endedAt * 1000;
const noPermission = () => Response.json({ code: 403000001, msg: 'no permission' }, { status: 403 });

it('filters pre-activation meetings before reading their resources and handles blocked minutes independently of recordings', async () => {
  const client = await start(pilot, webOrigin, true);
  const calls: string[] = [];
  let minutes: () => object = noPermission, recordings: () => object = noPermission;
  upstream = url => {
    calls.push(url.pathname);
    switch (url.pathname) {
      case '/v7/meetings': return { items: [{ id: 'review' }] };
      case '/v7/meetings/review': return review;
      case '/v7/meetings/review/minutes': return minutes();
      case '/v7/meetings/review/recordings': return recordings();
    }
  };
  expect(await client.meetings({ known: [], sinceMs: sinceMs + 1 })).toEqual({ meetings: [] });
  expect(calls).not.toContain('/v7/meetings/review/minutes');
  expect(calls).not.toContain('/v7/meetings/review/recordings');
  const query = { known: [], sinceMs };
  const expected = { meetingId: 'review', subject: '评审', hostId: 'u1', endedAt: hostGrant.endedAt };
  expect(await client.meetings(query)).toEqual({ meetings: [{ ...expected, resource: null }] });
  // Legacy clients without a cutoff must never receive an offer without resources.
  await expect(client.meetings({ known: [] })).rejects.toThrow();
  recordings = () => ({ items: [{ id: 'allowed' }] });
  expect(await client.meetings(query)).toEqual({ meetings: [{ ...expected, resource: { kind: 'recordings', id: 'allowed' } }] });
  recordings = () => ({ items: [] });
  expect(await client.meetings(query)).toEqual({ meetings: [{ ...expected, resource: null }] });
  minutes = () => ({ items: [] });
  expect(await client.meetings(query)).toEqual({ meetings: [] });
  for (const [status, code] of [[403, 400000003], [503, 403000001], [403, 0], [200, 403000001]] as const) {
    minutes = () => Response.json({ code, msg: 'no permission' }, { status });
    await expect(client.meetings(query)).rejects.toThrow();
  }
  minutes = noPermission;
  await service!.close();
  const noWeb = await start(pilot, undefined, true);
  await expect(noWeb.meetings(query)).rejects.toThrow();
  await expect(noWeb.meetings({known:[],personalConfirmation:true})).rejects.toThrow();
  expect(await noWeb.meetings({...query,personalConfirmation:true})).toEqual({meetings:[{...expected,resource:null}]});
  expect(calls.some(path => path.endsWith('/transcript'))).toBe(false);
  expect(grants).toHaveLength(0);
});

it('requires the web scope, pilot, meeting switch, original host and exact meeting ending before redeeming a code', async () => {
  const body = JSON.stringify(hostGrant);
  await start(pilot, webOrigin);
  expect((await rawPost('/hostTranscript', body, true, loginScope)).status).toBe(404);
  await service!.close();
  await start(pilot, undefined, true);
  expect((await rawPost('/hostTranscript', body, true, loginScope)).status).toBe(404);
  await service!.close();
  const client = await start(pilot, webOrigin, true);
  await expect(rawPost('/hostTranscript', body, false, loginScope)).rejects.toThrow();
  expect((await rawPost('/hostTranscript', body)).status).toBe(403);
  for (const extra of [{ id: 'x' }, { token: 'x' }, { code: 'bad code' }, { kind: 'other' }, { meetingId: '..' }]) {
    expect((await rawPost('/hostTranscript', JSON.stringify({ ...hostGrant, ...extra }), true, loginScope)).status).toBe(400);
  }
  const lookups: string[] = [];
  upstream = url => { lookups.push(url.pathname); return review; };
  await expect(client.hostTranscript!({ ...hostGrant, hostId: 'outside' })).rejects.toThrow();
  expect(lookups).toHaveLength(0);
  expect(await client.hostTranscript!({ ...hostGrant, endedAt: hostGrant.endedAt + 1 })).toEqual({ status: 'forbidden' });
  expect(await client.hostTranscript!({ ...hostGrant, hostId: 'u2' })).toEqual({ status: 'forbidden' });
  expect(grants).toHaveLength(0);
  expect(await client.hostTranscript!(hostGrant)).toEqual({ status: 'identity' });
  expect(lookups).toEqual(Array(3).fill('/v7/meetings/review'));
  expect(grants).toEqual([hostGrant.code]);
  expect(readFileSync(join(dataDir, 'wps-gateway.sqlite')).includes(Buffer.from(hostGrant.code))).toBe(false);
});

it('keeps the host token local to the requested resource and joins only that meeting’s selected segments', async () => {
  const client = await start(pilot, webOrigin, true);
  const calls: Array<[string, string]> = [];
  nextUser = 'u1';
  upstream = (url, init) => {
    calls.push([url.pathname, new Headers(init.headers).get('authorization')!]);
    switch (url.pathname) {
      case '/v7/meetings/review': return review;
      case '/v7/meetings/review/minutes': return { items: [{ id: 'two', start_time: 2 }, { id: 'one', start_time: 1 }, { id: 'one', start_time: 1 }] };
      case '/v7/meetings/review/minutes/one/transcript': return { paragraphs: [{ sentenses: [{ text: '甲' }] }] };
      case '/v7/meetings/review/minutes/two/transcript': return { paragraphs: [{ sentenses: [{ text: '乙'.repeat(31999) }] }] };
      case '/v7/meetings/review/recordings': return { items: [] };
    }
  };
  expect(await client.hostTranscript!(hostGrant)).toEqual({ status: 'ready', text: '甲\n' + '乙'.repeat(31998), truncated: true });
  expect(await client.hostTranscript!({ ...hostGrant, code: 'another-code', kind: 'recordings' })).toEqual({ status: 'empty' });
  expect(grants).toEqual([hostGrant.code, 'another-code']);
  expect(calls).toEqual([
    ['/v7/meetings/review', 'Bearer test-token'], ['/v7/meetings/review/minutes', 'Bearer user-token'],
    ['/v7/meetings/review/minutes/one/transcript', 'Bearer user-token'], ['/v7/meetings/review/minutes/two/transcript', 'Bearer user-token'],
    ['/v7/meetings/review', 'Bearer test-token'], ['/v7/meetings/review/recordings', 'Bearer user-token'],
  ]);
});

it('blocks all personal grants on a shared secondary, including legacy web login, and keeps the bot available',async()=>{
  service=await launchWpsGateway({...app,dataDir,pilot,webOrigin,meetings:true,sharedApp:'secondary'});
  expect((await rawPost('/login','{"code":"x"}',true,loginScope)).status).toBe(404);
  expect((await rawPost('/hostTranscript',JSON.stringify(hostGrant),true,loginScope)).status).toBe(404);
  const who={account:requestHash(['u1']),hostId:'u1',grant:{blob:'x'.repeat(48),until:Date.now()+60000}};
  const blocked={result:{status:'primary_only'}};
  for(const command of [{op:'status'},{op:'start',documents:true},{op:'poll',challenge:'d5ecb13d-facd-4d78-b522-6207d9622870'}]){
    expect(JSON.parse((await rawPost('/meetingAccess',JSON.stringify({...who,command}))).body)).toEqual(blocked);
  }
  for(const [path,op] of [['/cliRead',{operation:{kind:'me'}}],['/document',{fileId:'one'}],
    ['/personalTranscript',{meetingId:hostGrant.meetingId,endedAt:hostGrant.endedAt}]] as const){
    expect(JSON.parse((await rawPost(path,JSON.stringify({...who,...op}))).body)).toEqual(blocked);
  }
  expect(grants).toHaveLength(0);
  expect((await rawPost('/pull','{}')).status).toBe(200);
});

it('rejects an unexpected application before opening the robot stream', async () => {
  await expect(launchWpsGateway({ ...app, dataDir, pilot, expectedAppId: 'other' }))
    .rejects.toThrow('wps_gateway_app_mismatch');
});

it('isolates applications with the same company and roster, including web login and mixed upgrades', async () => {
  service = await launchWpsGateway({ ...app, dataDir, pilot, webOrigin, expectedAppId: app.appId });
  const client = (id?: string, role?: string) => wpsGatewayFromEnv({
    STARMATE_P1_MODE: 'writable', STARMATE_WPS_COMPANY_ID: app.companyId, STARMATE_WPS_PILOT: JSON.stringify(pilot),
    STARMATE_WPS_TLS_DIR: clientDir, STARMATE_WPS_GATEWAY_URL: 'https://127.0.0.1:' + service!.port,
    STARMATE_WPS_EXPECTED_APP_ID: id, STARMATE_WPS_SHARED_APP: role,
    STARMATE_WPS_WEB_ORIGIN: webOrigin, STARMATE_WPS_WEB_APP_ID: id ?? app.appId,
  })!.gateway;
  for (const stale of [client(), client('other'), client(app.appId, 'primary')]) {
    await expect(stale.pull({})).rejects.toThrow('wps_gateway_unavailable');
    await expect(stale.login({ code: 'temporary' })).rejects.toThrow('wps_gateway_unavailable');
  }
  expect(grants).toHaveLength(0);
  const matched = client(app.appId);
  expect((await matched.pull({})).connected).toBe(true);
  nextUser = 'u1';
  await expect(matched.login({ code: 'temporary' })).resolves.toMatchObject({ wpsUserId: 'u1' });
});

it('builds meeting actions only for the verified recipient and removes both controls on update', async () => {
  const client=await start();
  const updates:string[]=[];
  upstream=(url,init)=>{
    if(url.pathname==='/v7/chats/get_p2p_chat')return {id:'private-chat',type:'p2p'};
    if(url.pathname==='/v7/messages/sent-1/update'){updates.push(String(init.body));return {};}
  };
  const to={target:'user' as const,id:'u1',text:'fallback'};
  const meetingCard={state:'pending' as const,code:'ABCD5678',subject:'评审',endedAt:Date.now(),expiresAt:Date.now()+86400000,indexed:true};
  await expect(client.send({...to,target:'chat',meetingCard})).rejects.toThrow();
  await client.send({...to,meetingCard});
  const raw=JSON.stringify(sent[0]);
  expect(raw).toContain('确认整理');
  expect(raw).toContain('取消');
  expect(raw).not.toMatch(/确认启动|取消任务|fallback|30 分钟/);
  for(const action of ['确认','取消']) expect(decodeURIComponent(raw)).toContain(JSON.stringify({text:action+' ABCD5678'}));
  expect(raw).toContain('chat_id=private-chat');
  for(const state of ['confirmed','cancelled','expired'] as const)
    await client.send({...to,meetingCard:{state,messageId:'sent-1'}});
  expect(updates).toHaveLength(3);
  expect(updates.join('')).not.toMatch(/ABCD5678|sendMsg|button|fallback/);
  expect(sent).toHaveLength(1);
  upstream=()=>({id:'grp',type:'group'});
  expect(await client.send({...to,meetingCard})).toMatchObject({textFallback:true});
  expect(sent[1]).toMatchObject({type:'text',receiver:{type:'user',receiver_id:'u1'}});
});
