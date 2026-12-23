import { createHash, createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { OutboxRetryableError, OutboxUnknownError } from '../src/outbox';
import { OfficialWpsClient, officialWpsClientFromEnv } from '../src/wps-official';

const opts = { appId: 'app-1', appSecret: 'secret-1', companyId: 'company-1', publicOrigin: 'https://rd.example.test', now: () => new Date('2026-12-01T00:00:00Z') };

function fakeApi(company = 'company-1', messageCode = 0) {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, init });
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/oauth2/token') return json({ access_token: 'token-1', expires_in: 7200, token_type: 'bearer' });
    if (path === '/v7/developer/applications/current') return json({ code: 0, data: { company_id: company } });
    if (path === '/v7/messages/create') return json({ code: messageCode, data: { message_id: 'msg_1' } });
    return new Response('', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

it('signs requests with KSO-1, checks the tenant and sends platform text to a user', async () => {
  const api = fakeApi();
  const client = new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: api.fetch });
  const result = await client.sendUserCard('company-1', 'wps-bob', { kind: 'attention.remind', summary: 'W-1 高风险操作待审批，请到星伴处理', dedupeKey: 'k', path: '/#/v3/w/W-1' });
  expect(result).toEqual({ messageId: 'msg_1' });
  const send = api.calls.find((call) => call.path === '/v7/messages/create')!;
  const body = String(send.init.body);
  expect(JSON.parse(body)).toEqual({ type: 'text', receiver: { receiver_id: 'wps-bob', type: 'user' },
    content: { text: { content: 'W-1 高风险操作待审批，请到星伴处理\nhttps://rd.example.test/#/v3/w/W-1' } } });
  const headers = send.init.headers as Record<string, string>;
  const date = new Date('2026-12-01T00:00:00Z').toUTCString();
  const expected = createHmac('sha256', 'secret-1').update(`KSO-1POST/v7/messages/createapplication/json${date}${createHash('sha256').update(body).digest('hex')}`).digest('hex');
  expect(headers['x-kso-authorization']).toBe(`KSO-1 app-1:${expected}`);
  expect(headers.authorization).toBe('Bearer token-1');
});

it('creates and updates a native WPS card with the verified card payload shape', async () => {
  const api = fakeApi();
  const original = api.fetch;
  api.fetch = (async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === '/v7/messages/msg_1/update') {
      api.calls.push({ path: '/v7/messages/msg_1/update', init });
      return Response.json({ code: 0 });
    }
    return original(url, init);
  }) as typeof api.fetch;
  const client = new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: api.fetch });
  const nativeCard = { config: { width_mode: 'fill' }, i18n_items: [{ key: 'zh-CN', value: { elements: [] } }] };
  const card = { kind: 'wps.approval', summary: '任务审批', dedupeKey: 'approval', nativeCard };
  expect(await client.sendUserCard('company-1', 'wps-bob', card)).toEqual({ messageId: 'msg_1' });
  await client.updateCard('wps-bob', 'msg_1', { ...card, nativeCard: { ...nativeCard, i18n_items: [{ key: 'zh-CN', value: { elements: [{ div: 'done' }] } }] } });
  const creates = api.calls.filter(call => call.path === '/v7/messages/create');
  expect(JSON.parse(String(creates[0]!.init.body))).toEqual({ type: 'card', receiver: { receiver_id: 'wps-bob', type: 'user' }, content: { card: nativeCard } });
  expect(api.calls.some(call => call.path === '/v7/messages/msg_1/update')).toBe(true);
});

it('checks the current WPS chat member contract before sending to a group', async () => {
  const api = fakeApi();
  const original = api.fetch;
  api.fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/v7/chats/chat-1/members') {
      expect(new URL(url).search).toBe('?page_size=100&status=normal');
      return new Response(JSON.stringify({ code: 0, data: { items: [
        { identity: { id: 'wps-a', type: 'user', company_id: 'company-1' } },
        { identity: { id: 'wps-b', type: 'user', company_id: 'company-1' } },
      ], next_page_token: '' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return original(url, init);
  }) as typeof api.fetch;
  const client = new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: api.fetch });
  await expect(client.chatRestrictedTo('chat-1', new Set(['wps-a', 'wps-b']))).resolves.toBe(true);
  await expect(client.chatRestrictedTo('chat-1', new Set(['wps-a']))).resolves.toBe(false);
  await expect(client.chatRestrictedTo('chat-1', new Set(['wps-a', 'wps-c']))).resolves.toBe(false);
  await expect(client.chatRestrictedTo('chat-1', new Set(['wps-a', 'wps-b', 'wps-c', 'wps-d', 'wps-e', 'wps-f']))).resolves.toBe(false);
});

