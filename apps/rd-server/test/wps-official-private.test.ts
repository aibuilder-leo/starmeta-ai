import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { OfficialWpsClient } from '../src/wps-official';

const now = new Date('2026-12-15T00:00:00Z');
function fixture(replies: unknown[], company = 'tenant') {
  const calls: { path: string; init: RequestInit }[] = [];
  const client = new OfficialWpsClient({
    appId: 'bot', appSecret: 'test-only', companyId: 'tenant', now: () => now,
    fetch: async (url, init = {}) => {
      const { pathname, search } = new URL(String(url));
      calls.push({ path: pathname + search, init });
      if (pathname === '/oauth2/token') return Response.json({ access_token: 'opaque', expires_in: 3600 });
      if (pathname === '/v7/developer/applications/current') return Response.json({ data: { company_id: company } });
      const reply = replies.shift();
      return reply instanceof Response ? reply : Response.json({ code: 0, data: reply });
    },
  });
  return { client, calls };
}

function expectRead(call: { path: string; init: RequestInit }, path: string) {
  expect(call.path).toBe(path);
  expect(call.init.method).toBe('GET');
  expect(call.init.body).toBeUndefined();
  expect(call.init.redirect).toBe('error');
  const signature = createHmac('sha256', 'test-only').update(`KSO-1GET${path}application/json${now.toUTCString()}`).digest('hex');
  expect(call.init.headers).toMatchObject({
    'x-kso-authorization': 'KSO-1 bot:' + signature, authorization: 'Bearer opaque', 'x-kso-id-type': 'internal',
  });
}

it('looks up a single bot conversation with the signed user query and returns only an explicit p2p ID', async () => {
  const { client, calls } = fixture([{ type: 'p2p', id: 'chat-1', extra: 'private' }, { type: 'group', id: 'chat' }, { id: 'chat' }]);
  await expect(client.privateChatId('u+1=')).resolves.toBe('chat-1');
  expectRead(calls[2]!, '/v7/chats/get_p2p_chat?user_id=u%2B1%3D');
  await expect(client.privateChatId('u1')).resolves.toBeUndefined();
  await expect(client.privateChatId('u2')).resolves.toBeUndefined();
  await expect(client.privateChatId('u1&user_id=u2')).resolves.toBeUndefined();
  expect(calls).toHaveLength(5);
});

it('checks the application tenant first and hides upstream response details', async () => {
  const wrong = fixture([], 'other');
  await expect(wrong.client.privateChatId('u1')).rejects.toThrow(/^wps_tenant_mismatch$/);
  expect(wrong.calls).toHaveLength(2);
  const { client } = fixture([Response.json({ code: 403000001, msg: 'private diagnostic' })]);
  await expect(client.privateChatId('u1')).rejects.toThrow(/^wps_unavailable$/);
});

const start = now.getTime() / 1000, end = start + 10;
const first = { id: 'm1', chat_id: 'p2p_1', ctime: start, type: 'text', sender: { type: 'user', id: 'u1', company_id: 'tenant' },
  content: { text: { content: 'private' } } };

it('signs bounded history pages without order and preserves messages up to the last millisecond of the end second', async () => {
  const second = { ...first, id: 'm2', ctime: end * 1000 + 999 };
  const cursor = 'page+/=&';
  const { client, calls } = fixture([{ items: [first, second], next_page_token: cursor }, { items: [], next_page_token: '' }]);
  const page = await client.privateMessages('p2p_1', start, end);
  expect(page).toEqual({ items: [first, second], nextPageToken: cursor });
  const path = `/v7/chats/p2p_1/messages?start_time=${start}&end_time=${end}&page_size=50`;
  expectRead(calls[2]!, path);
  await expect(client.privateMessages('p2p_1', start, end, page.nextPageToken)).resolves.toEqual({ items: [] });
  expectRead(calls[3]!, path + '&page_token=page%2B%2F%3D%26');
});

it('refuses path traversal in upstream IDs and request parameters before fetching messages', async () => {
  const invalid = ['', '.', '..', '../other', '%2E%2E', 'id/path', 'id\\path', 'id#', 'id?', 'id\n', 'a'.repeat(161)];
  const { client, calls } = fixture(invalid.map(id => ({ type: 'p2p', id })));
  for (const id of invalid) {
    await expect(client.privateChatId('u1')).resolves.toBeUndefined();
    await expect(client.privateMessages(id, start, end)).rejects.toThrow(/^wps_request_invalid$/);
  }
  for (const [from, to] of [[-1, end], [end, start], [start, 1.5], [0, NaN], [start, Infinity], [start, end * 1000]] as const) {
    await expect(client.privateMessages('p2p_1', from, to)).rejects.toThrow(/^wps_request_invalid$/);
  }
  await expect(client.privateMessages('p2p_1', start, end, 'token\n')).rejects.toThrow(/^wps_request_invalid$/);
  expect(calls).toHaveLength(2 + invalid.length);
});

it('rejects malformed, out-of-scope, oversized or non-advancing pages without disclosing private data', async () => {
  const invalid = [
    { items: null }, { items: [null] }, { items: [first, { ...first, chat_id: 'other' }] },
    { items: [{ ...first, ctime: (start * 1000) - 1 }] }, { items: [{ ...first, ctime: end + 1 }] },
    { items: [{ ...first, ctime: start + 0.1 }] }, { items: [{ ...first, ctime: String(start) }] },
    { items: Array(51).fill(first) }, { items: [], next_page_token: 'cursor' },
    { items: [], next_page_token: 'a'.repeat(4097) }, { items: [], next_page_token: 123 }, { items: [], has_more: true },
  ];
  const { client } = fixture(invalid);
  while (invalid.length) await expect(client.privateMessages('p2p_1', start, end, 'cursor')).rejects.toThrow(/^wps_history_invalid$/);
});

it('allows 50 long messages only within the bounded history response budget', async () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ ...first, id: 'm' + i, content: { text: { content: '字'.repeat(5000) } } }));
  const { client } = fixture([{ items }, { items: [], extra: 'x'.repeat(2 * 1024 * 1024) },
    { type: 'p2p', id: 'p2p_1', extra: 'x'.repeat(65536) }]);
  await expect(client.privateMessages('p2p_1', start, start)).resolves.toEqual({ items });
  await expect(client.privateMessages('p2p_1', start, end)).rejects.toThrow(/^wps_unavailable$/);
  await expect(client.privateChatId('u1')).rejects.toThrow(/^wps_unavailable$/);
});
