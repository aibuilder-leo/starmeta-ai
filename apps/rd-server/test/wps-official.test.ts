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