it('refuses another tenant, maps unknown delivery and validates configuration', async () => {
  await expect(new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: fakeApi('other').fetch })
    .sendUserCard('company-1', 'wps-bob', { kind: 'x', summary: 's', dedupeKey: 'k' })).rejects.toBeInstanceOf(OutboxRetryableError);
  await expect(new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: fakeApi().fetch })
    .sendUserCard('company-2', 'wps-bob', { kind: 'x', summary: 's', dedupeKey: 'k' })).rejects.toBeInstanceOf(OutboxRetryableError);
  await expect(new OfficialWpsClient({ ...opts, baseUrl: 'http://127.0.0.1:9', fetch: fakeApi('company-1', 500).fetch })
    .sendUserCard('company-1', 'wps-bob', { kind: 'x', summary: 's', dedupeKey: 'k' })).rejects.toBeInstanceOf(OutboxUnknownError);
  expect(() => new OfficialWpsClient({ ...opts, baseUrl: 'https://evil.example.test' })).toThrow();
  expect(officialWpsClientFromEnv({})).toBeUndefined();
  expect(() => officialWpsClientFromEnv({ STARMATE_WPS_APP_ID: 'a' })).toThrow();
});

const webOrigin = 'https://wps.example.test';
const userToken = { access_token: 'user-token', token_type: 'Bearer', refresh_token: 'never-forward', expires_in: 7200 };
const currentUser = { id: 'u1', company_id: opts.companyId, user_name: 'Private' };

it('exchanges the code server-side, signs the current user request, and keeps bot and user tokens separate', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const responses = [
    { access_token: 'app-token', expires_in: 7200 }, { data: { company_id: opts.companyId } },
    userToken, { code: 0, data: currentUser }, { data: { id: 'u1', status: 'active' } },
  ];
  const client = new OfficialWpsClient({ ...opts, webOrigin, fetch: async (url, init) => {
    calls.push({ url: String(url), init: init! });
    return Response.json(responses.shift());
  } });
  await client.tenant();
  expect(await client.login('one+time/code%&=')).toEqual({ companyId: opts.companyId, wpsUserId: 'u1', expiresIn: 7200 });
  await client.activeUser('u1');
  const exchange = calls[2]!;
  expect(exchange.url).toBe('https://openapi.wps.cn/oauth2/token');
  expect(exchange.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  expect(Object.fromEntries(new URLSearchParams(String(exchange.init.body)))).toEqual({
    grant_type: 'authorization_code', client_id: opts.appId, client_secret: opts.appSecret,
    code: 'one+time/code%&=', redirect_uri: webOrigin + '/',
  });
  const date = opts.now().toUTCString();
  const signature = createHmac('sha256', opts.appSecret).update('KSO-1GET/v7/users/currentapplication/json' + date).digest('hex');
  expect(calls[3]).toMatchObject({ url: 'https://openapi.wps.cn/v7/users/current', init: { method: 'GET', headers: {
    authorization: 'Bearer user-token', 'x-kso-authorization': 'KSO-1 app-1:' + signature, 'x-kso-date': date,
    'x-kso-id-type': 'internal', 'content-type': 'application/json',
  } } });
  expect(calls[4]!.init.headers).toMatchObject({ authorization: 'Bearer app-token' });
  expect(calls.every(call => call.init.redirect === 'error')).toBe(true);
});

it('does not enable login for missing, insecure or noncanonical origins, or accept a malformed code', async () => {
  let attempts = 0;
  const fetch = async () => { attempts++; return Response.json({}); };
  for (const origin of [undefined, 'http://wps.example.test', 'https://', webOrigin + '/', webOrigin + '/..',
    webOrigin + '?', webOrigin + '#', 'https://user@wps.example.test', webOrigin + ' ']) {
    expect(await new OfficialWpsClient({ ...opts, webOrigin: origin, fetch }).login('abc')).toBeUndefined();
  }
  expect(await new OfficialWpsClient({ ...opts, webOrigin, fetch }).login('bad code')).toBeUndefined();
  expect(attempts).toBe(0);
});

it('rejects invalid or expired grants and invalid current identities without trusting token metadata', async () => {
  const login = (token: unknown, data: unknown, elapsed = 0) => {
    let now = opts.now().getTime();
    return new OfficialWpsClient({ ...opts, webOrigin, now: () => new Date(now), fetch: async url => {
      if (String(url).endsWith('/oauth2/token')) return Response.json(token);
      now += elapsed;
      return Response.json({ code: 0, data });
    } }).login('temporary');
  };
  for (const patch of [{ access_token: '' }, { access_token: 'bad\nheader' }, { token_type: 'other' },
    { error: 'invalid_grant' }, ...[0, -1, 1.5, '60', null, Number.MAX_SAFE_INTEGER + 1].map(expires_in => ({ expires_in }))]) {
    expect(await login({ ...userToken, ...patch }, currentUser)).toBeUndefined();
  }
  for (const data of [{}, { id: 'u1' }, { ...currentUser, company_id: 'other' }, { ...currentUser, id: '' },
    { ...currentUser, id: 123 }, { ...currentUser, id: 'a b' }]) {
    expect(await login({ ...userToken, ...currentUser }, data)).toBeUndefined();
  }
  expect(await login({ ...userToken, expires_in: 1 }, currentUser, 1000)).toBeUndefined();
  expect(await login(userToken, currentUser, 1510)).toMatchObject({ expiresIn: 7198 });
});

it('does not include a failed exchange, user token or upstream diagnostics in errors', async () => {
  for (const failure of [() => { throw new Error('private-code'); }, () => Response.redirect('https://other.example.test/', 302),
    () => Response.json({ code: 123, msg: 'sensitive diagnostic' })]) {
    const client = new OfficialWpsClient({ ...opts, webOrigin, fetch: async url =>
      String(url).endsWith('/oauth2/token') ? Response.json(userToken) : failure() });
    await expect(client.login('private-code')).rejects.toEqual(new OutboxRetryableError('wps_unavailable'));
  }
});

it('keeps approved meeting access specific to the authenticated tenant, host, recording and original meeting', async () => {
  const grant = { meetingId: 'review', hostId: 'u1', endedAt: 1793840400, kind: 'recordings' as const, code: 'grant-test' };
  const calls: string[] = [];
  const status = async (identity: object, list: Response, speech?: Response) => {
    calls.length = 0;
    const client = new OfficialWpsClient({ ...opts, webOrigin, fetch: async (raw, init) => {
      const path = new URL(String(raw)).pathname;
      calls.push(path);
      const json = (data: unknown) => Response.json({ code: 0, data });
      if (path === '/oauth2/token') {
        const form = new URLSearchParams(String(init?.body));
        return Response.json(form.get('grant_type') === 'authorization_code'
          ? { ...userToken, ...currentUser } : { access_token: 'app-token', expires_in: 3600 });
      }
      if (path === '/v7/developer/applications/current') return json({ company_id: opts.companyId });
      if (path === '/v7/meetings/review') return json({ id: 'review', status: 'ended', end_time: grant.endedAt, host_user: { type: 'user', user_id: 'u1' } });
      if (path === '/v7/users/current') return json(identity);
      if (path === '/v7/meetings/review/recordings') return list;
      if (speech && path === '/v7/meetings/review/recordings/rec/transcript') return speech;
      throw new Error('sensitive diagnostic');
    } });
    return client.hostTranscript(grant);
  };
  const recordings = () => Response.json({ data: { items: [{ id: 'rec', meeting_id: 'review' }] } });
  const denied = () => Response.json({ code: 403000001, msg: 'private upstream diagnostic' }, { status: 403 });
  for (const identity of [{ ...currentUser, company_id: 'foreign' }, { ...currentUser, id: 'u2' }, { ...currentUser, status: 'disabled' }]) {
    expect(await status(identity, recordings())).toEqual({ status: 'identity' });
    expect(calls.at(-1)).toBe('/v7/users/current');
  }
  expect(await status(currentUser, denied())).toEqual({ status: 'forbidden' });
  expect(calls.at(-1)).toBe('/v7/meetings/review/recordings');
  for (const item of [{ id: 'rec', meeting_id: 'foreign' }, { id: '../other' }]) {
    expect(await status(currentUser, Response.json({ data: { items: [item] } }))).toEqual({ status: 'unavailable' });
    expect(calls.at(-1)).toBe('/v7/meetings/review/recordings');
  }
  expect(await status(currentUser, recordings(), denied())).toEqual({ status: 'forbidden' });
  expect(await status(currentUser, recordings(), Response.json({ data: { paragraphs: [] } }))).toEqual({ status: 'pending' });
  expect(await status(currentUser, recordings())).toEqual({ status: 'unavailable' });
  expect(await status(currentUser, recordings(), Response.json({ data: { paragraphs: [{ sentenses: [{ text: '已确认' }] }] } })))
    .toEqual({ status: 'ready', text: '已确认', truncated: false });
});
